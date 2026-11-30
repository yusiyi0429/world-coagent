import { FRAME_LEN } from './auricle-vad.ts';

// Barge-in while Nexus speaks, after auricle crates/auricle-turn (MIT).
// Per-frame speech probability from the meeting mix (other participants only; Nexus's own
// voice is not in it) -> graded events. Candidate events trigger reversible actions (duck);
// confirmed events trigger irreversible ones (stop the answer, record what was heard).

export const FRAME_MS = 32;

export type TurnThresholds = {
  positive: number;
  negative: number;
  candidateFrames: number;
  confirmHits: number;
  confirmWindow: number;
  hangoverMs: number;
  minSpeechMs: number;
};

type TurnEvent = { type: string; atMs: number };
type Vad = { process: (frame: Float32Array) => number };
// AGENT_SILENT and AGENT_SPEAKING_SPEAKERS from auricle-turn: while the agent plays,
// 3 voiced frames (~100 ms) duck, 8 of the last 12 (~256-384 ms) stop.
export const Thresholds = {
  agentSilent: {
    positive: 0.5,
    negative: 0.35,
    candidateFrames: 3,
    confirmHits: 6,
    confirmWindow: 10,
    hangoverMs: 240,
    minSpeechMs: 100,
  },
  agentSpeaking: {
    positive: 0.7,
    negative: 0.5,
    candidateFrames: 3,
    confirmHits: 8,
    confirmWindow: 12,
    hangoverMs: 320,
    minSpeechMs: 100,
  },
};

export class TurnMachine {
  declare agentSilent: TurnThresholds;
  declare agentSpeaking: TurnThresholds;
  declare unclearMaxMs: number;
  declare agentPlaying: boolean;
  declare ducked: boolean;
  declare frameIndex: number;
  declare history: number;
  declare events: TurnEvent[];
  declare phase: 'silent' | 'rising' | 'candidate' | 'speaking' | 'hangover';
  declare risingCount: number;
  declare voicedFrames: number;
  declare confirmed: boolean;
  declare candidateStartedMs: number;
  declare hangoverFrames: number;
  constructor({
    agentSilent = Thresholds.agentSilent,
    agentSpeaking = Thresholds.agentSpeaking,
    unclearMaxMs = 800,
  }: { agentSilent?: TurnThresholds; agentSpeaking?: TurnThresholds; unclearMaxMs?: number } = {}) {
    Object.assign(this, { agentSilent, agentSpeaking, unclearMaxMs });
    this.agentPlaying = false;
    this.ducked = false;
    this.frameIndex = 0;
    this.history = 0;
    this.events = [];
    this.toSilent();
  }
  toSilent() {
    this.phase = 'silent';
    this.risingCount = 0;
    this.voicedFrames = 0;
    this.confirmed = false;
  }
  setAgentPlaying(on: boolean) {
    this.agentPlaying = Boolean(on);
    if (!on) this.ducked = false;
  }
  get nowMs() {
    return this.frameIndex * FRAME_MS;
  }
  get thresholds() {
    return this.agentPlaying ? this.agentSpeaking : this.agentSilent;
  }
  confirmReached(th: TurnThresholds) {
    let bits = this.history & ((1 << th.confirmWindow) - 1),
      n = 0;
    while (bits) {
      n += bits & 1;
      bits >>>= 1;
    }
    return n >= th.confirmHits;
  }
  emit(type: string) {
    this.events.push({ type, atMs: this.nowMs });
  }
  confirm() {
    this.phase = 'speaking';
    this.confirmed = true;
    this.emit('speech_confirmed');
    if (this.agentPlaying) {
      this.emit('interrupt');
      this.ducked = false;
    }
  }
  endSegment() {
    const longEnough = this.voicedFrames * FRAME_MS >= this.thresholds.minSpeechMs;
    this.emit(this.confirmed && longEnough ? 'speech_end' : 'misfire');
    if (this.ducked) {
      this.ducked = false;
      this.emit('unduck');
    }
    this.toSilent();
  }
  // Feed one frame's speech probability; events are read back with drain().
  push(p: number) {
    const th = this.thresholds,
      positive = p >= th.positive,
      negative = p < th.negative;
    this.history = ((this.history << 1) | (positive ? 1 : 0)) >>> 0;
    if (positive && this.phase !== 'silent') this.voicedFrames++;
    switch (this.phase) {
      case 'silent':
      case 'rising':
        if (!positive) {
          this.risingCount = 0;
          this.phase = 'silent';
          break;
        }
        this.risingCount++;
        this.phase = 'rising';
        if (this.risingCount >= th.candidateFrames) {
          this.phase = 'candidate';
          this.confirmed = false;
          this.candidateStartedMs = this.nowMs;
          this.voicedFrames = this.risingCount;
          this.emit('speech_candidate');
          if (this.agentPlaying && !this.ducked) {
            this.ducked = true;
            this.emit('duck');
          }
        }
        break;
      case 'candidate':
        if (this.confirmReached(th)) this.confirm();
        else if (negative) {
          this.phase = 'hangover';
          this.hangoverFrames = 0;
        }
        // Stayed unclear too long while ducked: give the agent its voice back.
        else if (this.agentPlaying && this.nowMs - this.candidateStartedMs >= this.unclearMaxMs) this.endSegment();
        break;
      case 'speaking':
        if (negative) {
          this.phase = 'hangover';
          this.hangoverFrames = 0;
          this.emit('silence_candidate');
        }
        break;
      case 'hangover':
        if (positive) {
          this.phase = this.confirmed ? 'speaking' : 'candidate';
          if (!this.confirmed && this.confirmReached(th)) this.confirm();
        } else if (++this.hangoverFrames * FRAME_MS >= th.hangoverMs) this.endSegment();
        break;
    }
    this.frameIndex++;
  }
  drain() {
    return this.events.splice(0);
  }
}

// Meeting audio (16 kHz s16le, any chunk size) -> 32 ms VAD frames -> TurnMachine events.
// Only duck / unduck / interrupt / segment end reach the caller (duck and interrupt only while Nexus is playing).
export class BargeInDetector {
  declare vad: Vad;
  declare machine: TurnMachine;
  declare onEvent: (type: string, payload: { atMs: number; probability: number }) => void;
  declare frame: Float32Array;
  declare filled: number;
  declare carry: Buffer | null;
  declare lastP: number;
  constructor({
    vad,
    machine = new TurnMachine(),
    onEvent = () => {},
  }: {
    vad: Vad;
    machine?: TurnMachine;
    onEvent?: (type: string, payload: { atMs: number; probability: number }) => void;
  }) {
    Object.assign(this, { vad, machine, onEvent });
    this.frame = new Float32Array(FRAME_LEN);
    this.filled = 0;
    this.carry = null;
    this.lastP = 0;
  }
  setAgentPlaying(on: boolean) {
    if (this.machine.agentPlaying === Boolean(on)) return;
    this.machine.setAgentPlaying(on);
    // A new utterance starts from a clean segment so speech that began before it cannot stop it at once.
    if (on) {
      this.machine.toSilent();
      this.machine.history = 0;
    }
  }
  push(pcm: Buffer) {
    let i = 0;
    if (this.carry) {
      pcm = Buffer.concat([this.carry, pcm]);
      this.carry = null;
    }
    const n = pcm.length - (pcm.length % 2);
    for (; i < n; i += 2) {
      this.frame[this.filled++] = pcm.readInt16LE(i) / 32768;
      if (this.filled === FRAME_LEN) {
        this.filled = 0;
        this.pushProbability(this.vad.process(this.frame));
      }
    }
    if (n < pcm.length) this.carry = Buffer.from(pcm.subarray(n));
  }
  pushProbability(p: number) {
    this.lastP = p;
    this.machine.push(p);
    for (const event of this.machine.drain())
      if (['duck', 'unduck', 'interrupt', 'speech_end', 'misfire'].includes(event.type))
        this.onEvent(event.type, { atMs: event.atMs, probability: p });
  }
}

// Backchannels and fillers never count as taking the floor.
export const fillerOnly =
  /^(?:嗯|恩|呃|额|啊|哦|噢|喔|唔|诶|欸|哎|对|是|好|行|嗯哼|好的|是的|对的|没错|可以|ok|okay|yes|yeah)+$/iu;
// Characters of real speech in a transcript: CJK characters plus Latin words, fillers ignored.
export function spokenChars(text: unknown) {
  const t = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!t || fillerOnly.test(t)) return 0;
  return (t.match(/\p{Script=Han}/gu) || []).length + (String(text).match(/[A-Za-z0-9]+/g) || []).length;
}

// Heard-text accounting, after auricle web/src/heard.ts heardText(): given each sentence's
// text and audio samples and how many samples were actually played, return what was heard.
// Chinese is cut per character (no spaces); Latin runs are cut at the last word boundary.
const latin = /[A-Za-z0-9]/;
export function cutAt(text: unknown, fraction: number) {
  const chars = Array.from(String(text));
  if (fraction >= 1) return chars.join('');
  let limit = Math.max(0, Math.floor(chars.length * fraction));
  if (limit === 0) return '';
  // Mid-word in a Latin run ("Toke|nHub"): back off to the start of that word.
  if (limit < chars.length && latin.test(chars[limit]) && latin.test(chars[limit - 1])) {
    while (limit > 0 && latin.test(chars[limit - 1])) limit--;
  }
  return chars.slice(0, limit).join('').trimEnd();
}
const joinParts = (parts: string[]) =>
  parts.reduce((all, p) => (!all ? p : all + (latin.test(String(all.at(-1))) && latin.test(p[0]) ? ' ' : '') + p), '');
export function heardText(segments: { text?: string; samples?: number }[], playedSamples: number) {
  const parts: string[] = [];
  let elapsed = 0,
    complete = true;
  for (const s of segments) {
    const samples = Math.max(0, s.samples || 0);
    if (playedSamples >= elapsed + samples) {
      if (s.text) parts.push(s.text);
      elapsed += samples;
      continue;
    }
    complete = false;
    const partial = cutAt(s.text || '', (playedSamples - elapsed) / Math.max(samples, 1));
    if (partial) parts.push(partial);
    break;
  }
  return { text: joinParts(parts).trim(), complete };
}
