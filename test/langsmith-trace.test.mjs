import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RunTree } from 'langsmith';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { createSlowBrain } from '../packages/dialogue/src/slow-brain.mjs';
import {
  TurnTracer,
  createTracer,
  tracingConfig,
  uuid7,
  usageMetadata,
  modelRun,
} from '../packages/observability/src/langsmith-trace.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const allowed = new Set(['thread_id', 'logical_turn_id', 'attempt', 'scope', 'anon_user_id', 'agent_role']);

// Records what RunTree would upload: creates, then updates merged in.
class FakeClient {
  constructor() {
    this.runs = new Map();
    this.order = [];
  }
  async createRun(run) {
    this.runs.set(run.id, { ...(this.runs.get(run.id) || {}), ...run });
    this.order.push(run.name);
  }
  // Like the server: an update for a run that was never created is dropped.
  async updateRun(id, update) {
    if (!this.runs.has(id)) {
      this.orphans = (this.orphans || 0) + 1;
      return;
    }
    this.runs.set(id, { ...this.runs.get(id), ...update });
  }
  byName(name) {
    return [...this.runs.values()].filter((r) => r.name === name);
  }
  async awaitPendingTraceBatches() {}
}
const tracerWith = (options = {}) => {
  const client = new FakeClient();
  return { client, tracer: new TurnTracer({ client, RunTree, project: 'nexus-meeting', ...options }) };
};
const metaOf = (run) => run.extra?.metadata || {};

class FakeRealtime extends EventEmitter {
  constructor() {
    super();
    this.ready = false;
    this.rag = [];
    this.queries = [];
  }
  async open() {
    this.ready = true;
  }
  pushAudio() {
    return true;
  }
  ragText(items) {
    this.rag.push(items);
  }
  textQuery(content) {
    this.queries.push(content);
  }
  send() {}
  async close() {
    this.ready = false;
  }
  reply(type, text, id) {
    this.emit('sentenceStart', { tts_type: type, text, reply_id: id });
    this.emit('audio', Buffer.alloc(480));
    this.emit('ttsEnded', { reply_id: id });
  }
}
class FakePlayer {
  constructor() {
    this.writes = 0;
  }
  async write(buf, onStart) {
    if (!this.writes++) onStart?.();
  }
  async end() {
    this.writes = 0;
  }
  async abort() {}
}

test('tracing is fully off without a key or without LANGSMITH_TRACING=true, and the package is never loaded', async () => {
  let loaded = 0;
  const load = async () => {
    loaded++;
    return {};
  };
  assert.equal(tracingConfig({}), null);
  assert.equal(tracingConfig({ LANGSMITH_API_KEY: 'lsv2_x' }), null);
  assert.equal(tracingConfig({ LANGSMITH_API_KEY: 'lsv2_x', LANGSMITH_TRACING: 'false' }), null);
  assert.equal(tracingConfig({ LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: '  ' }), null);
  assert.equal(await createTracer({ LANGSMITH_TRACING: 'true' }, { load }), null);
  assert.equal(await createTracer({ LANGSMITH_API_KEY: 'lsv2_x' }, { load }), null);
  assert.equal(loaded, 0);
  const config = tracingConfig({
    LANGSMITH_TRACING: 'true',
    LANGSMITH_API_KEY: 'lsv2_x',
    LANGSMITH_ENDPOINT: 'https://eu.api.smith.langchain.com/',
  });
  assert.deepEqual(config, {
    apiKey: 'lsv2_x',
    apiUrl: 'https://eu.api.smith.langchain.com',
    project: 'nexus-meeting',
  });
  assert.throws(() =>
    tracingConfig({
      LANGSMITH_TRACING: 'true',
      LANGSMITH_API_KEY: 'lsv2_x',
      LANGSMITH_ENDPOINT: 'https://evil.example.com',
    }),
  );
});

test('uuid7 ids are time ordered version-7 uuids; model names follow the naming rules', () => {
  const a = uuid7(1_700_000_000_000),
    b = uuid7(1_700_000_000_001);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(a < b);
  assert.equal(modelRun('wangsu/gpt-6.1-sol').name, 'model:tokenhub/gpt-6.1-sol');
  assert.equal(modelRun('aliyun/qwen3.8-flash').name, 'model:aliyun/qwen3.8-flash');
});

test('usage only comes from what the service returned; nothing is estimated', () => {
  assert.equal(usageMetadata(null), null);
  assert.equal(usageMetadata({}), null);
  assert.deepEqual(
    usageMetadata({
      input_tokens: 1200,
      output_tokens: 300,
      total_tokens: 1500,
      input_tokens_details: { cached_tokens: 800 },
      output_tokens_details: { reasoning_tokens: 200 },
    }),
    {
      input_tokens: 1200,
      output_tokens: 300,
      total_tokens: 1500,
      input_token_details: { cache_read: 800 },
      output_token_details: { reasoning: 200 },
    },
  );
  assert.deepEqual(usageMetadata({ prompt_tokens: 10, completion_tokens: 5 }), {
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
  });
});

test('one question with a spoken supplement becomes one turn tree with named spans and allowed metadata only', async () => {
  const { client, tracer } = tracerWith();
  let resolveSlow;
  const usage = {
    input_tokens: 5000,
    output_tokens: 420,
    total_tokens: 5420,
    output_tokens_details: { reasoning_tokens: 300 },
  };
  const slowBrain = () =>
    new Promise((r) => {
      resolveSlow = r;
    });
  const rts = [],
    chats = [];
  const agent = new FastSlowAgent({
    createRealtime: () => {
      const rt = new FakeRealtime();
      rts.push(rt);
      return rt;
    },
    player: new FakePlayer(),
    retrieve: async () => [
      { id: 'w1', origin: 'world_context', title: '十月目标', text: '十月目标：完成 M2 试点。' },
      { id: 'd1', origin: 'feishu_meeting_document', title: '会前材料', text: '方案 A 与 B' },
    ],
    transcript: () => [{ payload: { participantName: '林知远', text: '我们在比较 A 和 B' } }],
    slowBrain,
    onChat: (c) => chats.push(c),
    onEvent: (type, payload) => tracer.onEvent(type, payload),
    followUpMs: 200,
    continuationGraceMs: 20,
    firstAudioTimeoutMs: 2000,
    slowQuietMs: 10,
    slowMaxWaitMs: 400,
  });
  const rt = () => rts.at(-1);
  agent.onContextEntry({ text: 'Nexus A 和 B 怎么取舍', startMs: Date.now() - 300, endMs: Date.now(), final: true });
  await wait(5);
  rt().emit('asrInfo', {});
  rt().emit('asr', { results: [{ text: 'Nexus A 和 B 怎么取舍' }] });
  rt().emit('asrEnded', {});
  await wait(40);
  assert.equal(tracer.turns.size, 1, 'turn opened');
  rt().reply('external_rag', '先看 A 更稳。', 'r1');
  await wait(20);
  resolveSlow({
    supplement: true,
    speech: 'A 的风险在交付周期。',
    chat: '1. 交付周期\n2. 预算',
    board: null,
    metrics: { model: 'wangsu/gpt-6.1-sol' },
    trace: {
      model: 'wangsu/gpt-6.1-sol',
      effort: 'medium',
      instructions: '系统提示',
      input: '【本次问题】A 和 B 怎么取舍',
      usage,
      output: { supplement: true, speech: 'A 的风险在交付周期。', chat: '1. 交付周期\n2. 预算', board: null },
    },
  });
  await wait(60);
  assert.equal(rt().queries.length, 1, 'supplement asked to speak');
  rt().reply('default', 'A 的风险在交付周期。', 'r2');
  await wait(30);
  assert.equal(chats.length, 1, 'the full written version is posted once the supplement was spoken');
  assert.equal(tracer.turns.size, 0, 'turn closed after the supplement was spoken');

  const roots = [...client.runs.values()].filter((r) => r.name.startsWith('turn:'));
  assert.equal(roots.length, 1);
  const root = roots[0],
    m = metaOf(root);
  assert.match(root.name, /^turn:[0-9a-f-]{36}#a1$/);
  assert.equal(root.name, `turn:${m.logical_turn_id}#a1`);
  assert.equal(m.attempt, 1);
  assert.equal(m.thread_id, tracer.threadId);
  assert.equal(m.scope, 'meeting');
  assert.ok(root.end_time, 'root ended');
  assert.equal(root.outputs.supplement, 'A 的风险在交付周期。');
  const agentRun = client.byName('agent:nexus-meeting')[0];
  assert.equal(agentRun.parent_run_id, root.id);
  for (const name of [
    'retrieve:world-02',
    'retrieve:meeting-materials',
    'model:tokenhub/gpt-6.1-sol',
    'tool:feishu-chat-post',
  ])
    assert.equal(client.byName(name)[0]?.parent_run_id, agentRun.id, name + ' under the agent run');
  assert.equal(client.byName('retrieve:world-02')[0].outputs.documents[0].metadata.id, 'w1');
  assert.equal(client.byName('retrieve:meeting-materials')[0].outputs.documents[0].metadata.id, 'd1');
  const fast = client.byName('model:volcengine/doubao-realtime');
  assert.equal(fast.length, 2, 'answer and spoken supplement');
  assert.ok(
    fast.every((r) => r.events?.some((e) => e.name === 'new_token')),
    'first token = first real audio packet',
  );
  assert.equal(fast[0].outputs.text, '先看 A 更稳。');
  assert.equal(fast[0].outputs.usage_metadata, undefined, 'realtime returns no token counts; none invented');
  const slow = client.byName('model:tokenhub/gpt-6.1-sol')[0];
  assert.equal(slow.run_type, 'llm');
  assert.deepEqual(slow.outputs.usage_metadata, usageMetadata(usage));
  assert.equal(slow.inputs.input, '【本次问题】A 和 B 怎么取舍');
  assert.equal(metaOf(slow).ls_model_name, 'gpt-6.1-sol');
  assert.equal(metaOf(slow).ls_provider, 'tokenhub');
  assert.ok(!slow.events?.some((e) => e.name === 'new_token'), 'non-streaming slow brain has no first token');
  assert.equal(client.orphans || 0, 0, 'no update without a create');
  for (const run of client.runs.values()) {
    assert.ok(run.end_time, run.name + ' ended');
    assert.equal(run.trace_id, root.id, 'one trace per turn');
    const meta = metaOf(run);
    assert.equal(meta.thread_id, tracer.threadId);
    assert.equal(meta.logical_turn_id, m.logical_turn_id);
    for (const key of Object.keys(meta))
      assert.ok(allowed.has(key) || key.startsWith('ls_'), 'unexpected metadata key ' + key);
  }
});

test('a continued question is a second attempt of the same logical turn; a new question is a new turn', () => {
  const { client, tracer } = tracerWith();
  tracer.onEvent('question.accepted', { answerId: 'a1', question: 'A 和 B', kind: 'answer' });
  tracer.onEvent('answer.superseded', { answerId: 'a1', reason: 'question_continued' });
  tracer.onEvent('question.accepted', { answerId: 'a2', question: 'A 和 B 怎么取舍', kind: 'answer' });
  tracer.onEvent('answer.stopped', { answerId: 'a2', reason: 'operator_stopped' });
  tracer.onEvent('question.accepted', { answerId: 'a3', question: '谁负责', kind: 'answer' });
  tracer.onEvent('question.accepted', { answerId: 'w', question: 'Nexus', kind: 'wake' });
  const roots = [...client.runs.values()].filter((r) => r.name.startsWith('turn:'));
  assert.equal(roots.length, 3, 'bare wake acknowledgements are not turns');
  const [r1, r2, r3] = roots.map(metaOf);
  assert.equal(r1.logical_turn_id, r2.logical_turn_id);
  assert.equal(r2.attempt, 2);
  assert.ok(roots[1].name.endsWith('#a2'));
  assert.notEqual(r3.logical_turn_id, r1.logical_turn_id);
  assert.equal(r3.attempt, 1);
  const old = tracer.threadId;
  tracer.newThread();
  assert.notEqual(tracer.threadId, old, 'a new meeting instance is a new thread');
});

test('a slow brain cancelled with its turn still shows on the trace, marked cancelled', () => {
  const { client, tracer } = tracerWith();
  tracer.onEvent('question.accepted', { answerId: 'a', question: 'q', kind: 'answer' });
  tracer.onEvent('slow.started', { answerId: 'a' });
  tracer.onEvent('answer.stopped', { answerId: 'a', reason: 'stop_key' });
  return wait(10).then(() => {
    const slow = client.byName('model:tokenhub/gpt-6.1-sol');
    assert.equal(slow.length, 1);
    assert.equal(slow[0].outputs.cancelled, true);
    assert.equal(slow[0].outputs.stopped, 'stop_key');
  });
});

test('open turns are bounded and close on timeout', async () => {
  const { client, tracer } = tracerWith({ maxOpenTurns: 2, turnTimeoutMs: 30 });
  for (const id of ['a', 'b', 'c']) tracer.onEvent('question.accepted', { answerId: id, question: id, kind: 'answer' });
  assert.equal(tracer.turns.size, 2);
  await wait(60);
  assert.equal(tracer.turns.size, 0);
  assert.ok([...client.runs.values()].filter((r) => r.name.startsWith('turn:')).every((r) => r.end_time));
});

test('uploads time out, never retry, and after repeated failures new turns are dropped instead of queued', async () => {
  let captured,
    calls = 0;
  class Client {
    constructor(config) {
      captured = config;
    }
    async createRun() {}
    async updateRun() {}
  }
  const hang = (url, init) => {
    calls++;
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  };
  const tracer = await createTracer(
    { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'lsv2_test' },
    { load: async () => ({ Client, RunTree }), fetch: hang, timeoutMs: 20, pauseMs: 10_000 },
  );
  assert.equal(captured.callerOptions.maxRetries, 0);
  assert.ok(captured.maxIngestMemoryBytes <= 16 * 1024 * 1024);
  assert.equal(captured.blockOnRootRunFinalization, false);
  const started = Date.now();
  for (let i = 0; i < 3; i++)
    await assert.rejects(
      captured.fetchImplementation('https://api.smith.langchain.com/runs/multipart', { method: 'POST' }),
    );
  assert.ok(Date.now() - started < 1000, 'each upload gives up after its timeout');
  assert.equal(tracer.paused(), true);
  await assert.rejects(
    captured.fetchImplementation('https://api.smith.langchain.com/runs/multipart', { method: 'POST' }),
  );
  assert.equal(calls, 3, 'while paused nothing goes on the network');
  tracer.onEvent('question.accepted', { answerId: 'x', question: 'q', kind: 'answer' });
  assert.equal(tracer.turns.size, 0);
  assert.equal(tracer.state().dropped, 1);
});

test('the tracer never throws into the agent, even when uploads fail', () => {
  const client = {
    createRun: () => {
      throw Error('boom');
    },
    updateRun: () => Promise.reject(Error('down')),
  };
  const tracer = new TurnTracer({ client, RunTree, project: 'p' });
  assert.doesNotThrow(() => {
    tracer.onEvent('question.accepted', { answerId: 'a', question: 'q', kind: 'answer' });
    tracer.onEvent('answer.context', {
      answerId: 'a',
      items: [],
      sources: [],
      retrieval: { startedAt: Date.now(), endedAt: Date.now() },
    });
    tracer.onEvent('answer.generated', { answerId: 'a', text: 't' });
    tracer.onEvent('answer.failed', { answerId: 'missing', code: 'X' });
  });
});

test('slow brain returns its real prompt and gateway usage for tracing, also on failure', async () => {
  const usage = { input_tokens: 10, output_tokens: 4, total_tokens: 14 };
  // The responses gateway streams server-sent events; the result arrives in response.completed.
  const ok = createSlowBrain({
    key: 'k',
    base: 'http://127.0.0.1:1/v1',
    model: 'wangsu/gpt-6.1-sol',
    transport: async () =>
      new Response(
        'data: ' +
          JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              usage,
              output: [
                {
                  type: 'message',
                  content: [{ type: 'output_text', text: '{"supplement":false,"speech":"","chat":"","board":null}' }],
                },
              ],
            },
          }) +
          '\n\n',
      ),
  });
  const result = await ok({ question: '谁负责' });
  assert.deepEqual(result.trace.usage, usage);
  assert.match(result.trace.input, /【本次问题】\n谁负责/);
  assert.equal(result.trace.output.supplement, false);
  const bad = createSlowBrain({
    key: 'k',
    base: 'http://127.0.0.1:1/v1',
    model: 'wangsu/gpt-6.1-sol',
    transport: async () => ({ ok: false, status: 502 }),
  });
  await assert.rejects(
    bad({ question: 'q' }),
    (e) => e.code === 'SLOW_HTTP_502' && e.trace?.input.includes('q') && e.trace.usage === undefined,
  );
});
