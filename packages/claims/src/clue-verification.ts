import type { Clue, ClueKind } from './meeting-clues.ts';
import { normalizeWorldCandidates } from './world-candidates.ts';
import type {
  Claim,
  Classification,
  CompiledItem,
  Meeting,
  MeetingSource,
  ObjectCandidate,
  SourceTurn,
  WorldCandidateInput,
} from './world-candidates.ts';

export const CLOCK_SKEW_MS = 30_000;
export const MIN_TEXT_CONTAINMENT = 0.6;
const MAX_SUMMARY_CHARS = 300;

export type UnverifiedReason =
  | 'meeting_mismatch'
  | 'no_turn_in_window'
  | 'text_mismatch'
  | 'speaker_mismatch'
  | 'ambiguous_turn';

export type ClueVerification =
  | {
      status: 'verified';
      clue: Clue;
      sourceId: string;
      sourceVersion: string;
      turnId: string;
      containment: number;
    }
  | { status: 'unverified'; clue: Clue; reason: UnverifiedReason };

type Verified = Extract<ClueVerification, { status: 'verified' }>;

type Association = NonNullable<WorldCandidateInput['association']>;

export type AssociateItems = (
  draft: { topics: { items: { evidence: { turnId: string; quote: string }[] }[] }[] },
  objectCandidates: ObjectCandidate[],
) => Association;

const CLASSIFICATION: Record<ClueKind, Classification> = {
  status_change: 'fact',
  decision: 'decision',
  commitment: 'decision',
  correction: 'decision',
};

const PROPOSED_KIND: Record<ClueKind, string> = {
  status_change: 'discussion',
  decision: 'decision',
  commitment: 'action',
  correction: 'discussion',
};

export function verifyClues({
  meeting,
  sources,
  clues,
}: {
  meeting: Meeting;
  sources: MeetingSource[];
  clues: Clue[];
}): ClueVerification[] {
  const spans = sources.flatMap((source) => turnSpans(source, meeting));
  return clues.map((clue) => verifyClue(clue, meeting, spans));
}

export function clueCandidates({
  meeting,
  sources,
  verifications,
  objectCandidates = [],
  redact,
  associate,
}: {
  meeting: Meeting;
  sources: MeetingSource[];
  verifications: ClueVerification[];
  objectCandidates?: ObjectCandidate[];
  redact?: (text: string) => string;
  associate: AssociateItems;
}): Claim[] {
  const verified = verifications.filter((row): row is Verified => row.status === 'verified');
  if (!verified.length) return [];
  const rows = verified.map((row) => ({ row, turn: findTurn(sources, row) as SourceTurn }));
  const items: CompiledItem[] = rows.map(({ row, turn }) => {
    const text = turn.text ?? '';
    return {
      summary: text,
      semanticStatus: text.length <= MAX_SUMMARY_CHARS ? 'supported' : 'uncertain',
      proposedKind: PROPOSED_KIND[row.clue.kind],
      evidence: [{ sourceId: row.sourceId, sourceVersion: row.sourceVersion, turnId: row.turnId, quote: text }],
    };
  });
  const association = associate(
    {
      topics: [
        {
          items: items.map((item) => ({
            evidence: (item.evidence ?? []).map((e) => ({ ...e, quote: e.quote ?? '' })),
          })),
        },
      ],
    },
    objectCandidates,
  );
  const selector = {
    topics: [
      {
        items: rows.map(({ row, turn }, itemIndex) => {
          const matches = association.items?.find((item) => item.itemIndex === itemIndex)?.matches ?? [];
          return {
            world: {
              classification: CLASSIFICATION[row.clue.kind],
              target_ref: matches.length === 1 ? matches[0].ref : null,
              field_key: 'state/current_state',
              value: turn.text,
            },
          };
        }),
      },
    ],
  };
  return normalizeWorldCandidates({
    meeting,
    sources,
    selector,
    topics: [{ items }],
    association,
    objectCandidates,
    redact,
    origin: 'in_meeting',
  });
}

type Span = { source: MeetingSource; turn: SourceTurn; startMs: number; endMs: number };

function turnSpans(source: MeetingSource, meeting: Meeting): Span[] {
  const timed = source.turns
    .filter((turn) => turn.timeVerified === true && typeof turn.at === 'string' && Number.isFinite(Date.parse(turn.at)))
    .map((turn) => ({ turn, startMs: Date.parse(turn.at as string) }))
    .sort((a, b) => a.startMs - b.startMs);
  const meetingEndMs = meeting.endedAt ? Date.parse(meeting.endedAt) : Number.POSITIVE_INFINITY;
  return timed.map(({ turn, startMs }, index) => ({
    source,
    turn,
    startMs,
    endMs: timed[index + 1]?.startMs ?? Math.max(startMs, meetingEndMs),
  }));
}

function verifyClue(clue: Clue, meeting: Meeting, spans: Span[]): ClueVerification {
  if (clue.meetingId !== meeting.id) return { status: 'unverified', clue, reason: 'meeting_mismatch' };
  const inWindow = spans.filter(
    (span) => span.startMs <= clue.endMs + CLOCK_SKEW_MS && span.endMs >= clue.startMs - CLOCK_SKEW_MS,
  );
  if (!inWindow.length) return { status: 'unverified', clue, reason: 'no_turn_in_window' };
  const similar = inWindow
    .map((span) => ({ span, containment: textContainment(clue.quote, span.turn.text ?? '') }))
    .filter((row) => row.containment >= MIN_TEXT_CONTAINMENT);
  if (!similar.length) return { status: 'unverified', clue, reason: 'text_mismatch' };
  const sameSpeaker = similar.filter(
    (row) => row.span.turn.speakerVerified === true && row.span.turn.speakerId === clue.speakerId,
  );
  if (!sameSpeaker.length) return { status: 'unverified', clue, reason: 'speaker_mismatch' };
  const best = Math.max(...sameSpeaker.map((row) => row.containment));
  const top = sameSpeaker.filter((row) => row.containment === best);
  if (top.length !== 1) return { status: 'unverified', clue, reason: 'ambiguous_turn' };
  const { span } = top[0];
  return {
    status: 'verified',
    clue,
    sourceId: span.source.id,
    sourceVersion: span.source.version,
    turnId: span.turn.id,
    containment: best,
  };
}

export function textContainment(caption: string, formal: string) {
  const captionPairs = bigrams(caption);
  if (!captionPairs.size) return 0;
  const formalPairs = bigrams(formal);
  let shared = 0;
  for (const pair of captionPairs) if (formalPairs.has(pair)) shared++;
  return shared / captionPairs.size;
}

function bigrams(text: string) {
  const chars = [...text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')];
  const pairs = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i++) pairs.add(chars[i] + chars[i + 1]);
  return pairs;
}

function findTurn(sources: MeetingSource[], row: Verified) {
  return sources
    .find((source) => source.id === row.sourceId && source.version === row.sourceVersion)
    ?.turns.find((turn) => turn.id === row.turnId);
}
