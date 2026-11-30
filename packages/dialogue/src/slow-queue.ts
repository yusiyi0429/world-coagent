import type { Source } from '@nexus/knowledge/types.ts';

type Board = Record<string, unknown>;

export type QueuedTurn = {
  id: string;
  done?: boolean;
  cancelled?: boolean;
  voicePaused?: boolean;
  fastFailed?: boolean;
  timing?: { endedAt?: number; interruptedAt?: number };
};

export type QueuedJob = {
  answerId: string;
  question?: string;
  turn?: QueuedTurn | null;
  questionEndedAt: number;
  cancelled?: boolean;
  outcomeSent?: boolean;
  noChat?: boolean;
  voicePaused?: boolean;
  toChat?: boolean;
  deep?: unknown;
  interjection?: boolean;
  others?: boolean;
  inputSources?: Source[];
};

export type QueuedItem = {
  job: QueuedJob;
  speech: string;
  chat?: string;
  topic?: string;
  readyAt: number;
  raised?: boolean;
  raisedAt?: number;
  noticed?: boolean;
  correction?: boolean;
  notice?: { valid: () => boolean };
};

export type Floor = {
  speaking: boolean;
  turn: { id: string; done?: boolean; filler?: boolean; parentId?: string } | null;
  feeding: boolean;
  heard: boolean;
  bargeActive: boolean;
  pttHeld: boolean;
  pttWindow: boolean;
  lastVoiceAt: number;
  floorTakenAt: number;
};

export type SpeakOptions = { prefix: string; via?: string };

export type SlowQueueSettings = {
  waitForSpeechGap: boolean;
  raiseNotice: boolean;
  slowQuietMs: number;
  raisedQuietMs: number;
  slowGiveUpMs: number;
  raiseExpireMs: number;
  correctionExpireMs: number;
  slowAfterAnswerMs: number;
  slowDeepWindowMs: number;
  slowSpeakWindowMs: number;
};

export type SlowQueueHost<Item extends QueuedItem = QueuedItem> = {
  clock: () => number;
  emit: (type: string, payload: Record<string, unknown>) => void;
  showBoard: (patch: Board) => void;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (timer: unknown) => void;
  isRunning: () => boolean;
  floor: () => Floor;
  latestAnswerId: () => string | null;
  isSlowRunning: (answerId: string | null) => boolean;
  canUseAnswer: (turn: QueuedTurn | null | undefined, sources?: Source[]) => boolean;
  speak: (item: Item, options: SpeakOptions) => void;
  giveUp: (item: Item, reason: string) => void;
  toChat: (job: Item['job'], text: string, reason: string) => void;
  hasChat: () => boolean;
  queueChat: (job: Item['job'], text: string, reason: string) => void;
};

const retryMs = 300;

const isBusy = (floor: Floor) =>
  floor.speaking || Boolean(floor.turn && !floor.turn.done) || (floor.feeding && floor.heard) || floor.bargeActive;

export class SlowQueue<Item extends QueuedItem = QueuedItem> {
  waitingGapItem: Item | null = null;
  #ready: Item[] = [];
  #backlog: Item[] = [];
  #visibleRaised: Item | null = null;
  #handShown: { topic: string } | null | undefined;
  #timer: unknown;
  #settings: SlowQueueSettings;
  #host: SlowQueueHost<Item>;

  constructor(settings: SlowQueueSettings, host: SlowQueueHost<Item>) {
    this.#settings = settings;
    this.#host = host;
  }

  items(): Item[] {
    return [...this.#ready, ...this.#backlog];
  }

  readyCount(): number {
    return this.#ready.length;
  }

  putFirst(item: Item): void {
    this.#ready.unshift(item);
  }

  putLast(item: Item): void {
    this.#ready.push(item);
  }

  putLatestOrBacklog(item: Item): void {
    if (this.#host.latestAnswerId() === item.job.answerId) this.#ready.push(item);
    else this.#backlog.push(item);
  }

  takeReady(): Item[] {
    return this.#ready.splice(0);
  }

  drop(item: Item): void {
    this.#ready = this.#ready.filter((x) => x !== item);
    this.#backlog = this.#backlog.filter((x) => x !== item);
    this.syncHand();
  }

  dropCancelled(): void {
    this.#ready = this.#ready.filter((item) => !item.job.cancelled);
    this.#backlog = this.#backlog.filter((item) => !item.job.cancelled);
    this.syncHand();
  }

  clearRetry(): void {
    this.#host.clearTimeout(this.#timer);
  }

  // A ready conclusion is said (user 10-23: the slow brain's thinking is meant to be heard; the chat is only
  // the fallback). Right after the fast answer it follows on; later, or once others talk, Nexus raises a hand
  // and speaks at a gap; a thought overtaken by a newer question waits in the backlog for a gap after it.
  // The chat gets it only when no gap came for raiseExpireMs, Nexus leaves, speaking failed, or the room
  // said "先不展开". "停 / 算了" drops it.
  trySpeak(): void {
    const host = this.#host;
    const settings = this.#settings;
    host.clearTimeout(this.#timer);
    this.syncHand();
    const fromBacklog = !this.#ready.length;
    const item = this.#ready[0] || this.#backlog[0];
    if (!host.isRunning()) return;
    if (!item) {
      if (this.waitingGapItem) {
        this.waitingGapItem = null;
        const floor = host.floor();
        if (!floor.speaking && !floor.feeding && (!floor.turn || floor.turn.done))
          host.showBoard({ phase: 'listening', label: '继续听会' });
      }
      return;
    }
    if (item.job.voicePaused || item.job.turn?.voicePaused) {
      this.drop(item);
      if (!item.job.noChat && host.canUseAnswer(item.job.turn, item.job.inputSources))
        host.giveUp(item, 'speech_paused');
      this.trySpeak();
      return;
    }
    if (settings.waitForSpeechGap) {
      this.#trySpeechGap(item, fromBacklog);
      return;
    }
    const job = item.job;
    const now = host.clock();
    const wait = () => {
      this.#timer = host.setTimeout(() => this.trySpeak(), retryMs);
    };
    if (item.correction) {
      if (item.notice && (job.cancelled || !item.notice.valid())) {
        job.cancelled = true;
        this.drop(item);
        this.trySpeak();
        return;
      }
      if (!item.notice && now - item.readyAt > settings.correctionExpireMs) {
        this.drop(item);
        if (!job.noChat) host.toChat(job, item.speech, 'correction_expired');
        this.syncHand();
        this.trySpeak();
        return;
      }
      const floor = host.floor();
      const quietMs = job.others ? settings.raisedQuietMs : settings.slowQuietMs;
      if (isBusy(floor) || now - floor.lastVoiceAt < quietMs) {
        wait();
        return;
      }
      host.speak(item, { prefix: '', ...(job.others ? { via: 'raised_correction' } : {}) });
      return;
    }
    const turn = job.turn as QueuedTurn;
    // Since Nexus's answer ended (or was cut off), has someone else said something real?
    const answeredAt = turn.timing?.endedAt ?? turn.timing?.interruptedAt ?? job.questionEndedAt;
    const floor = host.floor();
    const busy = isBusy(floor);
    // The conversation went to another question: this thought waits in the backlog for a gap after it.
    if (!fromBacklog && (job.toChat || host.latestAnswerId() !== job.answerId)) {
      this.drop(item);
      this.defer(item, 'topic_changed');
      this.trySpeak();
      return;
    }
    // A result more than slowGiveUpMs after the question: not straight on, a raised hand.
    if (!item.raised && item.readyAt - job.questionEndedAt > settings.slowGiveUpMs)
      this.raiseHand(item, 'result_too_late');
    // Hand raised (Nexus is a member of the meeting, not a footnote in the chat): spoken when someone calls
    // on it (speakRaised), else at the first natural pause; only after raiseExpireMs without one, the chat.
    if (item.raised) {
      if (now - (item.raisedAt as number) > settings.raiseExpireMs) {
        this.drop(item);
        host.giveUp(item, 'never_got_a_gap');
        this.trySpeak();
        return;
      }
      // A backlog thought waits until the newer question has been answered in full.
      if (fromBacklog && host.isSlowRunning(host.latestAnswerId())) {
        wait();
        return;
      }
      // Others were discussing: wait for a clear end of their round (raisedQuietMs), then step in with
      // "我补一句"; a barge-in stops it like any supplement and the rest goes to the chat.
      const discussed = this.#othersSpoke(item);
      if (busy || now - floor.lastVoiceAt < (discussed ? settings.raisedQuietMs : settings.slowQuietMs)) {
        wait();
        return;
      }
      host.speak(item, {
        prefix: discussed ? (item.topic ? '关于刚才的「' + item.topic + '」，' : '我补一句，') : '',
        via: 'raised_pause',
      });
      return;
    }
    // The window: a fact question within slowAfterAnswerMs of the end of the fast answer (a 20 s fast answer
    // used to eat the whole window); an analysis question, whose fast answer is one sentence, until
    // slowDeepWindowMs after the question (thinking takes up to 25 s, 95th percentile). slowSpeakWindowMs
    // caps a fast answer that never came.
    const answerEnd = turn.timing?.endedAt ?? turn.timing?.interruptedAt;
    let late: boolean;
    if (job.deep) {
      const answerWindowOver = answerEnd == null ? Boolean(turn.done) : now - answerEnd > settings.slowAfterAnswerMs;
      late = now - job.questionEndedAt > settings.slowDeepWindowMs && answerWindowOver;
    } else if (answerEnd != null) late = now - answerEnd > settings.slowAfterAnswerMs;
    else late = Boolean(turn.done) && now - job.questionEndedAt > settings.slowSpeakWindowMs;
    // Too late, or someone else is talking now: raise a hand instead of dropping it into the chat.
    if (late || floor.floorTakenAt >= answeredAt) {
      this.raiseHand(item, late ? 'too_late' : 'floor_taken');
      wait();
      return;
    }
    // When the fast mouth gave nothing, the slow result speaks as soon as nobody else is being answered.
    const quiet = turn.fastFailed || now - floor.lastVoiceAt >= settings.slowQuietMs;
    if (busy || !quiet) {
      wait();
      return;
    }
    const current = floor.turn;
    const latest =
      job.interjection ||
      Boolean(current && (current.id === job.answerId || (current.filler && current.parentId === job.answerId)));
    // Straight after its own fast answer it simply goes on, in its own words (10-28: a fixed "具体来说，" 13 times
    // sounded mechanical); later, after others spoke, it names the topic it is returning to.
    let prefix = '';
    if (!latest && item.topic) prefix = '关于刚才「' + item.topic + '」，';
    host.speak(item, { prefix, via: 'after_answer' });
  }

  // Waits for a gap after a newer question (raised hand on screen); never dropped into the chat just for that.
  defer(item: Item, reason: string): void {
    const host = this.#host;
    this.drop(item);
    this.#backlog.push(item);
    host.emit('slow.deferred', { answerId: item.job.answerId, reason });
    if (!this.#settings.waitForSpeechGap && !item.raised) {
      item.raised = true;
      item.raisedAt = host.clock();
      host.emit('slow.hand_raised', { answerId: item.job.answerId, reason });
      this.#showHand(item);
    }
  }

  raiseHand(item: Item, reason: string): void {
    if (this.#settings.waitForSpeechGap || item.raised) return;
    item.raised = true;
    item.raisedAt = this.#host.clock();
    this.#host.emit('slow.hand_raised', { answerId: item.job.answerId, reason });
    this.#showHand(item);
  }

  syncHand(): void {
    const host = this.#host;
    // Only while no newer question is being handled (user 10-26): a new question takes the screen entirely.
    const latest = host.latestAnswerId();
    const newer = (i: Item) => {
      if (i.job.answerId === latest) return false;
      if (host.isSlowRunning(latest)) return true;
      const floor = host.floor();
      return (
        Boolean(floor.turn && !floor.turn.done) ||
        (floor.feeding && floor.heard) ||
        this.#ready.some((x) => x.job.answerId === latest && !x.raised)
      );
    };
    const up = this.items().find((i) => i.raised && (!i.correction || i.job.others) && (i.job.others || !newer(i)));
    this.#visibleRaised = up || null;
    const hand = up ? { topic: up.topic || '' } : null;
    if (JSON.stringify(hand) !== JSON.stringify(this.#handShown ?? null)) {
      this.#handShown = hand;
      host.showBoard({ hand });
    }
  }

  // Someone calls on Nexus ("Nexus，你说", the name alone, or an empty press of the button) while its hand is
  // up: it speaks right away.
  raisedItem(): Item | null {
    const host = this.#host;
    const candidates = this.items().filter(
      (i) =>
        i.raised &&
        !i.job.cancelled &&
        !i.job.outcomeSent &&
        host.clock() - (i.raisedAt as number) <= this.#settings.raiseExpireMs,
    );
    if (this.#visibleRaised && candidates.includes(this.#visibleRaised)) return this.#visibleRaised;
    return candidates[0] || null;
  }

  speakRaised({ invitation = '' }: { invitation?: string } = {}): boolean {
    const host = this.#host;
    const item = this.raisedItem();
    if (!item || host.floor().speaking) return false;
    host.emit('slow.hand_called', {
      answerId: item.job.answerId,
      invitation: String(invitation).slice(0, 120),
      topic: item.topic || '',
    });
    host.speak(item, { prefix: this.#returnPrefix(item), via: 'called_on' });
    return true;
  }

  #trySpeechGap(item: Item, fromBacklog: boolean): void {
    const host = this.#host;
    const settings = this.#settings;
    const { job } = item;
    const now = host.clock();
    if (job.cancelled || job.turn?.cancelled || (item.notice && !item.notice.valid())) {
      this.drop(item);
      this.trySpeak();
      return;
    }
    const expiresAt = item.readyAt + (item.correction ? settings.correctionExpireMs : settings.raiseExpireMs);
    if (now >= expiresAt) {
      this.drop(item);
      if (item.notice || !job.noChat) host.giveUp(item, 'never_got_a_gap');
      this.trySpeak();
      return;
    }
    if (!item.correction && !fromBacklog && (job.toChat || host.latestAnswerId() !== job.answerId)) {
      this.defer(item, 'topic_changed');
      this.trySpeak();
      return;
    }
    const floor = host.floor();
    const busy =
      floor.speaking ||
      Boolean(floor.turn && !floor.turn.done) ||
      floor.pttHeld ||
      floor.pttWindow ||
      (floor.feeding && floor.heard) ||
      floor.bargeActive ||
      (fromBacklog && host.isSlowRunning(host.latestAnswerId()));
    const lastVoiceAt = Number.isFinite(floor.lastVoiceAt) ? floor.lastVoiceAt : item.readyAt;
    const quietRemaining = settings.slowQuietMs - (now - lastVoiceAt);
    if (busy || quietRemaining > 0) {
      if (busy) this.waitingGapItem = null;
      else if (this.waitingGapItem !== item) {
        this.waitingGapItem = item;
        host.showBoard({ phase: 'waiting', label: '等待发言' });
      }
      const nextCheck = busy ? retryMs : Math.min(retryMs, quietRemaining);
      this.#timer = host.setTimeout(() => this.trySpeak(), Math.min(nextCheck, expiresAt - now));
      return;
    }
    this.waitingGapItem = null;
    host.showBoard({ phase: 'preparing', label: '准备发言' });
    const prefix = item.correction ? '' : this.#returnPrefix(item);
    host.speak(item, { prefix, via: 'quiet_gap' });
  }

  // The raised hand is seen (10-26 live test: a corner label went unnoticed): a large badge on the screen that
  // stays until it is spoken or given up, and one line in the meeting chat when the hand goes up.
  #showHand(item: Item): void {
    const host = this.#host;
    this.syncHand();
    if (this.#settings.raiseNotice && host.hasChat() && !item.noticed) {
      item.noticed = true;
      host.queueChat(
        { ...item.job, question: '' },
        '✋ Nexus 有一个判断' + (item.topic ? '（关于「' + item.topic + '」）' : '') + '，叫我「Nexus 你说」',
        'hand_raised',
      );
    }
  }

  // "回到刚才「X」，" (X = the slow brain's topic name, never the raw question) only when someone else has spoken since Nexus's answer; straight after its own words it just
  // goes on (replay: no "我的判断是" either — the slow brain's first sentence is the judgement).
  #othersSpoke(item: Item): boolean {
    const job = item.job;
    const turn = job.turn as QueuedTurn;
    const answeredAt = turn.timing?.endedAt ?? turn.timing?.interruptedAt ?? job.questionEndedAt;
    return this.#host.floor().floorTakenAt >= answeredAt;
  }

  #returnPrefix(item: Item): string {
    return this.#othersSpoke(item) && item.topic ? '关于刚才的「' + item.topic + '」，' : '';
  }
}
