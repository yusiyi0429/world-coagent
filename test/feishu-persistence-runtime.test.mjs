import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendBackgroundDiagnostic,
  createRuntimePersistence,
  startRuntimePersistence,
} from '../apps/feishu/persistence-runtime.mjs';

const appUrl = 'postgresql://app:secret@db.example:5432/nexus?sslmode=require';
const target = { NEXUS_POSTGRES_DATABASE: 'nexus', NEXUS_POSTGRES_SCHEMA: 'nexus_demo' };

test('backend 未设置：不创建引擎，现有内存模式行为完全不变', async () => {
  assert.deepEqual(await createRuntimePersistence({ config: {} }), { engine: null, accepted: false, code: null });
  assert.deepEqual(await createRuntimePersistence({ config: { NEXUS_STORAGE_BACKEND: '' } }), {
    engine: null,
    accepted: false,
    code: null,
  });
  const memory = await createRuntimePersistence({ config: { NEXUS_STORAGE_BACKEND: 'memory' } });
  assert.equal(memory.engine, null);
  assert.equal(memory.accepted, false);
  assert.equal(memory.code, null);
});

test('backend=postgres 且显式注入 driver：创建引擎并按调用方身份接纳', async () => {
  const committed = [];
  const driver = {
    async commitBatch(batch) {
      committed.push(batch.operations.map((operation) => operation.operationId));
      return {
        results: batch.operations.map((operation) => ({
          operationId: operation.operationId,
          requestHash: operation.requestHash,
          result: { ok: true },
        })),
      };
    },
    async lookupReceipt() {
      return null;
    },
  };
  const { engine, accepted, code } = await createRuntimePersistence({
    config: { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL: appUrl },
    driver,
  });
  assert.equal(code, null);
  assert.equal(accepted, true);
  const receipt = engine.submit('m-1', { type: 'test.event', payload: { n: 1 } });
  assert.equal((await engine.durable(receipt.receipt, { timeoutMs: 500 })).status, 'committed');
  assert.deepEqual(committed, [[receipt.receipt.operationId]]);
  await engine.close();
});

test('backend=postgres 缺 driver：明确失败 STORAGE_DRIVER_MISSING，不静默降级为内存', async () => {
  const assembly = await createRuntimePersistence({
    config: { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL: appUrl },
  });
  assert.equal(assembly.engine, null);
  assert.equal(assembly.accepted, false);
  assert.equal(assembly.code, 'STORAGE_DRIVER_MISSING');
});

test('backend=postgres 缺 URL：失败 STORAGE_NOT_CONFIGURED，不创建引擎', async () => {
  const assembly = await createRuntimePersistence({ config: { NEXUS_STORAGE_BACKEND: 'postgres' } });
  assert.equal(assembly.code, 'STORAGE_NOT_CONFIGURED');
  assert.equal(assembly.engine, null);
});

test('未知 backend 与占位 URL：回传稳定错误码且不回显 URL 明文', async () => {
  const backend = await createRuntimePersistence({ config: { NEXUS_STORAGE_BACKEND: 'sqlite' } });
  assert.equal(backend.code, 'STORAGE_BACKEND_INVALID');
  const placeholder = await createRuntimePersistence({
    config: { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL: '<set-in-deployment>' },
  });
  assert.equal(placeholder.code, 'STORAGE_URL_INVALID');
  assert.equal(JSON.stringify(placeholder).includes('set-in-deployment'), false);
});

test('secret-file 来源可用且不回显路径', async () => {
  const fromFile = await createRuntimePersistence({
    config: { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL_FILE: '/run/secrets/app-url' },
    driver: {
      async commitBatch() {
        return { results: [] };
      },
      async lookupReceipt() {
        return null;
      },
    },
    readFile: () => appUrl + '\n',
  });
  assert.equal(fromFile.accepted, true);
  assert.ok(fromFile.engine);
  fromFile.engine.close();
  const unreadable = await createRuntimePersistence({
    config: { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL_FILE: '/run/secrets/missing' },
    readFile: () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  });
  assert.equal(unreadable.code, 'STORAGE_SECRET_UNREADABLE');
});

test('startRuntimePersistence：失败写结构化日志并以非零码退出，成功返回引擎', async () => {
  const lines = [];
  const exits = [];
  const engine = await startRuntimePersistence({
    config: { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL: appUrl },
    driver: {
      async commitBatch() {
        return { results: [] };
      },
      async lookupReceipt() {
        return null;
      },
    },
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
  });
  assert.ok(engine);
  assert.deepEqual(lines, []);
  assert.deepEqual(exits, []);
  engine.close();

  const failed = await startRuntimePersistence({
    config: { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL: appUrl },
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
  });
  assert.equal(failed, null);
  assert.deepEqual(JSON.parse(lines[0]), { type: 'storage.failed', code: 'STORAGE_DRIVER_MISSING' });
  assert.deepEqual(exits, [1]);
});

test('未配置 backend 时 startRuntimePersistence 不退出且返回 null（现有行为）', async () => {
  const exits = [];
  const engine = await startRuntimePersistence({ config: {}, log: () => {}, exit: (code) => exits.push(code) });
  assert.equal(engine, null);
  assert.deepEqual(exits, []);
});

test('driverModule 提供 createDriver：按注入点创建引擎并传入脱敏外的运行时配置', async () => {
  const driver = {
    async preflight() {
      return { database: 'nexus', schema: 'nexus_demo', tls: true, role: 'app' };
    },
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
  };
  const loaded = [];
  const factoryOptions = [];
  const config = {
    NEXUS_STORAGE_BACKEND: 'postgres',
    POSTGRES_APP_URL: appUrl,
    NEXUS_ACCOUNT_ID: 'demo-account',
    NEXUS_OWNER_ID: 'demo-owner',
    NEXUS_OWNER_EPOCH: '7',
  };
  const assembly = await createRuntimePersistence({
    config,
    driverModule: 'deploy-pg-driver',
    importModule: async (specifier) => {
      loaded.push(specifier);
      return {
        createDriver: (options) => {
          factoryOptions.push(options);
          return driver;
        },
      };
    },
  });
  assert.deepEqual(loaded, ['deploy-pg-driver']);
  assert.deepEqual(factoryOptions, [
    { connectionString: appUrl, accountId: 'demo-account', ownerId: 'demo-owner', ownerEpoch: 7 },
  ]);
  assert.equal(assembly.accepted, true);
  assert.equal(assembly.code, null);
  await assembly.engine.close();
});

test('driverModule 加载失败或无 createDriver 导出：STORAGE_DRIVER_INVALID，不泄漏模块路径与驱动原文', async () => {
  const config = {
    NEXUS_STORAGE_BACKEND: 'postgres',
    POSTGRES_APP_URL: appUrl,
    ...target,
    NEXUS_STORAGE_DRIVER_MODULE: '/run/secrets/pg-driver.mjs',
    NEXUS_OWNER_ID: 'owner',
    NEXUS_OWNER_EPOCH: '1',
  };
  const missing = await createRuntimePersistence({ config, importModule: async () => ({ default: {} }) });
  assert.equal(missing.code, 'STORAGE_DRIVER_INVALID');
  assert.equal(JSON.stringify(missing).includes('pg-driver'), false);
  const unloadable = await createRuntimePersistence({
    config,
    importModule: async () => {
      throw new Error('Cannot find module /run/secrets/pg-driver.mjs');
    },
  });
  assert.equal(unloadable.code, 'STORAGE_DRIVER_INVALID');
  assert.equal(JSON.stringify(unloadable).includes('Cannot find module'), false);
  // 未配置 backend 时不触碰驱动模块
  let called = false;
  const skipped = await createRuntimePersistence({
    config: { ...target, NEXUS_STORAGE_DRIVER_MODULE: '/run/secrets/pg-driver.mjs' },
    importModule: async () => {
      called = true;
      return {};
    },
  });
  assert.equal(skipped.code, null);
  assert.equal(called, false);
});

test('startRuntimePersistence 默认使用配置中的 driverModule，不被空字符串遮蔽', async () => {
  const loaded = [];
  const driver = {
    async preflight() {
      return { database: 'nexus', schema: 'nexus_demo', tls: true, role: 'app' };
    },
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
  };
  const engine = await startRuntimePersistence({
    config: {
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: appUrl,
      ...target,
      NEXUS_STORAGE_DRIVER_MODULE: 'builtin-driver',
      NEXUS_OWNER_ID: 'owner',
      NEXUS_OWNER_EPOCH: '1',
    },
    importModule: async (specifier) => {
      loaded.push(specifier);
      return { createDriver: () => driver };
    },
  });
  assert.deepEqual(loaded, ['builtin-driver']);
  assert.ok(engine);
  await engine.close();
});

test('postgres 驱动在引擎创建前强制完成批准目标预检', async () => {
  const calls = [];
  const driver = {
    preflight: async (input) => {
      calls.push(input);
      return { database: input.database, schema: input.schema, tls: true, role: 'app' };
    },
    commitBatch: async () => ({ results: [] }),
    lookupReceipt: async () => null,
  };
  const config = {
    NEXUS_STORAGE_BACKEND: 'postgres',
    POSTGRES_APP_URL: appUrl,
    ...target,
    NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
    NEXUS_ACCOUNT_ID: 'acct',
    NEXUS_OWNER_ID: 'owner',
    NEXUS_OWNER_EPOCH: '1',
    NEXUS_POSTGRES_DATABASE: 'nexus',
    NEXUS_POSTGRES_SCHEMA: 'nexus_demo',
  };
  const assembly = await createRuntimePersistence({
    config,
    importModule: async () => ({ createDriver: () => driver }),
  });
  assert.deepEqual(calls, [{ database: 'nexus', schema: 'nexus_demo' }]);
  assert.ok(assembly.engine);
  await assembly.engine.close();
});

test('postgres 目标缺失或驱动无 preflight 时拒绝装配', async () => {
  const base = {
    NEXUS_STORAGE_BACKEND: 'postgres',
    POSTGRES_APP_URL: appUrl,
    NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
    NEXUS_ACCOUNT_ID: 'acct',
    NEXUS_OWNER_ID: 'owner',
    NEXUS_OWNER_EPOCH: '1',
  };
  const driver = { commitBatch: async () => ({ results: [] }), lookupReceipt: async () => null };
  assert.equal(
    (await createRuntimePersistence({ config: base, importModule: async () => ({ createDriver: () => driver }) })).code,
    'STORAGE_TARGET_INVALID',
  );
  assert.equal(
    (
      await createRuntimePersistence({
        config: { ...base, NEXUS_POSTGRES_DATABASE: 'nexus', NEXUS_POSTGRES_SCHEMA: 'demo' },
        importModule: async () => ({ createDriver: () => driver }),
      })
    ).code,
    'STORAGE_PREFLIGHT_FAILED',
  );
});

test('postgres owner fence 缺失或非法时拒绝装配', async () => {
  const base = {
    NEXUS_STORAGE_BACKEND: 'postgres',
    POSTGRES_APP_URL: appUrl,
    ...target,
    NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
  };
  const imported = async () => ({
    createDriver: () => ({ commitBatch: async () => ({ results: [] }), lookupReceipt: async () => null }),
  });
  assert.equal(
    (await createRuntimePersistence({ config: { ...base, NEXUS_ACCOUNT_ID: 'acct' }, importModule: imported })).code,
    'STORAGE_OWNER_INVALID',
  );
  assert.equal(
    (
      await createRuntimePersistence({
        config: { ...base, NEXUS_ACCOUNT_ID: 'acct', NEXUS_OWNER_ID: 'owner', NEXUS_OWNER_EPOCH: 'unsafe' },
        importModule: imported,
      })
    ).code,
    'STORAGE_OWNER_INVALID',
  );
});

test('非法 owner lease 配置在启动阶段 fail-closed', async () => {
  let closed = 0;
  const lines = [];
  const exits = [];
  const driver = {
    async preflight() {},
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
    async renewOwner() {},
    async close() {
      closed++;
    },
  };
  const engine = await startRuntimePersistence({
    config: {
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: appUrl,
      ...target,
      NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
      NEXUS_ACCOUNT_ID: 'acct',
      NEXUS_OWNER_ID: 'owner',
      NEXUS_OWNER_EPOCH: '1',
      NEXUS_OWNER_LEASE_SECONDS: 'NaN',
    },
    importModule: async () => ({ createDriver: () => driver }),
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
  });
  assert.equal(engine, null);
  assert.equal(closed, 0);
  assert.deepEqual(JSON.parse(lines[0]), { type: 'storage.failed', code: 'STORAGE_OWNER_LEASE_INVALID' });
  assert.deepEqual(exits, [1]);
});

test('owner lease 超过数据库端上限时在启动阶段拒绝', async () => {
  const lines = [];
  const exits = [];
  const driver = {
    async preflight() {},
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
    async renewOwner() {},
    async close() {},
  };
  assert.equal(
    await startRuntimePersistence({
      config: {
        NEXUS_STORAGE_BACKEND: 'postgres',
        POSTGRES_APP_URL: appUrl,
        ...target,
        NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
        NEXUS_ACCOUNT_ID: 'acct',
        NEXUS_OWNER_ID: 'owner',
        NEXUS_OWNER_EPOCH: '1',
        NEXUS_OWNER_LEASE_SECONDS: '301',
      },
      importModule: async () => ({ createDriver: () => driver }),
      log: (line) => lines.push(line),
      exit: (code) => exits.push(code),
    }),
    null,
  );
  assert.equal(JSON.parse(lines[0]).code, 'STORAGE_OWNER_LEASE_INVALID');
  assert.deepEqual(exits, [1]);
});

test('owner lease 启动时先同步续约，成功后才返回引擎并启动周期续约', async () => {
  const timers = [];
  const leases = [];
  const exits = [];
  const driver = {
    async preflight() {},
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
    async renewOwner(value) {
      leases.push(value);
    },
    async close() {},
  };
  const engine = await startRuntimePersistence({
    config: {
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: appUrl,
      ...target,
      NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
      NEXUS_ACCOUNT_ID: 'acct',
      NEXUS_OWNER_ID: 'owner',
      NEXUS_OWNER_EPOCH: '1',
      NEXUS_OWNER_LEASE_SECONDS: '30',
    },
    importModule: async () => ({ createDriver: () => driver }),
    exit: (code) => exits.push(code),
    setIntervalFn: (fn, ms) => {
      timers.push({ fn, ms });
      return 7;
    },
    clearIntervalFn: () => {},
  });
  assert.deepEqual(leases, [{ leaseSeconds: 30 }]);
  await timers[0].fn();
  assert.deepEqual(leases, [{ leaseSeconds: 30 }, { leaseSeconds: 30 }]);
  assert.deepEqual(exits, []);
  await engine.close();
});

test('owner lease 启动续约失败时不返回可接纳引擎且 fail-closed 退出', async () => {
  const lines = [];
  const exits = [];
  let closed = 0;
  const driver = {
    async preflight() {},
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
    async renewOwner() {
      throw Object.assign(new Error('expired'), { code: 'OWNER_FENCE_LOST' });
    },
    async close() {
      closed++;
    },
  };
  const engine = await startRuntimePersistence({
    config: {
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: appUrl,
      ...target,
      NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
      NEXUS_ACCOUNT_ID: 'acct',
      NEXUS_OWNER_ID: 'owner',
      NEXUS_OWNER_EPOCH: '1',
      NEXUS_OWNER_LEASE_SECONDS: '30',
    },
    importModule: async () => ({ createDriver: () => driver }),
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
    setIntervalFn: () => {
      throw new Error('启动续约失败后不得安装 timer');
    },
    clearIntervalFn: () => {},
  });
  assert.equal(engine, null);
  assert.equal(closed, 1);
  assert.deepEqual(JSON.parse(lines[0]), { type: 'storage.failed', code: 'OWNER_FENCE_LOST' });
  assert.deepEqual(exits, [1]);
});

test('owner lease 正常关闭时清理定时器并关闭数据库驱动', async () => {
  const cleared = [];
  let closed = 0;
  const driver = {
    async preflight() {},
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
    async renewOwner() {},
    async close() {
      closed++;
    },
  };
  const engine = await startRuntimePersistence({
    config: {
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: appUrl,
      ...target,
      NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
      NEXUS_ACCOUNT_ID: 'acct',
      NEXUS_OWNER_ID: 'owner',
      NEXUS_OWNER_EPOCH: '1',
      NEXUS_OWNER_LEASE_SECONDS: '30',
    },
    importModule: async () => ({ createDriver: () => driver }),
    setIntervalFn: () => 42,
    clearIntervalFn: (id) => cleared.push(id),
  });
  await engine.close();
  assert.deepEqual(cleared, [42]);
  assert.equal(closed, 1);
});

test('owner lease 周期续约失败时关闭引擎并 fail-closed 退出', async () => {
  const timers = [];
  const lines = [];
  const exits = [];
  let renewed = 0;
  let closed = 0;
  const driver = {
    async preflight() {},
    async commitBatch() {
      return { results: [] };
    },
    async lookupReceipt() {
      return null;
    },
    async renewOwner() {
      renewed++;
      if (renewed > 1) throw Object.assign(new Error('expired'), { code: 'OWNER_FENCE_LOST' });
    },
    async close() {
      closed++;
    },
  };
  const engine = await startRuntimePersistence({
    config: {
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: appUrl,
      ...target,
      NEXUS_STORAGE_DRIVER_MODULE: 'builtin',
      NEXUS_ACCOUNT_ID: 'acct',
      NEXUS_OWNER_ID: 'owner',
      NEXUS_OWNER_EPOCH: '1',
      NEXUS_OWNER_LEASE_SECONDS: '30',
    },
    importModule: async () => ({ createDriver: () => driver }),
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
    setIntervalFn: (fn, ms) => {
      timers.push({ fn, ms });
      return 1;
    },
    clearIntervalFn: () => {},
  });
  assert.equal(timers[0].ms, 10000);
  await timers[0].fn();
  assert.equal(renewed, 2);
  assert.equal(closed, 1);
  assert.deepEqual(JSON.parse(lines[0]), { type: 'storage.failed', code: 'OWNER_FENCE_LOST' });
  assert.deepEqual(exits, [1]);
  await engine.close();
});

test('driverModule 失败经 startRuntimePersistence 记结构化日志并非零退出', async () => {
  const lines = [];
  const exits = [];
  const engine = await startRuntimePersistence({
    config: {
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: appUrl,
      NEXUS_OWNER_ID: 'owner',
      NEXUS_OWNER_EPOCH: '1',
    },
    driverModule: 'deploy-pg-driver',
    importModule: async () => {
      throw Object.assign(new Error('连接失败 postgresql://user:leaky@db.example'), { code: 'ECONNREFUSED' });
    },
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
  });
  assert.equal(engine, null);
  assert.deepEqual(JSON.parse(lines[0]), { type: 'storage.failed', code: 'STORAGE_DRIVER_INVALID' });
  assert.deepEqual(exits, [1]);
  assert.equal(lines[0].includes('leaky'), false);
});

test('后台任务失败后遇到已关闭的持久化通道，回退到结构化日志', async () => {
  const lines = [];
  const session = {
    append() {
      throw Object.assign(new Error('internal storage details'), { code: 'LANE_CLOSED' });
    },
  };
  const type = 'fastslow.briefing.anticipate_failed';
  await Promise.reject(new Error('model failure')).catch(() =>
    appendBackgroundDiagnostic({
      session,
      type,
      payload: { code: 'ANTICIPATE_FAILED' },
      log: (line) => lines.push(JSON.parse(line)),
    }),
  );
  assert.deepEqual(lines, [{ type, code: 'ANTICIPATE_FAILED', storageCode: 'LANE_CLOSED' }]);
});
