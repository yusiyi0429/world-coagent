import test from 'node:test';
import assert from 'node:assert/strict';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { finishSpokenAnswer, raiseCorrection, useRealtime } from './helpers/fast-slow-internals.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(overrides = {}) {
  const events = [],
    chat = [],
    queries = [];
  const agent = new FastSlowAgent({
    createRealtime: () => {
      throw Error('Unexpected realtime connection');
    },
    player: { async end() {}, async abort() {} },
    retrieve: async () => [],
    transcript: () => [{ id: 't1', startMs: 1, payload: { startMs: 1, participantName: '甲', text: '讨论发布状态' } }],
    slowBrain: () => new Promise(() => {}),
    timers: { setTimeout: () => 0, clearTimeout() {} },
    onEvent: (type, payload) => events.push({ type, payload }),
    onChat: (message) => chat.push(message),
    ...overrides,
  });
  useRealtime(agent, { ready: true, ragText() {}, textQuery: (text) => queries.push(text), async close() {} });
  return { agent, events, chat, queries };
}
const ofType = (events, type) => events.filter((event) => event.type === type).map((event) => event.payload);

async function answer(agent, question, spoken) {
  await agent.handleQuestion(question, { byButton: true });
  const answerId = agent.turn.id;
  agent.turn.spoken = spoken;
  finishSpokenAnswer(agent);
  await flush();
  return answerId;
}

test('a wrong fact in the spoken answer is checked and corrected aloud next', async () => {
  const checks = [];
  const { agent, events } = fixture({
    checkAnswer: async (input) => {
      checks.push(input);
      return { speech: '状态是验收中。' };
    },
  });
  const answerId = await answer(agent, '现在是什么状态？', '状态是已上线。');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].answerId, answerId);
  assert.equal(checks[0].question, '现在是什么状态？');
  assert.equal(checks[0].text, '状态是已上线。');
  assert.match(checks[0].transcript, /讨论发布状态/);
  assert.deepEqual(ofType(events, 'answer.correction_ready'), [
    { answerId, speech: '更正一下：状态是验收中。', from: 'answer_check' },
  ]);
});

test('a check that finds nothing says nothing', async () => {
  const { agent, events } = fixture({ checkAnswer: async () => null });
  await answer(agent, '现在是什么状态？', '状态是验收中。');
  assert.deepEqual(ofType(events, 'answer.correction_ready'), []);
});

test('a correction found after a newer question is written to the chat instead of spoken', async () => {
  let finishCheck;
  const { agent, events, chat } = fixture({
    checkAnswer: () =>
      new Promise((resolve) => {
        finishCheck = resolve;
      }),
  });
  const answerId = await answer(agent, '现在是什么状态？', '状态是已上线。');
  await agent.handleQuestion('那负责人是谁？', { byButton: true });
  finishCheck({ speech: '更正一下：状态是验收中。' });
  await flush();
  assert.deepEqual(ofType(events, 'answer.correction_ready'), []);
  assert.deepEqual(
    ofType(events, 'slow.to_chat').filter((event) => event.answerId === answerId),
    [{ answerId, reason: 'superseded_correction', chars: '更正一下：状态是验收中。'.length }],
  );
  assert.equal(chat.at(-1).text, '更正一下：状态是验收中。');
});

test('the self check runs once the slow brain is done and queues its correction', async () => {
  const selfChecks = [];
  const { agent, events } = fixture({
    slowBrain: async () => ({ supplement: false, speech: '', chat: '' }),
    selfCheck: async (input) => {
      selfChecks.push(input);
      return { speech: '负责人是小李。' };
    },
  });
  const answerId = await answer(agent, '负责人是谁？', '负责人是小王。');
  await flush();
  assert.equal(selfChecks.length, 1);
  assert.equal(selfChecks[0].answer, '负责人是小王。');
  assert.equal(selfChecks[0].answerId, answerId);
  assert.deepEqual(ofType(events, 'answer.correction_ready'), [
    { answerId, speech: '更正一下：负责人是小李。', from: 'self_check' },
  ]);
});

test("a participant's wrong fact raises a hand with a correction", async () => {
  const { agent, events } = fixture();
  assert.equal(raiseCorrection(agent, { speech: '交付日期是周五。' }), true);
  const raised = ofType(events, 'slow.hand_raised');
  assert.equal(raised.length, 1);
  assert.equal(raised[0].reason, 'participant_fact');
  assert.match(raised[0].answerId, /^fact:/);
  await agent.close();
  assert.equal(raiseCorrection(agent, { speech: '交付日期是周五。' }), false);
});
