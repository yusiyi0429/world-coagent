const timestamp = (value) => {
  const n = typeof value === 'number' ? value : /^\d{13}$/.test(value || '') ? Number(value) : Date.parse(value);
  if (!Number.isFinite(n)) throw Error('Invalid caption timestamp');
  return n;
};

const OPERATION_ID_MAX = 200;
// 批次登记缓存上限（进程内去重窗口；重启后依赖引擎回执查证原 receipt）。
const BATCH_CACHE_MAX = 1000;

// One authenticated relay, scoped to one live meeting. OAuth stays on its owner’s machine.
export class NativeCaptions {
  constructor({ loop, meetingNo, selfId, clock = Date.now, leaseMs = 6000 } = {}) {
    Object.assign(this, { loop, meetingNo, selfId, clock, leaseMs });
    this.connection = null;
    this.seen = new Map();
    this.metrics = { received: 0, duplicates: 0, selfFiltered: 0, revisions: 0, checkpointFailed: 0 };
    // 协议 v2 批次登记：operationId → 原 receipt。进程内缓存，重启后依赖引擎回执查证。
    this.batches = new Map();
    this.checkpointVersion = 0;
  }
  start({ meetingId, meetingNo, startedAt = this.clock() }) {
    if (
      meetingNo !== this.meetingNo ||
      !/^\d{15,22}$/.test(meetingId) ||
      !this.selfId ||
      !Number.isFinite(startedAt) ||
      Math.abs(startedAt - this.clock()) > 10000
    )
      throw Error('Unexpected native caption meeting');
    if (this.connection?.meetingId === meetingId) return this.state();
    if (this.connection?.meetingId !== meetingId) this.seen.clear();
    this.connection = { meetingId, startedAt, lastPollAt: this.clock() };
    this.loop.setInputMode('feishu_native');
    return this.state();
  }
  ingest(body) {
    // 协议 v2 envelope 走整批验证 + 原 receipt 等待路径；旧 v1 形状保持兼容。
    if (body && body.protocolVersion === 2) return this.ingestV2(body);
    const c = this.connection;
    if (!c || c.meetingId !== body?.meetingId || !Array.isArray(body.events) || body.events.length > 100)
      throw Error('Unexpected caption batch');
    const captions = this.collectCaptions(body.meetingId, body.events);
    return this.acceptCaptions(c, captions, {});
  }
  // v2 整批验证（含跨会身份）：零副作用。HTTP 层按 6.2 顺序先验证、再查原 receipt、
  // 再复核 generation，因此验证与接纳拆开暴露。
  verifyBatch(body) {
    const c = this.connection;
    if (!c || typeof body !== 'object') throw Error('Unexpected caption batch');
    if (c.meetingId !== body.meetingId || !Array.isArray(body.events) || body.events.length > 100)
      throw Error('Unexpected caption batch');
    if (
      typeof body.instanceId !== 'string' ||
      !body.instanceId ||
      !Number.isInteger(body.bindingGeneration) ||
      body.bindingGeneration < 0 ||
      typeof body.operationId !== 'string' ||
      !body.operationId ||
      body.operationId.length > OPERATION_ID_MAX ||
      !Number.isInteger(body.expectedCheckpointVersion) ||
      body.expectedCheckpointVersion < 1 ||
      body.cursorBefore === null ||
      typeof body.cursorBefore !== 'object' ||
      Array.isArray(body.cursorBefore) ||
      body.cursorAfter === null ||
      typeof body.cursorAfter !== 'object' ||
      Array.isArray(body.cursorAfter)
    )
      throw Error('Unexpected caption envelope');
    // 整批验证（含跨会身份）在接纳之前：任何一条非法都不产生任何投影或入队副作用。
    return { captions: this.collectCaptions(body.meetingId, body.events) };
  }
  // 原 receipt 查询：命中说明该 envelope 已接纳过；重复不等于成功，调用方仍要等待原提交的真实结果。
  batchOf(operationId) {
    return this.batches.get(operationId) ?? null;
  }
  ingestV2(body) {
    const { captions } = this.verifyBatch(body);
    const known = this.batchOf(body.operationId);
    if (known) return { ...this.state(), protocol: 'v2', receipt: { ...known.receipt } };
    return this.acceptBatch(body, captions);
  }
  // v2 同步接纳：envelope 存在时批末追加 checkpoint 并登记原 receipt。
  acceptBatch(body, captions) {
    return this.acceptCaptions(this.connection, captions, { envelope: body });
  }
  // 两协议共用的逐事件验证：整批全部通过后才返回候选字幕列表。
  collectCaptions(meetingId, events) {
    const captions = [];
    for (const event of events) {
      const p = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
      if (!p || p.meeting?.id !== meetingId || p.meeting?.meeting_no !== this.meetingNo)
        throw Error('Cross-meeting caption rejected');
      if (p.activity_event_type !== 'transcript_received') continue;
      for (const item of p.transcript_received_items || []) {
        const startMs = timestamp(item.start_time_ms),
          endMs = timestamp(item.end_time_ms);
        if (
          typeof item.sentence_id !== 'string' ||
          !item.sentence_id ||
          !item.speaker?.id ||
          typeof item.text !== 'string' ||
          !item.text.trim() ||
          item.text.length > 20000 ||
          endMs < startMs
        )
          throw Error('Invalid native caption');
        captions.push({
          key: item.speaker.id + ':' + item.sentence_id,
          participantId: item.speaker.id,
          participantName: item.speaker.user_name || '',
          text: item.text.trim(),
          startMs,
          endMs,
          final: true,
        });
      }
    }
    return captions;
  }
  // 批内筛选与修订判定：seenView 提供「已接纳字幕」的可见视图（跨批命中读 this.seen，
  // 批内命中读本地 overlay）。onSelected 供逐条接纳路径在每条判定后立即落库并修正视图，
  // 使同批同句修订仍能链接到前一条的事件 id。
  selectCaptions(c, captions, seenView, onSelected = null) {
    const selected = [];
    for (const item of captions.sort((a, b) => a.startMs - b.startMs)) {
      if (item.participantId === this.selfId) {
        this.metrics.selfFiltered++;
        continue;
      }
      // Do not replay pre-relay history or duplicate the previous ASR input.
      if (item.endMs < c.startedAt || item.endMs > this.clock() + 10000) continue;
      const previous = seenView.get(item.key);
      if (previous?.text === item.text) {
        this.metrics.duplicates++;
        continue;
      }
      if (previous) this.metrics.revisions++;
      const { key, ...entry } = item;
      // 批内前序条目尚未有事件 id，改用批内序号引用；跨批修订仍用已知事件 id。
      const revisionOf = previous?.id ?? null;
      const revisionOfIndex = previous && previous.id == null ? previous.index : null;
      const index = selected.length;
      seenView.set(item.key, { text: item.text, index });
      // Feishu's event API can publish live captions 10-20 seconds after speech.
      // The relay start boundary already excludes history; do not silently discard
      // a still-current named question merely because platform publication is slow.
      const result = {
        key,
        text: item.text,
        entry: { ...entry, source: 'feishu_native', revisionOf },
        revisionOfIndex,
        contextOnly: this.clock() - item.endMs > 60000,
        operationId: null,
        index,
      };
      selected.push(result);
      onSelected?.(result);
    }
    return selected;
  }
  // v2 批末 checkpoint：与字幕事件同批保存，供 relay 收 200 后推进游标与重启恢复。
  checkpointPlan(envelope) {
    return {
      operationId: `${envelope.operationId}:ckpt`,
      payload: {
        operationId: envelope.operationId,
        instanceId: envelope.instanceId,
        bindingGeneration: envelope.bindingGeneration,
        checkpointVersion: envelope.expectedCheckpointVersion,
        cursorBefore: envelope.cursorBefore,
        cursorAfter: envelope.cursorAfter,
      },
    };
  }
  // 同步接纳：v1 逐条落投影；v2 把本批全部字幕事件 + 批末 checkpoint 作为一批提交（同一次 commitBatch）。
  acceptCaptions(c, captions, { envelope = null } = {}) {
    const recovering = this.loop.inputMode !== 'feishu_native';
    if (recovering && !this.loop.lowLatencyQuestions) c.startedAt = this.clock();
    if (recovering)
      this.loop.session.append('transcript.recovered', {
        source: 'feishu_native',
        gapStartMs: c.lastPollAt,
        recoveredAt: this.clock(),
        backfill: 'context_only',
      });
    this.loop.setInputMode('feishu_native');
    c.lastPollAt = this.clock();
    if (!envelope) {
      // 逐条接纳：每条判定后立即落库并修正 seen，同批同句修订仍链接到前一条事件 id。
      this.selectCaptions(c, captions, this.seen, (item) => {
        const event = this.loop.transcript(item.entry, this.loop.epoch, { contextOnly: item.contextOnly });
        if (event.id) {
          this.seen.set(item.key, { id: event.id, text: item.text });
          this.metrics.received++;
          this.metrics.lastCaptionLagMs = this.clock() - item.entry.endMs;
        }
        if (this.seen.size > 20000) this.seen.delete(this.seen.keys().next().value);
      });
      return this.state();
    }
    const overlay = new Map(this.seen);
    const selected = this.selectCaptions(c, captions, overlay);
    if (selected.length === 0) return { ...this.state(), protocol: 'v2', receipt: null };
    const items = selected.map((item, index) => ({
      ...item.entry,
      revisionOfIndex: item.revisionOfIndex,
      contextOnly: item.contextOnly,
      operationId: `${envelope.operationId}#${index}`,
    }));
    // 整批一次提交：checkpoint 未被接纳时本批不接纳，异常上抛给 HTTP 层，绝不宣称持久化成功。
    let result;
    try {
      result = this.loop.transcriptBatch(items, this.loop.epoch, { checkpoint: this.checkpointPlan(envelope) });
    } catch (error) {
      this.metrics.checkpointFailed++;
      throw error;
    }
    selected.forEach((item, index) => {
      const event = result.results[index];
      if (!event?.id) return;
      this.seen.set(item.key, { id: event.id, text: item.text });
      this.metrics.received++;
      this.metrics.lastCaptionLagMs = this.clock() - item.entry.endMs;
    });
    if (this.seen.size > 20000) this.seen.delete(this.seen.keys().next().value);
    const receipt = result.receipt ? { operationId: result.receipt.operationId, meetingId: c.meetingId } : null;
    this.checkpointVersion = Math.max(this.checkpointVersion, envelope.expectedCheckpointVersion);
    // 只有拿到权威 receipt 才登记原批次：无引擎时无可回执的原结果，重复批次走 seen 去重。
    if (receipt) {
      this.batches.set(envelope.operationId, {
        receipt: { ...receipt },
        bindingGeneration: envelope.bindingGeneration,
      });
      if (this.batches.size > BATCH_CACHE_MAX) this.batches.delete(this.batches.keys().next().value);
    }
    return { ...this.state(), protocol: 'v2', receipt: receipt ? { ...receipt } : null };
  }
  tick() {
    if (
      this.connection &&
      this.loop.inputMode === 'feishu_native' &&
      this.clock() - this.connection.lastPollAt > this.leaseMs
    ) {
      this.loop.setInputMode('asr');
      this.loop.session.append('transcript.gap', { reason: 'native_caption_relay_timeout', fallback: 'asr' });
    }
  }
  stop() {
    this.connection = null;
    this.loop.setInputMode('asr');
  }
  state() {
    return {
      mode: this.loop.inputMode,
      meetingId: this.connection?.meetingId || null,
      lastPollAt: this.connection?.lastPollAt || null,
      ...this.metrics,
      // 修订身份 provider contract unverified：未核验稳定修订 ID 前，跨页修订链可能含回退文本，如实标注 degraded。
      ...(this.metrics.revisions > 0 ? { degraded: 'revision_identity_unverified' } : {}),
    };
  }
}

// Fast/slow mode: Feishu captions are context only (speaker names, better text); the realtime
// volc transcript keeps driving wake-up and questions, so it never waits 10-20 s for captions.
// onEntry also sees each caption (e.g. the in-meeting fact correction); it never affects the transcript.
export function contextOnlyLoop(getSession, onEntry = null) {
  return {
    epoch: 0,
    inputMode: 'asr',
    lowLatencyQuestions: true,
    get session() {
      return getSession();
    },
    setInputMode(mode) {
      this.inputMode = mode;
    },
    // 门控语义：只有被 session 接纳的条目（event.id 非空）才触发 onEntry；
    // 被忽略的迟到条目（如 reset 后早于新上下文）不得进入纠错等下游回调。
    // options.operationId 透传持久化幂等身份（协议 v2 整批绑定原 receipt 使用）。
    transcript(entry, epoch = null, { contextOnly = false, operationId = null } = {}) {
      const event = getSession().transcript(entry, { operationId });
      if (event.id === null) return event;
      try {
        onEntry?.(entry);
      } catch {}
      return event;
    },
    // 批量入口：整批（含 checkpoint）一次提交；门控语义与单条 transcript 一致。
    transcriptBatch(items, epoch = null, { checkpoint = null } = {}) {
      const result = getSession().transcriptBatch(items, { checkpoint });
      result.results.forEach((event, index) => {
        if (!event?.id) return;
        try {
          onEntry?.(items[index]);
        } catch {}
      });
      return result;
    },
  };
}
