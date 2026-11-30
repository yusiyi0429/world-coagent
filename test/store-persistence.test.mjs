import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { createPersistenceEngine, PersistenceError } from '../packages/session/src/persistence.mjs';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

// fake driver：与 persistence-engine.test.mjs 相同契约的最小实现，支持 gate 阻塞、
// 分页历史读取与 loadMeeting hydration。
function createFakeDriver() {
  const driver = {
    commits: [],
    receipts: new Map(),
    commitGates: new Map(),
    pages: [],
    meeting: null,
    loadMeetingError: null,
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
    async readEvents({ page }) {
      const index = page == null ? 0 : page;
      const entry = driver.pages[index];
      if (!entry) return { events: [], nextPage: null };
      return { events: entry.events, nextPage: index + 1 < driver.pages.length ? index + 1 : null };
    },
    async loadMeeting() {
      if (driver.loadMeetingError) throw driver.loadMeetingError;
      return driver.meeting;
    },
  };
  return driver;
}

const limits = {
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
};

function createWiredStore(driverOverrides = {}) {
  const driver = createFakeDriver();
  Object.assign(driver, driverOverrides);
  const engine = createPersistenceEngine({ driver, limits });
  const store = new MeetingStore(':memory:', { persistence: engine, clock: () => 1792124000000 });
  return { driver, engine, store };
}

test('无 persistence 时 append 返回形状与既有契约一致（v1 兼容边界：行为不变）', () => {
  const store = new MeetingStore();
  const meeting = store.create();
  const event = store.append(meeting.id, 'transcript.entry', { text: '你好' });
  assert.deepEqual(Object.keys(event).sort(), ['at', 'id', 'meetingId', 'payload', 'seq', 'type']);
  store.close();
});

test('注入引擎后 append 产生 receipt 入队，重复 operationId 绑定原 receipt', async () => {
  const { driver, engine, store } = createWiredStore();
  const meeting = store.create();
  const event = store.append(meeting.id, 'transcript.entry', { text: '第一句' }, { operationId: 'op-1' });
  assert.equal(event.operationId, 'op-1');
  assert.equal(store.receiptOf(event.id).operationId, 'op-1');
  // 同一 operationId 再次 append：引擎幂等去重，绑定原 receipt，不重复入队
  const again = store.append(meeting.id, 'transcript.entry', { text: '第一句' }, { operationId: 'op-1' });
  assert.equal(again.operationId, 'op-1');
  const before = engine.status().lanes[meeting.id].acceptedThroughSeq;
  assert.ok(before >= 1);
  // 重复提交不新增 lane 条目（acceptedThroughSeq 不变）
  store.append(meeting.id, 'transcript.entry', { text: '第一句' }, { operationId: 'op-1' });
  assert.equal(engine.status().lanes[meeting.id].acceptedThroughSeq, before);
  assert.equal((await engine.durable(store.receiptOf(event.id), { timeoutMs: 500 })).status, 'committed');
  // op-1 只被真实提交一次（meeting.created 另算），不因重复提交重复作用
  const opCount = driver.commits
    .flatMap((batch) => batch.operations)
    .filter((operation) => operation.operationId === 'op-1').length;
  assert.equal(opCount, 1);
  store.close();
});

test('append 后外部修改 payload 不影响引擎已入队内容（不可变 plan）', async () => {
  const { driver, store } = createWiredStore();
  const meeting = store.create();
  driver.blockCommit(meeting.id);
  const payload = { text: '原始' };
  store.append(meeting.id, 'transcript.entry', payload);
  payload.text = '篡改';
  driver.commitGates.get(meeting.id).open();
  await tick(10);
  const sent = driver.commits
    .flatMap((batch) => batch.operations)
    .find((operation) => operation.event.type === 'transcript.entry');
  assert.equal(sent.event.payload.text, '原始');
  store.close();
});

test('投影身份与落库身份一致：event.id 与 per-meeting seq 由 store 分配（3.3/3.2）', async () => {
  const { driver, store } = createWiredStore();
  const meeting = store.create();
  const first = store.append(meeting.id, 'transcript.entry', { text: '一' });
  const second = store.append(meeting.id, 'transcript.entry', { text: '二' });
  assert.equal(first.seq, 2); // meeting.created 占该 meeting 的 1
  assert.equal(second.seq, 3);
  await tick(10);
  const committed = driver.commits.flatMap((batch) => batch.operations).map((operation) => operation.event);
  for (const event of [first, second]) {
    const sent = committed.find((entry) => entry.payload.text === event.payload.text);
    assert.equal(sent.id, event.id);
    assert.equal(sent.seq, event.seq);
  }
  store.close();
});

test('per-meeting seq 不跨会议共享：两个 meeting 各自从 1 开始', () => {
  const store = new MeetingStore();
  const first = store.create();
  const second = store.create();
  assert.equal(store.events(first.id)[0].seq, 1);
  assert.equal(store.events(second.id)[0].seq, 1);
  assert.equal(store.append(first.id, 'transcript.entry', {}).seq, 2);
  assert.equal(store.append(second.id, 'transcript.entry', {}).seq, 2);
  store.close();
});

test('hydrate 后从 high-water 继续：恢复标记占 seq+1，新事件从 +2 起', async () => {
  const { store } = createWiredStore({ meeting: { committedThroughSeq: 41, events: [] } });
  const meeting = store.create();
  await store.hydrate(meeting.id);
  assert.equal(store.append(meeting.id, 'transcript.entry', { text: '恢复后' }).seq, 43);
  store.close();
});

// ---- 7.3 hydration 恢复标记 ----

test('hydrate 写入 storage.hydrated 恢复标记：字段、顺序与水位不变', async () => {
  const { store } = createWiredStore({ meeting: { committedThroughSeq: 41, events: [] } });
  const meeting = store.create();
  const result = await store.hydrate(meeting.id);
  assert.equal(result.committedThroughSeq, 41);
  assert.equal(result.marker.type, 'storage.hydrated');
  assert.equal(result.marker.seq, 42);
  assert.deepEqual(result.marker.payload, { committedThroughSeq: 41, recoveredAt: 1792124000000, source: 'postgres' });
  // 水位保持恢复前的权威值，不把标记自身算成已提交水位
  assert.equal(store.committedThrough.get(meeting.id), 41);
  // 标记是 hydration 完成后的第一条事件，排在接纳新事件之前
  assert.deepEqual(
    store.events(meeting.id).map((event) => event.type),
    ['meeting.created', 'storage.hydrated'],
  );
  assert.equal(store.append(meeting.id, 'transcript.entry', { text: '恢复后' }).seq, 43);
  assert.equal(
    store.events(meeting.id).findLast((event) => event.type === 'storage.hydrated').seq <
      store.events(meeting.id).at(-1).seq,
    true,
  );
  store.close();
});

test('hydration 失败 fail-closed：不写恢复标记，后续无水位可继续', async () => {
  const failing = createWiredStore({
    meeting: null,
    loadMeetingError: Object.assign(new Error('db down'), { code: 'DB_DOWN' }),
  });
  const fresh = failing.store.create();
  await assert.rejects(
    () => failing.store.hydrate(fresh.id),
    (error) => error.code === 'DB_DOWN',
  );
  assert.equal(
    failing.store.events(fresh.id).some((event) => event.type === 'storage.hydrated'),
    false,
  );
  failing.store.close();
});

test('恢复标记的 source 来自引擎声明的存储类型，驱动异常不会泄漏到标记', async () => {
  const { engine, store } = createWiredStore();
  assert.equal(engine.storageKind(), 'postgres');
  const meeting = store.create();
  const marker = (await store.hydrate(meeting.id)).marker;
  assert.equal(marker.payload.source, 'postgres');
  const serialized = JSON.stringify(marker);
  assert.equal(serialized.includes('db.example'), false);
  assert.equal(serialized.includes('postgresql://'), false);
  store.close();
});

test('appendBatch 整批一次 submitBatch 并原子安装；引擎拒绝时投影零变更', async () => {
  const { driver, store } = createWiredStore();
  const meeting = store.create();
  const identities = store.allocateEvents(meeting.id, 3);
  assert.deepEqual(
    identities.map((identity) => identity.seq),
    [2, 3, 4],
  );
  const installed = store.appendBatch(meeting.id, [
    { type: 'transcript.entry', payload: { text: '句一' }, identity: identities[0], operationId: 'env-7#0' },
    { type: 'transcript.entry', payload: { text: '句二' }, identity: identities[1], operationId: 'env-7#1' },
    {
      type: 'caption.checkpoint',
      payload: { cursorAfter: { token: 't1' } },
      identity: identities[2],
      operationId: 'env-7:ckpt',
    },
  ]);
  assert.equal(installed.receipt.operationId, 'env-7:ckpt');
  assert.deepEqual(
    store.events(meeting.id).map((event) => event.seq),
    [1, 2, 3, 4],
  );
  await tick(10);
  const batch = driver.commits.find((entry) =>
    entry.operations.some((operation) => operation.operationId === 'env-7#0'),
  );
  assert.deepEqual(
    batch.operations.map((operation) => operation.operationId),
    ['env-7#0', 'env-7#1', 'env-7:ckpt'],
  );
  assert.deepEqual(
    batch.operations.map((operation) => operation.event.seq),
    [2, 3, 4],
  );
  assert.deepEqual(
    installed.events.map((event) => event.id),
    identities.map((identity) => identity.id),
  );
  // 引擎拒绝整批：投影零变更、seq 水位不推进、先前事件保持原样
  const before = store.events(meeting.id);
  const beforeNext = store.nextSeqOf(meeting.id);
  const rejected = store.allocateEvents(meeting.id, 2);
  assert.throws(
    () =>
      store.appendBatch(meeting.id, [
        { type: 'transcript.entry', payload: { text: '合法' }, identity: rejected[0], operationId: 'env-8#0' },
        {
          type: 'caption.checkpoint',
          payload: { text: 'y'.repeat(2 * 1024 * 1024) },
          identity: rejected[1],
          operationId: 'env-8:ckpt',
        },
      ]),
    (error) => error.code === 'PAYLOAD_TOO_LARGE',
  );
  assert.deepEqual(store.events(meeting.id), before);
  assert.equal(store.nextSeqOf(meeting.id), beforeNext);
  store.close();
});

test('引擎拒绝时 append 抛错且内存投影零变更（同步接纳原子性）', () => {
  const { engine, store } = createWiredStore();
  const meeting = store.create();
  const before = store.events(meeting.id).length;
  const beforeSeq = store.nextSeqOf(meeting.id);
  assert.throws(
    () => store.append(meeting.id, 'transcript.entry', { text: 'a'.repeat(2 * 1024 * 1024) }),
    (error) => error.code === 'PAYLOAD_TOO_LARGE',
  );
  assert.equal(store.events(meeting.id).length, before);
  assert.equal(store.nextSeqOf(meeting.id), beforeSeq);
  store.close();
  engine.close();
});

test('readEvents 透传引擎分页历史读取', async () => {
  const { store } = createWiredStore({
    pages: [
      { events: [{ type: 'transcript.entry', payload: { text: '一' } }] },
      { events: [{ type: 'transcript.entry', payload: { text: '二' } }] },
    ],
  });
  const meeting = store.create();
  const first = await store.readEvents(meeting.id);
  assert.deepEqual(
    first.events.map((event) => event.payload.text),
    ['一'],
  );
  const second = await store.readEvents(meeting.id, { page: first.nextPage });
  assert.deepEqual(
    second.events.map((event) => event.payload.text),
    ['二'],
  );
  assert.equal(second.nextPage, null);
  store.close();
});

test('未配置引擎时 readEvents 明确报错，不伪造空历史', async () => {
  const store = new MeetingStore();
  const meeting = store.create();
  await assert.rejects(() => store.readEvents(meeting.id), /持久化/);
  store.close();
});

test('hydrate 记录 committedThroughSeq；失败按 fail-closed 抛出', async () => {
  const failing = createWiredStore({
    meeting: null,
    loadMeetingError: Object.assign(new Error('db down'), { code: 'DB_DOWN' }),
  });
  const fresh = failing.store.create();
  await assert.rejects(
    () => failing.store.hydrate(fresh.id),
    (error) => error.code === 'DB_DOWN',
  );
  failing.store.close();

  const { store } = createWiredStore({ meeting: { committedThroughSeq: 41, events: [] } });
  const resumed = store.create();
  const hydrated = await store.hydrate(resumed.id);
  assert.equal(hydrated.committedThroughSeq, 41);
  assert.equal(store.committedThrough.get(resumed.id), 41);
  store.close();
});

test('store.close 不重复关闭引擎（引擎 close 由调用方负责）', async () => {
  const { engine, store } = createWiredStore();
  store.close();
  // 引擎仍可接纳与提交，证明 store.close 未触碰引擎生命周期
  const receipt = engine.submit('m-after-store-close', { type: 'test.event', payload: {} });
  assert.equal((await engine.durable(receipt.receipt, { timeoutMs: 500 })).status, 'committed');
  await engine.close();
});

test('双 meeting 独立 lane：一个 meeting 阻塞不影响另一个提交', async () => {
  const { driver, engine, store } = createWiredStore();
  const blocked = store.create({ title: '阻塞会议' });
  const free = store.create({ title: '畅通会议' });
  driver.blockCommit(blocked.id);
  const blockedEvent = store.append(blocked.id, 'transcript.entry', { text: '等' });
  const freeEvent = store.append(free.id, 'transcript.entry', { text: '走' });
  assert.equal((await engine.durable(store.receiptOf(freeEvent.id), { timeoutMs: 500 })).status, 'committed');
  // 阻塞 meeting 的字幕批次仍不确定（unknown），不因另一会议提交而被跳过
  assert.equal((await engine.durable(store.receiptOf(blockedEvent.id), { timeoutMs: 10 })).status, 'unknown');
  driver.commitGates.get(blocked.id).open();
  assert.equal((await engine.durable(store.receiptOf(blockedEvent.id), { timeoutMs: 500 })).status, 'committed');
  store.close();
});

test('checkpoint 与字幕事件同批原子提交（fake driver 断言同一次 commitBatch）', async () => {
  const { driver, store } = createWiredStore();
  const meeting = store.create();
  store.append(meeting.id, 'transcript.entry', { text: '句一' }, { operationId: 'env-9#0' });
  store.append(meeting.id, 'transcript.entry', { text: '句二' }, { operationId: 'env-9#1' });
  store.append(meeting.id, 'caption.checkpoint', { cursorAfter: { token: 't1' } }, { operationId: 'env-9:ckpt' });
  await tick(10);
  // 同一 lane 内连续提交必须落在同一次 commitBatch（同一事务），不拆成多次
  const relevant = driver.commits.filter((batch) =>
    batch.operations.some((operation) => operation.operationId === 'env-9#0'),
  );
  assert.equal(relevant.length, 1);
  assert.deepEqual(
    relevant[0].operations.map((operation) => operation.operationId),
    ['env-9#0', 'env-9#1', 'env-9:ckpt'],
  );
  store.close();
});

test('PersistenceError 形状在 store 边界保持原样（供 HTTP 层映射 503）', () => {
  const { store } = createWiredStore();
  const meeting = store.create();
  try {
    store.append(meeting.id, 'transcript.entry', { text: 'x'.repeat(2 * 1024 * 1024) });
    assert.fail('应当抛出');
  } catch (error) {
    assert.ok(error instanceof PersistenceError);
    assert.equal(error.retryable, false);
  }
  store.close();
});

// ---- local app live 模式接线（T5）----

import { createLocalApp } from '../apps/local/app.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';

const liveConfig = {
  MEETING_MODEL_API_KEY: 'test-key',
  MEETING_MODEL_BASE_URL: 'https://model.example.com',
  VOLC_SPEECH_API_KEY: 'test-speech',
};

async function until(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('Timed out waiting for an observable state');
}

test('live 模式注入引擎：hydration 进入 ready，close 按序 drain 引擎', async (t) => {
  const { engine, store } = createWiredStore({ meeting: { committedThroughSeq: 7, events: [] } });
  const app = createLocalApp({ config: liveConfig, mode: 'live', services: createMockServices(), persistence: engine });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  await app.ready;
  // app 内部 store 的会议 id 从引擎 lane 可见；hydration 已把 committedThroughSeq 记入其状态
  const meetingId = Object.keys(engine.status().lanes)[0];
  assert.ok(meetingId);
  await app.close();
  // close 已有期限 drain 并关闭引擎：后续 submit 明确拒绝
  assert.throws(
    () => engine.submit('m-after-drain', { type: 'test.event', payload: {} }),
    (error) => error.code === 'ENGINE_CLOSED',
  );
});

test('mock 模式注入引擎被拒绝：MemoryPersistence 场景保持现状', () => {
  const { engine } = createWiredStore();
  assert.throws(
    () => createLocalApp({ config: {}, mode: 'mock', services: createMockServices(), persistence: engine }),
    /live/,
  );
  engine.close();
});

test('hydration 失败 fail-closed：ready 拒绝，不静默退回内存模式', async () => {
  const failing = createWiredStore({
    meeting: null,
    loadMeetingError: Object.assign(new Error('db down'), { code: 'DB_DOWN' }),
  });
  const app = createLocalApp({
    config: liveConfig,
    mode: 'live',
    services: createMockServices(),
    persistence: failing.engine,
  });
  await assert.rejects(
    () => app.ready,
    (error) => error.code === 'DB_DOWN',
  );
  // 失败时不留恢复标记：没有水位可续，调用方不得继续接纳新事件
  const meetingId = Object.keys(failing.engine.status().lanes ?? {})[0] ?? app.store.list()[0]?.id;
  assert.equal(
    app.store.events(meetingId).some((event) => event.type === 'storage.hydrated'),
    false,
  );
  await app.close();
});

test('live 启动恢复：storage.hydrated 先于后续接纳事件写入并带恢复水位', async (t) => {
  const { driver, engine, store } = createWiredStore({ meeting: { committedThroughSeq: 41, events: [] } });
  const app = createLocalApp({ config: liveConfig, mode: 'live', services: createMockServices(), persistence: engine });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  await app.ready;
  const meetingId = Object.keys(engine.status().lanes)[0];
  const events = app.store.events(meetingId);
  const marker = events.find((event) => event.type === 'storage.hydrated');
  assert.ok(marker);
  assert.equal(marker.payload.committedThroughSeq, 41);
  assert.equal(marker.payload.source, 'postgres');
  // 未注入时钟时 recoveredAt 为接纳时刻（注入时钟的精确断言见 store 级用例）
  assert.equal(Number.isFinite(marker.payload.recoveredAt), true);
  // 恢复标记是 hydration 完成后写入的第一条事件；之后接纳的事件 seq 都更大
  assert.equal(events.at(-1).type, 'storage.hydrated');
  const base = 'http://127.0.0.1:' + app.server.address().port;
  await fetch(base + '/api/context', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '恢复后新接纳' }),
  });
  const after = app.store.events(meetingId);
  assert.ok(after.findLast((event) => event.type === 'storage.hydrated').seq < after.at(-1).seq);
  assert.ok(
    driver.commits.some((batch) => batch.operations.some((operation) => operation.event.type === 'storage.hydrated')),
  );
  await app.close();
});

test('live 事件策略与飞书统一：whitelist 生命周期事件落入 session；mock 模式不落入', async (t) => {
  const { engine, store } = createWiredStore();
  const app = createLocalApp({ config: liveConfig, mode: 'live', services: createMockServices(), persistence: engine });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const meetingId = Object.keys(engine.status().lanes)[0];
  assert.equal(
    (
      await fetch(base + '/api/question', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '测试接口何时交付？' }),
      })
    ).status,
    202,
  );
  await until(() => app.store.events(meetingId).some((e) => e.type === 'fastslow.question.accepted'));
  assert.ok(app.store.events(meetingId).some((e) => e.type === 'fastslow.tts.sentence'));
  // 落入 session 的事件同步进入引擎队列（持久化投影）
  assert.ok(engine.status().lanes[meetingId].acceptedThroughSeq >= 1);
  await app.close();

  const mockApp = createLocalApp({ config: {}, mode: 'mock', services: createMockServices() });
  await new Promise((resolve) => mockApp.server.listen(0, '127.0.0.1', resolve));
  t.after(() => mockApp.close());
  const mockBase = 'http://127.0.0.1:' + mockApp.server.address().port;
  await fetch(mockBase + '/api/question', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '测试接口何时交付？' }),
  });
  await until(async () =>
    (await (await fetch(mockBase + '/api/state')).json()).events.some((e) => e.type === 'answer.generated'),
  );
  const mockStoreEvents = mockApp.state().events;
  assert.ok(mockStoreEvents.some((e) => e.type === 'answer.generated'));
});
