import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAfterMeetingSource } from '../packages/session/src/after-meeting-events.mjs';
import { createStandaloneWorker } from '../after-meeting/standalone-worker.mjs';
import { AfterMeetingQueue } from '../after-meeting/queue.mjs';
import { createDriver, createMigrationExecutor } from '../packages/session/src/postgres.mjs';
import { createStorageService, loadMigrations } from '../scripts/storage.mjs';

function secret(name) {
  const inline = (process.env[name] ?? '').trim();
  const file = (process.env[name + '_FILE'] ?? '').trim();
  if (inline && file)
    throw Object.assign(new Error(name + ' 与 _FILE 不可同时配置'), { code: 'POSTGRES_TEST_CONFIG_CONFLICT' });
  if (file) return readFileSync(file, 'utf8').trim();
  return inline;
}

const migrationUrl = secret('NEXUS_TEST_POSTGRES_MIGRATION_URL');
const appUrl = secret('NEXUS_TEST_POSTGRES_APP_URL');
const allowed = process.env.NEXUS_TEST_POSTGRES_ALLOW === 'isolated-nexus-test';
const canRun = Boolean(allowed && migrationUrl && appUrl);

// 独立命令必须显式提供隔离数据库授权；缺失时直接失败，避免 CI 或人工误把 skip 当作验收成功。
if (!canRun)
  throw Object.assign(new Error('真实 PostgreSQL 验收缺少隔离 URL 或显式 allowlist'), {
    code: 'POSTGRES_TEST_NOT_CONFIGURED',
  });

test('真实 PostgreSQL：迁移、app DML、幂等回执与 DDL 最小权限', async (t) => {
  const migrationTarget = new URL(migrationUrl);
  const appTarget = new URL(appUrl);
  assert.equal(migrationTarget.searchParams.get('sslmode'), 'require');
  assert.equal(appTarget.searchParams.get('sslmode'), 'require');
  assert.equal(migrationTarget.hostname, appTarget.hostname);
  assert.equal(migrationTarget.port, appTarget.port);
  assert.equal(migrationTarget.pathname, appTarget.pathname);
  assert.notEqual(migrationTarget.username, appTarget.username);

  const migration = await createMigrationExecutor({ connectionString: migrationUrl });
  const service = createStorageService({ executor: migration, migrations: await loadMigrations() });
  await service.migrate();
  assert.deepEqual((await service.status()).pending, []);
  assert.deepEqual(await service.verify(), { verified: true, versions: [1, 2] });

  const ownerId = 'integration-' + randomUUID();
  const acquired = await migration.acquireOwner({ accountId: 'integration-test', ownerId, leaseSeconds: 30 });
  const driver = await createDriver({
    connectionString: appUrl,
    accountId: 'integration-test',
    ownerId,
    ownerEpoch: acquired.ownerEpoch,
  });
  t.after(async () => {
    await driver.close();
    await migration.close();
  });

  const database = decodeURIComponent(appTarget.pathname.slice(1));
  const schema = process.env.NEXUS_TEST_POSTGRES_SCHEMA ?? 'public';
  assert.deepEqual(await driver.preflight({ database, schema }), { database, schema, tls: true, role: 'app' });
  assert.equal((await driver.renewOwner({ leaseSeconds: 30 })).ownerEpoch, acquired.ownerEpoch);
  await assert.rejects(
    migration.acquireOwner({ accountId: 'integration-test', ownerId: 'competing-' + randomUUID(), leaseSeconds: 30 }),
    (error) => error.code === 'OWNER_ACTIVE',
  );

  const meetingId = randomUUID();
  const operationId = randomUUID();
  const eventId = randomUUID();
  await migration.withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO meetings (id, account_id, platform, external_meeting_id, title, created_at)
       VALUES ($1, 'integration-test', 'test', $2, 'integration', now())`,
      [meetingId, randomUUID()],
    );
  });
  const batch = {
    meetingId,
    expectedThroughSeq: 1,
    operations: [
      {
        operationId,
        requestHash: 'known-hash',
        seq: 1,
        event: { id: eventId, type: 'test.event', at: Date.now(), payload: { ok: true } },
      },
    ],
  };
  assert.equal((await driver.commitBatch(batch)).results[0].result.seq, 1);
  assert.equal((await driver.commitBatch(batch)).results[0].result.seq, 1);
  await assert.rejects(
    driver.commitBatch({ ...batch, operations: [{ ...batch.operations[0], requestHash: 'conflicting-hash' }] }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT',
  );
  assert.equal((await driver.lookupReceipt({ meetingId, operationId })).requestHash, 'known-hash');
  assert.equal((await driver.loadMeeting(meetingId)).committedThroughSeq, 1);

  const captionMeetingId = randomUUID();
  const envelopeId = randomUUID();
  const captionBatch = {
    meetingId: captionMeetingId,
    expectedThroughSeq: 2,
    operations: [
      {
        operationId: `${envelopeId}#0`,
        requestHash: 'caption-hash',
        seq: 1,
        event: {
          id: randomUUID(),
          type: 'transcript.entry',
          at: Date.now(),
          payload: { source: 'feishu_native', text: 'isolated caption' },
        },
      },
      {
        operationId: `${envelopeId}:ckpt`,
        requestHash: 'checkpoint-hash',
        seq: 2,
        event: {
          id: randomUUID(),
          type: 'caption.checkpoint',
          at: Date.now(),
          payload: { instanceId: 'external-caption-instance', checkpointVersion: 1, cursorAfter: { offset: 1 } },
        },
      },
    ],
  };
  const captionCommit = await driver.commitBatch(captionBatch);
  assert.deepEqual(
    captionCommit.results.map((receipt) => receipt.result.seq),
    [1, 2],
  );
  assert.deepEqual(await driver.commitBatch(captionBatch), captionCommit);
  assert.equal((await driver.loadMeeting(captionMeetingId)).committedThroughSeq, 2);
  for (const operation of captionBatch.operations) {
    const receipt = await driver.lookupReceipt({ meetingId: captionMeetingId, operationId: operation.operationId });
    assert.equal(receipt.operationId, operation.operationId);
    assert.equal(receipt.result.seq, operation.seq);
  }
  const storedCounts = await migration.withTransaction((tx) =>
    tx.query(
      `SELECT (SELECT count(*)::int FROM events WHERE meeting_id = $1) AS events,
            (SELECT count(*)::int FROM operation_receipts WHERE scope_id = $2) AS receipts,
            (SELECT count(*)::int FROM source_items WHERE scope_id = $2) AS captions,
            (SELECT count(*)::int FROM relay_checkpoints AS checkpoints
               JOIN meeting_instances AS instances ON instances.id = checkpoints.meeting_instance_id
               WHERE instances.meeting_id = $1) AS checkpoints`,
      [captionMeetingId, captionMeetingId],
    ),
  );
  assert.deepEqual(storedCounts[0], { events: 2, receipts: 2, captions: 1, checkpoints: 1 });

  const concurrentMeetingId = randomUUID();
  const concurrentOperationId = randomUUID();
  const concurrent = (suffix) => ({
    meetingId: concurrentMeetingId,
    expectedThroughSeq: 1,
    operations: [
      {
        operationId: concurrentOperationId,
        requestHash: 'concurrent-hash',
        seq: 1,
        event: { id: randomUUID(), type: 'test.concurrent', at: Date.now(), payload: { suffix } },
      },
    ],
  });
  const concurrentResults = await Promise.all([
    driver.commitBatch(concurrent('a')),
    driver.commitBatch(concurrent('b')),
  ]);
  assert.deepEqual(
    concurrentResults.map((result) => result.results[0].requestHash),
    ['concurrent-hash', 'concurrent-hash'],
  );
  assert.equal((await driver.loadMeeting(concurrentMeetingId)).committedThroughSeq, 1);

  const dir = await mkdtemp(join(tmpdir(), 'nexus-after-pg-'));
  const postgresEvents = createPostgresAfterMeetingSource({ connectionString: appUrl, accountId: 'integration-test' });
  let queue = new AfterMeetingQueue(join(dir, 'after.db'));
  t.after(async () => {
    queue.close();
    await postgresEvents.close();
    await rm(dir, { recursive: true, force: true });
  });
  const addBinding = async (account, external, meetingNo) => {
    const internal = randomUUID();
    await migration.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO meetings (id, account_id, platform, external_meeting_id, created_at)
       VALUES ($1,$2,'feishu',$3,now())`,
        [internal, account, external],
      );
      await tx.query(
        `INSERT INTO events (id,meeting_id,type,at,payload,seq)
       VALUES ($1,$2,'meeting.instance_bound',now(),$3,1),($4,$2,'meeting.object_anchors',now(),$5,2)`,
        [
          randomUUID(),
          internal,
          { meetingId: external, meetingNo },
          randomUUID(),
          { meetingId: external, anchors: [{ ref: 'fixture-object' }] },
        ],
      );
    });
  };
  await addBinding('integration-test', '123456789012345678', '123456781');
  const calls = [];
  const sourceAdapter = {
    async getMeeting(id) {
      calls.push(id);
      return { id, status: 3 };
    },
    async artifacts() {
      return { status: 'pending', reason: 'FIXTURE_WAITING_NOTE' };
    },
  };
  let after = createStandaloneWorker({ queue, postgresEvents, sourceAdapter });
  assert.equal((await after.tick()).registrations, 0);
  await addBinding('outside-account', '123456789012345679', '123456782');
  await addBinding('integration-test', '123456789012345680', '123456783');
  assert.equal((await after.tick()).registrations, 1);
  assert.deepEqual(calls, ['123456789012345680']);
  assert.deepEqual(await postgresEvents.anchors({ meetingId: '123456789012345680' }), [{ ref: 'fixture-object' }]);
  assert.deepEqual(await postgresEvents.anchors({ meetingId: '123456789012345679' }), []);
  queue.close();
  queue = new AfterMeetingQueue(join(dir, 'after.db'));
  after = createStandaloneWorker({ queue, postgresEvents, sourceAdapter });
  assert.equal((await after.tick()).registrations, 0);

  const staleDriver = await createDriver({
    connectionString: appUrl,
    accountId: 'integration-test',
    ownerId,
    ownerEpoch: acquired.ownerEpoch + 1,
  });
  t.after(() => staleDriver.close());
  await assert.rejects(
    staleDriver.commitBatch({
      meetingId: randomUUID(),
      expectedThroughSeq: 1,
      operations: [
        {
          operationId: randomUUID(),
          requestHash: 'stale-owner',
          seq: 1,
          event: { id: randomUUID(), type: 'test.stale-owner', at: Date.now(), payload: {} },
        },
      ],
    }),
    (error) => error.code === 'OWNER_FENCE_LOST',
  );

  const { Pool } = await import('pg');
  const appPool = new Pool({ connectionString: appUrl, max: 1, application_name: 'nexus-permission-test' });
  t.after(() => appPool.end());
  await assert.rejects(appPool.query('CREATE TABLE forbidden_by_app_role(id bigint)'));
});
