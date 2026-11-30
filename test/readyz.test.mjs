import test from 'node:test';
import assert from 'node:assert/strict';
import { readinessResponse } from '../packages/session/src/readiness-status.mjs';
import { createLocalApp } from '../apps/local/app.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';
import { createPersistenceEngine } from '../packages/session/src/persistence.mjs';

// 8.4：/healthz 表达缓存存活，/readyz 表达存储就绪。无引擎=内存模式 ready；
// 有引擎时 lane 未知/关闭即 503，并附脱敏原因码，不做长查询、不阻塞事件循环。

test('无引擎（内存模式）：ready 且声明非持久投影', () => {
  assert.deepEqual(readinessResponse({ engine: null }), { status: 200, payload: { status: 'ready', mode: 'memory' } });
});

test('engine 未知 lane：503 LANE_UNKNOWN 且只列出会议编号', () => {
  const engine = { status: () => ({ lanes: { 'm-1': { state: 'unknown' }, 'm-2': { state: 'open' } } }) };
  const ready = readinessResponse({ engine });
  assert.equal(ready.status, 503);
  assert.deepEqual(ready.payload, { status: 'not_ready', code: 'LANE_UNKNOWN', meetings: ['m-1'] });
});

test('engine 故障关闭 lane：503 LANE_CLOSED；状态读取异常：503 STORAGE_STATUS_UNAVAILABLE', () => {
  const closed = readinessResponse({
    engine: { status: () => ({ lanes: { 'm-1': { state: 'closed', code: 'CHECK_VIOLATION' } } }) },
  });
  assert.equal(closed.status, 503);
  assert.equal(closed.payload.code, 'LANE_CLOSED');
  assert.equal(JSON.stringify(closed).includes('CHECK_VIOLATION'), false);
  const broken = readinessResponse({
    engine: {
      status: () => {
        throw new Error('postgresql://user:leaky@db.example/nexus');
      },
    },
  });
  assert.equal(broken.status, 503);
  assert.equal(broken.payload.code, 'STORAGE_STATUS_UNAVAILABLE');
  assert.equal(JSON.stringify(broken).includes('db.example'), false);
});

test('engine 全部 lane 正常：200 ready', () => {
  const ready = readinessResponse({ engine: { status: () => ({ lanes: { 'm-1': { state: 'open' } } }) } });
  assert.deepEqual(ready, { status: 200, payload: { status: 'ready', mode: 'postgres' } });
});

test('关停中：503 CLOSING', () => {
  assert.deepEqual(readinessResponse({ closing: true, engine: null }), {
    status: 503,
    payload: { status: 'not_ready', code: 'CLOSING' },
  });
});

function createFakeDriver() {
  let blocked = false;
  const waiters = [];
  return {
    attempts: 0,
    blockCommits() {
      blocked = true;
    },
    async commitBatch(batch) {
      this.attempts += 1;
      if (blocked) await new Promise((resolve, reject) => waiters.push({ resolve, reject }));
      return {
        results: batch.operations.map((operation) => ({
          operationId: operation.operationId,
          requestHash: operation.requestHash,
          result: { ok: true, seq: operation.seq },
        })),
      };
    },
    async lookupReceipt() {
      throw Object.assign(new Error('连接不可用'), { code: 'ECONNRESET' });
    },
    async loadMeeting() {
      return { committedThroughSeq: 0, events: [] };
    },
    // COMMIT 后连接丢失：驱动以 unknown 报告，引擎冻结该 lane 并保留原批次。
    loseConnection() {
      blocked = false;
      for (const waiter of waiters.splice(0))
        waiter.reject(Object.assign(new Error('连接在提交后丢失'), { unknown: true }));
    },
  };
}

async function setup(t, { persistence = null } = {}) {
  const app = createLocalApp({
    config: persistence
      ? { MEETING_MODEL_API_KEY: 'k', MEETING_MODEL_BASE_URL: 'https://model.example.com', VOLC_SPEECH_API_KEY: 's' }
      : {},
    mode: persistence ? 'live' : 'mock',
    services: createMockServices(),
    persistence,
    commandTimeoutMs: 40,
    drainTimeoutMs: 40,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close().catch(() => {}));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const get = (path) => fetch(base + path);
  return { app, base, get };
}

test('本地 /readyz：内存模式 200，引擎 lane 未知时 503', async (t) => {
  const memory = await setup(t);
  const memoryReady = await memory.get('/readyz');
  assert.equal(memoryReady.status, 200);
  assert.deepEqual(await memoryReady.json(), { status: 'ready', mode: 'memory' });

  const driver = createFakeDriver();
  const engine = createPersistenceEngine({
    driver,
    limits: {
      reserveEvents: 0,
      reserveBytes: 0,
      maxDurableWaiters: 256,
      recoveryRetryMs: 5,
      batchMaxBytes: 1024 * 1024,
    },
  });
  const wired = await setup(t, { persistence: engine });
  const healthy = await wired.get('/readyz');
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).mode, 'postgres');

  // 制造 unknown：提交挂起后连接丢失，引擎冻结该 lane（未知结果未清空前不得宣称 ready）
  driver.blockCommits();
  const meetingId = Object.keys(engine.status().lanes)[0];
  engine.submit(meetingId, { type: 'test.event', payload: { n: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  driver.loseConnection();
  const deadline = Date.now() + 2000;
  let ready = { status: 200, payload: { status: 'ready' } };
  while (Date.now() < deadline) {
    const response = await wired.get('/readyz');
    ready = { status: response.status, payload: await response.json() };
    if (ready.status === 503) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(ready.status, 503);
  assert.equal(ready.payload.code, 'LANE_UNKNOWN');
  assert.deepEqual(ready.payload.meetings, [meetingId]);
  await engine.close();
});
