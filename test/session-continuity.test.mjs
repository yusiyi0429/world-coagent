import test from 'node:test';
import assert from 'node:assert/strict';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import {
  bufferedAudioFrames,
  finishSpokenAnswer,
  interject,
  markSpeaking,
  prefetchedRetrieval,
  replacePrefetchedRetrieval,
  sendSupplementToChat,
  setCurrentTurn,
  useRealtime,
} from './helpers/fast-slow-internals.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(overrides = {}) {
  const slowRequests = [],
    board = [],
    chat = [];
  let scope = 1;
  const agent = new FastSlowAgent({
    createRealtime: () => {
      throw Error('Unexpected realtime connection');
    },
    player: {
      async end() {
        return 320;
      },
      async abort() {},
    },
    retrieve: async () => [],
    transcript: () => [],
    capturePreparedContext: () => scope,
    validatePreparedContext: (lease) => lease === scope,
    slowBrain: (input) => {
      slowRequests.push(input);
      return new Promise(() => {});
    },
    timers: {
      setTimeout() {
        return 0;
      },
      clearTimeout() {},
    },
    onBoard: (patch) => board.push(patch),
    onChat: (message) => chat.push(message),
    ...overrides,
  });
  return { agent, board, chat, slowRequests, changeScope: () => scope++ };
}

test('next question receives delivered answer history only within the current audience scope', async () => {
  const { agent, slowRequests, changeScope } = fixture();
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('刚才定了哪两件事？', { byButton: true });
  const turn = agent.turn;
  turn.spoken = '第一件周三交付。第二件周五复盘。';
  finishSpokenAnswer(agent);
  await flush();
  await agent.handleQuestion('第二件是谁负责？', { byButton: true });
  assert.match(slowRequests.at(-1).deliveryHistory, /第二件周五复盘/);
  changeScope();
  await agent.handleQuestion('接着说刚才那件事', { byButton: true });
  assert.doesNotMatch(slowRequests.at(-1).deliveryHistory, /周五复盘/);
});

test('withdrawal blocks an in-flight visual from showing or posting overflow', async () => {
  let resolveVisual;
  const { agent, board, chat } = fixture({
    visualGen: () =>
      new Promise((resolve) => {
        resolveVisual = resolve;
      }),
  });
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('画个表', { byButton: true });
  await agent.handleQuestion('这题算了', { byButton: true });
  resolveVisual({ board: { kind: 'table', title: '旧表', overflow: { count: 1, text: '旧题内容' } } });
  await flush();
  assert.equal(
    board.some((patch) => patch.title === '旧表'),
    false,
  );
  assert.deepEqual(chat, []);
});

test('keyboard stop silences the pending answer while preserving its verified written result', async () => {
  let resolveSlow;
  const { agent, chat } = fixture({
    slowBrain: () =>
      new Promise((resolve) => {
        resolveSlow = resolve;
      }),
  });
  useRealtime(agent, {
    ready: true,
    ragText() {},
    textQuery() {
      assert.fail('Stopped answer reopened audio');
    },
  });
  await agent.handleQuestion('请分析进度', { byButton: true });
  assert.equal(agent.hush(), true);
  resolveSlow({ supplement: true, speech: '进展已核对', chat: '测试依据' });
  await flush();
  assert.equal(chat.length, 1);
  assert.match(chat[0].text, /测试依据/);
});

test('a delayed visual cannot use a previous audience even without another question', async () => {
  let resolveVisual;
  const { agent, board, changeScope } = fixture({
    visualGen: () =>
      new Promise((resolve) => {
        resolveVisual = resolve;
      }),
  });
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('画个表', { byButton: true });
  changeScope();
  resolveVisual({ board: { kind: 'table', title: '旧权限表' } });
  await flush();
  assert.equal(
    board.some((patch) => patch.title === '旧权限表'),
    false,
  );
});

test('exact voice controls distinguish pausing speech from cancelling a question', async () => {
  const pending = [];
  const { agent, chat } = fixture({
    slowBrain: (input) => new Promise((resolve) => pending.push({ input, resolve })),
  });
  useRealtime(agent, {
    ready: true,
    ragText() {},
    textQuery() {
      assert.fail('Voice control restarted output');
    },
  });
  await agent.handleQuestion('请分析第一个问题', { byButton: true });
  agent.onContextEntry({ text: 'Nexus，先别说。', startMs: 1 });
  assert.equal(pending[0].input.signal.aborted, false);
  pending[0].resolve({ supplement: true, speech: '第一个结论', chat: '第一个书面依据' });
  await flush();
  await agent.handleQuestion('请分析第二个问题', { byButton: true });
  agent.onContextEntry({ text: '这题算了。', startMs: 2 });
  assert.equal(pending[1].input.signal.aborted, true);
  pending[1].resolve({ supplement: true, speech: '第二个结论', chat: '第二个书面依据' });
  await flush();
  assert.deepEqual(
    chat.map((message) => message.text),
    ['第一个书面依据'],
  );
});

test('a completed reset discards the earlier delivered answer and the captured audio buffer', async () => {
  const { agent, slowRequests } = fixture();
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('刚才是谁负责？', { byButton: true });
  const turn = agent.turn;
  turn.spoken = '之前是小李。';
  finishSpokenAnswer(agent);
  await flush();
  agent.pushAudio(Buffer.alloc(640));
  agent.stop('operator_reset');
  agent.resetConversation();
  assert.equal(agent.rt, null);
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('现在是谁负责？', { byButton: true });
  assert.equal(slowRequests.at(-1).deliveryHistory, '');
  assert.equal(bufferedAudioFrames(agent), 0);
});

test('a correction whose retrieval finishes after reset does not launch research in the next context', async () => {
  let release;
  const { agent, slowRequests } = fixture({
    retrieve: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  const now = agent.clock();
  setCurrentTurn(agent, { id: 'prior-answer', kind: 'answer', body: '什么时候发版？', done: true });
  interject(agent, { start: now - 11000, texts: new Map([[now - 11000, '补充一下，是十二月发版']]) });
  assert.ok(release);
  agent.stop('operator_reset');
  agent.resetConversation();
  release([{ id: 'old', text: '旧题资料' }]);
  await flush();
  assert.equal(slowRequests.length, 0);
});

test('continue references the interrupted question and avoids treating its planned tail as heard', async () => {
  const { agent, slowRequests } = fixture();
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('请比较青岚的两个方案', { byButton: true });
  const turn = agent.turn;
  turn.firstAudioAt = agent.clock();
  turn.segments = [
    { text: '先说成本。', samples: 320 },
    { text: '未播的第二点。', samples: 320 },
  ];
  turn.playedBefore = 320;
  markSpeaking(agent);
  agent.hush();
  await agent.handleQuestion('继续说', { byButton: true });
  assert.match(slowRequests.at(-1).question, /青岚的两个方案/);
  assert.match(slowRequests.at(-1).fastAnswer, /播放器估计已播.*先说成本/);
  assert.doesNotMatch(slowRequests.at(-1).fastAnswer, /未播的第二点/);
});

test('continue after a pause before the first audio returns to the original question', async () => {
  const { agent, slowRequests } = fixture();
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('请比较青岚的两个方案', { byButton: true });
  assert.equal(agent.hush(), true);
  await agent.handleQuestion('继续说', { byButton: true });
  assert.match(slowRequests.at(-1).question, /青岚的两个方案/);
});

test('interrupted text fallback keeps the origin audience and source checks', () => {
  const { agent, chat, changeScope } = fixture();
  const origin = { id: 'a', preparedContext: 1 };
  const job = { turn: origin, answerId: 'a', question: '第一题' };
  changeScope();
  sendSupplementToChat(
    agent,
    { parentId: 'a', question: '第一题', speech: '过期的答案', detail: '过期的依据', item: { job } },
    'stop_key',
  );
  assert.deepEqual(chat, []);
});

test('stale retrieval cannot clear a new question prefetch after reset', async () => {
  let release;
  const { agent } = fixture({
    retrieve: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  useRealtime(agent, { ready: true, ragText() {} });
  const first = agent.handleQuestion('旧题', { byButton: true });
  agent.stop('operator_reset');
  agent.resetConversation();
  const newer = { query: '新题' };
  replacePrefetchedRetrieval(agent, newer);
  release([]);
  await first;
  assert.equal(prefetchedRetrieval(agent), newer);
});

test('session message window keeps stable roles and clears its scope on reset', async () => {
  const { MeetingStore } = await import('../packages/session/src/store.mjs');
  const { MeetingSession } = await import('../packages/session/src/session.mjs');
  const { randomUUID } = await import('node:crypto');
  const store = new MeetingStore();
  const meeting = store.create();
  const session = new MeetingSession(store, meeting.id, { projectMessages: true });
  const answerId = randomUUID();
  const first = session.append('fastslow.question.accepted', { answerId, question: '什么时候验收？', kind: 'answer' });
  const duplicate = session.append('answer.started', { answerId, question: '什么时候验收？' });
  const toolCallId = randomUUID();
  session.recordReasoningTool('slow.started', { answerId, toolCallId });
  session.recordReasoningTool('slow.finished', { answerId, toolCallId, supplement: true });
  session.append('fastslow.answer.generated', { answerId, text: '周五。' });
  assert.equal(first.payload.messageId, duplicate.payload.messageId);
  const history = session.messageWindow();
  assert.deepEqual(
    history.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'assistant'],
  );
  assert.equal(history.toolCalls[0].id, toolCallId);
  session.resetContext();
  assert.deepEqual(session.messageWindow().messages, []);
  session.append('fastslow.question.accepted', { answerId: randomUUID(), question: '谁负责？', kind: 'answer' });
  assert.notEqual(session.messageWindow().conversationId, history.conversationId);
});

test('delivery history carries only the two latest spoken answers', async () => {
  const { agent, slowRequests } = fixture();
  useRealtime(agent, { ready: true, ragText() {} });
  for (const [question, spoken] of [
    ['第一件是什么？', '第一件周三交付。'],
    ['第二件是什么？', '第二件周五复盘。'],
    ['第三件是什么？', '第三件下周验收。'],
  ]) {
    await agent.handleQuestion(question, { byButton: true });
    agent.turn.spoken = spoken;
    finishSpokenAnswer(agent);
    await flush();
  }
  await agent.handleQuestion('还有别的吗？', { byButton: true });
  const history = slowRequests.at(-1).deliveryHistory;
  assert.doesNotMatch(history, /周三交付/);
  assert.match(history, /问：第二件是什么？\n已播：第二件周五复盘。/);
  assert.match(history, /问：第三件是什么？\n已播：第三件下周验收。/);
});

test('resuming a paused answer forgets what was heard of an older interrupted one', async () => {
  const { agent, slowRequests } = fixture();
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('请比较青岚的两个方案', { byButton: true });
  const first = agent.turn;
  first.firstAudioAt = agent.clock();
  first.segments = [{ text: '先说成本。', samples: 320 }];
  first.playedBefore = 160;
  markSpeaking(agent);
  agent.hush();
  await agent.handleQuestion('那交付时间呢？', { byButton: true });
  agent.hush();
  await agent.handleQuestion('继续说', { byButton: true });
  assert.match(slowRequests.at(-1).question, /交付时间/);
  assert.doesNotMatch(slowRequests.at(-1).fastAnswer, /先说/);
});

test('a pause older than two minutes is not resumed', async () => {
  let now = 1000;
  const { agent, slowRequests } = fixture({ clock: () => now });
  useRealtime(agent, { ready: true, ragText() {} });
  await agent.handleQuestion('请比较青岚的两个方案', { byButton: true });
  agent.hush();
  now += 121000;
  await agent.handleQuestion('继续说', { byButton: true });
  assert.doesNotMatch(slowRequests.at(-1).question, /青岚/);
});
