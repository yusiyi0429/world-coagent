import { spokenChars } from './barge-in.ts';

type SegmentKey = number | 'latest';

export type VoiceSegment = {
  start: number;
  confirmed: boolean;
  texts: Map<SegmentKey, string>;
  ignored: boolean;
  endedAt?: number | null;
  gapMs?: number;
};

export type SpeakingTurn = {
  id: string;
  kind: string;
  done?: boolean;
  finishing?: boolean;
  firstAudioAt?: number;
  parentId?: string;
  playedBefore?: number;
  segments?: { samples?: number }[];
};

type Player = {
  duck?: () => Promise<unknown>;
  unduck?: () => Promise<unknown>;
  rate?: number;
};

type Detector = {
  push: (pcm: Buffer) => void;
  setAgentPlaying: (on: boolean) => void;
  lastP?: number;
};

type Timer = unknown;

export type CreateDetector = (onVoice: (type: string) => void) => Detector;

export type InterruptionSettings = {
  bargeConfirmMs: number;
  bargeMinChars: number;
  bargeGraceMs: number;
  bargeMaxDuckMs: number;
  bargeGapMs: number;
  bargeDuckChars: number;
  sentenceFinishMaxMs: number;
};

export type InterruptionHost = {
  clock: () => number;
  emit: (type: string, payload: Record<string, unknown>) => void;
  setTimeout: (callback: () => void, delayMs: number) => Timer;
  clearTimeout: (timer: Timer) => void;
  player: () => Player;
  floor: () => { speaking: boolean; feeding: boolean; turn: SpeakingTurn | null };
  countDuck: () => void;
  playedSamples: (turn: SpeakingTurn) => number;
  takeFloor: (segment: VoiceSegment) => void;
  yieldFloor: (reason: string) => void;
};

const immediateYieldMs = 150;
const defaultSampleRate = 24000;

export class Interruption {
  #detector: Detector | null;
  #segment: VoiceSegment | null = null;
  #ducked = false;
  #duckedAt = 0;
  #gapTimer: Timer;
  #finishTimer: Timer;
  #settings: InterruptionSettings;
  #host: InterruptionHost;

  constructor(createDetector: CreateDetector | null, settings: InterruptionSettings, host: InterruptionHost) {
    this.#settings = settings;
    this.#host = host;
    this.#detector = createDetector ? createDetector((type) => this.#onVoice(type)) : null;
  }

  hasActiveSegment(): boolean {
    return Boolean(this.#segment && !this.#segment.ignored);
  }

  pushVoice(pcm: Buffer): void {
    if (!this.#detector) return;
    try {
      this.#detector.push(pcm);
      this.#check();
    } catch (error) {
      const failure = error as { code?: string; message?: unknown };
      this.#detector = null;
      this.#host.emit('bargein.failed', {
        code: failure.code || 'VAD_FAILED',
        message: String(failure.message).slice(0, 200),
      });
    }
  }

  sync(): void {
    const on = this.#eligible();
    this.#detector?.setAgentPlaying(on);
    if (!on) {
      this.#host.clearTimeout(this.#gapTimer);
      this.#segment = null;
      this.#restoreVolume('not_speaking');
    }
  }

  // Streaming transcripts (partial or final) that started around the voice segment are its words.
  noteSpeech(entry: { text?: unknown; startMs?: unknown } | null | undefined): void {
    const seg = this.#segment;
    if (!seg || seg.ignored || !entry?.text) return;
    const startMs = Number(entry.startMs);
    if (Number.isFinite(startMs) && startMs < seg.start - 1500) return;
    seg.texts.set(Number.isFinite(startMs) ? startMs : 'latest', String(entry.text));
    if (!this.#ducked && this.#eligible() && this.#chars() >= this.#settings.bargeDuckChars) this.#lowerVolume();
    this.#check();
  }

  dropDuck(): void {
    this.#ducked = false;
  }

  state(): Record<string, unknown> {
    if (!this.#detector) return { enabled: false };
    const seg = this.#segment;
    return {
      enabled: true,
      ducked: this.#ducked,
      lastProbability: this.#detector.lastP,
      segment: seg
        ? {
            ms: this.#host.clock() - seg.start,
            confirmed: seg.confirmed,
            chars: this.#chars(),
            ignored: seg.ignored,
          }
        : null,
    };
  }

  #eligible(): boolean {
    const { speaking, feeding, turn } = this.#host.floor();
    return Boolean(speaking && !feeding && turn && !turn.done && turn.kind !== 'wake' && turn.firstAudioAt);
  }

  // One voice segment heard while Nexus speaks: {start, confirmed (VAD), texts by utterance, ignored}.
  #onVoice(type: string): void {
    const host = this.#host;
    const settings = this.#settings;
    const now = host.clock();
    if (type === 'duck') {
      if (!this.#eligible()) return;
      const current = this.#segment;
      // A breath between phrases (<= bargeGapMs) continues the same segment and its timing.
      if (current?.endedAt && now - current.endedAt <= (current.gapMs as number)) {
        host.clearTimeout(this.#gapTimer);
        current.endedAt = null;
        this.#check();
        return;
      }
      const turn = host.floor().turn as SpeakingTurn;
      // Voice that starts in Nexus's first second is the asker finishing, not someone taking the floor.
      const early = now - (turn.firstAudioAt || 0) < settings.bargeGraceMs;
      this.#segment = { start: now, confirmed: false, texts: new Map(), ignored: early };
      // Volume goes down only once the transcription shows real words (noise and "嗯/对" never duck).
      if (early) host.emit('bargein.ignored', { answerId: turn.id, reason: 'first_second' });
    } else if (type === 'interrupt') {
      if (this.#segment) this.#segment.confirmed = true;
    } else if (type === 'unduck' || type === 'speech_end' || type === 'misfire') {
      // The voice stopped before it counted as taking the floor: after a short gap Nexus carries on.
      const seg = this.#segment;
      if (!seg) return;
      seg.endedAt = now;
      host.clearTimeout(this.#gapTimer);
      // Long enough already: the transcription lags the voice by up to a second, so wait for its words.
      const longEnough = seg.confirmed && now - seg.start >= settings.bargeConfirmMs;
      seg.gapMs = longEnough ? settings.bargeConfirmMs : settings.bargeGapMs;
      this.#gapTimer = host.setTimeout(() => {
        if (this.#segment === seg && seg.endedAt) {
          this.#segment = null;
          this.#restoreVolume('voice_ended');
        }
      }, seg.gapMs);
      return;
    }
    this.#check();
  }

  #lowerVolume(): void {
    const host = this.#host;
    if (this.#ducked) return;
    this.#ducked = true;
    this.#duckedAt = host.clock();
    host.countDuck();
    host
      .player()
      .duck?.()
      .catch(() => {});
    const turn = host.floor().turn;
    host.emit('bargein.duck', { answerId: turn?.id || null, kind: turn?.kind || null });
  }

  #restoreVolume(reason: string): void {
    const host = this.#host;
    if (!this.#ducked) return;
    const turn = host.floor().turn;
    // Finishing the sentence before yielding: stay at half volume until the stop.
    if (turn?.finishing && !turn.done && reason !== 'not_speaking') return;
    this.#ducked = false;
    host
      .player()
      .unduck?.()
      .catch(() => {});
    host.emit('bargein.resumed', {
      answerId: turn?.id || null,
      duckedMs: host.clock() - this.#duckedAt,
      reason,
      chars: this.#chars(),
    });
  }

  #chars(): number {
    const seg = this.#segment;
    return seg ? [...seg.texts.values()].reduce((n, t) => n + spokenChars(t), 0) : 0;
  }

  // Stop only when someone has clearly taken the floor: sustained speech AND real words.
  #check(): void {
    const settings = this.#settings;
    const seg = this.#segment;
    if (!seg || seg.ignored || this.#host.floor().turn?.finishing || !this.#eligible()) return;
    const now = this.#host.clock();
    // How long they talked: up to now, or up to the pause if they have stopped for a moment.
    const lasted = (seg.endedAt ?? now) - seg.start;
    if (seg.confirmed && lasted >= settings.bargeConfirmMs && this.#chars() >= settings.bargeMinChars) {
      this.#segment = null;
      this.#host.takeFloor(seg);
      this.#yieldAfterSentence('barge_in');
      return;
    }
    // Long voice without words (music, noise, a far-away conversation): give the volume back.
    if (now - seg.start >= settings.bargeMaxDuckMs && this.#ducked) {
      seg.ignored = true;
      this.#restoreVolume('no_words');
    }
  }

  // Someone took the floor: Nexus does not stop mid-sentence. The sentence being said finishes at half
  // volume (at most sentenceFinishMaxMs), no new sentence starts, then it yields. Explicit stops (name,
  // button, stop key, "停") stay immediate.
  #yieldAfterSentence(reason: string): void {
    const host = this.#host;
    const turn = host.floor().turn;
    if (!turn || turn.done || turn.finishing) return;
    const wait = this.#sentenceRemainingMs(turn);
    if (wait <= immediateYieldMs) {
      host.yieldFloor(reason);
      return;
    }
    turn.finishing = true;
    this.#lowerVolume();
    host.emit('bargein.finishing_sentence', {
      answerId: turn.kind === 'slow' ? turn.parentId : turn.id,
      kind: turn.kind,
      ms: Math.round(wait),
    });
    host.clearTimeout(this.#finishTimer);
    this.#finishTimer = host.setTimeout(() => {
      if (host.floor().turn === turn && !turn.done) host.yieldFloor(reason);
    }, wait);
  }

  // Audio left in the sentence being played (sentences are known by their received samples).
  #sentenceRemainingMs(turn: SpeakingTurn): number {
    const played = this.#host.playedSamples(turn);
    let end = 0;
    for (const seg of turn.segments || []) {
      end += seg.samples || 0;
      if (end > played) break;
    }
    const rate = this.#host.player().rate || defaultSampleRate;
    return Math.min(this.#settings.sentenceFinishMaxMs, Math.max(0, ((end - played) * 1000) / rate));
  }
}
