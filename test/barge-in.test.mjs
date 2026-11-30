import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { AuricleVad, HOP, FRAME_LEN } from '../packages/dialogue/src/auricle-vad.mjs';
import { TurnMachine, BargeInDetector, heardText, cutAt } from '../packages/dialogue/src/barge-in.mjs';
import { StreamPlayer } from '../packages/feishu/src/stream-player.mjs';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { openQuestionWindow } from './helpers/fast-slow-internals.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const f32 = (name) => {
  const b = readFileSync(new URL('./fixtures/auricle/' + name, import.meta.url));
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
};
const run = (machine, probs) =>
  probs.flatMap((p) => {
    machine.push(p);
    return machine.drain().map((e) => e.type);
  });
const rep = (p, n) => Array(n).fill(p);

test('Auricle v1 JS port matches the PyTorch model hop by hop', () => {
  const input = f32('parity_input.f32'),
    expected = f32('parity_auricle_expected.f32');
  const vad = new AuricleVad();
  vad.prime(input.subarray(0, HOP));
  let maxErr = 0,
    hops = 0;
  for (let i = HOP; i + HOP <= input.length; i += HOP)
    maxErr = Math.max(maxErr, Math.abs(vad.pushHop(input.subarray(i, i + HOP)) - expected[hops++]));
  assert.equal(hops, expected.length);
  assert.ok(maxErr < 1e-4, 'max abs diff ' + maxErr);
  // The frame path is the max of its two hops.
  const byFrame = new AuricleVad(),
    byHop = new AuricleVad();
  byHop.prime(input.subarray(0, HOP));
  const hopP = [];
  for (let i = HOP; i + HOP <= input.length; i += HOP) hopP.push(byHop.pushHop(input.subarray(i, i + HOP)));
  for (let f = 0; (f + 1) * FRAME_LEN <= input.length; f++) {
    const p = byFrame.process(input.subarray(f * FRAME_LEN, (f + 1) * FRAME_LEN));
    assert.ok(Math.abs(p - (f === 0 ? hopP[0] : Math.max(hopP[2 * f - 1], hopP[2 * f]))) < 1e-6);
  }
});

test('turn machine while the agent speaks: duck on a candidate, unduck on a short burst, interrupt when confirmed', () => {
  const m = new TurnMachine();
  m.setAgentPlaying(true);
  // A cough / "嗯": four voiced frames (~130 ms) then quiet.
  assert.deepEqual(run(m, [...rep(0.1, 3), ...rep(0.9, 4), ...rep(0.1, 12)]), [
    'speech_candidate',
    'duck',
    'misfire',
    'unduck',
  ]);
  // Real speech: 8 of the last 12 frames voiced (~260 ms) confirms it.
  const events = [];
  m.push(0.1);
  m.drain();
  for (let i = 0; i < 12; i++) {
    m.push(0.9);
    for (const e of m.drain()) events.push({ type: e.type, i });
  }
  assert.deepEqual(
    events.map((e) => e.type),
    ['speech_candidate', 'duck', 'speech_confirmed', 'interrupt'],
  );
  assert.equal(events[1].i, 2, 'ducks on the third voiced frame (~96 ms)');
  assert.equal(events[3].i, 7, 'stops on the eighth voiced frame (~256 ms)');
  // Unclear (between the thresholds) for too long while ducked: give the voice back after 800 ms.
  const u = new TurnMachine();
  u.setAgentPlaying(true);
  const unclear = run(u, [...rep(0.9, 3), ...rep(0.6, 30)]);
  assert.deepEqual(unclear, ['speech_candidate', 'duck', 'misfire', 'unduck']);
  // Agent silent: no duck or interrupt events at all.
  const s = new TurnMachine();
  assert.ok(!run(s, rep(0.9, 12)).some((t) => ['duck', 'interrupt'].includes(t)));
});

test('detector frames raw 16 kHz chunks of any size into 32 ms VAD frames', () => {
  const seen = [];
  let frames = 0;
  const d = new BargeInDetector({
    vad: {
      process: (frame) => {
        frames++;
        assert.equal(frame.length, FRAME_LEN);
        return 0.9;
      },
    },
    onEvent: (t) => seen.push(t),
  });
  d.setAgentPlaying(true);
  d.push(Buffer.alloc(333));
  d.push(Buffer.alloc(1024 * 3 - 333 + 1));
  d.push(Buffer.alloc(1));
  assert.equal(frames, 3);
  assert.deepEqual(seen, ['duck']);
});

test('heard text cuts Chinese per character and Latin at word boundaries', () => {
  assert.equal(cutAt('十月目标是完成试点', 0.5), '十月目标');
  assert.equal(cutAt('先上 TokenHub 再说', 0.4), '先上');
  const segments = [
    { text: '十月目标是完成试点。', samples: 2400 },
    { text: '负责人是林知远，周五交付。', samples: 2400 },
  ];
  assert.deepEqual(heardText(segments, 4800), {
    text: '十月目标是完成试点。负责人是林知远，周五交付。',
    complete: true,
  });
  assert.deepEqual(heardText(segments, 2400 + 1200), { text: '十月目标是完成试点。负责人是林知', complete: false });
  assert.deepEqual(heardText(segments, 100), { text: '', complete: false });
  assert.equal(
    heardText(
      [
        { text: 'We ship', samples: 10 },
        { text: 'on Friday', samples: 10 },
      ],
      20,
    ).text,
    'We ship on Friday',
  );
});

test('stream player ducks, restores, and fades out before a hard stop', async () => {
  const calls = [];
  let now = 1000;
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), {
      write: (_pcm, done) => {
        done();
        return true;
      },
      end() {},
      destroyed: false,
    }),
    kill: () => calls.push('kill'),
  });
  const p = new StreamPlayer({
    spawnImpl: () => child,
    exec: async (cmd, args) => {
      calls.push(args.join(' '));
    },
    clock: () => now,
    sleep: async () => {},
    latencyMs: 60,
  });
  await p.write(Buffer.alloc(48000)); // 1 s at 24 kHz
  now += 60 + 500;
  assert.equal(p.playedSamples(), 12000, 'half a second has been heard');
  await p.duck();
  await p.duck();
  await p.unduck();
  calls.length = 0;
  const played = await p.abort();
  assert.equal(played, 12000);
  assert.deepEqual(calls, [
    'set-sink-volume NexusMic -6dB',
    'set-sink-volume NexusMic -14dB',
    'set-sink-volume NexusMic -30dB',
    'kill',
    'set-source-mute NexusMicrophone 1',
    'set-sink-volume NexusMic 0dB',
  ]);
  assert.equal(p.active, false);
});

// ---------- the agent ----------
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
  textQuery(c) {
    this.queries.push(c);
  }
  send() {}
  async close() {
    this.ready = false;
  }
}
class FakePlayer {
  constructor() {
    this.rate = 24000;
    this.writes = 0;
    this.aborts = 0;
    this.ducks = 0;
    this.unducks = 0;
    this.played = 0;
  }
  async write(buf, onStart) {
    if (!this.writes++) onStart?.();
  }
  async end() {
    this.writes = 0;
    return this.played;
  }
  async abort() {
    this.aborts++;
    return this.played;
  }
  async duck() {
    this.ducks++;
    return true;
  }
  async unduck() {
    this.unducks++;
    return true;
  }
  playedSamples() {
    return this.played;
  }
}
// A VAD fed from a script: one probability per 32 ms frame (1024 bytes of 16 kHz audio).
const scripted = () => {
  const queue = [];
  return { queue, process: () => (queue.length ? queue.shift() : 0.05) };
};
const feed = (agent, vad, probs) => {
  vad.queue.push(...probs);
  for (let i = 0; i < probs.length; i++) agent.pushVoice(Buffer.alloc(1024));
};

async function speakingAgent(options = {}) {
  const events = [],
    boards = [],
    rts = [],
    player = new FakePlayer(),
    vad = scripted(),
    slowCalls = [];
  const agent = new FastSlowAgent({
    createRealtime: () => {
      const rt = new FakeRealtime();
      rts.push(rt);
      return rt;
    },
    player,
    vad,
    retrieve: async () => [],
    transcript: () => [],
    onEvent: (type, payload) => events.push({ type, payload }),
    onBoard: (b) => boards.push(b),
    slowBrain:
      options.slowBrain ||
      ((args) => {
        slowCalls.push(args);
        return new Promise(() => {});
      }),
    followUpMs: 200,
    continuationGraceMs: 20,
    firstAudioTimeoutMs: 5000,
    slowQuietMs: 50,
    slowMaxWaitMs: 400,
    // Real timers: the first-second grace is off and the floor is taken after 100 ms of voiced words.
    bargeGraceMs: 0,
    bargeConfirmMs: 100,
    bargeGapMs: 50,
  });
  const rt = () => rts.at(-1);
  agent.onContextEntry({ text: 'Nexus 十月目标是什么', startMs: Date.now() - 300, endMs: Date.now(), final: true });
  await wait(5);
  rt().emit('asrInfo', {});
  rt().emit('asr', { results: [{ text: 'Nexus 十月目标是什么' }] });
  rt().emit('asrEnded', {});
  await wait(40);
  rt().emit('sentenceStart', { tts_type: 'external_rag', text: '十月目标是完成试点。', reply_id: 'r1' });
  rt().emit('audio', Buffer.alloc(4800));
  rt().emit('sentenceStart', { tts_type: 'external_rag', text: '负责人是林知远，周五交付。', reply_id: 'r1' });
  rt().emit('audio', Buffer.alloc(4800));
  await wait(30);
  assert.equal(agent.speaking, true);
  assert.equal(agent.feeding, false, 'question window closed while answering');
  return { agent, events, boards, player, vad, rt, slowCalls };
}

// What someone says while Nexus speaks arrives as streaming transcript entries.
const say = (agent, text) => agent.onContextEntry({ text, startMs: Date.now(), endMs: Date.now(), final: false });

test('someone coughs while Nexus speaks: no duck without words; words duck, then restore and keep talking', async () => {
  const { agent, events, player, vad } = await speakingAgent();
  feed(agent, vad, rep(0.9, 3));
  assert.equal(player.ducks, 0, 'voice without words never ducks');
  say(agent, '我说');
  assert.equal(player.ducks, 1, 'volume lowered once the transcript shows words');
  feed(agent, vad, rep(0.05, 12));
  await wait(80);
  assert.equal(player.unducks, 1, 'volume restored after the voice ends');
  assert.equal(player.aborts, 0);
  assert.equal(agent.speaking, true);
  assert.equal(agent.turn.done, false);
  assert.deepEqual(
    events.filter((e) => e.type.startsWith('bargein.')).map((e) => e.type),
    ['bargein.duck', 'bargein.resumed'],
  );
});

test('a backchannel ("嗯", "对") does not stop Nexus', async () => {
  const { agent, player, vad } = await speakingAgent();
  // "嗯" (~130 ms), a breath, "对" (~130 ms): never 8 of the last 12 frames voiced.
  feed(agent, vad, [...rep(0.9, 4)]);
  say(agent, '嗯');
  feed(agent, vad, [...rep(0.1, 6), ...rep(0.9, 4)]);
  say(agent, '对');
  await wait(120);
  feed(agent, vad, rep(0.05, 12));
  await wait(80);
  assert.equal(player.aborts, 0);
  assert.equal(agent.speaking, true);
  assert.equal(player.ducks, 0, 'fillers never duck');
});

test('confirmed speech stops Nexus and records only what was heard', async () => {
  const { agent, events, player, vad, boards } = await speakingAgent();
  player.played = 2400 + 1200; // first sentence and half of the second came out
  feed(agent, vad, rep(0.9, 8));
  say(agent, '我不同意这个');
  await wait(110);
  feed(agent, vad, rep(0.9, 1));
  assert.equal(player.ducks, 1);
  assert.equal(player.aborts, 1, 'hard stop (with fade) once voice and words confirm it');
  assert.equal(agent.speaking, false);
  assert.equal(agent.turn.done, true);
  assert.equal(agent.feeding, false, 'does not start listening for a question');
  const cut = events.find((e) => e.type === 'answer.interrupted').payload;
  assert.equal(cut.reason, 'barge_in');
  assert.equal(cut.heard, '十月目标是完成试点。负责人是林知');
  assert.equal(cut.complete, false);
  assert.equal(cut.planned, '十月目标是完成试点。负责人是林知远，周五交付。');
  assert.equal(cut.playedMs, 150);
  const delivered = events.find((e) => e.type === 'answer.delivered').payload;
  assert.equal(delivered.status, 'partially_spoken');
  assert.equal(delivered.text, '十月目标是完成试点。负责人是林知');
  const generated = events.find((e) => e.type === 'answer.generated').payload;
  assert.equal(generated.text, '十月目标是完成试点。负责人是林知');
  assert.equal(generated.interrupted, true);
  assert.equal(boards.at(-1).phase, 'listening');
  // Nothing more comes out once it has yielded.
  feed(agent, vad, rep(0.9, 20));
  assert.equal(player.aborts, 1);
});

test('a follow-up after an interruption knows what was actually heard', async () => {
  const { agent, player, vad, rt, slowCalls } = await speakingAgent();
  player.played = 2400;
  feed(agent, vad, rep(0.9, 8));
  say(agent, '等等我插一句');
  await wait(110);
  feed(agent, vad, rep(0.9, 1));
  await wait(5);
  agent.onContextEntry({ text: 'Nexus 那周五能交付吗', startMs: Date.now() - 300, endMs: Date.now(), final: true });
  await wait(5);
  rt().emit('asrInfo', {});
  rt().emit('asr', { results: [{ text: 'Nexus 那周五能交付吗' }] });
  rt().emit('asrEnded', {});
  await wait(40);
  const note = rt()
    .rag.at(-1)
    .find((i) => i.title === '【你上一轮被打断】');
  assert.ok(note, 'the fast mouth is told');
  assert.match(note.content, /播放器估计已播：「十月目标是完成试点。」/);
  assert.match(slowCalls.at(-1).fastAnswer, /被打断，播放器估计已播：「十月目标是完成试点。」/);
});

test('name and "停" still interrupt as before, and the heard part is recorded', async () => {
  const { agent, events, player } = await speakingAgent();
  player.played = 2400;
  agent.onContextEntry({ text: 'Nexus 停一下', startMs: Date.now(), endMs: Date.now(), final: true });
  assert.equal(player.aborts, 1);
  assert.equal(agent.speaking, false);
  assert.equal(events.find((e) => e.type === 'answer.interrupted').payload.reason, 'spoken_pause');
  assert.equal(events.find((e) => e.type === 'answer.interrupted').payload.heard, '十月目标是完成试点。');
  const b = await speakingAgent();
  b.agent.onContextEntry({ text: 'Nexus 我换个问题', startMs: Date.now() + 1, endMs: Date.now(), final: true });
  assert.ok(b.events.find((e) => e.type === 'answer.superseded' && e.payload.reason === 'interrupted_by_name'));
  assert.equal(b.agent.feeding, true, 'calling the name opens the question window');
});

test('no barge-in while the question window is open or during a wake acknowledgement', async () => {
  const { agent, player, vad } = await speakingAgent();
  openQuestionWindow(agent, Date.now(), 'test');
  feed(agent, vad, rep(0.9, 12));
  assert.equal(player.ducks, 0);
  assert.equal(player.aborts, 0);
});

test('someone taking the floor mid-sentence lets the sentence finish at half volume, then Nexus yields', async () => {
  const { agent, events, player, vad, rt } = await speakingAgent();
  rt().emit('audio', Buffer.alloc(9600));
  player.played = 2400;
  feed(agent, vad, rep(0.9, 8));
  say(agent, '我不同意这个');
  await wait(110);
  feed(agent, vad, rep(0.9, 1));
  const finishing = events.find((e) => e.type === 'bargein.finishing_sentence').payload;
  assert.deepEqual(finishing, { answerId: agent.turn.id, kind: 'answer', ms: 300 });
  assert.equal(player.ducks, 1);
  assert.equal(player.aborts, 0, 'the sentence is not cut');
  feed(agent, vad, rep(0.05, 12));
  await wait(80);
  assert.equal(player.unducks, 0, 'stays at half volume while finishing');
  await wait(400);
  assert.equal(player.aborts, 1);
  assert.equal(agent.speaking, false);
  assert.equal(events.find((e) => e.type === 'answer.interrupted').payload.reason, 'barge_in');
});
