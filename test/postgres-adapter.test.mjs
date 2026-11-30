import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDriver,
  createMigrationExecutor,
  createPostgresDriver,
  createPostgresExecutor,
} from '../packages/session/src/postgres.mjs';

function createPool() {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      return { rows: [] };
    },
    release() {
      calls.push({ release: true });
    },
  };
  return {
    calls,
    async connect() {
      calls.push({ connect: true });
      return client;
    },
    async query(sql, params = []) {
      calls.push({ sql, params });
      return { rows: [] };
    },
    async end() {
      calls.push({ end: true });
    },
  };
}

test('迁移执行器以单连接事务执行并在失败时回滚', async () => {
  const pool = createPool();
  const executor = createPostgresExecutor({ pool });
  await assert.rejects(
    executor.withTransaction(async (tx) => {
      await tx.query('CREATE TABLE demo(id bigint)');
      throw Object.assign(new Error('boom'), { code: 'TEST_FAILURE' });
    }),
    { code: 'TEST_FAILURE' },
  );
  assert.deepEqual(
    pool.calls.map((call) => call.sql ?? Object.keys(call)[0]),
    ['connect', 'BEGIN', 'CREATE TABLE demo(id bigint)', 'ROLLBACK', 'release'],
  );
  await executor.close();
  assert.deepEqual(pool.calls.at(-1), { end: true });
});

test('内置工厂以连接串创建受限连接池并返回运行时与迁移适配器', async () => {
  const options = [];
  class Pool {
    constructor(value) {
      options.push(value);
      Object.assign(this, createPool());
    }
  }
  const driver = await createDriver({
    connectionString: 'postgresql://app:redacted@db/nexus?sslmode=require',
    accountId: 'acct-1',
    Pool,
  });
  const executor = await createMigrationExecutor({
    connectionString: 'postgresql://migrate:redacted@db/nexus?sslmode=require',
    Pool,
  });
  assert.deepEqual(options, [
    {
      connectionString: 'postgresql://app:redacted@db/nexus?sslmode=require',
      max: 5,
      application_name: 'nexus-feishu-runtime',
    },
    {
      connectionString: 'postgresql://migrate:redacted@db/nexus?sslmode=require',
      max: 1,
      application_name: 'nexus-storage-migration',
    },
  ]);
  assert.equal(typeof driver.commitBatch, 'function');
  assert.equal(typeof executor.withTransaction, 'function');
  await driver.close();
  await executor.close();
});

test('内置工厂在创建连接池前拒绝未要求 TLS 的 URL', async () => {
  let pools = 0;
  class Pool {
    constructor() {
      pools++;
    }
  }
  await assert.rejects(createDriver({ connectionString: 'postgresql://app@db/nexus', accountId: 'acct-1', Pool }), {
    code: 'STORAGE_TLS_REQUIRED',
  });
  await assert.rejects(
    createMigrationExecutor({ connectionString: 'postgresql://migration@db/nexus?sslmode=prefer', Pool }),
    { code: 'STORAGE_TLS_REQUIRED' },
  );
  assert.equal(pools, 0);
});

test('读取水位拒绝超出 JavaScript 安全整数的 bigint', async () => {
  const pool = createPool();
  pool.query = async () => ({ rows: [{ committed_through_seq: '9007199254740992' }] });
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await assert.rejects(driver.loadMeeting('11111111-1111-4111-8111-111111111111'), { code: 'SEQ_UNSAFE' });
});

test('历史分页同时遵守事件数与序列化字节预算', async () => {
  const pool = createPool();
  pool.query = async () => ({
    rows: [
      { id: '1', meeting_id: 'm', type: 'x', at: new Date(0), payload: { text: '1234567890' }, seq: '1' },
      { id: '2', meeting_id: 'm', type: 'x', at: new Date(0), payload: { text: '1234567890' }, seq: '2' },
    ],
  });
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  const page = await driver.readEvents({ meetingId: 'm', page: null, limit: { events: 256, bytes: 100 } });
  assert.equal(page.events.length, 1);
  assert.equal(page.nextPage, '1');
});

test('迁移执行器由人工 cutover 获取 owner 并以数据库时间续约', async () => {
  const pool = createPool();
  pool.query = async (sql, params = []) => {
    pool.calls.push({ sql, params });
    if (sql.includes('INSERT INTO runtime_owners'))
      return { rows: [{ epoch: '8', lease_expires_at: new Date('2030-01-01T00:00:00Z') }] };
    if (sql.includes('UPDATE runtime_owners'))
      return { rows: [{ epoch: '8', lease_expires_at: new Date('2030-01-01T00:01:00Z') }] };
    return { rows: [] };
  };
  const executor = createPostgresExecutor({ pool });
  const acquired = await executor.acquireOwner({ accountId: 'acct-1', ownerId: 'owner-1', leaseSeconds: 30 });
  assert.deepEqual(acquired, { ownerEpoch: 8, leaseExpiresAt: '2030-01-01T00:00:00.000Z' });
  const renewed = await executor.renewOwner({
    accountId: 'acct-1',
    ownerId: 'owner-1',
    ownerEpoch: 8,
    leaseSeconds: 30,
  });
  assert.deepEqual(renewed, { ownerEpoch: 8, leaseExpiresAt: '2030-01-01T00:01:00.000Z' });
  assert.match(
    pool.calls.find((call) => call.sql?.includes('INSERT INTO runtime_owners')).sql,
    /ON CONFLICT \(account_id\)/,
  );
});

test('旧 owner 或过期 epoch 不能续约', async () => {
  const pool = createPool();
  const executor = createPostgresExecutor({ pool });
  await assert.rejects(
    executor.renewOwner({ accountId: 'acct-1', ownerId: 'old-owner', ownerEpoch: 7, leaseSeconds: 30 }),
    { code: 'OWNER_FENCE_LOST' },
  );
});

test('真实运行时 driver 暴露绑定 owner 身份的续约端口', async () => {
  const pool = createPool();
  pool.query = async (sql, params = []) => {
    pool.calls.push({ sql, params });
    return { rows: [{ epoch: '4', lease_expires_at: '2030-01-01T00:00:00.000Z' }] };
  };
  const driver = createPostgresDriver({ pool, accountId: 'acct-1', ownerId: 'owner-1', ownerEpoch: 4 });
  assert.deepEqual(await driver.renewOwner({ leaseSeconds: 30 }), {
    ownerEpoch: 4,
    leaseExpiresAt: '2030-01-01T00:00:00.000Z',
  });
  assert.deepEqual(pool.calls[0].params, ['acct-1', 'owner-1', 4, 30]);
});

test('运行时写事务在写入前锁定并校验 owner epoch', async () => {
  const pool = createPool();
  const originalConnect = pool.connect;
  pool.connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query;
    client.query = async (sql, params) =>
      sql.includes('runtime_owners')
        ? (pool.calls.push({ sql, params }), { rows: [{ epoch: '7' }] })
        : originalQuery(sql, params);
    return client;
  };
  const driver = createPostgresDriver({ pool, accountId: 'acct-1', ownerId: 'owner-1', ownerEpoch: 7 });
  await driver.commitBatch({
    meetingId: '11111111-1111-4111-8111-111111111111',
    expectedThroughSeq: 0,
    operations: [],
  });
  const fence = pool.calls.find((call) => call.sql?.includes('runtime_owners'));
  assert.ok(fence);
  assert.match(fence.sql, /FOR UPDATE/);
  assert.deepEqual(fence.params, ['acct-1', 'owner-1', 7]);
});

test('owner epoch 不匹配时拒绝整个事务且不写事件', async () => {
  const pool = createPool();
  const originalConnect = pool.connect;
  pool.connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query;
    client.query = async (sql, params) => (sql.includes('runtime_owners') ? { rows: [] } : originalQuery(sql, params));
    return client;
  };
  const driver = createPostgresDriver({ pool, accountId: 'acct-1', ownerId: 'owner-1', ownerEpoch: 7 });
  await assert.rejects(
    driver.commitBatch({ meetingId: '11111111-1111-4111-8111-111111111111', expectedThroughSeq: 0, operations: [] }),
    { code: 'OWNER_FENCE_LOST' },
  );
  assert.doesNotMatch(
    pool.calls
      .filter((call) => call.sql)
      .map((call) => call.sql)
      .join('\n'),
    /INSERT INTO events/,
  );
});

test('运行时驱动初始化时验证连接目标、TLS、schema 与 app role 权限', async () => {
  const pool = createPool();
  pool.query = async (sql, params = []) => {
    pool.calls.push({ sql, params });
    if (sql.includes('current_database'))
      return { rows: [{ database_name: 'nexus', schema_name: 'nexus_demo', ssl: true, can_create: false }] };
    return { rows: [] };
  };
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  assert.deepEqual(await driver.preflight({ database: 'nexus', schema: 'nexus_demo' }), {
    database: 'nexus',
    schema: 'nexus_demo',
    tls: true,
    role: 'app',
  });
});

test('运行时预检拒绝数据库绑定到其他 account', async () => {
  const pool = createPool();
  pool.query = async () => ({
    rows: [{ database_name: 'nexus', schema_name: 'demo', ssl: true, can_create: false, configured_account: 'other' }],
  });
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await assert.rejects(driver.preflight({ database: 'nexus', schema: 'demo' }), { code: 'STORAGE_PREFLIGHT_FAILED' });
});

test('运行时预检拒绝错误目标、无 TLS 或拥有 DDL 权限的 app role', async () => {
  for (const row of [
    { database_name: 'wrong', schema_name: 'nexus_demo', ssl: true, can_create: false },
    { database_name: 'nexus', schema_name: 'nexus_demo', ssl: false, can_create: false },
    { database_name: 'nexus', schema_name: 'nexus_demo', ssl: true, can_create: true },
  ]) {
    const pool = createPool();
    pool.query = async () => ({ rows: [row] });
    const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
    await assert.rejects(driver.preflight({ database: 'nexus', schema: 'nexus_demo' }), {
      code: 'STORAGE_PREFLIGHT_FAILED',
    });
  }
});

test('COMMIT 响应丢失被分类为 unknown 以触发 receipt 查证', async () => {
  const pool = createPool();
  const originalConnect = pool.connect;
  pool.connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query;
    client.query = async (sql, params) => {
      if (sql === 'COMMIT') throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
      return originalQuery(sql, params);
    };
    return client;
  };
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await assert.rejects(
    driver.commitBatch({ meetingId: 'm', expectedThroughSeq: 0, operations: [] }),
    (error) => error.code === 'COMMIT_UNKNOWN' && error.unknown === true,
  );
});

test('BEGIN 或事务体失败保持确定拒绝而非 unknown', async () => {
  const pool = createPool();
  const originalConnect = pool.connect;
  pool.connect = async () => ({
    query: async (sql) => {
      throw Object.assign(new Error('denied'), { code: '42501', sql });
    },
    release() {},
  });
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await assert.rejects(
    driver.commitBatch({ meetingId: 'm', expectedThroughSeq: 0, operations: [] }),
    (error) => error.code === '42501' && error.unknown !== true,
  );
  pool.connect = originalConnect;
});

test('并发幂等由 receipt 唯一键串行化，冲突后读取赢家结果', async () => {
  const pool = createPool();
  const originalConnect = pool.connect;
  pool.connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query;
    client.query = async (sql, params) => {
      pool.calls.push({ sql, params });
      if (sql.includes('INSERT INTO operation_receipts'))
        throw Object.assign(new Error('duplicate'), { code: '23505' });
      if (sql.includes('SELECT result FROM operation_receipts'))
        return { rows: [{ result: { requestHash: 'same', expectedThroughSeq: 1, value: { ok: true, seq: 1 } } }] };
      return originalQuery(sql, params);
    };
    return client;
  };
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  const operation = {
    operationId: '22222222-2222-4222-8222-222222222222',
    requestHash: 'same',
    seq: 1,
    event: { id: '33333333-3333-4333-8333-333333333333', type: 'meeting.created', at: 1700000000000, payload: {} },
  };
  const result = await driver.commitBatch({
    meetingId: '11111111-1111-4111-8111-111111111111',
    expectedThroughSeq: 1,
    operations: [operation],
  });
  assert.equal(result.results[0].result.seq, 1);
  const sql = pool.calls
    .filter((call) => call.sql)
    .map((call) => call.sql)
    .join('\n');
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.ok(sql.indexOf('pg_advisory_xact_lock') < sql.indexOf('SELECT result FROM operation_receipts'));
});

test('批处理中间写入失败时回滚且不提交 receipt', async () => {
  const pool = createPool();
  const originalConnect = pool.connect;
  pool.connect = async () => {
    const client = await originalConnect();
    const query = client.query;
    client.query = async (sql, params) => {
      if (sql.includes('INSERT INTO events')) throw Object.assign(new Error('disk full'), { code: '53100' });
      return query(sql, params);
    };
    return client;
  };
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await assert.rejects(
    driver.commitBatch({
      meetingId: '11111111-1111-4111-8111-111111111111',
      expectedThroughSeq: 1,
      operations: [
        {
          operationId: '22222222-2222-4222-8222-222222222222',
          requestHash: 'failure',
          seq: 1,
          event: {
            id: '33333333-3333-4333-8333-333333333333',
            type: 'transcript.entry',
            at: 1700000000000,
            payload: { text: '失败' },
          },
        },
      ],
    }),
    (error) => error.code === '53100' && error.unknown !== true,
  );
  const sql = pool.calls.filter((call) => call.sql).map((call) => call.sql);
  assert.equal(sql.includes('ROLLBACK'), true);
  assert.equal(sql.includes('COMMIT'), false);
  assert.equal(
    sql.some((statement) => statement.includes('INSERT INTO operation_receipts')),
    false,
  );
});

test('字幕事件同步写 source_items 原始耐久投影', async () => {
  const pool = createPool();
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await driver.commitBatch({
    meetingId: '11111111-1111-4111-8111-111111111111',
    expectedThroughSeq: 1,
    operations: [
      {
        operationId: 'env-7#0',
        requestHash: 'caption',
        seq: 1,
        event: {
          id: '33333333-3333-4333-8333-333333333333',
          type: 'transcript.entry',
          at: 1700000000000,
          payload: {
            participantId: 'u1',
            participantName: '用户',
            text: '你好',
            startMs: 1,
            endMs: 2,
            source: 'feishu_native',
          },
        },
      },
    ],
  });
  const sql = pool.calls
    .filter((call) => call.sql)
    .map((call) => call.sql)
    .join('\n');
  assert.match(sql, /INSERT INTO source_items/);
  assert.ok(sql.indexOf('INSERT INTO source_items') < sql.indexOf('INSERT INTO operation_receipts'));
  const receipt = pool.calls.find((call) => call.sql?.includes('INSERT INTO operation_receipts'));
  assert.match(receipt.params[0], /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u);
  assert.equal(receipt.params[3], 'env-7#0');
});

test('非法 checkpoint 在事务内 fail-closed 且不提交 receipt', async () => {
  const pool = createPool();
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await assert.rejects(
    driver.commitBatch({
      meetingId: '11111111-1111-4111-8111-111111111111',
      expectedThroughSeq: 1,
      operations: [
        {
          operationId: '22222222-2222-4222-8222-222222222222',
          requestHash: 'bad',
          seq: 1,
          event: {
            id: '33333333-3333-4333-8333-333333333333',
            type: 'caption.checkpoint',
            at: 1,
            payload: { instanceId: '', checkpointVersion: -1 },
          },
        },
      ],
    }),
    { code: 'INVALID_CHECKPOINT' },
  );
  const sql = pool.calls.filter((call) => call.sql).map((call) => call.sql);
  assert.equal(sql.includes('ROLLBACK'), true);
  assert.equal(
    sql.some((statement) => statement.includes('INSERT INTO operation_receipts')),
    false,
  );
});

test('checkpoint 将飞书非 UUID instanceId 映射为稳定数据库 UUID', async () => {
  const pool = createPool();
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await driver.commitBatch({
    meetingId: '11111111-1111-4111-8111-111111111111',
    expectedThroughSeq: 1,
    operations: [
      {
        operationId: '22222222-2222-4222-8222-222222222222',
        requestHash: 'checkpoint',
        seq: 1,
        event: {
          id: '33333333-3333-4333-8333-333333333333',
          type: 'caption.checkpoint',
          at: 1700000000000,
          payload: { instanceId: 'feishu-instance-1793775803', checkpointVersion: 1, cursorAfter: { page: 1 } },
        },
      },
    ],
  });
  const insert = pool.calls.find((call) => call.sql?.includes('INSERT INTO meeting_instances'));
  assert.match(insert.params[0], /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(insert.params[3], insert.params[1]);
  assert.equal(insert.params[4], 'feishu-instance-1793775803');
});

test('checkpoint 事件与业务事件、receipt 在同一事务原子持久化', async () => {
  const pool = createPool();
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await driver.commitBatch({
    meetingId: '11111111-1111-4111-8111-111111111111',
    expectedThroughSeq: 2,
    operations: [
      {
        operationId: '22222222-2222-4222-8222-222222222222',
        requestHash: 'checkpoint',
        seq: 2,
        event: {
          id: '33333333-3333-4333-8333-333333333333',
          type: 'caption.checkpoint',
          at: 1700000000000,
          payload: {
            operationId: 'envelope-7',
            instanceId: '44444444-4444-4444-8444-444444444444',
            bindingGeneration: 3,
            checkpointVersion: 7,
            cursorBefore: { page: 2 },
            cursorAfter: { page: 3 },
          },
        },
      },
    ],
  });
  const sql = pool.calls
    .filter((call) => call.sql)
    .map((call) => call.sql)
    .join('\n');
  assert.match(sql, /INSERT INTO meeting_instances/);
  assert.match(sql, /INSERT INTO relay_checkpoints/);
  assert.ok(sql.indexOf('INSERT INTO relay_checkpoints') < sql.indexOf('INSERT INTO operation_receipts'));
});

test('运行时 driver 重复关闭只结束一次连接池', async () => {
  const pool = createPool();
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  await Promise.all([driver.close(), driver.close()]);
  assert.equal(pool.calls.filter((call) => call.end).length, 1);
});

test('运行时驱动在事务中写入事件和 committed 回执', async () => {
  const pool = createPool();
  const driver = createPostgresDriver({ pool, accountId: 'acct-1' });
  const response = await driver.commitBatch({
    meetingId: '11111111-1111-4111-8111-111111111111',
    expectedThroughSeq: 1,
    operations: [
      {
        operationId: '22222222-2222-4222-8222-222222222222',
        requestHash: 'abc123',
        seq: 1,
        event: {
          id: '33333333-3333-4333-8333-333333333333',
          meetingId: '11111111-1111-4111-8111-111111111111',
          type: 'meeting.created',
          at: 1700000000000,
          seq: 1,
          payload: { title: '演示' },
        },
      },
    ],
  });
  assert.equal(response.results.length, 1);
  assert.equal(response.results[0].requestHash, 'abc123');
  const sql = pool.calls
    .filter((call) => call.sql)
    .map((call) => call.sql)
    .join('\n');
  assert.match(sql, /INSERT INTO meetings/);
  assert.ok(sql.indexOf('INSERT INTO meetings') < sql.indexOf('INSERT INTO events'));
  assert.match(sql, /INSERT INTO events/);
  assert.match(sql, /INSERT INTO operation_receipts/);
  assert.deepEqual(pool.calls.filter((call) => call.sql).map((call) => call.sql)[0], 'BEGIN');
  assert.deepEqual(
    pool.calls
      .filter((call) => call.sql)
      .map((call) => call.sql)
      .at(-1),
    'COMMIT',
  );
});
