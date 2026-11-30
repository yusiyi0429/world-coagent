import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { isPttHeld } from './helpers/fast-slow-internals.mjs';

// The keyboard mic's second button (✗) makes Nexus stop at once: agent.hush().
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
class FakeRealtime extends EventEmitter {
  constructor() {
    super();
    this.ready = false;
    this.audio = [];
    this.rag = [];
    this.queries = [];
  }
  async open() {
    this.ready = true;
  }
  pushAudio(pcm) {
    this.audio.push(pcm);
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
    this.writes = 0;
    this.aborts = 0;
  }
  async write(buf, onStart) {
    if (!this.writes++) onStart?.();
  }
  async end() {
    this.writes = 0;
    return 0;
  }
  async abort() {
    this.aborts++;
    return 0;
  }
}
function setup(options = {}) {
  const rts = [],
    events = [],
    boards = [],
    player = new FakePlayer();
  const agent = new FastSlowAgent({
    createRealtime: () => {
      const rt = new FakeRealtime();
      rts.push(rt);
      return rt;
    },
    player,
    retrieve: async () => [],
    transcript: () => [],
    onEvent: (type, payload) => events.push({ type, payload }),
    onBoard: (b) => boards.push(b),
    followUpMs: 200,
    continuationGraceMs: 20,
    firstAudioTimeoutMs: 300,
    slowQuietMs: 20,
    slowMaxWaitMs: 200,
    ...options,
  });
  return { agent, events, boards, player, rt: () => rts.at(-1) };
}
async function ask(s, question = 'Nexus 这两个方案怎么取舍') {
  s.agent.onContextEntry({ text: question, startMs: Date.now() - 300, endMs: Date.now(), final: true });
  await wait(5);
  s.rt().emit('asrInfo', {});
  s.rt().emit('asr', { results: [{ text: question }] });
  s.rt().emit('asrEnded', {});
  await wait(40);
}

test('stop key: Nexus stops mid-sentence, the queued supplement is dropped, no question window opens', async () => {
  let resolve;
  const s = setup({
    slowBrain: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  await ask(s);
  s.rt().emit('sentenceStart', { tts_type: 'external_rag', text: '初步看 A 更稳。', reply_id: 'r1' });
  s.rt().emit('audio', Buffer.alloc(4800));
  await wait(10);
  assert.equal(s.agent.speaking, true);
  resolve({ supplement: true, speech: 'A 方案的关键风险在交付周期。', board: null });
  await wait(5);
  assert.equal(s.agent.hush('stop_key'), true);
  assert.equal(s.agent.speaking, false);
  assert.equal(s.player.aborts, 1);
  assert.equal(s.agent.feeding, false);
  assert.ok(
    s.events.find((e) => e.type === 'answer.interrupted' && e.payload.reason === 'stop_key'),
    'the stop key pauses: what was heard is recorded',
  );
  assert.equal(s.boards.at(-1).phase, 'listening');
  const opened = s.events.filter((e) => e.type === 'window.opened').length;
  // The model keeps streaming the rest of its reply: none of it is played.
  s.rt().emit('sentenceStart', { tts_type: 'external_rag', text: '其次是预算。', reply_id: 'r1' });
  s.rt().emit('audio', Buffer.alloc(4800));
  s.rt().emit('ttsEnded', { reply_id: 'r1' });
  await wait(300);
  assert.equal(s.player.writes, 1, 'nothing after the stop is played');
  assert.equal(s.rt().queries.length, 0, 'the supplement is never spoken');
  assert.equal(s.events.filter((e) => e.type === 'window.opened').length, opened, 'no follow-up window');
});

test('stop key while a question is being asked or prepared drops it', async () => {
  const s = setup({ wakeMode: 'ptt', pttTailMs: 20, pttEndWaitMs: 60 });
  s.agent.pttDown();
  await wait(5);
  assert.equal(s.agent.feeding, true);
  s.rt().emit('asrInfo', {});
  s.rt().emit('asr', { results: [{ text: '十月目标是什么' }] });
  assert.equal(s.agent.hush(), true);
  assert.equal(s.agent.feeding, false);
  assert.equal(isPttHeld(s.agent), false);
  assert.equal(s.agent.pttUp(), false, 'the button release after a stop does nothing');
  s.rt().emit('asrEnded', {});
  await wait(100);
  assert.ok(!s.events.some((e) => e.type === 'question.accepted'), 'the half-asked question is not answered');
  // The next press works normally.
  assert.equal(s.agent.pttDown(), true);
});

test('stop key when Nexus is quiet does nothing harmful; voice wake and "停" still work', async () => {
  const s = setup();
  assert.equal(s.agent.hush(), false);
  await ask(s, 'Nexus 十月目标是什么');
  assert.ok(
    s.events.find((e) => e.type === 'question.accepted'),
    'name wake still works after a stop',
  );
  s.rt().emit('sentenceStart', { tts_type: 'external_rag', text: '十月目标是完成试点。', reply_id: 'r1' });
  s.rt().emit('audio', Buffer.alloc(480));
  await wait(10);
  s.agent.onContextEntry({ text: 'Nexus 停一下', startMs: Date.now(), endMs: Date.now(), final: true });
  assert.ok(
    s.events.find((e) => e.type === 'answer.interrupted' && e.payload.reason === 'spoken_pause'),
    '"Nexus 停一下" pauses like the stop key',
  );
});

test('the helper and the control port speak the same stop action over the existing /ptt path', () => {
  const compact = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\s+/g, '');
  const helper = compact('../apps/ptt-client/main.mjs');
  const routes = compact('../apps/feishu/control-routes.ts');
  const main = compact('../apps/feishu/runtime.mjs');
  assert.match(helper, /send\('\/ptt',\{action:'stop'\}\)/);
  assert.match(helper, /paths:\['\/ptt','\/wake-mode'\]/, 'no new relay path needed');
  assert.match(routes, /action!=='down'&&action!=='up'&&action!=='stop'/);
  assert.match(main, /agent\.hush\('stop_key'\)/);
});

test('stop key after the model has sent everything: the playing tail does not come back as a finished answer', async () => {
  const s = setup();
  let finishEnd;
  s.player.end = () =>
    new Promise((r) => {
      finishEnd = () => r(0);
    });
  await ask(s, 'Nexus 详细讲讲每件事的负责人');
  s.rt().emit('sentenceStart', { tts_type: 'external_rag', text: '第一件是试点，负责人林知远。', reply_id: 'r1' });
  s.rt().emit('audio', Buffer.alloc(4800));
  s.rt().emit('ttsEnded', { reply_id: 'r1' });
  await wait(10);
  assert.equal(s.agent.speaking, true, 'the tail is still playing');
  s.agent.hush('stop_key');
  const boards = s.boards.length;
  // A new question starts right after the stop and is being answered.
  await ask(s, 'Nexus 下周有什么风险');
  s.rt().emit('sentenceStart', { tts_type: 'external_rag', text: '主要风险在交付。', reply_id: 'r2' });
  s.rt().emit('audio', Buffer.alloc(480));
  await wait(10);
  assert.equal(s.agent.speaking, true);
  finishEnd();
  await wait(10);
  const generated = s.events.filter((e) => e.type === 'answer.generated');
  assert.ok(!generated.some((e) => !e.payload.interrupted), 'no full-text answer.generated for the stopped turn');
  assert.equal(s.agent.speaking, true, 'the new answer is still speaking');
  assert.ok(
    !s.boards.slice(boards).some((b) => b.points?.[0]?.text?.includes('第一件是试点')),
    'the stopped answer does not reappear on screen',
  );
});

test('one press is enough: audio already queued behind a slow speaker is dropped, not resumed', async () => {
  const s = setup();
  const gates = [];
  let after = 0,
    stopped = false;
  // Like pacat: each write waits for the speaker (drain), so most of a fast-streamed answer sits in the queue.
  s.player.write = async (buf, onStart) => {
    if (stopped) after++;
    if (!s.player.writes++) onStart?.();
    await new Promise((r) => gates.push(r));
  };
  await ask(s, 'Nexus 讲讲这个月最重要的三件事');
  s.rt().emit('sentenceStart', {
    tts_type: 'external_rag',
    text: '第一是架构，第二是方法，第三是 TokenHub。',
    reply_id: 'r1',
  });
  for (let i = 0; i < 20; i++) s.rt().emit('audio', Buffer.alloc(4800));
  s.rt().emit('ttsEnded', { reply_id: 'r1' });
  await wait(10);
  gates.shift()?.();
  await wait(5);
  s.agent.hush('stop_key');
  stopped = true;
  // The speaker frees up: nothing queued may play any more.
  for (let i = 0; i < 25; i++) {
    gates.shift()?.();
    await wait(1);
  }
  await wait(10);
  assert.equal(after, 0, 'no audio written after a single stop');
  assert.equal(s.events.filter((e) => e.type === 'answer.interrupted').length, 1);
});
