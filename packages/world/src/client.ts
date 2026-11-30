import { setTimeout as pause } from 'node:timers/promises';

export type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<unknown>;

export type WorldClient = {
  readonly origin: string | null;
  readonly token: string | null;
  readonly transport: Transport;
  readonly sleep: Sleep;
};

export type WorldErrorDetails = {
  message?: string;
  status?: number;
  retryAfterMs?: number;
  cause?: unknown;
};

export class WorldError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(code: string, { message = code, status, retryAfterMs, cause }: WorldErrorDetails = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type FailureModel = {
  message?: string;
  httpCode: (status: number, body: unknown) => string;
  unreachableCode?: string;
  invalidBodyCode?: string;
};

export type WorldRequest = {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  failure: FailureModel;
};

export const MAX_ATTEMPTS = 3;
export const MAX_RETRY_AFTER_MS = 10_000;

export function createWorldClient({
  origin = null,
  token = null,
  transport = fetch,
  sleep = (ms, signal) => pause(ms, undefined, { signal }),
}: Partial<WorldClient> = {}): WorldClient {
  return { origin, token: token || null, transport, sleep };
}

export async function requestWorld(client: WorldClient, request: WorldRequest): Promise<unknown> {
  if (!client.token) throw new WorldError('WORLD_CREDENTIAL_MISSING', { message: '本体读取凭据未配置' });
  if (!client.origin) throw new WorldError('WORLD_URL_MISSING', { message: '本体地址未配置' });
  const url = client.origin + request.path;
  const init: RequestInit = {
    method: request.method,
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + client.token,
      ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...request.headers,
    },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  };
  for (let attempt = 1; ; attempt++) {
    const response = await send(client, url, init, request);
    const retryAfterMs = busyRetryAfterMs(response);
    if (retryAfterMs !== undefined && retryAfterMs <= MAX_RETRY_AFTER_MS && attempt < MAX_ATTEMPTS) {
      await client.sleep(retryAfterMs, request.signal);
      continue;
    }
    if (!response.ok) throw await httpFailure(response, request.failure, retryAfterMs);
    return readBody(response, request.failure);
  }
}

async function send(client: WorldClient, url: string, init: RequestInit, request: WorldRequest) {
  const signal = AbortSignal.any([AbortSignal.timeout(request.timeoutMs), ...(request.signal ? [request.signal] : [])]);
  try {
    return await client.transport(url, { ...init, signal });
  } catch (error) {
    if (request.failure.unreachableCode === undefined) throw error;
    throw new WorldError(request.failure.unreachableCode, { cause: error });
  }
}

function busyRetryAfterMs(response: Response): number | undefined {
  if (response.status !== 503) return undefined;
  const header = response.headers?.get('retry-after') ?? '';
  if (!/^\d{1,6}$/u.test(header)) return undefined;
  return Number(header) * 1000;
}

async function httpFailure(response: Response, failure: FailureModel, retryAfterMs: number | undefined) {
  let body: unknown;
  try {
    body = await response.json();
  } catch {}
  return new WorldError(failure.httpCode(response.status, body), {
    message: failure.message,
    status: response.status,
    retryAfterMs,
  });
}

async function readBody(response: Response, failure: FailureModel): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (failure.invalidBodyCode === undefined) throw error;
    throw new WorldError(failure.invalidBodyCode, { cause: error });
  }
}
