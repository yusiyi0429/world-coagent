import { randomBytes } from 'node:crypto';

export function uuid7(now = Date.now()) {
  const b = randomBytes(16),
    ms = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const FAST = {
  name: 'model:volcengine/doubao-realtime',
  provider: 'volcengine',
  model: 'doubao-realtime',
  role: 'fast_mouth',
};
export function modelRun(model) {
  const id = String(model || '');
  if (/qwen/i.test(id))
    return {
      name: 'model:aliyun/' + id.split('/').pop(),
      provider: 'aliyun',
      model: id.split('/').pop(),
      role: 'visual',
    };
  return {
    name: 'model:tokenhub/' + id.split('/').pop(),
    provider: 'tokenhub',
    model: id.split('/').pop(),
    role: 'slow_brain',
  };
}
const WORLD = 'retrieve:world-02',
  MATERIALS = 'retrieve:meeting-materials',
  CHAT = 'tool:feishu-chat-post';
const retrieverFor = (source) => (String(source?.origin || '').startsWith('feishu_') ? MATERIALS : WORLD);

// Bounded copies: long strings are cut, deep or wide structures are trimmed.
export function clip(value, max = 50000, depth = 0) {
  if (typeof value === 'string') return value.length > max ? value.slice(0, max) + `…[+${value.length - max}]` : value;
  if (value == null || typeof value !== 'object') return value;
  if (depth > 6) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 60).map((v) => clip(v, max, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 60)
      .map(([k, v]) => [k, clip(v, max, depth + 1)]),
  );
}
// Responses API and chat-completions usage → LangSmith usage_metadata; null when the service sent none.
export function usageMetadata(u) {
  if (!u || typeof u !== 'object') return null;
  const input = u.input_tokens ?? u.prompt_tokens,
    output = u.output_tokens ?? u.completion_tokens;
  if (!Number.isFinite(input) && !Number.isFinite(output)) return null;
  const out = {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    total_tokens: u.total_tokens ?? (input ?? 0) + (output ?? 0),
  };
  const cached = u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens;
  const reasoning = u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens;
  if (Number.isFinite(cached)) out.input_token_details = { cache_read: cached };
  if (Number.isFinite(reasoning)) out.output_token_details = { reasoning };
  return out;
}

export class TurnTracer {
  constructor({
    client,
    RunTree,
    project,
    redact = (text) => text,
    clock = Date.now,
    timers = { setTimeout, clearTimeout },
    maxOpenTurns = 12,
    turnTimeoutMs = 240000,
    pauseAfterFailures = 3,
    pauseMs = 60000,
    retryWindowMs = 30000,
  }) {
    Object.assign(this, {
      client,
      RunTree,
      project,
      redact,
      clock,
      timers,
      maxOpenTurns,
      turnTimeoutMs,
      pauseAfterFailures,
      pauseMs,
      retryWindowMs,
    });
    this.turns = new Map();
    this.childTurns = new Map();
    this.threadId = uuid7(clock());
    this.retry = null;
    this.stats = {
      turns: 0,
      runs: 0,
      dropped: 0,
      failures: 0,
      consecutiveFailures: 0,
      pausedUntil: 0,
      lastError: null,
    };
  }
  // ---------- network health (used by the wrapped fetch) ----------
  paused() {
    return this.clock() < this.stats.pausedUntil;
  }
  sent(ok, error) {
    if (ok) {
      this.stats.consecutiveFailures = 0;
      return;
    }
    this.stats.failures++;
    this.stats.consecutiveFailures++;
    this.stats.lastError = String(error || '').slice(0, 120);
    if (this.stats.consecutiveFailures >= this.pauseAfterFailures) {
      this.stats.pausedUntil = this.clock() + this.pauseMs;
      this.stats.consecutiveFailures = 0;
    }
  }
  newThread(id) {
    this.threadId = id || uuid7(this.clock());
    this.retry = null;
    this.realtimePrompt = null;
    return this.threadId;
  }

  // ---------- runs ----------
  meta(t, role, extra = {}) {
    return {
      thread_id: t.threadId,
      logical_turn_id: t.logicalId,
      attempt: t.attempt,
      scope: 'meeting',
      agent_role: role,
      ...extra,
    };
  }
  run(parent, t, { name, type = 'chain', role, inputs = {}, ls = {}, start }) {
    const config = {
      name,
      run_type: type,
      inputs: clip(inputs),
      start_time: start ?? this.clock(),
      metadata: this.meta(t, role, ls),
      project_name: this.project,
      client: this.client,
      tracingEnabled: true,
    };
    const run = parent ? parent.createChild(config) : new this.RunTree({ ...config, id: uuid7(config.start_time) });
    this.stats.runs++;
    return run;
  }
  post(run) {
    run.posted = true;
    try {
      run.posting = Promise.resolve(run.postRun()).catch(() => {});
    } catch {
      run.posting = Promise.resolve();
    }
  }
  // Runs posted at start get an update; spans created locally (model calls) are sent once, complete,
  // because LangSmith drops an update for a run it never received.
  async finish(run, outputs, error) {
    if (!run || run.ended) return;
    run.ended = true;
    try {
      await run.end(clip(outputs || {}), error ? String(error).slice(0, 300) : undefined, this.clock());
      if (run.posted) {
        await run.posting;
        await run.patchRun().catch(() => {});
      } else this.post(run);
    } catch {}
  }
  // A leaf span is sent once, complete.
  leaf(parent, t, spec, outputs, error, end) {
    try {
      const run = this.run(parent, t, spec);
      run
        .end(clip(outputs || {}), error ? String(error).slice(0, 300) : undefined, end ?? this.clock())
        .then(() => this.post(run))
        .catch(() => {});
      return run;
    } catch {
      return null;
    }
  }

  toolMessage(turn, name, input, result) {
    const calls = (turn.toolExecutions ??= []);
    const id = turn.answerId + ':orchestration:' + calls.length;
    calls.push({ id, name, kind: 'orchestration', input, result });
  }
  screen(value) {
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map((item) => this.screen(item));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.screen(item)]));
    return value;
  }
  onEvent(type, p = {}) {
    try {
      this.handle(type, this.screen(p));
    } catch {
      this.sent(false, 'TRACE_EVENT_FAILED');
    }
  }
  turnOf(id) {
    return this.turns.get(id) || this.turns.get(this.childTurns.get(id));
  }
  recordExecution(record) {
    if (!record?.callId || this.paused()) return;
    const existing = this.turnOf(record.context?.turnId);
    const spec = modelRun(record.request?.model);
    const config = {
      id: record.callId,
      name: spec.name,
      run_type: 'llm',
      inputs: {
        request: record.request,
        sources: record.sources,
        omissions: record.omissions,
        inputPolicy: record.inputPolicy ?? null,
        inputComposition: record.inputComposition ?? null,
      },
      start_time: record.startedAt,
      project_name: this.project,
      client: this.client,
      tracingEnabled: true,
      metadata: {
        thread_id: existing?.threadId ?? record.context?.meetingId ?? this.threadId,
        execution_id: record.callId,
        parent_execution_id: record.parentCallId,
        request_hash: record.requestHash,
        context: record.context,
        attempt: record.attempt,
        channel: record.channel,
        prompt: record.prompt ?? null,
        prompt_binding: 'request',
        ls_provider: spec.provider,
        ls_model_name: spec.model,
        ls_model_type: 'chat',
      },
    };
    try {
      const run = existing ? existing.agent.createChild(config) : new this.RunTree(config);
      this.stats.runs++;
      const events = record.response?.events ?? [];
      const completed = events.findLast((event) => event.type === 'response.completed')?.response;
      const usage = usageMetadata(
        completed?.usage ?? events.findLast((event) => event.type === 'message_delta')?.usage,
      );
      Promise.resolve(
        run.end(
          { response: record.response, status: record.status, ...(usage ? { usage_metadata: usage } : {}) },
          record.code ?? undefined,
          record.endedAt,
        ),
      )
        .then(() => this.post(run))
        .catch(() => this.sent(false, 'TRACE_EXPORT_FAILED'));
      if (existing) existing.slowRecorded = true;
    } catch {
      this.sent(false, 'TRACE_EXPORT_FAILED');
    }
  }
  handle(type, p) {
    if (type === 'realtime.prompt.trace') {
      this.realtimePrompt = { prompt: p.prompt, systemRole: p.systemRole };
      return;
    }
    if (type === 'realtime.connected' && !p.prompt) {
      this.realtimePrompt = null;
      return;
    }
    if (type === 'model.execution') return this.recordExecution(p.record);
    if (type === 'question.accepted') return this.start(p);
    const t = this.turnOf(p.answerId);
    if (!t) return;
    const child = this.childTurns.has(p.answerId);
    switch (type) {
      case 'answer.readiness': {
        const tr = p.trace;
        if (!tr) return;
        const spec = modelRun(tr.model),
          usage = usageMetadata(tr.usage);
        this.leaf(
          t.agent,
          t,
          {
            name: spec.name,
            type: 'llm',
            role: 'fast_readiness',
            start: tr.startedAt,
            inputs: { instructions: tr.instructions, input: tr.input, effort: tr.effort },
            ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
          },
          {
            action: p.action,
            confidence: p.confidence,
            reason: p.reason,
            evidenceIds: p.evidenceIds,
            ...(usage ? { usage_metadata: usage } : {}),
          },
        );
        return;
      }
      case 'answer.deferred':
        this.finish(t.fast, { deferred: true, receipt: p.receipt || '', reason: p.reason });
        t.fastDone = true;
        return this.maybeEnd(t);
      case 'answer.context': {
        const r = p.retrieval;
        if (r && r.startedAt != null) {
          const groups = new Map([
            [WORLD, []],
            [MATERIALS, []],
          ]);
          for (const s of p.sources || []) groups.get(retrieverFor(s)).push(s);
          for (const [name, docs] of groups) {
            this.toolMessage(
              t,
              name,
              { query: t.question },
              { sources: docs.slice(0, 16).map((s) => ({ id: s.id, title: s.title })), timedOut: Boolean(r.timedOut) },
            );
            this.leaf(
              t.agent,
              t,
              { name, type: 'retriever', role: 'retriever', inputs: { query: t.question }, start: r.startedAt },
              {
                documents: docs.map((s) => ({
                  page_content: String(s.text || '').slice(0, 4000),
                  metadata: { id: s.id, title: s.title, origin: s.origin },
                })),
                prefetched: Boolean(r.prefetched),
                timed_out: Boolean(r.timedOut),
              },
              null,
              r.endedAt,
            );
          }
        }
        t.fast = this.run(t.agent, t, {
          name: FAST.name,
          type: 'llm',
          role: FAST.role,
          inputs: {
            question: t.question,
            rag_items: p.items || [],
            ...(t.realtimePrompt ? { system: t.realtimePrompt.systemRole } : {}),
          },
          ls: {
            ls_provider: FAST.provider,
            ls_model_name: FAST.model,
            ls_model_type: 'chat',
            ...(t.realtimePrompt ? { prompt: t.realtimePrompt.prompt, prompt_binding: 'realtime_session' } : {}),
          },
        });
        return;
      }
      case 'answer.first_packet': {
        const run = child ? t.supplement : t.fast;
        if (run && !run.firstPacket) {
          run.firstPacket = true;
          run.addEvent({ name: 'new_token', time: new Date(this.clock()).toISOString() });
        }
        return;
      }
      case 'audio.playback':
      case 'audio.write_failed':
      case 'audio.dropped_while_speaking':
      case 'bargein.duck':
      case 'bargein.resumed': {
        const run = child ? t.supplement : t.fast;
        if (run && !run.ended) run.addEvent({ name: type, time: new Date(this.clock()).toISOString(), kwargs: p });
        return;
      }
      case 'answer.generated':
        if (child) return;
        t.answer = p.text;
        t.interrupted = Boolean(p.interrupted);
        if (p.text) t.messages.push({ role: 'assistant', content: p.text });
        this.finish(t.fast, {
          text: p.text,
          ...(p.interrupted ? { interrupted: true, full_text: p.fullText, reason: p.reason } : {}),
        });
        t.fastDone = true;
        return this.maybeEnd(t);
      case 'answer.failed':
        if (child) {
          this.finish(t.supplement, {}, p.code);
          t.slowDone = true;
          return this.maybeEnd(t);
        }
        t.error = p.code;
        this.finish(t.fast, {}, p.code);
        t.fastDone = true;
        return this.maybeEnd(t);
      case 'answer.superseded':
        if (child) {
          this.finish(t.supplement, { superseded: p.reason });
          t.slowDone = true;
          return this.maybeEnd(t);
        }
        t.superseded = p.reason;
        if (p.reason === 'question_continued')
          this.retry = { logicalId: t.logicalId, attempt: t.attempt, at: this.clock() };
        // The voice stopped, but the slow brain may go on: the turn stays open until it settles.
        if (t.slowStart != null && !t.slowDone) {
          this.finish(t.fast, { superseded: p.reason });
          t.fastDone = true;
          return this.maybeEnd(t);
        }
        return this.end(t, { superseded: p.reason });
      case 'answer.stopped':
        return this.end(t, { stopped: p.reason });
      case 'slow.started':
        t.slowDone = false;
        t.executionCapture = Boolean(p.executionCapture);
        t.slowStart = this.clock();
        t.slowModel = p.model || t.slowModel;
        if (p.previousOf) t.previousOf = p.previousOf;
        return;
      // Why the slow brain was kept, cancelled or sent to the chat: kept on the turn's outputs.
      case 'slow.kept':
        (t.slowDecisions ||= []).push({ kept: p.reason });
        return;
      case 'slow.cancelled': {
        (t.slowDecisions ||= []).push({ cancelled: p.reason });
        if (t.slowStart != null && !t.slowRecorded && !t.executionCapture) {
          const a = t.retry2 || t,
            spec = modelRun(t.slowTrace?.model || t.slowModel || 'gpt-6.1-sol');
          this.leaf(
            a.agent,
            a,
            {
              name: spec.name,
              type: 'llm',
              role: spec.role,
              start: t.slowStart,
              inputs: {},
              ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
            },
            { cancelled: true, reason: p.reason },
          );
          t.slowRecorded = true;
        }
        t.slowDone = true;
        return this.maybeEnd(t);
      }
      case 'slow.to_chat':
        (t.slowDecisions ||= []).push({ to_chat: p.reason });
        t.slowDone = true;
        return queueMicrotask(() => this.maybeEnd(t));
      // A failed first attempt is kept as an errored model span; the retry is attempt 2 of the same turn.
      case 'slow.retry': {
        const tr = p.trace || {},
          spec = modelRun(tr.model);
        if (Array.isArray(tr.executions)) {
          (t.slowDecisions ||= []).push({ retry: p.code, attempt: p.attempt });
          return;
        }
        this.leaf(
          t.agent,
          t,
          {
            name: spec.name,
            type: 'llm',
            role: spec.role,
            start: t.slowStart,
            inputs: { instructions: tr.instructions, input: tr.input, effort: tr.effort },
            ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
          },
          {},
          p.code,
        );
        (t.slowDecisions ||= []).push({ retry: p.code, attempt: p.attempt });
        const a = { threadId: t.threadId, logicalId: t.logicalId, attempt: t.attempt + 1 };
        a.root = this.run(null, a, {
          name: `turn:${a.logicalId}#a${a.attempt}`,
          role: 'meeting_coagent',
          inputs: { question: t.question, retry_of: 'slow_brain', reason: p.code },
        });
        a.agent = this.run(a.root, a, {
          name: 'agent:nexus-meeting',
          role: 'meeting_coagent',
          inputs: { question: t.question },
        });
        this.post(a.root);
        this.post(a.agent);
        t.retry2 = a;
        t.slowStart = this.clock();
        return;
      }
      case 'slow.trace':
        t.slowTrace = p;
        return;
      case 'slow.finished':
      case 'slow.failed': {
        if (p.relation && t.previousOf) t.relation = p.relation;
        const spec = modelRun(t.slowTrace?.model || p.model?.model);
        const tr = t.slowTrace || {},
          usage = usageMetadata(tr.usage);
        if (Array.isArray(tr.executions)) {
          t.slowOutput = tr.output;
          t.slowRecorded = true;
          if (type === 'slow.failed' || !p.supplement) t.slowDone = true;
          return queueMicrotask(() => this.maybeEnd(t));
        }
        // What the model was not shown (sensitive clauses hidden) and whether a refusal made it drop the background.
        const guarded = {
          ...(tr.redactions && Object.keys(tr.redactions).length ? { redactions: tr.redactions } : {}),
          ...(tr.lean ? { retried_without_background: true } : {}),
          ...(tr.channelErrors ? { channel_errors: tr.channelErrors } : {}),
        };
        const outputs =
          type === 'slow.finished'
            ? {
                ...(tr.output || { supplement: p.supplement }),
                ...(usage ? { usage_metadata: usage } : {}),
                ...guarded,
              }
            : guarded;
        const a = t.retry2 || t;
        this.leaf(
          a.agent,
          a,
          {
            name: spec.name,
            type: 'llm',
            role: spec.role,
            start: t.slowStart,
            inputs: { instructions: tr.instructions, input: tr.input, effort: tr.effort },
            ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
          },
          outputs,
          type === 'slow.failed' ? p.code : null,
        );
        t.slowOutput = tr.output;
        t.slowRecorded = true;
        if (type === 'slow.failed' || !p.supplement) t.slowDone = true;
        // The chat post for this answer is emitted right after; let it land before the turn closes.
        return queueMicrotask(() => this.maybeEnd(t));
      }
      // The text actually posted (a held or late supplement differs from the slow brain's chat detail).
      case 'chat.text':
        t.chatText = p.text;
        return;
      case 'chat.queued':
        this.leaf(
          t.agent,
          t,
          { name: CHAT, type: 'tool', role: 'tool', inputs: { text: t.chatText ?? '', question: t.question } },
          { status: 'queued', queue_id: p.queueId ?? null, chars: p.chars },
        );
        return;
      case 'chat.posted':
      case 'chat.failed':
        this.toolMessage(
          t,
          CHAT,
          {},
          type === 'chat.posted' ? { status: 'posted', chars: p.chars } : { status: 'failed', code: p.code },
        );
        this.leaf(
          t.agent,
          t,
          {
            name: CHAT,
            type: 'tool',
            role: 'tool',
            inputs: {
              text: t.chatText ?? t.slowOutput?.chat ?? '',
              question: t.question,
              ...(p.reason ? { reason: p.reason } : {}),
            },
          },
          type === 'chat.posted' ? { ok: true, chars: p.chars } : {},
          type === 'chat.failed' ? p.code : null,
        );
        t.chatText = undefined;
        return;
      case 'supplement.started':
        this.childTurns.set(p.turnId, t.answerId);
        t.supplement = this.run(t.agent, t, {
          name: FAST.name,
          type: 'llm',
          role: FAST.role,
          inputs: { supplement: p.text },
          ls: { ls_provider: FAST.provider, ls_model_name: FAST.model, ls_model_type: 'chat' },
        });
        return;
      case 'answer.supplement_spoken':
        t.supplementText = p.text;
        if (p.text) t.messages.push({ role: 'assistant', content: p.text });
        if (t.supplement)
          this.finish(t.supplement, {
            text: p.text,
            ...(p.interrupted ? { interrupted: true, full_text: p.fullText } : {}),
            ...(p.fallback ? { fallback_tts: true } : {}),
          });
        t.slowDone = true;
        return this.maybeEnd(t);
      case 'slow.dropped':
        t.slowDone = true;
        t.slowDropped = p.reason;
        return this.maybeEnd(t);
      case 'visual.started':
        t.visualStart = this.clock();
        t.visualOpen = true;
        return;
      case 'visual.trace':
      case 'visual.failed': {
        if (!t.visualOpen) return;
        const tr = type === 'visual.trace' ? p : {},
          spec = modelRun(tr.model || 'qwen'),
          usage = usageMetadata(tr.usage);
        this.leaf(
          t.agent,
          t,
          {
            name: spec.name,
            type: 'llm',
            role: spec.role,
            start: t.visualStart,
            inputs: { instructions: tr.instructions, input: tr.input },
            ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
          },
          type === 'visual.trace'
            ? {
                board: tr.board ?? null,
                ...(usage ? { usage_metadata: usage } : {}),
                ...(tr.redactions && Object.keys(tr.redactions).length ? { redactions: tr.redactions } : {}),
              }
            : {},
          type === 'visual.failed' ? p.code : null,
        );
        t.visualOpen = false;
        return this.maybeEnd(t);
      }
    }
  }
  start(p) {
    if (p.kind === 'wake') return;
    if (this.paused()) {
      this.stats.dropped++;
      return;
    }
    while (this.turns.size >= this.maxOpenTurns)
      this.end(this.turns.values().next().value, { closed: 'too_many_open_turns' });
    const now = this.clock(),
      again = this.retry && now - this.retry.at <= this.retryWindowMs;
    // An interjection has no fast answer of its own: only the slow brain judges and may answer it.
    const t = {
      messages: [],
      answerId: p.answerId,
      question: p.question,
      threadId: this.threadId,
      logicalId: again ? this.retry.logicalId : uuid7(now),
      attempt: again ? this.retry.attempt + 1 : 1,
      fastDone: p.kind === 'interjection',
      slowDone: true,
      visualOpen: false,
      ...(p.kind === 'interjection' ? { interjection: true } : {}),
    };
    this.retry = null;
    t.realtimePrompt = this.realtimePrompt ? structuredClone(this.realtimePrompt) : null;
    t.root = this.run(null, t, {
      name: `turn:${t.logicalId}#a${t.attempt}`,
      role: 'meeting_coagent',
      inputs: { question: p.question, messages: [{ role: 'user', content: p.question }] },
    });
    t.agent = this.run(t.root, t, {
      name: 'agent:nexus-meeting',
      role: 'meeting_coagent',
      inputs: { question: p.question },
    });
    this.post(t.root);
    this.post(t.agent);
    t.timer = this.timers.setTimeout(() => this.end(t, { closed: 'timeout' }), this.turnTimeoutMs);
    t.timer?.unref?.();
    this.turns.set(p.answerId, t);
    this.stats.turns++;
  }
  maybeEnd(t) {
    if (t.fastDone && t.slowDone && !t.visualOpen) this.end(t);
  }
  end(t, extra = {}) {
    if (!t || !this.turns.has(t.answerId)) return;
    this.turns.delete(t.answerId);
    this.timers.clearTimeout(t.timer);
    for (const [k, v] of this.childTurns) if (v === t.answerId) this.childTurns.delete(k);
    const open = [t.fast, t.supplement].filter((r) => r && !r.ended);
    for (const r of open) this.finish(r, extra);
    // A slow brain still thinking when the turn closes was cancelled with it; keep its time on the trace.
    if (t.slowStart != null && !t.slowRecorded && !t.executionCapture) {
      const spec = modelRun(t.slowModel || 'gpt-6.1-sol'),
        a = t.retry2 || t;
      this.leaf(
        a.agent,
        a,
        {
          name: spec.name,
          type: 'llm',
          role: spec.role,
          start: t.slowStart,
          inputs: {},
          ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
        },
        { cancelled: true, ...extra },
      );
    }
    const outputs = {
      answer: t.answer ?? '',
      messages: t.messages,
      tool_executions: t.toolExecutions ?? [],
      ...(t.interrupted ? { interrupted: true } : {}),
      ...(t.superseded ? { superseded: t.superseded } : {}),
      ...(t.supplementText ? { supplement: t.supplementText } : {}),
      ...(t.slowDropped ? { supplement_dropped: t.slowDropped } : {}),
      ...(t.slowDecisions ? { slow_decisions: t.slowDecisions } : {}),
      ...(t.previousOf ? { judged_against: t.previousOf } : {}),
      ...(t.relation ? { relation: t.relation } : {}),
      ...extra,
    };
    const error = t.error || null;
    this.finish(t.agent, outputs, error).then(() => this.finish(t.root, outputs, error));
    if (t.retry2) this.finish(t.retry2.agent, outputs, error).then(() => this.finish(t.retry2.root, outputs, error));
  }
  // One screened fact-correction candidate (posted or not) as its own small trace: its model check, if any,
  // and tool:meeting-correction with the decision and the reason, so the accuracy can be measured later.
  recordCorrection(d) {
    try {
      d = this.screen(d);
      if (this.paused()) {
        this.stats.dropped++;
        return;
      }
      const t = { threadId: this.threadId, logicalId: uuid7(d.at || this.clock()), attempt: 1 };
      const root = this.run(null, t, {
        name: `turn:${t.logicalId}#a1`,
        role: 'fact_checker',
        inputs: { utterance: d.utterance, speaker: d.speaker },
        start: d.at,
      });
      const agent = this.run(root, t, {
        name: 'agent:nexus-meeting',
        role: 'fact_checker',
        inputs: { utterance: d.utterance },
        start: d.at,
      });
      if (d.check?.model) {
        const spec = modelRun(d.check.model),
          usage = usageMetadata(d.check.usage);
        this.leaf(
          agent,
          t,
          {
            name: spec.name,
            type: 'llm',
            role: 'fact_checker',
            start: d.at,
            inputs: { input: d.check.input },
            ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
          },
          { verdict: d.verdict ?? null, ...(usage ? { usage_metadata: usage } : {}) },
        );
      }
      const outputs = {
        decision: d.decision,
        reason: d.reason,
        verdict: d.verdict ?? null,
        ...(d.check?.redactions && Object.keys(d.check.redactions).length ? { redactions: d.check.redactions } : {}),
        ...(d.message ? { message: d.message } : {}),
        turns_later: d.turnsLater,
      };
      this.leaf(
        agent,
        t,
        {
          name: 'tool:meeting-correction',
          type: 'tool',
          role: 'tool',
          start: d.at,
          inputs: { utterance: d.utterance, speaker: d.speaker, cues: d.cues, evidence_ids: d.evidenceIds || [] },
        },
        outputs,
      );
      this.finish(agent, outputs).then(() => this.finish(root, outputs));
    } catch {}
  }
  // One deep thought (TKOS Chat, then the rewrite) as its own trace: what was sent to Chat, conversationId and
  // runId, the stream's events, the time split into waiting for the first event / first tool call / done, the
  // rewrite model call, and whether it was finally said.
  recordDeepThink(p) {
    try {
      p = this.screen(p);
      if (this.paused()) {
        this.stats.dropped++;
        return;
      }
      const r = p.record || {},
        at = r.timing?.startedAt ?? this.clock();
      const t = { threadId: this.threadId, logicalId: uuid7(at), attempt: 1 };
      const root = this.run(null, t, {
        name: `turn:${t.logicalId}#a1`,
        role: 'deep_thinker',
        inputs: { question: r.question ?? '' },
        start: at,
      });
      const agent = this.run(root, t, {
        name: 'agent:nexus-meeting',
        role: 'deep_thinker',
        inputs: { question: r.question ?? '', persona: r.persona ?? null },
        start: at,
      });
      const timing = {
        queued_ms: r.timing?.firstEventMs ?? null,
        first_tool_ms: r.timing?.firstToolMs ?? null,
        done_ms: r.timing?.doneMs ?? null,
        rewrite_ms: r.timing?.rewriteMs ?? null,
      };
      this.leaf(
        agent,
        t,
        {
          name: 'tool:tkos-chat',
          type: 'tool',
          role: 'tool',
          start: at,
          inputs: {
            message: r.message ?? '',
            conversation_id: r.conversationId ?? null,
            attachments: r.attachments ?? [],
          },
        },
        {
          run_id: r.runId ?? null,
          status: r.status ?? null,
          events: r.events ?? [],
          message_deltas: r.deltas ?? 0,
          research: r.research ?? '',
          timing,
          ...(r.cancelStatus ? { cancel_status: r.cancelStatus } : {}),
        },
        ['failed'].includes(p.outcome) ? p.reason : null,
        r.timing?.doneMs != null ? at + r.timing.doneMs : undefined,
      );
      if (r.rewrite?.trace) {
        const spec = modelRun(r.rewrite.model || 'claude');
        this.leaf(
          agent,
          t,
          {
            name: spec.name,
            type: 'llm',
            role: 'deep_rewrite',
            start: at + (r.timing?.doneMs ?? 0),
            inputs: { instructions: r.rewrite.trace.instructions, input: r.rewrite.trace.input },
            ls: { ls_provider: spec.provider, ls_model_name: spec.model, ls_model_type: 'chat' },
          },
          { output: r.rewrite.trace.output ?? null },
        );
      }
      const outputs = {
        outcome: p.outcome,
        reason: p.reason ?? null,
        conversation_id: r.conversationId ?? null,
        run_id: r.runId ?? null,
        ms: p.ms ?? null,
        timing,
        persona: r.persona ?? null,
      };
      this.finish(agent, outputs).then(() => this.finish(root, outputs));
    } catch {}
  }
  state() {
    return {
      enabled: true,
      project: this.project,
      threadId: this.threadId,
      openTurns: this.turns.size,
      turns: this.stats.turns,
      runs: this.stats.runs,
      dropped: this.stats.dropped,
      failures: this.stats.failures,
      paused: this.paused(),
      lastError: this.stats.lastError,
    };
  }
  async close(ms = 2000) {
    for (const t of [...this.turns.values()]) this.end(t, { closed: 'shutdown' });
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.race([
      Promise.resolve()
        .then(() => this.client.awaitPendingTraceBatches?.())
        .catch(() => this.sent(false, 'TRACE_FLUSH_FAILED')),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  }
}
