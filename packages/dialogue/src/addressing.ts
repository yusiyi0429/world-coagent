import type { TranscriptLine } from '@nexus/knowledge/types.ts';

export type TranscriptEvent = {
  id?: string;
  type?: string;
  payload?: TranscriptLine & { startMs: number; endMs: number };
};

type Part = { id: string; text: string; startMs?: number };
type Anchor = { startMs: number; endMs: number };
export type Seed = { text: string; startMs: number; endMs: number; final?: boolean };

export type PendingQuestion = (
  | { anchor: Anchor; queued: TranscriptEvent[] }
  | { anchor?: undefined; queued?: undefined }
) & {
  speaker: string | null | undefined;
  startedAt: number;
  changedAt: number;
  parts: Map<string, Part>;
  phase: string;
  acknowledgedAt?: number;
  receiptAt?: number;
  audioHeardAt?: number;
  lastAudioEndMs?: number;
  lastSpeechEndMs?: number;
  sealedEndMs?: number;
  checkedSignature?: string | null;
  boundaryFailures?: number;
  inputStartMs?: number;
  seed?: Seed;
};

export type AddressIntent =
  | {
      kind:
        | 'context'
        | 'duplicate'
        | 'busy'
        | 'candidate'
        | 'expired'
        | 'later_context'
        | 'awaiting_speaker'
        | 'other_speaker';
      text?: undefined;
    }
  | { kind: 'stop'; sourceId: string; text?: undefined }
  | { kind: 'listening' | 'wake'; text: string }
  | { kind: 'question'; question: string; sourceIds: string[]; text?: undefined }
  | { kind: 'end_candidate'; question: string; signature: string; sourceIds: string[]; text?: undefined }
  | { kind: 'capture_failed'; reason: string; text?: undefined };

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fillers = '(?:(?:你好|您好|好的|好|那个|诶|哎|嗨|嘿|请|麻烦|hi\\b|hey\\b|hello\\b)[，,、。!！\\s]*)*';
const asking =
  /[?？]|什么|怎么|哪|是否|能不能|觉得|说说|看看|分析|回答|讲一下|解释|总结|帮我|判断|给.{0,5}建议|停一下|停止/;
export const wakeNames = ['Nexus', 'Nex us', '奈克瑟斯', '奈克斯', '内克萨斯', '内克瑟斯', '奈克萨斯', '内克斯'];
export function isBareWake(text: unknown, names: string[] = wakeNames) {
  const source = String(text);
  if (
    new RegExp('^\\s*' + fillers + '(?:' + names.map(escape).join('|') + ')[，,、。:：!！?？\\s]*$', 'i').test(source)
  )
    return true;
  const bare = source
    .replace(new RegExp('^\\s*' + fillers, 'i'), '')
    .replace(/[\p{P}\s]/gu, '')
    .toLowerCase();
  // A whole short name with a narrow prefix may tolerate one spelling error.
  // Never make Access or an arbitrary approximate English word a wake phrase.
  if (!/^(?:nex[a-z]{1,4}|[奈内耐乃][\u3400-\u9fff]{2,4})$/.test(bare)) return false;
  return names.some((name) => oneEdit(bare, name.replace(/\s/g, '').toLowerCase()));
}
function oneEdit(a: string, b: string) {
  a = a.toLowerCase();
  b = b.toLowerCase();
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0,
    j = 0,
    changes = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++changes > 1) return false;
    if (a.length >= b.length) i++;
    if (b.length >= a.length) j++;
  }
  return changes + (i < a.length || j < b.length ? 1 : 0) <= 1;
}

// Consumes already recorded transcripts; never decides to speak proactively.
export class AddressedTurns {
  declare address: RegExp;
  declare names: string[];
  declare anyName: RegExp;
  declare tailName: RegExp;
  declare requestName: RegExp;
  declare clock: () => number;
  declare settleMs: number;
  declare maxQuestionMs: number;
  declare deferWhileBusy: boolean;
  declare twoStage: boolean;
  declare wakeWaitMs: number;
  declare speakerAware: boolean;
  declare guardQuestionEnd: boolean;
  declare quietMs: number;
  declare precheckQuietMs: number;
  declare pending: PendingQuestion | null;
  declare lastVoiceAt: number;
  declare roots: Map<string | undefined, string>;
  declare handled: Set<string>;
  constructor({
    names = ['Nexus'],
    clock = Date.now,
    settleMs = 1200,
    maxQuestionMs = 45000,
    deferWhileBusy = false,
    twoStage = false,
    wakeWaitMs = 30000,
    speakerAware = false,
    guardQuestionEnd = false,
    quietMs = 3000,
    precheckQuietMs = 600,
  }: {
    names?: string[];
    clock?: () => number;
    settleMs?: number;
    maxQuestionMs?: number;
    deferWhileBusy?: boolean;
    twoStage?: boolean;
    wakeWaitMs?: number;
    speakerAware?: boolean;
    guardQuestionEnd?: boolean;
    quietMs?: number;
    precheckQuietMs?: number;
  } = {}) {
    if (!names.length || names.some((name) => typeof name !== 'string' || !name.trim() || name.length > 40))
      throw Error('Invalid wake names');
    this.address = new RegExp(
      '^\\s*' + fillers + '(?:' + names.map(escape).join('|') + ')(?![a-zA-Z])[，,、。:：!！?？\\s]*',
      'i',
    );
    this.names = names;
    this.anyName = new RegExp('(?:' + names.map(escape).join('|') + ')(?![a-zA-Z])', 'i');
    this.tailName = new RegExp('[，,!?！？]+\\s*(?:' + names.map(escape).join('|') + ')[，,。!?！？\\s]*$', 'i');
    this.requestName = new RegExp('(?:请|麻烦)[，,\\s]*(?:' + names.map(escape).join('|') + ')(?![a-zA-Z])', 'i');
    Object.assign(this, {
      clock,
      settleMs,
      maxQuestionMs,
      deferWhileBusy,
      twoStage,
      wakeWaitMs,
      speakerAware,
      guardQuestionEnd,
      quietMs,
      precheckQuietMs,
    });
    this.reset();
  }
  reset() {
    this.pending = null;
    this.lastVoiceAt = -Infinity;
    this.roots = new Map();
    this.handled = new Set();
  }
  cancelPending() {
    if (this.pending) for (const root of this.pending.parts.keys()) this.handled.add(root);
    this.pending = null;
  }
  activity(at = this.clock()) {
    if (!this.speakerAware) this.lastVoiceAt = at;
    const p = this.pending;
    if (typeof p?.sealedEndMs === 'number' && Number.isFinite(p?.sealedEndMs)) return;
    if (this.guardQuestionEnd && p?.phase === 'listening' && at > (p.acknowledgedAt ?? p.startedAt) + 150) {
      p.lastAudioEndMs = at;
      p.audioHeardAt = this.clock();
    }
  }
  question(p: PendingQuestion | null = this.pending) {
    return p
      ? [...p.parts.values()]
          .sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0))
          .map((v) => v.text)
          .filter(Boolean)
          .join('')
      : '';
  }
  signature(p: PendingQuestion | null = this.pending) {
    return p ? String(p.changedAt) + ':' + String(p.lastAudioEndMs ?? '') + ':' + this.question(p) : '';
  }
  boundaryReady(waitMs: number, stableMs: number) {
    const p = this.pending,
      now = this.clock();
    if (!p || p.phase !== 'listening' || !this.question(p) || p.speaker === null || now - p.changedAt < stableMs)
      return false;
    const audioEnd = p.sealedEndMs ?? Math.max(p.lastAudioEndMs ?? -Infinity, p.lastSpeechEndMs ?? p.changedAt);
    return (
      now - audioEnd >= waitMs &&
      !(
        this.speakerAware &&
        typeof p.lastAudioEndMs === 'number' &&
        Number.isFinite(p.lastAudioEndMs) &&
        Number(p.lastSpeechEndMs) < (p.sealedEndMs ?? p.lastAudioEndMs) - 2000
      )
    );
  }
  canAccept(signature: string) {
    return signature === this.signature() && this.boundaryReady(this.quietMs, this.settleMs);
  }
  accept(signature: string) {
    const p = this.pending;
    if (!p || signature !== this.signature(p)) return null;
    const question = this.question(p);
    if (!question) return null;
    for (const root of p.parts.keys()) this.handled.add(root);
    this.pending = null;
    return { kind: 'question', question, sourceIds: [...p.parts.values()].map((part) => part.id) };
  }
  canRearm() {
    const p = this.pending;
    return Boolean(
      p?.phase === 'listening' && this.clock() - (p.receiptAt ?? p.acknowledgedAt ?? p.startedAt) >= 15000,
    );
  }
  arm({ startMs, endMs }: Anchor) {
    if (
      !this.twoStage ||
      this.pending ||
      !(typeof startMs === 'number' && Number.isFinite(startMs)) ||
      !(typeof endMs === 'number' && Number.isFinite(endMs)) ||
      endMs < startMs
    )
      return false;
    const now = this.clock();
    this.pending = {
      speaker: null,
      anchor: { startMs, endMs },
      queued: [],
      startedAt: now,
      changedAt: now,
      parts: new Map(),
      phase: 'acknowledging',
    };
    return true;
  }
  acknowledged() {
    if (!this.pending || this.pending.phase !== 'acknowledging') return false;
    this.pending.phase = 'listening';
    this.pending.acknowledgedAt = this.clock();
    this.pending.changedAt = this.clock();
    return true;
  }
  candidate(source: string) {
    if (!asking.test(source) || source.length > 4000) return false;
    // A narrow ASR near-name form needs semantic confirmation, never a direct wake.
    // Ordinary Access/database discussions remain background context.
    if (
      /^(?:(?:and|an)\s+)?access[，,、:\s]*(?:(?:那)?你|请|帮我|帮我们|刚才|(?:昨天|今天)(?=.{0,80}(?:本体|公司|交付|战略)))/i.test(
        source,
      ) &&
      !/数据库|微软|Microsoft|SQL|迁移|安装|报错/i.test(source)
    )
      return true;
    if (
      /给过|提过|说过|问过|建议过|讲过|讨论过|曾经|昨天|上次|之前/.test(source) &&
      !/请|麻烦|让|你怎么看|你觉得|你认为|帮我们|帮我/.test(source)
    )
      return false;
    if (this.anyName.test(source)) return true;
    // Chinese ASR often joins a near-name directly to the following question.
    // Check bounded prefix windows, not whole 3-5 character chunks; still require
    // semantic confirmation for every approximate match.
    const prefix = source.replace(new RegExp('^\\s*' + fillers, 'i'), '').slice(0, 12);
    for (const name of this.names.filter((n) => /^[\u3400-\u9fff]+$/.test(n))) {
      for (const size of [name.length - 1, name.length, name.length + 1])
        if (size >= 3 && oneEdit(prefix.slice(0, size), name)) return true;
    }
    const tokens = source.match(/[a-zA-Z]{3,8}|[\u3400-\u9fff]{3,5}/g) || [];
    return tokens.some((token) => this.names.some((name) => oneEdit(token, name)));
  }
  observe(
    event: TranscriptEvent,
    {
      busy = false,
      confirmedQuestion = null,
      contextOnly = false,
    }: { busy?: boolean; confirmedQuestion?: string | null; contextOnly?: boolean } = {},
  ): AddressIntent {
    const p = event.payload;
    if (event.type !== 'transcript.entry' || !p?.final || !event.id) return { kind: 'context' };
    const root = this.roots.get(p.revisionOf) || p.revisionOf || event.id;
    this.roots.set(event.id, root);
    if (this.handled.has(root)) return { kind: 'duplicate' };
    if (contextOnly) {
      this.handled.add(root);
      return { kind: 'context' };
    }
    if (busy && this.deferWhileBusy) {
      this.pending = null;
      this.handled.add(root);
      return { kind: 'busy' };
    }
    const source = String(p.text || '').trim(),
      match = source.match(this.address),
      tail = source.match(this.tailName);
    const confirmed =
      typeof confirmedQuestion === 'string' && confirmedQuestion.trim() && source.includes(confirmedQuestion);
    let body = confirmed ? confirmedQuestion.trim() : match ? source.slice(match[0].length).trim() : null;
    if (body != null) body = body.replace(/^[\p{P}\s]+/gu, '');
    if (this.twoStage && body == null && isBareWake(source, this.names)) body = '';
    // A late native rendering of the name can be Access. Within an already
    // armed capture it is still a name, never a stand-alone question.
    if (this.twoStage && this.pending && /^access[\p{P}\s]*$/iu.test(source)) body = '';
    if (body == null && tail && asking.test(source.slice(0, tail.index))) body = source.slice(0, tail.index).trim();
    // Clear present-tense requests need no second model round trip.
    if (
      body == null &&
      this.requestName.test(source) &&
      asking.test(source) &&
      !/以后|明天|下次|稍后|一会|等会|回头|将来|假设|比如|例如|说过|说了|转述|[“”「」『』"]/.test(source)
    )
      body = source;
    if (body != null && /^(?:请)?(?:停一下|先停|停止|别说了|不要说了|取消)/.test(body)) {
      this.pending = null;
      this.handled.add(root);
      return { kind: 'stop', sourceId: event.id };
    }
    if (busy)
      return this.candidate(source) && /停一下|停止|别说了/.test(source) ? { kind: 'candidate' } : { kind: 'busy' };
    if (match && /^(?:昨天|之前|上次|以前|的|是|这个(?:产品|名字))/.test(String(body)))
      return { kind: this.candidate(source) ? 'candidate' : 'context' };
    const now = this.clock();
    if (this.pending && now - this.pending.startedAt > this.maxQuestionMs) {
      this.cancelPending();
      return { kind: 'expired' };
    }
    if (this.guardQuestionEnd && this.pending?.anchor && p.endMs < this.pending.anchor.startMs - 500) {
      this.handled.add(root);
      return { kind: 'context' };
    }
    if (
      typeof this.pending?.sealedEndMs === 'number' &&
      Number.isFinite(this.pending?.sealedEndMs) &&
      p.startMs > this.pending.sealedEndMs + 1000
    ) {
      this.handled.add(root);
      return { kind: 'later_context' };
    }
    if (this.pending?.anchor && this.pending.speaker === null) {
      const anchor = this.pending.anchor;
      // Associate the fast name-only trigger with Feishu's actual speaker. Do
      // not guess a speaker from mixed audio or accept the next random speaker.
      // Feishu may render the very same short Nexus utterance as "Next is".
      // This alias can bind an existing fast-wake audio anchor only; it is never
      // a general wake word and never attributes a later arbitrary speaker.
      const anchoredAlias = /^next\s+is[\p{P}\s]*$/iu.test(source);
      const shortName = isBareWake(source, this.names) || /^access[\p{P}\s]*$/iu.test(source) || anchoredAlias;
      const sameUtterance =
        typeof p.startMs === 'number' &&
        Number.isFinite(p.startMs) &&
        typeof p.endMs === 'number' &&
        Number.isFinite(p.endMs) &&
        Math.abs(p.startMs - anchor.startMs) <= 2000 &&
        p.endMs >= anchor.startMs - 500 &&
        ((shortName && p.endMs <= anchor.endMs + 2000) || (match && p.endMs <= anchor.endMs + 20000));
      if (!sameUtterance) {
        if (p.startMs >= anchor.endMs - 500 && this.pending.queued.length < 100) this.pending.queued.push(event);
        return { kind: 'awaiting_speaker' };
      }
      this.pending.speaker = p.participantId;
      // A short misrecognized name (e.g. Access) at this exact audio boundary
      // identifies the speaker but is not itself submitted as a question.
      if (body == null && !asking.test(source) && source.length <= 20) body = '';
      const queued = this.pending.queued.splice(0).sort((a, b) => a.payload!.startMs - b.payload!.startMs);
      this.pending.parts.set(root, { id: event.id, text: body ?? source, startMs: p.startMs });
      this.pending.lastSpeechEndMs = p.endMs;
      for (const buffered of queued) this.observe(buffered);
      return { kind: 'listening', text: [...this.pending.parts.values()].map((part) => part.text).join('') };
    }
    let newlyWoken = false;
    if (!this.pending) {
      if (body == null) return { kind: this.candidate(source) ? 'candidate' : 'context' };
      this.pending = {
        speaker: p.participantId,
        startedAt: now,
        changedAt: now,
        parts: new Map(),
        phase: this.twoStage ? 'acknowledging' : 'listening',
      };
      newlyWoken = this.twoStage;
    }
    if (p.participantId !== this.pending.speaker) return { kind: 'other_speaker' };
    const existing = [...this.pending.parts.values()].map((part) => part.text).join('');
    if (
      !this.guardQuestionEnd &&
      this.twoStage &&
      this.speakerAware &&
      !this.pending.parts.has(root) &&
      asking.test(existing) &&
      typeof this.pending.lastSpeechEndMs === 'number' &&
      Number.isFinite(this.pending.lastSpeechEndMs) &&
      p.startMs - this.pending.lastSpeechEndMs > 2000
    ) {
      this.handled.add(root);
      return { kind: 'later_context' };
    }
    this.pending.parts.set(root, { id: event.id, text: body ?? source, startMs: p.startMs });
    this.pending.changedAt = now;
    if (typeof p.endMs === 'number' && Number.isFinite(p.endMs))
      this.pending.lastSpeechEndMs = Math.max(this.pending.lastSpeechEndMs ?? -Infinity, p.endMs);
    return {
      kind: newlyWoken ? 'wake' : 'listening',
      text: [...this.pending.parts.values()].map((part) => part.text).join(''),
    };
  }
  tick(): AddressIntent | null {
    const p = this.pending;
    if (!p) return null;
    const now = this.clock();
    if (now - p.startedAt > this.maxQuestionMs) {
      this.cancelPending();
      return { kind: 'expired' };
    }
    const question = this.question(p);
    if (p.phase === 'acknowledging') return null;
    // A receipt is a promise of progress. Mixed audio must not extend this
    // deadline indefinitely; fail explicitly rather than answer a fragment.
    if (typeof p.receiptAt === 'number' && Number.isFinite(p.receiptAt) && now - p.receiptAt >= 45000) {
      this.cancelPending();
      return { kind: 'capture_failed', reason: 'receipt_acceptance_timeout' };
    }
    if (
      this.twoStage &&
      !question &&
      now - Math.max(p.acknowledgedAt ?? p.startedAt, p.audioHeardAt ?? -Infinity) > this.wakeWaitMs
    ) {
      this.cancelPending();
      return { kind: 'expired' };
    }
    if (this.guardQuestionEnd) {
      // Untranscribed noise/speech must not leave an acknowledged question stuck
      // for minutes. Do not guess the missing words or submit the earlier fragment.
      if (
        this.speakerAware &&
        question &&
        typeof p.lastAudioEndMs === 'number' &&
        Number.isFinite(p.lastAudioEndMs) &&
        Number(p.lastSpeechEndMs) < p.lastAudioEndMs - 2000 &&
        now - Math.max(p.lastAudioEndMs, p.changedAt) > 25000
      ) {
        this.cancelPending();
        return { kind: 'capture_failed', reason: 'native_caption_catchup_timeout' };
      }
      // Precheck during the quiet window. A complete verdict cannot submit until
      // canAccept independently confirms the full quiet and caption guards.
      if (!this.boundaryReady(this.precheckQuietMs, this.precheckQuietMs)) return null;
      const signature = this.signature(p);
      if (p.checkedSignature === signature) return null;
      return { kind: 'end_candidate', question, signature, sourceIds: [...p.parts.values()].map((v) => v.id) };
    }
    const wait =
      this.twoStage &&
      (/[，,、:：]\s*$|(?:因为|如果|但是|然后|以及|还有|比如|根据刚才讨论|我想|请你|帮我)\s*$/.test(question) ||
        !asking.test(question))
        ? Math.max(2500, this.settleMs)
        : this.settleMs;
    if (!question || p.speaker === null || now - Math.max(p.changedAt, this.lastVoiceAt) < wait) return null;
    for (const root of p.parts.keys()) this.handled.add(root);
    this.pending = null;
    return { kind: 'question', question, sourceIds: [...p.parts.values()].map((part) => part.id) };
  }
}
