import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { bufferedAudioFrames, markSpeaking, setCurrentTurn } from './helpers/fast-slow-internals.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const frame = (marker) => {
  const pcm = Buffer.alloc(640);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(1000 + marker, offset);
  return pcm;
};
const longQuestion = '请把这个季度的交付风险、负责人和排期变化逐条说明'.repeat(9);

function fixture({ open = async () => {}, pushAudio = null, createRealtime = null, ...options } = {}) {
  let now = 10000;
  const deadlines = new Map();
  const events = [];
  const boards = [];
  const sent = [];
  const lookups = [];
  const fallback = [];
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
  const realtime = Object.assign(new EventEmitter(), {
    ready: true,
    open,
    close() {},
    ragText() {},
    textQuery() {},
    pushAudio:
      pushAudio ??
      ((pcm) => {
        sent.push(pcm.readInt16LE(0) && pcm.readInt16LE(0) - 1000);
      }),
  });
  const agent = new FastSlowAgent({
    clock: () => now,
    timers,
    createRealtime: createRealtime ?? (() => realtime),
    player: {
      async write(_buffer, start) {
        start();
      },
      async end() {},
      async abort() {},
    },
    retrieve: (query, { signal } = {}) => {
      lookups.push({ query, signal });
      return Promise.resolve([]);
    },
    transcript: () => [],
    speakFallback: async (text) => fallback.push(text),
    onEvent: (type, payload) => events.push({ type, payload, at: now }),
    onBoard: (patch) => boards.push(patch),
    ...options,
  });
  const of = (type) => events.filter((event) => event.type === type).map((event) => event.payload);
  return {
    agent,
    realtime,
    events,
    boards,
    sent,
    lookups,
    fallback,
    of,
    windows: () =>
      events
        .filter((event) => event.type === 'window.opened' || event.type === 'window.closed')
        .map((event) => [event.type.slice(7), event.payload.reason]),
    questions: () => of('question.accepted').map((payload) => payload.question),
    now: () => now,
    async call(text, startMs = now) {
      agent.onContextEntry({ text, startMs, endMs: startMs, final: true });
      await flush();
    },
    async ask(text) {
      realtime.emit('asrInfo', {});
      realtime.emit('asr', { results: [{ text }] });
      realtime.emit('asrEnded');
      await flush();
    },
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
  };
}

test('a call replays the meeting audio from half a second before the name, and the ring keeps twelve seconds', async () => {
  const f = fixture();
  for (const at of [0, 2000, 9000, 9400, 9700, 10000]) f.agent.pushAudio(frame(at / 100), at);
  await f.call('Nexus 十月目标是什么');
  assert.deepEqual(f.sent, [94, 97, 100]);
  f.agent.pushAudio(frame(140), 14000);
  assert.deepEqual(f.sent, [94, 97, 100, 140]);
  assert.equal(bufferedAudioFrames(f.agent), 6);
});

test('after the button is released and its tail is in, only silence reaches the model', async () => {
  const f = fixture();
  f.agent.pttDown();
  await flush();
  f.agent.pushAudio(frame(1), f.now());
  f.agent.pttUp();
  await f.advance(1000);
  f.agent.pushAudio(frame(2), f.now());
  assert.deepEqual(f.sent, [1, 0]);
  await f.advance(4000);
  assert.deepEqual(f.windows(), [
    ['opened', 'ptt'],
    ['closed', 'ptt_no_speech'],
  ]);
});

test('a stale connection does not feed a window that has already closed', async () => {
  let connected;
  const f = fixture({ open: () => new Promise((resolve) => (connected = resolve)) });
  f.agent.pushAudio(frame(1), f.now());
  await f.call('Nexus 十月目标是什么');
  f.agent.setWakeMode('ptt');
  connected();
  await flush();
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.windows(), [
    ['opened', 'wake'],
    ['closed', 'mode_changed'],
  ]);
  assert.deepEqual(f.of('wake_mode'), [{ mode: 'ptt' }]);
});

test('an unreachable voice channel closes the window and says so', async () => {
  const f = fixture({
    createRealtime: () => {
      throw Error('down');
    },
  });
  await f.call('Nexus 十月目标是什么');
  await flush();
  assert.deepEqual(f.windows(), [
    ['opened', 'wake'],
    ['closed', 'realtime_unavailable'],
  ]);
  assert.deepEqual(f.fallback, ['语音通道暂时没接上，请稍后再试。']);
  assert.deepEqual(f.boards.at(-1), { clearAnswer: true, phase: 'error', label: '语音暂未接通' });
});

test('a failed audio send closes the window', async () => {
  const f = fixture({
    pushAudio: () => {
      throw Object.assign(Error('broken'), { code: 'SOCKET_GONE' });
    },
  });
  f.agent.pushAudio(frame(1), f.now());
  await f.call('Nexus 十月目标是什么');
  assert.deepEqual(f.of('realtime.audio_failed'), [{ code: 'SOCKET_GONE' }]);
  assert.deepEqual(f.windows(), [
    ['opened', 'wake'],
    ['closed', 'audio_failed'],
  ]);
  assert.deepEqual(f.boards.at(-1), { clearAnswer: true, phase: 'error', label: '语音暂未接通' });
});

test('a call with nothing said closes after the follow-up time, and the same utterance does not call again', async () => {
  const f = fixture();
  await f.call('Nexus', 10000);
  await f.advance(6999);
  assert.deepEqual(f.windows(), [['opened', 'wake']]);
  await f.advance(1);
  assert.deepEqual(f.windows(), [
    ['opened', 'wake'],
    ['closed', 'no_question'],
  ]);
  assert.deepEqual(f.boards.at(-1), { clearAnswer: true, phase: 'listening', label: '继续听会' });
  await f.call('Nexus', 10000);
  assert.equal(f.windows().length, 2);
});

test('calling the name over an answer interrupts once per utterance', async () => {
  const f = fixture();
  await f.call('Nexus', 10000);
  await f.advance(7000);
  setCurrentTurn(f.agent, { id: 'a1', kind: 'answer', done: false, timing: {} });
  markSpeaking(f.agent);
  await f.call('Nexus 我换个问题', 10000);
  assert.deepEqual(f.of('answer.superseded'), []);
  await f.call('Nexus 我换个问题', 17000);
  assert.deepEqual(f.of('answer.superseded'), [{ answerId: 'a1', reason: 'interrupted_by_name' }]);
  assert.deepEqual(f.windows().at(-1), ['opened', 'wake_interrupt']);
});

test('a trailing name calls only when the words before it do not describe Nexus', async () => {
  const f = fixture();
  await f.call('这个功能叫 Nexus');
  assert.deepEqual(f.windows(), []);
  await f.call('你怎么看，Nexus？');
  assert.deepEqual(f.windows(), [['opened', 'wake']]);
});

test('speaking to the model during the wake acknowledgement drops the acknowledgement', async () => {
  const f = fixture();
  await f.call('Nexus');
  setCurrentTurn(f.agent, { id: 'w1', kind: 'wake', done: false, timing: {} });
  markSpeaking(f.agent);
  f.realtime.emit('asrInfo', {});
  assert.deepEqual(f.of('answer.superseded'), [{ answerId: 'w1', reason: 'question_during_ack' }]);
});

test('the asker continuing within the grace makes one question, at most twice', async () => {
  const f = fixture();
  await f.call('Nexus');
  await f.ask('总结一下讨论');
  await f.advance(500);
  await f.ask('重点是风险');
  await f.advance(500);
  await f.ask('还有排期');
  await f.ask('下一个问题');
  assert.deepEqual(f.questions(), [
    '总结一下讨论',
    '总结一下讨论 重点是风险',
    '总结一下讨论 重点是风险 还有排期',
    '下一个问题',
  ]);
});

test('a long question is not merged with what follows it', async () => {
  const f = fixture();
  await f.call('Nexus');
  await f.ask(longQuestion);
  await f.ask('重点是风险');
  assert.deepEqual(f.questions(), [longQuestion, '重点是风险']);
});

test('an unfinished sentence waits three seconds for the rest unless it is already long', async () => {
  const f = fixture();
  await f.call('Nexus');
  await f.ask('那你觉得');
  assert.deepEqual(f.of('question.waiting_continuation'), [{ question: '那你觉得' }]);
  await f.advance(2999);
  assert.deepEqual(f.questions(), []);
  await f.advance(1);
  assert.deepEqual(f.questions(), ['那你觉得']);

  const g = fixture();
  await g.call('Nexus');
  await g.ask(longQuestion + '的');
  assert.deepEqual(g.of('question.waiting_continuation'), []);
  assert.deepEqual(g.questions(), [longQuestion + '的']);
});

test('the window closes once the answer is under way and the asker has stopped', async () => {
  const f = fixture();
  await f.call('Nexus');
  await f.ask('十月目标是什么');
  await f.advance(1499);
  assert.deepEqual(f.windows(), [['opened', 'wake']]);
  await f.advance(1);
  assert.deepEqual(f.windows(), [
    ['opened', 'wake'],
    ['closed', 'question_end'],
  ]);
});

test('a quick re-press after release keeps the same question going', async () => {
  const f = fixture();
  f.agent.pttDown();
  f.agent.pttUp();
  await f.advance(3);
  assert.equal(f.agent.pttDown(), true);
  assert.deepEqual(f.of('ptt.rejoined'), [{ gapMs: 3 }]);
  assert.deepEqual(f.of('ptt.down'), [{}]);
  assert.deepEqual(f.windows(), [['opened', 'ptt']]);
});

test('pressing the button during a voice call restarts the window for the button', async () => {
  const f = fixture();
  await f.call('Nexus');
  f.agent.pttDown();
  assert.deepEqual(f.windows(), [
    ['opened', 'wake'],
    ['closed', 'ptt_restart'],
    ['opened', 'ptt'],
  ]);
});

test('speculative retrieval runs once per text and a stop aborts it', async () => {
  const f = fixture();
  await f.call('Nexus');
  f.realtime.emit('asrInfo', {});
  f.realtime.emit('asr', { results: [{ text: 'Nexus 十月目标是什么' }] });
  await f.advance(350);
  f.realtime.emit('asr', { results: [{ text: 'Nexus 十月目标是什么' }] });
  await f.advance(350);
  assert.deepEqual(
    f.lookups.map((lookup) => lookup.query),
    ['十月目标是什么'],
  );
  f.agent.hush();
  assert.equal(f.lookups[0].signal.aborted, true);
});
