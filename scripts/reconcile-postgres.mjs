import process from 'node:process';
import { readFileSync } from 'node:fs';
import pg from 'pg';

function secret(name) {
  const direct = process.env[name]?.trim();
  const file = process.env[name + '_FILE']?.trim();
  if (direct && file) throw Object.assign(new Error('连接配置冲突'), { code: 'POSTGRES_CONFIG_CONFLICT' });
  return direct || (file ? readFileSync(file, 'utf8').trim() : '');
}

let connectionString;
try {
  const reconcileUrl = secret('POSTGRES_RECONCILE_URL');
  const migrationUrl = secret('POSTGRES_MIGRATION_URL');
  if (reconcileUrl && migrationUrl)
    throw Object.assign(new Error('对账身份来源不唯一'), { code: 'POSTGRES_CONFIG_CONFLICT' });
  connectionString = reconcileUrl || migrationUrl;
} catch (error) {
  console.error(JSON.stringify({ type: 'reconcile.failed', code: error.code }));
  process.exit(1);
}
const accountId = process.env.NEXUS_ACCOUNT_ID?.trim();
let target;
try {
  target = new URL(connectionString);
} catch {}
const tlsRequired = target?.searchParams.get('sslmode') === 'require';
const safeProtocol = target?.protocol === 'postgres:' || target?.protocol === 'postgresql:';
if (!connectionString || !accountId || !tlsRequired || !safeProtocol) {
  console.error(JSON.stringify({ type: 'reconcile.failed', code: 'RECONCILE_NOT_CONFIGURED' }));
  process.exit(1);
}
const pool = new pg.Pool({ connectionString, max: 1, application_name: 'nexus-storage-reconcile' });
try {
  const summary = await pool.query(
    `SELECT
    (SELECT count(*)::text FROM meetings WHERE account_id = $1) AS meetings,
    (SELECT count(*)::text FROM events e JOIN meetings m ON m.id=e.meeting_id WHERE m.account_id = $1) AS events,
    (SELECT count(*)::text FROM operation_receipts WHERE account_id = $1) AS receipts,
    (SELECT count(*)::text FROM operation_receipts WHERE account_id = $1 AND status = 'unknown') AS unknown_receipts,
    (SELECT count(*)::text FROM tool_calls tc JOIN conversations c ON c.id=tc.conversation_id JOIN meetings m ON m.id=c.meeting_id WHERE m.account_id=$1 AND tc.status = 'unknown') AS unknown_tool_calls,
    (SELECT count(*)::text FROM events e JOIN meetings m ON m.id=e.meeting_id WHERE m.account_id=$1 AND e.revision_of IS NOT NULL AND NOT EXISTS (SELECT 1 FROM events prior WHERE prior.id=e.revision_of AND prior.meeting_id=e.meeting_id)) AS broken_revisions,
    (SELECT count(*)::text FROM events e JOIN meetings m ON m.id=e.meeting_id WHERE m.account_id=$1 AND e.meeting_instance_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM meeting_instances mi WHERE mi.id=e.meeting_instance_id AND mi.meeting_id=e.meeting_id)) AS broken_instance_mappings,
    (SELECT count(*)::text FROM relay_checkpoints rc JOIN meeting_instances mi ON mi.id=rc.meeting_instance_id WHERE mi.account_id=$1) AS checkpoints`,
    [accountId],
  );
  const meetings = await pool.query(
    `SELECT m.id::text AS meeting_id,
    count(e.id)::text AS events,
    COALESCE(min(e.seq), 0)::text AS min_seq,
    COALESCE(max(e.seq), 0)::text AS max_seq,
    (count(e.id) - count(DISTINCT e.seq))::text AS duplicate_seq
    FROM meetings m LEFT JOIN events e ON e.meeting_id=m.id
    WHERE m.account_id=$1 GROUP BY m.id ORDER BY m.id`,
    [accountId],
  );
  console.log(JSON.stringify({ type: 'reconcile.result', ...summary.rows[0], meeting_details: meetings.rows }));
} catch (error) {
  console.error(
    JSON.stringify({
      type: 'reconcile.failed',
      code: typeof error?.code === 'string' ? error.code : 'RECONCILE_QUERY_FAILED',
    }),
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
