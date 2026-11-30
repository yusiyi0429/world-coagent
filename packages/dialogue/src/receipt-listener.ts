import { abortable } from '@nexus/session/abortable.mjs';
import { randomUUID } from 'node:crypto';
import type { PendingQuestion } from './addressing.ts';
import type { AsrEntry, AsrStream, CreateAsr, Emit } from './types.ts';

type Part = { text: string; startMs: number; endMs: number; final: boolean };
type Receipt = {
  audioEndMs: number;
  origin: string;
  question?: string;
  transcriptAt?: number;
  startMs?: number;
  endMs?: number;
};
export type Classify = (input: { question: string; signal: AbortSignal }) => Promise<{ complete?: unknown }>;

// Short-lived post-wake ASR. In question mode it supplies the question only;
// native captions remain the meeting history and speaker evidence.
export class ReceiptListener {
  declare speech: unknown;
  declare createAsr: CreateAsr;
  declare classify: Classify;
  declare clock: () => number;
  declare onReceipt: (capture: PendingQuestion, receipt: Receipt) => void;
  declare onSpeech: (capture: PendingQuestion) => void;
  declare onEvent: Emit;
  declare questionMode: boolean;
  declare onFailure: (capture: PendingQuestion | null, reason: string) => void;
  declare quietMs: number;
  declare precheckMs: number;
  declare metrics: { windows: number; streams: number; checks: number; receipts: number; gaps: number };
  declare epoch: number;
  declare decision: AbortController | null;
  declare stream: AsrStream | null;
  declare capture: PendingQuestion | null;
  declare parts: Map<string, Part>;
  declare roots: Map<string | null | undefined, string>;
  declare preroll: { pcm: Buffer; at: number }[];
  declare lastVoice: number;
  declare activityRunMs: number;
  declare lastActivityAt: number;
  declare voiceMs: number;
  declare changedAt: number;
  declare checked: string | null;
  declare verdict: string | null;
  declare sent: boolean;
  declare failed: boolean;
  declare checkFailures: number;
  constructor({
    speech,
    createAsr,
    classify,
    clock = Date.now,
    onReceipt,
    onSpeech = () => {},
    onEvent = () => {},
    questionMode = false,
    onFailure = () => {},
    quietMs = 3000,
    precheckMs = 150,
  }: {
    speech: unknown;
    createAsr: CreateAsr;
    classify: Classify;
    clock?: () => number;
    onReceipt: (capture: PendingQuestion, receipt: Receipt) => void;
    onSpeech?: (capture: PendingQuestion) => void;
    onEvent?: Emit;
    questionMode?: boolean;
    onFailure?: (capture: PendingQuestion | null, reason: string) => void;
    quietMs?: number;
    precheckMs?: number;
  }) {
    Object.assign(this, {
      speech,
      createAsr,
      classify,
      clock,
      onReceipt,
      onSpeech,
      onEvent,
      questionMode,
      onFailure,
      quietMs,
      precheckMs,
    });
    this.metrics = { windows: 0, streams: 0, checks: 0, receipts: 0, gaps: 0 };
    this.epoch = 0;
    this.clear();
  }
  clear() {
    this.epoch++;
    this.decision?.abort();
    this.decision = null;
    this.stream?.close();
    this.stream = null;
    this.capture = null;
    this.parts = new Map();
    this.roots = new Map();
    this.preroll = [];
    this.lastVoice = -Infinity;
    this.activityRunMs = 0;
    this.lastActivityAt = -Infinity;
    this.voiceMs = 0;
    this.changedAt = 0;
    this.checked = null;
    this.verdict = null;
    this.sent = false;
    this.failed = false;
    this.checkFailures = 0;
  }
  sync(capture: PendingQuestion | null) {
    if (capture === this.capture) return;
    this.clear();
    if (capture) {
      this.capture = capture;
      this.metrics.windows++;
      if (this.questionMode && capture.seed) {
        this.lastVoice = capture.seed.endMs;
        this.voiceMs = 300;
        this.result({ ...capture.seed, final: true }, this.epoch);
      }
    }
  }
  question() {
    return [...this.parts.values()]
      .sort((a, b) => a.startMs - b.startMs)
      .map((p) => p.text)
      .join('');
  }
  signature() {
    return this.changedAt + ':' + this.lastVoice + ':' + this.question();
  }
  result(
    entry: Pick<AsrEntry, 'startMs' | 'endMs' | 'text'> & { final?: boolean; revisionOf?: string | null },
    epoch: number,
  ) {
    if (epoch !== this.epoch || !this.capture || this.failed || this.sent) return { id: null };
    const { startMs, endMs, text, final, revisionOf } = entry;
    if (
      !Number.isFinite(startMs) ||
      !Number.isFinite(endMs) ||
      endMs < startMs ||
      endMs <= (this.capture.inputStartMs ?? Number(this.capture.acknowledgedAt) + 150) ||
      endMs > this.clock() + 1000 ||
      typeof text !== 'string' ||
      !text.trim()
    )
      return { id: null };
    const id = (this.questionMode ? 'question-asr:' : 'receipt-only:') + randomUUID(),
      root = this.roots.get(revisionOf) || revisionOf || id;
    this.roots.set(id, root);
    this.parts.set(root, { text: text.trim(), startMs, endMs, final: Boolean(final) });
    if (this.parts.size > 200 || this.question().length > 6000) {
      this.fail();
      return { id: null };
    }
    this.decision?.abort();
    this.verdict = null;
    this.changedAt = this.clock();
    return { id };
  }
  fail() {
    if (this.failed) return;
    this.failed = true;
    this.decision?.abort();
    this.verdict = null;
    this.stream?.close();
    this.stream = null;
    this.parts.clear();
    this.roots.clear();
    this.preroll = [];
    this.metrics.gaps++;
    this.onEvent('question.auxiliary_gap', {
      fallback: this.questionMode ? 'explicit_failure' : 'native_question_end',
    });
    if (this.questionMode) this.onFailure(this.capture, 'question_asr_failed');
  }
  push(pcm: Buffer, at: number, voiced: boolean) {
    if (!this.capture || this.failed) return;
    const now = this.clock(),
      after = this.capture.inputStartMs ?? Number(this.capture.acknowledgedAt) + 150,
      end = at + pcm.length / 32;
    if (end <= after) return;
    if (this.sent) {
      if (voiced) this.onSpeech(this.capture);
      return;
    }
    if (voiced) {
      this.activityRunMs = now - this.lastActivityAt <= 400 ? this.activityRunMs + pcm.length / 32 : pcm.length / 32;
      this.lastActivityAt = now;
    }
    const sustained = voiced && this.activityRunMs >= 300;
    if (sustained) {
      this.voiceMs += Math.max(0, end - Math.max(at, after));
      this.lastVoice = now;
      this.capture.audioHeardAt = now;
      this.decision?.abort();
      this.verdict = null;
      this.onSpeech(this.capture);
    }
    if (this.stream?.ended) this.stream = null;
    if (!this.stream) {
      if (!voiced) {
        this.preroll.push({ pcm: Buffer.from(pcm), at });
        this.preroll = this.preroll.slice(-6);
        return;
      }
      const epoch = this.epoch;
      try {
        this.stream = this.createAsr(this.speech, {
          participantId: this.questionMode ? 'question-asr-mix' : 'receipt-only-mix',
          participantName: '',
          onTranscript: (e) => this.result(e, epoch),
          onGap: () => {
            if (epoch === this.epoch && !this.sent) this.fail();
          },
        });
        this.metrics.streams++;
        for (const p of this.preroll) this.stream.push(p.pcm, p.at);
        this.preroll = [];
      } catch {
        this.fail();
        return;
      }
    }
    try {
      if (voiced || now - this.lastVoice < 600) {
        for (const p of this.preroll) this.stream.push(p.pcm, p.at);
        this.preroll = [];
        this.stream.push(pcm, at);
      } else {
        this.preroll.push({ pcm: Buffer.from(pcm), at });
        this.preroll = this.preroll.slice(-6);
      }
    } catch {
      this.fail();
    }
  }
  ready(wait: number) {
    const p = [...this.parts.values()],
      now = this.clock();
    return (
      this.capture &&
      !this.failed &&
      !this.sent &&
      this.voiceMs >= 300 &&
      p.length &&
      p.every((x) => x.final) &&
      now - this.lastVoice >= wait &&
      now - this.lastActivityAt >= 300 &&
      now - this.changedAt >= this.precheckMs &&
      Math.max(...p.map((x) => x.endMs)) >= this.lastVoice - 1000
    );
  }
  tick() {
    if (!this.capture || this.failed || this.sent) return;
    if (
      this.questionMode &&
      Number.isFinite(this.lastVoice) &&
      this.clock() - this.lastVoice > 20000 &&
      (!this.parts.size ||
        [...this.parts.values()].some((p) => !p.final) ||
        Math.max(...[...this.parts.values()].map((p) => p.endMs)) < this.lastVoice - 1000)
    ) {
      this.fail();
      return;
    }
    if (this.verdict === this.signature() && this.ready(this.quietMs)) {
      this.sent = true;
      this.metrics.receipts++;
      this.stream?.close();
      this.stream = null;
      this.onReceipt(this.capture, {
        audioEndMs: this.lastVoice,
        origin: 'auxiliary_semantic',
        ...(this.questionMode
          ? {
              question: this.question(),
              transcriptAt: this.changedAt,
              startMs: Math.min(...[...this.parts.values()].map((p) => p.startMs)),
              endMs: Math.max(...[...this.parts.values()].map((p) => p.endMs)),
            }
          : {}),
      });
      return;
    }
    if (
      !this.ready(this.precheckMs) ||
      (this.decision && !this.decision.signal.aborted) ||
      this.checked === this.signature()
    )
      return;
    const signature = this.signature(),
      question = this.question(),
      capture = this.capture,
      epoch = this.epoch,
      controller = new AbortController(),
      started = this.clock();
    this.checked = signature;
    this.decision = controller;
    this.metrics.checks++;
    this.onEvent('question.auxiliary_check_started', {});
    void abortable((signal: AbortSignal) => this.classify({ question, signal }), controller.signal, 8000)
      .then((result: { complete?: unknown }) => {
        if (
          controller.signal.aborted ||
          epoch !== this.epoch ||
          capture !== this.capture ||
          signature !== this.signature()
        )
          return;
        this.onEvent('question.auxiliary_checked', {
          complete: result.complete === true,
          durationMs: this.clock() - started,
        });
        if (result.complete) this.verdict = signature;
        this.tick();
      })
      .catch(() => {
        if (!controller.signal.aborted && epoch === this.epoch) {
          this.onEvent('question.auxiliary_check_failed', {
            fallback: this.questionMode ? 'retry_then_explicit_failure' : 'native_question_end',
          });
          if (this.questionMode) {
            if (++this.checkFailures >= 2) this.fail();
            else {
              this.checked = null;
              this.changedAt = this.clock() + 1000;
            }
          }
        }
      })
      .finally(() => {
        if (this.decision === controller) this.decision = null;
      });
  }
  state() {
    return {
      enabled: true,
      active: Boolean(this.capture),
      source: 'volc_ephemeral',
      scope: this.questionMode ? 'post_wake_question' : 'post_wake_receipt_only',
      quietMs: this.quietMs,
      ...this.metrics,
    };
  }
}
