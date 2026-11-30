import { randomUUID } from 'node:crypto';

// 内存投影存储：非权威，只服务实时链路的同步读写；持久化由注入的 persistence 承担。
export class MeetingStore {
  // path 兼容旧 SQLite 调用方（如 apps/feishu/runtime.mjs 传入文件路径），仅作投影标签，不落盘。
  // persistence 为引擎注入口：传入后 append 同步接纳时把不可变 plan 经 submit 入队并记录 receipt；
  // 引擎自身的 close 由调用方负责，store.close 不重复关闭。
  constructor(path = ':memory:', { clock = Date.now, persistence = null } = {}) {
    this.clock = clock;
    this.label = typeof path === 'string' ? path : ':memory:';
    this.persistence = persistence;
    this.meetings = new Map();
    this.eventsByMeeting = new Map();
    this.receipts = new Map();
    this.committedThrough = new Map();
    this.historyTruncatedByMeeting = new Map();
    // per-meeting seq 水位（3.3）：不以进程全局顺序为前提，hydrate 后从 high-water+1 继续。
    this.seqByMeeting = new Map();
    this.closed = false;
  }
  // 该 meeting 下一个可用的 seq；仅内存投影使用，权威 seq 由引擎按调用方传入值落库。
  nextSeqOf(meetingId) {
    return this.seqByMeeting.get(meetingId) ?? 1;
  }
  // 创建会议并接纳 meeting.created 事件；入参校验沿用旧契约。
  create({ title = '测试会议', meetingUrl = '' } = {}) {
    if (this.closed) throw new Error('存储已关闭，不能创建会议');
    title = String(title).trim().slice(0, 120) || '测试会议';
    if (meetingUrl && !/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(meetingUrl)) {
      throw new Error('请填写 Google Meet 会议链接');
    }
    const meeting = { id: randomUUID(), title, meetingUrl, createdAt: this.clock() };
    this.meetings.set(meeting.id, meeting);
    this.eventsByMeeting.set(meeting.id, []);
    this.append(meeting.id, 'meeting.created', { title, meetingUrl });
    return { ...meeting };
  }
  // 按创建时间倒序列出会议；稳定排序保证同刻会议保持创建顺序。
  list() {
    return [...this.meetings.values()].sort((a, b) => b.createdAt - a.createdAt).map((meeting) => ({ ...meeting }));
  }
  require(id) {
    const meeting = this.meetings.get(id);
    if (!meeting) throw new Error('会议不存在');
    return { ...meeting };
  }
  // 追加事件并立即分配稳定 id 与 per-meeting 单调 seq；投影非权威，崩溃即丢失。
  // 身份（event.id/seq）由 store 分配并经 plan 交给引擎落库，保证投影与权威身份一致（3.2/3.3）。
  // options.operationId 携带幂等身份：重复提交绑定原 receipt，不重新作用。
  // 引擎接纳在内存安装之前：引擎拒绝时投影零变更，接纳不留半状态。
  append(meetingId, type, payload, { operationId = null, terminal = false } = {}) {
    if (this.closed) throw new Error('存储已关闭，不能追加事件');
    this.require(meetingId);
    const seq = this.nextSeqOf(meetingId);
    const event = { id: randomUUID(), meetingId, type, at: this.clock(), payload };
    const stored = { ...event, seq };
    let receipt = null;
    if (this.persistence) {
      const submitted = this.persistence.submit(meetingId, {
        type,
        payload,
        eventId: stored.id,
        seq,
        ...(operationId ? { operationId } : {}),
        ...(terminal ? { terminal } : {}),
      });
      if (submitted.duplicate) {
        // 引擎已持有该 operationId 的原事件：绑定原 receipt，不重复投影、不推进 seq 水位。
        return { ...submitted.event, operationId: submitted.receipt.operationId };
      }
      receipt = submitted.receipt;
    }
    this.seqByMeeting.set(meetingId, seq + 1);
    this.eventsByMeeting.get(meetingId).push(stored);
    if (receipt) this.receipts.set(stored.id, { ...receipt });
    return receipt ? { ...stored, operationId: receipt.operationId } : { ...stored };
  }
  // 批量接纳的身份预分配：只计算 id/seq，不安装、不入队；失败不推进 seq 水位。
  // 批内身份先于 payload 构造产生，供同批 revisionOf 引用。
  allocateEvents(meetingId, count) {
    this.require(meetingId);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('批量事件数量无效');
    const base = this.nextSeqOf(meetingId);
    const identities = [];
    for (let index = 0; index < count; index += 1) identities.push({ id: randomUUID(), seq: base + index });
    return identities;
  }
  // 批量追加：整批经引擎一次 submitBatch 原子接纳后一次性安装投影。
  // entries 为 [{type,payload,identity:{id,seq},operationId?,terminal?}]；任一拒绝都不留半状态。
  appendBatch(meetingId, entries) {
    if (this.closed) throw new Error('存储已关闭，不能追加事件');
    this.require(meetingId);
    if (!Array.isArray(entries) || entries.length === 0) throw new Error('批量事件必须是非空数组');
    for (const entry of entries) {
      if (!entry || typeof entry.type !== 'string' || !entry.type) throw new Error('批量事件缺少类型');
      if (!entry.identity || typeof entry.identity.id !== 'string' || !Number.isSafeInteger(entry.identity.seq)) {
        throw new Error('批量事件缺少预分配身份');
      }
    }
    let receipt = null;
    if (this.persistence) {
      if (typeof this.persistence.submitBatch !== 'function')
        throw new Error('持久化引擎未实现 submitBatch，不能批量接纳');
      const submitted = this.persistence.submitBatch(
        meetingId,
        entries.map((entry) => ({
          type: entry.type,
          payload: entry.payload,
          eventId: entry.identity.id,
          seq: entry.identity.seq,
          ...(entry.operationId ? { operationId: entry.operationId } : {}),
          ...(entry.terminal ? { terminal: true } : {}),
        })),
      );
      // 整批重复：绑定原 receipt，不重复安装也不推进 seq 水位。
      if (submitted.duplicate)
        return {
          events: submitted.events.map((event) => ({ ...event })),
          receipt: { ...submitted.receipt },
          duplicate: true,
        };
      receipt = submitted.receipt;
    }
    const stored = entries.map((entry) => ({
      id: entry.identity.id,
      meetingId,
      type: entry.type,
      at: this.clock(),
      payload: entry.payload,
      seq: entry.identity.seq,
    }));
    this.seqByMeeting.set(meetingId, Math.max(...stored.map((event) => event.seq)) + 1);
    for (const event of stored) {
      this.eventsByMeeting.get(meetingId).push(event);
      if (receipt) this.receipts.set(event.id, { ...receipt });
    }
    return {
      events: stored.map((event) => ({ ...event })),
      receipt: receipt ? { ...receipt } : null,
      duplicate: false,
    };
  }
  // 查询某次接纳对应的持久化回执；无引擎时为 null。
  receiptOf(eventId) {
    return this.receipts.get(eventId) ?? null;
  }
  // 返回该会议事件副本（按接纳顺序）；外部修改副本不影响投影。
  evictExecutionProjection(meetingId, callIds) {
    this.require(meetingId);
    const removed = new Set(callIds);
    const events = this.eventsByMeeting.get(meetingId).filter((event) => {
      if (!event.type.startsWith('model.execution.') || !removed.has(event.payload.callId)) return true;
      this.receipts.delete(event.id);
      return false;
    });
    this.eventsByMeeting.set(meetingId, events);
  }
  events(meetingId) {
    this.require(meetingId);
    return this.eventsByMeeting.get(meetingId).map((event) => ({ ...event }));
  }
  // 异步分页读取权威历史：透传引擎，内存投影只覆盖活动上下文。
  async readEvents(meetingId, { page = null } = {}) {
    if (!this.persistence) throw new Error('未配置持久化引擎，无法读取历史');
    if (typeof meetingId !== 'string' || !meetingId) throw new Error('缺少会议编号');
    return this.persistence.readEvents(meetingId, { page });
  }
  // 先读取，后安装。飞书入口在安装前重新校验入会意图，过期请求不能切换当前会话。
  async prepareRestore({ contextReset, ...meeting }) {
    const { id } = meeting;
    if (this.meetings.has(id)) return null;
    const { committedThroughSeq: high } = await this.persistence.loadMeeting(id);
    if (!Number.isSafeInteger(high) || high < 1) throw new Error('Invalid recovery watermark');
    let page = String(Math.max(0, high - 256));
    const events = [];
    do {
      const result = await this.readEvents(id, { page });
      events.push(...result.events.filter((event) => event.seq <= high));
      const next = result.nextPage;
      if (next != null && Number(next) <= Number(page)) throw new Error('Invalid recovery cursor');
      page = next;
    } while (page != null && Number(page) < high);
    if (events.at(-1)?.seq !== high) throw new Error('Recovery history incomplete');
    if (contextReset) {
      const seq = Number(contextReset.seq);
      if (!Number.isSafeInteger(seq) || seq > high) throw new Error('Invalid recovery context');
      if (seq < events[0].seq) events.unshift({ ...contextReset, seq });
    }
    const readConversationEvents = this.persistence.driver?.readConversationEvents;
    const projected = readConversationEvents
      ? await readConversationEvents({ meetingId: id, contextId: contextReset?.id ?? id, throughSeq: high })
      : null;
    const combined = new Map(events.map((event) => [event.id, event]));
    for (const event of projected?.events ?? []) {
      if (event.meetingId !== id || !Number.isSafeInteger(event.seq) || event.seq > high)
        throw new Error('Invalid recovery message');
      combined.set(event.id, event);
    }
    return {
      meeting,
      events: [...combined.values()].sort((first, second) => first.seq - second.seq),
      high,
      historyTruncated: Boolean(projected?.truncated),
    };
  }
  installRestore({ meeting, events, high, historyTruncated = false }) {
    if (this.meetings.has(meeting.id)) throw new Error('Meeting already loaded');
    this.meetings.set(meeting.id, { ...meeting });
    this.eventsByMeeting.set(meeting.id, events);
    this.committedThrough.set(meeting.id, high);
    this.historyTruncatedByMeeting.set(meeting.id, historyTruncated);
    this.seqByMeeting.set(meeting.id, high + 1);
    return { ...meeting };
  }

  // 重启 hydration 的最小透传：读取权威侧已提交水位并记入 store 状态，
  // 同时把该 meeting 的下一 seq 推到 high-water+1，避免重启后复用已提交 seq。
  // 成功后追加一条 storage.hydrated 恢复标记（7.3）：committedThroughSeq 为恢复前水位，
  // source 取自引擎的存储类型（无声明时为 unknown）；标记本身也走引擎接纳，使恢复可被审计。
  // 失败时向调用方抛出且不留标记，由调用方按 fail-closed 拒绝开启持久模式。
  async hydrate(meetingId) {
    if (!this.persistence) throw new Error('未配置持久化引擎，无法恢复会议');
    this.require(meetingId);
    const loaded = await this.persistence.loadMeeting(meetingId);
    const through = Number(loaded?.committedThroughSeq);
    const high = Number.isSafeInteger(through) && through >= 0 ? through : 0;
    this.committedThrough.set(meetingId, high);
    this.seqByMeeting.set(meetingId, Math.max(this.nextSeqOf(meetingId), high + 1));
    const recoveredAt = this.clock();
    const marker = this.append(meetingId, 'storage.hydrated', {
      committedThroughSeq: high,
      recoveredAt,
      source: typeof this.persistence.storageKind === 'function' ? this.persistence.storageKind() : 'unknown',
    });
    return { committedThroughSeq: this.committedThrough.get(meetingId), marker };
  }
  // 关闭后禁止写入；已关闭状态可重复调用，保持幂等。
  // 引擎 close 由调用方负责，store 不重复关闭。
  close() {
    this.closed = true;
  }
}
