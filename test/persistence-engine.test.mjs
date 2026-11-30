import test from 'node:test';
import assert from 'node:assert/strict';
import { createPersistenceEngine } from '../packages/session/src/persistence.mjs';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

// 手动 gate：测试用它模拟驱动阻塞与恢复时刻。
function createGate() {
  let opened = false;
  const waiters = [];
  return {
    wait() {
      return opened ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve));
    },
    open() {
      opened = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
  };
}

// fake driver：记录 commit 请求，可注入按 meeting 阻塞的 gate、unknown、确定拒绝与回执覆盖。
// 阻塞按 meeting 隔离，用于验证 lane 独立性。
function createFakeDriver() {
  const driver = {
    commits: [],
    receipts: new Map(),
    commitGates: new Map(),
    lookupGate: null,
    lookupMisses: 0,
    lookupOverride: null,
    loadMeetingResult: null,
    failNextCommits: 0,
    unknownNextCommits: 0,
    blockCommit(meetingId) {
      const gate = createGate();
      driver.commitGates.set(meetingId, gate);
      return gate;
    },
    async commitBatch(batch) {
      const commitGate = driver.commitGates.get(batch.meetingId);
      if (commitGate) await commitGate.wait();
      if (driver.failNextCommits > 0) {
        driver.failNextCommits -= 1;
        driver.commits.push(batch);
        const error = new Error('数据库确定拒绝');
        error.code = 'CHECK_VIOLATION';
        throw error;
      }
      const ackLost = driver.unknownNextCommits > 0;
      if (ackLost) driver.unknownNextCommits -= 1;
      const results = [];
      for (const operation of batch.operations) {
        const existing = driver.receipts.get(operation.operationId);
        if (existing) {
          if (existing.requestHash !== operation.requestHash) {
            const error = new Error('幂等冲突');
            error.code = 'IDEMPOTENCY_CONFLICT';
            throw error;
          }
          results.push({
            operationId: operation.operationId,
            requestHash: operation.requestHash,
            result: existing.result,
          });
          continue;
        }
        const result = { ok: true, seq: operation.seq };
        driver.receipts.set(operation.operationId, {
          operationId: operation.operationId,
          requestHash: operation.requestHash,
          expectedThroughSeq: batch.expectedThroughSeq,
          result,
        });
        results.push({ operationId: operation.operationId, requestHash: operation.requestHash, result });
      }
      driver.commits.push(batch);
      if (ackLost) {
        const error = new Error('提交后连接丢失');
        error.unknown = true;
        throw error;
      }
      return { results };
    },
    async lookupReceipt(key) {
      if (driver.lookupGate) await driver.lookupGate.wait();
      if (driver.lookupOverride) return driver.lookupOverride(key);
      if (driver.lookupMisses > 0) {
        driver.lookupMisses -= 1;
        return null;
      }
      return driver.receipts.get(key.operationId) ?? null;
    },
    async loadMeeting() {
      if (driver.loadMeetingResult) return driver.loadMeetingResult;
      throw new Error('T3 引擎不调用 loadMeeting');
    },
    async readEvents() {
      return { events: [], nextPage: null };
    },
  };
  return driver;
}

function smallLimits(overrides = {}) {
  return {
    globalMaxEvents: 1000,
    globalMaxBytes: 10 * 1024 * 1024,
    meetingMaxEvents: 1000,
    meetingMaxBytes: 10 * 1024 * 1024,
    batchMaxEvents: 128,
    batchMaxBytes: 1024 * 1024,
    reserveEvents: 0,
    reserveBytes: 0,
    maxDurableWaiters: 256,
    recoveryRetryMs: 5,
    ...overrides,
  };
}

test('容量拒绝是原子边界：单会条数与全局条数，拒绝后状态零变更', async () => {
  const driver = createFakeDriver();
  driver.blockCommit('m1');
  driver.blockCommit('m2');
  const engine = createPersistenceEngine({
    driver,
    limits: smallLimits({ meetingMaxEvents: 2, globalMaxEvents: 3 }),
    clock: () => 1000,
  });
  engine.submit('m1', { type: 'test.event', payload: { text: 'a' } });
  engine.submit('m1', { type: 'test.event', payload: { text: 'b' } });
  assert.equal(engine.status().lanes.m1.acceptedThroughSeq, 2);
  const before = engine.status();
  assert.throws(
    () => engine.submit('m1', { type: 'test.event', payload: { text: 'c' } }),
    (error) => error.code === 'QUEUE_FULL' && error.retryable === true,
  );
  assert.deepEqual(engine.status(), before);
  engine.submit('m2', { type: 'test.event', payload: { text: 'd' } });
  const beforeGlobal = engine.status();
  assert.throws(
    () => engine.submit('m2', { type: 'test.event', payload: { text: 'e' } }),
    (error) => error.code === 'QUEUE_FULL',
  );
  assert.deepEqual(engine.status(), beforeGlobal);
  assert.equal(engine.status().global.queuedCount, 3);
  for (const meetingId of ['m1', 'm2']) driver.commitGates.get(meetingId).open();
  await tick(10);
  assert.equal(engine.status().global.queuedCount, 0);
});

test('终态控制预留只允许终态事件占用，耗尽后终态同样被拒', () => {
  const driver = createFakeDriver();
  driver.commitGate = createGate();
  const engine = createPersistenceEngine({ driver, limits: smallLimits({ globalMaxEvents: 3, reserveEvents: 1 }) });
  engine.submit('m1', { type: 'transcript.entry', payload: {} });
  engine.submit('m1', { type: 'transcript.entry', payload: {} });
  const before = engine.status();
  assert.throws(
    () => engine.submit('m1', { type: 'transcript.entry', payload: {} }),
    (error) => error.code === 'CONTROL_RESERVE_EXHAUSTED',
  );
  assert.deepEqual(engine.status(), before);
  const terminal = engine.submit('m1', { type: 'meeting.stopped', payload: {}, terminal: true });
  assert.ok(terminal.receipt.operationId);
  assert.throws(
    () => engine.submit('m1', { type: 'meeting.stopped', payload: {}, terminal: true }),
    (error) => error.code === 'QUEUE_FULL',
  );
});

test('字节预算按结构估算计费并在边界值拒绝，超大批次负载直接拒绝', () => {
  const driver = createFakeDriver();
  driver.commitGate = createGate();
  const engine = createPersistenceEngine({ driver, limits: smallLimits({ meetingMaxBytes: 220 }) });
  engine.submit('m1', { type: 'test.event', payload: { text: 'a'.repeat(50) } });
  const firstBytes = engine.status().global.queuedBytes;
  const overhead = firstBytes - 50;
  const exactFit = 220 - firstBytes - overhead;
  engine.submit('m1', { type: 'test.event', payload: { text: 'b'.repeat(exactFit) } });
  assert.equal(engine.status().global.queuedBytes, 220);
  const before = engine.status();
  assert.throws(
    () => engine.submit('m1', { type: 'test.event', payload: { text: 'c'.repeat(exactFit + 1) } }),
    (error) => error.code === 'QUEUE_BYTES_FULL',
  );
  assert.deepEqual(engine.status(), before);
  assert.throws(
    () => engine.submit('m1', { type: 'test.event', payload: { text: 'x'.repeat(1048577) } }),
    (error) => error.code === 'PAYLOAD_TOO_LARGE',
  );
});

test('驱动阻塞时 submit 与 status 不等待，超时只取消等待不取消共享写', async () => {
  const driver = createFakeDriver();
  driver.blockCommit('m1');
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const startedAt = Date.now();
  const receipts = [1, 2, 3].map((n) => engine.submit('m1', { type: 'test.event', payload: { n } }).receipt);
  const snapshot = engine.status();
  assert.ok(Date.now() - startedAt < 50);
  assert.equal(snapshot.global.queuedCount, 3);
  assert.equal(snapshot.lanes.m1.state, 'open');
  assert.equal(snapshot.lanes.m1.committedThroughSeq, 0);
  assert.deepEqual(await engine.durable(receipts[0], { timeoutMs: 30 }), {
    status: 'unknown',
    operationId: receipts[0].operationId,
    retryable: true,
  });
  assert.equal(snapshot.global.queuedCount, 3);
  driver.commitGates.get('m1').open();
  assert.deepEqual(await engine.durable(receipts[0], { timeoutMs: 1000 }), {
    status: 'committed',
    result: { ok: true, seq: 1 },
  });
  await tick(10);
  assert.equal(engine.status().global.queuedCount, 0);
});

test('COMMIT 成功但 ACK 丢失时经 lookupReceipt 恢复 committed', async () => {
  const driver = createFakeDriver();
  driver.unknownNextCommits = 1;
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const { receipt } = engine.submit('m1', { type: 'test.event', payload: { text: 'x' } });
  const outcome = await engine.durable(receipt, { timeoutMs: 1000 });
  assert.equal(outcome.status, 'committed');
  assert.equal(engine.status().lanes.m1.committedThroughSeq, 1);
  assert.equal(engine.status().lanes.m1.state, 'open');
  assert.equal(driver.commits.length, 1);
});

test('unknown 冻结 lane 且不跳过缺口：恢复后按原顺序完整续传', async () => {
  const driver = createFakeDriver();
  driver.unknownNextCommits = 1;
  driver.lookupGate = createGate();
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  engine.submit('m1', { type: 'test.event', payload: { n: 1 } });
  engine.submit('m1', { type: 'test.event', payload: { n: 2 } });
  engine.submit('m1', { type: 'test.event', payload: { n: 3 } });
  await tick(10);
  const frozen = engine.status();
  assert.equal(frozen.lanes.m1.state, 'unknown');
  assert.equal(frozen.lanes.m1.committedThroughSeq, 0);
  assert.ok(frozen.degraded.includes('lane_unknown:m1'));
  assert.equal(driver.commits.length, 1);
  engine.submit('m1', { type: 'test.event', payload: { n: 4 } });
  assert.equal(engine.status().global.queuedCount, 4);
  assert.equal(driver.commits.length, 1);
  driver.lookupGate.open();
  await tick(20);
  const recovered = engine.status();
  assert.equal(recovered.lanes.m1.state, 'open');
  assert.equal(recovered.lanes.m1.committedThroughSeq, 4);
  assert.equal(recovered.degraded, false);
  assert.deepEqual(
    driver.commits.map((batch) => batch.operations.map((operation) => operation.seq)),
    [[1], [2, 3, 4]],
  );
});

test('回执查无时用相同不可变批次重试，重复 receipt 同 hash 返回原结果', async () => {
  const driver = createFakeDriver();
  driver.unknownNextCommits = 1;
  driver.lookupMisses = 1;
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const { receipt } = engine.submit('m1', { type: 'test.event', payload: { n: 1 } });
  await tick(30);
  assert.equal(driver.commits.length, 2);
  assert.equal(driver.commits[0].operations[0].operationId, driver.commits[1].operations[0].operationId);
  assert.equal(driver.commits[0].operations[0].requestHash, driver.commits[1].operations[0].requestHash);
  const outcome = await engine.durable(receipt, { timeoutMs: 500 });
  assert.equal(outcome.status, 'committed');
  assert.deepEqual(outcome.result, { ok: true, seq: 1 });
});

test('查无回执后计时器到期自动重发原批次，不等后续 submit 触发 pump', async () => {
  const driver = createFakeDriver();
  driver.unknownNextCommits = 1;
  // lookup 在 commit 的 finally 之后再返回「查无回执」：确保不是靠 finally 的偶发重 pump 通过。
  driver.lookupGate = createGate();
  driver.lookupMisses = 1;
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const { receipt } = engine.submit('m1', { type: 'test.event', payload: { n: 1 } });
  await tick(10);
  assert.equal(driver.commits.length, 1);
  assert.equal(engine.status().lanes.m1.state, 'unknown');
  driver.lookupGate.open();
  await tick(30);
  assert.equal(driver.commits.length, 2);
  assert.equal(driver.commits[1].operations[0].operationId, driver.commits[0].operations[0].operationId);
  assert.equal(driver.commits[1].operations[0].requestHash, driver.commits[0].operations[0].requestHash);
  assert.deepEqual(
    driver.commits[1].operations.map((operation) => operation.seq),
    [1],
  );
  assert.deepEqual(await engine.durable(receipt, { timeoutMs: 500 }), {
    status: 'committed',
    result: { ok: true, seq: 1 },
  });
});

test('引擎采用调用方提供的事件身份：event.id/seq 与落库一致，后续 seq 不回退', async () => {
  const driver = createFakeDriver();
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const { event, receipt } = engine.submit('m1', {
    type: 'test.event',
    payload: { n: 1 },
    eventId: 'evt-fixed-1',
    seq: 7,
  });
  assert.equal(event.id, 'evt-fixed-1');
  assert.equal(event.seq, 7);
  assert.equal(receipt.seq, 7);
  await engine.durable(receipt, { timeoutMs: 500 });
  assert.equal(driver.commits[0].operations[0].event.id, 'evt-fixed-1');
  assert.equal(driver.commits[0].operations[0].event.seq, 7);
  const next = engine.submit('m1', { type: 'test.event', payload: { n: 2 } });
  assert.equal(next.event.seq, 8);
});

test('hydration 注入 lane 起始 seq：committedThroughSeq 作为下一 seq 基准', async () => {
  const driver = createFakeDriver();
  driver.loadMeetingResult = { committedThroughSeq: 41, events: [] };
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  assert.equal((await engine.loadMeeting('m1')).committedThroughSeq, 41);
  const { event } = engine.submit('m1', { type: 'test.event', payload: {} });
  assert.equal(event.seq, 42);
});

test('submitBatch 整批原子接纳：单次 commitBatch、单个批次 receipt、失败零半状态', async () => {
  const driver = createFakeDriver();
  driver.blockCommit('m1');
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const batch = engine.submitBatch('m1', [
    { type: 'transcript.entry', payload: { n: 1 }, operationId: 'b#0', eventId: 'evt-b0', seq: 11 },
    { type: 'transcript.entry', payload: { n: 2 }, operationId: 'b#1', eventId: 'evt-b1', seq: 12 },
    {
      type: 'caption.checkpoint',
      payload: { cursorAfter: { token: 't' } },
      operationId: 'b:ckpt',
      eventId: 'evt-b2',
      seq: 13,
    },
  ]);
  assert.deepEqual(
    batch.events.map((event) => event.id),
    ['evt-b0', 'evt-b1', 'evt-b2'],
  );
  assert.equal(batch.receipt.operationId, 'b:ckpt');
  assert.deepEqual(batch.receipt.operationIds, ['b#0', 'b#1', 'b:ckpt']);
  assert.equal(engine.status().lanes.m1.acceptedThroughSeq, 13);
  driver.commitGates.get('m1').open();
  assert.equal((await engine.durable(batch.receipt, { timeoutMs: 500 })).status, 'committed');
  // 整批落在同一次 commitBatch
  assert.equal(driver.commits.length, 1);
  assert.deepEqual(
    driver.commits[0].operations.map((operation) => operation.operationId),
    ['b#0', 'b#1', 'b:ckpt'],
  );
  assert.deepEqual(
    driver.commits[0].operations.map((operation) => operation.event.seq),
    [11, 12, 13],
  );
  // 批内任一 plan 非法：整批拒绝，前面合法 plan 也不得留下半状态
  const before = engine.status();
  assert.throws(
    () =>
      engine.submitBatch('m1', [
        { type: 'ok.event', payload: {} },
        { type: '', payload: {} },
      ]),
    (error) => error.code === 'INVALID_PLAN',
  );
  assert.deepEqual(engine.status(), before);
  // 超出单批次事件上限：整批确定拒绝，不拆成多次 commitBatch
  assert.throws(
    () =>
      engine.submitBatch(
        'm1',
        Array.from({ length: 129 }, (unused, index) => ({ type: 'ok.event', payload: { index } })),
      ),
    (error) => error.code === 'PAYLOAD_TOO_LARGE' && error.retryable === false,
  );
  assert.deepEqual(engine.status(), before);
});

test('lane 有前序积压时 submitBatch 整批不被批次上限切断', async () => {
  const driver = createFakeDriver();
  const engine = createPersistenceEngine({ driver, limits: smallLimits({ batchMaxEvents: 3 }) });
  driver.blockCommit('m1');
  engine.submit('m1', { type: 'single.a', payload: {}, operationId: 'single-a' });
  engine.submit('m1', { type: 'single.b', payload: {}, operationId: 'single-b' });
  const batch = engine.submitBatch('m1', [
    { type: 'group.0', payload: {}, operationId: 'g#0' },
    { type: 'group.1', payload: {}, operationId: 'g#1' },
    { type: 'group.2', payload: {}, operationId: 'g#2' },
  ]);
  driver.commitGates.get('m1').open();
  assert.equal((await engine.durable(batch.receipt, { timeoutMs: 500 })).status, 'committed');
  const groupCommits = driver.commits.filter((entry) =>
    entry.operations.some((operation) => operation.operationId.startsWith('g#')),
  );
  assert.equal(groupCommits.length, 1);
  assert.deepEqual(
    groupCommits[0].operations.map((operation) => operation.operationId),
    ['g#0', 'g#1', 'g#2'],
  );
});

test('重复 submit 同 ID 同 hash 绑定原 receipt 不重复入队；异 hash 报幂等冲突', async () => {
  const driver = createFakeDriver();
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const plan = { type: 'test.event', payload: { text: '相同内容' }, operationId: 'op-dup-1' };
  const first = engine.submit('m1', plan);
  const second = engine.submit('m1', plan);
  assert.equal(second.duplicate, true);
  assert.equal(second.receipt.operationId, first.receipt.operationId);
  assert.equal(second.event.seq, first.event.seq);
  assert.equal(engine.status().lanes.m1.acceptedThroughSeq, 1);
  assert.equal(engine.status().global.queuedCount, 1);
  await engine.durable(first.receipt, { timeoutMs: 500 });
  assert.throws(
    () => engine.submit('m1', { type: 'test.event', payload: { text: '不同内容' }, operationId: 'op-dup-1' }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT' && error.retryable === false,
  );
  assert.equal(engine.status().lanes.m1.acceptedThroughSeq, 1);
});

test('回执同 ID 不同 hash 视为内容冲突，确定关闭 lane', async () => {
  const driver = createFakeDriver();
  driver.unknownNextCommits = 1;
  driver.lookupOverride = (key) => ({
    operationId: key.operationId,
    requestHash: '篡改后的哈希',
    expectedThroughSeq: 1,
    result: { ok: true },
  });
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const { receipt } = engine.submit('m1', { type: 'test.event', payload: { n: 1 } });
  await tick(20);
  const lane = engine.status().lanes.m1;
  assert.equal(lane.state, 'closed');
  assert.deepEqual(
    lane.rejected.map((entry) => entry.seq),
    [1],
  );
  assert.ok(engine.status().degraded.includes('lane_closed:m1'));
  await assert.rejects(
    () => engine.durable(receipt, { timeoutMs: 50 }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT' && error.retryable === false,
  );
});

test('双 meeting 独立 lane 互不阻塞', async () => {
  const driver = createFakeDriver();
  driver.blockCommit('m1');
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const blocked = engine.submit('m1', { type: 'test.event', payload: { n: 1 } }).receipt;
  const free = engine.submit('m2', { type: 'test.event', payload: { n: 1 } }).receipt;
  assert.equal((await engine.durable(free, { timeoutMs: 500 })).status, 'committed');
  const snapshot = engine.status();
  assert.equal(snapshot.lanes.m1.state, 'open');
  assert.equal(snapshot.global.queuedCount, 1);
  driver.commitGates.get('m1').open();
  await tick(10);
  assert.equal((await engine.durable(blocked, { timeoutMs: 500 })).status, 'committed');
});

test('确定拒绝后 lane 故障关闭，坏事件保留在状态中且不跨缺口继续', async () => {
  const driver = createFakeDriver();
  driver.failNextCommits = 1;
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  const bad = engine.submit('m1', { type: 'bad.event', payload: {} }).receipt;
  const later = engine.submit('m1', { type: 'later.event', payload: {} }).receipt;
  await assert.rejects(
    () => engine.durable(bad, { timeoutMs: 500 }),
    (error) => error.code === 'CHECK_VIOLATION' && error.retryable === false,
  );
  const lane = engine.status().lanes.m1;
  assert.equal(lane.state, 'closed');
  assert.equal(lane.committedThroughSeq, 0);
  assert.deepEqual(
    lane.rejected.map((entry) => entry.seq),
    [1],
  );
  assert.equal(engine.status().global.queuedCount, 2);
  // 不跨缺口：缺口后的事件不再发送，等待者只得到 unknown，不伪装提交完成。
  assert.deepEqual(await engine.durable(later, { timeoutMs: 20 }), {
    status: 'unknown',
    operationId: later.operationId,
    retryable: true,
  });
  assert.equal(driver.commits.length, 1);
  assert.throws(
    () => engine.submit('m1', { type: 'next.event', payload: {} }),
    (error) => error.code === 'LANE_CLOSED',
  );
});

test('close 有期限 drain，超时如实报告 pending，不伪装完成', async () => {
  const driver = createFakeDriver();
  driver.blockCommit('m1');
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  engine.submit('m1', { type: 'test.event', payload: { n: 1 } });
  engine.submit('m1', { type: 'test.event', payload: { n: 2 } });
  const result = await engine.close({ drainTimeoutMs: 20 });
  assert.equal(result.drained, false);
  assert.equal(result.pending.length, 2);
  assert.equal(result.pending[0].meetingId, 'm1');
  assert.equal(result.pending[0].seq, 1);
  assert.equal(typeof result.pending[0].requestHash, 'string');
  assert.equal(result.unknown.length, 0);
  assert.throws(
    () => engine.submit('m1', { type: 'after.close', payload: {} }),
    (error) => error.code === 'ENGINE_CLOSED',
  );
});

test('close 在期限内完成 drain 时报告 drained', async () => {
  const driver = createFakeDriver();
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  engine.submit('m1', { type: 'test.event', payload: { n: 1 } });
  assert.deepEqual(await engine.close({ drainTimeoutMs: 500 }), { drained: true, pending: [], unknown: [] });
});

test('close 对 unknown lane 如实报告 unknown 列表', async () => {
  const driver = createFakeDriver();
  driver.unknownNextCommits = 1;
  driver.lookupGate = createGate();
  const engine = createPersistenceEngine({ driver, limits: smallLimits() });
  engine.submit('m1', { type: 'test.event', payload: { n: 1 } });
  await tick(10);
  assert.equal(engine.status().lanes.m1.state, 'unknown');
  const result = await engine.close({ drainTimeoutMs: 20 });
  assert.equal(result.drained, false);
  assert.equal(result.unknown.length, 1);
  assert.equal(result.unknown[0].seq, 1);
});

test('submit 后外部修改 mutable payload 不影响已入队内容（引擎侧深复制冻结）', async () => {
  const driver = createFakeDriver();
  driver.blockCommit('m1');
  const engine = createPersistenceEngine({ driver, limits: smallLimits(), clock: () => 4242 });
  const plan = { type: 'test.event', payload: { text: '原始', nested: { keep: 1 } } };
  const { event, receipt } = engine.submit('m1', plan);
  assert.equal(event.at, 4242);
  plan.payload.text = '篡改';
  plan.payload.nested.keep = 999;
  plan.payload.extra = '注入';
  assert.equal(event.payload.text, '原始');
  assert.throws(() => {
    event.payload.text = '篡改';
  }, TypeError);
  driver.commitGates.get('m1').open();
  await engine.durable(receipt, { timeoutMs: 500 });
  const sent = driver.commits[0].operations[0].event.payload;
  assert.equal(sent.text, '原始');
  assert.equal(sent.nested.keep, 1);
  assert.equal('extra' in sent, false);
});

test('durable 等待者计入预算，超限拒绝新等待但不取消共享写', async () => {
  const driver = createFakeDriver();
  driver.blockCommit('m1');
  const engine = createPersistenceEngine({ driver, limits: smallLimits({ maxDurableWaiters: 1 }) });
  const first = engine.submit('m1', { type: 'test.event', payload: { n: 1 } }).receipt;
  const second = engine.submit('m1', { type: 'test.event', payload: { n: 2 } }).receipt;
  const waiting = engine.durable(first, { timeoutMs: 10000 });
  await assert.rejects(
    () => engine.durable(second, { timeoutMs: 50 }),
    (error) => error.code === 'WAITERS_FULL',
  );
  assert.equal(engine.status().global.waiters, 1);
  driver.commitGates.get('m1').open();
  assert.equal((await waiting).status, 'committed');
  assert.equal(engine.status().global.waiters, 0);
});
