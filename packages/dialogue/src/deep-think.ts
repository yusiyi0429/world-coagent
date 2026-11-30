import { randomUUID } from 'node:crypto';
import type { Source } from '@nexus/knowledge/types.ts';
import type { MessageWindow } from './model-dialogue.ts';
import { personaPrompt, personaVersion } from './persona.ts';
import type { CodedError, Transport } from './types.ts';

export type ChatConfig = { base: string; token: string; ownerId: string; viewerRole: string; limitMs: number };

type ChatObject = {
  delta?: unknown;
  text?: unknown;
  content?: unknown;
  runId?: string;
  run_id?: string;
  run?: { id?: string };
  status?: string;
  answer?: ChatData;
};
export type ChatData = ChatObject | string | null;
export type ChatEvent = { event: string; data: ChatData };

type Attachment = { attachmentId: string; fileName: string; status: string; extractedChars?: number };
type ChatFile = { name: string; text: string };
type TurnRequest = { clientRequestId: string; message: string; attachmentIds?: string[]; signal?: AbortSignal };

export type ChatClient = {
  createConversation(options?: { signal?: AbortSignal }): Promise<string>;
  upload(conversationId: string, files: ChatFile[], options?: { signal?: AbortSignal }): Promise<Attachment[]>;
  turn(conversationId: string, request: TurnRequest): AsyncGenerator<ChatEvent>;
  cancel(runId: string): Promise<{ status?: string; code?: string; runId?: string }>;
};

type Timers = { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };

export type ThinkRecord = {
  answerId: string;
  question: string;
  persona: string;
  conversationId: string | null;
  runId: string | null;
  message: string;
  attachments: { name: string; status: string; chars?: number }[];
  events: { at: number; event: string; data: string }[];
  deltas: number;
  status: string | null;
  timing: {
    startedAt: number;
    firstEventMs: number | null;
    firstToolMs: number | null;
    doneMs: number | null;
    rewriteMs: number | null;
  };
  research: string;
  rewrite?: { model: string | null; trace: { instructions: unknown; input: unknown; output: unknown } | null };
  cancelStatus?: string | null;
};

type Rewritten = {
  metrics?: { model?: string };
  trace?: { instructions: unknown; input: unknown; output: unknown };
};

export type Rewrite = (input: {
  question: string;
  research: string;
  transcript: string;
  briefing: string;
  sources: Source[];
  earlier: string;
  signal: AbortSignal;
  executionContext: Record<string, unknown>;
  onExecution: (record: unknown) => void;
  validateInput: (options: { signal?: AbortSignal }) => boolean | Promise<boolean>;
  messageWindow: MessageWindow | null;
  inputOrigins: Record<string, unknown>;
}) => Promise<Rewritten>;

export type ThinkInput = {
  answerId: string;
  question: string;
  meeting?: string;
  transcript?: string;
  brief?: string;
  briefing?: string;
  sources?: Source[];
  earlier?: string;
  executionContext?: Record<string, unknown>;
  onExecution?: (record: unknown) => void;
  validateInput?: (options: { signal?: AbortSignal }) => boolean | Promise<boolean>;
  messageWindow?: MessageWindow | null;
};

// Slow thinking, first version (user 10-26): only when someone asks for it outright, TKOS Chat looks things up
// and reasons (it has the company tools), then the slow brain rewrites its research in Nexus's voice. One Chat
// conversation per meeting, at most one run at a time, cut off after 5 minutes. Off unless NEXUS_DEEP_THINK=on.
export const deepAsk = /(深入|仔细|好好|认真)(?:地)?(?:查|想|分析|研究|看)|深度分析|详细分析|查个清楚|想清楚再说/u;

export function chatConfig(env: Record<string, string | undefined> = {}): ChatConfig | null {
  if (env.NEXUS_DEEP_THINK !== 'on') return null;
  const base = String(env.CHAT_BASE_URL || '').replace(/\/+$/, ''),
    token = String(env.INTERNAL_CHAT_TOKEN || ''),
    ownerId = String(env.CHAT_OWNER_ID || ''),
    viewerRole = String(env.CHAT_VIEWER_ROLE || 'member');
  if (!base || !token || !ownerId) return null;
  const url = new URL(base);
  // The internal Chat network, the host itself, or https: never a plain-http address elsewhere (the token travels).
  if (
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['chat-preview', '127.0.0.1', 'localhost'].includes(url.hostname))
    )
  )
    throw Error('Invalid Chat endpoint');
  if (!['ceo', 'member'].includes(viewerRole)) throw Error('Invalid Chat viewer role');
  return { base, token, ownerId, viewerRole, limitMs: Math.max(30000, Number(env.NEXUS_DEEP_LIMIT_MS) || 300000) };
}

// SSE with event names (message.delta / thinking / tool / done / error / aborted); ": keep-alive" comments skipped.
export async function* namedEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | null = null,
): AsyncGenerator<ChatEvent> {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  let buffer = '';
  const cancel = () => reader.cancel().catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  const parse = (block: string): ChatEvent | null => {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return null;
    const text = data.join('\n');
    try {
      return { event, data: JSON.parse(text) as ChatData };
    } catch {
      return { event, data: text };
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, '');
        const e = parse(block);
        if (e) yield e;
      }
    }
    const e = buffer.trim() && parse(buffer);
    if (e) yield e;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock?.();
  }
}

const chatError = async (response: Response, what: string) => {
  const body = (await response.text?.().catch(() => '')) || '';
  let detail = '';
  try {
    detail = (JSON.parse(body) as { error?: { code?: string } }).error?.code || '';
  } catch {}
  return Object.assign(Error(what + ' HTTP ' + response.status + (detail ? ' ' + detail : '')), {
    code: 'CHAT_HTTP_' + response.status,
    detail,
  });
};
export function createChatClient({
  base,
  token,
  ownerId,
  viewerRole,
  transport = fetch,
}: ChatConfig & { transport?: Transport }): ChatClient {
  const headers = (extra: Record<string, string> = {}) => ({
    Authorization: 'Bearer ' + token,
    'X-Owner-Id': ownerId,
    'X-Viewer-Role': viewerRole,
    ...extra,
  });
  const json = async (path: string, body: unknown, signal?: AbortSignal) => {
    const response = await transport(base + path, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await chatError(response, 'POST ' + path.replace(/[0-9a-f-]{36}/g, ':id'));
    return response.json();
  };
  return {
    async createConversation({ signal } = {}) {
      const { conversationId } = (await json('/conversations', {}, signal)) as { conversationId?: string };
      if (!conversationId) throw Object.assign(Error('No conversationId'), { code: 'CHAT_BAD_RESPONSE' });
      return conversationId;
    },
    // Long material goes as attachments (txt/md); only ready or partly readable files are used.
    async upload(conversationId, files, { signal } = {}) {
      const form = new FormData();
      for (const f of files) form.append('files', new Blob([f.text], { type: 'text/markdown' }), f.name);
      const response = await transport(base + '/conversations/' + conversationId + '/attachments', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: headers(),
        body: form,
      });
      if (!response.ok) throw await chatError(response, 'upload');
      const { attachments = [] } = (await response.json()) as { attachments?: Attachment[] };
      return attachments;
    },
    // Yields named events; a repeated request answers JSON {runId, duplicate:true} instead of a stream.
    async *turn(conversationId, { clientRequestId, message, attachmentIds = [], signal }) {
      const response = await transport(base + '/conversations/' + conversationId + '/turns', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
        body: JSON.stringify({ clientRequestId, message, attachmentIds }),
      });
      if (!response.ok) throw await chatError(response, 'turn');
      if (!String(response.headers?.get?.('content-type') || '').includes('text/event-stream')) {
        yield { event: 'duplicate', data: (await response.json()) as ChatData };
        return;
      }
      yield* namedEvents(response.body as ReadableStream<Uint8Array>, signal);
    },
    async cancel(runId: string) {
      const response = await transport(base + '/turns/' + runId + '/cancel', {
        method: 'POST',
        redirect: 'error',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: '{}',
        signal: AbortSignal.timeout(10000),
      });
      return response.ok
        ? (response.json() as Promise<{ status?: string }>)
        : { status: 'unknown', code: 'CHAT_HTTP_' + response.status };
    },
  };
}

const textOf = (d: ChatData | undefined): string =>
  typeof d === 'string' ? d : String(d?.delta ?? d?.text ?? d?.content ?? '');
const runIdOf = (d: ChatData) => (d && typeof d === 'object' ? d.runId || d.run_id || d.run?.id || null : null);
const small = (d: ChatData) => {
  const s = typeof d === 'string' ? d : JSON.stringify(d);
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
};

// One deep thought: Chat research (≤ limitMs), then the rewrite in Nexus's voice. Every step is recorded for the
// trace: the message sent, conversationId, runId, the events, and the time split into waiting / first tool / done.
export function createDeepThinker({
  chat,
  rewrite,
  limitMs = 300000,
  clock = Date.now,
  timers = { setTimeout, clearTimeout },
  redact = (text) => text,
}: {
  chat: ChatClient;
  rewrite: Rewrite;
  limitMs?: number;
  clock?: () => number;
  timers?: Timers;
  redact?: (text: string) => string;
}) {
  let conversationId: string | null = null,
    running: {
      answerId: string;
      startedAt: number;
      controller: AbortController;
      reason: string | null;
      record: ThinkRecord;
    } | null = null;
  const thinker = {
    limitMs,
    busy: () => Boolean(running),
    current: () => (running ? { answerId: running.answerId, startedAt: running.startedAt } : null),
    // A new meeting gets a new Chat conversation.
    reset() {
      thinker.cancel('new_meeting');
      conversationId = null;
    },
    cancel(reason: string) {
      if (running && !running.controller.signal.aborted) {
        running.reason = reason;
        running.controller.abort();
      }
    },
    async run({
      answerId,
      question,
      meeting = '',
      transcript = '',
      brief = '',
      briefing = '',
      sources = [],
      earlier = '',
      executionContext = {},
      onExecution = () => {},
      validateInput = () => true,
      messageWindow = null,
    }: ThinkInput) {
      if (running) throw Object.assign(Error('A deep thought is already running'), { code: 'DEEP_BUSY' });
      const controller = new AbortController(),
        startedAt = clock();
      const record: ThinkRecord = {
        answerId,
        question,
        persona: personaVersion(),
        conversationId: null,
        runId: null,
        message: '',
        attachments: [],
        events: [],
        deltas: 0,
        status: null,
        timing: { startedAt, firstEventMs: null, firstToolMs: null, doneMs: null, rewriteMs: null },
        research: '',
      };
      running = { answerId, startedAt, controller, reason: null, record };
      const limit = timers.setTimeout(() => {
        running!.reason = 'time_limit';
        controller.abort();
      }, limitMs);
      const signal = controller.signal;
      try {
        if (!conversationId) conversationId = await chat.createConversation({ signal });
        record.conversationId = conversationId;
        // Everything sent to Chat goes through the shared sensitive-rules filter first.
        const files = [
          { name: 'transcript.md', text: redact(String(transcript || '')) },
          { name: 'brief.md', text: redact(String(brief || '')) },
        ].filter((f) => f.text.trim());
        const uploaded = files.length ? await chat.upload(conversationId, files, { signal }) : [];
        record.attachments = uploaded.map((a) => ({ name: a.fileName, status: a.status, chars: a.extractedChars }));
        const attachmentIds = uploaded
          .filter((a) => a.status === 'ready' || a.status === 'partial')
          .map((a) => a.attachmentId);
        record.message = personaPrompt('chat-research', {
          meeting: redact(meeting || '') || '（没有会议信息）',
          question: redact(question),
        });
        let text = '';
        for await (const { event, data } of chat.turn(conversationId, {
          clientRequestId: randomUUID(),
          message: record.message,
          attachmentIds,
          signal,
        })) {
          const ms = clock() - startedAt;
          record.timing.firstEventMs ??= ms;
          record.runId ||= runIdOf(data);
          if (event === 'message.delta') {
            text += textOf(data);
            record.deltas++;
            continue;
          }
          if (event === 'tool') record.timing.firstToolMs ??= ms;
          if (record.events.length < 80) record.events.push({ at: ms, event, data: small(data) });
          if (event === 'done') {
            record.status = (data as ChatObject | null)?.status || 'unknown';
            if (!text && (data as ChatObject | null)?.answer) text = textOf((data as ChatObject).answer);
            break;
          }
          if (event === 'error' || event === 'aborted') {
            record.status = event;
            break;
          }
          if (event === 'duplicate') {
            record.status = 'duplicate';
            break;
          }
        }
        record.timing.doneMs = clock() - startedAt;
        record.research = text;
        if (record.status !== 'completed')
          throw Object.assign(Error('Chat run ended: ' + (record.status || 'no done event')), {
            code: 'DEEP_CHAT_' + String(record.status || 'incomplete').toUpperCase(),
          });
        const t = clock();
        const result = await rewrite({
          question,
          research: text,
          transcript,
          briefing,
          sources,
          earlier,
          signal,
          executionContext,
          onExecution,
          validateInput,
          messageWindow,
          inputOrigins: {
            intermediate: {
              producer: 'tkos_chat',
              conversationId: record.conversationId,
              runId: record.runId,
              status: record.status,
              startedAt,
              completedAt: clock(),
              attachments: record.attachments,
            },
          },
        });
        record.timing.rewriteMs = clock() - t;
        record.rewrite = {
          model: result.metrics?.model || null,
          trace: result.trace
            ? { instructions: result.trace.instructions, input: result.trace.input, output: result.trace.output }
            : null,
        };
        return { ...result, record };
      } catch (error) {
        const why = running.reason;
        if (signal.aborted && record.runId)
          chat
            .cancel(record.runId)
            .then((r) => {
              record.cancelStatus = r?.status || null;
            })
            .catch(() => {});
        record.timing.doneMs ??= clock() - startedAt;
        throw Object.assign(error as CodedError, {
          code:
            why === 'time_limit'
              ? 'DEEP_TIME_LIMIT'
              : why
                ? 'DEEP_CANCELLED'
                : (error as CodedError).code || 'DEEP_FAILED',
          reason: why,
          record,
        });
      } finally {
        timers.clearTimeout(limit);
        running = null;
      }
    },
  };
  return thinker;
}

// A recorded Chat answer played back (replay eval, local debugging): the same interface, no network. A recording is
// {events:[{at,event,data}]} as saved by tools/deep-think-debug.mjs --save; `at` (ms after the request) is kept
// when speed>0, else events come at once.
export function createRecordedChat(
  recording: { conversationId?: string; events?: { at: number; event: string; data: ChatData }[] },
  { speed = 0, timers = { setTimeout, clearTimeout } }: { speed?: number; timers?: Timers } = {},
) {
  const wait = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (!ms) return resolve();
      const t = timers.setTimeout(resolve, ms);
      signal?.addEventListener(
        'abort',
        () => {
          timers.clearTimeout(t);
          reject(Object.assign(Error('aborted'), { name: 'AbortError' }));
        },
        { once: true },
      );
    });
  const sent: TurnRequest[] = [];
  return {
    sent,
    async createConversation() {
      return recording.conversationId || 'recorded-conversation';
    },
    async upload(id: string, files: ChatFile[]) {
      return files.map((f, i) => ({
        attachmentId: 'recorded-' + i,
        fileName: f.name,
        status: 'ready',
        extractedChars: f.text.length,
      }));
    },
    async *turn(id: string, request: TurnRequest) {
      sent.push(request);
      let last = 0;
      for (const e of recording.events || []) {
        if (request.signal?.aborted) throw Object.assign(Error('aborted'), { name: 'AbortError' });
        if (speed > 0) {
          await wait(Math.max(0, (e.at - last) / speed), request.signal);
          last = e.at;
        }
        yield { event: e.event, data: e.data };
      }
    },
    async cancel(runId: string) {
      return { runId, status: 'aborted' };
    },
  };
}

// Per meeting, for the report after it: started, finished within the limit, average time, said aloud or not.
export function deepSummary(list: { finishedMs: number | null; withinLimit: boolean; outcome: string | null }[] = []) {
  const done = list.filter((d) => d.finishedMs != null);
  return {
    started: list.length,
    finished: done.length,
    withinLimit: done.filter((d) => d.withinLimit).length,
    avgMs: done.length ? Math.round(done.reduce((n, d) => n + d.finishedMs!, 0) / done.length) : null,
    spoken: list.filter((d) => d.outcome === 'spoken' || d.outcome === 'partly_spoken').length,
    chat: list.filter((d) => d.outcome === 'chat').length,
    failed: list.filter((d) => d.outcome === 'failed').length,
    cancelled: list.filter((d) => d.outcome === 'cancelled').length,
    unsaid: list.filter((d) => d.outcome === 'meeting_ended').length,
  };
}
