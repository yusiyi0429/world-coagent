// A short receipt confirms audio activity after wake, not the question's meaning
// or speaker identity. Feishu captions remain authoritative for the actual task.
import type { PendingQuestion } from './addressing.ts';

type FeedbackCapture = PendingQuestion;

type PauseHandler = (capture: FeedbackCapture, pause: { audioEndMs: number | null; voiceMs: number }) => void;

export class QuestionFeedback {
  declare clock: () => number;
  declare onPause: PauseHandler;
  declare settleMs: number;
  declare minVoiceMs: number;
  declare guardMs: number;
  declare capture: FeedbackCapture | null | undefined;
  declare voiceMs: number;
  declare lastEndMs: number | null;
  declare sent: boolean;
  constructor({
    clock = Date.now,
    onPause,
    settleMs = 1000,
    minVoiceMs = 300,
    guardMs = 150,
  }: {
    clock?: () => number;
    onPause: PauseHandler;
    settleMs?: number;
    minVoiceMs?: number;
    guardMs?: number;
  }) {
    Object.assign(this, { clock, onPause, settleMs, minVoiceMs, guardMs });
    this.reset();
  }
  reset() {
    this.capture = null;
    this.voiceMs = 0;
    this.lastEndMs = null;
    this.sent = false;
  }
  sync(capture: FeedbackCapture | null | undefined): capture is FeedbackCapture {
    if (this.capture !== capture) {
      this.reset();
      this.capture = capture;
    }
    return Boolean(capture);
  }
  push({
    capture,
    voiced,
    startMs,
    durationMs,
  }: {
    capture: FeedbackCapture | null | undefined;
    voiced: boolean;
    startMs: number;
    durationMs: number;
  }) {
    if (!this.sync(capture) || this.sent || !voiced) return;
    const endMs = startMs + durationMs,
      after = Number(capture.acknowledgedAt) + this.guardMs;
    if (!Number.isFinite(after) || endMs <= after || endMs > this.clock() + 1000) return;
    if (this.lastEndMs !== null && startMs - this.lastEndMs > 700) this.voiceMs = 0;
    this.voiceMs += Math.max(0, endMs - Math.max(startMs, after));
    this.lastEndMs = endMs;
    // This only keeps an active spoken question from expiring while captions lag.
    // It never identifies the speaker or supplies text to the answering model.
    capture.audioHeardAt = this.clock();
  }
  tick(capture: FeedbackCapture | null | undefined) {
    if (
      !this.sync(capture) ||
      this.sent ||
      this.voiceMs < this.minVoiceMs ||
      this.clock() - Number(this.lastEndMs) < this.settleMs
    )
      return;
    this.sent = true;
    this.onPause(capture, { audioEndMs: this.lastEndMs, voiceMs: this.voiceMs });
  }
}
