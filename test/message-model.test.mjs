import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessageModel, buildModelContext } from '../packages/session/src/message-model.mjs';

// 构造与 store.append 返回形状一致的事件：{seq,id,meetingId,type,at,payload,seq}
let seqCounter = 0;
function event(type, payload, { meetingId = 'm-1', at = 1000, seq, id } = {}) {
  seqCounter += 1;
  return { id: id ?? `ev-${seqCounter}`, meetingId, type, at, payload, seq: seq ?? seqCounter };
}

function textOf(message) {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

test('本地输入路径：answer.started 的 question 映射为 user 消息', () => {
  const model = buildMessageModel('conv-1', [
    event('answer.started', {
      answerId: 'a1',
      requestId: 'r1',
      question: '今天议程是什么？',
      sourceIds: [],
      contextRevision: 0,
    }),
  ]);
  assert.equal(model.messages.length, 1);
  const user = model.messages[0];
  assert.equal(user.role, 'user');
  assert.equal(textOf(user), '今天议程是什么？');
  assert.equal(user.turnId, 'a1');
  assert.equal(user.status, 'accepted');
  assert.equal(user.conversationId, 'conv-1');
});

test('语音路径：fastslow.question.accepted 映射为 user 消息，同一 answerId 与 answer.started 不重复', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: '帮我总结一下', kind: 'answer' }),
    event('answer.started', {
      answerId: 'a1',
      requestId: 'r1',
      question: '帮我总结一下',
      sourceIds: [],
      contextRevision: 0,
    }),
  ]);
  const users = model.messages.filter((m) => m.role === 'user');
  assert.equal(users.length, 1);
  assert.equal(textOf(users[0]), '帮我总结一下');
});

test('fastslow.answer.generated 与本地 answer.generated 都映射为 assistant 消息', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.answer.generated', { answerId: 'a1', text: '快速回答', question: 'Q', path: 'fast' }),
    event('fastslow.question.accepted', { answerId: 'a2', question: 'Q2', kind: 'answer' }),
    event('answer.generated', { answerId: 'a2', text: '本地回答', sourceIds: [], playback: 'not_confirmed' }),
  ]);
  const answers = model.messages.filter((m) => m.role === 'assistant');
  assert.equal(answers.length, 2);
  assert.equal(textOf(answers[0]), '快速回答');
  assert.equal(textOf(answers[1]), '本地回答');
  assert.equal(answers[0].turnId, 'a1');
  assert.equal(answers[0].status, 'generated');
});

test('慢思考补充：fastslow.answer.supplement_spoken 映射为 assistant 消息且状态为 spoken', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.answer.supplement_spoken', { answerId: 'a1', text: '补充说明' }),
  ]);
  const answer = model.messages.find((m) => m.role === 'assistant');
  assert.equal(textOf(answer), '补充说明');
  assert.equal(answer.status, 'spoken');
  assert.equal(answer.turnId, 'a1');
});

test('历史 rag_sent 只证明送出资料，生成回答不证明检索调用成功', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q' }),
    event('fastslow.answer.rag_sent', { answerId: 'a1', items: 3, chars: 500, sources: 2 }),
    event('fastslow.answer.generated', { answerId: 'a1', text: 'A' }),
  ]);
  const call = model.toolCalls.find((c) => c.name === 'retrieve');
  assert.equal(call.status, 'pending');
  assert.deepEqual(call.arguments, { items: 3, chars: 500, sources: 2 });
  assert.equal(model.messages.find((m) => m.id === call.callerMessageId).status, 'tool_request');
  assert.equal(
    model.messages.some((m) => m.role === 'tool'),
    false,
  );
});

test('慢思考：slow.started → slow.finished 映射为 succeeded 工具调用与结果消息', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.slow.started', { answerId: 'a1', model: 'glm-4' }),
    event('fastslow.slow.finished', { answerId: 'a1', supplement: '深入补充', relation: 'add', durationMs: 500 }),
    event('fastslow.answer.generated', { answerId: 'a1', text: 'A', question: 'Q', path: 'fast' }),
  ]);
  const call = model.toolCalls.find((c) => c.name === 'slow_brain');
  assert.equal(call.status, 'succeeded');
  assert.equal(call.result.supplement, '深入补充');
  const toolMessage = model.messages.find((m) => m.role === 'tool');
  assert.ok(textOf(toolMessage).includes('深入补充'));
  assert.equal(toolMessage.toolCallId, call.id);
});

test('板书：visual.started → visual.shown 映射为 succeeded；visual.failed 映射为 failed', () => {
  const ok = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.visual.started', { answerId: 'a1' }),
    event('fastslow.visual.shown', { answerId: 'a1', kind: 'points', durationMs: 120 }),
  ]);
  assert.equal(ok.toolCalls.find((c) => c.name === 'visual_gen').status, 'succeeded');

  const failed = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.visual.started', { answerId: 'a1' }),
    event('fastslow.visual.failed', { answerId: 'a1', code: 'VISUAL_FAILED' }),
  ]);
  const call = failed.toolCalls.find((c) => c.name === 'visual_gen');
  assert.equal(call.status, 'failed');
  assert.equal(call.result.code, 'VISUAL_FAILED');
});

test('并行工具调用：慢思考与板书同轮并行，分别成行且互不覆盖', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.slow.started', { answerId: 'a1', model: 'glm-4' }),
    event('fastslow.visual.started', { answerId: 'a1' }),
    event('fastslow.visual.shown', { answerId: 'a1', kind: 'points', durationMs: 80 }),
    event('fastslow.slow.finished', { answerId: 'a1', supplement: 'S', relation: 'add', durationMs: 300 }),
  ]);
  const calls = model.toolCalls.filter((c) => c.turnId === 'a1');
  assert.equal(calls.length, 2);
  const ids = new Set(calls.map((c) => c.id));
  assert.equal(ids.size, 2);
  const byName = Object.fromEntries(calls.map((c) => [c.name, c.status]));
  assert.deepEqual(byName, { slow_brain: 'succeeded', visual_gen: 'succeeded' });
  // 两条 tool 消息分别关联各自 toolCallId
  const toolMessages = model.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 2);
  assert.deepEqual(new Set(toolMessages.map((m) => m.toolCallId)), ids);
});

test('取消：slow.cancelled 将未完成工具调用置为 cancelled 并产出取消结果消息', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.slow.started', { answerId: 'a1', model: 'glm-4' }),
    event('fastslow.slow.cancelled', { answerId: 'a1', reason: 'merged_into_follow_up' }),
  ]);
  const call = model.toolCalls.find((c) => c.name === 'slow_brain');
  assert.equal(call.status, 'cancelled');
  const toolMessage = model.messages.find((m) => m.role === 'tool');
  assert.equal(toolMessage.status, 'cancelled');
});

test('未知：answer.interrupted 将仍在等待的工具调用置为 unknown，不伪造成成功', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.answer.rag_sent', { answerId: 'a1', items: 2, chars: 100, sources: 1 }),
    event('fastslow.answer.interrupted', {
      answerId: 'a1',
      kind: 'answer',
      reason: 'barge_in',
      heard: '',
      planned: 'A',
      complete: false,
    }),
  ]);
  const call = model.toolCalls.find((c) => c.name === 'retrieve');
  assert.equal(call.status, 'unknown');
  const toolMessage = model.messages.find((m) => m.role === 'tool');
  assert.equal(toolMessage.status, 'unknown');
});

test('失败：answer.failed 将未完成工具调用置为 failed', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.answer.rag_sent', { answerId: 'a1', items: 1, chars: 10, sources: 0 }),
    event('fastslow.answer.failed', { answerId: 'a1', code: 'ANSWER_FAILED' }),
  ]);
  assert.equal(model.toolCalls.find((c) => c.name === 'retrieve').status, 'failed');
});

test('事实纠错：fastslow.answer_check.* 与 self_check 映射为即时完成的工具调用', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.answer.generated', { answerId: 'a1', text: 'A', question: 'Q', path: 'fast' }),
    event('fastslow.answer_check.correct', {
      answerId: 'a1',
      reason: 'verified',
      utterance: '刚才说得对吗',
      type: 'claim',
      confidence: 0.9,
      correct: true,
      sourceId: 's1',
      message: null,
    }),
    event('fastslow.self_check', { answerId: 'a1', verdict: 'ok', confidence: 0.8 }),
  ]);
  const check = model.toolCalls.find((c) => c.name === 'fact_check');
  assert.equal(check.status, 'succeeded');
  assert.equal(check.turnId, 'a1');
  assert.equal(check.result.correct, true);
  const selfCheck = model.toolCalls.find((c) => c.name === 'self_check');
  assert.equal(selfCheck.status, 'succeeded');
});

test('A→B 修订：同一 answerId 二次生成（interrupted 重发）不改写已生成的 assistant 消息', () => {
  const model = buildMessageModel('conv-1', [
    event('fastslow.question.accepted', { answerId: 'a1', question: 'Q', kind: 'answer' }),
    event('fastslow.answer.generated', { answerId: 'a1', text: '第一版回答', question: 'Q', path: 'fast' }),
    event('fastslow.answer.interrupted', {
      answerId: 'a1',
      kind: 'answer',
      reason: 'barge_in',
      heard: '第一版',
      planned: '第一版回答',
      complete: false,
    }),
    event('fastslow.answer.generated', {
      answerId: 'a1',
      text: '被打断后实际听到的话',
      fullText: '第一版回答',
      interrupted: true,
      reason: 'barge_in',
      question: 'Q',
      path: 'fast',
    }),
  ]);
  const answers = model.messages.filter((m) => m.role === 'assistant');
  assert.equal(answers.length, 2);
  // 第一条保持原文本不被改写，第二条按事件追加
  assert.equal(textOf(answers[0]), '第一版回答');
  assert.equal(textOf(answers[1]), '被打断后实际听到的话');
  assert.notEqual(answers[0].id, answers[1].id);
});

test('seq 超过 Number.MAX_SAFE_INTEGER 时显式拒绝并返回错误码 SEQ_UNSAFE', () => {
  const unsafe = 2 ** 53;
  assert.equal(Number.isSafeInteger(unsafe), false);
  assert.throws(
    () =>
      buildMessageModel('conv-1', [
        event('answer.started', { answerId: 'a1', requestId: 'r1', question: 'Q', sourceIds: [] }, { seq: unsafe }),
      ]),
    (error) => error.code === 'SEQ_UNSAFE',
  );
});

test('未映射的生命周期事件不产生消息行；conversations 输出单行投影', () => {
  const model = buildMessageModel('conv-1', [event('meeting.created', { title: 'T' }), event('fastslow.ptt.down', {})]);
  assert.equal(model.messages.length, 0);
  assert.equal(model.toolCalls.length, 0);
  assert.equal(model.conversations.length, 1);
  assert.equal(model.conversations[0].id, 'conv-1');
});

test('buildModelContext：按条数与字符数有界截断并标记 truncated', () => {
  const messages = [];
  for (let i = 1; i <= 5; i++) {
    messages.push({
      id: `msg-${i}`,
      conversationId: 'conv-1',
      role: i % 2 ? 'user' : 'assistant',
      turnId: `t${i}`,
      parentMessageId: null,
      content: [{ type: 'text', text: 'x'.repeat(10) }],
      status: 'generated',
      createdAt: i,
    });
  }
  const bounded = buildModelContext('conv-1', { messages, toolCalls: [] }, { maxMessages: 3, maxChars: 1000 });
  assert.equal(bounded.messages.length, 3);
  assert.deepEqual(
    bounded.messages.map((m) => m.id),
    ['msg-3', 'msg-4', 'msg-5'],
  );
  assert.equal(bounded.truncated, true);

  const byChars = buildModelContext('conv-1', { messages, toolCalls: [] }, { maxMessages: 10, maxChars: 25 });
  assert.equal(byChars.messages.length, 2);
  assert.equal(byChars.truncated, true);

  const full = buildModelContext('conv-1', { messages, toolCalls: [] }, { maxMessages: 10, maxChars: 1000 });
  assert.equal(full.truncated, false);
  assert.equal(full.messages.length, 5);
});

test('buildModelContext：纳入窗口内 tool 消息关联的工具调用，丢弃窗口外引用', () => {
  const toolCall = { id: 'call-1', conversationId: 'conv-1', name: 'slow_brain', status: 'succeeded' };
  const messages = [
    {
      id: 'msg-1',
      conversationId: 'conv-1',
      role: 'user',
      turnId: 't1',
      parentMessageId: null,
      content: [{ type: 'text', text: 'Q' }],
      status: 'accepted',
      createdAt: 1,
    },
    {
      id: 'msg-2',
      conversationId: 'conv-1',
      role: 'assistant',
      turnId: 't1',
      parentMessageId: null,
      content: [{ type: 'text', text: 'A' }],
      status: 'generated',
      createdAt: 2,
    },
    {
      id: 'msg-3',
      conversationId: 'conv-1',
      role: 'tool',
      turnId: 't1',
      parentMessageId: 'msg-2',
      toolCallId: 'call-1',
      content: [{ type: 'text', text: 'S' }],
      status: 'succeeded',
      createdAt: 3,
    },
    {
      id: 'msg-4',
      conversationId: 'conv-1',
      role: 'user',
      turnId: 't2',
      parentMessageId: null,
      content: [{ type: 'text', text: 'Q2' }],
      status: 'accepted',
      createdAt: 4,
    },
  ];
  const bounded = buildModelContext('conv-1', { messages, toolCalls: [toolCall] }, { maxMessages: 2, maxChars: 1000 });
  // 窗口只剩 msg-3/msg-4 时 tool 消息仍在窗口内，其工具调用被保留
  assert.deepEqual(
    bounded.messages.map((m) => m.id),
    ['msg-3', 'msg-4'],
  );
  assert.equal(bounded.toolCalls.length, 1);
  assert.equal(bounded.toolCalls[0].id, 'call-1');
});

test('buildModelContext：非法限额（非正整数）显式报错', () => {
  const messages = [
    {
      id: 'm',
      conversationId: 'conv-1',
      role: 'user',
      turnId: 't',
      parentMessageId: null,
      content: [{ type: 'text', text: 'Q' }],
      status: 'accepted',
      createdAt: 1,
    },
  ];
  assert.throws(
    () => buildModelContext('conv-1', { messages, toolCalls: [] }, { maxMessages: 0, maxChars: 10 }),
    (error) => error.code === 'INVALID_LIMITS',
  );
  assert.throws(
    () => buildModelContext('conv-1', { messages, toolCalls: [] }, { maxMessages: 1, maxChars: -5 }),
    (error) => error.code === 'INVALID_LIMITS',
  );
});

test('同名调用按显式身份逆序完成，回答生成不结束待处理调用', () => {
  const scope = { meetingId: 'm-1', sessionId: 's1', contextId: 'c1', conversationId: 'conv-1' };
  const a = event('tool.call.started', {
    scope,
    turnId: 'a1',
    toolCallId: 'call-a',
    callerMessageId: 'caller-a',
    name: 'search',
    arguments: {},
  });
  const b = event('tool.call.started', {
    scope,
    turnId: 'a1',
    toolCallId: 'call-b',
    callerMessageId: 'caller-b',
    name: 'search',
    arguments: {},
  });
  const answer = event('answer.generated', { scope, answerId: 'a1', messageId: 'answer-a', generatedText: '结论' });
  const bDone = event('tool.call.finished', {
    scope,
    toolCallId: 'call-b',
    status: 'succeeded',
    result: { text: 'B' },
  });
  const events = [bDone, b, answer, a];
  const model = buildMessageModel('conv-1', events);
  assert.deepEqual(model, buildMessageModel('conv-1', [...events].reverse()));
  assert.deepEqual(
    model.toolCalls.map((call) => [call.id, call.status]),
    [
      ['call-a', 'pending'],
      ['call-b', 'succeeded'],
    ],
  );
  assert.equal(model.messages.find((m) => m.role === 'tool').parentMessageId, 'caller-b');
  assert.equal(model.messages.find((m) => m.role === 'tool').toolCallId, 'call-b');
  assert.equal(model.messages.find((m) => m.id === 'answer-a').orderSeq, answer.seq);
  assert.equal(model.conversations[0].contextId, 'c1');
});

test('历史消息与调用使用稳定 UUID；同一时间按 seq 排列', () => {
  const q = event('answer.started', { answerId: 'a1', question: '问题' });
  const start = event('fastslow.visual.started', { answerId: 'a1' });
  const done = event('fastslow.visual.shown', { answerId: 'a1' });
  const model = buildMessageModel('conv-1', [done, q, start]);
  for (const { id } of [...model.messages, ...model.toolCalls])
    assert.match(id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(
    model.messages.map((m) => m.orderSeq),
    [q.seq, start.seq, done.seq],
  );
});
