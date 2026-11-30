import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { FastSlowAgent } from '../packages/meeting/src/fast-slow.mjs';
import {
  bufferedAudioFrames,
  raiseCorrection,
  receiveAsr,
  receiveAsrEnded,
  receiveAsrInfo,
  recentHeard,
  rememberHeard,
  startVisual,
} from './helpers/fast-slow-internals.mjs';
import { StreamPlayer } from '../packages/meeting/src/stream-player.mjs';
import { MeetingBoard } from '../packages/meeting/src/board.mjs';

function fixture({
  waitBeforeReceipt = false,
  waitForSpeechGap = false,
  renderPreparedSpeech = null,
  tail = 900,
  retrieve = async () => [],
  readiness = async () => ({ action: 'think' }),
  slowBrain = null,
  openRealtime = async () => {},
  renderReceipt = (text, { onAudio }) => onAudio(Buffer.alloc(640)),
  writeAudio = async (_buffer, start) => start(),
} = {}) {
  let now = 10000;
  const deadlines = new Map();
  const events = [];
  const board = new MeetingBoard({ clock: () => now });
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
  const realtime = Object.assign(new EventEmitter(), { ready: true, open: openRealtime, close() {}, pushAudio() {} });
  const player = { write: writeAudio, async end() {}, async abort() {} };
  const agent = new FastSlowAgent({
    clock: () => now,
    timers,
    createRealtime: () => realtime,
    player,
    retrieve,
    transcript: () => [],
    fastReadiness: readiness,
    pttTailMs: tail,
    slowBrain,
    renderReceipt,
    renderPreparedSpeech,
    waitForSpeechGap,
    waitBeforeReceipt,
    onBoard: (patch) => board.set(patch),
    onEvent: (type, payload) => events.push({ type, payload, at: now }),
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    agent,
    board,
    events,
    flush,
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

test('PTT edges update the orb immediately and late ASR cannot switch release back to listening', async () => {
  const { agent, board, advance } = fixture();
  board.set({ kind: 'table', rows: [['previous']] });
  assert.equal(agent.pttDown(), true);
  assert.equal(board.value.label, '可以说了');
  assert.deepEqual(board.value.rows, []);
  assert.equal(agent.pttUp(), true);
  assert.equal(board.value.phase, 'thinking');
  receiveAsr(agent, { results: [{ text: '还在到达的转录' }] });
  assert.equal(board.value.phase, 'thinking');
  await advance(4900);
  assert.equal(board.value.phase, 'listening');
});

test('PTT release consumes the same 2500ms feedback budget including tail, with no voice continuation hold', async () => {
  const budgets = [];
  const { agent, events, advance } = fixture({
    readiness: ({ budgetMs }) => {
      budgets.push(budgetMs);
      return { action: 'think' };
    },
  });
  agent.pttDown();
  agent.pttUp();
  await advance(850);
  receiveAsr(agent, { results: [{ text: '请分析发布风险。' }] });
  receiveAsrEnded(agent);
  await advance(50);
  const feedback = events.find((event) => event.type === 'answer.receipt_audio');
  assert.deepEqual(budgets, [1600]);
  assert.equal(feedback?.at, 10900);
  assert.equal(feedback.payload.releaseToFirstAudioMs, 900);
});

test('the current question displays actual World and web stages, while old callbacks cannot overwrite a new capture', async () => {
  let finishWorld;
  let web;
  const { agent, board, advance, flush } = fixture({
    retrieve: (_query, { onWorldLookup }) => {
      onWorldLookup();
      return new Promise((resolve) => {
        finishWorld = resolve;
      });
    },
    slowBrain: (options) => {
      web = options;
      return new Promise(() => {});
    },
  });
  agent.pttDown();
  agent.pttUp();
  receiveAsr(agent, { results: [{ text: '请分析发布风险。' }] });
  receiveAsrEnded(agent);
  await advance(900);
  assert.equal(board.value.label, '正在查公司本体');
  finishWorld([]);
  await flush();
  assert.equal(board.value.label, '正在思考');
  web.onWebLookup();
  assert.equal(board.value.label, '正在联网搜索');
  web.onSearch({ status: 'complete', sources: [], queries: [], failures: [], startedAt: 1, endedAt: 2 });
  assert.equal(board.value.label, '正在思考');
  agent.pttDown();
  web.onWebLookup();
  assert.equal(board.value.label, '可以说了');
});

test('camera renderer keeps the centered orb and renders the supplied phase label', () => {
  const labels = [];
  const labelFonts = [];
  const labelColors = [];
  const arcs = [];
  const gradient = { addColorStop() {} };
  const ctx = new Proxy(
    {
      fillText(text) {
        labels.push(text);
        labelFonts.push(this.font);
        labelColors.push(this.fillStyle);
      },
      arc: (x, y, r) => arcs.push([x, y, r]),
      measureText: (text) => ({ width: text.length * 20 }),
      createRadialGradient: () => gradient,
      createLinearGradient: () => gradient,
    },
    { get: (target, key) => target[key] ?? (() => {}) },
  );
  const sandbox = { window: {}, document: { createElement: () => ({ getContext: () => ctx }) } };
  runInNewContext(
    readFileSync(new URL('../packages/meeting/src/camera/render-board.js', import.meta.url), 'utf8'),
    sandbox,
  );
  for (const label of ['正在听会', '可以说了', '正在思考', '正在查公司本体', '正在联网搜索']) {
    arcs.length = 0;
    labels.length = 0;
    labelFonts.length = 0;
    sandbox.window.NexusMeetingBoard.draw(ctx, { phase: 'thinking', label }, 100);
    assert.deepEqual(labels, [label]);
    assert.match(labelFonts[0], /56px/u);
    assert.ok(arcs.some(([x, y, r]) => x === 640 && y === 280 && r === 76));
    assert.equal(
      arcs.some(([x, y, r]) => x === 640 && y === 280 && r === 76 * 1.16),
      false,
    );
  }
  labels.length = labelFonts.length = labelColors.length = 0;
  sandbox.window.NexusMeetingBoard.draw(
    ctx,
    { phase: 'thinking', label: '正在思考', question: '请比较两个方案的交付风险。'.repeat(20) },
    100,
  );
  assert.equal(labels.length, 4);
  assert.match(labels[3], /…$/u);
  assert.ok(labelFonts.slice(1).every((value) => /28px/u.test(value)));
  assert.deepEqual(labelColors.slice(1), ['#AABBD6', '#AABBD6', '#AABBD6']);
});

test('a failed voice connection clears the PTT thinking screen and permits another press', async () => {
  let rejectConnection,
    attempts = 0;
  const { agent, board, flush } = fixture({
    openRealtime: () =>
      ++attempts === 1
        ? new Promise((_, reject) => {
            rejectConnection = reject;
          })
        : Promise.resolve(),
  });
  assert.equal(agent.pttDown(), true);
  assert.equal(agent.pttUp(), true);
  assert.equal(board.value.phase, 'thinking');
  rejectConnection(Error('offline fixture'));
  await flush();
  assert.equal(board.value.phase, 'error');
  assert.equal(board.value.label, '语音暂未接通');
  assert.equal(agent.pttDown(), true);
  await flush();
  assert.equal(board.value.label, '可以说了');
  assert.equal(attempts, 2);
});

test('the audio sink only acknowledges first sound after accepting the first PCM bytes', async () => {
  let completeWrite;
  const stdin = Object.assign(new EventEmitter(), {
    write(_bytes, done) {
      completeWrite = done;
    },
  });
  const child = Object.assign(new EventEmitter(), { stdin, stderr: { resume() {} }, kill() {} });
  let started = 0;
  const player = new StreamPlayer({ spawnImpl: () => child, exec: async () => {} });
  const send = () =>
    player.write(Buffer.alloc(640), () => {
      started++;
    });
  const failed = send();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 0);
  completeWrite(Error('fixture sink failure'));
  await assert.rejects(failed, /fixture sink failure/);
  assert.equal(started, 0);
  const next = send();
  await new Promise((resolve) => setImmediate(resolve));
  completeWrite();
  assert.equal(await next, true);
  assert.equal(started, 1);
  assert.ok(player.diagnostics().queuedMs > 0);
});

test('a synthesized receipt rejected by the sink is reported as a playback failure', async () => {
  const { agent, events, advance } = fixture({
    writeAudio: async () => {
      throw Error('audio sink fixture');
    },
  });
  agent.pttDown();
  agent.pttUp();
  receiveAsr(agent, { results: [{ text: '请分析发布风险。' }] });
  receiveAsrEnded(agent);
  await advance(900);
  assert.equal(
    events.some((event) => event.type === 'answer.receipt_audio'),
    false,
  );
  assert.ok(events.some((event) => event.type === 'answer.receipt_failed'));
  assert.ok(events.some((event) => event.type === 'answer.deferred' && event.payload.receipt === ''));
});

test('voice summary prepares its receipt during World retrieval and still waits for a possible continuation', async () => {
  let finishWorld, prepareAudio;
  let lookups = 0;
  const worldSource = { id: 'world-fixture', title: '项目依据', text: '公开回放数据' };
  const { agent, events, flush, advance } = fixture({
    retrieve: () => {
      lookups++;
      return new Promise((resolve) => {
        finishWorld = resolve;
      });
    },
    renderReceipt: (text, { onAudio }) =>
      new Promise((resolve) => {
        prepareAudio = () => resolve(onAudio(Buffer.alloc(640)));
      }),
    slowBrain: ({ sources }) => {
      assert.ok(sources.some((source) => source.id === worldSource.id));
      return new Promise(() => {});
    },
  });
  agent.onContextEntry({ text: 'Nexus，总结一下刚才的讨论。', startMs: 10000 });
  await flush();
  receiveAsrInfo(agent, { question_id: 'summary' });
  receiveAsr(agent, { results: [{ text: 'Nexus，总结一下刚才的讨论。' }] });
  receiveAsrEnded(agent);

  await flush();
  assert.equal(typeof prepareAudio, 'function');
  await advance(500);
  prepareAudio();
  await flush();
  assert.ok(!events.some((event) => event.type === 'answer.receipt_audio'));

  await advance(850);
  finishWorld([worldSource]);
  await flush();
  assert.ok(events.some((event) => event.type === 'slow.started'));
  assert.equal(lookups, 1);
  await advance(149);
  assert.ok(!events.some((event) => event.type === 'answer.receipt_audio'));
  await advance(1);
  assert.equal(events.find((event) => event.type === 'answer.receipt_audio')?.at, 11500);
});

test('resuming a voice summary cancels its early receipt and preserves the completed question', async () => {
  let finishFirst;
  const questions = [];
  const { agent, events, flush, advance } = fixture({
    retrieve: (question) =>
      question.includes('风险')
        ? Promise.resolve([])
        : new Promise((resolve) => {
            finishFirst = resolve;
          }),
    slowBrain: ({ question }) => {
      questions.push(question);
      return new Promise(() => {});
    },
  });
  agent.onContextEntry({ text: 'Nexus，总结一下刚才的讨论。', startMs: 10000 });
  await flush();
  receiveAsrInfo(agent, { question_id: 'first' });
  receiveAsr(agent, { results: [{ text: 'Nexus，总结一下刚才的讨论。' }] });
  receiveAsrEnded(agent);
  await advance(1000);
  assert.ok(events.some((event) => event.type === 'answer.receipt_requested'));
  assert.ok(!events.some((event) => event.type === 'answer.receipt_audio'));

  receiveAsrInfo(agent, { question_id: 'continued' });
  receiveAsr(agent, { results: [{ text: '重点是交付风险。' }] });
  receiveAsrEnded(agent);
  await flush();
  finishFirst([]);
  await advance(1499);
  assert.ok(!events.some((event) => event.type === 'answer.receipt_audio'));
  await advance(1);
  assert.deepEqual(questions, ['总结一下刚才的讨论。 重点是交付风险。']);
  const receipts = events.filter((event) => event.type === 'answer.receipt_audio');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].at, 12500);
});

test('queued speech waits on the orb for two quiet seconds without raising a hand', async () => {
  const { agent, board, events, advance } = fixture({
    waitForSpeechGap: true,
    renderPreparedSpeech: (text, { onAudio }) => onAudio(Buffer.alloc(640)),
  });
  const speech = Buffer.alloc(640);
  for (let offset = 0; offset < speech.length; offset += 2) speech.writeInt16LE(1000, offset);
  agent.pushAudio(speech);
  raiseCorrection(agent, { speech: '这次交付条件要再确认。' });
  assert.equal(board.value.phase, 'waiting');
  assert.equal(board.value.label, '等待发言');
  assert.equal(board.value.hand ?? null, null);
  await advance(1500);
  agent.pushAudio(speech);
  await advance(1999);
  assert.equal(
    events.some((event) => event.type === 'supplement.started'),
    false,
  );
  await advance(1);
  assert.equal(events.find((event) => event.type === 'supplement.started')?.at, 13500);
  assert.equal(
    events.some((event) => event.type === 'slow.hand_raised'),
    false,
  );
});

test('stopping a queued gap reply prevents later automatic speech', async () => {
  const { agent, board, events, advance } = fixture({ waitForSpeechGap: true });
  raiseCorrection(agent, { speech: '这次交付条件要再确认。' });
  assert.equal(board.value.phase, 'waiting');
  assert.equal(agent.hush(), true);
  await advance(2500);
  assert.equal(board.value.phase, 'listening');
  assert.equal(
    events.some((event) => event.type === 'supplement.started'),
    false,
  );
});

test('speech during synthesis returns the pending answer to the gap queue before any audio plays', async () => {
  let releaseFirstAudio;
  let attempts = 0;
  let writes = 0;
  const { agent, board, advance, flush } = fixture({
    waitForSpeechGap: true,
    renderPreparedSpeech: async (text, { onAudio }) => {
      if (++attempts === 1)
        await new Promise((resolve) => {
          releaseFirstAudio = resolve;
        });
      await onAudio(Buffer.alloc(640));
    },
    writeAudio: async (buffer, start) => {
      writes++;
      start();
    },
  });
  const speech = Buffer.alloc(640);
  for (let offset = 0; offset < speech.length; offset += 2) speech.writeInt16LE(1000, offset);
  raiseCorrection(agent, { speech: '这次交付条件要再确认。' });
  await advance(2000);
  assert.equal(attempts, 1);
  agent.pushAudio(speech);
  releaseFirstAudio();
  await flush();
  assert.equal(board.value.phase, 'waiting');
  assert.equal(writes, 0);
  await advance(2000);
  assert.equal(attempts, 2);
  assert.equal(writes, 1);
});

test('verified answer plays directly without a holding receipt', async () => {
  const spoken = [];
  const { agent, events, advance } = fixture({
    waitBeforeReceipt: true,
    readiness: async () => ({ action: 'answer', answer: '周五交付。' }),
    renderPreparedSpeech: (text, { onAudio }) => {
      spoken.push(text);
      return onAudio(Buffer.alloc(640));
    },
  });
  await agent.handleQuestion('何时交付？', { byButton: true });
  await advance(3000);
  assert.deepEqual(spoken, ['周五交付。']);
  assert.equal(
    events.some((event) => event.type === 'answer.receipt_requested'),
    false,
  );
});

test('a result ready within the feedback window suppresses the holding receipt', async () => {
  const spoken = [];
  const { agent, events, advance } = fixture({
    waitBeforeReceipt: true,
    slowBrain: async () => ({ supplement: true, speech: '周五交付。', chat: '周五交付。' }),
    renderPreparedSpeech: (text, { onAudio }) => {
      spoken.push(text);
      return onAudio(Buffer.alloc(640));
    },
  });
  await agent.handleQuestion('何时交付？', { byButton: true });
  await advance(3000);
  assert.deepEqual(spoken, ['周五交付。']);
  assert.equal(
    events.some((event) => event.type === 'answer.receipt_requested'),
    false,
  );
});

test('still waiting at the feedback deadline produces one bounded receipt', async () => {
  const { agent, events, advance } = fixture({
    waitBeforeReceipt: true,
    slowBrain: () => new Promise(() => {}),
  });
  await agent.handleQuestion('何时交付？', { byButton: true });
  await advance(2499);
  assert.equal(
    events.some((event) => event.type === 'answer.receipt_requested'),
    false,
  );
  await advance(1);
  assert.equal(events.find((event) => event.type === 'answer.receipt_requested')?.at, 12500);
  assert.equal(events.filter((event) => event.type === 'answer.receipt_audio').length, 1);
});

test('switching meetings clears prior heard speech, pending visuals and realtime audio', async () => {
  const { agent, board, flush } = fixture();
  const oldRealtime = await agent.ensure();
  let resolveVisual;
  const turn = { id: 'old-question', body: '画表格', startedAt: 10000 };
  startVisual(
    agent,
    turn,
    () =>
      new Promise((resolve) => {
        resolveVisual = resolve;
      }),
  );
  agent.pushAudio(Buffer.alloc(640), 10000);
  rememberHeard(agent, { question: '旧问题', heard: '旧答案', at: 10000, complete: false });
  assert.equal(recentHeard(agent).heard, '旧答案');
  agent.stop('meeting_switched');
  agent.resetConversation();
  resolveVisual({ board: { kind: 'table', rows: [['旧会议资料']] } });
  oldRealtime.emit('asr', { results: [{ text: '旧会议迟到的转录' }] });
  await flush();
  assert.equal(recentHeard(agent), null);
  assert.equal(bufferedAudioFrames(agent), 0);
  assert.equal(agent.rt, null);
  assert.equal(board.value.rows.length, 0);
});
