import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NativeCaptions, contextOnlyLoop } from '../packages/meeting/src/native-captions.mjs';
import { NativeEventCursor } from '../packages/meeting/src/native-cursor.mjs';
import { createRelayPageFlow } from '../packages/meeting/src/native-relay.mjs';
import { handleNativeEvents } from '../apps/feishu/native-events.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { createPersistenceEngine, PersistenceError } from '../packages/session/src/persistence.mjs';

const id = '7700000000000000102',
  no = '100000008';
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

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
    async readEvents() {
      return { events: [], nextPage: null };
    },
    async loadMeeting() {
      return null;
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

// 装配完整接收链：store(注入引擎)→session→contextOnlyLoop→NativeCaptions。
function createReceiver(t, { withEngine = true, maxDurableWaiters = null, engineFactory = null } = {}) {
  let now = 1792124000000;
  const driver = createFakeDriver();
  const engineLimits = maxDurableWaiters == null ? limits : { ...limits, maxDurableWaiters };
  const engine = withEngine
    ? engineFactory
      ? engineFactory(driver)
      : createPersistenceEngine({ driver, limits: engineLimits })
    : null;
  const store = new MeetingStore(':memory:', { clock: () => now, ...(engine ? { persistence: engine } : {}) });
  const session = new MeetingSession(store, store.create().id, { clock: () => now });
  const loop = contextOnlyLoop(() => session);
  const captions = new NativeCaptions({ loop, meetingNo: no, selfId: 'nexus', clock: () => now });
  captions.start({ meetingId: id, meetingNo: no });
  t.after(() => {
    loop.close?.();
    store.close();
    engine?.close();
  });
  const item = (text, sentence, speaker = 'human', time = now) => ({
    sentence_id: sentence,
    speaker: { id: speaker, user_name: speaker },
    text,
    start_time_ms: String(time - 1000),
    end_time_ms: String(time),
  });
  const raw = (items) => [
    {
      payload: {
        meeting: { id, meeting_no: no },
        activity_event_type: 'transcript_received',
        transcript_received_items: items,
      },
    },
  ];
  const envelope = (operationId, items, extra = {}) => ({
    protocolVersion: 2,
    meetingId: id,
    instanceId: 'inst-1',
    bindingGeneration: 3,
    ownerEpoch: 0,
    operationId,
    expectedCheckpointVersion: 1,
    cursorBefore: { start_time: '1' },
    cursorAfter: { page_token: 't1' },
    events: raw(items),
    ...extra,
  });
  return {
    captions,
    session,
    store,
    engine,
    driver,
    envelope,
    item,
    raw,
    at: (value) => {
      now = value;
    },
    get now() {
      return now;
    },
  };
}

test('v2 envelope 整批接纳返回 receipt；checkpoint 与字幕事件同批原子提交', async (t) => {
  const r = createReceiver(t);
  const result = r.captions.ingest(r.envelope('op-a', [r.item('周四交付', 's1'), r.item('周五上线', 's2')]));
  assert.equal(result.protocol, 'v2');
  assert.ok(result.receipt.operationId);
  const outcome = await r.engine.durable(result.receipt, { timeoutMs: 500 });
  assert.equal(outcome.status, 'committed');
  // 同一 lane 连续提交：字幕事件与 caption.checkpoint 落在同一次 commitBatch（同一事务）
  const batch = r.driver.commits.find((b) => b.operations.some((o) => o.operationId === 'op-a#0'));
  assert.deepEqual(
    batch.operations.map((o) => o.operationId),
    ['op-a#0', 'op-a#1', 'op-a:ckpt'],
  );
  assert.equal(batch.operations[2].event.type, 'caption.checkpoint');
  assert.equal(r.session.latestTranscript().length, 2);
});

test('lane 空闲时整批仍一次 commitBatch：字幕与 checkpoint 不拆成多次提交', async (t) => {
  const r = createReceiver(t);
  await tick(10); // 先排空 meeting.created，确保没有在途 pump 偶然把后续事件并批
  const result = r.captions.ingest(r.envelope('op-batch', [r.item('句一', 's1'), r.item('句二', 's2')]));
  assert.equal((await r.engine.durable(result.receipt, { timeoutMs: 500 })).status, 'committed');
  const withCaptions = r.driver.commits.filter((batch) =>
    batch.operations.some((operation) => operation.operationId === 'op-batch#0'),
  );
  assert.equal(withCaptions.length, 1);
  assert.deepEqual(
    withCaptions[0].operations.map((operation) => operation.operationId),
    ['op-batch#0', 'op-batch#1', 'op-batch:ckpt'],
  );
  assert.deepEqual(
    withCaptions[0].operations.map((operation) => operation.event.seq),
    [2, 3, 4],
  );
});

test('checkpoint 未被接纳则整批不接纳：无字幕投影且 HTTP 不宣称持久化', async (t) => {
  const r = createReceiver(t, {
    engineFactory: (driver) => {
      const engine = createPersistenceEngine({ driver, limits });
      let rejectCheckpoint = true;
      return {
        submit: (...args) => engine.submit(...args),
        submitBatch: (meetingId, plans) => {
          if (rejectCheckpoint && plans.some((plan) => plan.type === 'caption.checkpoint')) {
            rejectCheckpoint = false;
            throw new PersistenceError('CHECKPOINT_REJECTED', 'checkpoint 未被接纳');
          }
          return engine.submitBatch(meetingId, plans);
        },
        durable: (...args) => engine.durable(...args),
        loadMeeting: (...args) => engine.loadMeeting(...args),
        readEvents: (...args) => engine.readEvents(...args),
        status: (...args) => engine.status(...args),
        close: (...args) => engine.close(...args),
      };
    },
  });
  await tick(10);
  const env = r.envelope('op-ck', [r.item('整批回滚句', 's1')]);
  const failed = await handleNativeEvents({
    captions: r.captions,
    materials: { ingest: () => {} },
    engine: r.engine,
    getBindingGeneration: () => 3,
    body: env,
    timeoutMs: 500,
  });
  assert.equal(failed.status, 503);
  assert.notEqual(failed.payload.persisted, true);
  assert.equal(failed.payload.code, 'CHECKPOINT_REJECTED');
  assert.equal(failed.payload.retryable, false);
  // 整批原子：失败批次没有留下任何字幕投影，也没有入队
  assert.equal(r.session.latestTranscript().length, 0);
  assert.equal(r.captions.state().received, 0);
  assert.equal(
    r.driver.commits.some((batch) => batch.operations.some((operation) => operation.operationId === 'op-ck#0')),
    false,
  );
  // 失败批次不得污染去重视图：同一 envelope 重发仍能整批接纳
  const ok = await handleNativeEvents({
    captions: r.captions,
    materials: { ingest: () => {} },
    engine: r.engine,
    getBindingGeneration: () => 3,
    body: env,
    timeoutMs: 500,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.persisted, true);
  assert.equal(r.session.latestTranscript().length, 1);
});

test('超时重试等待原 receipt：seen 命中仍不返回成功（重复不等于成功）', async (t) => {
  const r = createReceiver(t);
  r.driver.blockCommit(r.store.list()[0].id);
  const first = r.captions.ingest(r.envelope('op-b', [r.item('第一句', 's1')]));
  const receipt = first.receipt;
  assert.equal((await r.engine.durable(receipt, { timeoutMs: 20 })).status, 'unknown');
  const laneBefore = r.engine.status().lanes[r.store.list()[0].id].acceptedThroughSeq;
  // relay 超时后重发同一 envelope：接收方不重新接纳，只交回原 receipt 等待句柄
  const retry = r.captions.ingest(r.envelope('op-b', [r.item('第一句', 's1')]));
  assert.equal(retry.receipt.operationId, receipt.operationId);
  assert.equal(r.engine.status().lanes[r.store.list()[0].id].acceptedThroughSeq, laneBefore);
  assert.equal(r.session.latestTranscript().length, 1);
  // 原提交最终确认后，重试方等待同一 receipt 得到 committed
  r.driver.commitGates.get(r.store.list()[0].id).open();
  assert.equal((await r.engine.durable(retry.receipt, { timeoutMs: 500 })).status, 'committed');
});

test('零新增字幕的重复批次仍等待原 receipt，不产生新事件', async (t) => {
  const r = createReceiver(t);
  const first = r.captions.ingest(r.envelope('op-c', [r.item('唯一一句', 's1')]));
  await r.engine.durable(first.receipt, { timeoutMs: 500 });
  const lane = r.engine.status().lanes[r.store.list()[0].id];
  const again = r.captions.ingest(r.envelope('op-c', [r.item('唯一一句', 's1')]));
  assert.equal(again.receipt.operationId, first.receipt.operationId);
  assert.equal((await r.engine.durable(again.receipt, { timeoutMs: 500 })).status, 'committed');
  assert.equal(r.session.latestTranscript().length, 1);
  assert.deepEqual(r.engine.status().lanes[r.store.list()[0].id].acceptedThroughSeq, lane.acceptedThroughSeq);
});

test('整批验证失败不部分接纳：一批中混入非法字幕时全批拒绝', async (t) => {
  const r = createReceiver(t);
  const laneBefore = r.engine.status().lanes[r.store.list()[0].id].acceptedThroughSeq;
  const bad = r.envelope('op-d', [r.item('合法句', 's1'), r.item('', 's2')]);
  assert.throws(() => r.captions.ingest(bad), /Invalid native caption/);
  assert.equal(r.session.latestTranscript().length, 0);
  assert.equal(r.engine.status().lanes[r.store.list()[0].id].acceptedThroughSeq, laneBefore);
});

test('A→B→A 跨页修订不用 text hash 判重：revision 链保留并标注 degraded', async (t) => {
  const r = createReceiver(t);
  r.captions.ingest(r.envelope('op-e1', [r.item('原始答案', 's1')]));
  r.at(r.now + 2000);
  r.captions.ingest(
    r.envelope('op-e2', [r.item('修订答案', 's1')], {
      expectedCheckpointVersion: 2,
      cursorAfter: { page_token: 't2' },
    }),
  );
  r.at(r.now + 2000);
  const third = r.captions.ingest(
    r.envelope('op-e3', [r.item('原始答案', 's1')], {
      expectedCheckpointVersion: 3,
      cursorAfter: { page_token: 't3' },
    }),
  );
  const entries = r.session.events(r.store.list()[0].id).filter((e) => e.type === 'transcript.entry');
  assert.equal(entries.length, 3);
  assert.ok(entries[1].payload.revisionOf);
  assert.ok(entries[2].payload.revisionOf);
  // provider contract unverified：修订身份未经真实样本核验，state 必须如实标注 degraded
  assert.equal(third.degraded, 'revision_identity_unverified');
  assert.ok(third.revisions >= 2);
});

test('旧世代重发已提交批次返回原 receipt 语义而非 409，且不改写新世代状态', async (t) => {
  const r = createReceiver(t);
  const base = { captions: r.captions, materials: { ingest: () => {} }, engine: r.engine };
  const env = r.envelope('op-stale-1', [r.item('旧世代已提交句', 's1')]);
  const first = await handleNativeEvents({ ...base, getBindingGeneration: () => 3, body: env, timeoutMs: 500 });
  assert.equal(first.status, 200);
  assert.equal(first.payload.persisted, true);
  const meetingId = r.store.list()[0].id;
  const laneBefore = r.engine.status().lanes[meetingId].acceptedThroughSeq;
  const transcriptsBefore = r.session.latestTranscript().length;
  // 换代后旧世代重发同一 envelope：命中原 receipt，返回既有结果，不 409、不重新接纳
  const replay = await handleNativeEvents({ ...base, getBindingGeneration: () => 4, body: env, timeoutMs: 500 });
  assert.equal(replay.status, 200);
  assert.notEqual(replay.payload.code, 'STALE_BINDING');
  assert.equal(replay.payload.persisted, true);
  assert.equal(replay.payload.operationId, first.payload.operationId);
  assert.equal(replay.payload.bindingGeneration, 3);
  assert.equal(r.engine.status().lanes[meetingId].acceptedThroughSeq, laneBefore);
  assert.equal(r.session.latestTranscript().length, transcriptsBefore);
});

test('旧世代重发未决批次按其 durable 状态返回，不重新接纳也不 409', async (t) => {
  const r = createReceiver(t);
  const meetingId = r.store.list()[0].id;
  const base = { captions: r.captions, materials: { ingest: () => {} }, engine: r.engine };
  r.driver.blockCommit(meetingId);
  const env = r.envelope('op-stale-2', [r.item('旧世代未决句', 's1')]);
  const first = await handleNativeEvents({ ...base, getBindingGeneration: () => 3, body: env, timeoutMs: 20 });
  assert.equal(first.status, 503);
  assert.equal(first.payload.code, 'COMMIT_UNKNOWN');
  const laneBefore = r.engine.status().lanes[meetingId].acceptedThroughSeq;
  const replay = await handleNativeEvents({ ...base, getBindingGeneration: () => 4, body: env, timeoutMs: 20 });
  assert.equal(replay.status, 503);
  assert.equal(replay.payload.code, 'COMMIT_UNKNOWN');
  assert.equal(replay.payload.retryable, true);
  assert.equal(r.engine.status().lanes[meetingId].acceptedThroughSeq, laneBefore);
  r.driver.commitGates.get(meetingId).open();
  const settled = await handleNativeEvents({ ...base, getBindingGeneration: () => 4, body: env, timeoutMs: 500 });
  assert.equal(settled.status, 200);
  assert.equal(settled.payload.persisted, true);
});

test('同一 envelope 内同句修订保留批内修订链（批内身份引用）', async (t) => {
  const r = createReceiver(t);
  const result = r.captions.ingest(r.envelope('op-rev', [r.item('原始答案', 's1'), r.item('修订答案', 's1')]));
  assert.equal((await r.engine.durable(result.receipt, { timeoutMs: 500 })).status, 'committed');
  const entries = r.session.events(r.store.list()[0].id).filter((event) => event.type === 'transcript.entry');
  assert.equal(entries.length, 2);
  assert.equal(entries[1].payload.revisionOf, entries[0].id);
  assert.equal(entries[1].payload.text, '修订答案');
  assert.deepEqual(
    r.session.latestTranscript().map((event) => event.payload.text),
    ['修订答案'],
  );
});

test('v1 同批同句修订仍链接到批内前序事件（逐条接纳保持视图一致）', (t) => {
  const r = createReceiver(t);
  r.captions.ingest({ meetingId: id, events: r.raw([r.item('原始答案', 's1'), r.item('修订答案', 's1')]) });
  const entries = r.session.events(r.store.list()[0].id).filter((event) => event.type === 'transcript.entry');
  assert.equal(entries.length, 2);
  assert.equal(entries[1].payload.revisionOf, entries[0].id);
  assert.deepEqual(
    r.session.latestTranscript().map((event) => event.payload.text),
    ['修订答案'],
  );
});

test('v1 形状保持兼容：无 protocolVersion 的批次走旧路径', async (t) => {
  const r = createReceiver(t);
  const events = [
    {
      payload: {
        meeting: { id, meeting_no: no },
        activity_event_type: 'transcript_received',
        transcript_received_items: [r.item('旧协议句', 'v1')],
      },
    },
  ];
  const result = r.captions.ingest({ meetingId: id, events });
  assert.equal(result.protocol, undefined);
  assert.equal(r.session.latestTranscript().length, 1);
});

test('游标支持从持久 checkpoint 恢复；无 checkpoint 维持现行为；preview 不推进游标', () => {
  const recovered = new NativeEventCursor(id, Date.now(), { token: 'tok-9', since: '100' });
  assert.equal(recovered.params().page_token, 'tok-9');
  const fresh = new NativeEventCursor(id);
  assert.equal(fresh.params().page_token, undefined);
  assert.ok(fresh.params().start_time);
  const page = { events: [], has_more: true, page_token: 'tok-next' };
  assert.deepEqual(fresh.preview(page), { page_token: 'tok-next' });
  assert.equal(fresh.token, null);
  fresh.accept(page);
  assert.equal(fresh.token, 'tok-next');
});

test('外发 envelope 不含 raw：规格字段之外不夹带事件原始数据', () => {
  const cursor = new NativeEventCursor(id);
  const page = { events: [{ payload: { message_id: 'om_1' } }], has_more: true, page_token: 'tok-page-1' };
  const flow = createRelayPageFlow({ cursor, meetingId: id, getBinding: () => 7 });
  const envelope = flow.envelopeFor(page);
  assert.equal('raw' in envelope, false);
  assert.deepEqual(Object.keys(envelope).sort(), [
    'bindingGeneration',
    'cursorAfter',
    'cursorBefore',
    'events',
    'expectedCheckpointVersion',
    'instanceId',
    'meetingId',
    'operationId',
    'ownerEpoch',
    'protocolVersion',
  ]);
  assert.equal(JSON.stringify(envelope).includes('"raw"'), false);
  // 重发可能带来新页面数据，但未确认页面必须保留本地原始数据推进游标
  const laterPage = { events: [{ payload: { message_id: 'om_2' } }], has_more: true, page_token: 'tok-page-2' };
  assert.equal(flow.envelopeFor(laterPage), envelope);
  assert.equal(flow.pending, envelope);
  flow.confirm();
  assert.equal(cursor.token, 'tok-page-1');
  assert.equal(flow.checkpointVersion, 1);
  assert.equal(flow.pending, null);
  assert.equal('raw' in envelope, false);
});

test('发送方保留未确认 envelope：失败重发原对象，确认后才推进游标与版本', async () => {
  const cursor = new NativeEventCursor(id);
  const page = { events: [{ payload: {} }], has_more: true, page_token: 'tok-1' };
  const flow = createRelayPageFlow({ cursor, meetingId: id, getBinding: () => 7 });
  const first = flow.envelopeFor(page);
  assert.equal(first.protocolVersion, 2);
  assert.equal(first.bindingGeneration, 7);
  // 投递失败：下一轮拿到的是同一个不可变 envelope（operationId 不变）
  const retry = flow.envelopeFor(page);
  assert.equal(retry, first);
  assert.equal(retry.operationId, first.operationId);
  // 200 确认后游标前进、checkpoint 版本递增
  flow.confirm();
  assert.equal(cursor.token, 'tok-1');
  assert.equal(flow.checkpointVersion, 1);
  const next = flow.envelopeFor({ events: [], has_more: false });
  assert.notEqual(next.operationId, first.operationId);
  assert.equal(next.expectedCheckpointVersion, 2);
  assert.equal(next.cursorBefore.page_token, 'tok-1');
  // 换代（409）后放弃未确认页面，新世代重建
  flow.discard();
  assert.equal(flow.pending, null);
});

test('HTTP 语义：unknown → 503 COMMIT_UNKNOWN 可重试；确定拒绝 → 503 不可重试', async (t) => {
  const r = createReceiver(t);
  const meetingId = r.store.list()[0].id;
  const base = {
    captions: r.captions,
    materials: { ingest: () => {} },
    engine: r.engine,
    getBindingGeneration: () => 3,
  };
  // unknown：提交阻塞，ACK 超时
  r.driver.blockCommit(meetingId);
  const env = r.envelope('op-h1', [r.item('待确认句', 's1')]);
  const unknown = await handleNativeEvents({ ...base, body: env, timeoutMs: 20 });
  assert.equal(unknown.status, 503);
  assert.equal(unknown.payload.code, 'COMMIT_UNKNOWN');
  assert.equal(unknown.payload.operationId, 'op-h1:ckpt');
  assert.equal(unknown.payload.retryable, true);
  // 提交恢复后同一 envelope 重发得到 200
  r.driver.commitGates.get(meetingId).open();
  await tick(10);
  const ok = await handleNativeEvents({ ...base, body: env, timeoutMs: 500 });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.persisted, true);
  // 确定拒绝：lane 故障关闭，重试等待得到 rejected → 503 不可重试
  const r2 = createReceiver(t);
  r2.driver.failNextCommits = 1;
  const rejected = await handleNativeEvents({
    captions: r2.captions,
    materials: { ingest: () => {} },
    engine: r2.engine,
    getBindingGeneration: () => 3,
    body: r2.envelope('op-h2', [r2.item('坏句', 's1')]),
    timeoutMs: 500,
  });
  assert.equal(rejected.status, 503);
  assert.equal(rejected.payload.retryable, false);
  assert.equal(typeof rejected.payload.code, 'string');
});

test('等待者满等可重试拒绝映射 503 retryable:true，未知错误保持 false', async (t) => {
  const r = createReceiver(t, { maxDurableWaiters: 1 });
  const meetingId = r.store.list()[0].id;
  const base = {
    captions: r.captions,
    materials: { ingest: () => {} },
    engine: r.engine,
    getBindingGeneration: () => 3,
  };
  r.driver.blockCommit(meetingId);
  const waiting = handleNativeEvents({ ...base, body: r.envelope('op-w1', [r.item('占位句', 's1')]), timeoutMs: 5000 });
  const limited = await handleNativeEvents({
    ...base,
    body: r.envelope('op-w2', [r.item('等待者满句', 's2')]),
    timeoutMs: 50,
  });
  assert.equal(limited.status, 503);
  assert.equal(limited.payload.code, 'WAITERS_FULL');
  assert.equal(limited.payload.retryable, true);
  r.driver.commitGates.get(meetingId).open();
  assert.equal((await waiting).status, 200);
  // 非 PersistenceError 的未知错误不声明可重试
  const r2 = createReceiver(t);
  const plainEngine = {
    submit: (...args) => r2.engine.submit(...args),
    submitBatch: (...args) => r2.engine.submitBatch(...args),
    loadMeeting: (...args) => r2.engine.loadMeeting(...args),
    durable: async (receipt) => {
      if (receipt.operationId === 'op-w3:ckpt') throw new Error('驱动原始异常');
      return r2.engine.durable(receipt);
    },
  };
  const r2meeting = r2.store.list()[0].id;
  r2.driver.blockCommit(r2meeting);
  const unknown = await handleNativeEvents({
    captions: r2.captions,
    materials: { ingest: () => {} },
    engine: plainEngine,
    getBindingGeneration: () => 3,
    body: r2.envelope('op-w3', [r2.item('未知错误句', 's1')]),
    timeoutMs: 50,
  });
  assert.equal(unknown.status, 503);
  assert.equal(unknown.payload.code, 'PERSISTENCE_REJECTED');
  assert.equal(unknown.payload.retryable, false);
  r2.driver.commitGates.get(r2meeting).open();
});

test('HTTP 语义：旧 generation → 409 STALE_BINDING；无引擎 → 200 且不含持久化声明', async (t) => {
  const r = createReceiver(t);
  const stale = await handleNativeEvents({
    captions: r.captions,
    materials: { ingest: () => {} },
    engine: r.engine,
    getBindingGeneration: () => 4,
    body: r.envelope('op-i1', [r.item('旧世代句', 's1')]),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.payload.code, 'STALE_BINDING');
  assert.equal(stale.payload.retryable, false);

  const plain = createReceiver(t, { withEngine: false });
  const v1 = await handleNativeEvents({
    captions: plain.captions,
    materials: { ingest: () => {} },
    engine: null,
    getBindingGeneration: () => 1,
    body: {
      meetingId: id,
      events: [
        {
          payload: {
            meeting: { id, meeting_no: no },
            activity_event_type: 'transcript_received',
            transcript_received_items: [plain.item('内存投影句', 's9')],
          },
        },
      ],
    },
  });
  assert.equal(v1.status, 200);
  assert.equal(v1.payload.persisted, undefined);
  assert.equal(plain.session.latestTranscript().length, 1);
  // v2 body 落在无引擎部署：仍走内存投影，响应不含持久化声明
  const v2body = await handleNativeEvents({
    captions: plain.captions,
    materials: { ingest: () => {} },
    engine: null,
    getBindingGeneration: () => 1,
    body: plain.envelope('op-i2', [plain.item('无引擎句', 's10')]),
  });
  assert.equal(v2body.status, 200);
  assert.equal(v2body.payload.persisted, undefined);
});

test('重复批次重试不因 durable 等待者满而取消共享写（HTTP 层只取消 ACK 等待）', async (t) => {
  const r = createReceiver(t);
  const meetingId = r.store.list()[0].id;
  await tick(10);
  const baseline = r.engine.status().lanes[meetingId].committedThroughSeq;
  r.driver.blockCommit(meetingId);
  const env = r.envelope('op-j1', [r.item('共享写句', 's1')]);
  const first = await handleNativeEvents({
    captions: r.captions,
    materials: { ingest: () => {} },
    engine: r.engine,
    getBindingGeneration: () => 3,
    body: env,
    timeoutMs: 20,
  });
  assert.equal(first.status, 503);
  // 共享写仍在队列中，未被 ACK 超时取消（字幕序未推进过 baseline）
  assert.equal(r.engine.status().lanes[meetingId].committedThroughSeq, baseline);
  assert.ok(r.engine.status().lanes[meetingId].acceptedThroughSeq >= baseline + 1);
  r.driver.commitGates.get(meetingId).open();
  await tick(10);
  assert.ok(r.engine.status().lanes[meetingId].committedThroughSeq >= baseline + 2);
});

test('the native relay application entry executes the relay argument guard', () => {
  const entry = fileURLToPath(new URL('../apps/feishu/relay.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [entry, 'native'], { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: node native-relay\.mjs/);
});
