import test from 'node:test';
import assert from 'node:assert/strict';
import { handleDurableCommand, COMMAND_TIMEOUT_MS } from '../packages/session/src/durable-command.mjs';
import { handleNativeEvents } from '../apps/feishu/native-events.mjs';
import { createPersistenceEngine, PersistenceError } from '../packages/session/src/persistence.mjs';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

// fake driver：与其余引擎测试相同契约，支持 gate 阻塞与确定拒绝。
function createFakeDriver() {
  const driver = {
    commits: [],
    receipts: new Map(),
    commitGates: new Map(),
    failNextCommits: 0,
    blockCommit(meetingId) {
      let opened = false;
      const waiters = [];
      driver.commitGates.set(meetingId, {
        wait: () => (opened ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve))),
        open() {
          opened = true;
          for (const resolve of waiters.splice(0)) resolve();
        },
      });
      return driver.commitGates.get(meetingId);
    },
    async commitBatch(batch) {
      const gate = driver.commitGates.get(batch.meetingId);
      if (gate) await gate.wait();
      if (driver.failNextCommits > 0) {
        driver.failNextCommits -= 1;
        driver.commits.push(batch);
        throw Object.assign(new Error('数据库确定拒绝'), { code: 'CHECK_VIOLATION' });
      }
      const results = batch.operations.map((operation) => {
        const result = { ok: true, seq: operation.seq };
        driver.receipts.set(operation.operationId, {
          operationId: operation.operationId,
          requestHash: operation.requestHash,
          expectedThroughSeq: batch.expectedThroughSeq,
          result,
        });
        return { operationId: operation.operationId, requestHash: operation.requestHash, result };
      });
      driver.commits.push(batch);
      return { results };
    },
    async lookupReceipt(key) {
      return driver.receipts.get(key.operationId) ?? null;
    },
  };
  return driver;
}

const limits = {
  reserveEvents: 0,
  reserveBytes: 0,
  maxDurableWaiters: 256,
  recoveryRetryMs: 5,
  batchMaxBytes: 1024 * 1024,
};

function createEngine(driver = createFakeDriver()) {
  return { driver, engine: createPersistenceEngine({ driver, limits }) };
}

// 4 个保存型端点各自的成功码与幂等身份前缀（方案 6.1 / 10-T5）。
const endpoints = [
  { name: '/api/question', status: 202, operationId: 'local.question:1', body: { accepted: true } },
  { name: '/api/context', status: 201, operationId: 'local.context:1', body: { saved: true } },
  { name: '/reset', status: 200, operationId: 'feishu.reset:1', body: { ok: true } },
  { name: '/join', status: 200, operationId: 'feishu.join:1', body: { ok: true } },
];

for (const endpoint of endpoints) {
  test(`${endpoint.name} 成功：等待 receipt 后返回端点原成功码并带 operationId`, async () => {
    const { driver, engine } = createEngine();
    const seen = [];
    const response = await handleDurableCommand({
      engine,
      body: {},
      status: endpoint.status,
      success: endpoint.body,
      execute: () => {
        seen.push('accepted');
        const submitted = engine.submit('m-1', {
          type: 'test.event',
          payload: { k: endpoint.name },
          operationId: endpoint.operationId,
        });
        return { ...submitted.receipt, meetingId: 'm-1' };
      },
    });
    assert.deepEqual(seen, ['accepted']);
    assert.equal(response.status, endpoint.status);
    assert.equal(response.payload.operationId, endpoint.operationId);
    assert.equal(response.payload.persisted, true);
    assert.equal(response.payload.code, undefined);
    // 成功码只在引擎 durable 证明 committed 之后返回：该操作确已进入一次 commitBatch
    assert.equal(
      driver.commits
        .flatMap((batch) => batch.operations)
        .some((operation) => operation.operationId === endpoint.operationId),
      true,
    );
    await engine.close();
  });

  test(`${endpoint.name} durable unknown：503 COMMIT_UNKNOWN 可重试且不返回成功码`, async () => {
    const { driver, engine } = createEngine();
    driver.blockCommit('m-1');
    const response = await handleDurableCommand({
      engine,
      body: {},
      status: endpoint.status,
      timeoutMs: 20,
      execute: () => {
        engine.submit('m-1', { type: 'test.event', payload: { k: endpoint.name }, operationId: endpoint.operationId });
        return { operationId: endpoint.operationId, meetingId: 'm-1' };
      },
    });
    assert.equal(response.status, 503);
    assert.equal(response.payload.code, 'COMMIT_UNKNOWN');
    assert.equal(response.payload.retryable, true);
    assert.equal(response.payload.operationId, endpoint.operationId);
    driver.commitGates.get('m-1').open();
    await engine.close();
  });

  test(`${endpoint.name} 引擎确定拒绝：503 携带错误码且 retryable=false`, async () => {
    const { engine } = createEngine();
    const response = await handleDurableCommand({
      engine,
      body: {},
      status: endpoint.status,
      execute: () => {
        throw new PersistenceError('LANE_CLOSED', '该会议写入通道已故障关闭', { retryable: false });
      },
    });
    assert.equal(response.status, 503);
    assert.equal(response.payload.code, 'LANE_CLOSED');
    assert.equal(response.payload.retryable, false);
    await engine.close();
  });

  test(`${endpoint.name} 旧 bindingGeneration：409 STALE_BINDING 且不执行任何副作用`, async () => {
    const { engine } = createEngine();
    let executed = false;
    const response = await handleDurableCommand({
      engine,
      body: { bindingGeneration: 3 },
      generation: 4,
      expectedGeneration: 4,
      status: endpoint.status,
      execute: () => {
        executed = true;
        return { operationId: endpoint.operationId };
      },
    });
    assert.equal(response.status, 409);
    assert.equal(response.payload.code, 'STALE_BINDING');
    assert.equal(response.payload.retryable, false);
    assert.equal(executed, false);
    await engine.close();
  });
}

test('无引擎时保持现行为：端点原成功码、persisted=false、不等待也不伪造 operationId', async () => {
  const response = await handleDurableCommand({
    engine: null,
    success: { saved: true },
    status: 201,
    execute: () => ({ operationId: 'ignored', event: { id: 'e-1' } }),
  });
  assert.equal(response.status, 201);
  assert.equal(response.payload.persisted, false);
  assert.equal(response.payload.operationId, 'ignored');
  assert.equal(response.payload.saved, true);
});

test('无引擎且操作未产生 receipt：成功码但 operationId 为空（零新增写入）', async () => {
  const response = await handleDurableCommand({
    engine: null,
    success: { ok: true },
    status: 200,
    execute: () => null,
  });
  assert.equal(response.status, 200);
  assert.equal(response.payload.operationId, null);
  assert.equal(response.payload.persisted, false);
});

test('命中幂等原 receipt：重复命令绑定原 operationId，不重新作用', async () => {
  const { driver, engine } = createEngine();
  const first = await handleDurableCommand({
    engine,
    body: {},
    status: 200,
    execute: () => {
      engine.submit('m-1', { type: 'test.event', payload: { n: 1 }, operationId: 'op-dup' });
      return { operationId: 'op-dup' };
    },
  });
  assert.equal(first.payload.persisted, true);
  const before = driver.commits
    .flatMap((batch) => batch.operations)
    .filter((operation) => operation.operationId === 'op-dup').length;
  const again = await handleDurableCommand({
    engine,
    body: {},
    status: 200,
    execute: () => {
      engine.submit('m-1', { type: 'test.event', payload: { n: 1 }, operationId: 'op-dup' });
      return { operationId: 'op-dup' };
    },
  });
  assert.equal(again.payload.operationId, 'op-dup');
  assert.equal(again.payload.persisted, true);
  assert.equal(
    driver.commits.flatMap((batch) => batch.operations).filter((operation) => operation.operationId === 'op-dup')
      .length,
    before,
  );
  await engine.close();
});

test('同一路径保留原成功码：/native-events 与保存型端点共用同一等待与映射', async () => {
  assert.equal(COMMAND_TIMEOUT_MS, 5000);
  const { driver, engine } = createEngine();
  driver.blockCommit('m-1');
  const submitted = engine.submit('m-1', { type: 'caption.batch', payload: { n: 1 }, operationId: 'env-1' });
  const captions = {
    verifyBatch: () => ({ captions: [] }),
    batchOf: () => null,
    acceptBatch: () => ({ receipt: submitted.receipt }),
  };
  const materials = { ingest: () => {} };
  const ack = await handleNativeEvents({
    body: { protocolVersion: 2, operationId: 'env-1', bindingGeneration: 1 },
    captions,
    materials,
    engine,
    getBindingGeneration: () => 1,
    timeoutMs: 20,
  });
  assert.equal(ack.status, 503);
  assert.equal(ack.payload.code, 'COMMIT_UNKNOWN');
  assert.equal(ack.payload.retryable, true);
  driver.commitGates.get('m-1').open();
  await engine.close();
});

test('脱敏：503/409 响应体不含 URL、凭据与原始 driver 文本', async () => {
  const { engine } = createEngine();
  const response = await handleDurableCommand({
    engine,
    body: {},
    status: 200,
    execute: () => {
      throw new PersistenceError('DRIVER_REJECTED', 'postgresql://user:leaky@db.example/nexus 连接被拒');
    },
  });
  assert.equal(response.status, 503);
  const serialized = JSON.stringify(response);
  assert.equal(serialized.includes('db.example'), false);
  assert.equal(serialized.includes('leaky'), false);
  await engine.close();
});
