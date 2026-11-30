import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createStorageService,
  loadMigrations,
  createDefaultExecutor,
  createConfiguredExecutor,
  runStorageCommand,
} from '../scripts/storage.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// fake executor：离线模拟 PostgreSQL 执行器。
// 只实现 CLI 状态机需要的最小行为：schema_migrations 读写、DDL 语句轻量校验、事务回调。
function createFakeExecutor({ failFirstTransaction = false } = {}) {
  const state = { appliedVersions: new Map(), tables: new Set(), executedSql: [], transactionCount: 0 };
  const executor = {
    async query(sql, params = []) {
      state.executedSql.push({ sql, params });
      if (/^\s*select\b[\s\S]*\bfrom\s+schema_migrations\b/i.test(sql)) {
        return [...state.appliedVersions.entries()].map(([version, checksum]) => ({ version, checksum }));
      }
      if (/^\s*insert\s+into\s+schema_migrations\b/i.test(sql)) {
        // 与真实插入一致：params = [version, name, checksum]
        state.appliedVersions.set(String(params[0]), String(params[2]));
        return [];
      }
      // DDL 轻量校验：每条语句必须有已知关键字开头，括号配对。
      for (const statement of sql.split(';')) {
        const trimmed = statement.replace(/^\s*--[^\n]*\n/gm, '').trim();
        if (!trimmed) continue;
        assert.match(
          trimmed,
          /^(CREATE TABLE|CREATE INDEX|CREATE UNIQUE INDEX|ALTER TABLE|COMMENT ON|DO)/i,
          '未知语句: ' + trimmed.slice(0, 60),
        );
        const opens = (trimmed.match(/\(/g) || []).length;
        const closes = (trimmed.match(/\)/g) || []).length;
        assert.equal(opens, closes, '括号不配对: ' + trimmed.slice(0, 60));
        const table = trimmed.match(/^CREATE TABLE (?:IF NOT EXISTS )?([\w.]+)/i);
        if (table) state.tables.add(table[1].split('.').pop());
      }
      return [];
    },
    async withTransaction(fn) {
      state.transactionCount += 1;
      if (failFirstTransaction && state.transactionCount === 1)
        throw Object.assign(new Error('模拟连接失败'), { code: 'ECONNREFUSED' });
      return fn({ query: (sql, params) => executor.query(sql, params) });
    },
  };
  return { executor, state };
}

function writeMigrations(dir, files) {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
}

const validMigration = `-- 001 测试迁移
CREATE TABLE demo_items (
  id uuid PRIMARY KEY
);
`;

const validMigration2 = `-- 002 测试迁移
CREATE TABLE demo_more (
  id uuid PRIMARY KEY
);
`;

test('配置执行器只接受 migration secret 并把展开值交给迁移工厂', async () => {
  const seen = [];
  const executor = { query: async () => [], withTransaction: async (fn) => fn({ query: async () => [] }) };
  const configured = await createConfiguredExecutor({
    config: { POSTGRES_MIGRATION_URL_FILE: '/run/secrets/migration-url' },
    readFile: (path) => {
      assert.equal(path, '/run/secrets/migration-url');
      return 'postgresql://migrate:private-value@db/nexus\n';
    },
    createExecutor: (options) => {
      seen.push(options);
      return executor;
    },
  });
  assert.equal(configured, executor);
  assert.deepEqual(seen, [{ connectionString: 'postgresql://migrate:private-value@db/nexus' }]);
  await assert.rejects(
    () => createConfiguredExecutor({ config: { POSTGRES_APP_URL: 'postgresql://app:redacted@db/nexus' } }),
    { code: 'STORAGE_NOT_CONFIGURED' },
  );
});

test('loadMigrations：按版本号排序并计算 sha256 checksum', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  try {
    writeMigrations(dir, { '002_second.sql': validMigration2, '001_first.sql': validMigration });
    const migrations = await loadMigrations(dir);
    assert.equal(migrations.length, 2);
    assert.deepEqual(
      migrations.map((m) => m.version),
      [1, 2],
    );
    assert.match(migrations[0].checksum, /^[a-f0-9]{64}$/);
    assert.equal(migrations[0].checksum, migrations[0].checksum);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate 首次执行：按版本顺序执行迁移并写 schema_migrations；重跑幂等全部跳过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  try {
    writeMigrations(dir, { '001_first.sql': validMigration, '002_second.sql': validMigration2 });
    const migrations = await loadMigrations(dir);
    const { executor, state } = createFakeExecutor();
    const service = createStorageService({ executor, migrations });

    const first = await service.migrate();
    assert.deepEqual(first.applied, [1, 2]);
    assert.equal(state.tables.size, 2);
    assert.ok(state.appliedVersions.has('1') && state.appliedVersions.has('2'));
    assert.equal(state.transactionCount, 2);

    const sqlBefore = state.executedSql.length;
    const second = await service.migrate();
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skipped, [1, 2]);
    // 重跑不重复执行 DDL，只读一次已应用清单
    assert.equal(state.executedSql.length, sqlBefore + 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate drift：已应用版本 checksum 变化时报 SCHEMA_DRIFT 并拒绝执行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  try {
    writeMigrations(dir, { '001_first.sql': validMigration });
    const { executor, state } = createFakeExecutor();
    const service = createStorageService({ executor, migrations: await loadMigrations(dir) });
    await service.migrate();

    // 同版本文件内容被改动，checksum 不再一致
    writeMigrations(dir, { '001_first.sql': validMigration.replace('demo_items', 'demo_items_v2') });
    const drifted = createStorageService({ executor, migrations: await loadMigrations(dir) });
    await assert.rejects(
      () => drifted.migrate(),
      (error) => error.code === 'SCHEMA_DRIFT',
    );
    // 拒绝后不执行新 DDL
    assert.ok(!state.tables.has('demo_items_v2'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('status：未初始化时 initialized=false；迁移后列出 applied 与 pending', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  try {
    writeMigrations(dir, { '001_first.sql': validMigration, '002_second.sql': validMigration2 });
    const migrations = await loadMigrations(dir);
    const { executor } = createFakeExecutor();
    const service = createStorageService({ executor, migrations });

    const before = await service.status();
    assert.equal(before.initialized, false);
    assert.deepEqual(before.applied, []);
    assert.deepEqual(before.pending, [1, 2]);

    await service.migrate();
    const after = await service.status();
    assert.equal(after.initialized, true);
    assert.deepEqual(after.applied, [1, 2]);
    assert.deepEqual(after.pending, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify：完整核对版本 checksum，缺失、未知版本或漂移均拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  try {
    writeMigrations(dir, { '001_first.sql': validMigration });
    const migrations = await loadMigrations(dir);
    const { executor, state } = createFakeExecutor();
    const service = createStorageService({ executor, migrations });
    await assert.rejects(service.verify(), { code: 'SCHEMA_NOT_READY' });
    await service.migrate();
    assert.deepEqual(await service.verify(), { verified: true, versions: [1] });
    state.appliedVersions.set('99', 'unknown');
    await assert.rejects(service.verify(), { code: 'SCHEMA_UNKNOWN_VERSION' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cutover：显式批准后获取 owner epoch，未批准绝不改写 authority', async () => {
  const { executor } = createFakeExecutor();
  let calls = 0;
  executor.acquireOwner = async (input) => {
    calls += 1;
    assert.deepEqual(input, { accountId: 'acct', ownerId: 'owner', leaseSeconds: 30 });
    return { ownerEpoch: 2, leaseExpiresAt: '2030-01-01T00:00:00.000Z' };
  };
  const service = createStorageService({ executor, migrations: [] });
  await assert.rejects(service.cutover({ approved: false, accountId: 'acct', ownerId: 'owner', leaseSeconds: 30 }), {
    code: 'CUTOVER_APPROVAL_REQUIRED',
  });
  assert.equal(calls, 0);
  assert.deepEqual(await service.cutover({ approved: true, accountId: 'acct', ownerId: 'owner', leaseSeconds: 30 }), {
    ownerEpoch: 2,
    leaseExpiresAt: '2030-01-01T00:00:00.000Z',
  });
});

test('CLI verify 与 cutover 只从环境读取身份并要求逐字批准', async () => {
  const lines = [];
  const service = {
    verify: async () => ({ verified: true, versions: [1] }),
    cutover: async (input) => {
      assert.deepEqual(input, { approved: true, accountId: 'acct', ownerId: 'owner', leaseSeconds: 30 });
      return { ownerEpoch: 4, leaseExpiresAt: '2030-01-01T00:00:00.000Z' };
    },
  };
  assert.equal(
    await runStorageCommand(['verify'], {
      service,
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    }),
    0,
  );
  assert.equal(
    await runStorageCommand(['cutover'], {
      service,
      config: { NEXUS_ACCOUNT_ID: 'acct', NEXUS_OWNER_ID: 'owner', NEXUS_OWNER_LEASE_SECONDS: '30' },
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    }),
    1,
  );
  assert.equal(
    await runStorageCommand(['cutover'], {
      service,
      config: {
        NEXUS_ACCOUNT_ID: 'acct',
        NEXUS_OWNER_ID: 'owner',
        NEXUS_OWNER_LEASE_SECONDS: '30',
        NEXUS_CUTOVER_APPROVAL: 'APPROVE_AUTHORITY_CUTOVER',
      },
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    }),
    0,
  );
  assert.ok(lines.every((line) => !line.includes('postgresql://')));
});

test('plan：输出待执行版本清单，脱敏不含任何连接串', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  try {
    writeMigrations(dir, { '001_first.sql': validMigration });
    const { executor } = createFakeExecutor();
    const service = createStorageService({ executor, migrations: await loadMigrations(dir) });
    const text = await service.plan();
    assert.ok(text.includes('001_first.sql'));
    assert.ok(!/postgres:\/\/|postgresql:\/\/|password|:\/\//i.test(text));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('默认 executor：未连接真实库时报 STORAGE_NOT_CONFIGURED，不静默成功', async () => {
  const executor = createDefaultExecutor();
  const migrations = await loadMigrations(join(repoRoot, 'db', 'migrations'));
  const service = createStorageService({ executor, migrations });
  await assert.rejects(
    () => service.status(),
    (error) => error.code === 'STORAGE_NOT_CONFIGURED',
  );
  await assert.rejects(
    () => service.migrate(),
    (error) => error.code === 'STORAGE_NOT_CONFIGURED',
  );
  // 错误信息脱敏：不包含连接串
  const message = await service.status().catch((error) => error.message);
  assert.ok(!/postgres:\/\/|postgresql:\/\//i.test(message));
});

test('真实迁移文件：加载后按版本排序且覆盖方案全部表', async () => {
  const migrations = await loadMigrations(join(repoRoot, 'db', 'migrations'));
  assert.ok(migrations.length >= 1);
  const versions = migrations.map((m) => m.version);
  assert.deepEqual(
    versions,
    [...versions].sort((a, b) => a - b),
  );

  const { executor, state } = createFakeExecutor();
  const service = createStorageService({ executor, migrations });
  const result = await service.migrate();
  assert.equal(result.applied.length, migrations.length);
  const required = [
    'schema_migrations',
    'runtime_owners',
    'meetings',
    'meeting_instances',
    'events',
    'operation_receipts',
    'relay_checkpoints',
    'source_items',
    'conversations',
    'messages',
    'tool_calls',
  ];
  for (const table of required) assert.ok(state.tables.has(table), '缺少表: ' + table);
});

test('迁移 SQL 关键约束可被检索：UNIQUE(meeting_id,seq)、receipt 唯一键、role CHECK、bigint seq', async () => {
  const migrations = await loadMigrations(join(repoRoot, 'db', 'migrations'));
  const allSql = migrations.map((m) => m.sql).join('\n');
  assert.match(allSql, /events[\s\S]*?UNIQUE\s*\(\s*meeting_id\s*,\s*seq\s*\)/i);
  assert.match(allSql, /UNIQUE\s*\(\s*account_id\s*,\s*scope_id\s*,\s*source\s*,\s*operation_id\s*\)/i);
  assert.match(allSql, /UNIQUE\s*\(\s*account_id\s*,\s*platform\s*,\s*external_meeting_id\s*\)/i);
  assert.match(allSql, /CHECK\s*\(\s*role\s+IN\s*\(\s*'user'\s*,\s*'assistant'\s*,\s*'tool'\s*\)\s*\)/i);
  assert.match(allSql, /seq\s+BIGINT/i);
});
