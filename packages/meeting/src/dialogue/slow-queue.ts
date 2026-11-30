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
  inputSources?: unknown[];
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

export type SlowQueueHost = {
  clock: () => number;
  emit: (type: string, payload: Record<string, unknown>) => void;
  showBoard: (patch: Board) => void;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (timer: unknown) => void;
  isRunning: () => boolean;
  floor: () => Floor;
  latestAnswerId: () => string | null;
  isSlowRunning: (answerId: string | null) => boolean;
  canUseAnswer: (turn: QueuedTurn | null | undefined, sources?: unknown[]) => boolean;
  speak: (item: QueuedItem, options: SpeakOptions) => void;
  giveUp: (item: QueuedItem, reason: string) => void;
  toChat: (job: QueuedJob, text: string, reason: string) => void;
  hasChat: () => boolean;
  queueChat: (job: QueuedJob, text: string, reason: string) => void;
};

const retryMs = 300;

const isBusy = (floor: Floor) =>
  floor.speaking || Boolean(floor.turn && !floor.turn.done) || (floor.feeding && floor.heard) || floor.bargeActive;

export class SlowQueue {
  waitingGapItem: QueuedItem | null = null;
  #ready: QueuedItem[] = [];
  #backlog: QueuedItem[] = [];
  #visibleRaised: QueuedItem | null = null;
  #handShown: { topic: string } | null | undefined;
  #timer: unknown;
  #settings: SlowQueueSettings;
  #host: SlowQueueHost;

  constructor(settings: SlowQueueSettings, host: SlowQueueHost) {
    this.#settings = settings;
    this.#host = host;
  }

  items(): QueuedItem[] {
    return [...this.#ready, ...this.#backlog];
  }

  readyCount(): number {
    return this.#ready.length;
  }

  putFirst(item: QueuedItem): void {
    this.#ready.unshift(item);
  }

  putLast(item: QueuedItem): void {
    this.#ready.push(item);
  }

  putLatestOrBacklog(item: QueuedItem): void {
    if (this.#host.latestAnswerId() === item.job.answerId) this.#ready.push(item);
    else this.#backlog.push(item);
  }

  takeReady(): QueuedItem[] {
    return this.#ready.splice(0);
  }

  drop(item: QueuedItem): void {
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
    const answeredAt = turn.timing?.endedAt ?? turn.timing?.interruptedAt ?? job.questionEndedAt;
    const floor = host.floor();
    const busy = isBusy(floor);
    if (!fromBacklog && (job.toChat || host.latestAnswerId() !== job.answerId)) {
      this.drop(item);
      this.defer(item, 'topic_changed');
      this.trySpeak();
      return;
    }
    if (!item.raised && item.readyAt - job.questionEndedAt > settings.slowGiveUpMs)
      this.raiseHand(item, 'result_too_late');
    if (item.raised) {
      if (now - (item.raisedAt as number) > settings.raiseExpireMs) {
        this.drop(item);
        host.giveUp(item, 'never_got_a_gap');
        this.trySpeak();
        return;
      }
      if (fromBacklog && host.isSlowRunning(host.latestAnswerId())) {
        wait();
        return;
      }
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
    const answerEnd = turn.timing?.endedAt ?? turn.timing?.interruptedAt;
    let late: boolean;
    if (job.deep) {
      const answerWindowOver = answerEnd == null ? Boolean(turn.done) : now - answerEnd > settings.slowAfterAnswerMs;
      late = now - job.questionEndedAt > settings.slowDeepWindowMs && answerWindowOver;
    } else if (answerEnd != null) late = now - answerEnd > settings.slowAfterAnswerMs;
    else late = Boolean(turn.done) && now - job.questionEndedAt > settings.slowSpeakWindowMs;
    if (late || floor.floorTakenAt >= answeredAt) {
      this.raiseHand(item, late ? 'too_late' : 'floor_taken');
      wait();
      return;
    }
    const quiet = turn.fastFailed || now - floor.lastVoiceAt >= settings.slowQuietMs;
    if (busy || !quiet) {
      wait();
      return;
    }
    const current = floor.turn;
    const latest =
      job.interjection ||
      Boolean(current && (current.id === job.answerId || (current.filler && current.parentId === job.answerId)));
    let prefix = '';
    if (!latest && item.topic) prefix = '关于刚才「' + item.topic + '」，';
    host.speak(item, { prefix, via: 'after_answer' });
  }

  defer(item: QueuedItem, reason: string): void {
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

  raiseHand(item: QueuedItem, reason: string): void {
    if (this.#settings.waitForSpeechGap || item.raised) return;
    item.raised = true;
    item.raisedAt = this.#host.clock();
    this.#host.emit('slow.hand_raised', { answerId: item.job.answerId, reason });
    this.#showHand(item);
  }

  syncHand(): void {
    const host = this.#host;
    const latest = host.latestAnswerId();
    const newer = (i: QueuedItem) => {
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

  raisedItem(): QueuedItem | null {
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

  #trySpeechGap(item: QueuedItem, fromBacklog: boolean): void {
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

  #showHand(item: QueuedItem): void {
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

  #othersSpoke(item: QueuedItem): boolean {
    const job = item.job;
    const turn = job.turn as QueuedTurn;
    const answeredAt = turn.timing?.endedAt ?? turn.timing?.interruptedAt ?? job.questionEndedAt;
    return this.#host.floor().floorTakenAt >= answeredAt;
  }

  #returnPrefix(item: QueuedItem): string {
    return this.#othersSpoke(item) && item.topic ? '关于刚才的「' + item.topic + '」，' : '';
  }
}
