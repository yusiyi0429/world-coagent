import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceLoop } from '../packages/dialogue/src/voice-loop.mjs';
import { FastWake } from '../packages/dialogue/src/fast-wake.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
const flush = () => new Promise((r) => setImmediate(r));
const frame = Buffer.alloc(12800);
for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(1000, i);
function fixture(t, { judge = async () => ({ complete: true }), receipt, wake, answerer } = {}) {
  let now = 1000,
    loop;
  const streams = [],
    questions = [],
    audio = [],
    failures = [];
  const store = new MeetingStore();
  const session = new MeetingSession(store, store.create().id, {
    clock: () => now,
    streamAnswers: true,
    deferSpeechDuringAnswer: true,
    acknowledger: (o) => loop.acknowledgeQuestion(o),
    answerer:
      answerer ||
      async function (o) {
        questions.push(o);
        await o.onSegment({ text: '林舟负责。', sourceIds: [] });
        return {};
      },
    player: async (o) => {
      audio.push(o.text);
      o.onStart?.();
      return { kind: 'player_ack' };
    },
    failureNotifier: async () => {
      failures.push('answer');
    },
  });
  loop = new VoiceLoop({
    session,
    speech: {},
    clock: () => now,
    twoStageWake: true,
    auxiliaryReceipt: true,
    lowLatencyQuestions: true,
    classifyQuestionEnd: judge,
    wakeResponder:
      wake ||
      async function ({ onStart }) {
        onStart();
        return { kind: 'player_ack' };
      },
    questionResponder:
      receipt ||
      async function ({ onStart }) {
        onStart();
        return { kind: 'player_ack' };
      },
    captureFailureResponder: async () => {
      failures.push('capture');
    },
    createAsr: (s, options) => {
      const stream = {
        options,
        push() {},
        close() {
          this.closed = true;
        },
      };
      streams.push(stream);
      return stream;
    },
  });
  loop.setInputMode('feishu_native');
  t.after(() => {
    loop.close();
    store.close();
  });
  return {
    loop,
    session,
    questions,
    audio,
    failures,
    streams,
    at: (t) => (now = t),
    voice: (t) => {
      now = t;
      loop.push(frame, t - 400);
    },
    text: (text, startMs, endMs, extra = {}) =>
      streams.at(-1).options.onTranscript({ text, startMs, endMs, final: true, ...extra }),
    native: (text, startMs, endMs, participantId = 'host') =>
      loop.transcript({ text, startMs, endMs, participantId, final: true }, loop.epoch),
    wake: async () => {
      assert.equal(loop.armWake({ startMs: 0, endMs: 500 }), true);
      await flush();
    },
  };
}
test('no native caption needed: retrieval starts while receipt is still playing; playback waits without overlap', async (t) => {
  let release;
  const f = fixture(t, {
    receipt: async ({ onStart }) => {
      onStart();
      await new Promise((r) => (release = r));
      return { kind: 'player_ack' };
    },
  });
  await f.wake();
  f.voice(3000);
  f.text('这场会议材料的负责人是谁？', 2000, 3000);
  f.at(3600);
  f.loop.tick();
  await flush();
  f.at(6000);
  f.loop.tick();
  await flush();
  assert.equal(f.questions.length, 1);
  assert.equal(f.audio.length, 0);
  assert.equal(f.questions[0].question, '这场会议材料的负责人是谁？');
  assert.equal(f.questions[0].questionContext.participantId, null);
  assert.equal(f.session.latestTranscript().length, 0);
  assert.equal(f.loop.turns.pending, null);
  release();
  await f.session.current.done;
  assert.deepEqual(f.audio, ['林舟负责。']);
  assert.equal(f.session.current.status, 'completed');
  f.at(20000);
  f.native('Nexus', 0, 500);
  f.native('这场会议材料的负责人是谁？', 2000, 3000);
  f.loop.tick();
  await flush();
  assert.equal(f.questions.length, 1);
  assert.equal(f.session.latestTranscript().length, 2);
});
test('two-second pause continues the same question and later meeting speech never reopens it', async (t) => {
  const f = fixture(t);
  await f.wake();
  f.voice(3000);
  f.text('说明这份材料。', 2000, 3000);
  f.at(3600);
  f.loop.tick();
  await flush();
  f.voice(5000);
  f.text('也说一下验收条件。', 4700, 5000);
  f.at(5600);
  f.loop.tick();
  await flush();
  f.at(7999);
  f.loop.tick();
  assert.equal(f.questions.length, 0);
  f.at(8000);
  f.loop.tick();
  await flush();
  await f.session.current.done;
  assert.equal(f.questions[0].question, '说明这份材料。也说一下验收条件。');
  f.voice(9000);
  f.native('后续讨论周一开会', 8500, 9000);
  f.at(20000);
  f.loop.tick();
  assert.equal(f.questions.length, 1);
});
test('five-second pause in incomplete sentence does not submit; continuation invalidates old semantic checks', async (t) => {
  const f = fixture(t, { judge: async ({ question }) => ({ complete: question.includes('整理成三条') }) });
  await f.wake();
  f.voice(3000);
  f.text('请把刚才的决定', 2000, 3000);
  f.at(8000);
  f.loop.tick();
  await flush();
  assert.equal(f.questions.length, 0);
  f.voice(9000);
  f.text('整理成三条。', 8800, 9000);
  f.at(9600);
  f.loop.tick();
  await flush();
  f.at(12000);
  f.loop.tick();
  await flush();
  await f.session.current.done;
  assert.equal(f.questions[0].question, '请把刚才的决定整理成三条。');
});
test('interim words cannot submit and ASR revisions replace instead of duplicating', async (t) => {
  const f = fixture(t);
  await f.wake();
  f.voice(3000);
  const e = f.text('周四交付吗', 2000, 3000, { final: false });
  f.at(8000);
  f.loop.tick();
  await flush();
  assert.equal(f.questions.length, 0);
  f.text('周五交付吗？', 2000, 3000, { revisionOf: e.id });
  f.at(8600);
  f.loop.tick();
  await flush();
  await f.session.current.done;
  assert.equal(f.questions[0].question, '周五交付吗？');
});
test('ASR failure produces an audible failure and frees the next wake, with no partial answer', async (t) => {
  const f = fixture(t);
  await f.wake();
  f.voice(3000);
  f.text('请把这份', 2000, 3000, { final: false });
  f.streams.at(-1).options.onGap();
  await flush();
  assert.equal(f.questions.length, 0);
  assert.deepEqual(f.failures, ['capture']);
  assert.equal(f.loop.turns.pending, null);
  f.at(6000);
  assert.equal(f.loop.armWake({ startMs: 5000, endMs: 5500 }), true);
});
test('new speech during an unresolved completeness check rejects the stale complete verdict', async (t) => {
  let resolve;
  const f = fixture(t, { judge: () => new Promise((r) => (resolve = r)) });
  await f.wake();
  f.voice(3000);
  f.text('说一下负责人', 2000, 3000);
  f.at(3600);
  f.loop.tick();
  await flush();
  f.voice(5000);
  f.text('以及验收门槛', 4800, 5000);
  resolve({ complete: true });
  await flush();
  f.at(8000);
  f.loop.tick();
  assert.equal(f.questions.length, 0);
});
test('speech during wake response is captured, and caption relay reconnect does not discard it', async (t) => {
  let release;
  const f = fixture(t, {
    wake: async () => {
      await new Promise((r) => (release = r));
      return { kind: 'player_ack' };
    },
  });
  await f.wake();
  f.voice(1200);
  f.text('谁负责？', 1000, 1200);
  f.loop.setInputMode('asr');
  f.loop.setInputMode('feishu_native');
  f.at(4200);
  f.loop.tick();
  await flush();
  release();
  await flush();
  await f.session.current.done;
  assert.equal(f.questions[0].question, '谁负责？');
});
test('native speaker aligns only from the wake utterance; arbitrary concurrent text cannot invent identity', async (t) => {
  const f = fixture(t);
  await f.wake();
  f.native('我正在共享', 0, 500, 'other');
  assert.equal(f.loop.turns.pending.speaker, null);
  f.native('Nexus', 0, 500, 'host');
  assert.equal(f.loop.turns.pending.speaker, 'host');
  f.voice(3000);
  f.text('谁负责？', 2000, 3000);
  f.at(6000);
  f.loop.tick();
  await flush();
  await f.session.current.done;
  assert.equal(f.questions[0].questionContext.participantId, 'host');
});
test('combined name and question seed skips wake cue and preserves its follow-up fragment', async (t) => {
  let wakeCalls = 0;
  const f = fixture(t, {
    wake: async () => {
      wakeCalls++;
      return { kind: 'player_ack' };
    },
  });
  assert.equal(
    f.loop.armWake({ startMs: 100, endMs: 1000, seed: { text: '说明材料', startMs: 100, endMs: 1000, final: true } }),
    true,
  );
  f.voice(2000);
  f.text('再说明验收条件。', 1800, 2000);
  f.at(5000);
  f.loop.tick();
  await flush();
  await f.session.current.done;
  assert.equal(wakeCalls, 0);
  assert.equal(f.questions[0].question, '说明材料再说明验收条件。');
});
test('fast wake recognizes direct name-plus-question without treating product references as commands', () => {
  let now = 1000,
    opts;
  const wakes = [];
  const d = new FastWake({
    speech: {},
    allowQuestions: true,
    clock: () => now,
    enabled: () => true,
    onWake: (a) => {
      wakes.push(a);
      return true;
    },
    createAsr: (s, o) => {
      opts = o;
      return { push() {}, close() {} };
    },
  });
  d.push(frame, 800);
  opts.onTranscript({ text: 'Nexus 的架构是什么', startMs: 800, endMs: 1000, final: true });
  d.tick();
  assert.equal(wakes.length, 0);
  opts.onTranscript({ text: 'Nexus，请说明验收条件。', startMs: 800, endMs: 1000, final: true });
  d.tick();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].seed.text, '请说明验收条件。');
  d.close();
});

test('missing final ASR result reports a failure instead of waiting indefinitely', async (t) => {
  const f = fixture(t);
  await f.wake();
  f.voice(3000);
  f.text('还没有最终结果', 2000, 3000, { final: false });
  f.at(24000);
  f.loop.tick();
  await flush();
  assert.deepEqual(f.failures, ['capture']);
  assert.equal(f.questions.length, 0);
});
test('two helper failures report failure and release capture, never force-submit', async (t) => {
  const f = fixture(t, {
    judge: async () => {
      throw Error('provider failed');
    },
  });
  await f.wake();
  f.voice(3000);
  f.text('负责人是谁？', 2000, 3000);
  f.at(6000);
  f.loop.tick();
  await flush();
  f.at(8000);
  f.loop.tick();
  await flush();
  assert.deepEqual(f.failures, ['capture']);
  assert.equal(f.questions.length, 0);
});
test('a model failure after receipt produces a failure notice and allows a new question', async (t) => {
  const f = fixture(t, {
    answerer: async () => {
      throw Error('model unavailable');
    },
  });
  await f.wake();
  f.voice(3000);
  f.text('负责人是谁？', 2000, 3000);
  f.at(6000);
  f.loop.tick();
  await flush();
  await f.session.current.done;
  assert.equal(f.session.current.status, 'failed');
  assert.deepEqual(f.failures, ['answer']);
  f.at(9000);
  assert.equal(f.loop.armWake({ startMs: 8000, endMs: 8500 }), true);
});
test('native context keeps arriving while the model is busy without interrupting or changing its frozen question', async (t) => {
  let release, request;
  const f = fixture(t, {
    answerer: async (o) => {
      request = o;
      await new Promise((r) => (release = r));
      await o.onSegment({ text: '完成。', sourceIds: [] });
      return {};
    },
  });
  await f.wake();
  f.voice(3000);
  f.text('谁负责？', 2000, 3000);
  f.at(6000);
  f.loop.tick();
  await flush();
  assert.equal(request.question, '谁负责？');
  f.at(7000);
  f.voice(7000);
  f.native('Nexus，停止', 6500, 7000);
  assert.equal(f.session.current.abort.signal.aborted, false);
  assert.equal(f.loop.armWake({ startMs: 6500, endMs: 7000 }), false);
  release();
  await f.session.current.done;
  assert.equal(f.session.current.status, 'completed');
  assert.equal(f.session.latestTranscript().length, 1);
});

test('later non-transcribed audio cannot leave a final question stranded forever', async (t) => {
  const f = fixture(t);
  await f.wake();
  f.voice(3000);
  f.text('负责人是谁？', 2000, 3000);
  f.voice(5000);
  f.at(26000);
  f.loop.tick();
  await flush();
  assert.deepEqual(f.failures, ['capture']);
  assert.equal(f.questions.length, 0);
});
test('failed wake cue does not discard speech already being collected in low-latency mode', async (t) => {
  const f = fixture(t, {
    wake: async () => {
      throw Error('wake audio failed');
    },
  });
  await f.wake();
  assert.ok(f.loop.turns.pending);
  f.voice(3000);
  f.text('负责人是谁？', 2000, 3000);
  f.at(6000);
  f.loop.tick();
  await flush();
  await f.session.current.done;
  assert.equal(f.session.current.status, 'completed');
});
test('isolated 200ms noise after final text does not cancel or strand completeness check', async (t) => {
  let resolve;
  const f = fixture(t, { judge: () => new Promise((r) => (resolve = r)) });
  await f.wake();
  f.voice(3000);
  f.text('负责人是谁？', 2000, 3000);
  f.at(3600);
  f.loop.tick();
  await flush();
  f.at(3900);
  f.loop.push(frame.subarray(0, 6400), 3700);
  resolve({ complete: true });
  await flush();
  f.at(6500);
  f.loop.tick();
  await flush();
  assert.equal(f.questions.length, 1);
  await f.session.current.done;
  assert.equal(f.session.current.status, 'completed');
});
