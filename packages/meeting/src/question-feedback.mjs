// A short receipt confirms audio activity after wake, not the question's meaning
// or speaker identity. Feishu captions remain authoritative for the actual task.
export class QuestionFeedback {
  constructor({ clock = Date.now, onPause, settleMs = 1000, minVoiceMs = 300, guardMs = 150 } = {}) {
    Object.assign(this, { clock, onPause, settleMs, minVoiceMs, guardMs });
    this.reset();
  }
  reset() {
    this.capture = null;
    this.voiceMs = 0;
    this.lastEndMs = null;
    this.sent = false;
  }
  sync(capture) {
    if (this.capture !== capture) {
      this.reset();
      this.capture = capture;
    }
    return Boolean(capture);
  }
  push({ capture, voiced, startMs, durationMs }) {
    if (!this.sync(capture) || this.sent || !voiced) return;
    const endMs = startMs + durationMs,
      after = capture.acknowledgedAt + this.guardMs;
    if (!Number.isFinite(after) || endMs <= after || endMs > this.clock() + 1000) return;
    if (this.lastEndMs !== null && startMs - this.lastEndMs > 700) this.voiceMs = 0;
    this.voiceMs += Math.max(0, endMs - Math.max(startMs, after));
    this.lastEndMs = endMs;
    // This only keeps an active spoken question from expiring while captions lag.
    // It never identifies the speaker or supplies text to the answering model.
    capture.audioHeardAt = this.clock();
  }
  tick(capture) {
    if (
      !this.sync(capture) ||
      this.sent ||
      this.voiceMs < this.minVoiceMs ||
      this.clock() - this.lastEndMs < this.settleMs
    )
      return;
    this.sent = true;
    this.onPause(capture, { audioEndMs: this.lastEndMs, voiceMs: this.voiceMs });
  }
}
