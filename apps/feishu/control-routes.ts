import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type ControlReply = { status: number; payload: unknown };
export type PttAction = 'down' | 'up' | 'stop';
export type WakeMode = 'ptt' | 'voice';
export type CameraStats = {
  at: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  kbps: number | null;
  targetKbps: number | null;
  limitation: string;
  encoder: string;
  layers: number | null;
  peers: number | null;
  encoders: number | null;
};
type Command = (body: unknown) => ControlReply | undefined | Promise<ControlReply | undefined>;

export type ControlOperations = {
  health(): unknown;
  readiness(): ControlReply;
  joinTarget(): unknown;
  board(): unknown;
  recordCameraStats(stats: CameraStats): void;
  identity(): unknown;
  state(): unknown;
  inputs(): unknown;
  prompts(): unknown;
  executions(): unknown;
  execution(callId: string): Promise<unknown>;
  companyAccessEnabled(): boolean;
  commandInputs(body: unknown): ControlReply;
  commandPrompts(body: unknown): ControlReply;
  stop(): Promise<undefined>;
  reset(body: unknown): Promise<ControlReply | undefined>;
  join(body: unknown): Promise<ControlReply>;
  leave(body: unknown): undefined;
  bindInstance(body: unknown): Promise<ControlReply | undefined>;
  ptt(action: PttAction): ControlReply;
  setWakeMode(mode: WakeMode): undefined;
  startNativeCaptions(body: unknown): ControlReply;
  ingestNativeEvents(body: unknown): Promise<ControlReply>;
  stopNativeCaptions(body: unknown): ControlReply | undefined;
  observeRoster(body: unknown): undefined;
  observeMeetingContext(body: unknown): undefined;
  ingestMeetingContextEvents(body: unknown): undefined;
  setCompanyAccess(body: unknown): undefined;
};

export type ControlServerOptions = {
  controlToken: string;
  cameraToken: string;
  operations: ControlOperations;
};

const LARGE_BODY_PATHS = ['/native-events', '/meeting-context', '/meeting-context-events', '/roster-state'];
const LARGE_BODY_MAX_CHARS = 262144;
const INPUTS_BODY_MAX_CHARS = 32000;
const BODY_MAX_CHARS = 4096;
const EXECUTION_PATH = /^\/executions\/[0-9a-f-]{36}$/;

export function createControlServer({ controlToken, cameraToken, operations }: ControlServerOptions): Server {
  const reads = new Map<string, () => JsonReply>([
    ['/identity', () => ok(operations.identity())],
    ['/inputs', () => fresh(operations.inputs())],
    ['/executions', () => fresh({ executions: operations.executions() })],
    ['/prompts', () => fresh(operations.prompts())],
    ['/state', () => ok(operations.state())],
  ]);
  const commands = new Map<string, Command>([
    ['/inputs', (body) => ({ ...operations.commandInputs(body), fresh: true })],
    ['/prompts', (body) => ({ ...operations.commandPrompts(body), fresh: true })],
    ['/stop', () => operations.stop()],
    ['/reset', (body) => operations.reset(body)],
    ['/join', (body) => operations.join(body)],
    ['/leave', (body) => operations.leave(body)],
    ['/meeting-id', (body) => operations.bindInstance(body)],
    // Push to talk from the keyboard-mic helper: {action:'down'|'up'|'stop'}; the response says whether it took effect.
    ['/ptt', (body) => operations.ptt(pttAction(body))],
    ['/wake-mode', (body) => operations.setWakeMode(wakeMode(body))],
    ['/native-start', (body) => operations.startNativeCaptions(body)],
    ['/native-events', (body) => operations.ingestNativeEvents(body)],
    ['/native-stop', (body) => operations.stopNativeCaptions(body)],
    ['/roster-state', (body) => operations.observeRoster(body)],
    ['/meeting-context', (body) => operations.observeMeetingContext(body)],
    ['/meeting-context-events', (body) => operations.ingestMeetingContextEvents(body)],
    ['/company-approval', (body) => operations.setCompanyAccess(body)],
  ]);

  async function route(req: IncomingMessage): Promise<Reply> {
    const path = req.url ?? '';
    if (req.method === 'GET' && path === '/healthz') return ok(operations.health());
    // 8.4 /readyz：缓存的存储就绪状态；无引擎为内存模式 ready，lane 冻结/关闭时 503 并附脱敏原因码。
    // 只读引擎已发布状态，不查库、不做长查询、不阻塞事件循环。
    if (req.method === 'GET' && path === '/readyz') return operations.readiness();
    // The auto-join extension reads only which meeting number to be in (camera reader token).
    if (req.method === 'GET' && path === '/join-target') {
      if (!authorized(req, cameraToken)) return EMPTY_UNAUTHORIZED;
      return fresh(operations.joinTarget());
    }
    if (req.method === 'GET' && path === '/camera-state') {
      if (!authorized(req, cameraToken)) return EMPTY_UNAUTHORIZED;
      return fresh(operations.board());
    }
    // Sender-side video stats from the camera page (resolution, fps, bitrate, limitation reason), diagnostics only.
    if (req.method === 'POST' && path === '/camera-stats') {
      if (!authorized(req, cameraToken)) return EMPTY_UNAUTHORIZED;
      const raw = await readBody(req, BODY_MAX_CHARS);
      if (raw === null) return EMPTY_TOO_LARGE;
      operations.recordCameraStats(cameraStats(JSON.parse(raw || '{}')));
      return ok({ ok: true });
    }
    if (req.headers.origin || !authorized(req, controlToken)) return EMPTY_UNAUTHORIZED;
    if (req.method === 'GET') {
      if (EXECUTION_PATH.test(path)) return execution(path.split('/').at(-1) ?? '');
      return reads.get(path)?.() ?? EMPTY_NOT_FOUND;
    }
    if (req.method !== 'POST') return EMPTY_NOT_FOUND;
    const raw = await readBody(req, bodyMaxChars(path));
    if (raw === null) return EMPTY_TOO_LARGE;
    const body: unknown = JSON.parse(raw || '{}');
    const command = commands.get(path);
    if (!command) return EMPTY_NOT_FOUND;
    return (await command(body)) ?? ok({ ok: true, companyAccessEnabled: operations.companyAccessEnabled() });
  }

  async function execution(callId: string): Promise<Reply> {
    try {
      return fresh(await operations.execution(callId));
    } catch (error) {
      const { code } = Object(error);
      return { status: code === 'EXECUTION_ACCESS_DENIED' ? 403 : 404, payload: { code }, fresh: true };
    }
  }

  return createServer(async (req, res) => {
    try {
      send(res, await route(req));
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ ok: false }));
    }
  });
}

type JsonReply = ControlReply & { fresh?: boolean };
type Reply = JsonReply | { status: number; empty: true };

const EMPTY_UNAUTHORIZED: Reply = { status: 401, empty: true };
const EMPTY_NOT_FOUND: Reply = { status: 404, empty: true };
const EMPTY_TOO_LARGE: Reply = { status: 413, empty: true };

function ok(payload: unknown): JsonReply {
  return { status: 200, payload };
}

function fresh(payload: unknown): JsonReply {
  return { status: 200, payload, fresh: true };
}

function send(res: ServerResponse, reply: Reply) {
  if ('empty' in reply) {
    res.writeHead(reply.status);
    res.end();
    return;
  }
  res.writeHead(reply.status, {
    'Content-Type': 'application/json',
    ...(reply.fresh ? { 'Cache-Control': 'no-store' } : {}),
  });
  res.end(JSON.stringify(reply.payload));
}

function authorized(req: IncomingMessage, token: string) {
  const auth = req.headers.authorization || '';
  const expected = 'Bearer ' + token;
  return auth.length === expected.length && timingSafeEqual(Buffer.from(auth), Buffer.from(expected));
}

function bodyMaxChars(path: string) {
  if (LARGE_BODY_PATHS.includes(path)) return LARGE_BODY_MAX_CHARS;
  if (path === '/inputs') return INPUTS_BODY_MAX_CHARS;
  return BODY_MAX_CHARS;
}

async function readBody(req: IncomingMessage, maxChars: number) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > maxChars) return null;
  }
  return raw;
}

function field(body: unknown, key: string): unknown {
  if (body === null || body === undefined) throw Error('Missing request body');
  return Object(body)[key];
}

function pttAction(body: unknown): PttAction {
  const action = field(body, 'action');
  if (action !== 'down' && action !== 'up' && action !== 'stop') throw Error('Unexpected action');
  return action;
}

function wakeMode(body: unknown): WakeMode {
  const mode = field(body, 'mode');
  if (mode !== 'ptt' && mode !== 'voice') throw Error('Unexpected mode');
  return mode;
}

function cameraStats(body: unknown): CameraStats {
  const num = (value: unknown) => (Number.isFinite(value) ? Math.round(Number(value) * 10) / 10 : null);
  return {
    at: new Date().toISOString(),
    width: num(field(body, 'width')),
    height: num(field(body, 'height')),
    fps: num(field(body, 'fps')),
    kbps: num(field(body, 'kbps')),
    targetKbps: num(field(body, 'targetKbps')),
    limitation: String(field(body, 'limitation') || '').slice(0, 20),
    encoder: String(field(body, 'encoder') || '').slice(0, 40),
    layers: num(field(body, 'layers')),
    peers: num(field(body, 'peers')),
    encoders: num(field(body, 'encoders')),
  };
}
