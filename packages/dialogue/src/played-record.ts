import { heardText } from './barge-in.ts';
import { sourceReferences } from '@nexus/observability/model-execution.mjs';
import type { Source } from '@nexus/knowledge/types.ts';

type Sources = Source[];

type Segment = { text?: string; replyId?: string | null; samples?: number };

export type PlayedTurn = {
  id: string;
  kind: string;
  parentId?: string;
  question?: string;
  body?: string;
  spoken?: string;
  heard?: string;
  filler?: boolean;
  firstAudioAt?: number;
  heardRecorded?: boolean;
  playedBefore?: number;
  playbackFailed?: boolean;
  segments?: Segment[];
  sources?: Source[];
  deliverySources?: Sources;
  preparedContext?: unknown;
  timing?: unknown;
  item?: {
    notice?: { reason?: string };
    job: { turn?: PlayedTurn | null; inputSources?: Sources };
  } | null;
};

type ScopedTurn = { preparedContext?: unknown };

export type Heard = {
  answerId: string | undefined;
  kind: string;
  reason: string;
  heard: string;
  planned: string | undefined;
  complete: boolean;
  playedMs: number;
  question: string | undefined;
  at: number;
  origin: PlayedTurn;
};

type Pause = { question: string; origin: PlayedTurn | null; sources: Sources | undefined; at: number };

type Delivery = { answerId: string; question: string; text: string; scope: unknown; sources: Sources };

type AudioStats = { writtenBytes: number; writeErrors: number; unexpectedDroppedBytes: number };

export type PlayedRecordHost = {
  clock: () => number;
  emit: (type: string, payload: Record<string, unknown>) => void;
  canUseAnswer: (turn: PlayedTurn | ScopedTurn | null | undefined, sources?: Sources) => boolean;
  playedSamples: (turn: PlayedTurn) => number;
  sampleRate: () => number | undefined;
  replyText: (replyId: string | null | undefined) => string | undefined;
  audioStats: (turn: PlayedTurn) => AudioStats;
  countAnswer: () => void;
};

// Heard text of an interrupted answer stays relevant for a follow-up this long.
const heardTtlMs = 120000;
const deliveryHistoryLimit = 600;
const deliveryHistoryRows = 4;
const defaultSampleRate = 24000;

export class PlayedRecord {
  lastHeard: Heard | null = null;
  #paused: Pause | null = null;
  #deliveries: Delivery[] = [];
  #host: PlayedRecordHost;

  constructor(host: PlayedRecordHost) {
    this.#host = host;
  }

  reset(): void {
    this.#paused = null;
    this.lastHeard = null;
    this.#deliveries = [];
  }

  notePause(question: string, origin: PlayedTurn | null, sources: Sources | undefined): void {
    this.#paused = { question, origin, sources, at: this.#host.clock() };
  }

  takeResumable(): { question: string | undefined; heard?: string } | null {
    const host = this.#host;
    const paused = this.#paused;
    const resumable =
      paused && host.clock() - paused.at <= heardTtlMs && host.canUseAnswer(paused.origin, paused.sources);
    if (!paused || !resumable) return this.recentHeard();
    if (this.lastHeard?.origin !== paused.origin) this.lastHeard = null;
    this.#paused = null;
    return { question: paused.question };
  }

  // What the listeners actually heard of an answer cut short, by played audio samples.
  recordHeard(turn: PlayedTurn | null | undefined, reason: string): void {
    const host = this.#host;
    if (!turn || turn.kind === 'wake' || !turn.firstAudioAt || turn.heardRecorded) return;
    turn.heardRecorded = true;
    if (turn.item?.notice) {
      host.emit('notice.outcome', { reason: turn.item.notice.reason, outcome: 'interrupted', stopReason: reason });
      return;
    }
    const segments = (turn.segments || []).map((s) => ({ ...s, text: s.text || host.replyText(s.replyId) || '' }));
    const played = host.playedSamples(turn);
    const planned = segments.map((s) => s.text).join('') || turn.spoken;
    const { text, complete } = heardText(segments, played);
    turn.heard = text;
    const info = {
      answerId: turn.kind === 'slow' ? turn.parentId : turn.id,
      kind: turn.kind,
      reason,
      heard: text,
      planned,
      complete,
      playedMs: Math.round((played * 1000) / (host.sampleRate() || defaultSampleRate)),
    };
    host.emit('answer.interrupted', info);
    const origin = turn.item?.job.turn ?? turn;
    const inputSources = turn.item?.job.inputSources ?? origin.deliverySources ?? origin.sources ?? [];
    if (text && host.canUseAnswer(origin, inputSources))
      host.emit('answer.delivered', {
        answerId: info.answerId,
        channel: 'audio',
        status: complete ? 'spoken' : 'partially_spoken',
        text,
        inputScope: origin.preparedContext,
        inputSources: sourceReferences(inputSources),
      });
    const question = turn.kind === 'slow' ? turn.question : turn.body;
    this.lastHeard = { ...info, question, at: host.clock(), origin };
    if (!text) return;
    if (turn.kind === 'answer') {
      host.countAnswer();
      host.emit('answer.generated', {
        answerId: turn.id,
        text,
        fullText: planned,
        interrupted: true,
        reason,
        question: turn.body,
        companySources: (turn.sources || []).map((s) => ({ id: s.id, title: s.title })),
        metrics: turn.timing,
        path: 'fast',
      });
      return;
    }
    if (turn.kind === 'slow' && !turn.filler)
      host.emit('answer.supplement_spoken', {
        answerId: turn.parentId,
        text,
        fullText: planned,
        interrupted: true,
        reason,
      });
  }

  // The last interrupted answer, while a follow-up can still refer to it.
  recentHeard(): { question: string | undefined; heard: string } | null {
    const host = this.#host;
    const h = this.lastHeard;
    const usable = h && !h.complete && host.clock() - h.at <= heardTtlMs && host.canUseAnswer(h.origin);
    if (!h || !usable) return null;
    return { question: h.question, heard: h.heard };
  }

  heardNote(): string {
    const h = this.recentHeard();
    if (!h) return '';
    return (
      '上一轮回答「' +
      String(h.question).slice(0, 40) +
      '」时被打断，播放器估计已播：' +
      (h.heard ? '「' + h.heard.slice(0, 300) + '」' : '（几乎没听到）') +
      '。以已确认内容承接，断点不确定时简短接回原题。'
    );
  }

  rememberDelivery(turn: PlayedTurn): void {
    const host = this.#host;
    const stats = host.audioStats(turn);
    const job = turn.item?.job;
    const origin = job?.turn ?? turn;
    const sources = job?.inputSources ?? origin.deliverySources ?? origin.sources ?? [];
    if (
      !turn.spoken ||
      !turn.firstAudioAt ||
      !stats.writtenBytes ||
      stats.writeErrors ||
      stats.unexpectedDroppedBytes ||
      (turn.playedBefore as number) * 2 < stats.writtenBytes ||
      turn.playbackFailed ||
      !host.canUseAnswer(origin, sources)
    )
      return;
    host.emit('answer.delivered', {
      answerId: turn.parentId ?? turn.id,
      channel: 'audio',
      status: 'spoken',
      text: turn.spoken,
      inputScope: origin.preparedContext,
      inputSources: sourceReferences(sources),
    });
    this.#deliveries.push({
      answerId: turn.parentId ?? turn.id,
      question: String(turn.question ?? turn.body ?? '').slice(0, 100),
      text: turn.spoken.slice(0, 220),
      scope: origin.preparedContext,
      sources,
    });
    if (this.#deliveries.length > deliveryHistoryRows) this.#deliveries.shift();
  }

  deliveryHistory(answerId: string): string {
    const host = this.#host;
    return this.#deliveries
      .filter((row) => row.answerId !== answerId && host.canUseAnswer({ preparedContext: row.scope }, row.sources))
      .map((row) => '问：' + row.question + '\n已播：' + row.text)
      .slice(-2)
      .join('\n')
      .slice(-deliveryHistoryLimit);
  }
}
