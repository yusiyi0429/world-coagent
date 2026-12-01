import { createHash } from 'node:crypto';
import { Pool } from 'pg';

const registrationLimit = 100;
const fail = (code) => Object.assign(Error(code), { code });

export function createPostgresAfterMeetingSource({ connectionString, accountId, PoolClass = Pool } = {}) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw fail('AFTER_EVENTS_CONFIG_INVALID');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.searchParams.get('sslmode') !== 'require' ||
    !accountId
  ) {
    throw fail('AFTER_EVENTS_CONFIG_INVALID');
  }
  const sourceId =
    'postgres:' +
    createHash('sha256')
      .update(JSON.stringify([url.host, url.pathname, accountId]))
      .digest('hex');
  const pool = new PoolClass({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    options: '-c default_transaction_read_only=on',
    application_name: 'nexus-after-meeting-reader',
  });
  return {
    sourceId,
    async time() {
      const { rows } = await pool.query('SELECT clock_timestamp()::text AS time');
      return rows[0].time;
    },
    async bindings({ since, registered, signal }) {
      signal?.throwIfAborted();
      const { rows } = await pool.query(
        `SELECT DISTINCT e.payload->>'meetingId' AS "meetingId", e.payload->>'meetingNo' AS "meetingNo"
         FROM events e JOIN meetings m ON m.id=e.meeting_id
         WHERE m.account_id=$1 AND m.platform='feishu' AND e.type='meeting.instance_bound'
           AND e.created_at >= $2::timestamptz AND e.payload->>'meetingId' <> ALL($3::text[])
         ORDER BY 1, 2 LIMIT $4`,
        [accountId, since, registered, registrationLimit],
      );
      signal?.throwIfAborted();
      return rows;
    },
    async anchors({ meetingId, signal }) {
      signal?.throwIfAborted();
      const { rows } = await pool.query(
        `SELECT e.payload->'anchors' AS anchors FROM events e JOIN meetings m ON m.id=e.meeting_id
         WHERE m.account_id=$1 AND m.platform='feishu' AND e.type='meeting.object_anchors'
           AND e.payload->>'meetingId'=$2 ORDER BY e.created_at DESC, e.seq DESC LIMIT 1`,
        [accountId, meetingId],
      );
      signal?.throwIfAborted();
      const anchors = rows[0]?.anchors;
      return Array.isArray(anchors) ? anchors.slice(0, 30) : [];
    },
    async clues({ meetingId, limit, signal }) {
      signal?.throwIfAborted();
      const { rows } = await pool.query(
        `SELECT e.payload AS clue FROM events e JOIN meetings m ON m.id=e.meeting_id
         WHERE m.account_id=$1 AND m.platform='feishu' AND e.type='claim.clue_noted'
           AND e.payload->>'meetingId'=$2 ORDER BY e.created_at, e.seq LIMIT $3`,
        [accountId, meetingId, limit],
      );
      signal?.throwIfAborted();
      return rows.map((row) => row.clue);
    },
    close: () => pool.end(),
  };
}
