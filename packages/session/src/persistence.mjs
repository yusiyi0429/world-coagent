import { createHash, randomUUID } from 'node:crypto';

// close 期间检查队列是否排空的轮询间隔；只为让出事件循环，不承担 I/O 语义。
const CLOSE_POLL_INTERVAL_MS = 2;

// 3.4 有界预算默认值（初值，压测后校准）。in-flight 与 unknown 均计入同一预算。
// loadMeeting/readEvents 属于驱动接口的一部分，由 T5 接线时用于 hydration 与历史分页，本切片不调用。
export const DEFAULT_LIMITS = {
  globalMaxEvents: 4096,
  globalMaxBytes: 16 * 1024 * 1024,
  meetingMaxEvents: 2048,
  meetingMaxBytes: 8 * 1024 * 1024,
  batchMaxEvents: 128,
  batchMaxBytes: 256 * 1024,
  reserveEvents: 64,
  reserveBytes: 256 * 1024,
  maxDurableWaiters: 256,
  readPageEvents: 256,
  readPageBytes: 512 * 1024,
  recoveryRetryMs: 200,
};

const STRUCTURE_BYTES = 16;
const NUMBER_BYTES = 8;
const BOOLEAN_BYTES = 4;
const NULL_BYTES = 4;
const TYPE_MAX_LENGTH = 200;

export class PersistenceError extends Error {
  constructor(code, message, { retryable = false, cause = null } = {}) {
    super(message);
    this.name = 'PersistenceError';
    this.code = code;
    this.retryable = retryable;
    if (cause !== null) this.cause = cause;
  }
}

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// 有界遍历计费：按结构直接累计字节数，禁止先 stringify 再判断大小。
// 非可持久化类型（函数、undefined、非普通对象、非有限数字）在此处一并拒绝。
function valueBytes(value) {
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new PersistenceError('INVALID_PLAN', '负载含非有限数字');
    return NUMBER_BYTES;
  }
  if (typeof value === 'boolean') return BOOLEAN_BYTES;
  if (value === null) return NULL_BYTES;
  if (Array.isArray(value)) {
    let total = STRUCTURE_BYTES;
    for (const item of value) total += valueBytes(item);
    return total;
  }
  if (isPlainObject(value)) {
    let total = STRUCTURE_BYTES;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) throw new PersistenceError('INVALID_PLAN', '负载含 undefined 字段');
      total += Buffer.byteLength(key) + valueBytes(item);
    }
    return total;
  }
  throw new PersistenceError('INVALID_PLAN', '负载含不可持久化类型');
}

function deepFreeze(value) {
  if (Array.isArray(value)) for (const item of value) deepFreeze(item);
  else if (isPlainObject(value)) for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}

// 稳定序列化只用于 requestHash 计算，不用于容量计费。
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(value[key]))
      .join(',') +
    '}'
  );
}

function computeRequestHash(meetingId, type, payload) {
  return createHash('sha256').update(canonical({ meetingId, type, payload })).digest('hex');
}

function validatePlan(plan) {
  if (!isPlainObject(plan)) throw new PersistenceError('INVALID_PLAN', 'plan 必须是普通对象');
  if (typeof plan.type !== 'string' || !plan.type || plan.type.length > TYPE_MAX_LENGTH) {
    throw new PersistenceError('INVALID_PLAN', '缺少有效事件类型');
  }
  if (plan.payload !== undefined && !isPlainObject(plan.payload)) {
    throw new PersistenceError('INVALID_PLAN', 'payload 必须是普通对象');
  }
  if (plan.terminal !== undefined && typeof plan.terminal !== 'boolean') {
    throw new PersistenceError('INVALID_PLAN', 'terminal 必须是布尔值');
  }
  if (
    plan.operationId !== undefined &&
    (typeof plan.operationId !== 'string' || !plan.operationId || plan.operationId.length > TYPE_MAX_LENGTH)
  ) {
    throw new PersistenceError('INVALID_PLAN', 'operationId 必须是非空字符串');
  }
  // 调用方事件身份（store 传入）：id 与 meeting 内 seq 必须合法，引擎不得改写。
  if (
    plan.eventId !== undefined &&
    (typeof plan.eventId !== 'string' || !plan.eventId || plan.eventId.length > TYPE_MAX_LENGTH)
  ) {
    throw new PersistenceError('INVALID_PLAN', 'eventId 必须是非空字符串');
  }
  if (plan.seq !== undefined && (!Number.isSafeInteger(plan.seq) || plan.seq < 1)) {
    throw new PersistenceError('INVALID_PLAN', 'seq 必须是正整数');
  }
}

function createLane(meetingId, nextSeq = 1) {
  return {
    meetingId,
    state: 'open',
    queue: [],
    queuedBytes: 0,
    nextSeq,
    acceptedThroughSeq: 0,
    committedThroughSeq: 0,
    pumping: false,
    inFlight: null,
    retryTimer: null,
    rejectedCode: null,
    rejectedOps: [],
  };
}

// storageKind 为引擎声明的存储类型（用于 7.3 恢复标记的 source 字段），不探测真实驱动。
export function createPersistenceEngine({ driver, limits = {}, clock = Date.now, storageKind = 'postgres' } = {}) {
  if (!driver || typeof driver.commitBatch !== 'function' || typeof driver.lookupReceipt !== 'function') {
    throw new Error('持久化引擎缺少 commitBatch/lookupReceipt 驱动');
  }
  const bound = { ...DEFAULT_LIMITS, ...limits };
  const global = { queuedCount: 0, queuedBytes: 0, waiters: 0 };
  const lanes = new Map();
  const receipts = new Map();
  const waitersByOperation = new Map();
  // hydration 水位：loadMeeting 证明的已提交 seq。新 lane 的起始 seq 由此注入，
  // 保证重启后从该 meeting 的 high-water+1 继续（3.3）。
  const hydratedThrough = new Map();
  let accepting = true;
  let destroyed = false;

  const laneStartSeq = (meetingId) => Math.max(1, (hydratedThrough.get(meetingId) ?? 0) + 1);

  const scheduleRecovery = (lane) => {
    clearTimeout(lane.retryTimer);
    lane.retryTimer = setTimeout(() => attemptRecovery(lane), bound.recoveryRetryMs);
    lane.retryTimer.unref?.();
  };

  // 查无回执后的重发：lane 已转回 open，到期主动 pumpLane 用同一不可变批次重试。
  // 不能复用 attemptRecovery：它的入口守卫要求 state==='unknown'，转 open 后定时器会空转，
  // 只能靠后续 submit 偶然触发，丢失 COMMIT 的批次就永远停在缺口前。
  const scheduleRetry = (lane) => {
    clearTimeout(lane.retryTimer);
    lane.retryTimer = setTimeout(() => {
      lane.retryTimer = null;
      if (!destroyed && lane.state === 'open' && lane.queue.length > 0) pumpLane(lane);
    }, bound.recoveryRetryMs);
    lane.retryTimer.unref?.();
  };

  const removeWaiter = (operationId, entry) => {
    const set = waitersByOperation.get(operationId);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0) waitersByOperation.delete(operationId);
  };

  const settleWaiter = (operationId, entry, action) => {
    if (entry.timer) clearTimeout(entry.timer);
    removeWaiter(operationId, entry);
    global.waiters -= 1;
    action();
  };

  const notifyResolved = (operationId, action) => {
    const set = waitersByOperation.get(operationId);
    if (!set) return;
    for (const entry of [...set]) settleWaiter(operationId, entry, () => action(entry));
  };

  const releaseCapacity = (lane, count, bytes) => {
    global.queuedCount -= count;
    global.queuedBytes -= bytes;
    lane.queuedBytes -= bytes;
  };

  // 已证明提交的操作按序落 committed：更新 receipt、释放容量、唤醒等待者，并从队首移除。
  const commitOps = (lane, ops, resultOf) => {
    for (const op of ops) {
      op.record.state = 'committed';
      op.record.result = resultOf(op);
      lane.committedThroughSeq = op.seq;
      releaseCapacity(lane, 1, op.bytes);
      notifyResolved(op.operationId, (entry) => entry.resolve({ status: 'committed', result: op.record.result }));
    }
    lane.queue.splice(0, ops.length);
  };

  // 数据库确定拒绝（或内容冲突）：lane 故障关闭。坏事件保留在队列与状态中，容量不释放，
  // 缺口之后的事件不再发送，也不跨缺口宣称连续提交。
  const closeLane = (lane, error) => {
    lane.state = 'closed';
    lane.rejectedCode = error.code;
    const badOps = lane.inFlight ? [...lane.inFlight] : lane.queue.length ? [lane.queue[0]] : [];
    lane.rejectedOps = badOps;
    lane.inFlight = null;
    for (const op of badOps) {
      op.record.state = 'rejected';
      op.record.error = error;
      notifyResolved(op.operationId, (entry) => entry.reject(error));
    }
  };

  const normalizeDriverError = (error) => {
    const code =
      typeof error?.code === 'string' && /^[A-Z0-9_]{1,60}$/.test(error.code) ? error.code : 'DRIVER_REJECTED';
    return new PersistenceError(code, '数据库确定拒绝提交', { retryable: false, cause: error });
  };

  // unknown 恢复：优先 lookupReceipt 查证队首操作；查到同 hash 回执即证明该批已原子提交，
  // 按回执 expectedThroughSeq 落 committed 后从缺口处按序续传；查无回执则用相同不可变批次
  // 幂等重试；查询仍不可达则保持冻结，按间隔再试。unknown 期间该 lane 批次一律不发送。
  const attemptRecovery = async (lane) => {
    if (destroyed || lane.state !== 'unknown' || lane.queue.length === 0) return;
    const first = lane.queue[0];
    try {
      const found = await driver.lookupReceipt({
        meetingId: lane.meetingId,
        operationId: first.operationId,
        requestHash: first.requestHash,
      });
      if (destroyed || lane.state !== 'unknown') return;
      if (found) {
        if (found.requestHash !== first.requestHash) {
          closeLane(lane, new PersistenceError('IDEMPOTENCY_CONFLICT', '回执与请求内容不一致', { retryable: false }));
          return;
        }
        const through = Number.isFinite(found.expectedThroughSeq) ? found.expectedThroughSeq : first.seq;
        const proven = [];
        for (const op of lane.queue) {
          if (op.seq > through) break;
          proven.push(op);
        }
        commitOps(lane, proven, () => found.result);
        lane.inFlight = null;
        lane.state = 'open';
        pumpLane(lane);
        return;
      }
      // 查无回执：提交未确认发生；转回 open 并延后用相同批次重试，避免与持续故障形成热循环。
      // 再次 unknown 时由 handleCommitFailure 重新冻结并按间隔恢复。
      lane.inFlight = null;
      lane.state = 'open';
      scheduleRetry(lane);
    } catch {
      // 回执查询不可达：结果仍未知，保持冻结重试。
      if (!destroyed && lane.state === 'unknown') scheduleRecovery(lane);
    }
  };

  const handleCommitFailure = (lane, batch, error) => {
    if (error && error.unknown === true) {
      // COMMIT 后结果不确定：冻结 lane，保留原批次与 receipt，等待回执查证。
      lane.state = 'unknown';
      attemptRecovery(lane);
      return 'unknown';
    }
    closeLane(lane, normalizeDriverError(error));
    return 'rejected';
  };

  const applyCommitResponse = (lane, batch, response) => {
    const results = Array.isArray(response?.results) ? response.results : null;
    if (!results) {
      // 协议形状不符视为结果未知，走回执查证路径，不误判为确定拒绝。
      lane.state = 'unknown';
      attemptRecovery(lane);
      return 'unknown';
    }
    const byId = new Map(results.map((entry) => [entry.operationId, entry]));
    for (const op of batch) {
      const entry = byId.get(op.operationId);
      if (!entry) {
        lane.state = 'unknown';
        attemptRecovery(lane);
        return 'unknown';
      }
      // 同 ID 不同 hash 属内容冲突，按确定拒绝处理；同 hash 则命中幂等，返回原结果。
      if (typeof entry.requestHash === 'string' && entry.requestHash !== op.requestHash) {
        closeLane(lane, new PersistenceError('IDEMPOTENCY_CONFLICT', '回执与请求内容不一致', { retryable: false }));
        return 'rejected';
      }
    }
    commitOps(lane, batch, (op) => byId.get(op.operationId).result);
    lane.inFlight = null;
    return 'committed';
  };

  const commitLaneBatch = async (lane, batch) => {
    lane.inFlight = batch;
    const request = {
      meetingId: lane.meetingId,
      operations: batch.map((op) => ({
        operationId: op.operationId,
        requestHash: op.requestHash,
        seq: op.seq,
        event: op.event,
      })),
      expectedThroughSeq: batch[batch.length - 1].seq,
    };
    try {
      const response = await driver.commitBatch(request);
      return applyCommitResponse(lane, batch, response);
    } catch (error) {
      return handleCommitFailure(lane, batch, error);
    }
  };

  // 取下一个提交批次：按事件数与字节上限截断，但不得切断 submitBatch 的原子组。
  // 组内事件必须落在同一次 commitBatch；接纳时已保证单个组不超上限，故回退后整组仍可提交。
  const takeBatch = (lane) => {
    const batch = [];
    let batchBytes = 0;
    let groupStart = 0;
    for (const op of lane.queue) {
      if (batch.length >= bound.batchMaxEvents || (batch.length > 0 && batchBytes + op.bytes > bound.batchMaxBytes))
        break;
      if (batch.length === 0 || op.group !== batch[batch.length - 1].group) groupStart = batch.length;
      batch.push(op);
      batchBytes += op.bytes;
    }
    const next = lane.queue[batch.length];
    if (next && next.group !== null && batch.length > 0 && batch[batch.length - 1].group === next.group) {
      const rest = lane.queue.slice(groupStart);
      const groupEnd = rest.findIndex((op) => op.group !== next.group);
      return groupEnd === -1 ? rest : rest.slice(0, groupEnd);
    }
    return batch;
  };

  // 单 lane 串行推进：同一 meeting 同时只有一个 in-flight 批次，保证 meeting 内 seq 顺序。
  async function pumpLane(lane) {
    if (lane.pumping) return;
    lane.pumping = true;
    try {
      while (!destroyed && lane.state === 'open' && lane.queue.length > 0) {
        const outcome = await commitLaneBatch(lane, takeBatch(lane));
        if (outcome !== 'committed') break;
      }
    } catch (error) {
      // 引擎内部异常按结果未知处理：冻结 lane 走回执恢复，不伪装成功。
      lane.state = 'unknown';
      scheduleRecovery(lane);
    } finally {
      lane.pumping = false;
      if (!destroyed && lane.state === 'open' && lane.queue.length > 0) pumpLane(lane);
    }
  }

  // 单个 plan 的接纳准备：校验、深复制冻结、请求哈希与字节计量，全程无状态变更。
  const preparePlan = (meetingId, plan) => {
    validatePlan(plan);
    // 引擎侧深复制并冻结：调用方后续修改 mutable payload 不影响已入队内容。
    const payload = deepFreeze(structuredClone(plan.payload ?? {}));
    const requestHash = computeRequestHash(meetingId, plan.type, payload);
    const bytes =
      STRUCTURE_BYTES +
      Buffer.byteLength('type') +
      Buffer.byteLength(plan.type) +
      Buffer.byteLength('payload') +
      valueBytes(payload);
    // 超过单批次上限的事件永远无法成批提交，接纳前直接拒绝。
    if (bytes > bound.batchMaxBytes)
      throw new PersistenceError('PAYLOAD_TOO_LARGE', '单事件超过批次字节上限', { retryable: false });
    return { plan, payload, requestHash, bytes };
  };

  // 整批同步原子接纳：全部校验、幂等去重与容量预留通过后才一次性安装。
  // 任一 plan 被拒都不留下半状态；整批同属一次 commitBatch，故超出单批次上限即确定拒绝。
  const acceptPlans = (meetingId, plans) => {
    if (!accepting) throw new PersistenceError('ENGINE_CLOSED', '引擎已关停，不再接纳新提交');
    if (typeof meetingId !== 'string' || !meetingId) throw new PersistenceError('INVALID_PLAN', '缺少会议编号');
    if (!Array.isArray(plans) || plans.length === 0)
      throw new PersistenceError('INVALID_PLAN', '批量接纳必须是非空 plan 数组');
    const prepared = plans.map((plan) => preparePlan(meetingId, plan));
    const seenIds = new Set();
    for (const item of prepared) {
      const operationId = item.plan.operationId;
      if (!operationId) continue;
      if (seenIds.has(operationId))
        throw new PersistenceError('INVALID_PLAN', '同一批次内出现重复 operationId', { retryable: false });
      seenIds.add(operationId);
    }
    // 幂等去重先于容量检查：重复输入绑定原 receipt，不重新作用，也不占新预算；重复不等于成功，
    // durable 仍要等待原提交的真实结果。
    const known = prepared.map((item) =>
      item.plan.operationId ? (receipts.get(item.plan.operationId) ?? null) : null,
    );
    for (const [index, record] of known.entries()) {
      if (!record) continue;
      if (record.requestHash !== prepared[index].requestHash) {
        throw new PersistenceError('IDEMPOTENCY_CONFLICT', '同一 operationId 携带不同内容', { retryable: false });
      }
    }
    const knownCount = known.filter(Boolean).length;
    if (knownCount > 0) {
      // 整批重复才可绑定原结果；部分重复说明调用方批次身份不一致，不能部分重复接纳。
      if (knownCount !== prepared.length)
        throw new PersistenceError('IDEMPOTENCY_CONFLICT', '批次内部分 operationId 已接纳', { retryable: false });
      return { duplicate: true, records: known };
    }
    const totalBytes = prepared.reduce((sum, item) => sum + item.bytes, 0);
    if (prepared.length > bound.batchMaxEvents)
      throw new PersistenceError('PAYLOAD_TOO_LARGE', '整批事件数超过单批次上限', { retryable: false });
    if (totalBytes > bound.batchMaxBytes)
      throw new PersistenceError('PAYLOAD_TOO_LARGE', '整批字节超过单批次上限', { retryable: false });
    const existing = lanes.get(meetingId);
    if (existing && existing.state === 'closed')
      throw new PersistenceError('LANE_CLOSED', '该会议写入通道已故障关闭', { retryable: false });
    const laneCount = existing ? existing.queue.length : 0;
    const laneBytes = existing ? existing.queuedBytes : 0;
    // 容量预留的原子性：全部检查在任意状态变更之前完成，任一拒绝都不留下半状态。
    if (global.queuedCount + prepared.length > bound.globalMaxEvents)
      throw new PersistenceError('QUEUE_FULL', '全局待提交条数已满', { retryable: true });
    if (global.queuedBytes + totalBytes > bound.globalMaxBytes)
      throw new PersistenceError('QUEUE_BYTES_FULL', '全局待提交字节已满', { retryable: true });
    if (laneCount + prepared.length > bound.meetingMaxEvents)
      throw new PersistenceError('QUEUE_FULL', '单会议待提交条数已满', { retryable: true });
    if (laneBytes + totalBytes > bound.meetingMaxBytes)
      throw new PersistenceError('QUEUE_BYTES_FULL', '单会议待提交字节已满', { retryable: true });
    if (prepared.some((item) => !item.plan.terminal)) {
      // 终态控制预留：普通事件不得占用预算尾部，确保 stop/leave 等终态在故障期间仍可接纳。
      if (
        global.queuedCount + prepared.length > bound.globalMaxEvents - bound.reserveEvents ||
        global.queuedBytes + totalBytes > bound.globalMaxBytes - bound.reserveBytes
      ) {
        throw new PersistenceError('CONTROL_RESERVE_EXHAUSTED', '普通事件预算已满，仅终态控制事件可占用预留', {
          retryable: true,
        });
      }
    }
    const lane = existing ?? createLane(meetingId, laneStartSeq(meetingId));
    if (!existing) lanes.set(meetingId, lane);
    // 整批提交共享同一原子组标记：pump 取批时不切断该组，保证一次 commitBatch。
    const group = prepared.length > 1 ? { meetingId, size: prepared.length } : null;
    const records = [];
    for (const item of prepared) {
      // 事件身份优先取调用方（store）提供的 eventId/seq；缺省才回退自造，保证投影与落库身份一致。
      const seq = item.plan.seq ?? lane.nextSeq;
      lane.nextSeq = Math.max(lane.nextSeq, seq + 1);
      const operationId = item.plan.operationId ?? randomUUID();
      const event = deepFreeze({
        id: item.plan.eventId ?? randomUUID(),
        meetingId,
        type: item.plan.type,
        at: clock(),
        seq,
        payload: item.payload,
      });
      const receipt = deepFreeze({
        operationId,
        meetingId,
        seq,
        expectedThroughSeq: seq,
        requestHash: item.requestHash,
      });
      const op = { operationId, requestHash: item.requestHash, seq, bytes: item.bytes, event, lane, group };
      op.record = {
        operationId,
        meetingId,
        seq,
        requestHash: item.requestHash,
        state: 'accepted',
        result: null,
        error: null,
        receipt,
        event,
      };
      receipts.set(operationId, op.record);
      // 一次性安装：accepted 状态发布内存登记并入 lane FIFO；提交走后台异步推进。
      lane.queue.push(op);
      lane.acceptedThroughSeq = seq;
      lane.queuedBytes += item.bytes;
      global.queuedCount += 1;
      global.queuedBytes += item.bytes;
      records.push(op.record);
    }
    pumpLane(lane);
    return { duplicate: false, records };
  };

  function submit(meetingId, plan) {
    const { records, duplicate } = acceptPlans(meetingId, [plan]);
    return { receipt: { ...records[0].receipt }, event: records[0].event, duplicate };
  }

  // 批量提交：整批同属一次 commitBatch，批次 receipt 以最后一条为等待锚点并列出整批身份。
  function submitBatch(meetingId, plans) {
    const { records, duplicate } = acceptPlans(meetingId, plans);
    const last = records[records.length - 1];
    const receipt = deepFreeze({ ...last.receipt, operationIds: records.map((record) => record.operationId) });
    return { receipt: { ...receipt }, events: records.map((record) => record.event), duplicate };
  }

  function durable(receipt, { timeoutMs } = {}) {
    const operationId = receipt?.operationId;
    const record = receipts.get(operationId);
    if (!record) return Promise.reject(new PersistenceError('UNKNOWN_RECEIPT', '未知回执', { retryable: false }));
    if (record.state === 'committed') return Promise.resolve({ status: 'committed', result: record.result });
    if (record.state === 'rejected') return Promise.reject(record.error);
    // 等待者计入全局预算：超限只拒绝新等待，不取消已接纳的共享写。
    if (global.waiters + 1 > bound.maxDurableWaiters) {
      return Promise.reject(new PersistenceError('WAITERS_FULL', 'durable 等待者已满', { retryable: true }));
    }
    return new Promise((resolve, reject) => {
      global.waiters += 1;
      const entry = { timer: null, resolve, reject };
      let set = waitersByOperation.get(operationId);
      if (!set) waitersByOperation.set(operationId, (set = new Set()));
      set.add(entry);
      if (Number.isFinite(timeoutMs)) {
        // 超时只取消本次等待：结果未知、可重试，共享写事务继续推进。
        entry.timer = setTimeout(() => {
          settleWaiter(operationId, entry, () => resolve({ status: 'unknown', operationId, retryable: true }));
        }, timeoutMs);
        entry.timer.unref?.();
      }
    });
  }

  function status() {
    const lanesStatus = {};
    const degraded = [];
    for (const lane of lanes.values()) {
      const entry = {
        state: lane.state,
        acceptedThroughSeq: lane.acceptedThroughSeq,
        committedThroughSeq: lane.committedThroughSeq,
      };
      if (lane.state === 'closed') {
        entry.code = lane.rejectedCode;
        entry.rejected = lane.rejectedOps.map((op) => ({ operationId: op.operationId, seq: op.seq }));
      }
      lanesStatus[lane.meetingId] = entry;
      if (lane.state === 'unknown') degraded.push(`lane_unknown:${lane.meetingId}`);
    }
    for (const lane of lanes.values()) {
      if (lane.state === 'closed') degraded.push(`lane_closed:${lane.meetingId}`);
    }
    return {
      global: { queuedCount: global.queuedCount, queuedBytes: global.queuedBytes, waiters: global.waiters },
      lanes: lanesStatus,
      degraded: degraded.length ? degraded.join(',') : false,
    };
  }

  // close 的诚实语义：停止接纳后有期限 drain；到期仍未清空的队列如实列入 pending/unknown，
  // 绝不伪装 flush 完成。仍在等待的 durable 一律返回 unknown（结果未知、可重试）。
  async function close({ drainTimeoutMs = 0 } = {}) {
    accepting = false;
    const deadline = Date.now() + drainTimeoutMs;
    const isQuiet = () => [...lanes.values()].every((lane) => lane.queue.length === 0);
    while (Date.now() < deadline && !isQuiet())
      await new Promise((resolve) => setTimeout(resolve, CLOSE_POLL_INTERVAL_MS));
    destroyed = true;
    for (const lane of lanes.values()) clearTimeout(lane.retryTimer);
    for (const [operationId, set] of [...waitersByOperation]) {
      for (const entry of [...set]) {
        settleWaiter(operationId, entry, () => entry.resolve({ status: 'unknown', operationId, retryable: true }));
      }
    }
    const pending = [];
    const unknown = [];
    for (const lane of lanes.values()) {
      for (const op of lane.queue) {
        const summary = {
          operationId: op.operationId,
          meetingId: lane.meetingId,
          seq: op.seq,
          requestHash: op.requestHash,
        };
        if (lane.state === 'unknown') unknown.push(summary);
        else pending.push(summary);
      }
    }
    return { drained: pending.length === 0 && unknown.length === 0, pending, unknown };
  }

  // 分页历史读取的透传：实时链路只操作内存投影，历史查询经引擎走驱动分页（3.4 独立预算）。
  async function readEvents(meetingId, { page = null } = {}) {
    if (typeof meetingId !== 'string' || !meetingId) throw new PersistenceError('INVALID_PLAN', '缺少会议编号');
    if (typeof driver.readEvents !== 'function')
      throw new PersistenceError('DRIVER_UNSUPPORTED', '驱动未实现 readEvents', { retryable: false });
    return driver.readEvents({ meetingId, page, limit: { events: bound.readPageEvents, bytes: bound.readPageBytes } });
  }

  // 重启 hydration 的透传：返回权威侧该 meeting 的已提交水位与历史，供调用方 fail-closed 判断。
  // 同时把 high-water 记为该 lane 的起始 seq 基准（3.3：新事件从该 meeting 最大 seq+1 起）。
  async function loadMeeting(meetingId) {
    if (typeof meetingId !== 'string' || !meetingId) throw new PersistenceError('INVALID_PLAN', '缺少会议编号');
    if (typeof driver.loadMeeting !== 'function')
      throw new PersistenceError('DRIVER_UNSUPPORTED', '驱动未实现 loadMeeting', { retryable: false });
    const loaded = await driver.loadMeeting(meetingId);
    const through = Number(loaded?.committedThroughSeq);
    if (Number.isSafeInteger(through) && through >= 0) {
      hydratedThrough.set(meetingId, through);
      const lane = lanes.get(meetingId);
      if (lane) lane.nextSeq = Math.max(lane.nextSeq, through + 1);
    }
    return loaded;
  }

  return {
    submit,
    submitBatch,
    durable,
    status,
    close,
    readEvents,
    loadMeeting,
    storageKind: () => storageKind,
    driver,
  };
}
