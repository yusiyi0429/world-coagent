import { reconcileTranscripts } from './transcript-context.mjs';
import { randomUUID } from 'node:crypto';
import { runStream } from './stream-session.mjs';
import { buildMessageModel, buildModelContext, projectionUuid } from './message-model.mjs';

const activeStatuses = new Set([
  'acknowledging',
  'retrieving',
  'reasoning',
  'synthesizing',
  'playing',
  'reporting_failure',
]);
const maxText = 20000;
const messageTypes = new Set([
  'answer.started',
  'answer.generated',
  'fastslow.question.accepted',
  'fastslow.answer.generated',
  'fastslow.answer.supplement_spoken',
  'fastslow.answer.delivered',
]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function text(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxText)
    throw new Error('文字不能为空，且不能超过20000字');
  return value.trim();
}

// Audio input and answer jobs have separate lifetimes. Cancelling one answer never stops ingestion.
export class MeetingSession {
  constructor(
    store,
    id,
    {
      answerer = null,
      player = null,
      acknowledger = null,
      validateAnswer = null,
      validateSources = null,
      runtimeState = null,
      onEvent = null,
      projectMessages = false,
      clock = Date.now,
      streamAnswers = false,
      prepareSpeech = null,
      segmentBoard = null,
      deferSpeechDuringAnswer = false,
      failureNotifier = null,
      progressNotifier = null,
      progressAfterMs = 12000,
      answerTimeoutMs = 150000,
      noticeTimeoutMs = 8000,
    } = {},
  ) {
    this.store = store;
    this.id = id;
    this.clock = clock;
    this.projectMessages = projectMessages;
    this.reasoningCalls = new Map();
    this.answerer = answerer;
    this.player = player;
    this.acknowledger = acknowledger;
    Object.assign(this, {
      streamAnswers,
      prepareSpeech,
      segmentBoard,
      deferSpeechDuringAnswer,
      failureNotifier,
      progressNotifier,
      progressAfterMs,
      answerTimeoutMs,
      noticeTimeoutMs,
    });
    store.require(id);
    this.capture = null;
    this.current = null;
    this.revision = 0;
    this.seenRequests = new Map();
    this.validateAnswer = validateAnswer;
    this.validateSources = validateSources;
    this.runtimeState = runtimeState;
    this.onEvent = onEvent;
    const reset = this.events().findLast((e) => e.type === 'context.reset');
    this.context = { id: reset?.id || null, seq: reset?.seq || 0, startedAt: reset?.payload.startedAt ?? null };
    this.openConversation =
      this.contextEvents().findLast((event) => event.payload?.scope?.contextId === (this.context.id || this.id))
        ?.payload.scope ?? null;
    for (const event of this.events()) {
      const p = event.payload;
      if (event.type === 'answer.started') this.seenRequests.set(p.requestId, p.answerId);
    }
    // A restart cannot establish whether a previous stream was audible. Never replay it automatically.
    const unfinished = new Map();
    for (const event of this.events()) {
      if (event.type === 'answer.started') unfinished.set(event.payload.answerId, event);
      if (['answer.completed', 'answer.stopped', 'answer.failed', 'answer.interrupted'].includes(event.type))
        unfinished.delete(event.payload.answerId);
    }
    for (const [answerId] of unfinished)
      this.append('answer.interrupted', { answerId, reason: 'service_restart', playback: 'unknown' });
    const pendingTools = new Map();
    for (const event of this.contextEvents()) {
      if (event.type === 'tool.call.started') pendingTools.set(event.payload.toolCallId, event.payload);
      if (event.type === 'tool.call.finished') pendingTools.delete(event.payload.toolCallId);
    }
    for (const payload of pendingTools.values())
      this.append(
        'tool.call.finished',
        {
          scope: payload.scope,
          turnId: payload.turnId,
          toolCallId: payload.toolCallId,
          status: 'unknown',
          result: { reason: 'service_restart' },
        },
        { terminal: true },
      );
  }
  events() {
    return this.store.events(this.id);
  }
  contextEvents() {
    return this.events().filter((e) => e.seq >= this.context.seq);
  }
  // options.operationId 透传持久化幂等身份：字幕批次等外部输入按原始操作绑定 receipt。
  append(type, payload, { operationId = null, terminal = false } = {}) {
    const turnId = payload?.answerId;
    if (this.projectMessages && messageTypes.has(type) && uuid.test(turnId || '') && payload.kind !== 'wake') {
      const contextId = this.context.id || this.id;
      if (this.openConversation?.contextId !== contextId) {
        const scope = {
          meetingId: this.id,
          sessionId: this.id,
          contextId,
          conversationId: projectionUuid([
            'nexus-projection-v2',
            this.id,
            this.id,
            contextId,
            'conversation',
            contextId,
          ]),
        };
        const opened = this.store.append(this.id, 'conversation.opened', { scope, projectionVersion: 2 });
        this.openConversation = scope;
        this.onEvent?.(opened);
      }
      const user = type === 'answer.started' || type === 'fastslow.question.accepted';
      payload = {
        ...payload,
        scope: this.openConversation,
        turnId,
        messageId: user
          ? projectionUuid(['nexus-projection-v2', this.id, this.id, contextId, 'user', turnId])
          : randomUUID(),
      };
    }
    const event = this.store.append(this.id, type, payload, { operationId, terminal });
    this.onEvent?.(event);
    return event;
  }
  recordReasoningTool(type, payload) {
    const scope = this.openConversation;
    const { answerId: turnId, toolCallId } = payload;
    if (!this.projectMessages || !scope || !uuid.test(turnId || '') || !uuid.test(toolCallId || '')) return;
    if (type === 'slow.started') {
      if (this.reasoningCalls.has(toolCallId)) return;
      const event = this.append('tool.call.started', {
        scope,
        turnId,
        toolCallId,
        callerMessageId: randomUUID(),
        name: 'ordinary_reasoning',
        arguments: { model: payload.model ?? null },
      });
      this.reasoningCalls.set(toolCallId, { scope, turnId });
      return event;
    }
    const status = { 'slow.finished': 'succeeded', 'slow.failed': 'failed', 'slow.cancelled': 'cancelled' }[type];
    const started = this.reasoningCalls.get(toolCallId);
    if (!status || started?.scope !== scope || started.turnId !== turnId) return;
    const event = this.append('tool.call.finished', {
      scope,
      turnId,
      toolCallId,
      status,
      result: {
        supplement: payload.supplement ?? null,
        relation: payload.relation ?? null,
        code: payload.code ?? null,
        reason: payload.reason ?? null,
      },
    });
    this.reasoningCalls.delete(toolCallId);
    return event;
  }
  messageWindow(limits) {
    const scope = this.openConversation;
    if (!scope) return { conversationId: null, messages: [], toolCalls: [], truncated: false };
    const model = buildMessageModel(
      scope.conversationId,
      this.contextEvents().filter((event) => event.payload?.scope?.conversationId === scope.conversationId),
    );
    const window = buildModelContext(scope.conversationId, model, limits);
    return { ...window, truncated: window.truncated || Boolean(this.store.historyTruncatedByMeeting?.get(this.id)) };
  }
  // 返回接纳事件的完整形状（含 operationId）：HTTP 保存型端点据此等待该 reset 的 receipt。
  resetContext(reason = 'user_reset') {
    this.stop('context_reset');
    this.cancelQuestion();
    this.current = null;
    this.revision++;
    const event = this.append('context.reset', { reason, startedAt: this.clock() });
    this.context = { id: event.id, seq: event.seq, startedAt: event.payload.startedAt };
    this.openConversation = null;
    this.reasoningCalls.clear();
    return event;
  }
  transcript(
    {
      participantId,
      participantName = '',
      text: content,
      startMs,
      endMs,
      final = true,
      revisionOf = null,
      source = null,
    },
    { operationId = null } = {},
  ) {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) throw new Error('转录时间无效');
    if (participantId == null || String(participantId) === '') throw new Error('缺少说话人编号');
    if (this.context.startedAt != null && startMs < this.context.startedAt) return { id: null, ignored: true };
    if (revisionOf && !this.events().some((e) => e.id === revisionOf && e.type === 'transcript.entry'))
      throw new Error('找不到被修订的转录');
    if (final) this.revision++;
    const event = this.append(
      'transcript.entry',
      {
        participantId: String(participantId),
        participantName: String(participantName).slice(0, 120),
        text: text(content),
        startMs,
        endMs,
        final: Boolean(final),
        revisionOf,
        ...(source ? { source } : {}),
      },
      { operationId },
    );
    this.settleTranscript({ final: Boolean(final) });
    return event;
  }
  // 批量转录接纳（方案 6.2 字幕整批）：一次 store.appendBatch 安装本批全部字幕与批末 checkpoint，
  // 保证二者落在同一次 commitBatch。items 形状同 transcript() 入参，另可带 revisionOfIndex
  // 指向同批前序条目（跨批修订仍用 revisionOf 事件 id）。
  // 返回 {events, results, receipt}：results 与 items 对齐，被上下文边界忽略的条目为 null。
  transcriptBatch(items, { checkpoint = null } = {}) {
    if (!Array.isArray(items)) throw new Error('批量转录必须是数组');
    const prepared = [];
    for (const item of items) {
      const {
        participantId,
        participantName = '',
        text: content,
        startMs,
        endMs,
        final = true,
        revisionOf = null,
        revisionOfIndex = null,
        source = null,
        operationId = null,
      } = item;
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) throw new Error('转录时间无效');
      if (participantId == null || String(participantId) === '') throw new Error('缺少说话人编号');
      if (revisionOf && !this.events().some((event) => event.id === revisionOf && event.type === 'transcript.entry'))
        throw new Error('找不到被修订的转录');
      prepared.push({
        participantId: String(participantId),
        participantName: String(participantName).slice(0, 120),
        content,
        startMs,
        endMs,
        final: Boolean(final),
        revisionOf,
        revisionOfIndex,
        source,
        operationId,
        ignored: this.context.startedAt != null && startMs < this.context.startedAt,
      });
    }
    const accepted = prepared.filter((entry) => !entry.ignored);
    if (accepted.length === 0 && !checkpoint) return { events: [], results: prepared.map(() => null), receipt: null };
    const identities = this.store.allocateEvents(this.id, accepted.length + (checkpoint ? 1 : 0));
    const idByIndex = new Map();
    let cursor = 0;
    const entries = [];
    prepared.forEach((entry, index) => {
      if (entry.ignored) return;
      const identity = identities[cursor];
      cursor += 1;
      idByIndex.set(index, identity.id);
      // 同批修订引用先在批内分配好的身份；跨批修订仍用已知事件 id。
      const revisionOf =
        entry.revisionOf ??
        (Number.isInteger(entry.revisionOfIndex) ? (idByIndex.get(entry.revisionOfIndex) ?? null) : null);
      entries.push({
        type: 'transcript.entry',
        operationId: entry.operationId,
        identity,
        payload: {
          participantId: entry.participantId,
          participantName: entry.participantName,
          text: text(entry.content),
          startMs: entry.startMs,
          endMs: entry.endMs,
          final: entry.final,
          revisionOf,
          ...(entry.source ? { source: entry.source } : {}),
        },
      });
    });
    // checkpoint 必须是本批最后一条：整批同属一次 commitBatch，批次 receipt 以它为等待锚点。
    if (checkpoint)
      entries.push({
        type: 'caption.checkpoint',
        operationId: checkpoint.operationId,
        identity: identities[cursor],
        payload: checkpoint.payload,
      });
    const installed = this.store.appendBatch(this.id, entries);
    for (const event of installed.events) this.onEvent?.(event);
    let installedIndex = 0;
    const results = prepared.map((entry) => {
      if (entry.ignored) return null;
      const event = installed.events[installedIndex];
      installedIndex += 1;
      if (entry.final) this.revision++;
      this.settleTranscript(entry);
      return event;
    });
    return { events: installed.events, results, receipt: installed.receipt };
  }
  // 接纳后的会话副作用：播放中出现新上下文时按既有规则收尾（单条与批量共用）。
  settleTranscript(entry) {
    if (this.deferSpeechDuringAnswer || !this.current || !activeStatuses.has(this.current.status) || !entry.final)
      return;
    if (this.current.status === 'playing') {
      if (this.validateAnswer) this.recheck(this.current);
      else this.stop('new_context_during_playback');
    }
  }
  latestTranscript(events = this.contextEvents()) {
    const entries = events.filter((e) => e.type === 'transcript.entry');
    const replaced = new Set(entries.map((e) => e.payload.revisionOf).filter(Boolean));
    return reconcileTranscripts(entries.filter((e) => !replaced.has(e.id)));
  }
  startQuestion({ participantId }) {
    if (!participantId) throw new Error('先选择本次提问人');
    if (this.capture) throw new Error('已有一段提问正在记录');
    if (this.current && activeStatuses.has(this.current.status)) throw new Error('请先停止当前回答');
    this.capture = { id: randomUUID(), participantId: String(participantId), startMs: this.clock(), endMs: null };
    this.append('question.opened', this.capture);
    return { ...this.capture };
  }
  finishQuestion() {
    if (!this.capture) throw new Error('请先开始提问');
    if (this.capture.endMs == null) {
      this.capture.endMs = this.clock();
      this.append('question.closed', { ...this.capture });
    }
    return this.questionCandidate();
  }
  questionCandidate() {
    if (!this.capture) return null;
    const { participantId, startMs, endMs } = this.capture;
    const overlap = this.latestTranscript().filter(
      (e) => e.payload.startMs < (endMs ?? Infinity) && e.payload.endMs > startMs,
    );
    const own = overlap.filter((e) => e.payload.participantId === participantId);
    const boundary = own.some((e) => e.payload.startMs < startMs || (endMs != null && e.payload.endMs > endMs));
    return {
      ...this.capture,
      text: own.map((e) => e.payload.text).join(''),
      sourceIds: own.map((e) => e.id),
      needsReview: !own.length || own.some((e) => !e.payload.final) || boundary,
      reason: !own.length
        ? '等待提问人的转录'
        : boundary
          ? '发言跨越提问边界，请核对文字'
          : own.some((e) => !e.payload.final)
            ? '转录尚未定稿'
            : null,
    };
  }
  snapshot({ compact = false } = {}) {
    const events = this.contextEvents();
    let visibleEvents = events.filter((event) => !event.type.startsWith('model.execution.'));
    if (compact) {
      const answers = events.filter((e) => e.type === 'answer.generated');
      const referenced = new Set(answers.flatMap((e) => e.payload.sourceIds || []));
      visibleEvents = events.filter(
        (e) =>
          [
            'answer.started',
            'answer.generated',
            'answer.completed',
            'answer.stopped',
            'answer.failed',
            'answer.interrupted',
          ].includes(e.type) ||
          (e.type === 'transcript.entry' && referenced.has(e.id)),
      );
    }
    return {
      meeting: this.store.require(this.id),
      connection: 'not_connected',
      context: { ...this.context },
      question: this.questionCandidate(),
      current: this.current
        ? {
            id: this.current.id,
            status: this.current.status,
            reason: this.current.reason || null,
            startedAt: this.current.startedAt,
          }
        : null,
      capabilities: { answering: Boolean(this.answerer && this.player), meetingAudio: false, ontology: false },
      events: visibleEvents,
      transcript: this.latestTranscript(events),
      ...this.runtimeState?.(),
    };
  }
  send({ requestId, text: typed, reviewed = false, sourceIds = [], timing } = {}) {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 100) throw new Error('缺少请求编号');
    if (this.seenRequests.has(requestId)) return { answerId: this.seenRequests.get(requestId), duplicate: true };
    if (!this.answerer || !this.player) throw new Error('会议输入和播放尚未接通，暂不能发送回答');
    if (this.runtimeState && !this.runtimeState().capabilities.answering) throw Error('需要先入会并连接会议播放器');
    if (this.current && activeStatuses.has(this.current.status)) throw new Error('请先停止当前回答');
    // Clicking Send closes the meeting-audio window; no mandatory extra "end question" click.
    if (this.capture && this.capture.endMs == null) this.finishQuestion();
    const candidate = this.questionCandidate();
    let question;
    if (typed != null) {
      question = text(typed);
      if (candidate && !reviewed) throw new Error('请先核对口述提问');
      if (candidate) sourceIds = candidate.sourceIds;
      else sourceIds = [];
    } else {
      if (!candidate || candidate.endMs == null) throw new Error('缺少已结束的提问');
      if (candidate.needsReview && !reviewed) throw new Error('请先核对提问文字');
      question = text(candidate.text);
      sourceIds = candidate.sourceIds;
    }
    const job = {
      id: randomUUID(),
      requestId,
      question,
      sourceIds,
      status: this.acknowledger ? 'acknowledging' : 'reasoning',
      abort: new AbortController(),
      revision: this.revision,
      startedAt: this.clock(),
    };
    this.current = job;
    this.seenRequests.set(requestId, job.id);
    this.capture = null;
    if (this.deferSpeechDuringAnswer)
      job.entries = this.latestTranscript().filter(
        (e) => !Number.isFinite(timing?.contextThroughMs) || e.payload.endMs <= timing.contextThroughMs,
      );
    job.timing = timing;
    this.append('answer.started', { answerId: job.id, requestId, question, sourceIds, contextRevision: job.revision });
    job.done = this.run(job);
    return { answerId: job.id, duplicate: false };
  }
  alive(job) {
    return this.current === job && !job.abort.signal.aborted;
  }
  async run(job) {
    if (this.streamAnswers) return runStream(this, job);
    // Retrieval/model work runs while the short receipt is spoken. Both share Stop.
    const acknowledgement = this.acknowledger
      ? Promise.resolve()
          .then(() => {
            if (!this.alive(job)) return;
            return this.acknowledger({
              answerId: job.id,
              question: job.question,
              audioEndMs: job.timing?.voiceLastAt,
              signal: job.abort.signal,
            });
          })
          .then((value) => {
            if (this.alive(job) && value) this.append('answer.acknowledged', { answerId: job.id, receipt: value });
          })
          .catch(() => {
            if (this.alive(job)) this.append('answer.acknowledgement_failed', { answerId: job.id });
          })
      : Promise.resolve();
    try {
      const history = this.contextEvents()
        .filter((e) => ['answer.generated', 'answer.completed', 'answer.stopped'].includes(e.type))
        .slice(-30);
      const stage = (value) => {
        if (this.alive(job) && ['retrieving', 'reasoning'].includes(value)) {
          job.status = value;
          this.append('answer.stage', { answerId: job.id, stage: value });
        }
      };
      const result = await this.answerer({
        question: job.question,
        questionContext: job.timing?.questionSource
          ? { source: job.timing.questionSource, participantId: job.timing.questionParticipantId ?? null }
          : undefined,
        entries: job.entries ?? this.latestTranscript(),
        history,
        signal: job.abort.signal,
        onStage: stage,
      });
      await acknowledgement;
      if (!this.alive(job)) return;
      const answer = text(result.text);
      const references = result.sourceIds ?? [];
      const known = new Set((job.entries ?? this.latestTranscript()).filter((e) => e.payload.final).map((e) => e.id));
      const external = result.externalSources || [];
      for (const source of external) known.add(source.id);
      if (!Array.isArray(references) || references.some((id) => !known.has(id))) throw new Error('回答引用无法核验');
      job.sources = external.filter((s) => references.includes(s.id));
      const checkedAt = this.revision,
        contextChanged = !this.deferSpeechDuringAnswer && checkedAt !== job.revision;
      // Independent source and discussion checks run together, once before playback.
      const [sourcesValid, contextValid] = await Promise.all([
        job.sources.length ? (this.validateSources?.(job.sources, { signal: job.abort.signal }) ?? false) : true,
        contextChanged
          ? (this.validateAnswer?.({ text: answer, entries: this.latestTranscript(), signal: job.abort.signal }) ??
            false)
          : true,
      ]);
      if (!this.alive(job)) return;
      if (!sourcesValid) {
        this.stop('company_sources_changed');
        return;
      }
      if (!contextValid) {
        this.stop('context_changed_before_playback');
        return;
      }
      job.revision = checkedAt;
      job.status = 'synthesizing';
      this.append('answer.generated', {
        answerId: job.id,
        text: answer,
        ...(result.board ? { board: result.board } : {}),
        sourceIds: references,
        companySources: job.sources,
        metrics: result.metrics || null,
        readyMs: this.clock() - job.startedAt,
        playback: 'not_confirmed',
      });
      job.text = answer;
      // The player adapter must stop synthesis, queue and playback using this same abort signal.
      job.status = 'playing';
      if (this.revision !== job.revision && this.validateAnswer) this.recheck(job);
      if (job.sources.length)
        job.sourceTimer = setInterval(async () => {
          if (job.checkingSources || !this.alive(job)) return;
          job.checkingSources = true;
          try {
            if (!(await this.validateSources(job.sources, { signal: job.abort.signal })) && this.alive(job))
              this.stop('company_sources_changed');
          } catch {
            if (this.alive(job)) this.stop('company_source_check_failed');
          } finally {
            job.checkingSources = false;
          }
        }, 5000);
      const spoken = answer.replace(/[（(]?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[）)]?/gi, '');
      const receipt = await this.player({ answerId: job.id, text: spoken, signal: job.abort.signal });
      if (!this.alive(job)) return;
      if (!receipt || !['receiver_ack', 'player_ack'].includes(receipt.kind)) throw new Error('缺少播放回执');
      job.status = 'completed';
      this.append('answer.completed', { answerId: job.id, receipt });
    } catch (error) {
      if (!this.alive(job)) return;
      job.abort.abort();
      job.status = 'failed';
      job.reason = 'provider_or_playback_failed';
      this.append('answer.failed', {
        answerId: job.id,
        reason: 'provider_or_playback_failed',
        code: /^[A-Z0-9_]{1,60}$/.test(error.code || '') ? error.code : null,
        playback: 'unknown',
      });
    } finally {
      clearInterval(job.sourceTimer);
      clearTimeout(job.recheckTimer);
      await acknowledgement;
    }
  }
  recheck(job) {
    if (this.deferSpeechDuringAnswer) return;
    if (job.recheckPending) return;
    job.recheckPending = true;
    job.recheckTimer = setTimeout(async () => {
      const checkedAt = this.revision;
      try {
        if (!this.alive(job) || job.status !== 'playing') return;
        const safe = await this.validateAnswer({
          text: job.text,
          entries: this.latestTranscript(),
          signal: job.abort.signal,
        });
        if (this.alive(job) && !safe) this.stop('critical_context_changed');
      } catch {
        if (this.alive(job)) this.stop('context_validation_failed');
      } finally {
        job.recheckPending = false;
        if (this.alive(job) && job.status === 'playing' && this.revision !== checkedAt) this.recheck(job);
      }
    }, 400);
    job.recheckTimer.unref();
  }
  stop(reason = 'user_stopped') {
    const job = this.current;
    if (!job || !activeStatuses.has(job.status)) return { stopped: false };
    job.abort.abort();
    job.failureAbort?.abort();
    clearTimeout(job.recheckTimer);
    clearInterval(job.sourceTimer);
    job.status = 'stopped';
    job.reason = reason;
    this.append('answer.stopped', { answerId: job.id, reason, playback: 'unknown' });
    return { stopped: true, answerId: job.id };
  }
  cancelQuestion() {
    if (this.capture) this.append('question.cancelled', { questionId: this.capture.id });
    this.capture = null;
  }
}
