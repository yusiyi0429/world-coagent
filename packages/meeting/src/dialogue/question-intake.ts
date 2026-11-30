import { fillerOnly } from '../barge-in.mjs';
import type { AudioCapture, AudioSink } from './audio-capture.ts';
import type { Prefetch } from './prefetch.ts';

type Timer = unknown;

type Board = Record<string, unknown>;

type Realtime = AudioSink & { ready?: boolean };

export type WakeMode = 'voice' | 'ptt';

export type IntakeTurn = { kind: string; done?: boolean; callHold?: unknown };

export type ContextEntry = { text?: unknown; startMs: number; final?: boolean };

type AsrResult = { results?: { text?: string }[] };

type PendingQuestion = { text: string; started: boolean };

export type QuestionIntakeSettings = {
  wakeNames: string[];
  wakeMode: string;
  followUpMs: number;
  continuationGraceMs: number;
  incompleteWaitMs: number;
  pttTailMs: number;
  pttEndWaitMs: number;
  pttRejoinMs: number;
};

export type QuestionIntakeHost = {
  clock: () => number;
  emit: (type: string, payload: Record<string, unknown>) => void;
  showBoard: (patch: Board) => void;
  setTimeout: (callback: () => void, delayMs: number) => Timer;
  clearTimeout: (timer: Timer) => void;
  isRunning: () => boolean;
  connect: () => Promise<unknown>;
  realtime: () => Realtime | null;
  floor: () => { speaking: boolean; turn: IntakeTurn | null };
  countWake: () => void;
  syncBarge: () => void;
  supersede: (reason: string) => void;
  holdCalledBeforeAudio: () => boolean;
  resumeCalledTurn: () => void;
  ask: (question: string, options: { byButton: boolean; releasedAt: number | null }) => void;
  speakFallback: (text: string) => void;
  capture: AudioCapture;
  prefetch: Prefetch;
  raisedItem: () => unknown;
  speakRaised: () => unknown;
};

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const defaultWakeNames = [
  'Nexus',
  'Nex us',
  '奈克瑟斯',
  '奈克斯',
  '内克萨斯',
  '内克瑟斯',
  '奈克萨斯',
  '内克斯',
  '耐克瑟斯',
  '耐克斯',
];
// Mic-check talk before the real question ("开了吗？能说了，可以说了"), dropped before judging the question (replay C25).
const micCheck =
  /(?:^|[，,。？?！!\s])(?:喂+|开了吗|开了没|能说了吗?|可以说了吗?|听得到吗|听得见吗|能听到吗|能听见吗|试一下|测试一下|有声音吗)(?=[，,。？?！!\s]|$)/gu;
const fillers = /^[呃嗯啊哦额唉哎诶,，。\s]+|[呃嗯啊哦额,，。\s]+$/gu;
// Calling on Nexus to speak (its hand is up): "你说", "请讲", "说说看".
const callOn = /^(?:你说|你来说|说吧|说说|说说看|请讲|请说|你讲|讲吧|你讲讲)(?:吧|啊|一下)?$/u;

// Only used with a queued raised hand and an explicitly captured question.
// Repeated invitations and embedded vocatives are turn-taking, not new topics.
export function handInvitation(
  text: unknown,
  { wake = new RegExp(defaultWakeNames.map(escape).join('|'), 'i') } = {},
): boolean {
  const normalized = String(text || '')
    .normalize('NFKC')
    .replace(new RegExp(wake.source, 'giu'), '')
    .replace(/\b(?:next|nexxus)\b/giu, '');
  const value = normalized.replace(/[\s\p{P}]/gu, '').replace(/^(?:好的|好|那个|那么|嗯|啊|那|来)+/u, '');
  if (!value || value.length > 60) return false;
  // Compose complete invitations without allowing a business clause to disappear.
  const clauses = normalized
    .split(/[，,。?？!！;；：:]/u)
    .map((s) => s.trim())
    .filter((s) => s && !fillerOnly.test(s));
  if (clauses.length > 1 && clauses.length <= 6 && clauses.every((s) => handInvitation(s, { wake }))) return true;
  if (
    callOn.test(value) ||
    /^(?:(?:请)?(?:你|您)?(?:来)?(?:继续|接着)?(?:说说看|说说|讲讲|说|讲|补充)(?:一下|说|讲|吧|啊|呀|呗)?){1,5}$/u.test(
      value,
    )
  )
    return true;
  if (
    /^(?:请|麻烦)?(?:你|您)?(?:先|继续|接着|来)?(?:说说|讲讲|说|讲|补充)(?:一下|完|下去)?(?:你的想法|刚才的内容|刚才想说的)?(?:吧|啊|呀|呗)?$/u.test(
      value,
    )
  )
    return true;
  if (/^(?:请)?(?:你|您)?(?:先)?(?:继续|接着)(?:刚才的)?(?:说|讲)(?:完|下去|一下)?(?:吧|啊|呀)?$/u.test(value))
    return true;
  const body = value.replace(
    /^(?:(?:我)?看(?:到|见)?(?:你|您)|(?:你|您)?(?:刚才|刚刚)?)(?:刚才|刚刚)?举手了?[，,]?/u,
    '',
  );
  return (
    /^(?:你|您)?(?:刚才|刚刚|现在)?(?:举手了?)?(?:是)?(?:想|要|准备|打算)(?:说|讲|补充)(?:点|些|一下)?(?:什么|啥)(?:内容|事情|意见|想法)?(?:来着|的|吗|呢|啊|呀|吧)*$/u.test(
      body,
    ) ||
    /^(?:你|您)?(?:刚才|刚刚|现在)?(?:有)?(?:什么|啥)(?:想|要)?(?:说|讲|补充)(?:的|内容|意见)?(?:吗|呢|啊|呀)*$/u.test(
      body,
    ) ||
    /^(?:你|您)?(?:刚才|刚刚)?(?:举手)(?:是)?(?:想)?(?:干嘛|干什么|为什么|为啥)(?:呢|啊|呀|吗)*$/u.test(body)
  );
}

export function looksIncomplete(body: unknown): boolean {
  const b = String(body).replace(/[\s\p{P}]+$/u, '');
  if (b.length < 2) return true;
  if (
    /(把|将|帮我|给我|关于|对于|针对|还有|然后|而且|因为|所以|如果|假如|就是|就是说|也就是|那个|这个|以及|和|跟|的|是|或者|比如|觉得|认为|想问|问一下|看看|我想|请你|你说|还是|是不是|有没有|怎么)$/.test(
      b,
    )
  )
    return true;
  return (
    /[把将][^，,。？?]*$/.test(b) &&
    !/[把将][^，,。？?]*(整理|总结|说|讲|发|做|列|改|写|告诉|解释|分析|算|画|放|给|拆|排|比较|对比|翻译|念|查)/.test(b)
  );
}

// A mic check followed by half a sentence is not a question: Nexus stays quiet and keeps listening.
export function micCheckFragment(body: unknown): boolean {
  if (!String(body).match(micCheck)) return false;
  const rest = String(body).replace(micCheck, ' ').replace(fillers, '').trim();
  // Only a mic check ("听得到吗") stays a bare call: Nexus answers "在，你说".
  if (!rest) return false;
  return (
    looksIncomplete(rest) ||
    rest.replace(/[\s\p{P}]/gu, '').length < 6 ||
    /(但是|不过|可是|那么?|就|你|我|现在|然后|这个|那个)$/u.test(rest.replace(/[\s\p{P}]+$/u, ''))
  );
}

export class QuestionIntake {
  readonly wake: RegExp;
  wakeMode: WakeMode;
  feeding = false;
  heard = false;
  pttHeld = false;
  pttWindow = false;
  graceUntil = 0;
  wakeAt: number | null = null;
  asrInfoAt: number | null = null;
  questionId: string | null = null;
  #leadingName: RegExp;
  #captureToken: symbol | null = null;
  #liveQuestion = '';
  #followTimer: Timer = null;
  #pttTimer: Timer = null;
  #pttStart: (() => void) | null = null;
  #pttUpAt: number | null = null;
  #pttCutAt: number | null = null;
  #pendingQuestion: PendingQuestion | null = null;
  #pendingTimer: Timer = null;
  #continuationPrefix: string | null = null;
  #mergeCount = 0;
  #graceTimer: Timer = null;
  #heardSinceEnd = false;
  #lastWakeStart = -Infinity;
  #settings: QuestionIntakeSettings;
  #host: QuestionIntakeHost;

  constructor(settings: QuestionIntakeSettings, host: QuestionIntakeHost) {
    this.#settings = settings;
    this.#host = host;
    this.wakeMode = settings.wakeMode === 'ptt' ? 'ptt' : 'voice';
    this.wake = new RegExp('(?:' + settings.wakeNames.map(escape).join('|') + ')', 'i');
    // The realtime model's own ASR often hears the name as Access/Excess; strip those too.
    this.#leadingName = new RegExp(
      '^[\\s\\p{P}]*(?:' +
        [...settings.wakeNames, 'Access', 'Excess', 'Next is', 'Nexxus'].map(escape).join('|') +
        ')[\\s\\p{P}]*',
      'iu',
    );
  }

  reset(): void {
    this.#lastWakeStart = -Infinity;
  }

  // Wake mode 'ptt': only a held button (keyboard mic) sends speech to Nexus. The name, the
  // follow-up window and the after-wake window are all off; Nexus keeps listening for context.
  // Release ends the question at once: after a short tail (the meeting audio arrives late) the
  // model is fed silence so its end-of-speech fires, and the answer starts without a grace wait.
  setWakeMode(mode: string): WakeMode {
    const next = mode === 'ptt' ? 'ptt' : 'voice';
    if (next === this.wakeMode) return this.wakeMode;
    this.wakeMode = next;
    this.pttHeld = false;
    this.#pttCutAt = null;
    this.#host.clearTimeout(this.#pttTimer);
    if (next === 'ptt' && this.feeding) this.closeWindow('mode_changed');
    this.#host.emit('wake_mode', { mode: next });
    return next;
  }

  byButton(): boolean {
    return this.wakeMode === 'ptt' || Boolean(this.pttWindow);
  }

  pttDown(): boolean {
    const host = this.#host;
    // The button works at any time, also while calling the name works (user's choice 2026-10-21).
    if (this.pttHeld) return false;
    const now = host.clock();
    // A release followed within pttRejoinMs by a press is the key bouncing while held (CEO meeting
    // 2026-10-22: 20+ "up, 3 ms, down" pairs cut a 33 s question to its last half sentence): keep going.
    if (this.pttWindow && this.feeding && now - (this.#pttUpAt ?? -Infinity) < this.#settings.pttRejoinMs) {
      this.pttHeld = true;
      this.#pttCutAt = null;
      host.clearTimeout(this.#pttTimer);
      host.showBoard({ phase: 'hearing', label: '可以说了' });
      host.emit('ptt.rejoined', { gapMs: now - (this.#pttUpAt as number) });
      return true;
    }
    this.pttHeld = true;
    this.#pttCutAt = null;
    host.clearTimeout(this.#pttTimer);
    // Pressing while Nexus talks is an interruption: stop and listen.
    if (!host.holdCalledBeforeAudio()) {
      const { speaking, turn } = host.floor();
      if (speaking || (turn && !turn.done)) host.supersede('interrupted_by_ptt');
    }
    this.#pendingQuestion = null;
    this.#continuationPrefix = null;
    this.#mergeCount = 0;
    host.clearTimeout(this.#pendingTimer);
    host.clearTimeout(this.#graceTimer);
    if (this.feeding) this.closeWindow('ptt_restart');
    host.countWake();
    this.wakeAt = now;
    this.#lastWakeStart = now;
    host.showBoard({ clearAnswer: true, phase: 'hearing', label: '可以说了' });
    host.emit('ptt.down', {});
    this.pttWindow = true;
    this.openWindow(now, 'ptt');
    return true;
  }

  pttUp(): boolean {
    const host = this.#host;
    if (!this.pttHeld) return false;
    this.pttHeld = false;
    const now = host.clock();
    this.#pttCutAt = now + this.#settings.pttTailMs;
    this.#pttUpAt = now;
    host.showBoard({ phase: 'thinking', label: '正在思考' });
    host.emit('ptt.up', { heldMs: now - (this.wakeAt || now) });
    host.clearTimeout(this.#pttTimer);
    this.#pttTimer = host.setTimeout(() => this.#pttFinish(), this.#settings.pttTailMs + this.#settings.pttEndWaitMs);
    // A question already judged complete while the button was held starts once the tail is in.
    host.setTimeout(() => {
      if (
        this.#pttUpAt === now &&
        this.#pttCutAt !== null &&
        !this.pttHeld &&
        this.#pendingQuestion &&
        !this.#heardSinceEnd
      )
        this.#pttStart?.();
    }, this.#settings.pttTailMs);
    return true;
  }

  discard(reason: string): void {
    this.pttHeld = false;
    this.#pttCutAt = null;
    this.#pttStart = null;
    this.#pendingQuestion = null;
    this.#continuationPrefix = null;
    this.#mergeCount = 0;
    this.graceUntil = 0;
    for (const timer of [this.#pttTimer, this.#pendingTimer, this.#graceTimer]) {
      this.#host.clearTimeout(timer);
    }
    this.#host.prefetch.abort();
    if (this.feeding) this.closeWindow(reason);
  }

  hearAudio(pcm: Buffer, at: number): void {
    this.#host.capture.push(pcm, at);
    if (this.feeding) this.#pump();
  }

  async openWindow(fromMs: number, reason: string): Promise<void> {
    const host = this.#host;
    if (!host.isRunning()) return;
    if (this.feeding) {
      this.#armFollowUp();
      return;
    }
    if (reason !== 'ptt') this.#pttCutAt = null;
    const captureToken = Symbol();
    this.#captureToken = captureToken;
    this.feeding = true;
    host.capture.startFeed(fromMs);
    this.heard = false;
    this.#liveQuestion = '';
    host.syncBarge();
    this.#armFollowUp();
    host.emit('window.opened', { reason });
    if (reason === 'wake') host.showBoard({ phase: 'hearing', label: '在听，请说' });
    try {
      await host.connect();
      if (this.#captureToken === captureToken) this.#pump();
    } catch {
      if (this.#captureToken !== captureToken) return;
      this.closeWindow('realtime_unavailable');
      host.speakFallback('语音通道暂时没接上，请稍后再试。');
    }
  }

  closeWindow(reason: string): void {
    const host = this.#host;
    // The button's cut-off (silence after release) belongs to that question only: never to the next window.
    if (!this.feeding) return;
    this.#captureToken = null;
    this.feeding = false;
    this.pttWindow = false;
    this.#pttCutAt = null;
    host.clearTimeout(this.#followTimer);
    host.syncBarge();
    host.emit('window.closed', { reason });
    if (reason === 'realtime_unavailable' || reason === 'audio_failed') {
      this.pttHeld = false;
      host.clearTimeout(this.#pttTimer);
      host.showBoard({ clearAnswer: true, phase: 'error', label: '语音暂未接通' });
    } else if (['no_question', 'ptt_no_speech', 'ptt_unfinished'].includes(reason) && !host.floor().speaking) {
      host.showBoard({ clearAnswer: true, phase: 'listening', label: '继续听会' });
    }
  }

  // Context transcripts (continuous Volcano ASR of the whole meeting) drive wake-up.
  // Calling Nexus = the name leads the utterance (after fillers) or closes it ("你怎么看，Nexus？").
  // Talking about Nexus ("比如说 Nexus 会……") is not a call.
  // Only fillers, greetings or "我想问一下" may precede a leading name: "我把 Nexus 拉进来" is a description.
  // A trailing name counts only on a finished utterance whose body reads as a question or request,
  // because a streaming partial ("我把 Nexus…") momentarily ends with the name.
  addressed(text: string, { final = true } = {}): boolean {
    const m = String(text).match(this.wake);
    if (!m) return false;
    const before = text.slice(0, m.index),
      lead = before
        .replace(/[\s\p{P}]/gu, '')
        .replace(
          /^(?:那个|那|嗯|呃|哎|诶|欸|好的|好|对|然后|来|喂|hi|hey|hello|哈喽|你好|嗨|请问|请|(?:我)?(?:想|要)?(?:问一下|问问|问下|请教一下|请教))+/iu,
          '',
        );
    const tail = text.slice((m.index as number) + m[0].length).replace(/[\s\p{P}]/gu, '');
    if (lead.length === 0) return true;
    if (!final) return false;
    // A trailing name is a call unless the words right before it make it an object of description.
    const described =
      /(叫|叫它|叫他|叫她|叫做|叫作|名叫|就是|是|拉|拉进来|把|给|跟|和|与|让|找|邀请|加|用|到了|提到|说到|讲到|关于|对于|这个|那个|的)$/u.test(
        before.replace(/[\s\p{P}]+$/gu, ''),
      );
    return !described && (tail.length === 0 || /^(你|您)$/u.test(tail));
  }

  hearCall(entry: ContextEntry): void {
    const host = this.#host;
    // Only in the explicit push-to-talk mode is the name off. While a question asked with the button is
    // open, what is said belongs to that question, not to a new call.
    if (this.wakeMode === 'ptt' && !this.feeding) return;
    if (this.wakeMode === 'ptt' || (this.pttWindow && this.feeding)) return;
    const text = String(entry.text || '');
    if (!this.wake.test(text) || !this.addressed(text, { final: entry.final !== false })) return;
    const { speaking, turn } = host.floor();
    if (speaking || (turn && !turn.done)) {
      // Calling the name while Nexus talks is an explicit interruption: stop and listen.
      // Ordinary talk without the name never interrupts.
      if (speaking && !this.feeding && entry.startMs > this.#lastWakeStart && turn?.kind !== 'wake') {
        this.#lastWakeStart = entry.startMs;
        host.countWake();
        this.wakeAt = host.clock();
        host.supersede('interrupted_by_name');
        this.openWindow(entry.startMs, 'wake_interrupt');
      }
      return;
    }
    if (this.feeding || entry.startMs <= this.#lastWakeStart) return;
    this.#lastWakeStart = entry.startMs;
    host.countWake();
    this.wakeAt = host.clock();
    this.openWindow(entry.startMs, 'wake');
  }

  // ---------- question capture (model side) ----------
  onAsrInfo(p: { question_id?: string } = {}): void {
    const host = this.#host;
    if (!this.feeding) return;
    this.heard = true;
    this.#heardSinceEnd = true;
    host.clearTimeout(this.#followTimer);
    this.asrInfoAt = host.clock();
    this.questionId = p.question_id || null;
    // The asker kept talking right after the model judged the question over:
    // drop the half-question answer and merge both parts into one question.
    const pending = this.#pendingQuestion;
    // At most two continuations: a long monologue is not one question.
    if (
      pending &&
      ((this.byButton() && this.pttHeld) ||
        (host.clock() <= this.graceUntil && (this.#mergeCount || 0) < 2 && pending.text.length < 200))
    ) {
      this.#pendingQuestion = null;
      host.clearTimeout(this.#pendingTimer);
      this.#continuationPrefix = pending.text;
      if (pending.started) host.supersede('question_continued');
    } else {
      const { speaking, turn } = host.floor();
      if (speaking && turn?.kind === 'wake') host.supersede('question_during_ack');
    }
  }

  onAsr(p: AsrResult): void {
    if (!this.feeding) return;
    const text = (p.results || [])
      .map((r) => r.text || '')
      .join('')
      .trim();
    if (!text) return;
    this.#liveQuestion = text;
    if (this.byButton() && !this.pttHeld) this.#host.showBoard({ question: text });
    else this.#host.showBoard({ phase: 'hearing', label: this.byButton() ? '可以说了' : '在听', question: text });
    // Speculative retrieval while the person is still talking.
    this.#host.prefetch.schedule(text);
  }

  stripWake(text: unknown): string {
    return String(text).replace(this.#leadingName, '').trim();
  }

  onAsrEnded(): void {
    const host = this.#host;
    const settings = this.#settings;
    if (!this.feeding) return;
    const text = this.#liveQuestion.trim();
    this.#liveQuestion = '';
    this.heard = false;
    if (!text) return;
    this.#mergeCount = this.#continuationPrefix ? (this.#mergeCount || 0) + 1 : 0;
    const question = this.#continuationPrefix ? this.#continuationPrefix + ' ' + this.stripWake(text) : text;
    this.#continuationPrefix = null;
    // Keep listening briefly: a pause is not always the end of the question.
    const pending: PendingQuestion = { text: question, started: false };
    this.#pendingQuestion = pending;
    this.#heardSinceEnd = false;
    const canContinue = this.#mergeCount < 2 && question.length < 200;
    this.graceUntil = host.clock() + (canContinue ? settings.continuationGraceMs : 0);
    host.clearTimeout(this.#graceTimer);
    this.#graceTimer = host.setTimeout(() => {
      if (this.#pendingQuestion === pending && pending.started) this.#pendingQuestion = null;
      const { speaking, turn } = host.floor();
      if (this.feeding && !this.#heardSinceEnd && (speaking || (turn && !turn.done)) && turn?.kind !== 'wake')
        this.closeWindow('question_end');
    }, settings.continuationGraceMs);
    const byButton = this.byButton();
    const start = (releasedAt: number | null = null) => {
      if (this.#pendingQuestion !== pending && !pending.started && this.#pendingQuestion !== null) return;
      pending.started = true;
      host.ask(question, { byButton, releasedAt });
    };
    if (byButton) {
      // The button, not a pause, ends the question: wait while it is held, start right after release.
      host.clearTimeout(this.#graceTimer);
      this.#pttStart = () => {
        if (this.#pendingQuestion !== pending) return;
        const releasedAt = this.#pttUpAt;
        this.#pendingQuestion = null;
        this.#pttStart = null;
        this.graceUntil = 0;
        host.clearTimeout(this.#pttTimer);
        this.closeWindow('ptt_released');
        start(releasedAt);
      };
      if (!this.pttHeld && this.#pttCutAt != null && host.clock() >= this.#pttCutAt) this.#pttStart();
      else host.emit('question.waiting_release', { question });
      return;
    }
    if (
      looksIncomplete(this.stripWake(question)) &&
      this.stripWake(question) &&
      canContinue &&
      !callOn.test(this.stripWake(question).replace(/[\s\p{P}]+/gu, '')) &&
      !(host.raisedItem() && handInvitation(question, { wake: this.wake }))
    ) {
      // An unfinished sentence ("那你觉得……") gets a longer wait; people pause to think.
      host.emit('question.waiting_continuation', { question });
      this.graceUntil = host.clock() + settings.incompleteWaitMs;
      this.#pendingTimer = host.setTimeout(() => {
        if (this.#pendingQuestion === pending) {
          this.#pendingQuestion = null;
          start();
        }
      }, settings.incompleteWaitMs);
    } else start();
  }

  #pttFinish(): void {
    const host = this.#host;
    if (this.pttHeld || !this.feeding) return;
    if (this.#pendingQuestion && this.#pttStart) {
      this.#pttStart();
      return;
    }
    const { turn } = host.floor();
    if (turn?.callHold) {
      this.closeWindow(this.heard ? 'ptt_unfinished' : 'ptt_no_speech');
      if (this.heard) host.supersede('ptt_unfinished');
      else host.resumeCalledTurn();
      return;
    }
    if (!turn || turn.done) {
      const empty = !this.heard;
      this.closeWindow(empty ? 'ptt_no_speech' : 'ptt_unfinished');
      if (empty) host.speakRaised();
    }
  }

  #pump(): void {
    const rt = this.#host.realtime();
    if (!rt?.ready) return;
    try {
      this.#host.capture.feed(rt, this.#pttCutAt);
    } catch (error) {
      this.#host.emit('realtime.audio_failed', { code: (error as { code?: string }).code || 'REALTIME_AUDIO_FAILED' });
      this.closeWindow('audio_failed');
    }
  }

  #armFollowUp(): void {
    this.#host.clearTimeout(this.#followTimer);
    if (this.byButton()) return;
    this.#followTimer = this.#host.setTimeout(() => {
      if (this.feeding && !this.heard) this.closeWindow('no_question');
    }, this.#settings.followUpMs);
  }
}
