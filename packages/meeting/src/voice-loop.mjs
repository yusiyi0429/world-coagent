import { abortable } from '@nexus/session/abortable.mjs';
import { randomUUID } from 'node:crypto';
import { ParticipantAsr } from '@nexus/session/speech.mjs';
import { AddressedTurns, wakeNames, isBareWake } from './addressing.mjs';
import { QuestionFeedback } from './question-feedback.mjs';
import { ReceiptListener } from './receipt-listener.mjs';

const active = new Set(['acknowledging', 'retrieving', 'reasoning', 'synthesizing', 'playing', 'reporting_failure']);
export const pcmRms = (pcm) => {
  if (!pcm.length || pcm.length % 2) throw Error('Invalid PCM frame');
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return Math.sqrt(sum / (pcm.length / 2));
};

// The desktop output is mixed audio. Never invent individual speaker identities.
export class VoiceLoop {
  constructor({
    speech,
    session,
    threshold = 140,
    clock = Date.now,
    onState = () => {},
    classifyAddress = null,
    classifyQuestionEnd = null,
    classifyAuxiliaryEnd = null,
    twoStageWake = false,
    auxiliaryReceipt = false,
    lowLatencyQuestions = false,
    wakeResponder = async () => ({ kind: 'player_ack' }),
    questionResponder = null,
    captureFailureResponder = null,
    cueTimeoutMs = 4000,
    createAsr = (speech, options) => new ParticipantAsr(speech, options),
  } = {}) {
    this.cueTimeoutMs = cueTimeoutMs;
    this.speech = speech;
    this.session = session;
    this.threshold = threshold;
    this.clock = clock;
    this.onState = onState;
    this.createAsr = createAsr;
    this.classifyAddress = classifyAddress;
    this.decision = null;
    this.decisions = [];
    this.classifyQuestionEnd = classifyQuestionEnd;
    this.endDecision = null;
    this.endVerdict = null;
    this.wakeResponder = wakeResponder;
    this.twoStageWake = twoStageWake;
    this.lowLatencyQuestions = lowLatencyQuestions;
    this.questionResponder = questionResponder;
    this.captureFailureResponder = captureFailureResponder;
    this.answerReceipts = new Map();
    this.questionFeedback = new QuestionFeedback({
      clock,
      onPause: (capture, details) => this.startQuestionReceipt(capture, details),
    });
    this.turns = new AddressedTurns({
      clock,
      names: wakeNames,
      deferWhileBusy: session.deferSpeechDuringAnswer,
      twoStage: twoStageWake,
      maxQuestionMs: twoStageWake ? 180000 : 45000,
      guardQuestionEnd: Boolean(classifyQuestionEnd),
    });
    if (auxiliaryReceipt && classifyQuestionEnd && questionResponder)
      this.receiptListener = new ReceiptListener({
        speech,
        createAsr,
        classify: classifyAuxiliaryEnd || classifyQuestionEnd,
        clock,
        quietMs: this.turns.quietMs,
        questionMode: lowLatencyQuestions,
        onFailure: (capture, reason) => this.failCapture(capture, reason),
        onReceipt: (capture, details) => {
          if (this.receiptCapture === capture) {
            if (this.lowLatencyQuestions) this.acceptLowLatencyQuestion(capture, details);
            else this.startQuestionReceipt(capture, details);
          }
        },
        onSpeech: (capture) => {
          const receipt = this.captureReceipt;
          if (
            receipt?.capture === capture &&
            receipt.origin === 'auxiliary_semantic' &&
            !receipt.started &&
            !receipt.played &&
            !receipt.owned
          ) {
            receipt.cancelledForSpeech = true;
            receipt.controller.abort();
          }
        },
        onEvent: (type, payload) => this.session.append(type, payload),
      });
    this.running = true;
    this.questionPreroll = [];
    this.preroll = [];
    this.streams = new Set();
    this.lastVoice = -Infinity;
    this.retryAfter = 0;
    this.epoch = 0;
    this.inputMode = 'asr';
    this.metrics = { frames: 0, voiceFrames: 0, lastAudioAt: null, lastVoiceAt: null, transcripts: 0, questions: 0 };
  }
  get busy() {
    return Boolean(this.captureFailureActive) || active.has(this.session.current?.status);
  }
  transcript(entry, epoch, { contextOnly = false, operationId = null } = {}) {
    if (!this.running || epoch !== this.epoch) return { id: null };
    const event = this.session.transcript(entry, { operationId });
    if (!event.id) return event;
    this.afterTranscript(entry, event, { contextOnly });
    return event;
  }
  // 批量入口：整批（含 checkpoint）一次提交，再逐条沿用单条接纳后的唤醒/对齐副作用。
  // 与单条路径的差异：副作用在整批安装后按序执行，供 turns.observe 读取的投影包含同批后续条目。
  transcriptBatch(items, epoch, options = {}) {
    if (!this.running || epoch !== this.epoch) return { events: [], results: items.map(() => null), receipt: null };
    const result = this.session.transcriptBatch(items, options);
    result.results.forEach((event, index) => {
      if (event) this.afterTranscript(items[index], event, options);
    });
    return result;
  }
  afterTranscript(entry, event, { contextOnly = false } = {}) {
    if (
      entry.participantId === this.turns.pending?.speaker &&
      (!Number.isFinite(this.turns.pending?.sealedEndMs) || entry.startMs <= this.turns.pending.sealedEndMs + 1000)
    ) {
      this.endDecision?.abort();
      this.endVerdict = null;
    }
    this.metrics.transcripts++;
    if (entry.final) this.metrics.lastFinalTranscriptAt = this.clock();
    if (this.lowLatencyQuestions) {
      // Native text is context, never a second submission of the ASR question.
      const p = this.turns.pending,
        a = p?.anchor;
      if (
        p?.speaker === null &&
        a &&
        entry.final &&
        !contextOnly &&
        (isBareWake(entry.text, wakeNames) ||
          this.turns.address.test(entry.text) ||
          /^(?:access|next\s+is)[\p{P}\s]*$/iu.test(entry.text)) &&
        Math.abs(entry.startMs - a.startMs) <= 2000 &&
        entry.endMs >= a.startMs - 500 &&
        entry.startMs <= a.endMs + 1000
      ) {
        p.speaker = entry.participantId;
        this.session.append('question.speaker_aligned', { sourceId: event.id, participantId: entry.participantId });
      }
      this.onState({ type: 'transcript', intent: 'context', final: entry.final });
      return;
    }
    const intent = this.turns.observe(event, { busy: this.busy, contextOnly });
    if (['stop', 'listening'].includes(intent.kind)) this.decision?.abort();
    if (intent.kind === 'stop') {
      this.cancelWake();
      this.session.stop('addressed_stop');
    }
    if (intent.kind === 'candidate') void this.decide(event);
    if (intent.kind === 'wake')
      this.announceWake({ sourceId: event.id, startMs: entry.startMs, endMs: entry.endMs, source: this.inputMode });
    this.onState({ type: 'transcript', intent: intent.kind, questionText: intent.text || '', final: entry.final });
  }
  armWake(anchor) {
    if (!this.running || this.busy) return false;
    if (this.turns.pending) {
      const p = this.turns.pending;
      if (
        !this.turns.canRearm() ||
        !Number.isFinite(anchor?.startMs) ||
        !Number.isFinite(anchor?.endMs) ||
        anchor.endMs < anchor.startMs ||
        anchor.startMs <= Math.max(p.anchor?.endMs ?? -Infinity, p.lastSpeechEndMs ?? -Infinity) + 2000
      )
        return false;
      this.session.append('question.capture_restarted', { reason: 'explicit_new_wake' });
      this.cancelWake();
    }
    if (!this.turns.arm(anchor)) return false;
    if (this.lowLatencyQuestions) {
      const p = this.turns.pending;
      p.phase = 'listening';
      p.acknowledgedAt = this.clock();
      p.inputStartMs = anchor.seed ? anchor.startMs : anchor.endMs;
      if (anchor.seed) p.seed = anchor.seed;
      this.receiptListener?.sync(p);
      const after = anchor.seed?.endMs ?? anchor.endMs;
      for (const frame of this.questionPreroll) {
        const skip = Math.max(0, Math.ceil((after - frame.at) * 16) * 2);
        if (skip < frame.pcm.length) {
          const pcm = frame.pcm.subarray(skip);
          this.receiptListener?.push(pcm, frame.at + skip / 32, pcmRms(pcm) >= this.threshold);
        }
      }
      if (anchor.seed) {
        this.session.append('wake.detected', {
          startMs: anchor.startMs,
          endMs: anchor.endMs,
          source: 'name_and_question_asr',
          detectedAt: this.clock(),
        });
        this.onState({ type: 'wake_acknowledged', intent: 'listening' });
        return true;
      }
    }
    this.announceWake({ ...anchor, source: 'name_only_asr' });
    return true;
  }
  announceWake(details) {
    if ((this.wakeController && !this.wakeController.signal.aborted) || !this.turns.pending) return;
    const pending = this.turns.pending,
      controller = new AbortController(),
      started = this.clock();
    this.wakeController = controller;
    const timer = this.lowLatencyQuestions ? setTimeout(() => controller.abort(), 4000) : null;
    this.session.append('wake.detected', { ...details, detectedAt: started });
    this.onState({ type: 'wake', intent: 'acknowledging' });
    this.wakeReply = Promise.resolve()
      .then(() =>
        this.wakeResponder({
          signal: controller.signal,
          onStart: () => {
            if (!controller.signal.aborted)
              this.session.append('wake.audio_started', {
                source: details.source,
                detectedToAudioMs: this.clock() - started,
                speechEndToAudioMs: this.clock() - details.endMs,
              });
          },
        }),
      )
      .then((receipt) => {
        if (controller.signal.aborted || this.turns.pending !== pending) return;
        if (!receipt || !['receiver_ack', 'player_ack'].includes(receipt.kind))
          throw Error('Wake audio was not played');
        this.turns.acknowledged();
        this.session.append('wake.listening', { speakerId: pending.speaker, timeoutMs: this.turns.wakeWaitMs });
        this.onState({ type: 'wake_acknowledged', intent: 'listening' });
      })
      .catch(() => {
        if (!controller.signal.aborted && this.turns.pending === pending) {
          if (!this.lowLatencyQuestions) this.turns.pending = null;
          this.session.append('wake.failed', { reason: 'wake_audio_failed' });
          this.onState({ type: 'wake_failed' });
        }
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.wakeController === controller) {
          this.wakeController = null;
          this.wakeReply = null;
        }
      });
  }
  get receiptCapture() {
    return this.questionResponder && this.running && !this.busy && this.turns.pending?.phase === 'listening'
      ? this.turns.pending
      : null;
  }
  startQuestionReceipt(capture, { audioEndMs, origin = 'audio_pause' } = {}) {
    if (!this.questionResponder || this.captureReceipt?.capture === capture) return this.captureReceipt;
    const feedback = { capture, controller: new AbortController(), played: false, owned: false, audioEndMs, origin };
    this.captureReceipt = feedback;
    feedback.done = this.playQuestionReceipt(feedback, origin);
    feedback.done.catch(() => {});
    return feedback;
  }
  async playQuestionReceipt(feedback, origin, answerId) {
    const { controller, audioEndMs } = feedback;
    controller.signal.throwIfAborted();
    const timer = this.lowLatencyQuestions ? setTimeout(() => controller.abort(), 4000) : null;
    try {
      const receipt = await this.questionResponder({
        signal: controller.signal,
        onStart: () => {
          controller.signal.throwIfAborted();
          feedback.started = true;
          if (feedback.capture) {
            feedback.capture.receiptAt ??= this.clock();
            // A complete auxiliary verdict plus three seconds of quiet closes
            // collection when the audible receipt starts. Keep the native text
            // and speaker authoritative; later meeting speech stays context.
            if (origin === 'auxiliary_semantic' && Number.isFinite(audioEndMs)) {
              feedback.capture.sealedEndMs = audioEndMs;
              feedback.capture.lastAudioEndMs = audioEndMs;
            }
          }
          this.session.append('question.receipt_audio_started', {
            origin,
            answerId,
            questionEndToFeedbackMs: Number.isFinite(audioEndMs) ? this.clock() - audioEndMs : null,
          });
          this.onState({ type: 'question_receipt', origin });
        },
      });
      controller.signal.throwIfAborted();
      if (!receipt || !['receiver_ack', 'player_ack'].includes(receipt.kind))
        throw Error('Question receipt was not played');
      feedback.played = true;
      this.session.append('question.receipt_completed', { origin, answerId });
      return receipt;
    } catch (error) {
      if (!controller.signal.aborted) this.session.append('question.receipt_failed', { origin, answerId });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  async acknowledgeQuestion({ answerId, signal, audioEndMs }) {
    // Only audio output waits for a preceding wake cue; model work is parallel.
    if (this.lowLatencyQuestions && this.wakeReply) await this.wakeReply;
    signal?.throwIfAborted();
    const prior = this.answerReceipts.get(answerId);
    this.answerReceipts.delete(answerId);
    const feedback = prior || { controller: new AbortController(), played: false, owned: true, audioEndMs };
    const cancel = () => feedback.controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    let activeReceipt = feedback;
    this.answerReceipt = feedback;
    try {
      if (prior) {
        try {
          return await prior.done;
        } catch (error) {
          signal?.throwIfAborted();
          if (prior.controller.signal.aborted && !prior.cancelledForSpeech) throw error;
        }
      }
      // No early receipt (or a failed attempt): confirm immediately after native
      // acceptance. Do not add another deliberate "thinking" delay or filler.
      const fallback = prior ? { controller: new AbortController(), played: false, owned: true } : feedback;
      activeReceipt = fallback;
      this.answerReceipt = fallback;
      const cancelFallback = () => fallback.controller.abort();
      signal?.addEventListener('abort', cancelFallback, { once: true });
      try {
        signal?.throwIfAborted();
        return await this.playQuestionReceipt(
          fallback,
          this.lowLatencyQuestions ? 'low_latency_question' : 'native_question',
          answerId,
        );
      } finally {
        signal?.removeEventListener('abort', cancelFallback);
      }
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (this.answerReceipt === activeReceipt) this.answerReceipt = null;
    }
  }
  clearQuestionFeedback({ all = false } = {}) {
    this.questionFeedback.reset();
    if (this.captureReceipt && (all || !this.captureReceipt.owned)) this.captureReceipt.controller.abort();
    this.captureReceipt = null;
    if (all) {
      this.answerReceipt?.controller.abort();
      for (const receipt of this.answerReceipts.values()) receipt.controller.abort();
      this.answerReceipts.clear();
    }
  }
  cancelWake() {
    this.receiptListener?.clear();
    this.endDecision?.abort();
    this.endVerdict = null;
    this.wakeController?.abort();
    this.clearQuestionFeedback({ all: true });
    this.turns.cancelPending();
  }
  setInputMode(mode) {
    if (!['asr', 'feishu_native'].includes(mode)) throw Error('Invalid transcript input mode');
    if (this.inputMode === mode) return;
    if (this.lowLatencyQuestions) {
      this.inputMode = mode;
      return;
    }
    this.receiptListener?.clear();
    this.endDecision?.abort();
    this.endVerdict = null;
    this.decision?.abort();
    this.epoch++;
    for (const stream of this.streams) stream.close();
    this.wakeController?.abort();
    this.clearQuestionFeedback();
    this.streams.clear();
    this.stream = null;
    this.preroll = [];
    this.turns.reset();
    this.lastVoice = -Infinity;
    this.retryAfter = 0;
    this.inputMode = mode;
    this.turns.speakerAware = this.twoStageWake && mode === 'feishu_native';
  }
  async decide(event) {
    if (!this.classifyAddress) return;
    const now = this.clock();
    this.decisions = this.decisions.filter((at) => now - at < 30000);
    if (this.decisions.length >= 5) return;
    this.decisions.push(now);
    this.decision?.abort();
    const controller = new AbortController();
    this.decision = controller;
    const epoch = this.epoch;
    try {
      const decision = await this.classifyAddress({
        text: event.payload.text,
        recent: this.session
          .latestTranscript()
          .slice(-4)
          .map((e) => e.payload.text),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (
        controller.signal.aborted ||
        !this.running ||
        epoch !== this.epoch ||
        !this.session.latestTranscript().some((e) => e.id === event.id)
      )
        return;
      this.session.append('wake.decision', { sourceId: event.id, addressed: decision.addressed === true });
      if (!decision.addressed) return;
      const intent = this.turns.observe(event, { busy: this.busy, confirmedQuestion: decision.question });
      if (intent.kind === 'stop') {
        this.cancelWake();
        this.session.stop('addressed_stop');
      }
      if (intent.kind === 'wake')
        this.announceWake({
          sourceId: event.id,
          startMs: event.payload.startMs,
          endMs: event.payload.endMs,
          source: this.inputMode,
        });
      this.onState({ type: 'wake_confirmed', intent: intent.kind });
    } catch {
      /* Uncertain, failed, or cancelled classifications never trigger speech. */
    } finally {
      if (this.decision === controller) this.decision = null;
    }
  }
  push(pcm, at = this.clock() - 200) {
    if (!this.running) return;
    const now = this.clock(),
      voiced = pcmRms(pcm) >= this.threshold;
    if (this.lowLatencyQuestions) {
      this.questionPreroll.push({ pcm: Buffer.from(pcm), at });
      this.questionPreroll = this.questionPreroll.slice(-50);
    }
    this.metrics.frames++;
    this.metrics.lastAudioAt = now;
    if (voiced) {
      this.activityRunMs =
        now - (this.lastActivityFrameAt ?? -Infinity) <= 600
          ? (this.activityRunMs || 0) + pcm.length / 32
          : pcm.length / 32;
      this.lastActivityFrameAt = now;
      this.lastVoice = now;
      this.metrics.voiceFrames++;
      this.metrics.lastVoiceAt = now;
      // A single click/noise frame cannot hold the native-caption watermark
      // forever. Sustained speech still cancels an in-flight end decision.
      if (
        !Number.isFinite(this.turns.pending?.sealedEndMs) &&
        (!this.classifyQuestionEnd || this.activityRunMs >= 300)
      ) {
        this.endDecision?.abort();
        this.endVerdict = null;
        this.turns.activity(now);
      }
    }
    this.questionFeedback.push({ capture: this.receiptCapture, voiced, startMs: at, durationMs: pcm.length / 32 });
    if (this.receiptListener) {
      this.receiptListener.sync(
        this.lowLatencyQuestions || this.inputMode === 'feishu_native' ? this.receiptCapture : null,
      );
      this.receiptListener.push(pcm, at, voiced);
    }
    if (this.lowLatencyQuestions || this.inputMode === 'feishu_native') return;
    if (now < this.retryAfter) return;
    if (this.stream?.ended) this.stream = null;
    if (!this.stream) {
      if (!voiced) {
        this.preroll.push({ pcm: Buffer.from(pcm), at });
        this.preroll = this.preroll.slice(-6);
        return;
      }
      const epoch = this.epoch;
      const stream = this.createAsr(this.speech, {
        participantId: 'meeting-mix',
        participantName: '会议混合音频（未区分说话人）',
        onTranscript: (entry) => this.transcript(entry, epoch),
        onGap: (reason) => {
          if (!this.running || epoch !== this.epoch) return;
          this.retryAfter = this.clock() + 5000;
          this.decision?.abort();
          this.turns.reset();
          if (!this.session.deferSpeechDuringAnswer) this.session.stop('asr_gap');
          this.session.append('transcript.gap', { reason });
          this.onState({ type: 'asr_gap' });
        },
      });
      this.stream = stream;
      this.streams.add(stream);
      for (const old of this.preroll) stream.push(old.pcm, old.at);
      this.preroll = [];
      // Keep final ASR revisions after silence, without cutting off long speech.
      stream.channel?.done.finally(() => this.streams.delete(stream)).catch(() => {});
    }
    // Preserve soft opening syllables after a pause even while ASR is still open.
    // Previously these frames were discarded until the next loud syllable.
    if (voiced || now - this.lastVoice <= 600) {
      try {
        if (voiced && this.preroll.length) {
          for (const old of this.preroll) this.stream.push(old.pcm, old.at);
          this.preroll = [];
        }
        this.stream.push(pcm, at);
      } catch {
        this.stream.close();
        this.stream = null;
        this.retryAfter = now + 5000;
        this.turns.reset();
        if (!this.session.deferSpeechDuringAnswer) this.session.stop('audio_push_failed');
        this.session.append('transcript.gap', { reason: 'audio_push_failed' });
      }
    } else {
      this.preroll.push({ pcm: Buffer.from(pcm), at });
      this.preroll = this.preroll.slice(-6);
    }
  }
  tick() {
    if (!this.running) return;
    if (this.receiptListener) {
      this.receiptListener.sync(
        this.lowLatencyQuestions || this.inputMode === 'feishu_native' ? this.receiptCapture : null,
      );
      this.receiptListener.tick();
    }
    if (this.busy) return;
    if (this.lowLatencyQuestions) {
      const p = this.turns.pending;
      if (p && this.clock() - p.startedAt > this.turns.maxQuestionMs) this.failCapture(p, 'question_capture_timeout');
      return;
    }
    if (!this.classifyQuestionEnd) this.questionFeedback.tick(this.receiptCapture);
    const capture = this.turns.pending;
    if (this.commitEnd()) return;
    const intent = this.turns.tick();
    if (intent?.kind === 'capture_failed') {
      this.cancelWake();
      this.session.append('question.capture_failed', { reason: intent.reason });
      this.onState({ type: 'capture_failed', reason: intent.reason });
      if (this.captureFailureResponder) {
        const controller = new AbortController();
        this.wakeController = controller;
        this.captureFailureActive = true;
        void abortable((signal) => this.captureFailureResponder({ signal }), controller.signal, this.cueTimeoutMs)
          .catch(() => {})
          .finally(() => {
            this.captureFailureActive = false;
            if (this.wakeController === controller) this.wakeController = null;
          });
      }
      return;
    }
    if (intent?.kind === 'expired') {
      this.receiptListener?.clear();
      this.clearQuestionFeedback();
      this.session.append('wake.expired', {});
      this.onState({ type: 'wake_expired' });
      return;
    }
    if (intent?.kind === 'end_candidate') {
      void this.decideEnd(intent, capture);
      return;
    }
    if (intent?.kind !== 'question') return;
    this.submitQuestion(intent, capture);
  }
  failCapture(capture, reason) {
    if (!capture || this.turns.pending !== capture || this.busy) return;
    this.cancelWake();
    this.session.append('question.capture_failed', { reason });
    this.onState({ type: 'capture_failed', reason });
    if (this.captureFailureResponder) {
      const controller = new AbortController();
      this.wakeController = controller;
      this.captureFailureActive = true;
      void abortable((signal) => this.captureFailureResponder({ signal }), controller.signal, this.cueTimeoutMs)
        .catch(() => {})
        .finally(() => {
          this.captureFailureActive = false;
          if (this.wakeController === controller) this.wakeController = null;
        });
    }
  }
  acceptLowLatencyQuestion(capture, details) {
    if (!this.running || this.busy || this.turns.pending !== capture || !details.question?.trim()) return;
    // Preserve provenance: mixed ASR is a question, not a fake Feishu speaker transcript.
    this.session.append('question.low_latency_accepted', {
      text: details.question,
      startMs: details.startMs,
      endMs: details.endMs,
      participantId: capture.speaker,
      source: 'volc_post_wake',
    });
    this.turns.cancelPending();
    this.endDecision?.abort();
    this.endVerdict = null;
    this.submitQuestion(
      {
        kind: 'question',
        question: details.question,
        sourceIds: [],
        audioEndMs: details.audioEndMs,
        transcriptAt: details.transcriptAt,
        participantId: capture.speaker,
      },
      capture,
    );
  }
  async decideEnd(intent, capture) {
    if (this.endDecision && !this.endDecision.signal.aborted) return;
    const controller = new AbortController();
    this.endDecision = controller;
    capture.checkedSignature = intent.signature;
    const startedAt = this.clock();
    this.session.append('question.boundary_started', { sourceIds: intent.sourceIds, precheck: true });
    this.onState({ type: 'checking_question_end' });
    try {
      const result = await this.classifyQuestionEnd({ question: intent.question, signal: controller.signal });
      if (
        controller.signal.aborted ||
        !this.running ||
        this.busy ||
        this.turns.pending !== capture ||
        this.turns.signature() !== intent.signature
      )
        return;
      this.session.append('question.boundary_checked', {
        complete: result.complete === true,
        sourceIds: intent.sourceIds,
        durationMs: this.clock() - startedAt,
        precheck: true,
      });
      if (!result.complete) {
        this.onState({ type: 'question_continues' });
        return;
      }
      this.endVerdict = { capture, signature: intent.signature };
      this.commitEnd();
    } catch {
      if (!controller.signal.aborted && this.turns.pending === capture) {
        this.session.append('question.boundary_failed', { sourceIds: intent.sourceIds });
        this.onState({ type: 'question_continues' });
        // A failed semantic check never submits a fragment. Permit one retry
        // after a quiet backoff, then require new speech instead of looping.
        if ((capture.boundaryFailures = (capture.boundaryFailures || 0) + 1) < 2) {
          capture.checkedSignature = null;
          capture.changedAt = this.clock() + 3000;
        }
      }
    } finally {
      if (this.endDecision === controller) this.endDecision = null;
    }
  }
  commitEnd() {
    const verdict = this.endVerdict;
    if (!verdict) return false;
    if (
      !this.running ||
      this.busy ||
      this.turns.pending !== verdict.capture ||
      this.turns.signature() !== verdict.signature
    ) {
      this.endVerdict = null;
      return false;
    }
    if (!this.turns.canAccept(verdict.signature)) return false;
    this.endVerdict = null;
    const ready = this.turns.accept(verdict.signature);
    if (ready) {
      this.submitQuestion(ready, verdict.capture);
      return true;
    }
    return false;
  }
  submitQuestion(intent, capture) {
    this.receiptListener?.clear();
    this.session.append('question.addressed', { text: intent.question, sourceIds: intent.sourceIds });
    const selected = this.session.latestTranscript().filter((e) => intent.sourceIds.includes(e.id));
    const voiceLastAt =
      intent.audioEndMs ??
      (this.inputMode === 'feishu_native' && selected.length
        ? Math.max(...selected.map((e) => e.payload.endMs))
        : this.lastVoice);
    const finalTranscriptAt =
      intent.transcriptAt ??
      (selected.length ? Math.max(...selected.map((e) => e.at)) : this.metrics.lastFinalTranscriptAt);
    const feedback = this.captureReceipt?.capture === capture ? this.captureReceipt : null;
    const result = this.session.send({
      requestId: randomUUID(),
      text: intent.question,
      timing: {
        ...(this.lowLatencyQuestions
          ? { questionSource: 'volc_post_wake', questionParticipantId: intent.participantId ?? null }
          : {}),
        voiceLastAt,
        finalTranscriptAt,
        questionReadyAt: this.clock(),
        ...(this.lowLatencyQuestions || this.inputMode === 'feishu_native' ? { contextThroughMs: voiceLastAt } : {}),
      },
    });
    if (feedback) {
      feedback.owned = true;
      this.answerReceipts.set(result.answerId, feedback);
    }
    this.metrics.questions++;
    this.onState({ type: 'question' });
  }
  reset() {
    this.receiptListener?.clear();
    this.endDecision?.abort();
    this.endVerdict = null;
    this.decision?.abort();
    this.wakeController?.abort();
    this.clearQuestionFeedback({ all: true });
    this.epoch++;
    for (const stream of this.streams) stream.close();
    this.streams.clear();
    this.stream = null;
    this.preroll = [];
    this.questionPreroll = [];
    this.turns.reset();
    this.lastVoice = -Infinity;
    this.retryAfter = 0;
    return this.session.resetContext();
  }
  close() {
    this.receiptListener?.clear();
    this.endDecision?.abort();
    this.endVerdict = null;
    this.decision?.abort();
    this.wakeController?.abort();
    this.clearQuestionFeedback({ all: true });
    this.running = false;
    this.epoch++;
    for (const stream of this.streams) stream.close();
    this.streams.clear();
    this.session.stop('voice_loop_closed');
  }
}
