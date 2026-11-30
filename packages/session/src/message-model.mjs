import { createHash } from 'node:crypto';

export function buildMessageModel(conversationId, events) {
  if (typeof conversationId !== 'string' || !conversationId) throw new Error('缺少会话编号');
  if (!Array.isArray(events)) throw new Error('事件必须是数组');

  const messages = [];
  const toolCalls = [];
  const openCalls = new Map(); // key → 行对象，等待终态
  const userTurns = new Set(); // 已产生 user 消息的 answerId
  const callsById = new Map();
  const ordered = [...events];
  for (const event of ordered) assertSafeSeq(event);
  ordered.sort((a, b) => a.seq - b.seq);
  const explicitScope = ordered.find((event) => event.payload?.scope?.conversationId === conversationId)?.payload.scope;
  const meetingId = ordered[0]?.meetingId ?? null;
  const sessionId = explicitScope?.sessionId ?? meetingId;
  const contextId =
    explicitScope?.contextId ??
    projectionUuid(['nexus-initial-context-v2', meetingId, sessionId, ordered[0]?.id ?? conversationId]);
  const rowId = (kind, source) =>
    projectionUuid(['nexus-projection-v2', meetingId, sessionId, contextId, kind, source]);
  const startCall = (event, id, caller, turnId, name, args) => {
    const call = {
      id,
      conversationId,
      callerMessageId: caller,
      turnId,
      name,
      arguments: args,
      result: null,
      status: 'pending',
      startedAt: event.at,
      finishedAt: null,
      orderSeq: event.seq,
    };
    messages.push({
      id: caller,
      conversationId,
      role: 'assistant',
      turnId,
      parentMessageId: null,
      content: [],
      status: 'tool_request',
      createdAt: event.at,
      orderSeq: event.seq,
    });
    callsById.set(id, call);
    toolCalls.push(call);
    return call;
  };
  let firstAt = null;

  for (const event of ordered) {
    const at = event.at;
    if (firstAt === null || at < firstAt) firstAt = at;
    const type = event.type;
    const payload = event.payload ?? {};
    if (payload.scope && payload.scope.conversationId !== conversationId) continue;
    if (type === 'tool.call.started') {
      const { toolCallId, callerMessageId, turnId, name } = payload;
      if (!callsById.has(toolCallId))
        startCall(event, toolCallId, callerMessageId, turnId, name, payload.arguments ?? {});
      continue;
    }
    if (type === 'tool.call.finished') {
      const call = callsById.get(payload.toolCallId);
      if (call && ['pending', 'unknown'].includes(call.status) && terminalStatuses.has(payload.status)) {
        completeCall(call, payload.status, payload.result ?? null, event);
      }
      continue;
    }

    if (type === 'answer.started' || type === 'fastslow.question.accepted') {
      // user 消息：被采纳的提问文本。同一轮双路径只取先出现的事件。
      const answerId = payload.answerId;
      if (answerId && !userTurns.has(answerId)) {
        userTurns.add(answerId);
        messages.push({
          id: payload.messageId ?? rowId('user', event.id),
          conversationId,
          role: 'user',
          turnId: answerId,
          parentMessageId: null,
          content: textSegments(payload.question ?? ''),
          status: 'accepted',
          createdAt: at,
          orderSeq: event.seq,
          inputScope: payload.inputScope ?? null,
          inputSources: payload.inputSources ?? [],
        });
      }
      continue;
    }

    if (type === 'fastslow.answer.generated' || type === 'answer.generated') {
      // assistant 消息：已生成的回答文本。多次生成按事件追加，不改写旧行。
      const answerId = payload.answerId;
      const assistantId = payload.messageId ?? rowId('assistant', event.id);
      messages.push({
        id: assistantId,
        conversationId,
        role: 'assistant',
        turnId: answerId ?? null,
        parentMessageId: null,
        content: textSegments(payload.generatedText ?? payload.text ?? ''),
        status: 'generated',
        createdAt: at,
        orderSeq: event.seq,
      });
      continue;
    }

    if (type === 'fastslow.answer.delivered') {
      if (!['spoken', 'partially_spoken', 'chat_posted'].includes(payload.status)) continue;
      messages.push({
        id: payload.messageId ?? rowId('delivery', event.id),
        conversationId,
        role: 'assistant',
        turnId: payload.answerId ?? null,
        parentMessageId: null,
        content: textSegments(payload.text ?? ''),
        status: payload.status,
        channel: payload.channel,
        inputScope: payload.inputScope ?? null,
        inputSources: payload.inputSources ?? [],
        createdAt: at,
        orderSeq: event.seq,
      });
      continue;
    }

    if (type === 'fastslow.answer.supplement_spoken') {
      const answerId = payload.answerId;
      messages.push({
        id: payload.messageId ?? rowId('assistant', event.id),
        conversationId,
        role: 'assistant',
        turnId: answerId ?? null,
        parentMessageId: null,
        content: textSegments(payload.text ?? ''),
        status: 'spoken',
        createdAt: at,
        orderSeq: event.seq,
      });
      continue;
    }

    if (type === 'fastslow.answer.failed') {
      settleOpenCalls(openCalls, payload.answerId, 'failed', { code: payload.code ?? null }, event);
      continue;
    }
    if (type === 'fastslow.answer.stopped') {
      settleOpenCalls(openCalls, payload.answerId, 'cancelled', { reason: payload.reason ?? null }, event);
      continue;
    }
    if (type === 'fastslow.answer.interrupted') {
      // 打断后结果不确定：等待中的调用置为 unknown，不得宣称成功。
      settleOpenCalls(openCalls, payload.answerId, 'unknown', { reason: payload.reason ?? null }, event);
      continue;
    }

    const startName = TOOL_CALL_NAMES.get(type);
    if (startName && payload.answerId) {
      if (payload.scope) continue;
      const key = toolCallKey(payload.answerId, startName);
      if (!openCalls.has(key)) {
        const call = startCall(
          event,
          rowId('tool-call', event.id),
          rowId('assistant-tool', event.id),
          payload.answerId,
          startName,
          pickArguments(startName, payload),
        );
        openCalls.set(key, call);
      }
      continue;
    }

    const finished = finishToolCall(type, payload);
    if (finished) {
      if (payload.scope) continue;
      const key = toolCallKey(finished.answerId, finished.name);
      const call = openCalls.get(key);
      if (call) {
        openCalls.delete(key);
        completeCall(call, finished.status, finished.result, event);
      }
      continue;
    }

    const name = payload.scope ? null : immediateToolName(type);
    if (name) {
      const call = startCall(
        event,
        rowId('tool-call', event.id),
        rowId('assistant-tool', event.id),
        payload.answerId ?? null,
        name,
        { reason: payload.reason ?? null },
      );
      completeCall(call, 'succeeded', payload, event);
    }
  }

  for (const call of toolCalls) {
    if (call.status === 'pending') continue;
    messages.push({
      id: rowId('tool-result', call.id),
      conversationId,
      role: 'tool',
      turnId: call.turnId,
      parentMessageId: call.callerMessageId,
      toolCallId: call.id,
      content: textSegments(summarizeToolResult(call)),
      status: call.status,
      createdAt: call.finishedAt ?? call.startedAt,
      orderSeq: call.finishedSeq,
    });
  }

  return {
    conversations: [{ id: conversationId, meetingId, contextId, createdAt: firstAt }],
    messages: messages.sort((a, b) => a.orderSeq - b.orderSeq),
    toolCalls,
  };
}

/**
 * 显式组装模型上下文（有界）：从最新消息向前取，受条数与字符数双限额约束；
 * 只纳入窗口内 tool 消息通过 toolCallId 关联的工具调用。任何一条消息被截断即标记 truncated。
 */
export function buildModelContext(conversationId, { messages, toolCalls }, limits = defaultLimits) {
  const maxMessages = limits?.maxMessages ?? defaultLimits.maxMessages;
  const maxChars = limits?.maxChars ?? defaultLimits.maxChars;
  if (!Number.isSafeInteger(maxMessages) || !Number.isSafeInteger(maxChars) || maxMessages <= 0 || maxChars <= 0) {
    const error = new Error('模型上下文限额必须是正整数');
    error.code = 'INVALID_LIMITS';
    throw error;
  }
  const ordered = [...(messages ?? [])].sort((a, b) => (a.orderSeq ?? a.createdAt) - (b.orderSeq ?? b.createdAt));
  const window = [];
  let usedChars = 0;
  let truncated = false;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const message = ordered[i];
    const chars = message.content.reduce((sum, part) => sum + String(part.text ?? '').length, 0);
    if (window.length >= maxMessages || usedChars + chars > maxChars) {
      // 一旦越界，窗口外（更早）的消息全部视为被截断。
      truncated = true;
      break;
    }
    window.unshift(message);
    usedChars += chars;
  }
  const includedCalls = new Set(window.filter((m) => m.toolCallId).map((m) => m.toolCallId));
  return {
    conversationId,
    messages: window,
    toolCalls: (toolCalls ?? []).filter((call) => includedCalls.has(call.id)),
    truncated,
  };
}

// 工具调用状态取值与方案 4.2 对齐：pending/succeeded/failed/cancelled/unknown。
const TOOL_CALL_NAMES = new Map([
  ['fastslow.answer.rag_sent', 'retrieve'],
  ['fastslow.slow.started', 'slow_brain'],
  ['fastslow.visual.started', 'visual_gen'],
]);

// 单轮（answerId）内工具调用按“工具名”配对：同一工具同轮串行，跨工具并行。
function toolCallKey(answerId, name) {
  return answerId + '\u0000' + name;
}

// 行 id 全部由事件 id 派生，保证同一事件流重复映射得到相同投影（幂等重建）。
export function projectionUuid(name) {
  const namespace = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
  const bytes = createHash('sha1').update(namespace).update(JSON.stringify(name)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

// 工具调用完成后的结果摘要：只取面向模型有意义的短文本，不整段搬运 payload。
function summarizeToolResult(call) {
  if (typeof call.result?.text === 'string') return call.result.text;
  if (call.name === 'slow_brain' && call.status === 'succeeded') return String(call.result?.supplement ?? '');
  if (call.name === 'retrieve' && call.status === 'succeeded') return '检索完成';
  if (call.name === 'visual_gen' && call.status === 'succeeded')
    return '板书已展示（' + String(call.result?.kind ?? '') + '）';
  if (call.status === 'failed') return '工具失败：' + String(call.result?.code ?? call.status);
  if (call.status === 'cancelled') return '工具取消：' + String(call.result?.reason ?? '');
  if (call.status === 'unknown') return '工具结果未知';
  if (call.name === 'fact_check' || call.name === 'correction') {
    // 事实纠错：裁决附带的人类可读说明优先，无说明时给出结论。
    if (call.result?.message) return String(call.result.message);
    return '事实核对完成：correct=' + String(call.result?.correct);
  }
  if (call.name === 'self_check') return '自检完成';
  return '工具完成';
}

// 校验事件 seq：数据库为 bigint，转 Number 前必须通过安全整数校验，超界显式拒绝。
function assertSafeSeq(event) {
  if (!Number.isSafeInteger(event.seq)) {
    const error = new Error('事件 seq 超出安全整数范围: ' + String(event.id));
    error.code = 'SEQ_UNSAFE';
    throw error;
  }
}

function textSegments(text) {
  return [{ type: 'text', text: String(text) }];
}

// 各工具的请求侧参数：只保留有界、面向模型的字段，不搬运整个 payload。
function pickArguments(name, payload) {
  if (name === 'retrieve')
    return { items: payload.items ?? null, chars: payload.chars ?? null, sources: payload.sources ?? null };
  if (name === 'slow_brain') return { model: payload.model ?? null };
  return {};
}

// 终态事件把该轮所有等待中的调用置为同一状态；没有等待中的调用时是幂等空操作。
function completeCall(call, status, result, event) {
  Object.assign(call, { status, result, finishedAt: event.at, finishedSeq: event.seq });
}

const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

function settleOpenCalls(openCalls, answerId, status, result, event) {
  if (!answerId) return;
  for (const [key, call] of openCalls) {
    if (call.turnId !== answerId) continue;
    openCalls.delete(key);
    completeCall(call, status, result, event);
  }
}

// 有明确开始/结束事件对的工具调用终态识别。
function finishToolCall(type, payload) {
  const answerId = payload.answerId;
  if (!answerId) return null;
  if (type === 'fastslow.slow.finished')
    return {
      answerId,
      name: 'slow_brain',
      status: 'succeeded',
      result: {
        supplement: payload.supplement ?? null,
        relation: payload.relation ?? null,
        durationMs: payload.durationMs ?? null,
      },
    };
  if (type === 'fastslow.slow.failed')
    return { answerId, name: 'slow_brain', status: 'failed', result: { code: payload.code ?? null } };
  if (type === 'fastslow.slow.cancelled')
    return { answerId, name: 'slow_brain', status: 'cancelled', result: { reason: payload.reason ?? null } };
  if (type === 'fastslow.visual.shown')
    return {
      answerId,
      name: 'visual_gen',
      status: 'succeeded',
      result: { kind: payload.kind ?? null, durationMs: payload.durationMs ?? null },
    };
  if (type === 'fastslow.visual.failed')
    return { answerId, name: 'visual_gen', status: 'failed', result: { code: payload.code ?? null } };
  return null;
}

// 无开始事件的即时决策类调用：事实纠错/自检一到达即为 succeeded，结果为裁决 payload。
function immediateToolName(type) {
  if (type.startsWith('fastslow.answer_check.')) return 'fact_check';
  if (type === 'fastslow.self_check') return 'self_check';
  if (type.startsWith('fastslow.correction.')) return 'correction';
  return null;
}

const defaultLimits = { maxMessages: 50, maxChars: 60000 };
