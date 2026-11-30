const READ_PAGE_MAX_EVENTS = 256;
const READ_PAGE_MAX_BYTES = 512 * 1024;
import { createHash } from 'node:crypto';
import { Pool as PgPool } from 'pg';
import { projectScopedEvent } from './postgres-message-projection.mjs';

function stableUuid(value) {
  const hex = createHash('sha256').update(value).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ['8', '9', 'a', 'b'][Number.parseInt(hex[16], 16) % 4];
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

function assertPool(pool) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw Object.assign(new Error('PostgreSQL pool 无效'), { code: 'STORAGE_DRIVER_INVALID' });
  }
}

async function withClientTransaction(pool, action) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    try {
      await client.query('COMMIT');
    } catch (cause) {
      throw Object.assign(new Error('COMMIT 结果未知'), { code: 'COMMIT_UNKNOWN', unknown: true, cause });
    }
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {}
    throw error;
  } finally {
    client.release();
  }
}

function assertTlsConnectionString(connectionString) {
  let target;
  try {
    target = new URL(connectionString);
  } catch {}
  const required =
    target?.searchParams.get('sslmode') === 'require' &&
    (target.protocol === 'postgres:' || target.protocol === 'postgresql:');
  if (!required) throw Object.assign(new Error('PostgreSQL 连接必须要求 TLS'), { code: 'STORAGE_TLS_REQUIRED' });
}

export async function createDriver({ connectionString, accountId, ownerId, ownerEpoch, Pool = PgPool } = {}) {
  if (typeof connectionString !== 'string' || !connectionString) {
    throw Object.assign(new Error('缺少 PostgreSQL app 连接串'), { code: 'STORAGE_NOT_CONFIGURED' });
  }
  assertTlsConnectionString(connectionString);
  if (typeof accountId !== 'string' || !accountId) {
    throw Object.assign(new Error('缺少账户隔离标识'), { code: 'STORAGE_DRIVER_INVALID' });
  }
  const pool = new Pool({ connectionString, max: 5, application_name: 'nexus-feishu-runtime' });
  return createPostgresDriver({ pool, accountId, ownerId, ownerEpoch });
}

export async function createMigrationExecutor({ connectionString, Pool = PgPool } = {}) {
  if (typeof connectionString !== 'string' || !connectionString) {
    throw Object.assign(new Error('缺少 PostgreSQL migration 连接串'), { code: 'STORAGE_NOT_CONFIGURED' });
  }
  assertTlsConnectionString(connectionString);
  const pool = new Pool({ connectionString, max: 1, application_name: 'nexus-storage-migration' });
  return createPostgresExecutor({ pool });
}

export function createPostgresExecutor({ pool } = {}) {
  assertPool(pool);
  return {
    query: (sql, params) => pool.query(sql, params).then((result) => result.rows),
    withTransaction: (action) =>
      withClientTransaction(pool, (client) =>
        action({ query: (sql, params) => client.query(sql, params).then((result) => result.rows) }),
      ),
    async acquireOwner({ accountId, ownerId, leaseSeconds }) {
      if (!accountId || !ownerId || !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 300) {
        throw Object.assign(new Error('owner 获取参数无效'), { code: 'STORAGE_OWNER_INVALID' });
      }
      const result = await pool.query(
        `INSERT INTO runtime_owners
         (account_id, owner_id, epoch, lease_expires_at, acquired_at, updated_at)
         VALUES ($1, $2, 1, clock_timestamp() + ($3 * interval '1 second'), clock_timestamp(), clock_timestamp())
         ON CONFLICT (account_id) DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           epoch = runtime_owners.epoch + 1,
           lease_expires_at = EXCLUDED.lease_expires_at,
           acquired_at = EXCLUDED.acquired_at,
           updated_at = EXCLUDED.updated_at
         WHERE runtime_owners.lease_expires_at <= clock_timestamp()
         RETURNING epoch, lease_expires_at`,
        [accountId, ownerId, leaseSeconds],
      );
      if (!result.rows[0]) throw Object.assign(new Error('当前 owner 租约仍有效'), { code: 'OWNER_ACTIVE' });
      return {
        ownerEpoch: Number(result.rows[0].epoch),
        leaseExpiresAt: new Date(result.rows[0].lease_expires_at).toISOString(),
      };
    },
    async renewOwner({ accountId, ownerId, ownerEpoch, leaseSeconds }) {
      if (
        !accountId ||
        !ownerId ||
        !Number.isSafeInteger(ownerEpoch) ||
        ownerEpoch < 1 ||
        !Number.isSafeInteger(leaseSeconds) ||
        leaseSeconds < 1 ||
        leaseSeconds > 300
      ) {
        throw Object.assign(new Error('owner 续约参数无效'), { code: 'STORAGE_OWNER_INVALID' });
      }
      const result = await pool.query(
        `UPDATE runtime_owners SET
           lease_expires_at = clock_timestamp() + ($4 * interval '1 second'),
           updated_at = clock_timestamp()
         WHERE account_id = $1 AND owner_id = $2 AND epoch = $3
           AND lease_expires_at > clock_timestamp()
         RETURNING epoch, lease_expires_at`,
        [accountId, ownerId, ownerEpoch, leaseSeconds],
      );
      if (!result.rows[0]) throw Object.assign(new Error('owner fence 已失效'), { code: 'OWNER_FENCE_LOST' });
      return {
        ownerEpoch: Number(result.rows[0].epoch),
        leaseExpiresAt: new Date(result.rows[0].lease_expires_at).toISOString(),
      };
    },
    close: () => pool.end?.(),
  };
}

export function createPostgresDriver({ pool, accountId, ownerId = null, ownerEpoch = null } = {}) {
  assertPool(pool);
  if (typeof accountId !== 'string' || !accountId) {
    throw Object.assign(new Error('缺少账户隔离标识'), { code: 'STORAGE_DRIVER_INVALID' });
  }
  const fenced = ownerId !== null || ownerEpoch !== null;
  const executor = createPostgresExecutor({ pool });
  let closing = null;
  if (fenced && (typeof ownerId !== 'string' || !ownerId || !Number.isSafeInteger(ownerEpoch) || ownerEpoch < 1)) {
    throw Object.assign(new Error('owner fence 配置无效'), { code: 'STORAGE_DRIVER_INVALID' });
  }
  return {
    async renewOwner({ leaseSeconds }) {
      if (!fenced) throw Object.assign(new Error('运行时未配置 owner fence'), { code: 'STORAGE_OWNER_INVALID' });
      return executor.renewOwner({ accountId, ownerId, ownerEpoch, leaseSeconds });
    },
    async preflight({ database, schema }) {
      if (typeof database !== 'string' || !database || typeof schema !== 'string' || !schema) {
        throw Object.assign(new Error('存储目标配置无效'), { code: 'STORAGE_PREFLIGHT_FAILED' });
      }
      const result = await pool.query(
        `SELECT current_database() AS database_name,
                current_schema() AS schema_name,
                EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl) AS ssl,
                has_schema_privilege(current_user, current_schema(), 'CREATE') AS can_create,
                current_setting('app.nexus_account_id', true) AS configured_account`,
      );
      const row = result.rows[0];
      if (
        !row ||
        row.database_name !== database ||
        row.schema_name !== schema ||
        row.ssl !== true ||
        row.can_create !== false ||
        (row.configured_account && row.configured_account !== accountId)
      ) {
        throw Object.assign(new Error('PostgreSQL 运行时预检失败'), { code: 'STORAGE_PREFLIGHT_FAILED' });
      }
      return { database, schema, tls: true, role: 'app' };
    },
    async commitBatch(batch) {
      return withClientTransaction(pool, async (client) => {
        if (fenced) {
          const owner = await client.query(
            `SELECT epoch FROM runtime_owners
             WHERE account_id = $1 AND owner_id = $2 AND epoch = $3
               AND lease_expires_at > clock_timestamp()
             FOR UPDATE`,
            [accountId, ownerId, ownerEpoch],
          );
          if (!owner.rows[0]) {
            throw Object.assign(new Error('owner fence 已失效'), { code: 'OWNER_FENCE_LOST' });
          }
        }
        await client.query(
          `INSERT INTO meetings (id, account_id, platform, external_meeting_id, created_at)
           VALUES ($1, $2, 'feishu', $3, now())
           ON CONFLICT (id) DO NOTHING`,
          [batch.meetingId, accountId, batch.meetingId],
        );
        const results = [];
        for (const operation of batch.operations) {
          await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
            accountId + '\u001f' + batch.meetingId + '\u001f' + operation.operationId,
          ]);
          const existing = await client.query(
            `SELECT result FROM operation_receipts
             WHERE account_id = $1 AND scope_id = $2 AND source = 'runtime' AND operation_id = $3`,
            [accountId, batch.meetingId, operation.operationId],
          );
          if (existing.rows[0]) {
            const result = existing.rows[0].result ?? {};
            if (result.requestHash !== operation.requestHash) {
              throw Object.assign(new Error('幂等内容冲突'), { code: 'IDEMPOTENCY_CONFLICT' });
            }
            results.push({
              operationId: operation.operationId,
              requestHash: operation.requestHash,
              result: result.value,
            });
            continue;
          }
          await client.query(
            `INSERT INTO events (id, meeting_id, type, at, payload, seq)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [
              operation.event.id,
              batch.meetingId,
              operation.event.type,
              new Date(operation.event.at),
              JSON.stringify(operation.event.payload),
              operation.seq,
            ],
          );
          if (operation.event.type === 'transcript.entry' && operation.event.payload?.source === 'feishu_native') {
            await client.query(
              `INSERT INTO source_items
               (id, account_id, scope_id, source, item_id, payload, created_at)
               VALUES ($1, $2, $3, 'feishu-caption', $4, $5::jsonb, now())
               ON CONFLICT (account_id, scope_id, source, item_id) DO NOTHING`,
              [
                operation.event.id,
                accountId,
                batch.meetingId,
                operation.operationId,
                JSON.stringify(operation.event.payload),
              ],
            );
          }
          if (operation.event.type === 'caption.checkpoint') {
            const checkpoint = operation.event.payload;
            if (
              typeof checkpoint?.instanceId !== 'string' ||
              !checkpoint.instanceId ||
              !Number.isSafeInteger(checkpoint.checkpointVersion) ||
              checkpoint.checkpointVersion < 0 ||
              checkpoint.cursorAfter === undefined
            ) {
              throw Object.assign(new Error('字幕 checkpoint 无效'), { code: 'INVALID_CHECKPOINT' });
            }
            const databaseInstanceId = stableUuid(`${accountId}\u001f${batch.meetingId}\u001f${checkpoint.instanceId}`);
            await client.query(
              `INSERT INTO meeting_instances
               (id, meeting_id, account_id, platform, external_meeting_id, instance_id, started_at)
               VALUES ($1, $2, $3, 'feishu', $4, $5, now())
               ON CONFLICT (id) DO NOTHING`,
              [databaseInstanceId, batch.meetingId, accountId, batch.meetingId, checkpoint.instanceId],
            );
            await client.query(
              `INSERT INTO relay_checkpoints (id, meeting_instance_id, source, cursor, version, updated_at)
               VALUES ($1, $2, $3, $4::jsonb, $5, now())
               ON CONFLICT (meeting_instance_id, source) DO UPDATE
               SET cursor = EXCLUDED.cursor, version = EXCLUDED.version, updated_at = now()
               WHERE relay_checkpoints.version <= EXCLUDED.version`,
              [
                operation.event.id,
                databaseInstanceId,
                'feishu-caption',
                JSON.stringify(checkpoint.cursorAfter),
                checkpoint.checkpointVersion,
              ],
            );
          }
          await projectScopedEvent(client, batch.meetingId, operation.event);
          const value = { ok: true, seq: operation.seq };
          const receiptId = stableUuid(JSON.stringify([accountId, batch.meetingId, 'runtime', operation.operationId]));
          await client.query(
            `INSERT INTO operation_receipts
             (id, account_id, scope_id, source, operation_id, status, result, created_at, updated_at)
             VALUES ($1, $2, $3, 'runtime', $4, 'committed', $5::jsonb, now(), now())`,
            [
              receiptId,
              accountId,
              batch.meetingId,
              operation.operationId,
              JSON.stringify({
                requestHash: operation.requestHash,
                expectedThroughSeq: batch.expectedThroughSeq,
                value,
              }),
            ],
          );
          results.push({ operationId: operation.operationId, requestHash: operation.requestHash, result: value });
        }
        return { results };
      });
    },
    async lookupReceipt({ meetingId, operationId }) {
      const query = await pool.query(
        `SELECT result FROM operation_receipts
         WHERE account_id = $1 AND scope_id = $2 AND source = 'runtime' AND operation_id = $3`,
        [accountId, meetingId, operationId],
      );
      const stored = query.rows[0]?.result;
      return stored
        ? {
            operationId,
            requestHash: stored.requestHash,
            expectedThroughSeq: stored.expectedThroughSeq,
            result: stored.value,
          }
        : null;
    },
    async findFeishuSession({ meetingNo, instanceId }) {
      if (!/^\d{9,12}$/.test(meetingNo) || !/^\d{15,22}$/.test(instanceId)) {
        throw Object.assign(new Error('飞书会议实例无效'), { code: 'INVALID_MEETING_INSTANCE' });
      }
      // 使用当前有效的、已核对过的入会事件。复用会议号或历史换场都不能证明会话身份。
      const result = await pool.query(
        `SELECT m.id,m.title,m.created_at,reset.event AS context_reset FROM meetings m
         JOIN LATERAL (
           SELECT e.payload FROM events e
           WHERE e.meeting_id=m.id AND e.type='meeting.instance_bound'
           ORDER BY e.seq DESC LIMIT 1
         ) active ON TRUE
         LEFT JOIN LATERAL (
           SELECT json_build_object('id',e.id,'meetingId',e.meeting_id,'type',e.type,
             'at',extract(epoch FROM e.at)*1000,'payload',e.payload,'seq',e.seq::text) AS event
           FROM events e WHERE e.meeting_id=m.id AND e.type='context.reset'
           ORDER BY e.seq DESC LIMIT 1
         ) reset ON TRUE
         WHERE m.account_id=$1 AND m.platform='feishu'
           AND active.payload->>'meetingNo'=$2 AND active.payload->>'meetingId'=$3
         LIMIT 2`,
        [accountId, meetingNo, instanceId],
      );
      if (result.rows.length > 1)
        throw Object.assign(new Error('会议实例对应多个会话'), { code: 'MEETING_INSTANCE_AMBIGUOUS' });
      const row = result.rows[0];
      return row
        ? {
            id: row.id,
            title: row.title ?? 'Nexus 飞书听会',
            meetingUrl: '',
            createdAt: new Date(row.created_at).getTime(),
            contextReset: row.context_reset,
          }
        : null;
    },
    async loadMeeting(meetingId) {
      const query = await pool.query(
        `SELECT COALESCE(MAX(events.seq), 0) AS committed_through_seq
         FROM events JOIN meetings ON meetings.id = events.meeting_id
         WHERE events.meeting_id = $1 AND meetings.account_id = $2`,
        [meetingId, accountId],
      );
      const committedThroughSeq = Number(query.rows[0]?.committed_through_seq ?? 0);
      if (!Number.isSafeInteger(committedThroughSeq) || committedThroughSeq < 0) {
        throw Object.assign(new Error('事件序号超出安全整数范围'), { code: 'SEQ_UNSAFE' });
      }
      return { committedThroughSeq };
    },
    async readExecutionEvents({ meetingId, callId, throughSeq }) {
      const maxEvents = Math.ceil((4 * 1024 * 1024) / 16000) + 2;
      const result = await pool.query(
        `SELECT e.id,e.type,e.at,e.payload,e.seq FROM events e
         JOIN meetings m ON m.id=e.meeting_id
         WHERE m.account_id=$1 AND e.meeting_id=$2 AND e.payload->>'callId'=$3
           AND e.seq<=$4 AND e.type=ANY($5::text[]) ORDER BY e.seq LIMIT $6`,
        [accountId, meetingId, callId, throughSeq, ['model.execution.chunk', 'model.execution.manifest'], maxEvents],
      );
      return result.rows.map((row) => {
        const seq = Number(row.seq);
        if (!Number.isSafeInteger(seq)) throw Object.assign(Error('Unsafe execution sequence'), { code: 'SEQ_UNSAFE' });
        return { ...row, meetingId, seq, at: new Date(row.at).getTime() };
      });
    },
    async readConversationEvents({ meetingId, contextId, throughSeq }) {
      if (!Number.isSafeInteger(throughSeq) || throughSeq < 1)
        throw Object.assign(Error('Invalid recovery watermark'), { code: 'SEQ_UNSAFE' });
      const result = await pool.query(
        `SELECT e.id,e.type,e.at,e.payload,e.seq FROM events e
         JOIN meetings m ON m.id=e.meeting_id
         WHERE m.account_id=$1 AND e.meeting_id=$2 AND e.seq<=$3
           AND e.payload #>> '{scope,contextId}'=$4
           AND e.type=ANY($5::text[])
         ORDER BY e.seq DESC LIMIT 257`,
        [
          accountId,
          meetingId,
          throughSeq,
          contextId,
          [
            'conversation.opened',
            'answer.started',
            'fastslow.question.accepted',
            'answer.generated',
            'fastslow.answer.generated',
            'fastslow.answer.delivered',
            'tool.call.started',
            'tool.call.finished',
          ],
        ],
      );
      const events = result.rows
        .slice(0, 256)
        .map((row) => {
          const seq = Number(row.seq);
          if (!Number.isSafeInteger(seq)) throw Object.assign(Error('Unsafe message sequence'), { code: 'SEQ_UNSAFE' });
          return { ...row, meetingId, seq, at: new Date(row.at).getTime() };
        })
        .reverse();
      return { events, truncated: result.rows.length > 256 };
    },
    async readMessages({ meetingId, conversationId, before = null, limit = 50 }) {
      const bounded = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 50));
      if (before && (!Number.isSafeInteger(before.seq) || before.seq < 1 || typeof before.id !== 'string')) {
        throw Object.assign(new Error('消息分页游标无效'), { code: 'INVALID_MESSAGE_PAGE' });
      }
      const result = await pool.query(
        `SELECT m.id, m.role, m.turn_id, m.parent_message_id, m.tool_call_id, m.content, m.status, m.created_at, m.event_seq
         FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN meetings mt ON mt.id=c.meeting_id
         WHERE mt.account_id=$1 AND c.meeting_id=$2 AND c.id=$3 AND m.event_seq IS NOT NULL
           AND ($4::bigint IS NULL OR (m.event_seq,m.id)<($4::bigint,$5::uuid))
         ORDER BY m.event_seq DESC,m.id DESC LIMIT $6`,
        [accountId, meetingId, conversationId, before?.seq ?? null, before?.id ?? null, bounded + 1],
      );
      const messages = result.rows.slice(0, bounded).map((row) => {
        const seq = Number(row.event_seq);
        if (!Number.isSafeInteger(seq))
          throw Object.assign(new Error('消息序号超出安全整数范围'), { code: 'SEQ_UNSAFE' });
        return {
          id: row.id,
          role: row.role,
          turnId: row.turn_id,
          parentMessageId: row.parent_message_id,
          toolCallId: row.tool_call_id,
          content: row.content,
          status: row.status,
          createdAt: new Date(row.created_at).getTime(),
          orderSeq: seq,
        };
      });
      const last = messages.at(-1);
      return {
        messages: messages.reverse(),
        nextPage: result.rows.length > bounded ? { seq: last.orderSeq, id: last.id } : null,
      };
    },
    async readEvents({ meetingId, page, limit }) {
      const after = page == null ? 0 : Number(page);
      if (!Number.isSafeInteger(after) || after < 0)
        throw Object.assign(new Error('分页游标无效'), { code: 'INVALID_PAGE' });
      const count = Math.max(1, Math.min(Number(limit?.events) || READ_PAGE_MAX_EVENTS, READ_PAGE_MAX_EVENTS));
      const maxBytes = Math.max(1, Math.min(Number(limit?.bytes) || READ_PAGE_MAX_BYTES, READ_PAGE_MAX_BYTES));
      const query = await pool.query(
        `SELECT events.id, events.meeting_id, events.type, events.at, events.payload, events.seq,
                events.revision_of, events.meeting_instance_id
         FROM events JOIN meetings ON meetings.id = events.meeting_id
         WHERE events.meeting_id = $1 AND meetings.account_id = $2 AND events.seq > $3
         ORDER BY events.seq ASC LIMIT $4`,
        [meetingId, accountId, after, count + 1],
      );
      const events = [];
      let bytes = 0;
      for (const row of query.rows.slice(0, count)) {
        const seq = Number(row.seq);
        if (!Number.isSafeInteger(seq) || seq < 0) {
          throw Object.assign(new Error('事件序号超出安全整数范围'), { code: 'SEQ_UNSAFE' });
        }
        const event = {
          id: row.id,
          meetingId: row.meeting_id,
          type: row.type,
          at: new Date(row.at).getTime(),
          payload: row.payload,
          seq,
        };
        if (row.revision_of) event.revisionOf = row.revision_of;
        if (row.meeting_instance_id) event.meetingInstanceId = row.meeting_instance_id;
        const eventBytes = Buffer.byteLength(JSON.stringify(event));
        if (events.length && bytes + eventBytes > maxBytes) break;
        events.push(event);
        bytes += eventBytes;
      }
      const more = query.rows.length > events.length;
      return { events, nextPage: more ? String(events.at(-1).seq) : null };
    },
    close: () => (closing ??= Promise.resolve(pool.end?.())),
  };
}
