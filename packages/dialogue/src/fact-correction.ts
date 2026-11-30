import { randomUUID } from 'node:crypto';
import { preferCaptions, recentTranscriptText, silenceNote } from '@nexus/knowledge/briefing.ts';
import type { Source } from '@nexus/knowledge/types.ts';

type TranscriptEntry = Record<string, unknown>;

export type CheckedTurn = {
  id: string;
  kind: string;
  body: string;
  spoken?: string;
  startedAt: number;
  sources?: Source[];
  done?: boolean;
  cancelled?: boolean;
  closed?: string;
  bypassCloser?: boolean;
  slowFull?: unknown;
  slowResult?: { speech?: string; chat?: string };
  checkPending?: Promise<void>;
  checkFix?: string;
  selfChecked?: boolean;
  correctionQueued?: boolean;
  retiredCorrectionPosted?: boolean;
};

type Found = { speech?: string } | null | undefined;

export type AnswerCheck = (input: {
  answerId: string;
  question: string;
  text: string;
  sources: Source[];
  transcript: string;
}) => Found | Promise<Found>;

export type SelfCheck = (input: {
  answerId: string;
  question: string;
  answer: string;
  slow: string;
  transcript: string;
  silence: string;
}) => Found | Promise<Found>;

export type CorrectionJob<T extends CheckedTurn = CheckedTurn> = {
  answerId: string;
  question: string;
  turn: T | null;
  correction: true;
  others?: true;
  noChat?: true;
  questionEndedAt: number;
};

export type CorrectionItem<T extends CheckedTurn = CheckedTurn> = {
  job: CorrectionJob<T>;
  speech: string;
  readyAt: number;
  correction: true;
  topic?: string;
};

type QueuedItem<T extends CheckedTurn> = {
  job: { answerId: string; turn?: T | null };
  speech: string;
  chat?: string;
  correction?: boolean;
  fix?: boolean;
};

type CorrectionQueue<T extends CheckedTurn> = {
  putFirst: (item: CorrectionItem<T>) => void;
  putLast: (item: CorrectionItem<T>) => void;
  raiseHand: (item: CorrectionItem<T>, reason: string) => void;
  trySpeak: () => void;
  items(): QueuedItem<T>[];
  drop(item: QueuedItem<T>): void;
};

export type FactCorrectionHost<T extends CheckedTurn> = {
  clock: () => number;
  emit: (type: string, payload: Record<string, unknown>) => void;
  isRunning: () => boolean;
  redact: (text: string) => string;
  transcript: () => TranscriptEntry[];
  canUseAnswer: (turn: T) => boolean;
  toChat: (job: { answerId: string; question: string }, text: string, reason: string) => void;
  latestAnswerId: () => string | null;
  closerOwns: (turn: T) => boolean;
  isSlowRunning: (answerId: string) => boolean;
  queue: CorrectionQueue<T>;
};

const transcriptChars = 4000;

// A spoken correction always leads its chat message, word for word (replay C12-3 r54: it was dropped as "already in the detail").
export const correctionVersion = (speech: unknown, chat: unknown): string => {
  const c = String(chat || '').trim();
  const sp = String(speech || '').trim();
  return [sp, c].filter(Boolean).join('\n\n');
};

const spokenCorrection = (text: string) => (/^更正/.test(text) ? text : '更正一下：' + text);

export class FactCorrection<T extends CheckedTurn> {
  #checkAnswer: AnswerCheck | null;
  #selfCheck: SelfCheck | null;
  #host: FactCorrectionHost<T>;

  constructor(
    { checkAnswer, selfCheck }: { checkAnswer: AnswerCheck | null; selfCheck: SelfCheck | null },
    host: FactCorrectionHost<T>,
  ) {
    this.#checkAnswer = checkAnswer;
    this.#selfCheck = selfCheck;
    this.#host = host;
  }

  // ---------- spoken correction of the fast answer ----------
  // The fast mouth stated a fact wrongly (status, number, name, date, whether something exists): once its
  // answer is done, the same strict check as the in-meeting correction runs on it; a confirmed error is
  // corrected aloud at the next quiet moment — "更正一下：" plus one sentence — not bound by the
  // supplement's time window. Views and supplements keep their own rules.
  checkSpokenAnswer(turn: T): void {
    const host = this.#host;
    if (!this.#checkAnswer || turn.kind !== 'answer' || !turn.spoken) return;
    // Kept so the closing word can wait for it (replay C12 r54: the check landed 0.2 s after an "add" and was said
    // on its own — a third turn).
    turn.checkPending = Promise.resolve(
      this.#checkAnswer({
        answerId: turn.id,
        question: turn.body,
        text: turn.spoken,
        sources: turn.sources || [],
        transcript: host.redact(recentTranscriptText(preferCaptions(host.transcript()), { chars: transcriptChars })),
      }),
    )
      .then((found) => {
        if (!found?.speech || !host.isRunning()) return;
        // The closing word still to come (or still deciding) takes it in; already said a correction: nothing more.
        if (host.closerOwns(turn) && (host.isSlowRunning(turn.id) || turn.slowFull)) {
          if (!turn.closed) {
            turn.checkFix = found.speech.replace(/^更正一下[：:]?/, '');
            host.emit('answer.check_folded', { answerId: turn.id });
            return;
          }
          if (turn.closed === 'fix') {
            host.emit('answer.check_folded', { answerId: turn.id, after: 'fix' });
            return;
          }
        }
        this.#queue(turn, found.speech, 'answer_check');
      })
      .catch(() => {});
  }

  // Nexus's own words checked against the meeting record and the slow brain's conclusion, once both the fast
  // answer is spoken and the slow brain is done (it starts before the fast answer exists, so it cannot judge it
  // itself). 10-27: "听到了" was false, the slow brain knew, and nobody heard a correction. A found error is
  // said aloud at the next quiet moment, whatever the question was (user: "说错了必须要更正").
  selfCheckAnswer(turn: T): void {
    const host = this.#host;
    if (host.closerOwns(turn)) return;
    if (
      !this.#selfCheck ||
      turn.selfChecked ||
      turn.kind !== 'answer' ||
      !turn.done ||
      !turn.spoken ||
      !turn.slowResult
    )
      return;
    turn.selfChecked = true;
    const entries = host.transcript();
    Promise.resolve(
      this.#selfCheck({
        answerId: turn.id,
        question: turn.body,
        answer: turn.spoken,
        slow: [turn.slowResult.speech, turn.slowResult.chat].filter(Boolean).join('\n'),
        transcript: host.redact(recentTranscriptText(preferCaptions(entries), { chars: transcriptChars })),
        silence: silenceNote(entries, { now: host.clock() }),
      }),
    )
      .then((found) => {
        if (found?.speech && host.isRunning()) this.#queue(turn, found.speech, 'self_check');
      })
      .catch(() => {});
  }

  // A participant stated a company fact wrongly (user 10-27: "其他人说错的可以举手说，还是要敢说"): Nexus raises its
  // hand and says it at the next quiet moment; the chat already holds the written note with its source.
  raiseFromParticipant({ speech, topic = '核对一个事实' }: { speech: string; topic?: string }): boolean {
    const host = this.#host;
    if (!speech || !host.isRunning()) return false;
    const job: CorrectionJob<T> = {
      answerId: 'fact:' + randomUUID(),
      question: '',
      turn: null,
      correction: true,
      others: true,
      noChat: true,
      questionEndedAt: host.clock(),
    };
    const item: CorrectionItem<T> = {
      job,
      speech: spokenCorrection(speech),
      readyAt: host.clock(),
      correction: true,
      topic,
    };
    host.queue.putLast(item);
    host.queue.raiseHand(item, 'participant_fact');
    host.queue.trySpeak();
    return true;
  }

  // A follow-up now owns the spoken answer. Old corrections stay available in
  // writing, but cannot arrive late and repeat (or correct) the follow-up.
  retire(turn: T, text: string): void {
    const host = this.#host;
    if (turn.retiredCorrectionPosted || !host.canUseAnswer(turn)) return;
    turn.retiredCorrectionPosted = true;
    host.toChat({ answerId: turn.id, question: turn.body }, text, 'superseded_correction');
  }

  retireStale(): void {
    const host = this.#host;
    for (const item of host.queue.items()) {
      if (item.job.answerId === host.latestAnswerId() || !item.job.turn || !(item.correction || item.fix)) continue;
      host.queue.drop(item);
      this.retire(item.job.turn, correctionVersion(item.speech, item.chat));
    }
  }

  #queue(turn: T, text: string, from: string): void {
    const host = this.#host;
    if (turn.cancelled) return;
    if (turn.closed === 'fix') {
      host.emit('answer.check_folded', { answerId: turn.id, after: 'fix', from });
      return;
    }
    if (host.latestAnswerId() !== turn.id) {
      this.retire(turn, text);
      return;
    }
    if (turn.correctionQueued) return;
    turn.correctionQueued = true;
    const speech = spokenCorrection(text);
    host.queue.putFirst({
      job: { answerId: turn.id, question: turn.body, turn, correction: true, questionEndedAt: turn.startedAt },
      speech,
      readyAt: host.clock(),
      correction: true,
    });
    host.emit('answer.correction_ready', { answerId: turn.id, speech, from });
    host.queue.trySpeak();
  }
}
