import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { VoiceLoop } from '../packages/dialogue/src/voice-loop.mjs';

function setup(t, adapters = {}, loopOptions = {}) {
  let now = 1000,
    options;
  const streams = [],
    calls = [];
  const store = new MeetingStore();
  const session = new MeetingSession(store, store.create().id, {
    clock: () => now,
    answerer: async (request) => {
      calls.push(request);
      return { text: '周五交付。', sourceIds: [] };
    },
    player: async () => ({ kind: 'receiver_ack' }),
    ...adapters,
  });
  const loop = new VoiceLoop({
    session,
    speech: {},
    clock: () => now,
    ...loopOptions,
    createAsr: (speech, opts) => {
      options = opts;
      const stream = {
        ended: false,
        frames: [],
        push(pcm, at) {
          this.frames.push({ pcm, at });
        },
        close() {
          this.ended = true;
        },
      };
      streams.push(stream);
      return stream;
    },
  });
  t.after(() => {
    loop.close();
    store.close();
  });
  const frame = (level = 1000) => {
    const p = Buffer.alloc(6400);
    for (let i = 0; i < p.length; i += 2) p.writeInt16LE(level, i);
    loop.push(p, now - 200);
  };
  const text = (value, more = {}) =>
    options.onTranscript({
      participantId: 'meeting-mix',
      participantName: '会议混合音频',
      text: value,
      startMs: now - 100,
      endMs: now,
      final: true,
      ...more,
    });
  return {
    loop,
    session,
    calls,
    streams,
    frame,
    text,
    at: (v) => {
      now = v;
    },
    get options() {
      return options;
    },
  };
}
test('silence does not open ASR; voice includes preroll and stops sending after silence tail', (t) => {
  const s = setup(t);
  s.frame(0);
  s.at(1200);
  s.frame(0);
  assert.equal(s.streams.length, 0);
  s.at(1400);
  s.frame();
  assert.equal(s.streams[0].frames.length, 3);
  s.at(1800);
  s.frame(0);
  assert.equal(s.streams[0].frames.length, 4);
  s.at(2200);
  s.frame(0);
  assert.equal(s.streams[0].frames.length, 4);
});
test('a soft name after a pause is retained even when the previous ASR stream is still open', (t) => {
  const s = setup(t);
  s.frame();
  s.at(2000);
  s.frame(90);
  s.at(2200);
  s.frame(100);
  const before = s.streams[0].frames.length;
  s.at(2400);
  s.frame(1000);
  const added = s.streams[0].frames.slice(before);
  assert.equal(added.length, 3);
  assert.equal(added[0].pcm.readInt16LE(), 90);
  assert.equal(added[1].pcm.readInt16LE(), 100);
});
test('semantic wake verification can activate an indirect request; a later stop cancels a pending decision', async (t) => {
  let resolve;
  const gate = new Promise((r) => {
    resolve = r;
  });
  let count = 0;
  const s = setup(
    t,
    {},
    {
      classifyAddress: async () => {
        count++;
        await gate;
        return { addressed: true, question: '结合资料分析一下' };
      },
    },
  );
  s.frame();
  s.text('这个问题请 Nexas 结合资料分析一下');
  assert.equal(count, 1);
  s.text('Nexus，停一下');
  resolve();
  await delayMicrotasks();
  s.at(5000);
  s.loop.tick();
  assert.equal(s.calls.length, 0);
});
test('a confirmed middle-of-sentence name uses the recorded question without fabricating text', async (t) => {
  const s = setup(t, {}, { classifyAddress: async () => ({ addressed: true, question: '结合资料分析一下' }) });
  s.frame();
  s.text('这个问题请 Nexas 结合资料分析一下');
  await delayMicrotasks();
  s.at(2500);
  s.loop.tick();
  await s.session.current.done;
  assert.equal(s.calls[0].question, '结合资料分析一下');
});
async function delayMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve));
}
test('background is retained; direct name waits for final text and pause, then answers once', async (t) => {
  const s = setup(t);
  s.frame();
  s.text('我们决定接口周五交付。');
  s.at(3000);
  s.loop.tick();
  assert.equal(s.calls.length, 0);
  s.text('Nexus，刚才说周几交付？', { final: false });
  s.at(5000);
  s.loop.tick();
  assert.equal(s.calls.length, 0);
  s.text('Nexus，刚才说周几交付？');
  s.at(6300);
  s.loop.tick();
  await s.session.current.done;
  assert.equal(s.calls.length, 1);
  assert.match(s.calls[0].entries[0].payload.text, /周五/);
  assert.equal(s.session.current.status, 'completed');
  s.at(9000);
  s.loop.tick();
  assert.equal(s.calls.length, 1);
});
test('explicit stop is accepted during reasoning; capture continues and reset rejects old ASR callbacks', async (t) => {
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const s = setup(t, {
    answerer: async () => {
      await gate;
      return { text: '旧回答', sourceIds: [] };
    },
  });
  s.frame();
  const old = s.options;
  s.text('Nexus，分析一下');
  s.at(2500);
  s.loop.tick();
  const job = s.session.current;
  s.text('Nexus，停一下');
  assert.equal(job.status, 'stopped');
  s.text('接口仍然周五交付');
  assert.equal(s.session.latestTranscript().length, 3);
  s.loop.reset();
  assert.equal(s.session.latestTranscript().length, 0);
  assert.equal(old.onTranscript({ text: '晚到旧稿', final: true }).id, null);
  finish();
  await job.done;
  assert.equal(
    s.session.events().some((e) => e.type === 'answer.generated'),
    false,
  );
});

test('locked Feishu mode keeps hearing while reasoning; voice stop and corrections cannot interrupt it', async (t) => {
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const s = setup(t, {
    deferSpeechDuringAnswer: true,
    answerer: async () => {
      await gate;
      return { text: '周五交付。', sourceIds: [] };
    },
  });
  s.frame();
  s.text('Nexus，哪天交付？');
  s.at(2500);
  s.loop.tick();
  const job = s.session.current;
  s.text('Nexus，停一下');
  s.text('接口改周一交付');
  s.options.onGap('temporary_asr_gap');
  assert.equal(job.abort.signal.aborted, false);
  finish();
  await job.done;
  assert.equal(job.status, 'completed');
  s.at(9000);
  s.loop.tick();
  assert.equal(s.session.events().filter((e) => e.type === 'answer.started').length, 1);
  assert.match(s.session.latestTranscript().at(-1).payload.text, /周一/);
  assert.equal(
    s.loop.transcript(
      { participantId: 'human', text: 'Nexus，刚才说周几？', startMs: 9000, endMs: 9001, final: true },
      s.loop.epoch,
    ).type,
    'transcript.entry',
  );
});

test('fresh explicit wake recovers stalled capture but old wake and active answers cannot reset it', async (t) => {
  const s = setup(t, {}, { twoStageWake: true });
  assert.equal(s.loop.armWake({ startMs: 500, endMs: 900 }), true);
  await delayMicrotasks();
  const first = s.loop.turns.pending;
  first.receiptAt = 2000;
  s.at(10000);
  assert.equal(s.loop.armWake({ startMs: 9000, endMs: 9500 }), false);
  s.at(20000);
  assert.equal(s.loop.armWake({ startMs: 500, endMs: 900 }), false);
  assert.equal(s.loop.turns.pending, first);
  assert.equal(s.loop.armWake({ startMs: 19000, endMs: 19500 }), true);
  await delayMicrotasks();
  assert.notEqual(s.loop.turns.pending, first);
  assert.equal(s.session.events().filter((e) => e.type === 'question.capture_restarted').length, 1);
  s.loop.captureFailureActive = true;
  s.at(50000);
  const next = s.loop.turns.pending;
  assert.equal(s.loop.armWake({ startMs: 49000, endMs: 49500 }), false);
  assert.equal(s.loop.turns.pending, next);
});

test('capture failure speech cannot permanently block future wakes', async (t) => {
  const s = setup(
    t,
    {},
    {
      twoStageWake: true,
      lowLatencyQuestions: true,
      cueTimeoutMs: 10,
      captureFailureResponder: () => new Promise(() => {}),
    },
  );
  s.loop.armWake({ startMs: 800, endMs: 1000 });
  s.loop.failCapture(s.loop.turns.pending, 'question_asr_failed');
  assert.equal(s.loop.busy, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.loop.busy, false);
  assert.equal(s.loop.turns.pending, null);
  assert.equal(s.loop.armWake({ startMs: 2000, endMs: 2200 }), true);
});
