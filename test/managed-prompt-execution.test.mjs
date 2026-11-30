import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSlowBrain } from '../packages/dialogue/src/slow-brain.mjs';
import { FastSlowAgent, sessionConfig } from '../packages/dialogue/src/fast-slow.mjs';
import { useRealtime } from './helpers/fast-slow-internals.mjs';
import {
  RealtimeDialog,
  ClientEvent,
  ServerEvent,
  decodeFrame,
  encodeFrame,
} from '../packages/dialogue/src/realtime-dialog.mjs';
import { createTracer as createFuse } from '../packages/observability/src/langfuse-trace.mjs';

const output = JSON.stringify({ supplement: true, speech: '公开合成回答', chat: '' });
const answer = (model) =>
  new Response(
    (model.includes('claude')
      ? [{ type: 'content_block_delta', delta: { type: 'text_delta', text: output } }, { type: 'message_stop' }]
      : [
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [{ type: 'message', content: [{ type: 'output_text', text: output }] }],
            },
          },
        ]
    )
      .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
      .join(''),
  );
const proof = {
  source: 'langfuse',
  role: 'slow-quick',
  name: 'nexus-test',
  version: 7,
  isFallback: false,
  requested: { name: 'nexus-test', version: 7, label: null },
  selectionRevision: 1,
  scopeKey: 'synthetic-context',
};

for (const model of ['claude-synthetic', 'responses-synthetic']) {
  test(model + ': a compiled managed prompt reaches the actual request and same-call snapshot', async () => {
    const requests = [];
    const records = [];
    let resolved = 0;
    const slow = createSlowBrain({
      key: 'synthetic',
      base: 'https://synthetic.invalid/v1',
      model,
      resolvePrompt: async ({ baseSystem }) => {
        resolved++;
        return { instructions: baseSystem + '\nSYNTHETIC_PLATFORM_V7', prompt: proof };
      },
      transport: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return answer(model);
      },
    });
    const result = await slow({ question: '公开合成问题', onExecution: (record) => records.push(record) });
    const instructions = requests[0].system ?? requests[0].instructions;
    assert.match(instructions, /SYNTHETIC_PLATFORM_V7/);
    assert.equal(resolved, 1);
    assert.equal(records[0].prompt.version, 7);
    assert.deepEqual(records[0].request, requests[0]);
    assert.deepEqual(result.trace.prompt, records[0].prompt);
    assert.match(records[0].prompt.compiledHash, /^[a-f0-9]{64}$/u);
  });
}

test('retry and backup freeze the version compiled for this question', async () => {
  let resolved = 0;
  const requests = [];
  const records = [];
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'claude-synthetic',
    fallbackModel: 'responses-synthetic',
    resolvePrompt: async ({ baseSystem }) => {
      resolved++;
      return { instructions: baseSystem + '\nSYNTHETIC_V' + resolved, prompt: { ...proof, version: resolved } };
    },
    transport: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      return requests.length === 1 ? new Response('', { status: 503 }) : answer(body.model);
    },
  });
  await slow({ question: '公开合成问题', onExecution: (record) => records.push(record) });
  assert.equal(resolved, 1);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record) => record.prompt.version),
    [1, 1],
  );
  assert.equal(requests[0].system, requests[1].instructions);
});

test('a prompt resolver failure uses explicit built-in fallback evidence instead of claiming the platform version', async () => {
  const records = [];
  let sent;
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'claude-synthetic',
    resolvePrompt: async () => {
      throw Object.assign(Error('private SDK message'), { code: 'PROMPT_FETCH_FAILED' });
    },
    transport: async (_url, init) => {
      sent = JSON.parse(init.body);
      return answer('claude-synthetic');
    },
  });
  const result = await slow({ question: '公开合成问题', onExecution: (record) => records.push(record) });
  assert.equal(result.speech, '公开合成回答');
  assert.ok(sent.system.length > 0);
  assert.ok(records[0].prompt, 'fallback must have explicit prompt evidence');
  assert.equal(records[0].prompt.source, 'builtin');
  assert.equal(records[0].prompt.isFallback, true);
  assert.equal(records[0].prompt.reason, 'PROMPT_FETCH_FAILED');
  assert.equal(records[0].prompt.version, null);
  assert.doesNotMatch(JSON.stringify(records), /private SDK message/);
});

test('fast prompt preparation reaches the actual realtime StartSession and is frozen until reconnect', async (t) => {
  const sessions = [];
  class Socket extends EventEmitter {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      const frame = decodeFrame(raw);
      if (frame.event === ClientEvent.StartSession) sessions.push(frame.payload);
      const event =
        frame.event === ClientEvent.StartConnection
          ? ServerEvent.ConnectionStarted
          : frame.event === ClientEvent.StartSession
            ? ServerEvent.SessionStarted
            : null;
      if (event)
        queueMicrotask(() => this.emit('message', encodeFrame({ event, sessionId: frame.sessionId, payload: {} })));
    }
    terminate() {
      this.readyState = 3;
      this.emit('close');
    }
  }
  let version = 7;
  let prepared = 0;
  const events = [];
  const agent = new FastSlowAgent({
    player: { abort: async () => {} },
    retrieve: async () => [],
    transcript: () => [],
    prepareRealtime: async () => {
      prepared++;
      return { systemRole: 'BASE_FAST\nSYNTHETIC_FAST_V' + version, prompt: { ...proof, role: 'fast', version } };
    },
    createRealtime: ({ systemRole = 'BASE_FAST' }) =>
      new RealtimeDialog({ apiKey: 'synthetic', WebSocketImpl: Socket, session: sessionConfig({ systemRole }) }),
    onEvent: (type, payload) => events.push({ type, payload }),
  });
  t.after(() => agent.close());
  const first = await agent.ensure();
  assert.equal(sessions[0].dialog.system_role, 'BASE_FAST\nSYNTHETIC_FAST_V7');
  version = 8;
  assert.equal(await agent.ensure(), first);
  assert.equal(prepared, 1);
  agent.resetConversation();
  useRealtime(agent, null);
  await first.close();
  await agent.ensure();
  assert.equal(sessions[1].dialog.system_role, 'BASE_FAST\nSYNTHETIC_FAST_V8');
  assert.equal(events.filter((event) => event.type === 'realtime.connected').at(-1).payload.prompt.version, 8);
});

test('the same execution is linked to the official Langfuse prompt name/version attributes', async () => {
  const observations = [];
  const startObservation = (name, attributes) => {
    const span = {
      name,
      attributes,
      update: (patch) => Object.assign(attributes, patch),
      end() {
        this.ended = true;
      },
      startObservation,
    };
    observations.push(span);
    return span;
  };
  const tracer = await createFuse(
    { LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'synthetic', LANGFUSE_SECRET_KEY: 'synthetic' },
    {
      load: async () => ({ startObservation, propagateAttributes: (_attributes, run) => run() }),
      createSdk: async () => ({ flush: async () => {} }),
    },
  );
  const callId = '10000000-0000-4000-8000-000000000005';
  tracer.onEvent('model.execution', {
    record: {
      callId,
      prompt: proof,
      context: { meetingId: 'synthetic', turnId: 'synthetic' },
      request: { model: 'claude-synthetic', system: 'SYNTHETIC_PLATFORM_V7' },
      requestHash: 'synthetic',
      sources: [],
      omissions: [],
      inputPolicy: { mode: 'share' },
      inputComposition: { version: 1, blocks: [{ kind: 'briefing', origin: 'operator_unverified' }] },
      response: { status: 200, events: [] },
      status: 'succeeded',
      startedAt: 1,
      endedAt: 2,
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await tracer.close();
  const span = observations.find((item) => item.attributes.metadata?.execution_id === callId);
  assert.deepEqual(span.attributes.prompt, { name: 'nexus-test', version: 7, isFallback: false });
  assert.equal(span.attributes.input.request.system, 'SYNTHETIC_PLATFORM_V7');
  assert.deepEqual(span.attributes.input.inputPolicy, { mode: 'share' });
  assert.equal(span.attributes.input.inputComposition.blocks[0].kind, 'briefing');
});

test('fast generations bind the connected session prompt and builtin fallbacks never bind a platform version', async () => {
  const observations = [];
  const startObservation = (name, attributes) => {
    const span = {
      name,
      attributes,
      update: (patch) => Object.assign(attributes, patch),
      end() {
        this.ended = true;
      },
      startObservation,
    };
    observations.push(span);
    return span;
  };
  const tracer = await createFuse(
    { LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'synthetic', LANGFUSE_SECRET_KEY: 'synthetic' },
    {
      load: async () => ({ startObservation, propagateAttributes: (_attributes, run) => run() }),
      createSdk: async () => ({ flush: async () => {} }),
    },
  );
  for (const fallback of [false, true]) {
    tracer.onEvent('realtime.prompt.trace', {
      systemRole: 'ACTUAL_CONNECTED_SYSTEM',
      prompt: {
        ...proof,
        role: 'fast',
        ...(fallback
          ? { source: 'builtin', name: null, version: null, isFallback: true, reason: 'PROMPT_FETCH_FAILED' }
          : {}),
      },
    });
    const answerId = fallback ? 'fallback' : 'success';
    tracer.onEvent('question.accepted', { answerId, question: '公开合成问题' });
    tracer.onEvent('answer.context', { answerId, items: [] });
    tracer.onEvent('answer.generated', { answerId, text: '合成回答' });
  }
  await new Promise((resolve) => setImmediate(resolve));
  await tracer.close();
  const generations = observations.filter((item) => item.name === 'model:volcengine/doubao-realtime');
  assert.equal(generations.length, 2);
  assert.deepEqual(generations[0].attributes.prompt, { name: 'nexus-test', version: 7, isFallback: false });
  assert.equal(generations[0].attributes.metadata.prompt_binding, 'realtime_session');
  assert.equal(generations[0].attributes.input.system, 'ACTUAL_CONNECTED_SYSTEM');
  assert.equal(generations[1].attributes.prompt, undefined);
  assert.equal(generations[1].attributes.metadata.prompt.reason, 'PROMPT_FETCH_FAILED');
});
