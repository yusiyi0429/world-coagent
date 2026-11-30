import test from 'node:test';
import assert from 'node:assert/strict';
import { QuestionFeedback } from '../packages/dialogue/src/question-feedback.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { VoiceLoop } from '../packages/dialogue/src/voice-loop.mjs';
const flush = () => new Promise((r) => setImmediate(r));
const pcm = Buffer.alloc(6400);
for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(1000, i);

test('the receipt needs actual post-wake voice and a pause; silence, tiny noises and wake playback cannot trigger it', () => {
  let now = 2000;
  const calls = [],
    capture = { acknowledgedAt: 2000 };
  const f = new QuestionFeedback({ clock: () => now, onPause: (...a) => calls.push(a) });
  f.push({ capture, voiced: true, startMs: 1800, durationMs: 200 });
  now = 4000;
  f.tick(capture);
  assert.equal(calls.length, 0);
  f.push({ capture, voiced: false, startMs: 3800, durationMs: 200 });
  f.tick(capture);
  assert.equal(calls.length, 0);
  f.push({ capture, voiced: true, startMs: 3800, durationMs: 200 });
  now = 5200;
  f.tick(capture);
  assert.equal(calls.length, 0);
  f.push({ capture, voiced: true, startMs: 5000, durationMs: 200 });
  now = 6500;
  f.tick(capture);
  assert.equal(calls.length, 0);
  f.push({ capture, voiced: true, startMs: 6300, durationMs: 200 });
  now = 6700;
  f.push({ capture, voiced: true, startMs: 6500, durationMs: 200 });
  now = 7600;
  f.tick(capture);
  assert.equal(calls.length, 0);
  now = 7700;
  f.tick(capture);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].audioEndMs, 6700);
  f.push({ capture, voiced: true, startMs: 7700, durationMs: 200 });
  now = 9000;
  f.tick(capture);
  assert.equal(calls.length, 1);
  const next = { acknowledgedAt: 9000 };
  f.tick(next);
  now = 11000;
  f.tick(next);
  assert.equal(calls.length, 1);
});

test('cancelling a capture discards its pending audio-pause feedback', () => {
  let now = 1000,
    calls = 0;
  const capture = { acknowledgedAt: 0 },
    f = new QuestionFeedback({ clock: () => now, onPause: () => calls++ });
  f.push({ capture, voiced: true, startMs: 600, durationMs: 400 });
  f.tick(null);
  now = 5000;
  f.tick(capture);
  assert.equal(calls, 0);
});

test('audio is acknowledged before delayed Feishu text; the receipt is reused and other talk does not interrupt the model', async (t) => {
  let now = 1000,
    receiptCalls = 0,
    modelCalls = 0,
    resolveModel;
  const wait = new Promise((r) => (resolveModel = r));
  const store = new MeetingStore();
  t.after(() => store.close());
  let loop;
  const session = new MeetingSession(store, store.create().id, {
    clock: () => now,
    streamAnswers: true,
    deferSpeechDuringAnswer: true,
    acknowledger: (options) => loop.acknowledgeQuestion(options),
    answerer: async ({ onSegment }) => {
      modelCalls++;
      await wait;
      await onSegment({ text: '周五交付。', sourceIds: [] });
      return {};
    },
    player: async () => ({ kind: 'player_ack' }),
  });
  loop = new VoiceLoop({
    session,
    speech: {},
    clock: () => now,
    twoStageWake: true,
    wakeResponder: async ({ onStart }) => {
      onStart();
      return { kind: 'player_ack' };
    },
    questionResponder: async ({ onStart }) => {
      receiptCalls++;
      onStart();
      return { kind: 'receiver_ack' };
    },
  });
  t.after(() => loop.close());
  loop.setInputMode('feishu_native');
  loop.armWake({ startMs: 500, endMs: 800 });
  await loop.wakeReply;
  now = 1800;
  loop.push(pcm, 1600);
  now = 2000;
  loop.push(pcm, 1800);
  now = 2900;
  loop.tick();
  assert.equal(receiptCalls, 0);
  now = 3000;
  loop.tick();
  await flush();
  assert.equal(receiptCalls, 1);
  assert.equal(modelCalls, 0);
  assert.equal(session.latestTranscript().length, 0);
  assert.equal(loop.turns.pending.speaker, null);
  assert.equal(
    session.events().find((e) => e.type === 'question.receipt_audio_started').payload.questionEndToFeedbackMs,
    1000,
  );
  now = 15000;
  loop.transcript({ participantId: 'owner', text: 'Nexus', startMs: 500, endMs: 800, final: true }, loop.epoch);
  loop.transcript({ participantId: 'owner', text: '哪天交付？', startMs: 1600, endMs: 2000, final: true }, loop.epoch);
  now = 16300;
  loop.tick();
  await flush();
  assert.equal(modelCalls, 1);
  assert.equal(receiptCalls, 1);
  loop.transcript(
    { participantId: 'other', text: '我们继续说预算。', startMs: 16400, endMs: 16800, final: true },
    loop.epoch,
  );
  assert.equal(session.current.abort.signal.aborted, false);
  resolveModel();
  await session.current.done;
  assert.equal(session.current.status, 'completed');
  assert.equal(loop.answerReceipts.size, 0);
});

test('formal playback waits for a receipt already in progress instead of colliding or repeating', async (t) => {
  let now = 1000,
    resolveReceipt,
    plays = 0,
    receiptCalls = 0;
  const clip = new Promise((r) => (resolveReceipt = r));
  const store = new MeetingStore();
  t.after(() => store.close());
  let loop;
  const session = new MeetingSession(store, store.create().id, {
    clock: () => now,
    streamAnswers: true,
    deferSpeechDuringAnswer: true,
    acknowledger: (o) => loop.acknowledgeQuestion(o),
    answerer: async ({ onSegment }) => {
      await onSegment({ text: '周五交付。', sourceIds: [] });
      return {};
    },
    player: async () => {
      plays++;
      return { kind: 'player_ack' };
    },
  });
  loop = new VoiceLoop({
    session,
    speech: {},
    clock: () => now,
    twoStageWake: true,
    questionResponder: async ({ onStart }) => {
      receiptCalls++;
      onStart();
      await clip;
      return { kind: 'player_ack' };
    },
  });
  t.after(() => loop.close());
  loop.setInputMode('feishu_native');
  loop.armWake({ startMs: 500, endMs: 800 });
  await loop.wakeReply;
  now = 1800;
  loop.push(pcm, 1600);
  now = 2000;
  loop.push(pcm, 1800);
  now = 3000;
  loop.tick();
  await flush();
  loop.transcript({ participantId: 'owner', text: 'Nexus', startMs: 500, endMs: 800, final: true }, loop.epoch);
  loop.transcript({ participantId: 'owner', text: '哪天交付？', startMs: 1600, endMs: 2000, final: true }, loop.epoch);
  now = 4300;
  loop.tick();
  await flush();
  assert.equal(plays, 0);
  assert.equal(receiptCalls, 1);
  resolveReceipt();
  await session.current.done;
  assert.equal(plays, 1);
  assert.equal(receiptCalls, 1);
});

test('without an early audio receipt, native question acceptance confirms immediately and stop cancels it', async (t) => {
  let now = 1000,
    receiptCalls = 0,
    aborted = false;
  const store = new MeetingStore();
  t.after(() => store.close());
  let loop;
  const session = new MeetingSession(store, store.create().id, {
    clock: () => now,
    streamAnswers: true,
    deferSpeechDuringAnswer: true,
    acknowledger: (o) => loop.acknowledgeQuestion(o),
    answerer: async ({ signal }) => {
      await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
      throw Error('stopped');
    },
    player: async () => ({ kind: 'player_ack' }),
  });
  loop = new VoiceLoop({
    session,
    speech: {},
    clock: () => now,
    twoStageWake: true,
    questionResponder: async ({ signal, onStart }) => {
      receiptCalls++;
      onStart();
      await new Promise((r) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            r();
          },
          { once: true },
        ),
      );
      signal.throwIfAborted();
    },
  });
  t.after(() => loop.close());
  loop.setInputMode('feishu_native');
  loop.transcript(
    { participantId: 'owner', text: 'Nexus，哪天交付？', startMs: 0, endMs: 500, final: true },
    loop.epoch,
  );
  await loop.wakeReply;
  now = 2300;
  loop.tick();
  await flush();
  assert.equal(receiptCalls, 1);
  assert.equal(
    session.events().find((e) => e.type === 'question.receipt_audio_started').payload.origin,
    'native_question',
  );
  session.stop('operator_stopped');
  loop.cancelWake();
  await session.current.done;
  assert.equal(aborted, true);
  assert.equal(session.current.status, 'stopped');
});

test('an unsuccessful early receipt retries once on native acceptance without repeating a successful receipt', async (t) => {
  let now = 1000,
    calls = 0;
  const store = new MeetingStore();
  t.after(() => store.close());
  let loop;
  const session = new MeetingSession(store, store.create().id, {
    clock: () => now,
    streamAnswers: true,
    deferSpeechDuringAnswer: true,
    acknowledger: (o) => loop.acknowledgeQuestion(o),
    answerer: async ({ onSegment }) => {
      await onSegment({ text: '周五交付。', sourceIds: [] });
      return {};
    },
    player: async () => ({ kind: 'player_ack' }),
  });
  loop = new VoiceLoop({
    session,
    speech: {},
    clock: () => now,
    twoStageWake: true,
    questionResponder: async ({ onStart }) => {
      calls++;
      if (calls === 1) throw Error('temporary');
      onStart();
      return { kind: 'player_ack' };
    },
  });
  t.after(() => loop.close());
  loop.setInputMode('feishu_native');
  loop.armWake({ startMs: 500, endMs: 800 });
  await loop.wakeReply;
  now = 1800;
  loop.push(pcm, 1600);
  now = 2000;
  loop.push(pcm, 1800);
  now = 3000;
  loop.tick();
  await flush();
  assert.equal(calls, 1);
  loop.transcript({ participantId: 'owner', text: 'Nexus', startMs: 500, endMs: 800, final: true }, loop.epoch);
  loop.transcript({ participantId: 'owner', text: '哪天交付？', startMs: 1600, endMs: 2000, final: true }, loop.epoch);
  now = 4300;
  loop.tick();
  await session.current.done;
  assert.equal(calls, 2);
  assert.equal(session.current.status, 'completed');
});

test('actual post-wake audio keeps a long question alive while native captions are delayed', async (t) => {
  let now = 1000;
  const store = new MeetingStore();
  t.after(() => store.close());
  const session = new MeetingSession(store, store.create().id, {});
  const loop = new VoiceLoop({
    session,
    speech: {},
    clock: () => now,
    twoStageWake: true,
    questionResponder: async () => ({ kind: 'player_ack' }),
  });
  t.after(() => loop.close());
  loop.setInputMode('feishu_native');
  loop.armWake({ startMs: 0, endMs: 500 });
  await loop.wakeReply;
  now = 29000;
  loop.push(pcm, 28800);
  now = 31000;
  loop.tick();
  assert.ok(loop.turns.pending);
  assert.equal(session.current, null);
});
