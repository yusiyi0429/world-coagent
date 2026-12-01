import { createHash } from 'node:crypto';

export type ClueKind = 'decision' | 'commitment' | 'status_change' | 'correction';

export type Clue = {
  id: string;
  kind: ClueKind;
  meetingId: string;
  speakerId: string;
  speakerName: string;
  quote: string;
  startMs: number;
  endMs: number;
  origin: 'in_meeting';
  basis: string;
};

export type CaptionEntry = {
  participantId: string;
  participantName?: string;
  text: string;
  startMs: number;
  endMs: number;
  final?: boolean;
};

export type CorrectionDecision = {
  decision: string;
  utterance: string;
  speakerId?: string;
  speaker?: string;
  startMs?: number;
  endMs?: number;
};

export const CLUE_EVENT = 'claim.clue_noted';

const MAX_QUOTE_CHARS = 500;

type Rule = { kind: ClueKind; basis: string; pattern: RegExp };

const QUESTION = /[？?]\s*$|[吗呢吧][。！!]?\s*$|是不是|要不要|能不能|会不会|有没有|对不对|什么|多少|哪[个些一里天]/u;
const HYPOTHETICAL = /如果|假如|假设|(?<![主就还也只重需不总])要是|万一|倘若|的话/u;
const TENTATIVE = /我觉得|我感觉|我认为|可能|也许|大概|估计|考虑|建议|应该能|看看|再讨论/u;
const REPORTED_SPEECH = /(说|讲|表示|反馈|提到|称)/gu;
const FIRST_PERSON_BEFORE_SPEECH = /(我|我们|刚才|再|你|跟我|和我)$/u;
const NOT_REPORTED_AFTER = /^(错|得|一下|了算|清楚|明)/u;

const CORRECTION_RULES: Rule[] = [
  {
    kind: 'correction',
    basis: 'correction_cue',
    pattern: /不对|说错|记错|看错|搞错|更正|纠正|口误|说得不准确|不准确/u,
  },
];

const RULES: Rule[] = [
  {
    kind: 'commitment',
    basis: 'commitment_assignment',
    pattern: /交给|你来|你去|你盯|你跟|你负责|你牵头|牵头/u,
  },
  {
    kind: 'decision',
    basis: 'decision_cue',
    pattern:
      /定了|定下来|这么定|决定|定在|定为|拍板|结论|作为规则|原则上|就按|按[^，。]{1,12}来|那就|就这样|统一|取消|不再|先不|暂不|这次不|确认过|不(?:再)?讨论了|不改了/u,
  },
  {
    kind: 'status_change',
    basis: 'status_cue',
    pattern:
      /已经|已|完成了|做完|跑完|跑通|上线了|到账|签了|修复|批下来|通过了|切到|切过去|迁了|接进去|接进来|录完|卡住|卡在|暂停|还没|进入|降到|涨到|升到|延期|推迟了|交接|开始了|发了|接了|入职|离职|收回来|用到|超过|落地/u,
  },
  {
    kind: 'commitment',
    basis: 'commitment_first_person',
    pattern:
      /我(来|去|负责|会|这边|今天|明天|后天|下午|上午|晚上|周.|下周|这周|月底|马上|尽快|回头|稍后)|我们(来|负责|会|这边)/u,
  },
  {
    kind: 'commitment',
    basis: 'commitment_deadline',
    pattern:
      /(今天|明天|后天|周[一二三四五六日天]|下周|月底|月初|\d+号)[^，。]{0,4}(之前|前|内)?[^，。]{0,6}(给|交|发|完成|出|办完|搞定|弄完|做完)/u,
  },
];

const CLUE_KINDS = new Set<unknown>(['decision', 'commitment', 'status_change', 'correction']);

export function parseClue(raw: unknown): Clue | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const isText = (value: unknown, maxChars: number) =>
    typeof value === 'string' && value.length > 0 && value.length <= maxChars;
  if (
    !isText(row.id, 100) ||
    !CLUE_KINDS.has(row.kind) ||
    !isText(row.meetingId, 100) ||
    !isText(row.speakerId, 200) ||
    typeof row.speakerName !== 'string' ||
    !isText(row.quote, MAX_QUOTE_CHARS) ||
    !Number.isFinite(row.startMs) ||
    !Number.isFinite(row.endMs) ||
    (row.endMs as number) < (row.startMs as number) ||
    row.origin !== 'in_meeting' ||
    !isText(row.basis, 100)
  )
    return null;
  return {
    id: row.id as string,
    kind: row.kind as ClueKind,
    meetingId: row.meetingId as string,
    speakerId: row.speakerId as string,
    speakerName: (row.speakerName as string).slice(0, 120),
    quote: row.quote as string,
    startMs: row.startMs as number,
    endMs: row.endMs as number,
    origin: 'in_meeting',
    basis: row.basis as string,
  };
}

export function detectClue(meetingId: string, entry: CaptionEntry): Clue | null {
  if (entry.final === false) return null;
  const quote = String(entry.text ?? '').trim();
  if (!quote || quote.length > MAX_QUOTE_CHARS) return null;
  const rule = matchRule(quote);
  if (!rule) return null;
  return makeClue({ meetingId, entry, quote, kind: rule.kind, basis: rule.basis });
}

export function clueFromCorrection(meetingId: string, decision: CorrectionDecision): Clue | null {
  if (decision.decision !== 'sent') return null;
  const quote = String(decision.utterance ?? '').trim();
  if (!quote || !decision.speakerId) return null;
  if (!Number.isFinite(decision.startMs) || !Number.isFinite(decision.endMs)) return null;
  const entry = {
    participantId: decision.speakerId,
    participantName: decision.speaker,
    text: quote,
    startMs: decision.startMs as number,
    endMs: decision.endMs as number,
  };
  return makeClue({ meetingId, entry, quote, kind: 'correction', basis: 'fact_correction' });
}

export function createClueNoter({
  meetingId,
  append,
}: {
  meetingId: () => string | null | undefined;
  append: (type: string, clue: Clue) => unknown;
}) {
  const noted = new Set<string>();
  const note = (clue: Clue | null) => {
    if (!clue || noted.has(clue.id)) return null;
    noted.add(clue.id);
    append(CLUE_EVENT, clue);
    return clue;
  };
  return {
    noteCaption(entry: CaptionEntry) {
      const id = meetingId();
      return id ? note(detectClue(id, entry)) : null;
    },
    noteCorrection(decision: CorrectionDecision) {
      const id = meetingId();
      return id ? note(clueFromCorrection(id, decision)) : null;
    },
  };
}

function matchRule(quote: string): Rule | null {
  if (QUESTION.test(quote)) return null;
  const correction = CORRECTION_RULES.find((rule) => rule.pattern.test(quote));
  if (correction) return correction;
  if (HYPOTHETICAL.test(quote) || TENTATIVE.test(quote) || isReportedSpeech(quote)) return null;
  return RULES.find((rule) => rule.pattern.test(quote)) ?? null;
}

function isReportedSpeech(quote: string) {
  for (const match of quote.matchAll(REPORTED_SPEECH)) {
    const before = quote.slice(0, match.index);
    const after = quote.slice(match.index + match[0].length);
    if (!before || FIRST_PERSON_BEFORE_SPEECH.test(before) || NOT_REPORTED_AFTER.test(after)) continue;
    return true;
  }
  return false;
}

function makeClue({
  meetingId,
  entry,
  quote,
  kind,
  basis,
}: {
  meetingId: string;
  entry: CaptionEntry;
  quote: string;
  kind: ClueKind;
  basis: string;
}): Clue {
  const speakerId = String(entry.participantId);
  const id =
    'clue:' +
    createHash('sha256')
      .update(JSON.stringify([meetingId, speakerId, entry.startMs, quote]))
      .digest('hex')
      .slice(0, 32);
  return {
    id,
    kind,
    meetingId,
    speakerId,
    speakerName: String(entry.participantName ?? ''),
    quote,
    startMs: entry.startMs,
    endMs: entry.endMs,
    origin: 'in_meeting',
    basis,
  };
}
