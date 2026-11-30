import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FastSlowAgent } from '../packages/meeting/src/fast-slow.mjs';
import { createSlowBrain } from '../packages/meeting/src/slow-brain.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { fastslowRecordedEventTypes } from '../packages/meeting/src/fastslow-event-policy.mjs';
import { createLocalApp } from '../apps/local/app.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const output = JSON.stringify({ supplement: false, speech: '', chat: '' });
function responseFor(model) {
  const events = model.includes('claude')
    ? [{ type: 'content_block_delta', delta: { type: 'text_delta', text: output } }, { type: 'message_stop' }]
    : [
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: output }] }],
          },
        },
      ];
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
}
function setup(model, options = {}) {
  const store = new MeetingStore();
  const meeting = store.create();
  const session = new MeetingSession(store, meeting.id, { projectMessages: true });
  const bodies = [];
  let audienceVersion = 1;
  const slowBrain = createSlowBrain({
    key: 'synthetic-key',
    base: 'https://synthetic.invalid/openai/v1',
    model,
    redact: (text) => String(text).replaceAll('synthetic-private-detail', '[redacted]'),
    transport: async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (options.failFirst && bodies.length % 2 === 1) return new Response('', { status: 413 });
      return responseFor(body.model);
    },
  });
  const agent = new FastSlowAgent({
    createRealtime: () => {
      throw Error('Unexpected realtime connection');
    },
    player: {
      async end() {
        return 320;
      },
      async abort() {},
    },
    retrieve: async () => [],
    transcript: () => [],
    slowBrain,
    messageWindow: () => session.messageWindow(),
    capturePreparedContext: () => ({ audienceVersion }),
    validatePreparedContext: (scope) => scope?.audienceVersion === audienceVersion,
    timers: {
      setTimeout() {
        return 0;
      },
      clearTimeout() {},
    },
    onEvent: (type, payload) => {
      if (type.startsWith('slow.')) session.recordReasoningTool(type, payload);
      if (fastslowRecordedEventTypes.includes(type)) session.append('fastslow.' + type, payload);
    },
  });
  agent.rt = { ready: true, ragText() {} };
  return { agent, session, bodies, revoke: () => audienceVersion++ };
}
async function deliverFirst(fixture) {
  const { agent } = fixture;
  await agent.handleQuestion('请说明两个步骤', { byButton: true });
  await flush();
  const turn = agent.turn;
  turn.spoken = '第一步核对，第二步复盘。';
  turn.firstAudioAt = agent.clock();
  agent.audioStats(turn).writtenBytes = 640;
  agent.speaking = true;
  agent.allowedReplies.add('audio');
  agent.onTtsEnded({ reply_id: 'audio' }, true);
  await flush();
}

for (const model of ['claude-synthetic', 'responses-synthetic']) {
  test(model + ': accepted turns and verified delivery reach the actual transport as roles', async () => {
    const fixture = setup(model);
    await deliverFirst(fixture);
    fixture.session.append('fastslow.answer.generated', { answerId: randomUUID(), text: '未播出的草稿尾巴' });
    await fixture.agent.handleQuestion('第二步是什么？synthetic-private-detail', { byButton: true });
    await flush();
    const body = fixture.bodies.at(-1);
    const messages = body.messages ?? body.input;
    assert.deepEqual(
      messages.map((message) => message.role),
      ['user', 'assistant', 'user'],
    );
    assert.match(messages[1].content, /第二步复盘/);
    assert.doesNotMatch(JSON.stringify(body), /未播出的草稿尾巴|synthetic-private-detail/);
    assert.ok(
      Array.isArray(messages.at(-1).content),
      'source data and the current question must be separate content blocks',
    );
    assert.match(messages.at(-1).content.at(-1).text, /第二步是什么/);
    assert.match(messages.at(-1).content[0].text, /来源数据/);
    assert.equal(model.includes('claude') ? body.output_config.effort : body.reasoning.effort, 'medium');
    assert.equal(
      messages.some((message) => message.role === 'tool' || message.tool_calls),
      false,
    );
    fixture.agent.stop('operator_reset');
  });
}

test('audience revocation removes old question and delivered content before a new request', async () => {
  const fixture = setup('claude-synthetic');
  await deliverFirst(fixture);
  fixture.revoke();
  await fixture.agent.handleQuestion('现在重新回答', { byButton: true });
  await flush();
  const body = fixture.bodies.at(-1);
  assert.deepEqual(
    body.messages.map((message) => message.role),
    ['user'],
  );
  assert.doesNotMatch(JSON.stringify(body), /第一步核对|请说明两个步骤/);
  fixture.agent.stop('operator_reset');
});

test('HTTP running entry forwards newly accepted turns into the next model request', { timeout: 6000 }, async (t) => {
  const requests = [];
  const executions = [];
  const services = createMockServices();
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'claude-synthetic',
    transport: async (_url, { body }) => {
      requests.push(JSON.parse(body));
      return responseFor('claude-synthetic');
    },
  });
  services.slowBrain = async (input) => {
    const result = await slow(input);
    executions.push(...result.trace.executions);
    return result;
  };
  const app = createLocalApp({ mode: 'mock', services });
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (path, text) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  const until = async (check) => {
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('Runtime entry did not complete synthetic playback');
  };
  assert.equal((await post('/api/question', '测试接口何时交付？')).status, 202);
  await until(() => app.state().events.some((event) => event.type === 'answer.delivered'));
  assert.equal((await post('/api/question', '接着说明刚才的交付安排')).status, 202);
  await until(() => requests.length === 2);
  assert.deepEqual(
    requests[1].messages.map((message) => message.role),
    ['user', 'assistant', 'user'],
  );
  assert.match(requests[1].messages[1].content, /周五/);
  const evidencePath = '/api/executions/' + executions[1].callId;
  const evidenceResponse = await fetch(base + evidencePath);
  assert.equal(evidenceResponse.status, 200);
  const evidence = await evidenceResponse.json();
  assert.deepEqual(evidence.record.request, requests[1]);
  assert.equal(evidence.persistence, 'volatile');
  assert.doesNotMatch(JSON.stringify(app.state()), /requestHash|response.*message_stop/);
  await post('/api/reset', '');
  assert.equal((await fetch(base + evidencePath)).status, 404);
  assert.equal((await post('/api/question', '现在的新问题')).status, 202);
  await until(() => requests.length === 3);
  assert.deepEqual(
    requests[2].messages.map((message) => message.role),
    ['user'],
  );
  assert.doesNotMatch(JSON.stringify(requests[2]), /测试接口何时交付/);
});

test('each input-too-long retry preserves role boundaries and redaction', async () => {
  const fixture = setup('claude-synthetic', { failFirst: true });
  await deliverFirst(fixture);
  fixture.bodies.length = 0;
  await fixture.agent.handleQuestion('第二步是什么？synthetic-private-detail', { byButton: true });
  await flush();
  assert.equal(fixture.bodies.length, 2);
  for (const body of fixture.bodies) {
    assert.deepEqual(
      body.messages.map((message) => message.role),
      ['user', 'assistant', 'user'],
    );
    assert.doesNotMatch(JSON.stringify(body), /synthetic-private-detail/);
  }
  fixture.agent.stop('operator_reset');
});
