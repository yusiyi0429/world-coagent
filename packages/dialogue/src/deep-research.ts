import { meetingInfoOf, preferCaptions, recentTranscriptText } from '@nexus/knowledge/briefing.ts';
import { deepAsk, deepSummary } from './deep-think.ts';
import type { Source } from '@nexus/knowledge/types.ts';

type Sources = Source[];
type TranscriptEntry = Record<string, unknown>;
type Board = Record<string, unknown>;

export type DeepRecord = {
  runId?: string | null;
  conversationId?: string | null;
  timing?: unknown;
};

export type DeepTurn = {
  id: string;
  body: string;
  startedAt: number;
  preparedContext?: Record<string, unknown> | null;
};

type ScreenTurn = { question?: string; speech: string; done?: boolean };

export type DeepEntry = {
  answerId: string;
  question: string;
  startedAt: number;
  finishedMs: number | null;
  withinLimit: boolean;
  outcome: string | null;
  record?: DeepRecord;
};

type DeepResult = {
  record: DeepRecord;
  speech?: string;
  chat?: string;
  topic?: string;
  boards?: Board[];
};

type DeepError = {
  code?: string;
  reason?: string;
  record?: DeepRecord;
};

export type DeepChatJob = {
  answerId: string;
  question: string;
};

export type DeepJob<T extends DeepTurn> = DeepChatJob & { turn: T; questionEndedAt: number };

export type DeepSpeech<T extends DeepTurn> = {
  job: DeepJob<T>;
  speech: string;
  chat: string;
  topic: string;
  boards: Board[];
  maxChars: number;
  deep: DeepEntry;
  readyAt: number;
};

export type DeepThinker = {
  limitMs?: number;
  busy(): boolean;
  run(input: Record<string, unknown>): Promise<DeepResult>;
  cancel(reason: string): void;
  reset(): void;
};

type SpeechQueue<T extends DeepTurn> = {
  putLatestOrBacklog: (speech: DeepSpeech<T>) => void;
  raiseHand: (speech: DeepSpeech<T>, reason: string) => void;
  trySpeak: () => void;
};

export type DeepResearchHost<T extends DeepTurn> = {
  clock: () => number;
  emit: (type: string, payload: Record<string, unknown>) => void;
  showBoard: (patch: Board) => void;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  companyAvailable: () => boolean;
  canUseAnswer: (turn: T, sources?: Sources) => boolean;
  revalidateSources: ((sources: Sources, options: { signal?: AbortSignal }) => Promise<boolean>) | null;
  briefing: () => string;
  earlierFor: (entries: TranscriptEntry[]) => string;
  isRunning: () => boolean;
  isPlaying: (turn: ScreenTurn) => boolean;
  queue: SpeechQueue<T>;
  toChat: (job: DeepChatJob, text: string, reason: string) => void;
};

const maxLoggedRuns = 50;
const deepSpeechMaxChars = 200;

export class DeepResearch<T extends DeepTurn> {
  #thinker: DeepThinker | null;
  #host: DeepResearchHost<T>;
  // Deep thoughts of this meeting (TKOS Chat), for the report after it.
  #log: DeepEntry[] = [];

  constructor(thinker: DeepThinker | null, host: DeepResearchHost<T>) {
    this.#thinker = thinker;
    this.#host = host;
  }

  start(turn: T, { sources, entries }: { sources: Sources; entries: TranscriptEntry[] }): boolean {
    const thinker = this.#thinker;
    const host = this.#host;
    if (!thinker || !deepAsk.test(turn.body)) return false;
    if (!host.companyAvailable()) {
      host.emit('deep.skipped', { answerId: turn.id, reason: 'company_closed' });
      return false;
    }
    if (thinker.busy()) {
      host.emit('deep.skipped', { answerId: turn.id, reason: 'busy' });
      return false;
    }
    const entry: DeepEntry = {
      answerId: turn.id,
      question: turn.body,
      startedAt: host.clock(),
      finishedMs: null,
      withinLimit: false,
      outcome: null,
    };
    this.#log.push(entry);
    if (this.#log.length > maxLoggedRuns) this.#log.shift();
    host.emit('deep.started', { answerId: turn.id });
    const all = preferCaptions(entries);
    const inputSources = structuredClone(sources);
    const validateInput = async ({ signal }: { signal?: AbortSignal } = {}) =>
      host.canUseAnswer(turn, inputSources) &&
      (!host.revalidateSources || (await host.revalidateSources(inputSources, { signal }))) &&
      host.canUseAnswer(turn, inputSources);
    const briefing = host.briefing();
    thinker
      .run({
        answerId: turn.id,
        question: turn.body,
        meeting: meetingInfoOf(briefing),
        briefing,
        brief: briefing,
        sources: inputSources,
        executionContext: { ...turn.preparedContext, turnId: turn.id },
        validateInput,
        onExecution: (record: unknown) => host.emit('model.execution', { answerId: turn.id, record }),
        transcript: [host.earlierFor(all), recentTranscriptText(all, { chars: 60000 })].filter(Boolean).join('\n\n'),
      })
      .then(
        (result) => this.#ready(turn, entry, result),
        (error) => this.#failed(turn, entry, error),
      );
    return true;
  }

  // Once per deep thought: its outcome (said, chat, failed, cancelled, never said) and the whole record for the trace.
  settle(entry: DeepEntry, outcome: string, reason: string): void {
    if (entry.outcome) return;
    entry.outcome = outcome;
    this.#host.emit('deep.outcome', {
      answerId: entry.answerId,
      outcome,
      reason,
      ms: entry.finishedMs,
      record: entry.record || null,
    });
  }

  // Up to two screens: the first as it starts speaking, the second about halfway through.
  showScreens(turn: ScreenTurn, boards: Board[]): void {
    const host = this.#host;
    const show = (board: Board | undefined) =>
      host.showBoard({
        phase: 'speaking',
        label: '深入分析',
        question: turn.question,
        points: [],
        rows: [],
        columns: [],
        data: [],
        tasks: [],
        more: 0,
        panels: [],
        title: '',
        ...board,
      });
    show(boards[0]);
    if (boards[1])
      host.setTimeout(
        () => {
          if (host.isPlaying(turn)) show(boards[1]);
        },
        Math.min(30000, Math.max(4000, turn.speech.length * 110)),
      );
  }

  cancel(reason: string): void {
    this.#thinker?.cancel(reason);
  }

  report() {
    return { ...deepSummary(this.#log), limitMs: this.#thinker?.limitMs ?? null };
  }

  reset(): void {
    this.#thinker?.reset();
    this.#log = [];
  }

  #ready(turn: T, entry: DeepEntry, result: DeepResult): void {
    const host = this.#host;
    const record = result.record;
    entry.finishedMs = host.clock() - entry.startedAt;
    entry.withinLimit = true;
    entry.record = record;
    host.emit('deep.finished', {
      answerId: turn.id,
      ms: entry.finishedMs,
      runId: record.runId,
      conversationId: record.conversationId,
      timing: record.timing,
    });
    // The meeting is over: this version only logs it.
    if (!host.isRunning()) {
      this.settle(entry, 'meeting_ended', 'closed');
      return;
    }
    if (!host.canUseAnswer(turn)) {
      this.settle(entry, 'cancelled', 'source_context_changed');
      return;
    }
    const job = { answerId: turn.id, question: turn.body, turn, questionEndedAt: turn.startedAt };
    if (!result.speech) {
      this.settle(entry, 'chat', 'nothing_to_say');
      if (result.chat) host.toChat(job, result.chat, 'deep_written');
      return;
    }
    // Raised hand straight away: minutes have passed, the room has moved on.
    const speech: DeepSpeech<T> = {
      job,
      speech: result.speech,
      chat: result.chat || '',
      topic: result.topic || '',
      boards: result.boards || [],
      maxChars: deepSpeechMaxChars,
      deep: entry,
      readyAt: host.clock(),
    };
    host.queue.putLatestOrBacklog(speech);
    host.queue.raiseHand(speech, 'deep_ready');
    host.queue.trySpeak();
  }

  #failed(turn: T, entry: DeepEntry, error: DeepError): void {
    const host = this.#host;
    const record = error.record || {};
    entry.finishedMs = host.clock() - entry.startedAt;
    entry.record = record;
    host.emit('deep.failed', {
      answerId: turn.id,
      code: error.code || 'DEEP_FAILED',
      reason: error.reason || null,
      runId: record.runId || null,
      conversationId: record.conversationId || null,
      timing: record.timing || null,
    });
    // Someone said stop, or the meeting ended: nothing more. A real failure is said in the chat, never silent.
    if (error.code === 'DEEP_CANCELLED' || !host.isRunning() || !host.canUseAnswer(turn)) {
      this.settle(entry, 'cancelled', error.reason || 'cancelled');
      return;
    }
    this.settle(entry, 'failed', error.code || 'DEEP_FAILED');
    const short = String(turn.body).slice(0, 30);
    host.toChat(
      { answerId: turn.id, question: turn.body },
      error.code === 'DEEP_TIME_LIMIT'
        ? '深入查「' + short + '」这次没在 5 分钟内查完，先以会上已经说的为准。'
        : '深入查「' + short + '」这次没查成，先以会上已经说的为准。',
      'deep_failed',
    );
  }
}
