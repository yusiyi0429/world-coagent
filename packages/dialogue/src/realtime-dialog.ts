import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

// Doubao end-to-end realtime voice (wss://openspeech.bytedance.com/api/v3/realtime/dialogue).
// Binary protocol: 4-byte header, optional event / session id, payload size, payload.
export const ClientEvent = {
  StartConnection: 1,
  FinishConnection: 2,
  StartSession: 100,
  FinishSession: 102,
  TaskRequest: 200,
  UpdateConfig: 201,
  SayHello: 300,
  ChatTTSText: 500,
  ChatTextQuery: 501,
  ChatRAGText: 502,
  ConversationCreate: 510,
  ConversationDelete: 514,
};
export const ServerEvent = {
  ConnectionStarted: 50,
  ConnectionFailed: 51,
  ConnectionFinished: 52,
  SessionStarted: 150,
  SessionFinished: 152,
  SessionFailed: 153,
  UsageResponse: 154,
  TTSSentenceStart: 350,
  TTSSentenceEnd: 351,
  TTSResponse: 352,
  TTSEnded: 359,
  ASRInfo: 450,
  ASRResponse: 451,
  ASREnded: 459,
  ChatResponse: 550,
  ChatEnded: 559,
  DialogCommonError: 599,
};
type Payload = Record<string, unknown>;

export type DecodedFrame =
  | { type: 'error'; code: number; message: string }
  | { type: 'audio'; event: number | null; sessionId: string | null; audio: Buffer; payload?: undefined }
  | { type: 'json'; event: number | null; sessionId: string | null; payload: Payload | null; audio?: undefined };

const connectEvents = new Set([1, 2, 50, 51, 52]);
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

export function encodeFrame({
  event,
  sessionId,
  payload,
  audio = false,
}: {
  event: number;
  sessionId?: string;
  payload: unknown;
  audio?: boolean;
}) {
  const body = audio ? (payload as Buffer) : Buffer.from(JSON.stringify(payload ?? {}));
  const header = Buffer.from([0x11, ((audio ? 0b0010 : 0b0001) << 4) | 0b0100, audio ? 0x00 : 0x10, 0x00]);
  const parts: Buffer[] = [header, u32(event)];
  if (!connectEvents.has(event)) {
    const id = Buffer.from(sessionId as string);
    parts.push(u32(id.length), id);
  }
  parts.push(u32(body.length), body);
  return Buffer.concat(parts);
}

export function decodeFrame(data: Uint8Array): DecodedFrame {
  const b = Buffer.from(data);
  if (b.length < 4) throw Error('Realtime frame too short');
  const type = b[1] >> 4,
    flags = b[1] & 15,
    serialization = b[2] >> 4;
  let pos = (b[0] & 15) * 4;
  if (type === 0b1111) {
    const code = b.readUInt32BE(pos);
    pos += 4;
    const size = b.readUInt32BE(pos);
    pos += 4;
    let message = b.subarray(pos, pos + size).toString();
    try {
      message = (JSON.parse(message) as { error?: string }).error || message;
    } catch {}
    return { type: 'error', code, message: String(message).slice(0, 400) };
  }
  if (flags & 0b0011) pos += 4;
  let event: number | null = null;
  if (flags & 0b0100) {
    event = b.readUInt32BE(pos);
    pos += 4;
  }
  let sessionId: string | null = null;
  if (event !== null && !connectEvents.has(event)) {
    const size = b.readUInt32BE(pos);
    pos += 4;
    sessionId = b.subarray(pos, pos + size).toString();
    pos += size;
  } else if (event !== null && connectEvents.has(event) && b.length > pos + 4) {
    // Connect events may carry a connect id before the payload.
    const size = b.readUInt32BE(pos);
    if (pos + 4 + size + 4 <= b.length) {
      const next = b.readUInt32BE(pos + 4 + size);
      if (pos + 8 + size + next === b.length) pos += 4 + size;
    }
  }
  const size = b.readUInt32BE(pos);
  pos += 4;
  const body = b.subarray(pos, pos + size);
  if (type === 0b1011) return { type: 'audio', event, sessionId, audio: body };
  let payload: Payload | null = null;
  if (serialization === 1 && body.length) {
    try {
      payload = JSON.parse(body.toString());
    } catch {
      payload = { raw: body.toString().slice(0, 400) };
    }
  }
  return { type: 'json', event, sessionId, payload };
}

// One realtime session. Emits: started, asrInfo, asr, asrEnded, sentenceStart, audio, sentenceEnd, ttsEnded, chat, chatEnded, error, closed.
export class RealtimeDialog extends EventEmitter {
  declare appId: string | number | undefined;
  declare accessKey: string | undefined;
  declare apiKey: string | undefined;
  declare url: string;
  declare sessionConfig: unknown;
  declare connectTimeoutMs: number;
  declare WebSocketImpl: typeof WebSocket;
  declare sessionId: string;
  declare connectId: string;
  declare ready: boolean;
  declare closed: boolean;
  declare logId: string | string[] | null;
  declare socket: WebSocket | undefined;
  declare failed: Error | undefined;
  declare dialogId: unknown;
  constructor({
    appId,
    accessKey,
    apiKey,
    url = 'wss://openspeech.bytedance.com/api/v3/realtime/dialogue',
    session,
    connectTimeoutMs = 8000,
    WebSocketImpl = WebSocket,
  }: {
    appId?: string | number;
    accessKey?: string;
    apiKey?: string;
    url?: string;
    session?: unknown;
    connectTimeoutMs?: number;
    WebSocketImpl?: typeof WebSocket;
  } = {}) {
    super();
    Object.assign(this, { appId, accessKey, apiKey, url, sessionConfig: session, connectTimeoutMs, WebSocketImpl });
    this.sessionId = randomUUID();
    this.connectId = randomUUID();
    this.ready = false;
    this.closed = false;
    this.logId = null;
  }
  headers() {
    const h: Record<string, string> = {
      'X-Api-Resource-Id': 'volc.speech.dialog',
      'X-Api-App-Key': 'PlgvMymc7f3tQnJ6',
      'X-Api-Connect-Id': this.connectId,
    };
    if (this.appId && this.accessKey)
      Object.assign(h, { 'X-Api-App-ID': String(this.appId), 'X-Api-Access-Key': this.accessKey });
    else if (this.apiKey) h['X-Api-Key'] = this.apiKey;
    else throw Error('Realtime voice credential missing');
    return h;
  }
  async open() {
    const socket = new this.WebSocketImpl(this.url, {
      headers: this.headers(),
      handshakeTimeout: this.connectTimeoutMs,
    });
    this.socket = socket;
    socket.on('upgrade', (res) => {
      this.logId = res.headers['x-tt-logid'] || null;
    });
    socket.on('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', (c: Buffer) => {
        body += c;
        if (body.length > 2000) res.destroy();
      });
      res.on('end', () =>
        this.fail(
          Object.assign(Error('Realtime handshake rejected ' + res.statusCode + ': ' + body.slice(0, 300)), {
            code: 'REALTIME_HTTP_' + res.statusCode,
          }),
        ),
      );
    });
    socket.on('message', (data) => this.receive(data));
    socket.on('error', (error) => this.fail(error));
    socket.on('close', () => {
      const was = this.closed;
      this.closed = true;
      this.ready = false;
      if (!was) this.emit('closed');
    });
    const started = new Promise((resolve, reject) => {
      this.once('started', resolve);
      this.once('failed', reject);
    });
    started.catch(() => {}); // a handshake failure rejects the earlier awaits; never crash the process
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      this.once('failed', reject);
    });
    this.send(ClientEvent.StartConnection, {});
    await new Promise((resolve, reject) => {
      this.once('connected', resolve);
      this.once('failed', reject);
    });
    this.send(ClientEvent.StartSession, this.sessionConfig);
    const timer = setTimeout(
      () => this.fail(Object.assign(Error('Realtime session start timed out'), { code: 'REALTIME_START_TIMEOUT' })),
      this.connectTimeoutMs,
    );
    try {
      await started;
    } finally {
      clearTimeout(timer);
    }
    this.ready = true;
    return this;
  }
  fail(error: Error) {
    if (this.failed) return;
    this.failed = error;
    this.emit('failed', error);
    if (this.ready) this.emit('error', error);
    this.close();
  }
  send(event: number, payload: unknown) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw Error('Realtime socket not open');
    this.socket.send(encodeFrame({ event, sessionId: this.sessionId, payload }));
  }
  pushAudio(pcm: Buffer) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    if (this.socket.bufferedAmount > 640000)
      throw Object.assign(Error('Realtime audio backlog'), { code: 'REALTIME_BACKLOG' });
    this.socket.send(
      encodeFrame({ event: ClientEvent.TaskRequest, sessionId: this.sessionId, payload: pcm, audio: true }),
    );
    return true;
  }
  ragText(items: unknown) {
    this.send(ClientEvent.ChatRAGText, { external_rag: JSON.stringify(items) });
  }
  ttsText(content: string, { start = true, end = true }: { start?: boolean; end?: boolean } = {}) {
    this.send(ClientEvent.ChatTTSText, { start, content, end });
  }
  textQuery(content: string) {
    this.send(ClientEvent.ChatTextQuery, { content });
  }
  sayHello(content: string) {
    this.send(ClientEvent.SayHello, { content });
  }
  receive(data: WebSocket.RawData) {
    let frame: DecodedFrame;
    try {
      frame = decodeFrame(data as Buffer);
    } catch (error) {
      return this.fail(error as Error);
    }
    if (frame.type === 'error')
      return this.fail(
        Object.assign(Error('Realtime error ' + frame.code + ': ' + frame.message), { code: 'REALTIME_' + frame.code }),
      );
    const p = frame.payload || {};
    switch (frame.event) {
      case ServerEvent.ConnectionStarted:
        return this.emit('connected');
      case ServerEvent.ConnectionFailed:
        return this.fail(
          Object.assign(Error('Realtime connection failed: ' + (p.error || '')), {
            code: 'REALTIME_CONNECTION_FAILED',
          }),
        );
      case ServerEvent.SessionStarted:
        this.dialogId = p.dialog_id;
        return this.emit('started', p);
      case ServerEvent.SessionFailed:
        return this.fail(
          Object.assign(Error('Realtime session failed: ' + (p.error || '')), { code: 'REALTIME_SESSION_FAILED' }),
        );
      case ServerEvent.DialogCommonError:
        return this.emit('dialogError', p);
      case ServerEvent.ASRInfo:
        return this.emit('asrInfo', p);
      case ServerEvent.ASRResponse:
        return this.emit('asr', p);
      case ServerEvent.ASREnded:
        return this.emit('asrEnded', p);
      case ServerEvent.TTSSentenceStart:
        return this.emit('sentenceStart', p);
      case ServerEvent.TTSSentenceEnd:
        return this.emit('sentenceEnd', p);
      case ServerEvent.TTSResponse:
        return this.emit('audio', frame.audio);
      case ServerEvent.TTSEnded:
        return this.emit('ttsEnded', p);
      case ServerEvent.ChatResponse:
        return this.emit('chat', p);
      case ServerEvent.ChatEnded:
        return this.emit('chatEnded', p);
      case ServerEvent.UsageResponse:
        return this.emit('usage', p);
      case ServerEvent.SessionFinished:
      case ServerEvent.ConnectionFinished:
        return;
      default:
        return this.emit('unknown', frame);
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    try {
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.send(ClientEvent.FinishSession, {});
        this.socket.send(encodeFrame({ event: ClientEvent.FinishConnection, payload: {} }));
      }
    } catch {}
    setTimeout(() => this.socket?.terminate(), 300).unref?.();
    this.emit('closed');
  }
}
