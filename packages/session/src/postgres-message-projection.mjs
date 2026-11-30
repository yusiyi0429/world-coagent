import { buildMessageModel } from './message-model.mjs';

const types = new Set([
  'answer.started',
  'fastslow.question.accepted',
  'answer.generated',
  'fastslow.answer.generated',
  'fastslow.answer.supplement_spoken',
  'fastslow.answer.delivered',
  'tool.call.started',
  'tool.call.finished',
]);

// Scoped turns are the unit of projection. The event already exists in the caller's transaction.
export async function projectScopedEvent(client, meetingId, event) {
  const { scope, turnId, answerId, toolCallId } = event.payload;
  if (!scope || (!types.has(event.type) && event.type !== 'conversation.opened')) return;
  if (
    scope.meetingId !== meetingId ||
    !scope.contextId ||
    !scope.conversationId ||
    !scope.sessionId ||
    (turnId && answerId && turnId !== answerId)
  ) {
    throw Object.assign(new Error('消息事件作用域无效'), { code: 'INVALID_MESSAGE_SCOPE' });
  }
  if (event.type === 'conversation.opened') {
    await client.query(
      `INSERT INTO conversations (id, meeting_id, context_id, created_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
      [scope.conversationId, meetingId, scope.contextId, new Date(event.at)],
    );
  }
  const ownership = await client.query(
    'SELECT 1 FROM conversations WHERE id = $1 AND meeting_id = $2 AND context_id = $3',
    [scope.conversationId, meetingId, scope.contextId],
  );
  if (!ownership.rowCount)
    throw Object.assign(new Error('会话不存在或作用域不匹配'), { code: 'MESSAGE_CONVERSATION_MISSING' });
  if (event.type === 'conversation.opened') return;

  let id = turnId;
  if (!id && event.type === 'tool.call.finished') {
    const call = await client.query('SELECT turn_id FROM tool_calls WHERE id = $1 AND conversation_id = $2', [
      toolCallId,
      scope.conversationId,
    ]);
    id = call.rows[0]?.turn_id;
  }
  if (!id) throw Object.assign(new Error('缺少消息所属问答轮'), { code: 'MESSAGE_TURN_MISSING' });
  const history = await client.query(
    `SELECT id, type, at, payload, seq FROM events
     WHERE meeting_id = $1 AND payload ? 'scope' AND payload #>> '{scope,conversationId}' = $2
       AND (payload ->> 'turnId' = $3 OR (type = 'tool.call.finished' AND payload ->> 'toolCallId' IN
         (SELECT id::text FROM tool_calls WHERE conversation_id = $2::uuid AND turn_id = $3::uuid)))
     ORDER BY seq LIMIT 257`,
    [meetingId, scope.conversationId, id],
  );
  if (history.rows.length > 256)
    throw Object.assign(new Error('问答轮事件超出投影上限'), { code: 'MESSAGE_TURN_LIMIT' });
  const model = buildMessageModel(
    scope.conversationId,
    history.rows.map((row) => ({
      ...row,
      meetingId,
      seq: Number(row.seq),
      at: new Date(row.at).getTime(),
    })),
  );
  for (const row of model.messages) {
    const written = await client.query(
      `INSERT INTO messages (id, conversation_id, role, turn_id, parent_message_id, tool_call_id, content, status, created_at, event_seq)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
       ON CONFLICT (id) DO UPDATE SET content=EXCLUDED.content, status=EXCLUDED.status,
         created_at=EXCLUDED.created_at, event_seq=EXCLUDED.event_seq
       WHERE messages.conversation_id=EXCLUDED.conversation_id AND messages.event_seq<=EXCLUDED.event_seq
         AND messages.role=EXCLUDED.role AND messages.turn_id IS NOT DISTINCT FROM EXCLUDED.turn_id
         AND messages.tool_call_id IS NOT DISTINCT FROM EXCLUDED.tool_call_id`,
      [
        row.id,
        row.conversationId,
        row.role,
        row.turnId,
        row.parentMessageId,
        row.toolCallId ?? null,
        JSON.stringify(row.content),
        row.status,
        new Date(row.createdAt),
        row.orderSeq,
      ],
    );
    if (!written.rowCount) throw Object.assign(new Error('消息身份冲突'), { code: 'MESSAGE_ID_CONFLICT' });
  }
  for (const row of model.toolCalls) {
    const written = await client.query(
      `INSERT INTO tool_calls (id, conversation_id, caller_message_id, turn_id, name, arguments, result, status, started_at, finished_at, event_seq)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET result=EXCLUDED.result, status=EXCLUDED.status, finished_at=EXCLUDED.finished_at
       WHERE tool_calls.conversation_id=EXCLUDED.conversation_id AND tool_calls.turn_id=EXCLUDED.turn_id
         AND tool_calls.caller_message_id=EXCLUDED.caller_message_id AND tool_calls.name=EXCLUDED.name`,
      [
        row.id,
        row.conversationId,
        row.callerMessageId,
        row.turnId,
        row.name,
        JSON.stringify(row.arguments),
        JSON.stringify(row.result),
        row.status,
        new Date(row.startedAt),
        row.finishedAt == null ? null : new Date(row.finishedAt),
        row.orderSeq,
      ],
    );
    if (!written.rowCount) throw Object.assign(new Error('工具调用身份冲突'), { code: 'MESSAGE_TOOL_ID_CONFLICT' });
  }
}
