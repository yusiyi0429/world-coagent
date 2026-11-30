import test from 'node:test';
import assert from 'node:assert/strict';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { finishSpokenAnswer, markSpeaking, raiseCorrection, useRealtime } from './helpers/fast-slow-internals.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const watched = new Set([
  'slow.hand_raised',
  'slow.deferred',
  'slow.hand_called',
  'supplement.started',
  'slow.outcome',
  'slow.to_chat',
  'slow.cancelled',
  'slow.kept',
]);
const analysis = '发布前要注意什么？';
const supplement = '补充一点：上线前要做回归。';

function fixture(options = {}) {
  let now = 10000;
  const deadlines = new Map();
  const log = [];
  const brains = [];
  const names = new Map();
  const timers = {
    setTimeout(callback, delay) {
      const id = Symbol();
      deadlines.set(id, { at: now + delay, callback });
      return id;
    },
    clearTimeout(id) {
      deadlines.delete(id);
    },
  };
  const agent = new FastSlowAgent({
    clock: () => now,
    timers,
    createRealtime: () => {
      throw Error('Unexpected realtime connection');
    },
    player: { async end() {}, async abort() {} },
    retrieve: async () => [],
    transcript: () => [],
    slowBrain: () => new Promise((resolve) => brains.push(resolve)),
    onEvent: (type, payload) => {
      if (watched.has(type)) log.push([type, payload]);
    },
    onBoard: (patch) => {
      if ('hand' in patch || ['waiting', 'preparing', 'listening'].includes(patch.phase)) log.push(['board', patch]);
    },
    onChat: (message) => log.push(['chat', message.text]),
    ...options,
  });
  useRealtime(agent, { ready: true, ragText() {}, textQuery() {}, async close() {} });
  const label = (payload) => {
    if (!payload || typeof payload !== 'object' || !('answerId' in payload)) return payload;
    const { turnId, ...rest } = payload;
    const id = rest.answerId;
    return { ...rest, answerId: names.get(id) ?? (String(id).startsWith('fact:') ? 'fact' : id) };
  };
  return {
    agent,
    trace: () => log.map(([type, payload]) => [type, label(payload)]),
    async advance(ms) {
      const until = now + ms;
      while (true) {
        const next = [...deadlines].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        deadlines.delete(next[0]);
        now = next[1].at;
        next[1].callback();
        await flush();
      }
      now = until;
      await flush();
    },
    async ask(name, question) {
      await agent.handleQuestion(question, { byButton: true });
      names.set(agent.turn.id, name);
    },
    async answer(name, question) {
      await this.ask(name, question);
      agent.turn.spoken = '先说结论。';
      finishSpokenAnswer(agent);
      await flush();
    },
    async think(index, result = {}) {
      brains[index]({ supplement: true, speech: supplement, chat: '详细：回归测试清单。', topic: '发布', ...result });
      await flush();
      await flush();
    },
    othersSpeak() {
      agent.pushAudio(Buffer.alloc(640, 0x7f));
      agent.onContextEntry({ text: '我觉得我们还要再看看排期的问题', startMs: now, final: true });
    },
  };
}

test('a ready supplement follows its own fast answer straight on', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  await f.think(0);
  assert.deepEqual(f.trace(), [['supplement.started', { answerId: 'q1', text: supplement }]]);
  assert.equal(f.agent.turn.via, 'after_answer');
});

test('once someone else took the floor the supplement raises a hand and returns to its topic at a pause', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  f.othersSpeak();
  await f.think(0);
  await f.advance(2900);
  assert.deepEqual(f.trace(), [
    ['slow.hand_raised', { answerId: 'q1', reason: 'floor_taken' }],
    ['board', { hand: { topic: '发布' } }],
  ]);
  await f.advance(600);
  assert.deepEqual(f.trace().slice(2), [
    ['board', { hand: null }],
    ['supplement.started', { answerId: 'q1', text: '关于刚才的「发布」，' + supplement }],
  ]);
  assert.equal(f.agent.turn.via, 'raised_pause');
});

test('a supplement ready after its window raises a hand and speaks at the next pause', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  await f.advance(26000);
  await f.think(0);
  await f.advance(2500);
  assert.deepEqual(f.trace(), [
    ['slow.hand_raised', { answerId: 'q1', reason: 'too_late' }],
    ['board', { hand: { topic: '发布' } }],
    ['board', { hand: null }],
    ['supplement.started', { answerId: 'q1', text: supplement }],
  ]);
  assert.equal(f.agent.turn.via, 'raised_pause');
});

test('a result long after its question raises a hand at once', async () => {
  const f = fixture();
  await f.ask('q1', analysis);
  await f.advance(46000);
  await f.think(0);
  assert.deepEqual(f.trace(), [
    ['slow.hand_raised', { answerId: 'q1', reason: 'result_too_late' }],
    ['board', { hand: { topic: '发布' } }],
  ]);
});

test('a raised hand that never gets a gap gives the full version to the chat', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  f.othersSpeak();
  await f.think(0);
  markSpeaking(f.agent);
  await f.advance(91000);
  assert.deepEqual(f.trace(), [
    ['slow.hand_raised', { answerId: 'q1', reason: 'floor_taken' }],
    ['board', { hand: { topic: '发布' } }],
    ['board', { hand: null }],
    [
      'slow.outcome',
      {
        answerId: 'q1',
        outcome: 'chat',
        reason: 'never_got_a_gap',
        raised: true,
        waitedMs: 90300,
        sinceQuestionMs: 90300,
      },
    ],
    ['slow.to_chat', { answerId: 'q1', reason: 'never_got_a_gap', chars: 10 }],
    ['chat', '详细：回归测试清单。'],
  ]);
});

test('calling on Nexus while its hand is up says the raised thought now', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  f.othersSpeak();
  await f.think(0);
  await f.agent.handleQuestion('Nexus 你说', { byButton: true });
  assert.deepEqual(f.trace(), [
    ['slow.hand_raised', { answerId: 'q1', reason: 'floor_taken' }],
    ['board', { hand: { topic: '发布' } }],
    ['slow.hand_called', { answerId: 'q1', invitation: 'Nexus 你说', topic: '发布' }],
    ['board', { hand: null }],
    ['supplement.started', { answerId: 'q1', text: '关于刚才的「发布」，' + supplement }],
  ]);
  assert.equal(f.agent.turn.via, 'called_on');
});

test('a waiting thought overtaken by a new question waits until that question is answered', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  markSpeaking(f.agent);
  await f.think(0);
  await f.advance(61000);
  await f.answer('q2', '那回滚怎么做？');
  await f.advance(3500);
  assert.deepEqual(f.trace(), [
    ['slow.hand_raised', { answerId: 'q1', reason: 'too_late' }],
    ['board', { hand: { topic: '发布' } }],
    ['slow.kept', { answerId: 'q1', reason: 'new_question_result_to_chat' }],
    ['board', { hand: null }],
    ['slow.deferred', { answerId: 'q1', reason: 'new_question' }],
  ]);
  await f.think(1, { supplement: false, speech: '', chat: '' });
  await f.advance(3500);
  assert.deepEqual(f.trace().slice(5), [
    ['slow.outcome', { answerId: 'q2', outcome: 'not_needed', reason: 'no_supplement' }],
    ['board', { hand: { topic: '发布' } }],
    ['board', { hand: null }],
    ['supplement.started', { answerId: 'q1', text: supplement }],
  ]);
});

test('a held thought released after the conversation moved on is deferred as topic changed', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  await f.answer('q2', '那回滚怎么做？');
  await f.think(0);
  await f.think(1, { supplement: false, speech: '', chat: '', relation: 'not_for_nexus' });
  await f.advance(3500);
  assert.deepEqual(f.trace(), [
    ['slow.kept', { answerId: 'q1', reason: 'awaiting_relation' }],
    ['slow.kept', { answerId: 'q1', reason: 'held_for_relation' }],
    ['slow.kept', { answerId: 'q1', reason: 'new_question' }],
    ['slow.deferred', { answerId: 'q1', reason: 'topic_changed' }],
    ['slow.hand_raised', { answerId: 'q1', reason: 'topic_changed' }],
    ['board', { hand: { topic: '发布' } }],
    ['board', { hand: null }],
    ['supplement.started', { answerId: 'q1', text: supplement }],
    ['slow.outcome', { answerId: 'q2', outcome: 'not_needed', reason: 'no_supplement' }],
  ]);
  assert.equal(f.agent.turn.via, 'raised_pause');
});

test('waiting for a speech gap shows the wait and speaks once the room is quiet', async () => {
  const f = fixture({ waitForSpeechGap: true });
  await f.answer('q1', analysis);
  f.agent.pushAudio(Buffer.alloc(640, 0x7f));
  await f.think(0);
  assert.ok(f.agent.waitingGapItem);
  await f.advance(2500);
  assert.equal(f.agent.waitingGapItem, null);
  assert.deepEqual(f.trace(), [
    ['board', { phase: 'waiting', label: '等待发言' }],
    ['board', { phase: 'preparing', label: '准备发言' }],
    ['supplement.started', { answerId: 'q1', text: supplement }],
  ]);
  assert.equal(f.agent.turn.via, 'quiet_gap');

  const interrupted = fixture({ waitForSpeechGap: true });
  await interrupted.answer('q1', analysis);
  interrupted.agent.pushAudio(Buffer.alloc(640, 0x7f));
  await interrupted.think(0);
  assert.ok(interrupted.agent.waitingGapItem);
  markSpeaking(interrupted.agent);
  await interrupted.advance(300);
  assert.equal(interrupted.agent.waitingGapItem, null);
});

test("a participant's correction speaks at a pause, and expires unsaid when no pause comes", async () => {
  const spoken = fixture();
  raiseCorrection(spoken.agent, { speech: '交付日期是周五。' });
  assert.deepEqual(spoken.trace(), [
    ['slow.hand_raised', { answerId: 'fact', reason: 'participant_fact' }],
    ['board', { hand: { topic: '核对一个事实' } }],
    ['board', { hand: null }],
    ['supplement.started', { answerId: 'fact', text: '更正一下：交付日期是周五。' }],
  ]);
  assert.equal(spoken.agent.turn.via, 'raised_correction');

  const expired = fixture();
  markSpeaking(expired.agent);
  raiseCorrection(expired.agent, { speech: '交付日期是周五。' });
  await expired.advance(91000);
  assert.deepEqual(expired.trace(), [
    ['slow.hand_raised', { answerId: 'fact', reason: 'participant_fact' }],
    ['board', { hand: { topic: '核对一个事实' } }],
    ['board', { hand: null }],
  ]);
});

test('closing drops what is still waiting to be said', async () => {
  const f = fixture();
  await f.answer('q1', analysis);
  markSpeaking(f.agent);
  await f.think(0);
  f.othersSpeak();
  await f.advance(400);
  await f.agent.close();
  assert.deepEqual(f.trace(), [
    ['slow.hand_raised', { answerId: 'q1', reason: 'floor_taken' }],
    ['board', { hand: { topic: '发布' } }],
    ['slow.cancelled', { answerId: 'q1', reason: 'closing' }],
    [
      'slow.outcome',
      { answerId: 'q1', outcome: 'dropped', reason: 'closing', raised: true, waitedMs: 400, sinceQuestionMs: 400 },
    ],
    ['board', { hand: null }],
  ]);
  assert.equal(f.agent.state().slowQueue, 0);
});
