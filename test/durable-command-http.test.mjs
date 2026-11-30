import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalApp } from '../apps/local/app.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';
import { createPersistenceEngine } from '../packages/session/src/persistence.mjs';

// HTTP 边界验收（方案 6.1）：保存型端点的 202/201/200 成功、durable unknown 503、确定拒绝 503、
// 旧世代 409，都必须在真实 HTTP 响应上看得到。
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
    async loadMeeting() {
      return { committedThroughSeq: 0, events: [] };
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
const liveConfig = {
  MEETING_MODEL_API_KEY: 'test-key',
  MEETING_MODEL_BASE_URL: 'https://model.example.com',
  VOLC_SPEECH_API_KEY: 'test-speech',
};

// 每个确保独立监听的 app 都在测试结束时统一关闭：同一测试里多个 app 各自用 t.after
// 会先关掉前面已启动的实例，导致后续 fetch 连不上。
const openApps = new Set();
async function setup(t, { persistence = null } = {}) {
  const app = createLocalApp({
    config: persistence ? liveConfig : {},
    mode: persistence ? 'live' : 'mock',
    services: createMockServices(),
    persistence,
    commandTimeoutMs: 40,
    drainTimeoutMs: 40,
  });
  openApps.add(app);
  if (t && !t.__cleanupReady) {
    t.__cleanupReady = true;
    t.after(async () => {
      for (const opened of openApps) await opened.close().catch(() => {});
      openApps.clear();
    });
  }
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (path, body) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { app, base, post };
}

function wired() {
  const driver = createFakeDriver();
  return { driver, engine: createPersistenceEngine({ driver, limits }) };
}

test('/api/context 201 等待 receipt 并带稳定 operationId；重复提交绑定原 receipt', async (t) => {
  const { driver, engine } = wired();
  const { post, app } = await setup(t, { persistence: engine });
  const first = await post('/api/context', { text: '之前讨论的独特内容' });
  assert.equal(first.status, 201);
  const body = await first.json();
  assert.equal(body.saved, true);
  assert.equal(body.persisted, true);
  assert.ok(body.operationId);
  const sent = driver.commits
    .flatMap((batch) => batch.operations)
    .filter((operation) => operation.operationId === body.operationId);
  assert.equal(sent.length, 1);
  const again = await post('/api/context', { text: '之前讨论的独特内容', bindingGeneration: undefined });
  assert.equal(again.status, 201);
  assert.notEqual((await again.json()).operationId, body.operationId);
});

test('/api/context durable unknown：503 COMMIT_UNKNOWN 可重试，不返回 201', async (t) => {
  const { driver, engine } = wired();
  const { post, app } = await setup(t, { persistence: engine });
  const meetingId = Object.keys(engine.status().lanes)[0];
  driver.blockCommit(meetingId);
  const response = await post('/api/context', { text: '阻塞中的写入' });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'COMMIT_UNKNOWN');
  assert.equal(body.retryable, true);
  assert.ok(body.operationId);
  driver.commitGates.get(meetingId).open();
});

test('/api/context 引擎确定拒绝：503 携带错误码且 retryable=false', async (t) => {
  const { driver, engine } = wired();
  const { post, app } = await setup(t, { persistence: engine });
  driver.failNextCommits = 1;
  const response = await post('/api/context', { text: '会被数据库拒绝的写入' });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'CHECK_VIOLATION');
  assert.equal(body.retryable, false);
});

test('/api/context 旧世代：409 STALE_BINDING 且不追加投影', async (t) => {
  const { engine } = wired();
  const { post, app } = await setup(t, { persistence: engine });
  const before = app.store.events(Object.keys(engine.status().lanes)[0]).length;
  const response = await post('/api/context', { text: '不该被接纳', bindingGeneration: 99 });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { code: 'STALE_BINDING', retryable: false });
  assert.equal(app.store.events(Object.keys(engine.status().lanes)[0]).length, before);
});

test('/api/question 202 等待 receipt；durable unknown 与确定拒绝各自 503', async (t) => {
  const { engine } = wired();
  const { post } = await setup(t, { persistence: engine });
  const accepted = await post('/api/question', { text: '测试接口何时交付？' });
  assert.equal(accepted.status, 202);
  const body = await accepted.json();
  assert.equal(body.accepted, true);
  assert.equal(body.persisted, true);
  assert.ok(body.operationId);

  // 每个场景独立 app 与 driver：阻塞/拒绝只作用于该实例的 lane，不串扰。
  const blocked = wired();
  const { post: blockedPost } = await setup(t, { persistence: blocked.engine });
  const blockedMeeting = Object.keys(blocked.engine.status().lanes)[0];
  blocked.driver.blockCommit(blockedMeeting);
  const unknown = await blockedPost('/api/question', { text: '测试接口何时交付？' });
  assert.equal(unknown.status, 503);
  assert.equal((await unknown.json()).code, 'COMMIT_UNKNOWN');
  blocked.driver.commitGates.get(blockedMeeting).open();

  const failing = wired();
  const { post: failingPost } = await setup(t, { persistence: failing.engine });
  failing.driver.failNextCommits = 1;
  const rejected = await failingPost('/api/question', { text: '测试接口何时交付？' });
  assert.equal(rejected.status, 503);
  const rejectedBody = await rejected.json();
  // 上一次接纳把该 lane 故障关闭后，后续保存型命令以 LANE_CLOSED 明确拒绝，不伪装成 202。
  assert.equal(rejectedBody.code, 'LANE_CLOSED');
  assert.equal(rejectedBody.retryable, false);
});

test('/api/question 旧世代：409 后忙标记复位，后续问题仍可受理', async (t) => {
  const { engine } = wired();
  const { post } = await setup(t, { persistence: engine });
  const stale = await post('/api/question', { text: '旧世代问题', bindingGeneration: 99 });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { code: 'STALE_BINDING', retryable: false });
  // execute 未执行，忙碌标记必须撤回：否则后续问题会被 ANSWER_BUSY 永久挡住
  const next = await post('/api/question', { text: '新世代问题' });
  assert.equal(next.status, 202);
  assert.equal((await next.json()).persisted, true);
});

test('/api/reset 200 等待 receipt，并在响应中给出该 reset 的 operationId', async (t) => {
  const { driver, engine } = wired();
  const { post, app } = await setup(t, { persistence: engine });
  await post('/api/context', { text: 'reset 前的上下文' });
  const response = await post('/api/reset', {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual({ persisted: body.persisted }, { persisted: true });
  assert.equal(body.persisted, true);
  assert.ok(body.operationId);
  const committed = driver.commits.flatMap((batch) => batch.operations).map((operation) => operation.event.type);
  assert.ok(committed.includes('context.reset'));
});

test('无引擎（内存模式）保持现行为：成功码照旧、persisted=false、不等待', async (t) => {
  const { post } = await setup(t);
  const context = await post('/api/context', { text: '离线上下文' });
  assert.equal(context.status, 201);
  const contextBody = await context.json();
  assert.equal(contextBody.saved, true);
  assert.equal(contextBody.persisted, false);
  assert.equal(contextBody.operationId, null);
  assert.equal((await post('/api/reset', {})).status, 200);
  assert.equal((await post('/api/question', { text: '测试接口何时交付？' })).status, 202);
});
