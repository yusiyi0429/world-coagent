import { randomUUID } from 'node:crypto';
import { ParticipantAsr } from '@nexus/session/speech.mjs';
import { isBareWake, AddressedTurns, wakeNames } from './addressing.ts';
import { pcmRms } from './voice-loop.ts';
import type { Seed } from './addressing.ts';
import type { AsrEntry, AsrStream, CreateAsr } from './types.ts';
import type { WakeAnchor } from './voice-loop.ts';

type ContextEntry = AsrEntry & { source: string };
type WakeCandidate = { startMs: number; endMs: number; observedAt: number; final: boolean; seed?: Seed };

// One continuous mixed-audio stream provides provisional context and gated wake detection.
export class FastWake {
  declare speech: unknown;
  declare enabled: () => boolean;
  declare onWake: (anchor: WakeAnchor) => boolean;
  declare allowQuestions: boolean;
  declare onContext: ((entry: ContextEntry) => { id: string | null } | null | undefined) | null;
  declare wakeEnabled: () => boolean;
  declare clock: () => number;
  declare threshold: number;
  declare createAsr: CreateAsr;
  declare prefix: RegExp;
  declare preroll: { pcm: Buffer; at: number }[];
  declare epoch: number;
  declare contextEpoch: number;
  declare retryAt: number;
  declare lastVoice: number;
  declare metrics: { triggers: number; gaps: number; lastTriggerAt?: number };
  declare stream: AsrStream | null | undefined;
  declare candidate: WakeCandidate | null | undefined;
  declare wakeBlockedThroughMs: number | undefined;
  declare lastWakeEndMs: number | undefined;
  constructor({
    speech,
    enabled,
    onWake,
    allowQuestions = false,
    onContext = null,
    wakeEnabled = enabled,
    clock = Date.now,
    threshold = 140,
    createAsr = (s, o) => new ParticipantAsr(s, o),
  }: {
    speech: unknown;
    enabled: () => boolean;
    onWake: (anchor: WakeAnchor) => boolean;
    allowQuestions?: boolean;
    onContext?: ((entry: ContextEntry) => { id: string | null } | null | undefined) | null;
    wakeEnabled?: () => boolean;
    clock?: () => number;
    threshold?: number;
    createAsr?: CreateAsr;
  }) {
    Object.assign(this, {
      speech,
      enabled,
      onWake,
      allowQuestions,
      onContext,
      wakeEnabled,
      clock,
      threshold,
      createAsr,
    });
    this.prefix = new AddressedTurns({ names: wakeNames }).address;
    this.preroll = [];
    this.epoch = 0;
    this.contextEpoch = 0;
    this.retryAt = 0;
    this.lastVoice = -Infinity;
    this.metrics = { triggers: 0, gaps: 0 };
  }
  stopStream() {
    this.epoch++;
    this.contextEpoch++;
    this.stream?.close();
    this.stream = null;
    this.candidate = null;
    this.preroll = [];
  }
  push(pcm: Buffer, at = this.clock() - 200) {
    if (!this.enabled()) {
      if (this.stream || this.candidate) this.stopStream();
      return;
    }
    const now = this.clock(),
      voiced = pcmRms(pcm) >= this.threshold;
    if (!this.wakeEnabled())
      this.wakeBlockedThroughMs = Math.max(this.wakeBlockedThroughMs ?? -Infinity, at + pcm.length / 32);
    if (voiced) this.lastVoice = now;
    if (now < this.retryAt) return;
    if (this.stream?.ended) this.stream = null;
    if (!this.stream) {
      if (!voiced) {
        this.preroll.push({ pcm: Buffer.from(pcm), at });
        this.preroll = this.preroll.slice(-6);
        return;
      }
      const epoch = ++this.epoch,
        contextEpoch = this.contextEpoch;
      this.stream = this.createAsr(this.speech, {
        participantId: 'wake-name-only',
        participantName: '',
        onTranscript: (entry) => {
          if (contextEpoch !== this.contextEpoch || !this.enabled()) return { id: null };
          const contextEvent = this.onContext?.({
            ...entry,
            participantId: 'volc-mixed',
            participantName: '',
            source: 'volc_live',
          });
          // A draining stream may deliver a fresh question after the next stream
          // starts. Admit it only if it began after the last busy/listening window
          // and has not already triggered; speech during an answer stays context.
          if (
            entry.startMs < (this.wakeBlockedThroughMs ?? -Infinity) ||
            entry.endMs <= (this.lastWakeEndMs ?? -Infinity)
          )
            return contextEvent || { id: null };
          if (!this.wakeEnabled()) {
            this.candidate = null;
            return contextEvent || { id: null };
          }
          const match = this.allowQuestions ? String(entry.text).match(this.prefix) : null;
          const body = match
            ? String(entry.text)
                .slice(match[0].length)
                .replace(/^[\p{P}\s]+/gu, '')
                .trim()
            : '';
          const direct =
            body && !/^(?:的|是|这个(?:产品|名字))|^(?:昨天|之前|上次|以前)(?:说过|说的|提过|给过)/.test(body);
          if (
            (isBareWake(entry.text) || direct) &&
            this.clock() - entry.endMs >= -1000 &&
            this.clock() - entry.endMs < 5000
          )
            this.candidate = {
              startMs: entry.startMs,
              endMs: entry.endMs,
              observedAt: this.clock(),
              final: entry.final,
              ...(direct
                ? { seed: { text: body, startMs: entry.startMs, endMs: entry.endMs, final: entry.final } }
                : {}),
            };
          else this.candidate = null;
          return contextEvent || { id: 'wake-only:' + randomUUID() };
        },
        onGap: () => {
          if (epoch !== this.epoch) return;
          this.metrics.gaps++;
          this.retryAt = this.clock() + 5000;
          this.stopStream();
        },
      });
      for (const old of this.preroll) this.stream.push(old.pcm, old.at);
      this.preroll = [];
    }
    if (voiced || now - this.lastVoice < 600) {
      try {
        for (const old of this.preroll) this.stream.push(old.pcm, old.at);
        this.preroll = [];
        this.stream.push(pcm, at);
      } catch {
        this.metrics.gaps++;
        this.retryAt = now + 5000;
        this.stopStream();
      }
    } else {
      this.preroll.push({ pcm: Buffer.from(pcm), at });
      this.preroll = this.preroll.slice(-6);
    }
  }
  tick() {
    if (!this.enabled()) {
      if (this.stream || this.candidate) this.stopStream();
      return;
    }
    if (!this.wakeEnabled()) {
      this.candidate = null;
      return;
    }
    const c = this.candidate,
      now = this.clock();
    if (
      !c ||
      now - c.endMs > 5000 ||
      (c.seed ? !c.final : now - this.lastVoice < 450 || (!c.final && now - c.observedAt < 250))
    )
      return;
    if (this.onContext) this.candidate = null;
    else this.stopStream();
    if (this.onWake({ startMs: c.startMs, endMs: c.endMs, ...(c.seed ? { seed: c.seed } : {}) })) {
      this.lastWakeEndMs = c.endMs;
      this.metrics.triggers++;
      this.metrics.lastTriggerAt = now;
    }
  }
  close() {
    this.stopStream();
  }
}
