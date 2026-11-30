import test from 'node:test';
import assert from 'node:assert/strict';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { useRealtime } from './helpers/fast-slow-internals.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const deepQuestion = '请深入分析一下发布风险';

function fixture({ busy = false, companyAvailable = () => true } = {}) {
  const events = [],
    chat = [],
    runs = [],
    cancels = [];
  let resets = 0;
  let now = 1000;
  const deepThink = {
    limitMs: 300000,
    busy: () => busy,
    run: (input) =>
      new Promise((resolve, reject) => {
        runs.push({ input, resolve, reject });
      }),
    cancel: (reason) => cancels.push(reason),
    reset: () => resets++,
  };
  const agent = new FastSlowAgent({
    deepThink,
    companyAvailable,
    clock: () => now,
    createRealtime: () => {
      throw Error('Unexpected realtime connection');
    },
    player: { async end() {}, async abort() {} },
    retrieve: async () => [],
    transcript: () => [
      { id: 't1', startMs: 900, payload: { startMs: 900, participantName: '甲', text: '先讨论发布' } },
    ],
    slowBrain: () => new Promise(() => {}),
    timers: { setTimeout: () => 0, clearTimeout() {} },
    onEvent: (type, payload) => events.push({ type, payload }),
    onChat: (message) => chat.push(message),
  });
  useRealtime(agent, { ready: true, ragText() {}, textQuery() {}, async close() {} });
  return {
    agent,
    events,
    chat,
    runs,
    cancels,
    resets: () => resets,
    advance: (ms) => {
      now += ms;
    },
  };
}
const ofType = (events, type) => events.filter((event) => event.type === type).map((event) => event.payload);

test('a deep question starts research with the question, meeting transcript and turn context', async () => {
  const { agent, events, runs } = fixture();
  await agent.handleQuestion(deepQuestion, { byButton: true });
  assert.equal(runs.length, 1);
  const answerId = agent.turn.id;
  assert.deepEqual(ofType(events, 'deep.started'), [{ answerId }]);
  assert.equal(runs[0].input.question, deepQuestion);
  assert.equal(runs[0].input.answerId, answerId);
  assert.equal(runs[0].input.executionContext.turnId, answerId);
  assert.match(runs[0].input.transcript, /先讨论发布/);
  assert.equal(await runs[0].input.validateInput(), true);
});

test('a plain question does not start research', async () => {
  const { agent, events, runs } = fixture();
  await agent.handleQuestion('发布定在哪天？', { byButton: true });
  assert.equal(runs.length, 0);
  assert.deepEqual(ofType(events, 'deep.started'), []);
});

test('research is skipped while the thinker is busy or company data is closed', async () => {
  const busy = fixture({ busy: true });
  await busy.agent.handleQuestion(deepQuestion, { byButton: true });
  assert.deepEqual(ofType(busy.events, 'deep.skipped'), [{ answerId: busy.agent.turn.id, reason: 'busy' }]);
  assert.equal(busy.runs.length, 0);
  const closed = fixture({ companyAvailable: () => false });
  await closed.agent.handleQuestion(deepQuestion, { byButton: true });
  assert.equal(ofType(closed.events, 'deep.skipped')[0].reason, 'company_closed');
  assert.equal(closed.runs.length, 0);
});

test('failed research is reported, settled once and written to the meeting chat', async () => {
  const { agent, events, chat, runs, advance } = fixture();
  await agent.handleQuestion(deepQuestion, { byButton: true });
  const answerId = agent.turn.id;
  advance(4000);
  runs[0].reject(Object.assign(Error('boom'), { code: 'DEEP_TIME_LIMIT', record: { runId: 'r1' } }));
  await flush();
  assert.deepEqual(ofType(events, 'deep.failed'), [
    { answerId, code: 'DEEP_TIME_LIMIT', reason: null, runId: 'r1', conversationId: null, timing: null },
  ]);
  assert.deepEqual(ofType(events, 'deep.outcome'), [
    { answerId, outcome: 'failed', reason: 'DEEP_TIME_LIMIT', ms: 4000, record: { runId: 'r1' } },
  ]);
  assert.equal(chat.length, 1);
  assert.match(chat[0].text, /没在 5 分钟内查完/);
  assert.deepEqual(agent.deepReport(), {
    started: 1,
    finished: 1,
    withinLimit: 0,
    avgMs: 4000,
    spoken: 0,
    chat: 0,
    failed: 1,
    cancelled: 0,
    unsaid: 0,
    limitMs: 300000,
  });
});

test('research with only a written answer goes to the chat', async () => {
  const { agent, events, chat, runs } = fixture();
  await agent.handleQuestion(deepQuestion, { byButton: true });
  const answerId = agent.turn.id;
  runs[0].resolve({
    record: { runId: 'r2', conversationId: 'c2', timing: { totalMs: 1 } },
    speech: '',
    chat: '书面结论',
  });
  await flush();
  assert.deepEqual(ofType(events, 'deep.finished'), [
    { answerId, ms: 0, runId: 'r2', conversationId: 'c2', timing: { totalMs: 1 } },
  ]);
  assert.equal(ofType(events, 'deep.outcome')[0].outcome, 'chat');
  assert.equal(ofType(events, 'deep.outcome')[0].reason, 'nothing_to_say');
  assert.deepEqual(
    ofType(events, 'slow.to_chat').map((event) => event.reason),
    ['deep_written'],
  );
  assert.equal(chat.at(-1).text, '书面结论');
});

test('research with something to say raises a hand', async () => {
  const { agent, events, runs } = fixture();
  await agent.handleQuestion(deepQuestion, { byButton: true });
  const answerId = agent.turn.id;
  runs[0].resolve({ record: { runId: 'r3' }, speech: '风险在于交付窗口。', chat: '详细依据' });
  await flush();
  assert.deepEqual(ofType(events, 'slow.hand_raised'), [{ answerId, reason: 'deep_ready' }]);
  assert.equal(agent.deepReport().finished, 1);
});

test('research finishing after the meeting closed is settled as unsaid', async () => {
  const { agent, events, runs, cancels } = fixture();
  await agent.handleQuestion(deepQuestion, { byButton: true });
  await agent.close();
  assert.deepEqual(cancels, ['closing']);
  runs[0].resolve({ record: { runId: 'r4' }, speech: '迟到的结论' });
  await flush();
  assert.equal(ofType(events, 'deep.outcome')[0].outcome, 'meeting_ended');
  assert.equal(agent.deepReport().unsaid, 1);
});

test('stop key cancels research and a reset clears the report', async () => {
  const { agent, runs, cancels, resets } = fixture();
  await agent.handleQuestion(deepQuestion, { byButton: true });
  agent.stop('stop_key');
  assert.deepEqual(cancels, ['stop_key']);
  runs[0].reject(Object.assign(Error('cancelled'), { code: 'DEEP_CANCELLED', reason: 'stop_key' }));
  await flush();
  assert.equal(agent.deepReport().cancelled, 1);
  agent.resetDeep();
  assert.equal(resets(), 1);
  assert.equal(agent.deepReport().started, 0);
});
