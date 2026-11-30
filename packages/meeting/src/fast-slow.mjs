import { beijingPeriod, requestedPeriod } from '@nexus/session/meeting-period.mjs';
import { checkedAnswerEvidence } from './answer-evidence.mjs';
import { randomUUID, createHash } from 'node:crypto';
import {
  buildRagPack,
  recentTranscriptText,
  fromWorld,
  meetingInfoOf,
  silenceNote,
  responsibilityQuotes,
} from './briefing.mjs';
import { briefAgeSec, briefSource } from './standing-brief.mjs';
import { ClientEvent } from './realtime-dialog.mjs';
import { BargeInDetector, heardText } from './barge-in.mjs';
import { correctTerms } from './glossary.mjs';
import { personaPrompt } from './persona.mjs';
import { deepAsk, deepSummary } from './deep-think.mjs';
import { thinkingReceipt, approvedSentence, receiptText } from './fast-readiness.mjs';
import { abortable } from '@nexus/session/abortable.mjs';

// Fast mouth + slow brain.
//
// Fast mouth: the Doubao realtime voice model. It only hears audio after someone
// calls Nexus (a ring buffer replays the start of that utterance), detects the end
// of the question itself, and answers in its own voice from a knowledge pack we
// inject (ChatRAGText). Its own small-talk replies are never played.
//
// Slow brain: GPT reasoning runs beside it for every real question and decides
// by itself whether a deeper supplement is worth saying. When ready, Nexus says
// it in the same voice (ChatTTSText) at the next quiet moment, or posts it to the meeting chat
// when the moment has passed (see the slow brain section for how interruptions are handled).
//
// Barge-in: while Nexus speaks, a voice activity detector on the meeting mix halves
// Nexus's volume as soon as someone starts talking. It stops only when that person has
// talked for 1.5 s and the meeting transcription heard at least 4 real characters (not
// "嗯/对/好"): noise, coughs and backchannels just get the volume back. Voice that starts in
// Nexus's first second is not barge-in. Calling the name, "停", the button and the stop key
// still work as before. An interrupted answer is recorded as only what was heard.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
// Backchannels and fillers never count as taking the floor.
const fillerOnly =
  /^(?:嗯|恩|呃|额|啊|哦|噢|喔|唔|诶|欸|哎|对|是|好|行|嗯哼|好的|是的|对的|没错|可以|ok|okay|yes|yeah)+$/iu;
// Characters of real speech in a transcript: CJK characters plus Latin words, fillers ignored.
export function spokenChars(text) {
  const t = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!t || fillerOnly.test(t)) return 0;
  return (t.match(/\p{Script=Han}/gu) || []).length + (String(text).match(/[A-Za-z0-9]+/g) || []).length;
}
const pauseSpeechOnly = /^(?:先别说|先不说|先不讲|别说了|停|停一下|停下|先停|可以了|好了好了?|stop)(?:吧|啊|哈)?$/iu;
const deliveryHistoryLimit = 600;
const resumePreviousOnly = /^(?:请)?(?:你|您)?(?:继续|接着)(?:说|讲|回答)?(?:吧|啊|一下)?$/u;
// A whole question that only withdraws ("算了", "不用了") is a stop, not a question.
// The room asks Nexus to hold back what it was about to add (replay C10).
// Only phrases that clearly tell Nexus to hold it (user 10-26): "等一下/等等/稍等" are everyday talk between people.
const holdBackWords = /^(?:先不展开|不用展开|别展开|先不说|先别说|先不讲|别说了|不用说了|这题算了)(?:吧|啊|哈)?$/u;
// Mic-check talk before the real question ("开了吗？能说了，可以说了"), dropped before judging the question (replay C25).
const micCheck =
  /(?:^|[，,。？?！!\s])(?:喂+|开了吗|开了没|能说了吗?|可以说了吗?|听得到吗|听得见吗|能听到吗|能听见吗|试一下|测试一下|有声音吗)(?=[，,。？?！!\s]|$)/gu;
const fillers = /^[呃嗯啊哦额唉哎诶,，。\s]+|[呃嗯啊哦额,，。\s]+$/gu;
// Calling on Nexus to speak (its hand is up): "你说", "请讲", "说说看".
const callOn = /^(?:你说|你来说|说吧|说说|说说看|请讲|请说|你讲|讲吧|你讲讲)(?:吧|啊|一下)?$/u;
// Only used with a queued raised hand and an explicitly captured question.
// Repeated invitations and embedded vocatives are turn-taking, not new topics.
export function handInvitation(text, { wake = new RegExp(defaultWakeNames.map(escape).join('|'), 'i') } = {}) {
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
const withdrawOnly = /^(?:(?:这|本)(?:一)?题(?:就)?算了|取消(?:这|本)(?:一)?题|算了|不用了|不用说了)(?:吧|啊|哈)?$/iu;
// Which questions the fast mouth answers in full, and which it leaves to the slow brain after one sentence.
// Turned around on 10/22 pm (CEO/HR meetings: "快嘴说的比较浅，没有什么观点"): only a clear fact lookup gets the
// full fast answer; everything else counts as analysis — one judging sentence, then the slow brain goes deeper.
export const analysisQuestion =
  /取舍|优先|先投|该不该|要不要|应不应该|怎么看|怎么办|比较|对比|哪个更|哪个先|风险|建议|为什么|原因|判断|策略|方案|利弊|值不值|看法|观点|想法|分析|思考|深度|深入|展开|关注|注意|怎么样更好|怎么做|怎么改|怎么推|如何|结论|底层|本质|核心|问题在哪|卡在哪|下一步|决策|决定|评价|意见/u;
export const factQuestion =
  /谁负责|谁在跟|谁牵头|负责人是|DRI是|哪天|几号|几月|什么时候|截止|日期|多少|几个|几条|目标是什么|进展到哪|进展怎么样|现在什么状态|状态是|是什么|叫什么|有哪些|列一下|列出|刚才说了什么|定了什么/u;
export const deepQuestion = (q) => analysisQuestion.test(q) || !factQuestion.test(q);
// Numbers, dates, percentages in a spoken answer ("30 万", "10 月 25 号", "三人").
const unbackedFigures = /\d|[两三四五六七八九十百千万]+\s*(?:人|项|条|周|天|月|号|日|万|亿|倍|成)/u;
// Someone saying this many real characters (not to Nexus) after its answer has taken the floor;
// "嗯" "对" "好的好的" (4 or fewer) never do (handoff design 10/22).
const floorChars = 5;
// Cut a supplement to max characters at the last sentence end (else a comma) that fits.
export function fitSpeech(text, max) {
  const t = String(text || '');
  if (t.length <= max) return { text: t, rest: '' };
  const head = t.slice(0, max),
    end = Math.max(...['。', '！', '？', '!', '?', '；'].map((c) => head.lastIndexOf(c)));
  const at = end >= max * 0.4 ? end + 1 : Math.max(head.lastIndexOf('，'), head.lastIndexOf(',')) + 1 || max;
  const kept = t.slice(0, at).replace(/[，,]$/, '。');
  return { text: kept, rest: t.slice(at).trim() };
}
// The full written version of a thought for the chat.
// Only a real written version counts; without one (e.g. a clarifying question) nothing is posted (replay C09).
const fullVersion = (speech, chat) => String(chat || '').trim();
// Leaving the meeting: what was never fully said goes in whole — the spoken text in front when the chat does not
// already carry it (10-28: leaving mid-summary posted 76 characters and the summary was lost).
const wholeVersion = (speech, chat) => {
  const c = String(chat || '').trim(),
    sp = String(speech || '').trim();
  return !sp || bigramOverlap(sp, c) >= 0.6 ? c : c ? sp + '\n\n' + c : sp;
};
// A spoken correction always leads its chat message, word for word (replay C12-3 r54: it was dropped as "already in the detail").
const correctionVersion = (speech, chat) => {
  const c = String(chat || '').trim(),
    sp = String(speech || '').trim();
  return [sp, c].filter(Boolean).join('\n\n');
};
export const listingQuestion = (q) =>
  /有哪些|有几个|几个|多少个|多少条|列一下|列出|都有谁|清单|全部的?/.test(String(q || ''));
export const noteRequest = (q) => /记(?:一下|下来|个|一个|上)|作为(?:一个)?需求|帮我记/.test(String(q || ''));
export const summaryRequest = (q) =>
  /(?:总结|归纳|梳理|汇总)(?:一下)?(?:这场|今天|整场|会上|刚才|我们|我|所有)|(?:总结|归纳|梳理|汇总).{0,12}(?:今天|这场|整场|本次).{0,6}(?:会|讨论)|(?:所有|全部)(?:提出来的|提过的|说过的)?问题/.test(
    String(q || ''),
  ) ||
  (/会议|会上|这场|本场|整场|前半段|后半段/u.test(String(q || '')) &&
    /(?:总结|归纳|梳理|汇总)(?:一下|下)/u.test(String(q || '')));
// Share of the shorter text's character pairs found in the other (are two transcripts the same sentence?).
const bigramOverlap = (a, b) => {
  const g = (t) => {
    const x = String(t).replace(/[\s\p{P}]/gu, '');
    const out = new Set();
    for (let i = 0; i < x.length - 1; i++) out.add(x.slice(i, i + 2));
    return out;
  };
  const A = g(a),
    B = g(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  const [small, big] = A.size < B.size ? [A, B] : [B, A];
  for (const k of small) if (big.has(k)) hit++;
  return hit / small.size;
};
// For the slow brain and the earlier summary: where Feishu's caption and the streaming text disagree on the same
// stretch, the caption's words (later, but right about names; 10-26). Live decisions keep the streaming text.
export const preferCaptions = (entries) =>
  (entries || []).map((e) =>
    e.payload?.calibration === 'conflict' && e.payload.nativeText
      ? { ...e, payload: { ...e.payload, text: e.payload.nativeText } }
      : e,
  );
export const relay = (text) => '请逐字说出下面这段话，不加开场白、不加结尾、不改写：' + text;
// Heard text of an interrupted answer stays relevant for a follow-up this long.
const heardTtlMs = 120000;
const rms = (pcm) => {
  let sum = 0;
  const n = Math.floor(pcm.length / 2);
  for (let i = 0; i < n * 2; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return n ? Math.sqrt(sum / n) : 0;
};

export function sessionConfig({
  speaker = 'zh_female_vv_jupiter_bigtts',
  model = '1.2.1.1',
  systemRole,
  speakingStyle,
  endSilenceMs = 1200,
  hotwords = [
    'Nexus',
    '奈克瑟斯',
    'ENO',
    'TKOS',
    'TokenHub',
    'Token Ops',
    'Method',
    'Agents',
    'Co-Agent',
    'Mission',
    'DRI',
    '灯塔',
    '示例客户',
    '词元云集',
    '词元',
  ],
} = {}) {
  return {
    asr: {
      extra: {
        end_smooth_window_ms: endSilenceMs,
        enable_custom_vad: true,
        enable_asr_twopass: true,
        context: { hotwords: hotwords.map((word) => ({ word })) },
      },
    },
    tts: { speaker, audio_config: { channel: 1, format: 'pcm_s16le', sample_rate: 24000 }, extra: {} },
    dialog: {
      bot_name: 'Nexus',
      system_role: systemRole,
      speaking_style: speakingStyle,
      extra: { strict_audit: false, input_mod: 'keep_alive', model, enable_loudness_norm: true },
    },
  };
}

// The fast mouth's system role: the persona core plus its own layer (persona/fast.md). fastSystemRole() reads the
// files again, so an edited persona applies from the next realtime connection.
export const fastSystemRole = () => personaPrompt('fast');
export const baseSystemRole = fastSystemRole();
export const baseSpeakingStyle =
  '成熟、沉稳、有分量的男性同事。结论先行，句子短，一句一个意思，有分量不啰嗦，口语化，不念稿，不刻意热情。';

import { selectDialogue, sourceReferences } from './model-dialogue.mjs';

export class FastSlowAgent {
  constructor({
    deepThink = null,
    redact = (text) => text,
    createRealtime,
    prepareRealtime = null,
    player,
    retrieve,
    transcript,
    companyAvailable = () => true,
    meetingDocuments = () => 0,
    visualGen = null,
    slowBrain = null,
    speakFallback = null,
    renderReceipt = null,
    renderPreparedSpeech = null,
    capturePreparedContext = () => null,
    validatePreparedContext = () => true,
    revalidateSources = null,
    messageWindow = null,
    onEvent = () => {},
    onBoard = () => {},
    onChat = null,
    vad = null,
    clock = Date.now,
    wakeNames = defaultWakeNames,
    voiceThreshold = 140,
    followUpMs = 7000,
    continuationGraceMs = 1500,
    bargeConfirmMs = 1500,
    bargeMinChars = 4,
    bargeGraceMs = 1000,
    bargeMaxDuckMs = 4000,
    bargeGapMs = 600,
    bargeDuckChars = 2,
    sentenceFinishMaxMs = 2000,
    slowSpeakWindowMs = 20000,
    followUpWindowMs = 60000,
    maxSlowRunning = 2,
    interjectionQuietMs = 1500,
    slowAfterAnswerMs = 8000,
    slowDeepWindowMs = 25000,
    knownNames = () => [],
    raiseNotice = false,
    waitForSpeechGap = false,
    waitBeforeReceipt = false,
    slowExtraSources = () => [],
    speechMaxChars = 150,
    summarizeEarlier = null,
    earlierAfterMs = 2400000,
    earlierEveryMs = 300000,
    slowTranscriptChars = 12000,
    raisedQuietMs = 3000,
    slowGiveUpMs = 45000,
    slowPadAfterMs = 6000,
    raiseExpireMs = 90000,
    pttRejoinMs = 600,
    correctionExpireMs = 90000,
    checkAnswer = null,
    selfCheck = null,
    closer = null,
    fastReadiness = null,
    closerTimeoutMs = 12000,
    checkWaitMs = 6000,
    lateSourcesMs = 6000,
    wakeMode = 'voice',
    pttTailMs = 900,
    pttEndWaitMs = 4000,
    incompleteWaitMs = 3000,
    firstAudioTimeoutMs = 9000,
    retrievalTimeoutMs = 1500,
    slowQuietMs = 2000,
    slowMaxWaitMs = 25000,
    prerollMs = 500,
    ringMs = 12000,
    timers = { setTimeout, clearTimeout },
  } = {}) {
    Object.assign(this, {
      deepThink,
      redact,
      knownNames,
      raiseNotice,
      waitForSpeechGap,
      waitBeforeReceipt,
      slowExtraSources,
      speechMaxChars,
      summarizeEarlier,
      earlierAfterMs,
      earlierEveryMs,
      slowTranscriptChars,
      raisedQuietMs,
      slowGiveUpMs,
      slowAfterAnswerMs,
      slowDeepWindowMs,
      slowPadAfterMs,
      raiseExpireMs,
      pttRejoinMs,
      correctionExpireMs,
      checkAnswer,
      selfCheck,
      closer,
      closerTimeoutMs,
      checkWaitMs,
      lateSourcesMs,
      interjectionQuietMs,
      bargeConfirmMs,
      bargeMinChars,
      bargeGraceMs,
      bargeMaxDuckMs,
      bargeGapMs,
      bargeDuckChars,
      sentenceFinishMaxMs,
      slowSpeakWindowMs,
      followUpWindowMs,
      maxSlowRunning,
      onChat,
      wakeMode: wakeMode === 'ptt' ? 'ptt' : 'voice',
      pttTailMs,
      pttEndWaitMs,
      visualGen,
      incompleteWaitMs,
      createRealtime,
      player,
      retrieve,
      transcript,
      companyAvailable,
      meetingDocuments,
      slowBrain,
      speakFallback,
      onEvent,
      onBoard,
      clock,
      voiceThreshold,
      followUpMs,
      continuationGraceMs,
      firstAudioTimeoutMs,
      retrievalTimeoutMs,
      slowQuietMs,
      slowMaxWaitMs,
      prerollMs,
      ringMs,
      timers,
    });
    this.wake = new RegExp('(?:' + wakeNames.map(escape).join('|') + ')', 'i');
    // The realtime model's own ASR often hears the name as Access/Excess; strip those too.
    this.leadingName = new RegExp(
      '^[\\s\\p{P}]*(?:' +
        [...wakeNames, 'Access', 'Excess', 'Next is', 'Nexxus'].map(escape).join('|') +
        ')[\\s\\p{P}]*',
      'iu',
    );
    this.ring = [];
    this.lastSentAt = -Infinity;
    this.feeding = false;
    this.feedFrom = 0;
    this.lastWakeStart = -Infinity;
    this.contextGeneration = 0;
    this.realtimeGeneration = 0;
    this.fastReadiness = fastReadiness;
    this.fastFeedbackMs = 2500;
    this.prepareRealtime = prepareRealtime;
    this.renderReceipt = renderReceipt;
    this.renderPreparedSpeech = renderPreparedSpeech;
    this.capturePreparedContext = capturePreparedContext;
    this.validatePreparedContext = validatePreparedContext;
    this.revalidateSources = revalidateSources;
    this.messageWindow = messageWindow;
    this.lastReceipt = '';
    this.speaking = false;
    this.turn = null;
    this.replies = new Map();
    this.allowedReplies = new Set();
    this.sentenceAllowed = false;
    this.audioChain = Promise.resolve();
    this.voiceProofs = new Map();
    this.guardAudio = null;
    this.rejectedReplies = new Set();
    this.providerReplyRejected = false;
    this.slowQueue = [];
    this.backlog = [];
    this.slowJobs = new Map();
    this.pendingClose = new Set();
    this.overflow = new Map();
    this.latestAnswerId = null;
    this.floorTakenAt = -Infinity;
    this.lastVoiceAt = -Infinity;
    this.briefing = '';
    this.anticipated = [];
    this.rt = null;
    this.running = true;
    this.backoffMs = 1000;
    this.metrics = {
      wakes: 0,
      questions: 0,
      answers: 0,
      slowSpoken: 0,
      slowSkipped: 0,
      failures: 0,
      reconnects: 0,
      ducks: 0,
      bargeIns: 0,
    };
    this.lastHeard = null;
    this.deliveryHistory = [];
    // Standing brief (company ontology digest) and question-end → first-audio times of real answers.
    this.standingBrief = null;
    this.firstAnswerMs = [];
    // earlier 摘要的任务 token：resetEarlier 递增；旧 Promise 完成时复核，防止跨任务污染。
    this.earlier = null;
    this.earlierBusy = false;
    this.earlierCheckAt = 0;
    this.earlierToken = 0;
    // Deep thoughts of this meeting (TKOS Chat), for the report after it.
    this.deepLog = [];
    this.bargeIn = vad ? new BargeInDetector({ vad, onEvent: (type, payload) => this.onBargeIn(type, payload) }) : null;
  }
  get speaking() {
    return this._speaking;
  }
  set speaking(on) {
    this._speaking = Boolean(on);
    this.syncBargeIn();
  }

  // ---------- realtime connection ----------
  async ensure() {
    if (this.rt?.ready) return this.rt;
    if (this.connecting) return this.connecting;
    const generation = this.realtimeGeneration;
    this.connecting = (async () => {
      let rt;
      const preparation = new AbortController();
      this.realtimePreparation = preparation;
      try {
        const prepared = this.prepareRealtime
          ? await this.prepareRealtime({
              briefing: this.briefing,
              scope: this.capturePreparedContext(),
              signal: preparation.signal,
            })
          : {};
        if (generation !== this.realtimeGeneration || !this.running || preparation.signal.aborted) {
          throw Object.assign(Error('Meeting changed'), { code: 'STALE_MEETING' });
        }
        rt = this.createRealtime({ briefing: this.briefing, ...prepared });
        rt.prompt = prepared.prompt ?? null;
        this.bind(rt, generation);
        await rt.open();
        if (generation !== this.realtimeGeneration) {
          await rt.close();
          throw Object.assign(Error('Meeting changed'), { code: 'STALE_MEETING' });
        }
        this.rt = rt;
        this.backoffMs = 1000;
        if (rt.prompt)
          this.emit('realtime.prompt.trace', {
            prompt: rt.prompt,
            systemRole: rt.sessionConfig?.dialog?.system_role ?? prepared.systemRole ?? '',
          });
        this.emit('realtime.connected', { logId: rt.logId || null, ...(rt.prompt ? { prompt: rt.prompt } : {}) });
        return rt;
      } catch (error) {
        if (generation === this.realtimeGeneration)
          this.emit('realtime.connect_failed', {
            code: error.code || 'REALTIME_CONNECT_FAILED',
            message: String(error.message).slice(0, 200),
          });
        rt?.removeAllListeners?.();
        throw error;
      } finally {
        if (this.realtimePreparation === preparation) this.realtimePreparation = null;
        if (generation === this.realtimeGeneration) this.connecting = null;
      }
    })();
    return this.connecting;
  }
  bind(rt, generation = this.realtimeGeneration) {
    const on = (event, listener) =>
      rt.on(event, (...args) => {
        if (generation === this.realtimeGeneration) listener(...args);
      });
    on('asrInfo', (p) => this.onAsrInfo(p));
    on('asr', (p) => this.onAsr(p));
    on('asrEnded', () => this.onAsrEnded());
    on('sentenceStart', (p) => this.onSentenceStart(p));
    on('audio', (buf) => this.onAudio(buf));
    on('ttsEnded', (p) => this.onTtsEnded(p));
    on('chat', (p) => this.onChatResponse(p));
    on('chatEnded', (p) => this.onChatEnded(p));
    on('dialogError', (p) => {
      this.emit('realtime.dialog_error', {
        code: String(p.status_code || ''),
        message: String(p.message || '').slice(0, 200),
      });
      this.failTurn('REALTIME_DIALOG_ERROR');
    });
    on('closed', () => this.onRealtimeClosed(rt));
    on('error', () => {});
  }
  onRealtimeClosed(rt) {
    if (this.rt !== rt && this.rt) return;
    this.rt = null;
    this.emit('realtime.closed', {});
    if (this.speaking || (this.turn && !this.turn.done)) this.failTurn('REALTIME_CLOSED');
    if (!this.running) return;
    this.metrics.reconnects++;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(15000, this.backoffMs * 2);
    const generation = this.realtimeGeneration;
    this.timers.setTimeout(() => {
      if (this.running && !this.rt && generation === this.realtimeGeneration)
        this.ensure().catch(() => {
          if (generation === this.realtimeGeneration) this.onRealtimeClosed(null);
        });
    }, delay);
  }
  // The cheat sheet: given whole to the slow brain, in parts to each fast question. The fast mouth's system
  // setting is the persona alone, so a cheat-sheet refresh no longer rewrites it mid-meeting (doc 10-25).
  setBriefing(briefing) {
    this.briefing = String(briefing || '');
    this.emit('briefing.updated', { chars: this.briefing.length });
  }
  // The brief text itself reaches the persona through setBriefing; this keeps the entries for each answer's pack.
  setStandingBrief(brief) {
    this.standingBrief = brief || null;
    this.emit(
      'briefing.refreshed',
      brief
        ? {
            refreshedAt: new Date(brief.refreshedAt).toISOString(),
            chars: brief.text.length,
            objects: brief.entries.length,
            reason: brief.reason || null,
            discussion: brief.discussion || null,
            mentioned: [...(brief.newlyMentioned || [])].slice(0, 6),
          }
        : { cleared: true },
    );
  }
  setAnticipated(items) {
    this.anticipated = items || [];
    this.emit('briefing.anticipated', {
      count: this.anticipated.length,
      candidates: this.anticipated.map((p) => ({
        question: p.question,
        phase: p.phase || 'legacy',
        priority: p.priority,
        generatedAt: p.generatedAt,
        expiresAt: p.expiresAt,
        triggerIds: p.trigger?.map((e) => e.id) || [],
        evidenceIds: p.evidence?.map((e) => e.id) || [],
        missing: p.missing || [],
      })),
    });
  }
  pushConfig() {
    // UpdateConfig overwrites the full persona; failures only delay it to the next session.
    try {
      if (this.rt?.ready && this.rt.configFor) this.rt.send(ClientEvent.UpdateConfig, this.rt.configFor(this.briefing));
    } catch {}
  }

  // ---------- push to talk ----------
  // Wake mode 'ptt': only a held button (keyboard mic) sends speech to Nexus. The name, the
  // follow-up window and the after-wake window are all off; Nexus keeps listening for context.
  // Release ends the question at once: after a short tail (the meeting audio arrives late) the
  // model is fed silence so its end-of-speech fires, and the answer starts without a grace wait.
  setWakeMode(mode) {
    const next = mode === 'ptt' ? 'ptt' : 'voice';
    if (next === this.wakeMode) return this.wakeMode;
    this.wakeMode = next;
    this.pttHeld = false;
    this.pttCutAt = null;
    this.timers.clearTimeout(this.pttTimer);
    if (next === 'ptt' && this.feeding) this.closeWindow('mode_changed');
    this.emit('wake_mode', { mode: next });
    return next;
  }
  byButton() {
    return this.wakeMode === 'ptt' || Boolean(this.pttWindow);
  }
  pttDown() {
    // The button works at any time, also while calling the name works (user's choice 2026-10-21).
    if (this.pttHeld) return false;
    const now = this.clock();
    // A release followed within pttRejoinMs by a press is the key bouncing while held (CEO meeting
    // 2026-10-22: 20+ "up, 3 ms, down" pairs cut a 33 s question to its last half sentence): keep going.
    if (this.pttWindow && this.feeding && now - (this.pttUpAt ?? -Infinity) < this.pttRejoinMs) {
      this.pttHeld = true;
      this.pttCutAt = null;
      this.timers.clearTimeout(this.pttTimer);
      this.onBoard({ phase: 'hearing', label: '可以说了' });
      this.emit('ptt.rejoined', { gapMs: now - this.pttUpAt });
      return true;
    }
    this.pttHeld = true;
    this.pttCutAt = null;
    this.timers.clearTimeout(this.pttTimer);
    // Pressing while Nexus talks is an interruption: stop and listen.
    if (!this.holdCalledBeforeAudio() && (this.speaking || (this.turn && !this.turn.done)))
      this.supersede('interrupted_by_ptt');
    this.pendingQuestion = null;
    this.continuationPrefix = null;
    this.mergeCount = 0;
    this.timers.clearTimeout(this.pendingTimer);
    this.timers.clearTimeout(this.graceTimer);
    if (this.feeding) this.closeWindow('ptt_restart');
    this.metrics.wakes++;
    this.wakeAt = now;
    this.lastWakeStart = now;
    this.onBoard({ clearAnswer: true, phase: 'hearing', label: '可以说了' });
    this.emit('ptt.down', {});
    this.pttWindow = true;
    this.openWindow(now, 'ptt');
    return true;
  }
  pttUp() {
    if (!this.pttHeld) return false;
    this.pttHeld = false;
    const now = this.clock();
    this.pttCutAt = now + this.pttTailMs;
    this.pttUpAt = now;
    this.onBoard({ phase: 'thinking', label: '正在思考' });
    this.emit('ptt.up', { heldMs: now - (this.wakeAt || now) });
    this.timers.clearTimeout(this.pttTimer);
    this.pttTimer = this.timers.setTimeout(() => this.pttFinish(), this.pttTailMs + this.pttEndWaitMs);
    // A question already judged complete while the button was held starts once the tail is in.
    this.timers.setTimeout(() => {
      if (
        this.pttUpAt === now &&
        this.pttCutAt !== null &&
        !this.pttHeld &&
        this.pendingQuestion &&
        !this.heardSinceEnd
      )
        this.pttStart?.();
    }, this.pttTailMs);
    return true;
  }
  pttFinish() {
    if (this.pttHeld || !this.feeding) return;
    if (this.pendingQuestion && this.pttStart) {
      this.pttStart();
      return;
    }
    if (this.turn?.callHold) {
      this.closeWindow(this.heard ? 'ptt_unfinished' : 'ptt_no_speech');
      if (this.heard) this.supersede('ptt_unfinished');
      else this.resumeCalledTurn();
      return;
    }
    if (!this.turn || this.turn.done) {
      const empty = !this.heard;
      this.closeWindow(empty ? 'ptt_no_speech' : 'ptt_unfinished');
      if (empty) this.speakRaised();
    }
  }
  hush(reason = 'stop_key') {
    const turn = this.turn;
    const answerId = turn?.parentId ?? turn?.id ?? this.slowQueue[0]?.job.answerId ?? this.backlog[0]?.job.answerId;
    const active = Boolean(
      this.speaking ||
        (turn && !turn.done) ||
        this.slowQueue.length ||
        this.backlog.length ||
        this.slowJobs.size ||
        this.feeding,
    );
    const origin = turn?.item?.job.turn ?? turn;
    const question = origin?.body ?? turn?.question;
    if (active && question && this.canUseAnswer(origin, turn?.item?.job.inputSources)) {
      this.lastPaused = { question, origin, sources: turn?.item?.job.inputSources, at: this.clock() };
    }
    this.discardCapture(reason);
    this.timers.clearTimeout(this.firstAudioTimer);
    this.timers.clearTimeout(this.slowTimer);
    if (turn) {
      turn.voicePaused = true;
      if (turn.item?.job.turn) turn.item.job.turn.voicePaused = true;
      if (this.speaking) this.recordHeard(turn, reason);
      turn.preparedController?.abort();
      turn.noticeController?.abort();
      turn.receiptController?.abort();
      if (
        this.speaking ||
        turn.kind !== 'answer' ||
        turn.timing?.ragSentAt ||
        turn.controlledReceipt ||
        turn.controlledPrepared
      ) {
        turn.done = true;
      }
    }
    for (const job of this.slowWork()) {
      if (job.answerId === answerId) job.voicePaused = true;
    }
    this.muted = true;
    this.sentenceAllowed = false;
    this.speaking = false;
    this.dropGuardAudio();
    this.player.abort().catch(() => {});
    this.onBoard({ phase: 'listening', label: '继续听会' });
    if (turn?.item && !turn.item.job.noChat && this.canUseAnswer(turn.item.job.turn, turn.item.job.inputSources)) {
      this.supplementToChat(turn, reason);
    }
    if (turn) this.releaseDeferred(turn);
    this.trySlow();
    return active;
  }
  discardCapture(reason) {
    this.pttHeld = false;
    this.pttCutAt = null;
    this.pttStart = null;
    this.pendingQuestion = null;
    this.continuationPrefix = null;
    this.mergeCount = 0;
    this.graceUntil = 0;
    for (const timer of [this.pttTimer, this.pendingTimer, this.graceTimer, this.prefetchTimer]) {
      this.timers.clearTimeout(timer);
    }
    this.prefetched?.controller?.abort();
    this.prefetched = null;
    if (this.feeding) this.closeWindow(reason);
  }
  // ---------- meeting audio ----------
  pushAudio(pcm, at = this.clock()) {
    this.ring.push({ pcm, at });
    const cutoff = at - this.ringMs;
    while (this.ring.length && this.ring[0].at < cutoff) this.ring.shift();
    if (rms(pcm) >= this.voiceThreshold) this.lastVoiceAt = this.clock();
    if (this.feeding) this.pump();
  }
  // Raw meeting audio in small chunks (lower latency than the 200 ms frames) for barge-in.
  pushVoice(pcm) {
    if (this.bargeIn)
      try {
        this.bargeIn.push(pcm);
        this.checkBargeIn();
      } catch (error) {
        this.bargeIn = null;
        this.emit('bargein.failed', { code: error.code || 'VAD_FAILED', message: String(error.message).slice(0, 200) });
      }
  }
  pump() {
    const rt = this.rt;
    if (!rt?.ready) return;
    for (const frame of this.ring) {
      if (frame.at <= this.lastSentAt || frame.at + 200 < this.feedFrom) continue;
      // The model expects small packets; 640 bytes = 20 ms at 16 kHz.
      // After a push-to-talk release (plus tail) only silence goes in, so room talk never joins the question.
      const pcm = this.pttCutAt != null && frame.at > this.pttCutAt ? Buffer.alloc(frame.pcm.length) : frame.pcm;
      try {
        for (let i = 0; i < pcm.length; i += 640) rt.pushAudio(pcm.subarray(i, i + 640));
      } catch (error) {
        this.emit('realtime.audio_failed', { code: error.code || 'REALTIME_AUDIO_FAILED' });
        this.closeWindow('audio_failed');
        return;
      }
      this.lastSentAt = frame.at;
    }
  }
  async openWindow(fromMs, reason) {
    if (!this.running) return;
    if (this.feeding) {
      this.armFollowUp();
      return;
    }
    if (reason !== 'ptt') this.pttCutAt = null;
    const captureToken = Symbol();
    this.captureToken = captureToken;
    this.feeding = true;
    this.feedFrom = fromMs - this.prerollMs;
    this.lastSentAt = -Infinity;
    this.heard = false;
    this.liveQuestion = '';
    this.syncBargeIn();
    this.armFollowUp();
    this.emit('window.opened', { reason });
    if (reason === 'wake') this.onBoard({ phase: 'hearing', label: '在听，请说' });
    try {
      await this.ensure();
      if (this.captureToken === captureToken) this.pump();
    } catch {
      if (this.captureToken !== captureToken) return;
      this.closeWindow('realtime_unavailable');
      this.speakFallback?.('语音通道暂时没接上，请稍后再试。').catch(() => {});
    }
  }
  armFollowUp() {
    this.timers.clearTimeout(this.followTimer);
    if (this.byButton()) return;
    this.followTimer = this.timers.setTimeout(() => {
      if (this.feeding && !this.heard) this.closeWindow('no_question');
    }, this.followUpMs);
  }
  closeWindow(reason) {
    // The button's cut-off (silence after release) belongs to that question only: never to the next window.
    if (!this.feeding) return;
    this.captureToken = null;
    this.feeding = false;
    this.pttWindow = false;
    this.pttCutAt = null;
    this.timers.clearTimeout(this.followTimer);
    this.syncBargeIn();
    this.emit('window.closed', { reason });
    if (reason === 'realtime_unavailable' || reason === 'audio_failed') {
      this.pttHeld = false;
      this.timers.clearTimeout(this.pttTimer);
      this.onBoard({ clearAnswer: true, phase: 'error', label: '语音暂未接通' });
    } else if (['no_question', 'ptt_no_speech', 'ptt_unfinished'].includes(reason) && !this.speaking) {
      this.onBoard({ clearAnswer: true, phase: 'listening', label: '继续听会' });
    }
  }

  // Context transcripts (continuous Volcano ASR of the whole meeting) drive wake-up.
  // Calling Nexus = the name leads the utterance (after fillers) or closes it ("你怎么看，Nexus？").
  // Talking about Nexus ("比如说 Nexus 会……") is not a call.
  // Only fillers, greetings or "我想问一下" may precede a leading name: "我把 Nexus 拉进来" is a description.
  // A trailing name counts only on a finished utterance whose body reads as a question or request,
  // because a streaming partial ("我把 Nexus…") momentarily ends with the name.
  addressed(text, { final = true } = {}) {
    const m = String(text).match(this.wake);
    if (!m) return false;
    const before = text.slice(0, m.index),
      lead = before
        .replace(/[\s\p{P}]/gu, '')
        .replace(
          /^(?:那个|那|嗯|呃|哎|诶|欸|好的|好|对|然后|来|喂|hi|hey|hello|哈喽|你好|嗨|请问|请|(?:我)?(?:想|要)?(?:问一下|问问|问下|请教一下|请教))+/iu,
          '',
        );
    const tail = text.slice(m.index + m[0].length).replace(/[\s\p{P}]/gu, '');
    if (lead.length === 0) return true;
    if (!final) return false;
    // A trailing name is a call unless the words right before it make it an object of description.
    const described =
      /(叫|叫它|叫他|叫她|叫做|叫作|名叫|就是|是|拉|拉进来|把|给|跟|和|与|让|找|邀请|加|用|到了|提到|说到|讲到|关于|对于|这个|那个|的)$/u.test(
        before.replace(/[\s\p{P}]+$/gu, ''),
      );
    return !described && (tail.length === 0 || /^(你|您)$/u.test(tail));
  }
  onContextEntry(entry) {
    if (!this.feeding && this.handleSpokenControl(entry)) return;
    if (this.holdBack(entry)) return;
    this.noteBargeSpeech(entry);
    this.noteInterjection(entry);
    if (this.summarizeEarlier && this.clock() - (this.earlierCheckAt || 0) > 60000) {
      this.earlierCheckAt = this.clock();
      try {
        this.updateEarlier(preferCaptions(this.transcript()));
      } catch {}
    }
    // Someone (not calling Nexus) said something real: the conversation has moved on from Nexus's answer.
    if (entry?.text && !this.wake.test(String(entry.text)) && spokenChars(entry.text) >= floorChars)
      this.floorTakenAt = Math.max(this.floorTakenAt, Number(entry.startMs) || this.clock());
    // Only in the explicit push-to-talk mode is the name off. While a question asked with the button is
    // open, what is said belongs to that question, not to a new call.
    if (this.wakeMode === 'ptt' && !this.feeding) return;
    if (this.wakeMode === 'ptt' || (this.pttWindow && this.feeding)) return;
    const text = String(entry.text || '');
    if (!this.wake.test(text) || !this.addressed(text, { final: entry.final !== false })) return;
    if (this.speaking || (this.turn && !this.turn.done)) {
      // Calling the name while Nexus talks is an explicit interruption: stop and listen.
      // Ordinary talk without the name never interrupts.
      if (this.speaking && !this.feeding && entry.startMs > this.lastWakeStart && this.turn?.kind !== 'wake') {
        this.lastWakeStart = entry.startMs;
        this.metrics.wakes++;
        this.wakeAt = this.clock();
        this.supersede('interrupted_by_name');
        this.openWindow(entry.startMs, 'wake_interrupt');
      }
      return;
    }
    if (this.feeding || entry.startMs <= this.lastWakeStart) return;
    this.lastWakeStart = entry.startMs;
    this.metrics.wakes++;
    this.wakeAt = this.clock();
    this.openWindow(entry.startMs, 'wake');
  }

  // ---------- question capture (model side) ----------
  onAsrInfo(p = {}) {
    if (!this.feeding) return;
    this.heard = true;
    this.heardSinceEnd = true;
    this.timers.clearTimeout(this.followTimer);
    this.asrInfoAt = this.clock();
    this.questionId = p.question_id || null;
    // The asker kept talking right after the model judged the question over:
    // drop the half-question answer and merge both parts into one question.
    const pending = this.pendingQuestion;
    // At most two continuations: a long monologue is not one question.
    if (
      pending &&
      ((this.byButton() && this.pttHeld) ||
        (this.clock() <= this.graceUntil && (this.mergeCount || 0) < 2 && pending.text.length < 200))
    ) {
      this.pendingQuestion = null;
      this.timers.clearTimeout(this.pendingTimer);
      this.continuationPrefix = pending.text;
      if (pending.started) this.supersede('question_continued');
    } else if (this.speaking && this.turn?.kind === 'wake') this.supersede('question_during_ack');
  }
  supersede(reason) {
    this.dropGuardAudio();
    const turn = this.turn;
    if (this.speaking) this.recordHeard(turn, reason);
    if (turn) {
      turn.preparedController?.abort();
      turn.noticeController?.abort();
      turn.superseded = true;
      turn.timing && (turn.timing.interruptedAt ??= this.clock());
      if (!turn.done) {
        turn.done = true;
        this.emit('answer.superseded', { answerId: turn.id, reason });
      }
    }
    // The voice stops; the brain stays unless the asker is still finishing this same question.
    if (reason === 'question_continued') {
      if (turn) turn.questionContinued = true;
      this.cancelSlow('question_continued', (job) => job.answerId === turn?.id);
    } else {
      this.keepSlow(reason);
      if (turn?.kind === 'slow' && this.speaking) this.supplementToChat(turn, reason);
    }
    this.timers.clearTimeout(this.firstAudioTimer);
    this.muted = true;
    this.sentenceAllowed = false;
    if (this.speaking) {
      this.speaking = false;
      this.player.abort().catch(() => {});
    }
  }
  looksIncomplete(body) {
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
      !/[把将][^，,。？?]*(整理|总结|说|讲|发|做|列|改|写|告诉|解释|分析|算|画|放|给|拆|排|比较|对比|翻译|念|查)/.test(
        b,
      )
    );
  }
  onAsr(p) {
    if (!this.feeding) return;
    const text = (p.results || [])
      .map((r) => r.text || '')
      .join('')
      .trim();
    if (!text) return;
    this.liveQuestion = text;
    if (this.byButton() && !this.pttHeld) this.onBoard({ question: text });
    else this.onBoard({ phase: 'hearing', label: this.byButton() ? '可以说了' : '在听', question: text });
    // Speculative retrieval while the person is still talking.
    this.timers.clearTimeout(this.prefetchTimer);
    if (!this.raisedItem() && !this.calledTurnPending())
      this.prefetchTimer = this.timers.setTimeout(() => this.prefetch(text), 350);
  }
  prefetch(text) {
    if (this.raisedItem() || this.calledTurnPending()) return;
    if (!this.companyAvailable()) return;
    const query = this.stripWake(text);
    if (!query || this.prefetched?.query === query) return;
    const controller = new AbortController();
    const lookup = { query, controller, checkingWorld: false };
    lookup.promise = this.retrieve(query, {
      signal: controller.signal,
      onWorldLookup: () => {
        lookup.checkingWorld = true;
      },
    })
      .catch(() => [])
      .finally(() => {
        lookup.checkingWorld = false;
      });
    this.prefetched = lookup;
  }
  stripWake(text) {
    return String(text).replace(this.leadingName, '').trim();
  }
  onAsrEnded() {
    if (!this.feeding) return;
    const text = this.liveQuestion.trim();
    this.liveQuestion = '';
    this.heard = false;
    if (!text) return;
    this.mergeCount = this.continuationPrefix ? (this.mergeCount || 0) + 1 : 0;
    const question = this.continuationPrefix ? this.continuationPrefix + ' ' + this.stripWake(text) : text;
    this.continuationPrefix = null;
    // Keep listening briefly: a pause is not always the end of the question.
    const pending = { text: question, started: false };
    this.pendingQuestion = pending;
    this.heardSinceEnd = false;
    const canContinue = this.mergeCount < 2 && question.length < 200;
    this.graceUntil = this.clock() + (canContinue ? this.continuationGraceMs : 0);
    this.timers.clearTimeout(this.graceTimer);
    this.graceTimer = this.timers.setTimeout(() => {
      if (this.pendingQuestion === pending && pending.started) this.pendingQuestion = null;
      if (
        this.feeding &&
        !this.heardSinceEnd &&
        (this.speaking || (this.turn && !this.turn.done)) &&
        this.turn?.kind !== 'wake'
      )
        this.closeWindow('question_end');
    }, this.continuationGraceMs);
    const byButton = this.byButton();
    const start = (releasedAt = null) => {
      if (this.pendingQuestion !== pending && !pending.started && this.pendingQuestion !== null) return;
      pending.started = true;
      this.handleQuestion(question, { byButton, releasedAt }).catch((error) => {
        this.emit('answer.error', {
          code: error.code || 'ANSWER_FAILED',
          message: String(error.message).slice(0, 200),
        });
        this.failTurn('ANSWER_FAILED');
      });
    };
    if (byButton) {
      // The button, not a pause, ends the question: wait while it is held, start right after release.
      this.timers.clearTimeout(this.graceTimer);
      this.pttStart = () => {
        if (this.pendingQuestion !== pending) return;
        const releasedAt = this.pttUpAt;
        this.pendingQuestion = null;
        this.pttStart = null;
        this.graceUntil = 0;
        this.timers.clearTimeout(this.pttTimer);
        this.closeWindow('ptt_released');
        start(releasedAt);
      };
      if (!this.pttHeld && this.pttCutAt != null && this.clock() >= this.pttCutAt) this.pttStart();
      else this.emit('question.waiting_release', { question });
      return;
    }
    if (
      this.looksIncomplete(this.stripWake(question)) &&
      this.stripWake(question) &&
      canContinue &&
      !callOn.test(this.stripWake(question).replace(/[\s\p{P}]+/gu, '')) &&
      !(this.raisedItem() && handInvitation(question, { wake: this.wake }))
    ) {
      // An unfinished sentence ("那你觉得……") gets a longer wait; people pause to think.
      this.emit('question.waiting_continuation', { question });
      this.graceUntil = this.clock() + this.incompleteWaitMs;
      this.pendingTimer = this.timers.setTimeout(() => {
        if (this.pendingQuestion === pending) {
          this.pendingQuestion = null;
          start();
        }
      }, this.incompleteWaitMs);
    } else start();
  }
  // A mic check followed by half a sentence is not a question: Nexus stays quiet and keeps listening.
  micCheckFragment(body) {
    if (!String(body).match(micCheck)) return false;
    const rest = String(body).replace(micCheck, ' ').replace(fillers, '').trim();
    // Only a mic check ("听得到吗") stays a bare call: Nexus answers "在，你说".
    if (!rest) return false;
    return (
      this.looksIncomplete(rest) ||
      rest.replace(/[\s\p{P}]/gu, '').length < 6 ||
      /(但是|不过|可是|那么?|就|你|我|现在|然后|这个|那个)$/u.test(rest.replace(/[\s\p{P}]+$/u, ''))
    );
  }
  async handleQuestion(question, { byButton = false, releasedAt = null } = {}) {
    const asrEndedAt = this.clock();
    // Company names the recognizer got wrong are put right before anything works from the question.
    const named = correctTerms(this.stripWake(question), this.knownNames());
    const spokenQuestion = named.text;
    const control = spokenQuestion.replace(/[\s\p{P}]+/gu, '');
    if (withdrawOnly.test(control)) {
      this.withdrawCurrent();
      return;
    }
    if (pauseSpeechOnly.test(control)) {
      this.hush('spoken_pause');
      return;
    }
    if (this.turn?.readiness?.action === 'pending') this.turn.readinessController?.abort();
    const paused = this.lastPaused;
    const resumablePause =
      paused && this.clock() - paused.at <= heardTtlMs && this.canUseAnswer(paused.origin, paused.sources);
    const interrupted = resumePreviousOnly.test(control)
      ? resumablePause
        ? { question: paused.question }
        : this.recentHeard()
      : null;
    if (interrupted && resumablePause) {
      if (this.lastHeard?.origin !== paused.origin) this.lastHeard = null;
      this.lastPaused = null;
    }
    const body = interrupted?.question ? '请接着回答上一题：' + interrupted.question : spokenQuestion;
    const questionPeriod = requestedPeriod(body, { at: asrEndedAt });
    const historicalPeriod = questionPeriod !== beijingPeriod(asrEndedAt);
    if (named.fixed.length) this.emit('question.corrected', { fixed: named.fixed.slice(0, 5) });
    // Route an invitation before creating a turn, retrieval, confidence checks or
    // merging slow jobs. The prepared thought remains the answer being delivered.
    if (!interrupted && handInvitation(question, { wake: this.wake })) {
      if (this.calledTurnPending()) {
        this.resumeCalledTurn();
        this.emit('slow.hand_invitation_repeated', { answerId: this.turn.parentId });
        return;
      }
      if (this.speakRaised({ invitation: question })) return;
    }
    if (this.turn?.callHold) this.supersede('new_question_after_hand_invitation');
    if (this.micCheckFragment(body)) {
      this.emit('question.dropped', { reason: 'mic_check_fragment', question: String(question).slice(0, 60) });
      this.onBoard({ phase: 'listening', label: '你接着说' });
      return;
    }
    // A lone short Latin fragment ("ex", "nex") is the name misheard by the model's ASR.
    const bare =
      !body ||
      /^(?:在吗|你在吗|在不在|听得到吗)?[\s\p{P}]*$/u.test(body) ||
      /^[\s\p{P}]*[a-z]{1,6}[\s\p{P}]*$/iu.test(body);
    if (bare && this.speakRaised({ invitation: question })) return;
    const turn = {
      id: randomUUID(),
      contextGeneration: this.contextGeneration,
      byButton,
      question,
      body,
      kind: bare ? 'wake' : 'answer',
      questionId: this.questionId || null,
      startedAt: asrEndedAt,
      timing: {
        wakeAt: this.wakeAt ?? null,
        asrInfoAt: this.asrInfoAt ?? null,
        asrEndedAt,
        ...(releasedAt === null ? {} : { releasedAt }),
      },
      spoken: '',
      segments: [],
      playedBefore: 0,
      done: false,
    };
    turn.preparedContext = this.capturePreparedContext();
    if (this.fastReadiness && !bare) turn.readiness = { action: 'pending' };
    this.dropGuardAudio();
    this.turn = turn;
    this.replies.clear();
    this.allowedReplies.clear();
    this.muted = false;
    this.metrics.questions++;
    this.emit('question.accepted', { answerId: turn.id, question, kind: turn.kind, inputScope: turn.preparedContext });
    // Live probe: ChatTTSText is ignored once the model's own reply has started, so a bare
    // wake uses the model's short reply (steered by the persona) and lets it play.
    if (bare) {
      turn.allowDefault = true;
      this.watchFirstAudio(turn);
      return;
    }
    this.dropInterjection('question_asked');
    this.latestAnswerId = turn.id;
    this.retireCorrections();
    const previous = this.relateToPendingSlow(turn);
    this.syncHand();
    // Three screens per question (user 10-26): the default orb (now labelled), the fast screen, the slow screen.
    this.onBoard({ clearAnswer: true, phase: 'thinking', label: '正在思考', question: body });
    const feedbackRemaining = () => Math.max(0, this.fastFeedbackMs - (this.clock() - (releasedAt ?? turn.startedAt)));
    const meetingSummary = summaryRequest(body);
    const explicitWeb = /(?:联网(?:搜|查|检索)|上网(?:搜|查)|搜一下公开|查一下公开|搜索公开)/u.test(body);
    turn.webRequested = explicitWeb;
    const earlyReceipt = !byButton && meetingSummary && Boolean(this.fastReadiness && this.renderReceipt);
    if (earlyReceipt) {
      turn.readiness = { action: 'think', reason: 'meeting_summary_needs_full_context' };
      turn.controlledReceipt = true;
      this.emit('answer.receipt_requested', { answerId: turn.id, path: 'parallel_summary' });
      this.watchFirstAudio(turn);
      turn.receiptPending = this.playControlledReceipt(turn);
      this.timers.clearTimeout(this.prefetchTimer);
    }
    const companyAvailable = this.companyAvailable();
    const prefetch = this.prefetched;
    let sources = [],
      retrieval = null;
    if (companyAvailable) {
      const started = this.clock();
      const prefetched = Boolean(
        this.prefetched &&
          this.similar(this.prefetched.query, body) &&
          requestedPeriod(this.prefetched.query, { at: asrEndedAt }) === questionPeriod,
      );
      const showWorld = () => {
        if (this.turn === turn && !turn.done && !turn.cancelled && !turn.superseded && !this.pttWindow) {
          this.onBoard({ phase: 'retrieving', label: '正在查公司本体' });
        }
      };
      if (prefetched && this.prefetched.checkingWorld) showWorld();
      const pending = prefetched ? this.prefetched.promise : this.retrieve(body, { onWorldLookup: showWorld });
      // Counting questions ("有哪些 / 几个") wait longer: the Mission list is slow to read and a missed one is a
      // wrong answer (10-28: 0 sources after 1.5 s, two of three Missions reported).
      const limit = this.fastReadiness
        ? Math.min(this.retrievalTimeoutMs, feedbackRemaining())
        : listingQuestion(body)
          ? this.retrievalTimeoutMs * 3
          : this.retrievalTimeoutMs;
      const found =
        limit > 0
          ? await Promise.race([pending, new Promise((r) => this.timers.setTimeout(() => r(null), limit))]).catch(
              () => [],
            )
          : null;
      sources = found ?? [];
      turn.timing.retrievalMs = this.clock() - started;
      retrieval = { startedAt: started, endedAt: this.clock(), prefetched, timedOut: found === null };
      // Still running: the slow brain gets what it finds (up to lateSourcesMs more), not the empty list.
      if (found === null)
        turn.lateSources = Promise.race([
          Promise.resolve(pending).catch(() => []),
          new Promise((r) => this.timers.setTimeout(() => r([]), this.lateSourcesMs)),
        ]);
    }
    if (this.turn !== turn || (turn.done && !earlyReceipt) || turn.cancelled || turn.superseded) return;
    if (this.prefetched === prefetch) this.prefetched = null;
    if (!earlyReceipt || !this.speaking) this.onBoard({ phase: 'thinking', label: '正在思考' });
    const entries = this.transcript();
    if (this.fastReadiness) {
      const began = this.clock();
      turn.readinessController = new AbortController();
      const brief =
        !historicalPeriod &&
        companyAvailable &&
        this.standingBrief &&
        this.clock() - this.standingBrief.refreshedAt <= 60000
          ? briefSource(this.standingBrief)
          : null;
      const meeting = recentTranscriptText(preferCaptions(entries), { chars: 3600 });
      const evidence = [
        ...sources,
        ...(brief ? [brief] : []),
        ...(meeting
          ? [{ id: 'meeting:' + turn.id, title: '本场人类会议转写', origin: 'meeting_transcript', text: meeting }]
          : []),
      ];
      const budgetMs = feedbackRemaining();
      const d = meetingSummary
        ? { action: 'think', reason: 'meeting_summary_needs_full_context' }
        : explicitWeb
          ? { action: 'think', reason: 'explicit_web_search', receipt: '我查一下资料。' }
          : budgetMs
            ? await Promise.resolve(
                this.fastReadiness({
                  question: body,
                  sources: evidence,
                  signal: turn.readinessController.signal,
                  budgetMs,
                }),
              ).catch(() => ({ action: 'think', reason: 'readiness_failed' }))
            : { action: 'think', reason: 'fast_feedback_budget_exhausted' };
      if (!this.running || this.turn !== turn || turn.cancelled || (turn.done && !earlyReceipt)) return;
      turn.readiness = d?.action === 'answer' && d.answer ? d : { ...d, action: 'think' };
      if (turn.readiness.action === 'answer') turn.deliverySources = evidence;
      this.emit('answer.readiness', {
        answerId: turn.id,
        action: turn.readiness.action,
        confidence: d?.confidence ?? null,
        threshold: d?.threshold ?? null,
        reason: d?.reason || null,
        evidenceIds: (d?.evidence || []).map((e) => e.id),
        durationMs: this.clock() - began,
        ...(d?.trace ? { trace: d.trace } : {}),
      });
      if (turn.readiness?.action === 'answer')
        this.emit('answer.evidence', {
          answerId: turn.id,
          evidence: checkedAnswerEvidence(turn.readiness.evidence, evidence),
        });
    }
    // The text injected into the fast mouth goes through the shared sensitive-rules filter (the audio cannot).
    const directives = [];
    if (turn.readiness?.action === 'answer')
      directives.push({
        title: '【核对后允许的快速回答】',
        content: '只逐字说出这段已核对的答案，不加新事实、不改写：' + turn.readiness.answer,
      });
    else if (turn.readiness?.action === 'think')
      directives.push({
        title: '【本题先思考】',
        content:
          '现在不要给结论或复述问题。只用一句简短、自然的话表示你在想或查证，按语境灵活表达；不说置信度、不承诺完成时间、不增加公司事实。接着安静思考。',
      });
    const before = this.beforeCall(entries);
    turn.beforeCall = before;
    if (before) directives.push({ title: '【叫你之前刚说的】', content: before });
    const deliveryHistory = this.recentDeliveryHistory(turn.id);
    if (deliveryHistory)
      directives.push({
        title: '【本场已播出的问答】',
        content: '只用于承接指代。公司事实以本轮证据为准。\n' + deliveryHistory,
      });
    if (summaryRequest(body))
      directives.push({
        title: '【整场总结】',
        content:
          (turn.readiness
            ? '先自然表达你在梳理，不给未经核实的结论，不承诺完成时间。'
            : '只说一句“我整理一下，马上说”。') +
          '总结交给后台，只依据本场人类发言；建议、讨论和已确认分开。本体负责人或Nexus自己的建议不能当作会上派工。没有明确分工原话，就写未定，不补负责人。',
      });
    if (/问题|判断|怎么|如何|优化/.test(body) && /结构|字段|写入|数据|架构/.test(body))
      directives.push({
        title: '【本题回答】',
        content:
          '给一个由具体证据支持的判断和一个能执行的动作；不要把提问里的几个方向逐项复述成建议。证据不足就说现在不能定位，指出要比对哪条记录；不要编造根因或先要求改结构。',
      });
    const thinking = turn.readiness?.action === 'think',
      controlled = thinking && Boolean(this.renderReceipt);
    const items = (
      thinking
        ? [directives[0]]
        : buildRagPack({
            meetingInfo: meetingInfoOf(this.briefing),
            question: body,
            directives,
            transcript: recentTranscriptText(entries, { chars: 3600 }),
            sources,
            anticipated: historicalPeriod ? [] : this.anticipated,
            companyAvailable,
            meetingDocuments: this.meetingDocuments(),
            lastHeard: this.recentHeard(),
            silence: silenceNote(entries, { now: this.clock() }),
            standingBrief: historicalPeriod ? null : this.standingBrief,
            now: this.clock(),
          })
    ).map((item) => ({ ...item, content: this.redact(String(item.content ?? '')) }));
    // "深入查一下 / 仔细想想": TKOS Chat starts alongside; the fast mouth gives a first view and says so (user 10-26).
    if (retrieval?.timedOut && !thinking)
      items.splice(items.length - 1, 0, {
        title: '【本体这次没查完】',
        content: '本体检索超时，只有简报里的内容；清点题不要说"只有"几个，说"我先报看到的这几条，可能不全"。',
      });
    // What was said just before Nexus was called: "刚才那个问题" points there first (10-28).
    // "记一下 / 记个需求": the request goes to the meeting chat, the material for the summary after the meeting.
    if (noteRequest(body) && this.onChat)
      this.queueChat(
        { answerId: turn.id, question: body, turn },
        '📌 记录：' + body.replace(/^(?:nexus[，,。\s]*)/i, '').slice(0, 400),
        'note',
      );
    if (this.startDeep(turn, { sources, entries }) && !thinking)
      items.splice(items.length - 1, 0, {
        title: '【已开始深入查】',
        content: '后台已经开始深入查这个问题，几分钟后给出更扎实的判断。',
      });
    if (turn.voicePaused) {
      turn.done = true;
      if (turn.readiness?.action === 'pending') turn.readiness.action = 'think';
      turn.sources = sources;
      this.startVisual(turn, { sources, entries });
      this.startSlow(turn, { sources, entries, previous });
      return;
    }
    turn.controlledReceipt = controlled;
    const literal = turn.readiness?.action === 'answer' && this.renderPreparedSpeech;
    turn.sources = sources;
    if (literal) {
      turn.controlledPrepared = true;
      turn.speech = this.redact(turn.readiness.answer);
      turn.preparedValid = () => this.canUseAnswer(turn);
    } else if (!controlled) {
      this.rt.ragText(items);
      turn.timing.ragSentAt = this.clock();
    }
    turn.timing.briefAgeSec = briefAgeSec(this.standingBrief, this.clock());
    if (!earlyReceipt && !(controlled && this.waitBeforeReceipt))
      this.emit(controlled ? 'answer.receipt_requested' : literal ? 'answer.literal_requested' : 'answer.rag_sent', {
        answerId: turn.id,
        items: items.length,
        chars: JSON.stringify(items).length,
        sources: thinking ? 0 : sources.length,
        briefAgeSec: turn.timing.briefAgeSec,
        briefUsed: items.some((i) => i.title.startsWith('【常驻简报')),
      });
    // Full context for trajectory tracing only (not persisted).
    this.emit('answer.context', { answerId: turn.id, items, sources, retrieval });
    if (!earlyReceipt) this.watchFirstAudio(turn);
    this.startVisual(turn, { sources, entries });
    if (turn.lateSources)
      turn.lateSources.then((late) => {
        if (!turn.questionContinued && this.canUseAnswer(turn, late?.length ? late : sources))
          this.startSlow(turn, { sources: late?.length ? late : sources, entries: this.transcript(), previous });
      });
    else this.startSlow(turn, { sources, entries, previous });
    if (literal) {
      if (turn.preparedValid()) turn.preparedPending = this.playPreparedSpeech(turn);
      else this.cancelPrepared(turn, 'source_context_changed');
    }
    if (controlled && !earlyReceipt) {
      if (this.waitBeforeReceipt) this.scheduleReceipt(turn, feedbackRemaining());
      else turn.receiptPending = this.playControlledReceipt(turn);
    }
  }
  // The last lines said before Nexus was called (within 40 s, the call itself left out).
  beforeCall(entries) {
    const calledAt = this.wakeAt || this.clock(),
      lines = [];
    for (const e of [...entries].reverse()) {
      const at = Number(e.payload?.endMs ?? e.at),
        text = String(e.payload?.text ?? e.text ?? '');
      if (!text || !Number.isFinite(at) || at > calledAt - 300) continue;
      if (at < calledAt - 40000 || lines.join('').length > 160) break;
      if (this.wake.test(text)) continue;
      lines.unshift(text);
    }
    return lines.join(' ').slice(-200);
  }
  // Someone asked to *see* something: generate the board on a fast lane (low reasoning) in parallel.
  startVisual(turn, { sources, entries }) {
    if (!this.visualGen || !/图|表|甘特|排期|可视化|画面|画一|画个|画出|列出来|对比一下|放到画面/.test(turn.body))
      return;
    const started = this.clock();
    this.emit('visual.started', { answerId: turn.id });
    // Charts of units and Missions are drawn from the full brief listing, not only from what retrieval found.
    const historical = requestedPeriod(turn.body, { at: turn.startedAt }) !== beijingPeriod(turn.startedAt);
    const listing = this.companyAvailable() && !historical ? briefSource(this.standingBrief) : null;
    const args = {
      sources: listing ? [listing, ...sources] : sources,
      transcript: recentTranscriptText(entries, { chars: 4000 }),
      question: turn.body,
    };
    // One retry when drawing fails or times out (replay C07: Qwen silent for 30 s); a refusal is not retried.
    const live = () =>
      this.latestAnswerId === turn.id &&
      turn.body === args.question &&
      !turn.superseded &&
      this.canUseAnswer(turn, args.sources);
    this.visualGen(args)
      .catch((error) => {
        if (error?.code === 'MODEL_REFUSAL' || !live()) throw error;
        this.emit('visual.retry', { answerId: turn.id, code: error?.code || 'VISUAL_FAILED' });
        return this.visualGen(args);
      })
      .then((result) => {
        if (!live()) return;
        if (result.trace) this.emit('visual.trace', { answerId: turn.id, ...result.trace });
        if (!result.board) return;
        turn.visualShown = true;
        this.postOverflow(turn, result.board, args.sources);
        // A chart counts as the screen of the stage it arrives in (user 10-26): before the fast screen it is the fast
        // screen; after it, it waits and becomes the slow screen — never an extra screen.
        if (!turn.done && !turn.boardPoints) {
          turn.boardPoints = [];
          this.drawScreen(turn, result.board, '一起看');
        } else this.slowScreen(turn, result.board, '一起看');
        this.emit('visual.shown', { answerId: turn.id, kind: result.board.kind, durationMs: this.clock() - started });
      })
      .catch((error) => {
        if (live()) this.emit('visual.failed', { answerId: turn.id, code: error.code || 'VISUAL_FAILED' });
      });
  }
  similar(a, b) {
    const x = String(a),
      y = String(b);
    return x === y || (y.startsWith(x) && y.length - x.length <= 6);
  }
  watchFirstAudio(turn) {
    this.timers.clearTimeout(this.firstAudioTimer);
    this.firstAudioTimer = this.timers.setTimeout(() => {
      if (this.turn !== turn || turn.firstAudioAt || turn.done) return;
      if (turn.controlledPrepared) {
        turn.preparedController?.abort();
        turn.done = true;
        this.sentenceAllowed = false;
        this.speaking = false;
        if (turn.preparedValid?.()) this.preparedToChat(turn, 'literal_first_audio_timeout');
        this.trySlow();
        return;
      }
      if (turn.item?.notice) {
        turn.done = true;
        turn.noticeController?.abort();
        this.sentenceAllowed = false;
        this.speaking = false;
        this.emit('notice.outcome', {
          reason: turn.item.notice.reason,
          outcome: 'failed',
          code: 'FIRST_AUDIO_TIMEOUT',
        });
        this.trySlow();
        return;
      }
      if (turn.readiness) {
        turn.readiness = { ...turn.readiness, action: 'think' };
        turn.done = true;
        turn.spoken = '';
        if (turn.slowFull && !turn.deferredResult) turn.deferredResult = { job: turn.slowJob, result: turn.slowFull };
        this.emit('answer.deferred', {
          answerId: turn.id,
          receipt: '',
          reason: 'receipt_or_approved_voice_not_spoken',
        });
        this.releaseDeferred(turn);
        return;
      }
      this.emit('answer.first_audio_timeout', { answerId: turn.id });
      turn.fastFailed = true;
      // A supplement the voice never started: give it in writing instead of a holding line.
      if (turn.kind === 'slow') {
        turn.done = true;
        if (!turn.filler)
          this.toChat(
            turn.item?.job ?? { answerId: turn.parentId, question: turn.question, turn },
            fullVersion(turn.item?.speech ?? turn.speech, turn.detail),
            'speak_failed',
          );
        return;
      }
      try {
        turn.allowDefault = true;
        this.rt?.textQuery(relay('这个我需要再核对一下，想清楚了马上补充。'));
      } catch {
        this.failTurn('FIRST_AUDIO_TIMEOUT');
      }
    }, this.firstAudioTimeoutMs);
  }

  // ---------- spoken output ----------
  scheduleReceipt(turn, delayMs) {
    const play = () => {
      turn.receiptTimer = null;
      if (!this.running || turn.done || turn.cancelled || turn.superseded) return;
      if (this.turn !== turn || turn.voicePaused || turn.researchFailed || !this.canUseAnswer(turn)) {
        turn.done = true;
        if (this.turn === turn) this.timers.clearTimeout(this.firstAudioTimer);
        this.releaseDeferred(turn);
        return;
      }
      this.emit('answer.receipt_requested', { answerId: turn.id, path: 'still_waiting' });
      turn.receiptPending = this.playControlledReceipt(turn);
    };
    if (delayMs > 0) turn.receiptTimer = this.timers.setTimeout(play, delayMs);
    else play();
  }
  async playControlledReceipt(turn) {
    const controller = new AbortController();
    turn.receiptController = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      text = receiptText(turn.body, { previous: this.lastReceipt, suggested: turn.readiness.receipt });
    this.lastReceipt = text;
    let started = false;
    const current = () => this.turn === turn && !turn.done && !turn.cancelled && !turn.superseded && !signal.aborted;
    try {
      if (!thinkingReceipt(text) || !current()) return;
      await abortable(
        () =>
          this.renderReceipt(text, {
            signal,
            onAudio: async (buf) => {
              if (!current()) throw Object.assign(Error('Receipt cancelled'), { name: 'AbortError' });
              if (!started) {
                started = true;
                this.onSentenceStart(
                  {
                    tts_type: 'controlled_receipt',
                    text,
                    reply_id: 'receipt:' + turn.id,
                    question_id: turn.questionId,
                  },
                  true,
                );
              }
              this.onAudio(buf, true);
              await this.audioChain;
            },
          }),
        signal,
      );
      if (!current()) return;
      if (!started || turn.firstAudioAt == null) throw Error('Receipt has no accepted audio');
      this.onTtsEnded({ reply_id: 'receipt:' + turn.id }, true);
    } catch (error) {
      if (this.turn !== turn || turn.done || turn.cancelled || turn.superseded || controller.signal.aborted) return;
      this.timers.clearTimeout(this.firstAudioTimer);
      turn.done = true;
      turn.spoken = '';
      this.sentenceAllowed = false;
      this.speaking = false;
      await this.player.abort().catch(() => {});
      this.emit('answer.receipt_failed', { answerId: turn.id, code: error?.code || 'RECEIPT_SYNTHESIS_FAILED' });
      this.emit('answer.deferred', { answerId: turn.id, receipt: '', reason: 'receipt_synthesis_failed' });
      this.releaseDeferred(turn);
    }
  }
  dropGuardAudio() {
    this.sentenceAllowed = false;
    if (this.turn?.callHold) {
      const hold = this.turn.callHold;
      this.turn.callHold = null;
      hold.resolve();
    }
    if (this.turn?.receiptController && !this.turn.done) {
      this.turn.receiptController.abort();
      this.player.abort().catch(() => {});
    }
    if (this.turn?.preparedController && !this.turn.done) {
      this.turn.preparedController.abort();
      this.player.abort().catch(() => {});
    }
    if (this.guardAudio) {
      this.guardAudio.blocked = true;
      this.guardAudio.chunks = [];
      this.guardAudio = null;
    }
  }
  rejectProviderReply(id) {
    if (!id) return;
    this.rejectedReplies.add(id);
    while (this.rejectedReplies.size > 128) this.rejectedReplies.delete(this.rejectedReplies.values().next().value);
  }
  voiceProof(p) {
    const turn = this.turn,
      old = this.voiceProofs.get(p.reply_id),
      questionId = p.question_id || old?.questionId;
    // Empty-text audio has no per-packet reply id. Bind its stream at sentenceStart
    // and require the provider question id; unknown/older questions fail closed.
    if (
      !p.reply_id ||
      !turn?.readiness ||
      !['think', 'answer'].includes(turn.readiness.action) ||
      turn.done ||
      turn.cancelled ||
      turn.superseded ||
      this.muted ||
      !turn.questionId ||
      questionId !== turn.questionId ||
      (old && old.turn !== turn)
    )
      return null;
    if (old) return old;
    const proof = {
      turn,
      replyId: p.reply_id,
      questionId,
      text: '',
      chunks: [],
      bytes: 0,
      chatEnded: false,
      ttsEnded: false,
      started: false,
      finished: false,
      blocked: false,
    };
    this.voiceProofs.set(p.reply_id, proof);
    while (this.voiceProofs.size > 64) this.voiceProofs.delete(this.voiceProofs.keys().next().value);
    return proof;
  }
  onChatResponse(p) {
    if (this.turn?.controlledReceipt || this.turn?.controlledNotice || this.turn?.controlledPrepared) {
      this.rejectProviderReply(p.reply_id);
      return;
    }
    if (this.rejectedReplies.has(p.reply_id)) return;
    if (!p.reply_id) return;
    if (this.turn?.readiness) {
      const proof = this.voiceProof(p);
      if (!proof || proof.finished || proof.blocked) return;
      // A completion marker is final. Extra content cannot reuse its approval.
      if (proof.chatEnded) {
        proof.blocked = true;
        proof.chunks = [];
        return;
      }
      proof.text += String(p.content || '');
      if (proof.text.length > 2048) {
        proof.blocked = true;
        proof.chunks = [];
        return;
      }
      this.replies.set(p.reply_id, proof.text);
      return;
    }
    const r = (this.replies.get(p.reply_id) || '') + (p.content || '');
    this.replies.set(p.reply_id, r);
    this.liveBoard(p.reply_id, r);
  }
  onChatEnded(p) {
    const proof = this.voiceProof(p);
    if (!proof || proof.finished || proof.blocked) return;
    proof.chatEnded = true;
    this.releaseVoiceProof(proof);
  }
  releaseVoiceProof(proof) {
    if (proof.blocked || proof.finished || !proof.started || !proof.chatEnded) return;
    proof.finished = true;
    const turn = proof.turn,
      text = proof.text;
    const approved = turn.readiness?.answer;
    const safe =
      turn.readiness?.action === 'think'
        ? !turn.receiptStarted && thinkingReceipt(text)
        : turn.readiness?.action === 'answer' &&
          approvedSentence(text, approved, 0) === approvedSentence(approved, approved, 0) &&
          Boolean(text);
    if (
      this.guardAudio !== proof ||
      this.turn !== turn ||
      turn.done ||
      turn.cancelled ||
      turn.superseded ||
      this.muted ||
      !safe
    ) {
      proof.chunks = [];
      this.emit('tts.proof', {
        answerId: turn.id,
        replyId: proof.replyId,
        allowed: false,
        reason: 'incomplete_or_unapproved_reply',
      });
      return;
    }
    const chunks = proof.chunks;
    proof.chunks = [];
    this.guardAudio = null;
    proof.released = true;
    this.emit('tts.proof', { answerId: turn.id, replyId: proof.replyId, allowed: true, bytes: proof.bytes });
    this.onSentenceStart({ ...proof.start, text }, true);
    for (const chunk of chunks) this.onAudio(chunk);
    if (proof.ttsEnded) this.onTtsEnded({ reply_id: proof.replyId, question_id: proof.questionId }, true);
  }
  onSentenceStart(p, verified = false) {
    const turn = this.turn;
    if (!verified) {
      if (turn?.controlledReceipt || turn?.controlledNotice || turn?.controlledPrepared)
        this.rejectProviderReply(p.reply_id);
      this.providerReplyRejected = Boolean(
        turn?.controlledReceipt ||
          turn?.controlledNotice ||
          turn?.controlledPrepared ||
          this.rejectedReplies.has(p.reply_id),
      );
      if (this.providerReplyRejected) return;
    }
    if (!verified) {
      // Realtime 1.2.1.1 sends text:"" here; complete text arrives separately in
      // ChatResponse fragments. Hold audio until the full text is complete.
      if (this.guardAudio && this.guardAudio.replyId !== p.reply_id) this.dropGuardAudio();
      this.guardAudio = null;
      if (turn?.readiness && !p.text) {
        this.sentenceAllowed = false;
        const permitted =
          !turn.done &&
          !turn.finishing &&
          !this.muted &&
          p.tts_type !== 'network' &&
          (p.tts_type !== 'default' || turn.allowDefault === true);
        const proof = permitted ? this.voiceProof(p) : null;
        if (proof?.released && !proof.blocked) {
          this.sentenceAllowed = true;
          return;
        }
        if (proof && !proof.finished && !proof.blocked) {
          proof.started = true;
          proof.start = p;
          this.guardAudio = proof;
        }
        this.emit('tts.sentence', {
          answerId: turn.id,
          ttsType: p.tts_type,
          allowed: false,
          awaitingText: Boolean(this.guardAudio),
          replyId: p.reply_id || null,
          questionId: p.question_id || null,
        });
        if (this.guardAudio) this.releaseVoiceProof(proof);
        return;
      }
    }
    // Never play the model's own small talk; only our knowledge-grounded or scripted speech.
    // Replies to an older (superseded) question carry a different question_id.
    const stale = turn && turn.kind !== 'slow' && turn.questionId && p.question_id && p.question_id !== turn.questionId;
    let safe = true,
      nextOffset;
    if (turn?.readiness?.action === 'pending') safe = false;
    if (turn?.readiness?.action === 'think') safe = !turn.receiptStarted && thinkingReceipt(p.text);
    if (turn?.readiness?.action === 'answer') {
      nextOffset = approvedSentence(p.text, turn.readiness.answer, turn.approvedOffset || 0);
      safe = nextOffset != null;
    }
    const allowed =
      Boolean(turn) &&
      safe &&
      !turn.done &&
      !turn.finishing &&
      !this.muted &&
      !stale &&
      p.tts_type !== 'network' &&
      (p.tts_type !== 'default' || turn.allowDefault === true);
    this.sentenceAllowed = allowed;
    this.emit('tts.sentence', {
      answerId: turn?.id || null,
      ttsType: p.tts_type,
      allowed,
      replyId: p.reply_id || null,
      questionId: p.question_id || null,
      speaking: this.speaking,
    });
    if (!allowed) return;
    if (turn.readiness?.action === 'think') turn.receiptStarted = true;
    if (nextOffset != null) turn.approvedOffset = nextOffset;
    if (p.reply_id) this.allowedReplies.add(p.reply_id);
    this.speaking = true;
    // Stay open during a wake acknowledgement and the continuation grace; people talk over both.
    if (!turn.callHold && turn.kind !== 'wake' && this.clock() >= (this.graceUntil || 0)) this.closeWindow('speaking');
    if (p.text) turn.spoken += p.text;
    (turn.segments ??= []).push({ text: p.text || '', replyId: p.reply_id || null, samples: 0 });
  }
  onAudio(buf, controlled = false) {
    if (
      !controlled &&
      (this.turn?.controlledReceipt ||
        this.turn?.controlledNotice ||
        this.turn?.controlledPrepared ||
        this.providerReplyRejected)
    )
      return;
    const proof = this.guardAudio;
    if (proof) {
      if (proof.blocked || proof.finished || this.turn !== proof.turn || proof.turn.done || this.muted) {
        proof.chunks = [];
        return;
      }
      if (!proof.turn.firstPacketAt) {
        proof.turn.firstPacketAt = this.clock();
        this.emit('answer.first_packet', { answerId: proof.turn.id, kind: proof.turn.kind });
      }
      // Bound the wait even if the provider never completes a reply (about 40s PCM).
      if (proof.bytes + buf.length > 2 * 1024 * 1024) {
        proof.blocked = true;
        proof.chunks = [];
        return;
      }
      proof.chunks.push(Buffer.from(buf));
      proof.bytes += buf.length;
      return;
    }
    const turn = this.turn,
      stats = turn && (this.sentenceAllowed || this.speaking) ? this.audioStats(turn) : null;
    if (stats) {
      const at = this.clock();
      if (stats.lastPacketAt != null) stats.maxPacketGapMs = Math.max(stats.maxPacketGapMs, at - stats.lastPacketAt);
      stats.lastPacketAt = at;
      stats.receivedChunks++;
      stats.receivedBytes += buf.length;
    }
    if (!this.sentenceAllowed || this.muted) {
      // Audio dropped while our own answer is mid-speech = the "second half went silent" signature.
      if (this.speaking && this.turn && !this.turn.droppedReported) {
        this.turn.droppedReported = true;
        this.emit('audio.dropped_while_speaking', { answerId: this.turn.id, muted: this.muted });
      }
      if (stats) stats.unexpectedDroppedBytes += buf.length;
      return;
    }
    // First real audio packet from the model for this turn (before any hold or playback).
    if (turn && !turn.firstPacketAt) {
      turn.firstPacketAt = this.clock();
      this.emit('answer.first_packet', { answerId: turn.id, kind: turn.kind });
    }
    const segment = turn?.segments?.at(-1);
    if (segment) segment.samples += buf.length / 2;
    // Hold the first audio until the continuation grace ends; if the asker keeps
    // talking, the held answer is dropped instead of being cut off mid-word.
    const holdMs = Math.max(0, (this.graceUntil || 0) - this.clock());
    const gate =
      turn?.callHold?.promise ||
      (holdMs && turn?.kind === 'answer' ? new Promise((r) => this.timers.setTimeout(r, holdMs)) : null);
    // Audio already queued when the turn is stopped ("停", stop key, barge-in) is dropped: the player was
    // aborted, and writing on would start a fresh stream and resume the answer.
    this.audioChain = this.audioChain
      .then(() => turn?.callHold?.promise || gate)
      .then(async () => {
        if (turn?.item?.notice && !turn.firstAudioAt && !turn.item.notice.valid()) {
          turn.item.notice.cancel();
          if (stats) stats.cancelledBytes += buf.length;
          return;
        }
        if (turn?.controlledPrepared && !turn.preparedValid()) {
          this.cancelPrepared(turn, 'source_context_changed');
          if (stats) stats.cancelledBytes += buf.length;
          return;
        }
        if (!this.running || turn?.superseded || turn?.cancelled || turn?.done || this.turn !== turn) {
          if (stats) stats.cancelledBytes += buf.length;
          return;
        }
        const accepted = await this.player.write(buf, () => {
          if (turn && turn === this.turn && !turn.done && !turn.cancelled && !turn.superseded && !turn.firstAudioAt) {
            turn.firstAudioAt = this.clock();
            this.timers.clearTimeout(this.firstAudioTimer);
            turn.item?.notice?.onStart?.();
            turn.timing.firstAudioMs = turn.firstAudioAt - turn.startedAt;
            if (turn.timing.releasedAt != null)
              turn.timing.releaseToFirstAudioMs = turn.firstAudioAt - turn.timing.releasedAt;
            if (turn.kind === 'answer' && turn.readiness?.action !== 'think') {
              this.firstAnswerMs.push(turn.timing.firstAudioMs);
              if (this.firstAnswerMs.length > 50) this.firstAnswerMs.shift();
            }
            const receipt = turn.readiness?.action === 'think';
            this.emit(receipt ? 'answer.receipt_audio' : 'answer.first_audio', {
              answerId: turn.id,
              kind: turn.kind,
              ...turn.timing,
            });
            if (turn.firstAnswer) {
              const questionTurn = turn.item.job.turn;
              const ms = turn.firstAudioAt - questionTurn.startedAt;
              this.firstAnswerMs.push(ms);
              if (this.firstAnswerMs.length > 50) this.firstAnswerMs.shift();
              const releasedAt = questionTurn.timing?.releasedAt;
              this.emit('answer.first_substantive_audio', {
                answerId: turn.parentId,
                ms,
                ...(releasedAt == null ? {} : { releaseToFirstAudioMs: turn.firstAudioAt - releasedAt }),
              });
            }
            const status = receipt
              ? this.thinkingBoard(turn)
              : { phase: 'speaking', label: turn.kind === 'slow' && !turn.firstAnswer ? '补充看法' : '我的看法' };
            this.onBoard(status);
            this.syncBargeIn();
          }
        });
        if (stats) {
          if (accepted === false) {
            if (turn?.done || turn?.superseded || turn?.cancelled) stats.cancelledBytes += buf.length;
            else {
              stats.writeErrors++;
              stats.unexpectedDroppedBytes += buf.length;
              this.emit('audio.write_failed', { answerId: turn.id, code: 'PLAYER_CLOSED' });
            }
          } else stats.writtenBytes += buf.length;
        }
      })
      .catch((error) => {
        if (!stats) return;
        if (turn?.done || turn?.superseded || turn?.cancelled) {
          stats.cancelledBytes += buf.length;
          return;
        }
        stats.writeErrors++;
        stats.unexpectedDroppedBytes += buf.length;
        this.emit('audio.write_failed', { answerId: turn.id, code: error?.code || 'AUDIO_WRITE_FAILED' });
      });
  }
  audioStats(turn) {
    return (turn.audioStats ??= {
      receivedChunks: 0,
      receivedBytes: 0,
      writtenBytes: 0,
      unexpectedDroppedBytes: 0,
      cancelledBytes: 0,
      maxPacketGapMs: 0,
      lastPacketAt: null,
      writeErrors: 0,
    });
  }
  onTtsEnded(p, verified = false) {
    if (
      !verified &&
      (this.turn?.controlledReceipt ||
        this.turn?.controlledNotice ||
        this.turn?.controlledPrepared ||
        this.rejectedReplies.has(p.reply_id))
    )
      return;
    if (!verified) {
      const proof = this.voiceProofs.get(p.reply_id);
      if (proof?.started) {
        if (proof.ttsEnded) return;
        proof.ttsEnded = true;
        if (proof.released) return this.onTtsEnded(p, true);
        this.releaseVoiceProof(proof);
        return;
      }
    }
    const ours = p.reply_id ? this.allowedReplies.has(p.reply_id) : this.sentenceAllowed || this.speaking;
    this.emit('tts.ended', {
      answerId: this.turn?.id || null,
      replyId: p.reply_id || null,
      ours,
      speaking: this.speaking,
    });
    if (!ours || !this.speaking) return;
    this.sentenceAllowed = false;
    const turn = this.turn;
    if (turn && p.reply_id && this.replies.has(p.reply_id) && !turn.spoken) turn.spoken = this.replies.get(p.reply_id);
    this.audioChain = this.audioChain
      .then(async () => {
        if (!this.running || turn?.cancelled || turn?.superseded || turn?.done || this.turn !== turn) return 0;
        if (turn?.controlledPrepared && !turn.preparedValid()) {
          this.cancelPrepared(turn, 'source_context_changed');
          return 0;
        }
        const player = this.player.diagnostics?.() || null,
          played = await this.player.end();
        if (turn && !turn.audioReported) {
          turn.audioReported = true;
          const s = this.audioStats(turn),
            ms = (n) => Math.round((n / 2 / (this.player.rate || 24000)) * 1000);
          this.emit('audio.playback', {
            answerId: turn.id,
            kind: turn.kind,
            receivedChunks: s.receivedChunks,
            receivedMs: ms(s.receivedBytes),
            writtenMs: ms(s.writtenBytes),
            unexpectedDroppedMs: ms(s.unexpectedDroppedBytes),
            cancelledMs: ms(s.cancelledBytes),
            maxPacketGapMs: s.maxPacketGapMs,
            writeErrors: s.writeErrors,
            player,
          });
        }
        return played;
      })
      .then((played) => {
        if (turn && Number.isFinite(played)) turn.playedBefore = (turn.playedBefore || 0) + played;
      })
      .catch(() => {
        if (turn) turn.playbackFailed = true;
      })
      .then(() => {
        // Stopped or superseded while the tail was still playing (the model had already sent
        // everything): the stop owns this turn, and a newer turn may already be speaking.
        if (!this.running || turn?.cancelled || turn?.superseded || turn?.done) return this.trySlow();
        if (!turn || this.turn !== turn) return this.trySlow();
        this.speaking = false;
        if (turn.controlledPrepared && !turn.preparedValid()) {
          this.cancelPrepared(turn, 'source_context_changed');
          return this.trySlow();
        }
        turn.done = true;
        turn.timing.endedAt = this.clock();
        if (turn.controlledPrepared) {
          const stats = this.audioStats(turn);
          if (!stats.writtenBytes || stats.writeErrors || turn.playbackFailed) {
            this.preparedToChat(turn, 'literal_playback_failed');
            return this.trySlow();
          }
        }
        if (turn.item?.notice) {
          const stats = this.audioStats(turn);
          turn.item.notice.spoken = stats.writtenBytes > 0 && stats.writeErrors === 0 && !turn.playbackFailed;
          this.emit('notice.outcome', {
            reason: turn.item.notice.reason,
            outcome: turn.item.notice.spoken ? 'spoken' : 'failed',
          });
          this.onBoard({ phase: 'listening', label: '继续听会' });
          return this.trySlow();
        }
        if (turn.readiness?.action === 'think') {
          const receipt = turn.spoken;
          turn.spoken = '';
          this.emit('answer.deferred', { answerId: turn.id, receipt });
          this.onBoard(turn.researchFailed ? { phase: 'error', label: '这次没能核对完成' } : this.thinkingBoard(turn));
          this.releaseDeferred(turn);
          return this.trySlow();
        }
        if (turn.kind === 'answer' || (turn.kind === 'slow' && !turn.filler)) this.rememberDelivery(turn);
        if (turn.kind === 'answer') {
          this.metrics.answers++;
          this.checkFastAnswer(turn);
          this.selfCheckAnswer(turn);
          this.closeTurn(turn);
          this.awaitDeep(turn);
          if (turn.unbackedJob) this.remindUnbacked(turn, turn.unbackedJob);
          this.emit('answer.generated', {
            answerId: turn.id,
            text: turn.spoken,
            question: turn.body,
            companySources: (turn.sources || []).map((s) => ({ id: s.id, title: s.title })),
            metrics: turn.timing,
            path: 'fast',
          });
          if (!turn.boardPoints && !turn.slowBoard && turn.spoken) {
            turn.boardPoints = [{ text: turn.spoken.slice(0, 70) }];
            this.onBoard({
              phase: 'speaking',
              label: '我的看法',
              kind: 'points',
              question: turn.body,
              title: '',
              points: turn.boardPoints,
            });
          }
        }
        if (turn.kind === 'slow' && turn.filler) this.emit('supplement.filler_spoken', { answerId: turn.parentId });
        else if (turn.kind === 'slow') {
          this.metrics.slowSpoken++;
          if (turn.item && !turn.item.correction) this.outcome(turn.item, 'spoken', turn.via);
          this.postDetail(turn);
          this.emit('answer.supplement_spoken', { answerId: turn.parentId, text: turn.spoken });
        }
        // Follow-up without repeating the name, like a person who just answered.
        // After an acknowledgement, replay what was said while Nexus was speaking (people start right away).
        // A question asked with the button gets no listening window afterwards; the next press asks again.
        if (turn.kind === 'wake' && !turn.byButton && this.wakeMode !== 'ptt')
          this.openWindow(turn.timing.asrEndedAt, 'after_wake');
        const completedVoiceQuestion =
          (turn.kind === 'answer' && !turn.byButton) ||
          (turn.kind === 'slow' && turn.firstAnswer && !turn.item?.job.turn?.byButton);
        if (completedVoiceQuestion && !turn.playbackFailed && this.wakeMode !== 'ptt')
          this.openWindow(this.clock(), 'follow_up');
        this.trySlow();
      });
  }
  // The video canvas follows the fast mouth sentence by sentence; the slow brain later replaces it with a richer view.
  liveBoard(replyId, text) {
    const turn = this.turn;
    if (!turn || turn.kind !== 'answer' || turn.done || turn.slowBoard) return;
    if (
      turn.readiness &&
      (turn.readiness.action !== 'answer' || approvedSentence(text, turn.readiness.answer, 0) == null)
    )
      return;
    if (this.allowedReplies.size && !this.allowedReplies.has(replyId)) return;
    if (!this.allowedReplies.size && !turn.timing.ragSentAt) return;
    const sentences = (String(text).match(/[^。！？!?；;]+[。！？!?；;]/g) || [])
      .map((x) => x.trim())
      .filter((x) => x.length > 3);
    // The fast screen appears once, when the answer starts, and is not redrawn sentence by sentence (user 10-26).
    if (!sentences.length || turn.boardPoints) return;
    turn.boardSentences = sentences.length;
    turn.boardPoints = sentences.slice(0, 3).map((t) => ({ text: t.slice(0, 70) }));
    this.onBoard({
      phase: 'speaking',
      label: '我的看法',
      kind: 'points',
      question: turn.body,
      title: '',
      points: turn.boardPoints,
      rows: [],
      columns: [],
      data: [],
      tasks: [],
      more: 0,
    });
  }
  failTurn(code) {
    this.dropGuardAudio();
    const turn = this.turn;
    this.metrics.failures++;
    this.timers.clearTimeout(this.firstAudioTimer);
    if (turn && !turn.done) {
      turn.done = true;
      turn.fastFailed = true;
      this.emit('answer.failed', { answerId: turn.id, code });
      // A supplement cut off by a failure (voice connection closed mid-speech, replay C13): its outcome is
      // recorded and the full text goes to the chat, as when someone takes the floor.
      if (turn.kind === 'slow') this.supplementToChat(turn, 'failed:' + code);
    }
    this.sentenceAllowed = false;
    if (this.speaking) {
      this.speaking = false;
      this.player.abort().catch(() => {});
    }
  }
  handleSpokenControl(entry) {
    const text = String(entry?.text || '');
    if (entry?.final === false) return false;
    if (!this.wake.test(text) || !this.addressed(text, { final: true })) return false;
    const rest = text.replace(new RegExp(this.wake.source, 'giu'), '').replace(/[\s\p{P}]+/gu, '');
    if (!withdrawOnly.test(rest) && !pauseSpeechOnly.test(rest)) return false;
    if (entry.startMs === this.lastStopStart) return true;
    this.lastStopStart = entry.startMs;
    if (withdrawOnly.test(rest)) this.withdrawCurrent();
    else this.hush('spoken_pause');
    return true;
  }
  withdrawCurrent() {
    const turn = this.turn;
    const answerId = this.speaking ? (turn?.parentId ?? turn?.id) : this.latestAnswerId;
    this.stop('withdrawn', { answerId });
    this.trySlow();
  }
  stop(reason, { answerId = null } = {}) {
    this.waitingGapItem = null;
    this.dropGuardAudio();
    this.dropInterjection(reason);
    this.discardCapture(reason);
    this.timers.clearTimeout(this.firstAudioTimer);
    if (!answerId || this.latestAnswerId === answerId) this.latestAnswerId = null;
    if (answerId) this.overflow.delete(answerId);
    else this.overflow.clear();
    if (this.speaking) this.recordHeard(this.turn, reason);
    this.emit('answer.stopped', { answerId: this.turn?.id || null, reason });
    // Checks can finish after the stop, outside slowJobs. They must not reopen
    // a withdrawn answer (or its already playing supplement).
    if (this.turn) {
      this.turn.cancelled = true;
      this.turn.preparedController?.abort();
      this.turn.noticeController?.abort();
      this.turn.receiptController?.abort();
      this.turn.readinessController?.abort();
      if (this.turn.item?.job.turn) this.turn.item.job.turn.cancelled = true;
    }
    const shouldCancel = (job) => !answerId || job.answerId === answerId;
    for (const job of this.slowWork()) if (job.turn && shouldCancel(job)) job.turn.cancelled = true;
    this.muted = true;
    this.cancelSlow(reason, shouldCancel);
    if (/withdrawn|held_back|stop_key/.test(reason)) this.deepThink?.cancel(reason);
    if (this.turn) this.turn.done = true;
    this.sentenceAllowed = false;
    this.speaking = false;
    this.player.abort().catch(() => {});
    this.onBoard({ phase: 'listening', label: '好的，继续听会' });
  }

  // ---------- barge-in ----------
  // Only a playing answer or supplement yields; during a wake acknowledgement or while the
  // question window is open, the speaker is talking to Nexus and the question logic handles it.
  bargeInEligible() {
    const turn = this.turn;
    return Boolean(this.speaking && !this.feeding && turn && !turn.done && turn.kind !== 'wake' && turn.firstAudioAt);
  }
  syncBargeIn() {
    const on = this.bargeInEligible?.() ?? false;
    this.bargeIn?.setAgentPlaying(on);
    if (!on) {
      this.timers.clearTimeout(this.bargeGapTimer);
      this.bargeSeg = null;
      this.restoreVolume('not_speaking');
    }
  }
  // One voice segment heard while Nexus speaks: {start, confirmed (VAD), texts by utterance, ignored}.
  onBargeIn(type) {
    const now = this.clock();
    if (type === 'duck') {
      if (!this.bargeInEligible()) return;
      // A breath between phrases (<= bargeGapMs) continues the same segment and its timing.
      if (this.bargeSeg?.endedAt && now - this.bargeSeg.endedAt <= this.bargeSeg.gapMs) {
        this.timers.clearTimeout(this.bargeGapTimer);
        this.bargeSeg.endedAt = null;
        this.checkBargeIn();
        return;
      }
      // Voice that starts in Nexus's first second is the asker finishing, not someone taking the floor.
      const early = now - (this.turn.firstAudioAt || 0) < this.bargeGraceMs;
      this.bargeSeg = { start: now, confirmed: false, texts: new Map(), ignored: early };
      // Volume goes down only once the transcription shows real words (noise and "嗯/对" never duck).
      if (early) this.emit('bargein.ignored', { answerId: this.turn.id, reason: 'first_second' });
    } else if (type === 'interrupt') {
      if (this.bargeSeg) this.bargeSeg.confirmed = true;
    } else if (type === 'unduck' || type === 'speech_end' || type === 'misfire') {
      // The voice stopped before it counted as taking the floor: after a short gap Nexus carries on.
      const seg = this.bargeSeg;
      if (!seg) return;
      seg.endedAt = now;
      this.timers.clearTimeout(this.bargeGapTimer);
      // Long enough already: the transcription lags the voice by up to a second, so wait for its words.
      seg.gapMs = seg.confirmed && now - seg.start >= this.bargeConfirmMs ? this.bargeConfirmMs : this.bargeGapMs;
      this.bargeGapTimer = this.timers.setTimeout(() => {
        if (this.bargeSeg === seg && seg.endedAt) {
          this.bargeSeg = null;
          this.restoreVolume('voice_ended');
        }
      }, seg.gapMs);
      return;
    }
    this.checkBargeIn();
  }
  lowerVolume() {
    if (this.ducked) return;
    this.ducked = true;
    this.duckedAt = this.clock();
    this.metrics.ducks++;
    this.player.duck?.().catch(() => {});
    this.emit('bargein.duck', { answerId: this.turn?.id || null, kind: this.turn?.kind || null });
  }
  restoreVolume(reason) {
    if (!this.ducked) return;
    // Finishing the sentence before yielding: stay at half volume until the stop.
    if (this.turn?.finishing && !this.turn.done && reason !== 'not_speaking') return;
    this.ducked = false;
    this.player.unduck?.().catch(() => {});
    this.emit('bargein.resumed', {
      answerId: this.turn?.id || null,
      duckedMs: this.clock() - this.duckedAt,
      reason,
      chars: this.bargeChars?.() ?? 0,
    });
  }
  // Streaming transcripts (partial or final) that started around the voice segment are its words.
  noteBargeSpeech(entry) {
    const seg = this.bargeSeg;
    if (!seg || seg.ignored || !entry?.text) return;
    const startMs = Number(entry.startMs);
    if (Number.isFinite(startMs) && startMs < seg.start - 1500) return;
    seg.texts.set(Number.isFinite(startMs) ? startMs : 'latest', String(entry.text));
    if (!this.ducked && this.bargeInEligible() && this.bargeChars() >= this.bargeDuckChars) this.lowerVolume();
    this.checkBargeIn();
  }
  bargeChars() {
    const seg = this.bargeSeg;
    return seg ? [...seg.texts.values()].reduce((n, t) => n + spokenChars(t), 0) : 0;
  }
  // Stop only when someone has clearly taken the floor: sustained speech AND real words.
  checkBargeIn() {
    const seg = this.bargeSeg;
    if (!seg || seg.ignored || this.turn?.finishing || !this.bargeInEligible()) return;
    // How long they talked: up to now, or up to the pause if they have stopped for a moment.
    const now = this.clock(),
      lasted = (seg.endedAt ?? now) - seg.start;
    if (seg.confirmed && lasted >= this.bargeConfirmMs && this.bargeChars() >= this.bargeMinChars) {
      this.bargeSeg = null;
      this.beginInterjection(seg);
      this.yieldAfterSentence('barge_in');
      return;
    }
    // Long voice without words (music, noise, a far-away conversation): give the volume back.
    if (now - seg.start >= this.bargeMaxDuckMs && this.ducked) {
      seg.ignored = true;
      this.restoreVolume('no_words');
    }
  }
  // Someone cut in without calling Nexus. Usually people talking among themselves, but it may be the asker
  // correcting or adding to the question ("我是说……财务状况"); the rule counts that whether or not Nexus is
  // named. What they say is collected until they finish, then the slow brain judges it against the question
  // (follow_up / not_for_nexus / new). Until then the pending result for the question is held.
  beginInterjection(seg) {
    if (!this.slowBrain || this.wakeMode === 'ptt') return;
    this.dropInterjection('replaced');
    const now = this.clock(),
      turn = {
        id: randomUUID(),
        kind: 'answer',
        body: '',
        question: '',
        startedAt: now,
        timing: {},
        byInterjection: true,
        fastFailed: true,
        done: true,
      };
    const speaking = this.turn;
    // The question being answered, even when its slow result was already given (nothing to hold then).
    const previous =
      this.relateToPendingSlow(turn) ||
      (speaking && speaking.kind !== 'wake'
        ? {
            answerId: speaking.kind === 'slow' ? speaking.parentId : speaking.id,
            question: speaking.kind === 'slow' ? speaking.question : speaking.body,
            light: true,
          }
        : null);
    this.interjection = { turn, previous, start: seg.start, texts: new Map(seg.texts), lastTextAt: now };
    this.emit('interjection.started', { answerId: previous?.answerId || null });
    this.interjectionTimer = this.timers.setTimeout(() => this.checkInterjection(), 300);
  }
  noteInterjection(entry) {
    const c = this.interjection;
    if (!c || c.processing || !entry?.text || this.wake.test(String(entry.text))) return;
    const startMs = Number(entry.startMs);
    if (Number.isFinite(startMs) && startMs < c.start - 1500) return;
    c.texts.set(Number.isFinite(startMs) ? startMs : 'latest', String(entry.text));
    c.lastTextAt = this.clock();
  }
  // Done when nothing new was transcribed for interjectionQuietMs (1.5 s) and the room is quiet (10 s at most).
  checkInterjection() {
    const c = this.interjection;
    if (!c || c.processing) return;
    const now = this.clock(),
      settled = now - c.lastTextAt >= this.interjectionQuietMs && now - this.lastVoiceAt >= 800;
    if (!settled && now - c.start < 10000) {
      this.interjectionTimer = this.timers.setTimeout(() => this.checkInterjection(), 300);
      return;
    }
    c.processing = true;
    const text = [...c.texts.entries()]
      .sort((a, b) => (a[0] === 'latest') - (b[0] === 'latest') || a[0] - b[0])
      .map((e) => e[1])
      .join('')
      .trim();
    if (spokenChars(text) < this.bargeMinChars) {
      this.interjection = null;
      this.settlePrevious(c.previous, 'not_for_nexus', 'interjection_too_short');
      return;
    }
    const turn = c.turn;
    turn.body = turn.question = text;
    turn.startedAt = now;
    turn.preparedContext = this.capturePreparedContext();
    // The interjection's own words are not "someone else taking the floor" from its answer.
    turn.timing.endedAt = Math.max(now, ...[...c.texts.keys()].filter(Number.isFinite)) + 1;
    this.emit('question.accepted', {
      answerId: turn.id,
      question: text,
      kind: 'interjection',
      inputScope: turn.preparedContext,
    });
    const query = (c.previous ? c.previous.question + ' ' : '') + text;
    Promise.resolve(
      this.companyAvailable()
        ? Promise.race([
            this.retrieve(query, {}),
            new Promise((r) => this.timers.setTimeout(() => r([]), this.retrievalTimeoutMs)),
          ]).catch(() => [])
        : [],
    ).then((sources) => {
      if (this.interjection !== c) return;
      this.interjection = null;
      if (!this.canUseAnswer(turn, sources)) {
        this.settlePrevious(c.previous, 'not_for_nexus', 'interjection_scope_changed');
        return;
      }
      this.startSlow(turn, {
        sources: sources || [],
        entries: this.transcript(),
        previous: c.previous,
        interjection: true,
      });
    });
  }
  dropInterjection(reason) {
    const c = this.interjection;
    if (!c) return;
    this.interjection = null;
    this.timers.clearTimeout(this.interjectionTimer);
    if (c.previous && c.previous.awaiting === c.turn.id) c.previous.awaiting = null;
    this.emit('interjection.dropped', { answerId: c.previous?.answerId || null, reason });
  }
  // Someone took the floor: Nexus does not stop mid-sentence. The sentence being said finishes at half
  // volume (at most sentenceFinishMaxMs), no new sentence starts, then it yields. Explicit stops (name,
  // button, stop key, "停") stay immediate.
  yieldAfterSentence(reason) {
    const turn = this.turn;
    if (!turn || turn.done || turn.finishing) return;
    const wait = this.sentenceRemainingMs(turn);
    if (wait <= 150) {
      this.yieldFloor(reason);
      return;
    }
    turn.finishing = true;
    this.lowerVolume();
    this.emit('bargein.finishing_sentence', {
      answerId: turn.kind === 'slow' ? turn.parentId : turn.id,
      kind: turn.kind,
      ms: Math.round(wait),
    });
    this.timers.clearTimeout(this.finishTimer);
    this.finishTimer = this.timers.setTimeout(() => {
      if (this.turn === turn && !turn.done) this.yieldFloor(reason);
    }, wait);
  }
  // Audio left in the sentence being played (sentences are known by their received samples).
  sentenceRemainingMs(turn) {
    const played = this.playedSamples(turn);
    let end = 0;
    for (const seg of turn.segments || []) {
      end += seg.samples || 0;
      if (end > played) break;
    }
    return Math.min(this.sentenceFinishMaxMs, Math.max(0, ((end - played) * 1000) / (this.player.rate || 24000)));
  }
  // Someone took the floor: fade out and keep what they heard. The slow brain goes on; its result
  // follows the normal rules (spoken at a quiet moment, else to the chat). Only the name reopens the window.
  yieldFloor(reason) {
    const turn = this.turn;
    this.metrics.bargeIns++;
    this.recordHeard(turn, reason);
    turn.done = true;
    turn.superseded = true;
    this.ducked = false;
    turn.timing && (turn.timing.interruptedAt ??= this.clock());
    this.timers.clearTimeout(this.firstAudioTimer);
    this.keepSlow(reason);
    if (turn.kind === 'slow') this.supplementToChat(turn, reason);
    this.muted = true;
    this.sentenceAllowed = false;
    this.speaking = false;
    this.player.abort().catch(() => {});
    this.onBoard({ phase: 'listening', label: '你先说' });
    this.trySlow();
  }
  playedSamples(turn) {
    return (turn.playedBefore || 0) + (this.player.playedSamples?.() ?? 0);
  }
  // What the listeners actually heard of an answer cut short, by played audio samples.
  recordHeard(turn, reason) {
    if (!turn || turn.kind === 'wake' || !turn.firstAudioAt || turn.heardRecorded) return null;
    turn.heardRecorded = true;
    if (turn.item?.notice) {
      this.emit('notice.outcome', { reason: turn.item.notice.reason, outcome: 'interrupted', stopReason: reason });
      return null;
    }
    const segments = (turn.segments || []).map((s) => ({ ...s, text: s.text || this.replies.get(s.replyId) || '' }));
    const played = this.playedSamples(turn),
      planned = segments.map((s) => s.text).join('') || turn.spoken;
    const { text, complete } = heardText(segments, played);
    turn.heard = text;
    const info = {
      answerId: turn.kind === 'slow' ? turn.parentId : turn.id,
      kind: turn.kind,
      reason,
      heard: text,
      planned,
      complete,
      playedMs: Math.round((played * 1000) / (this.player.rate || 24000)),
    };
    this.emit('answer.interrupted', info);
    const origin = turn.item?.job.turn ?? turn;
    const inputSources = turn.item?.job.inputSources ?? origin.deliverySources ?? origin.sources ?? [];
    if (text && this.canUseAnswer(origin, inputSources))
      this.emit('answer.delivered', {
        answerId: info.answerId,
        channel: 'audio',
        status: complete ? 'spoken' : 'partially_spoken',
        text,
        inputScope: origin.preparedContext,
        inputSources: sourceReferences(inputSources),
      });
    this.lastHeard = { ...info, question: turn.kind === 'slow' ? turn.question : turn.body, at: this.clock(), origin };
    if (!text) return info;
    if (turn.kind === 'answer') {
      this.metrics.answers++;
      this.emit('answer.generated', {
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
    } else if (turn.kind === 'slow' && !turn.filler)
      this.emit('answer.supplement_spoken', {
        answerId: turn.parentId,
        text,
        fullText: planned,
        interrupted: true,
        reason,
      });
    return info;
  }
  // The last interrupted answer, while a follow-up can still refer to it.
  recentHeard() {
    const h = this.lastHeard;
    return h && !h.complete && this.clock() - h.at <= heardTtlMs && this.canUseAnswer(h.origin)
      ? { question: h.question, heard: h.heard }
      : null;
  }
  canUseAnswer(turn, sources = turn?.deliverySources ?? turn?.sources ?? []) {
    if (!turn) return true;
    if (turn.cancelled || (turn.contextGeneration != null && turn.contextGeneration !== this.contextGeneration))
      return false;
    try {
      return this.validatePreparedContext(turn.preparedContext, sources);
    } catch {
      return false;
    }
  }
  rememberDelivery(turn) {
    const stats = this.audioStats(turn);
    const job = turn.item?.job;
    const origin = job?.turn ?? turn;
    const sources = job?.inputSources ?? origin.deliverySources ?? origin.sources ?? [];
    if (
      !turn.spoken ||
      !turn.firstAudioAt ||
      !stats.writtenBytes ||
      stats.writeErrors ||
      stats.unexpectedDroppedBytes ||
      turn.playedBefore * 2 < stats.writtenBytes ||
      turn.playbackFailed ||
      !this.canUseAnswer(origin, sources)
    )
      return;
    this.emit('answer.delivered', {
      answerId: turn.parentId ?? turn.id,
      channel: 'audio',
      status: 'spoken',
      text: turn.spoken,
      inputScope: origin.preparedContext,
      inputSources: sourceReferences(sources),
    });
    this.deliveryHistory.push({
      answerId: turn.parentId ?? turn.id,
      question: String(turn.question ?? turn.body ?? '').slice(0, 100),
      text: turn.spoken.slice(0, 220),
      scope: origin.preparedContext,
      sources,
    });
    if (this.deliveryHistory.length > 4) this.deliveryHistory.shift();
  }
  recentDeliveryHistory(answerId) {
    return this.deliveryHistory
      .filter((row) => row.answerId !== answerId && this.canUseAnswer({ preparedContext: row.scope }, row.sources))
      .map((row) => '问：' + row.question + '\n已播：' + row.text)
      .slice(-2)
      .join('\n')
      .slice(-deliveryHistoryLimit);
  }
  resetConversation() {
    this.realtimePreparation?.abort();
    this.contextGeneration = (this.contextGeneration ?? 0) + 1;
    this.realtimeGeneration++;
    const previous = this.rt;
    this.rt = null;
    this.connecting = null;
    if (previous)
      Promise.resolve()
        .then(() => previous.close?.())
        .catch(() => {});
    this.lastPaused = null;
    this.resetEarlier();
    this.lastHeard = null;
    this.deliveryHistory = [];
    this.latestAnswerId = null;
    this.ring = [];
    this.lastSentAt = -Infinity;
    this.lastWakeStart = -Infinity;
    this.lastVoiceAt = -Infinity;
    this.floorTakenAt = -Infinity;
    this.lastStopStart = undefined;
  }
  heardNote() {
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

  // A board holds one page; rows that did not fit (normalizeBoard keeps them in overflow) go to the chat —
  // inside the one message of that question (replay C06/C32), or alone if the question gets no other.
  postOverflow(turn, board, sources = turn.sources ?? []) {
    const o = board?.overflow;
    if (!o) return;
    delete board.overflow;
    // The "其余 N 项见聊天框" note only stays when the rest really goes to the chat.
    if (!o.text || !this.onChat) {
      delete board.more;
      for (const p of board.panels || []) delete p.more;
      return;
    }
    const text = '画面放不下的 ' + o.count + ' 项：\n' + o.text;
    const prev = this.overflow.get(turn.id);
    this.overflow.set(turn.id, {
      text: prev ? prev.text + '\n' + text : text,
      question: turn.body,
      turn,
      sources: [...(prev?.sources ?? []), ...sources],
    });
    // Nothing more coming for this question (no slow brain, or it already finished): post it now.
    if (!this.slowBrain || (!this.slowJobs.has(turn.id) && !turn.slowPending)) this.flushOverflow(turn.id);
  }
  flushOverflow(answerId) {
    const o = this.overflow.get(answerId);
    if (o) this.toChat({ answerId, question: o.question, turn: o.turn, inputSources: o.sources }, '', 'board_overflow');
  }
  remindUnbacked(turn, job) {
    turn.unbackedJob = null;
    if (unbackedFigures.test(turn.spoken || ''))
      this.toChat(
        job,
        '提醒：这次没取到公司本体资料，刚才回答里的数字和日期没有依据，请以本体记录为准。',
        'no_ontology_figures',
      );
  }
  // ---------- spoken correction of the fast answer ----------
  // The fast mouth stated a fact wrongly (status, number, name, date, whether something exists): once its
  // answer is done, the same strict check as the in-meeting correction runs on it; a confirmed error is
  // corrected aloud at the next quiet moment — "更正一下：" plus one sentence — not bound by the
  // supplement's time window. Views and supplements keep their own rules.
  checkFastAnswer(turn) {
    if (!this.checkAnswer || turn.kind !== 'answer' || !turn.spoken) return;
    // Kept so the closing word can wait for it (replay C12 r54: the check landed 0.2 s after an "add" and was said
    // on its own — a third turn).
    turn.checkPending = Promise.resolve(
      this.checkAnswer({
        answerId: turn.id,
        question: turn.body,
        text: turn.spoken,
        sources: turn.sources || [],
        transcript: this.redact(recentTranscriptText(preferCaptions(this.transcript()), { chars: 4000 })),
      }),
    )
      .then((found) => {
        if (!found?.speech || !this.running) return;
        // The closing word still to come (or still deciding) takes it in; already said a correction: nothing more.
        if (this.closer && !turn.bypassCloser && (this.slowJobs.has(turn.id) || turn.slowFull)) {
          if (!turn.closed) {
            turn.checkFix = found.speech.replace(/^更正一下[：:]?/, '');
            this.emit('answer.check_folded', { answerId: turn.id });
            return;
          }
          if (turn.closed === 'fix') {
            this.emit('answer.check_folded', { answerId: turn.id, after: 'fix' });
            return;
          }
        }
        this.queueCorrection(turn, found.speech, 'answer_check');
      })
      .catch(() => {});
  }

  // What the slow brain's result becomes: said (after the answer, or with a raised hand), or the written detail.
  afterSlow(turn, job, result) {
    if (/^更正(?:一下)?[：:，,]/.test(result.speech || '')) {
      result = { ...result, fix: true };
      turn.closed = 'fix';
    }
    if (result.fix && this.latestAnswerId !== turn.id) {
      this.retireCorrection(turn, correctionVersion(result.speech, result.chat));
      return;
    }
    // Nothing to say aloud: the list (with any rows the screen could not hold) is the one message now.
    if (!result.supplement && (result.chat || this.overflow.has(turn.id))) {
      this.toChat(job, result.chat || '', result.chat ? 'list' : 'board_overflow');
    }
    if (!result.supplement) {
      this.metrics.slowSkipped++;
      this.emit('slow.outcome', { answerId: turn.id, outcome: 'not_needed', reason: 'no_supplement' });
      return;
    }
    this.slowQueue.push({
      job,
      speech: result.speech,
      chat: result.chat || '',
      topic: result.topic || '',
      board: result.board,
      readyAt: this.clock(),
      firstAnswer: turn.readiness?.action === 'think',
      ...(result.fix ? { fix: true } : {}),
    });
    this.trySlow();
  }
  // A receipt is not an answer to be corrected. The researched result uses the
  // existing yield/raised-hand path as the first substantive answer.
  releaseDeferred(turn) {
    const pending = turn.deferredResult;
    if (!pending || pending.job.cancelled || !this.running || !this.canUseAnswer(turn, pending.job.inputSources))
      return;
    if (!turn.done && turn.receiptTimer != null) {
      this.timers.clearTimeout(turn.receiptTimer);
      if (this.turn === turn) this.timers.clearTimeout(this.firstAudioTimer);
      turn.receiptTimer = null;
      turn.done = true;
    }
    if (!turn.done) return;
    delete turn.deferredResult;
    this.pendingClose.delete(turn);
    const { job, result } = pending;
    turn.bypassCloser = true;
    turn.slowResult = { speech: result.speech || '', chat: result.chat || '' };
    if (this.latestAnswerId !== turn.id || job.toChat) {
      this.keepOrPost(
        job,
        { speech: result.speech || '', chat: result.chat || '', topic: result.topic || '' },
        'new_question',
      );
      return;
    }
    if (result.board && !turn.visualShown) {
      turn.slowPending = Boolean(result.supplement || result.chat);
      this.postOverflow(turn, result.board, job.inputSources);
      this.slowScreen(turn, result.board, '我的看法');
    }
    this.afterSlow(turn, job, result);
  }
  // The closing word (10-28: a question was answered three times — fast answer, "具体来说" supplement, then
  // "更正一下"). The slow brain thinks without seeing the fast answer; once both are there, one call sees both and
  // picks: none, add (only what the answer left out) or fix (correct it, anything else in the same turn).
  // No decision in closerTimeoutMs: the slow brain's own verdict stands, as before.
  closeTurn(turn) {
    if (turn.readiness?.action === 'think') return this.releaseDeferred(turn);
    if (!this.closer || turn.closing || !turn.slowFull) return;
    const job = turn.slowJob,
      r = turn.slowFull;
    if (job.cancelled) return;
    if (!turn.done) {
      this.timers.clearTimeout(turn.closeTimer);
      turn.closeTimer = this.timers.setTimeout(() => this.closeTurn(turn), 300);
      return;
    }
    turn.closing = true;
    if (!turn.spoken || turn.superseded || turn.fastFailed) {
      this.pendingClose.delete(turn);
      turn.closed = 'skipped';
      this.afterSlow(turn, job, r);
      return;
    }
    // Still "thinking" while the closing word is decided: "算了 / 先不展开" or a new question then reaches it
    // (replay C10/C11 r54: said anyway, the withdrawal fell in this gap).
    this.slowJobs.set(turn.id, job);
    const entries = this.transcript(),
      started = this.clock();
    const asked = Promise.resolve(
      this.closer({
        answerId: turn.id,
        question: turn.body,
        answer: turn.spoken,
        slowSpeech: r.supplement ? r.speech : '',
        slowChat: r.chat || '',
        checkFix: turn.checkFix || '',
        before: turn.beforeCall || '',
        analysis: Boolean(job.deep),
        transcript: this.redact(recentTranscriptText(preferCaptions(entries), { chars: 4000 })),
        silence: silenceNote(entries, { now: this.clock() }),
      }),
    ).catch(() => null);
    const limit = (ms) => new Promise((res) => this.timers.setTimeout(() => res(null), ms));
    Promise.race([asked, limit(this.closerTimeoutMs)]).then(async (d) => {
      if (d?.action === 'add' && /^更正(?:一下)?[：:，,]/.test(d.speech || '')) d = { ...d, action: 'fix' };
      if (!d && r.supplement && /^更正(?:一下)?[：:，,]/.test(r.speech || ''))
        d = { action: 'fix', speech: r.speech, reason: 'slow_correction_fallback' };
      // One turn only: an answer check still running is waited for (a few seconds), and an error it finds becomes
      // the correction, with anything the closing word wanted to add said in the same turn.
      if (d?.action !== 'fix' && turn.checkPending && !turn.checkFix)
        await Promise.race([turn.checkPending, limit(this.checkWaitMs)]);
      if (turn.checkFix && d?.action !== 'fix') {
        const add = d?.action === 'add' ? d.speech : d ? '' : r.supplement ? r.speech : '';
        d = {
          action: 'fix',
          speech:
            '更正一下：' +
            turn.checkFix.replace(/[。.]?$/, '。') +
            (add ? add.replace(/^(?:补充(?:一下|一点|两点)?[：:，,]?)/, '') : ''),
          reason: 'answer_check',
        };
        this.emit('answer.check_folded', { answerId: turn.id, into: 'closing' });
      }
      if (this.slowJobs.get(turn.id) === job) this.slowJobs.delete(turn.id);
      this.pendingClose.delete(turn);
      if (job.cancelled || !this.running) return;
      turn.closed = d?.action || 'fallback';
      this.emit('slow.closed', { answerId: turn.id, action: turn.closed, ms: this.clock() - started });
      if (d?.action === 'fix' && this.latestAnswerId !== turn.id) {
        this.retireCorrection(turn, correctionVersion(d.speech, r.chat));
        return;
      }
      // Held back, or a new question came meanwhile: the usual rules for an overtaken result.
      if (job.toChat) {
        const add = d && d.action !== 'none' ? d.speech : d ? '' : r.supplement ? r.speech : '';
        this.keepOrPost(
          job,
          { speech: add, chat: r.chat, topic: r.topic || '' },
          job.heldBack ? 'held_back' : 'new_question',
        );
        return;
      }
      if (!d) return this.afterSlow(turn, job, r);
      // An analysis question with a deeper view from the slow brain is said even if the closing word saw nothing to
      // add: its thinking is meant to be heard (user 10-25 "能说就说"; replay C19/C21/C28 r53 put it only in the chat).
      if (d.action === 'none' && job.deep && r.supplement && r.speech) return this.afterSlow(turn, job, r);
      if (d.action === 'none') return this.afterSlow(turn, job, { ...r, supplement: false, speech: '' });
      const speech = d.action === 'fix' && !/^更正/.test(d.speech) ? '更正一下：' + d.speech : d.speech;
      this.afterSlow(turn, job, { ...r, supplement: true, speech, ...(d.action === 'fix' ? { fix: true } : {}) });
    });
  }

  // Nexus's own words checked against the meeting record and the slow brain's conclusion, once both the fast
  // answer is spoken and the slow brain is done (it starts before the fast answer exists, so it cannot judge it
  // itself). 10-27: "听到了" was false, the slow brain knew, and nobody heard a correction. A found error is
  // said aloud at the next quiet moment, whatever the question was (user: "说错了必须要更正").
  selfCheckAnswer(turn) {
    if (this.closer && !turn.bypassCloser) return;
    if (!this.selfCheck || turn.selfChecked || turn.kind !== 'answer' || !turn.done || !turn.spoken || !turn.slowResult)
      return;
    turn.selfChecked = true;
    const entries = this.transcript();
    Promise.resolve(
      this.selfCheck({
        answerId: turn.id,
        question: turn.body,
        answer: turn.spoken,
        slow: [turn.slowResult.speech, turn.slowResult.chat].filter(Boolean).join('\n'),
        transcript: this.redact(recentTranscriptText(preferCaptions(entries), { chars: 4000 })),
        silence: silenceNote(entries, { now: this.clock() }),
      }),
    )
      .then((found) => {
        if (found?.speech && this.running) this.queueCorrection(turn, found.speech, 'self_check');
      })
      .catch(() => {});
  }
  // A participant stated a company fact wrongly (user 10-27: "其他人说错的可以举手说，还是要敢说"): Nexus raises its
  // hand and says it at the next quiet moment; the chat already holds the written note with its source.
  raiseCorrection({ speech, topic = '核对一个事实' }) {
    if (!speech || !this.running) return false;
    const job = {
      answerId: 'fact:' + randomUUID(),
      question: '',
      turn: null,
      correction: true,
      others: true,
      noChat: true,
      questionEndedAt: this.clock(),
    };
    const item = {
      job,
      speech: /^更正/.test(speech) ? speech : '更正一下：' + speech,
      readyAt: this.clock(),
      correction: true,
      topic,
    };
    this.slowQueue.push(item);
    this.raiseHand(item, 'participant_fact');
    this.trySlow();
    return true;
  }
  // A spoken notice from the program (room watch: no sound, no transcription), said at the next quiet moment.
  notice(speech, reason = 'notice', { valid = () => true, onStart } = {}) {
    if (!speech || !this.running) return false;
    const agent = this,
      item = {
        job: {
          answerId: 'notice:' + randomUUID(),
          question: '',
          turn: null,
          correction: true,
          noChat: true,
          questionEndedAt: this.clock(),
        },
        speech,
        readyAt: this.clock(),
        correction: true,
        notice: { valid, reason, onStart },
      };
    const handle = {
      get state() {
        const t = item.notice.turn;
        if (item.notice.spoken) return 'spoken';
        if (!agent.running || item.job.cancelled || t?.cancelled || t?.superseded) return 'cancelled';
        if (t?.done) return 'failed';
        return t ? 'speaking' : 'queued';
      },
      cancel() {
        const t = item.notice.turn;
        if (t?.firstAudioAt) return;
        item.job.cancelled = true;
        agent.dropItem(item);
        if (t && agent.turn === t) {
          t.noticeController?.abort();
          t.cancelled = true;
          t.done = true;
          agent.timers.clearTimeout(agent.firstAudioTimer);
          agent.sentenceAllowed = false;
          agent.allowedReplies.clear();
          agent.speaking = false;
          agent.dropGuardAudio();
          agent.player.abort().catch(() => {});
          agent.trySlow();
        }
      },
    };
    item.notice.cancel = handle.cancel;
    this.slowQueue.unshift(item);
    this.emit('notice.queued', { reason });
    this.trySlow();
    return handle;
  }
  queueCorrection(turn, text, from) {
    if (turn.cancelled) return;
    if (turn.closed === 'fix') {
      this.emit('answer.check_folded', { answerId: turn.id, after: 'fix', from });
      return;
    }
    if (this.latestAnswerId !== turn.id) {
      this.retireCorrection(turn, text);
      return;
    }
    if (turn.correctionQueued) return;
    turn.correctionQueued = true;
    const speech = /^更正/.test(text) ? text : '更正一下：' + text;
    this.slowQueue.unshift({
      job: { answerId: turn.id, question: turn.body, turn, correction: true, questionEndedAt: turn.startedAt },
      speech,
      readyAt: this.clock(),
      correction: true,
    });
    this.emit('answer.correction_ready', { answerId: turn.id, speech, from });
    this.trySlow();
  }
  // A follow-up now owns the spoken answer. Old corrections stay available in
  // writing, but cannot arrive late and repeat (or correct) the follow-up.
  retireCorrection(turn, text) {
    if (turn.retiredCorrectionPosted || !this.canUseAnswer(turn)) return;
    turn.retiredCorrectionPosted = true;
    this.toChat({ answerId: turn.id, question: turn.body }, text, 'superseded_correction');
  }
  retireCorrections() {
    for (const item of [...this.slowQueue, ...this.backlog]) {
      if (item.job.answerId === this.latestAnswerId || !item.job.turn || !(item.correction || item.fix)) continue;
      this.dropItem(item);
      this.retireCorrection(item.job.turn, correctionVersion(item.speech, item.chat));
    }
  }

  // ---------- slow brain ----------
  // "The mouth follows the moment, the brain follows the topic." Interruptions stop the voice; the slow
  // brain is cancelled only when its question is withdrawn, continued, corrected
  // with new information (rethought once), or the meeting ends. Every decision is an event with a reason.
  // Everything still to be given: thinking, ready to speak, or held for a newer question's verdict.
  slowWork() {
    const jobs = new Set([
      ...this.slowJobs.values(),
      ...this.slowQueue.map((item) => item.job),
      ...this.backlog.map((item) => item.job),
    ]);
    for (const job of this.slowJobs.values()) if (job.previous?.held && !job.previous.settled) jobs.add(job.previous);
    return [...jobs];
  }
  keepSlow(reason) {
    for (const job of this.slowWork()) this.emit('slow.kept', { answerId: job.answerId, reason });
  }
  cancelSlow(reason, match = () => true) {
    for (const job of [...this.slowJobs.values()])
      if (match(job)) {
        job.cancelled = true;
        this.overflow.delete(job.answerId);
        job.held = null;
        job.controller.abort();
        this.slowJobs.delete(job.answerId);
        this.emit('slow.cancelled', { answerId: job.answerId, toolCallId: job.toolCallId, reason });
        // A held question waiting for this call's verdict is settled as separate (to the chat, not lost),
        // unless everything is being withdrawn.
        if (job.previous && !match(job.previous)) this.settlePrevious(job.previous, 'new', 'follow_up_cancelled');
      }
    // Waiting for the fast answer to end before its closing word: withdrawn too.
    for (const turn of [...this.pendingClose])
      if (turn.slowJob && match(turn.slowJob)) {
        turn.slowJob.cancelled = true;
        this.timers.clearTimeout(turn.closeTimer);
        this.pendingClose.delete(turn);
        this.emit('slow.cancelled', { answerId: turn.id, reason });
      }
    for (const item of [...this.slowQueue, ...this.backlog])
      if (match(item.job)) {
        item.job.cancelled = true;
        this.emit('slow.cancelled', { answerId: item.job.answerId, reason });
        if (!item.correction) this.outcome(item, 'dropped', reason);
      }
    this.slowQueue = this.slowQueue.filter((item) => !item.job.cancelled);
    this.backlog = this.backlog.filter((item) => !item.job.cancelled);
    this.syncHand();
  }
  // Result given in writing instead of speech; nothing is posted when there is nothing to say.
  toChat(job, text, reason) {
    if (job.cancelled || !this.canUseAnswer(job.turn, job.inputSources)) return;
    // The rows the screen could not hold travel in this question's one message (not with a correction note).
    const o = reason !== 'correction_note' && this.overflow.get(job.answerId);
    if (o) {
      this.overflow.delete(job.answerId);
      if (this.canUseAnswer(o.turn, o.sources)) text = [text, o.text].filter(Boolean).join('\n\n');
    }
    this.emit('slow.to_chat', { answerId: job.answerId, reason, chars: String(text || '').length });
    if (!text || !this.onChat) return;
    this.queueChat(job, text, reason);
  }
  queueChat(job, text, reason) {
    if (!this.onChat || !this.canUseAnswer(job.turn, job.inputSources)) return;
    try {
      const receipt = this.onChat({ text, question: job.question, answerId: job.answerId });
      this.emit('chat.text', { answerId: job.answerId, text });
      this.emit('chat.queued', {
        answerId: job.answerId,
        chars: text.length,
        reason,
        queueId: typeof receipt === 'string' ? receipt : null,
      });
      Promise.resolve(receipt)
        .then((result) => {
          if (
            result?.status !== 'posted' ||
            typeof result.messageId !== 'string' ||
            !result.messageId ||
            typeof result.text !== 'string' ||
            !this.canUseAnswer(job.turn, job.inputSources)
          )
            return;
          this.emit('chat.posted', {
            answerId: job.answerId,
            messageId: result.messageId,
            chars: result.text.length,
            reason,
          });
          this.emit('answer.delivered', {
            answerId: job.answerId,
            messageId: result.messageId,
            channel: 'chat',
            status: 'chat_posted',
            text: result.text,
            inputScope: job.turn?.preparedContext,
            inputSources: sourceReferences(job.inputSources ?? job.turn?.sources ?? []),
          });
        })
        .catch(() => this.emit('chat.failed', { answerId: job.answerId, code: 'CHAT_DELIVERY_FAILED' }));
    } catch (error) {
      this.emit('chat.failed', { answerId: job.answerId, code: error.code || 'CHAT_FAILED' });
    }
  }
  // A supplement cut off mid-speech (someone took the floor): the full text goes to the chat.
  supplementToChat(turn, reason) {
    if (turn.chatPosted || !turn.speech || turn.filler) return;
    turn.chatPosted = true;
    if (turn.item && !turn.item.correction) this.outcome(turn.item, 'partly_spoken', reason);
    this.toChat(
      turn.item?.job ?? { answerId: turn.parentId, question: turn.question, turn },
      (reason === 'meeting_left' ? wholeVersion : fullVersion)(turn.item?.speech ?? turn.speech, turn.detail),
      'supplement_interrupted:' + reason,
    );
  }
  // A new question is either a follow-up / correction of the question still being thought about, or a new
  // one. The new slow call decides (it reads the whole meeting and both questions), so the older one keeps
  // running and its result is held until then: merged into the follow-up → dropped; new → posted to the chat.
  // Only the newest pending question within followUpWindowMs can be followed up, and only once.
  relateToPendingSlow(turn) {
    const pending = this.slowWork();
    if (!pending.length) return null;
    const latest = pending.reduce((a, b) => (b.questionEndedAt > a.questionEndedAt ? b : a));
    const previous =
      !latest.rethought && !latest.awaiting && turn.startedAt - latest.questionEndedAt <= this.followUpWindowMs
        ? latest
        : null;
    for (const job of pending) {
      if (job === previous) {
        job.awaiting = turn.id;
        this.emit('slow.kept', { answerId: job.answerId, reason: 'awaiting_relation' });
      } else if (!job.awaiting) {
        job.toChat = true;
        this.emit('slow.kept', { answerId: job.answerId, reason: 'new_question_result_to_chat' });
      }
    }
    // Results already waiting to be spoken: the one that may be followed up is held; the others wait for a gap
    // after the new question (Nexus is a senior participant: the chat is only the fallback, user 10-23).
    for (const item of this.slowQueue.splice(0)) {
      if (item.job === previous)
        previous.held = { speech: item.speech, chat: item.chat || '', topic: item.topic || '' };
      else if (item.correction) this.giveUp(item, 'new_question');
      else this.defer(item, 'new_question');
    }
    return previous;
  }
  // The newer call has said how it relates to the held question.
  settlePrevious(previous, relation, reason) {
    if (!previous || previous.settled || previous.cancelled) return;
    if (previous.light) {
      previous.settled = true;
      return;
    }
    previous.settled = true;
    previous.awaiting = null;
    // Not about this question after all: the held result goes back to the normal rules.
    if (relation === 'not_for_nexus') {
      previous.settled = false;
      this.emit('slow.kept', { answerId: previous.answerId, reason });
      if (previous.held) {
        const held = previous.held;
        previous.held = null;
        if (held.speech) {
          this.slowQueue.push({
            job: previous,
            speech: held.speech,
            chat: held.chat || '',
            topic: held.topic || '',
            readyAt: this.clock(),
          });
          this.trySlow();
        }
      }
      return;
    }
    if (relation === 'follow_up') {
      // The newer answer covers both: the older thought is not given at all.
      if (this.slowJobs.has(previous.answerId)) this.cancelSlow('merged_into_follow_up', (job) => job === previous);
      else {
        previous.cancelled = true;
        this.emit('slow.cancelled', { answerId: previous.answerId, reason: 'merged_into_follow_up' });
      }
      previous.held = null;
      return;
    }
    previous.toChat = true;
    if (previous.held) {
      const held = previous.held;
      previous.held = null;
      this.keepOrPost(previous, held, reason);
    }
  }
  // A thought overtaken by a newer question: something to say waits for a gap; detail alone goes to the chat.
  keepOrPost(job, held, reason) {
    if (job.heldBack) {
      this.outcome({ job }, 'dropped', 'held_back');
      this.emit('slow.cancelled', { answerId: job.answerId, reason: 'held_back' });
      return;
    }
    if (held.speech) {
      this.defer(
        { job, speech: held.speech, chat: held.chat || '', topic: held.topic || '', readyAt: this.clock() },
        reason,
      );
      this.trySlow();
    } else this.postHeld(job, held, reason);
  }
  postHeld(job, held, reason) {
    const text = held.speech ? fullVersion(held.speech, held.chat) : held.chat || '';
    if (held.speech) this.outcome({ job }, 'chat', reason);
    if (text) this.toChat(job, text, reason);
    else this.emit('slow.to_chat', { answerId: job.answerId, reason: 'nothing_to_add', chars: 0 });
  }
  // ---------- the meeting screen: default orb → fast screen → slow screen, each fixed once shown ----------
  drawScreen(turn, board, label) {
    if (this.latestAnswerId !== turn.id) return;
    if (board.kind === 'points') turn.slowPoints = board.points;
    this.onBoard({
      phase: this.speaking ? 'speaking' : 'listening',
      label,
      question: turn.body,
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
  }
  // The slow screen is drawn once. A correction said aloud goes into it: first in it if it is still to come,
  // added once if it is already up, or as the slow screen itself when no other is coming (user 10-26).
  slowScreen(turn, board, label) {
    if (turn.slowBoard) return;
    turn.slowBoard = true;
    const fix = turn.correctionPoint;
    if (fix && board.kind === 'points') board = { ...board, points: [fix, ...(board.points || [])].slice(0, 3) };
    this.drawScreen(turn, board, label);
  }
  correctionOnScreen(turn, speech) {
    const fix = {
      label: '更正',
      text: String(speech)
        .replace(/^更正一下[：:]/, '')
        .slice(0, 70),
    };
    if (turn.slowBoard) {
      if (!turn.correctionShown && this.latestAnswerId === turn.id) {
        turn.correctionShown = true;
        this.onBoard({ points: [fix, ...(turn.slowPoints || [])].slice(0, 3) });
      }
      return;
    }
    turn.correctionPoint = fix;
    if (!this.slowJobs.has(turn.id)) this.slowScreen(turn, { kind: 'points', title: '更正', points: [fix] }, '更正');
  }

  // ---------- late Feishu captions put a misheard question right ----------
  // The question text comes from the realtime voice's own recognizer; Feishu's captions arrive 10-14 s later but
  // get company names right (10-26: "Open up" vs "Tokenhub"). If a caption of that same question names something
  // the question lacked, the slow brain, still thinking, starts over on the corrected question (once).
  onCaption(entry) {
    if (entry?.final === false || !entry?.text) return;
    const job = this.slowJobs.get(this.latestAnswerId);
    if (!job || job.cancelled || job.recaptioned || job.interjection) return;
    const turn = job.turn,
      at = Number(entry.endMs ?? entry.startMs);
    if (!turn?.body || !Number.isFinite(at) || Math.abs(at - turn.startedAt) > 25000) return;
    const caption = correctTerms(this.stripWake(String(entry.text)), this.knownNames()).text.trim();
    const names = [...new Set(this.knownNames())].filter(
      (n) =>
        String(n).length >= 2 &&
        caption.toLowerCase().includes(String(n).toLowerCase()) &&
        !turn.body.toLowerCase().includes(String(n).toLowerCase()),
    );
    if (!names.length || bigramOverlap(caption, turn.body) < 0.3) return;
    job.recaptioned = true;
    this.emit('question.recaptioned', {
      answerId: turn.id,
      from: turn.body.slice(0, 80),
      to: caption.slice(0, 80),
      names: names.slice(0, 3),
    });
    const sources = turn.sources || [],
      entries = this.transcript();
    this.cancelSlow('recaptioned', (j) => j === job);
    turn.body = caption;
    this.startSlow(turn, { sources, entries });
    const next = this.slowJobs.get(turn.id);
    if (next) next.recaptioned = true;
  }

  // ---------- long meetings: the earlier part, condensed for the slow brain ----------
  // After earlierAfterMs of meeting, the record before the slow brain's window is condensed in the background
  // (every earlierEveryMs, when it has grown); an answer uses the last summary and never waits for a new one.
  earlierFor(entries) {
    this.updateEarlier(entries);
    return this.earlier?.text || '';
  }
  resetEarlier() {
    this.earlier = null;
    this.earlierBusy = false;
    this.earlierCheckAt = 0;
    this.earlierToken++;
  }
  updateEarlier(entries) {
    if (!this.summarizeEarlier || this.earlierBusy || !entries?.length) return;
    const times = entries.map((e) => Number(e.payload?.startMs ?? e.startMs)).filter(Number.isFinite);
    if (!times.length || Math.max(...times) - Math.min(...times) < this.earlierAfterMs) return;
    // The part before the slow brain's window, each line marked with the minute of the meeting it was said in.
    const recentLines = recentTranscriptText(entries, { chars: this.slowTranscriptChars })
      .split('\n')
      .filter(Boolean).length;
    const spoken = entries.filter((e) => e.payload?.text ?? e.text),
      start = Math.min(...times);
    const older = spoken
      .slice(0, Math.max(0, spoken.length - recentLines))
      .map((e) => {
        const at = Number(e.payload?.startMs ?? e.startMs),
          who = e.payload?.participantName || e.speaker || '';
        return (
          (Number.isFinite(at) ? '[第' + Math.floor((at - start) / 60000) + '分钟] ' : '') +
          (who ? who + '：' : '') +
          (e.payload?.text ?? e.text)
        );
      })
      .join('\n')
      .trim();
    if (older.length < 1000) return;
    if (this.earlier && older.length < this.earlier.coveredChars) this.earlier = null; // a new meeting
    if (
      this.earlier &&
      (this.clock() - this.earlier.at < this.earlierEveryMs || older.length - this.earlier.coveredChars < 1500)
    )
      return;
    this.earlierBusy = true;
    const started = this.clock();
    // 代际 token 在任务创建时捕获：resetEarlier 之后旧 Promise 的 then/catch/finally 一律失效；
    // 否则旧任务的 finally 会清除新任务的 earlierBusy，旧摘要也会写回新会议。
    const token = this.earlierToken;
    const lineage = {
      sourceEntryIds: spoken.slice(0, Math.max(0, spoken.length - recentLines)).map((e) => e.id ?? null),
      range: {
        basis: 'formatted_upstream_before_redaction',
        start: Math.max(0, older.length - 40000),
        end: older.length,
      },
      previousSummaryAt: this.earlier?.at ?? null,
      previousSummaryHash: this.earlier ? createHash('sha256').update(this.earlier.text).digest('hex') : null,
      previousLineage: this.earlier?.lineage
        ? { sourceEntryIds: this.earlier.lineage.sourceEntryIds, range: this.earlier.lineage.range }
        : null,
    };
    Promise.resolve(this.summarizeEarlier({ text: older.slice(-40000), previous: this.earlier?.text || '' }))
      .then((text) => {
        if (token !== this.earlierToken) return;
        if (!text) return;
        this.earlier = { text, at: this.clock(), coveredChars: older.length, lineage };
        this.emit('earlier.summarized', {
          chars: text.length,
          coveredChars: older.length,
          durationMs: this.clock() - started,
        });
      })
      .catch((error) => {
        if (token !== this.earlierToken) return;
        this.emit('earlier.failed', { code: error?.code || 'SUMMARY_FAILED' });
      })
      .finally(() => {
        if (token !== this.earlierToken) return;
        this.earlierBusy = false;
      });
  }
  thinkingBoard(turn) {
    return turn.searchingWeb
      ? { phase: 'retrieving', label: '正在联网搜索' }
      : { phase: 'thinking', label: '正在思考' };
  }
  startSlow(turn, { sources, entries, previous = null, interjection = false }) {
    if (!this.canUseAnswer(turn, sources)) return;
    if (!this.slowBrain) {
      if (turn.readiness?.action === 'think') {
        turn.researchFailed = true;
        this.emit('slow.failed', { answerId: turn.id, code: 'THINKING_UNAVAILABLE' });
        this.onBoard({ phase: 'error', label: '这次没能核对完成' });
      }
      return;
    }
    // Bounded work: beyond maxSlowRunning thoughts at once, the oldest question is given up.
    while (this.slowJobs.size >= this.maxSlowRunning) {
      const oldest = [...this.slowJobs.values()].reduce((a, b) => (b.startedAt < a.startedAt ? b : a));
      this.cancelSlow('too_many_running', (job) => job === oldest);
    }
    const controller = new AbortController(),
      started = this.clock();
    const job = {
      toolCallId: randomUUID(),
      answerId: turn.id,
      question: turn.body,
      turn,
      controller,
      startedAt: started,
      questionEndedAt: turn.startedAt,
      rethought: Boolean(previous),
      previous,
      interjection,
      toChat: false,
      cancelled: false,
      // An analysis question: the fast answer is short and the slow brain may well have more (deepQuestion).
      deep: deepQuestion(turn.body),
    };
    this.slowJobs.set(turn.id, job);
    this.emit('slow.started', {
      answerId: turn.id,
      toolCallId: job.toolCallId,
      executionCapture: Boolean(this.slowBrain.executionCapture),
      model: this.slowBrain.model || null,
      ...(previous ? { previousOf: previous.answerId } : {}),
    });
    // Always medium (user 10-27): "深入/仔细" no longer raises it; such an ask starts slow thinking instead.
    const effort = 'medium';
    const onRetry = ({ attempt, code, fallbackModel, trace }) => {
      if (job.cancelled) return;
      this.emit('slow.retry', { answerId: turn.id, attempt, code, ...(fallbackModel ? { fallbackModel } : {}), trace });
    };
    // The slow brain reads more than the fast pack holds: the company-wide timeline of recent records too.
    let extra = [];
    try {
      extra = (this.slowExtraSources(turn.body) || []).filter((x) => x && !sources.some((y) => y.id === x.id));
    } catch {}
    job.inputSources = structuredClone([...sources, ...extra]);
    const historical = requestedPeriod(turn.body, { at: turn.startedAt }) !== beijingPeriod(turn.startedAt);
    const deliveryHistory = this.recentDeliveryHistory(turn.id);
    const messageWindow = this.messageWindow
      ? selectDialogue(this.messageWindow(), {
          turnId: turn.id,
          validate: (scope, historySources) => this.validatePreparedContext(scope, historySources),
        })
      : null;
    const inputIsCurrent = () =>
      this.canUseAnswer(turn, job.inputSources) &&
      (!messageWindow ||
        messageWindow.messages.every((message) =>
          this.validatePreparedContext(message.inputScope, message.inputSources ?? []),
        ));
    const validateInput = async ({ signal } = {}) => {
      if (!inputIsCurrent()) return false;
      const historicalSources = (messageWindow?.messages ?? []).flatMap((message) => message.inputSources ?? []);
      if (
        this.revalidateSources &&
        !(await this.revalidateSources([...job.inputSources, ...historicalSources], { signal }))
      )
        return false;
      return inputIsCurrent();
    };
    const executionContext = {
      ...turn.preparedContext,
      turnId: turn.id,
      toolCallId: job.toolCallId,
      conversationId: messageWindow?.conversationId ?? null,
    };
    const onExecution = (record) => this.emit('model.execution', { answerId: turn.id, record });
    job.inputContext = {
      messageWindow,
      validateInput,
      executionContext,
      onExecution,
      deliveryHistory,
      briefing: historical ? meetingInfoOf(this.briefing) : this.briefing,
      transcript:
        recentTranscriptText(preferCaptions(entries), { chars: this.slowTranscriptChars - deliveryHistory.length }) +
        (summaryRequest(turn.body) ? '\n' + responsibilityQuotes(preferCaptions(entries)) : ''),
      earlier: this.earlierFor(preferCaptions(entries)),
      anticipated: historical ? [] : structuredClone(this.anticipated),
    };
    job.inputContext.inputOrigins = {
      briefing: {
        producer: 'runtime_meeting_brief',
        refreshedAt: this.standingBrief?.refreshedAt ?? null,
        availableSources: sourceReferences(this.standingBrief?.entries ?? []),
      },
      transcript: {
        candidateEntryIds: preferCaptions(entries)
          .slice(-64)
          .map((entry) => entry.id ?? null),
        selection: 'recentTranscriptText; actual sent text and reduction range are recorded per attempt',
      },
      summary: this.earlier
        ? {
            producer: 'earlier_summarizer',
            at: this.earlier.at,
            coveredChars: this.earlier.coveredChars,
            lineage: this.earlier.lineage ?? { availability: 'not_recorded_by_legacy_summarizer' },
          }
        : { availability: 'none' },
      intermediate: {
        producer: 'fast_answer_delivery_note',
        turnId: turn.id,
        status: 'delivery_note',
        at: this.clock(),
      },
    };
    this.slowBrain({
      ...job.inputContext,
      sources: structuredClone(job.inputSources),
      question: turn.body,
      silence: silenceNote(entries, { now: this.clock() }),
      previousQuestion: previous && !previous.cancelled ? previous.question : '',
      interjection,
      fastAnswer: this.heardNote(),
      initialAnswerPending: turn.readiness?.action === 'think',
      webRequested: turn.webRequested,
      signal: controller.signal,
      effort,
      hedge: job.deep,
      onRetry,
      onWebLookup: () => {
        if (job.cancelled) return;
        turn.searchingWeb = true;
        if (
          this.turn === turn &&
          !turn.superseded &&
          !turn.cancelled &&
          !this.pttWindow &&
          turn.readiness?.action === 'think'
        )
          this.onBoard(this.thinkingBoard(turn));
      },
      onSearch: (search) => {
        turn.searchingWeb = false;
        if (job.cancelled) return;
        if (
          this.turn === turn &&
          !turn.superseded &&
          !turn.cancelled &&
          !this.pttWindow &&
          turn.readiness?.action === 'think'
        )
          this.onBoard(this.thinkingBoard(turn));
        this.emit('slow.search', {
          answerId: turn.id,
          status: search.status,
          queries: search.queries,
          resultCount: search.sources.length,
          failures: search.failures,
          durationMs: search.endedAt - search.startedAt,
        });
      },
      onHedge: (x) => {
        if (!job.cancelled) this.emit('slow.hedged', { answerId: turn.id, ...x });
      },
    })
      .then((result) => {
        if (job.cancelled) return;
        this.slowJobs.delete(turn.id);
        if (!this.canUseAnswer(turn, job.inputSources)) return;
        if (result.trace) this.emit('slow.trace', { answerId: turn.id, ...result.trace });
        this.emit('slow.finished', {
          answerId: turn.id,
          toolCallId: job.toolCallId,
          supplement: result.supplement,
          relation: result.relation,
          durationMs: this.clock() - started,
          model: result.metrics,
        });
        // An interjection is answered only when it adds to or corrects the question; otherwise Nexus stays out.
        if (interjection && result.relation !== 'follow_up') {
          if (previous) this.settlePrevious(previous, 'not_for_nexus', 'interjection_' + result.relation);
          this.emit('slow.cancelled', {
            answerId: turn.id,
            reason: result.relation === 'not_for_nexus' ? 'not_for_nexus' : 'unaddressed_new_question',
          });
          return;
        }
        if (interjection) this.latestAnswerId = turn.id;
        if (result.supplement) this.emit('answer.evidence', { answerId: turn.id, evidence: result.evidence || [] });
        if (previous) this.settlePrevious(previous, result.relation, 'new_question');
        if (turn.readiness?.action === 'think') {
          turn.deferredResult = { job, result };
          turn.slowJob = job;
          turn.slowFull = result;
          this.pendingClose.add(turn);
          this.releaseDeferred(turn);
          return;
        }
        turn.slowResult = { speech: result.speech || '', chat: result.chat || '' };
        // Paths the closing word does not cover (held, overtaken, interjections, deep) keep the separate self check.
        if (!this.closer || job.awaiting || job.toChat || interjection || turn.kind !== 'answer') {
          turn.bypassCloser = true;
          this.selfCheckAnswer(turn);
        }
        // A newer question may still say it follows up this one: hold the whole result until then.
        if (job.awaiting) {
          job.held = { speech: result.supplement ? result.speech : '', chat: result.chat, topic: result.topic || '' };
          this.emit('slow.kept', { answerId: turn.id, reason: 'held_for_relation' });
          return;
        }
        // Another question came first: the screen stays on the new one; what there is to say waits for a gap.
        if (job.toChat) {
          this.keepOrPost(
            job,
            { speech: result.supplement ? result.speech : '', chat: result.chat, topic: result.topic || '' },
            'new_question',
          );
          return;
        }
        // At most one chat message per question. Nothing to say aloud: the detail goes now. Something to say:
        // the detail waits for it — posted after it was said, or together with it if it never gets said.
        // No ontology this time, yet the fast answer gave numbers or dates, and the slow brain added nothing:
        // one line in the chat so they are not taken as company facts (replay C03).
        if (!result.chat && !result.supplement && !(sources || []).some(fromWorld)) {
          if (turn.done) this.remindUnbacked(turn, job);
          else turn.unbackedJob = job;
        }
        // The visual stands on its own: show it even when no spoken supplement is worth saying.
        if (result.board && !turn.visualShown) {
          turn.slowPending = Boolean(result.supplement || result.chat);
          this.postOverflow(turn, result.board, job.inputSources);
          // One screen per question: deeper points are added under the fast answer's first point, not swapped in.
          const board =
            result.board.kind === 'points' && turn.boardPoints?.length
              ? { ...result.board, points: [turn.boardPoints[0], ...(result.board.points || [])].slice(0, 3) }
              : result.board;
          this.slowScreen(turn, board, result.supplement ? '深入看法' : '一起看');
        }
        if (turn.correctionPoint && !turn.slowBoard)
          this.slowScreen(turn, { kind: 'points', title: '更正', points: [turn.correctionPoint] }, '更正');
        // One closing word per question (user 10-28): once the fast answer is spoken, say nothing, add, or correct.
        if (!turn.bypassCloser) {
          turn.slowJob = job;
          turn.slowFull = result;
          this.pendingClose.add(turn);
          this.closeTurn(turn);
          return;
        }
        this.afterSlow(turn, job, result);
      })
      .catch((error) => {
        if (job.cancelled || controller.signal.aborted) return;
        this.slowJobs.delete(turn.id);
        // Without a verdict the held question is treated as separate: its result goes to the chat, not lost.
        if (previous) this.settlePrevious(previous, interjection ? 'not_for_nexus' : 'new', 'follow_up_failed');
        // Two failed attempts: Nexus says nothing more about it.
        if (error.trace) this.emit('slow.trace', { answerId: turn.id, ...error.trace });
        this.emit('slow.failed', {
          answerId: turn.id,
          toolCallId: job.toolCallId,
          code: error.code || 'SLOW_FAILED',
          ...(error.errors ? { channels: error.errors } : {}),
        });
        if (turn.readiness?.action === 'think') {
          turn.researchFailed = true;
          this.onBoard({ phase: 'error', label: '这次没能核对完成' });
        }
        this.flushOverflow(turn.id);
        turn.slowResult = { speech: '', chat: '', failed: true };
        this.selfCheckAnswer(turn);
      });
  }
  // A ready conclusion is said (user 10-23: the slow brain's thinking is meant to be heard; the chat is only
  // the fallback). Right after the fast answer it follows on; later, or once others talk, Nexus raises a hand
  // and speaks at a gap; a thought overtaken by a newer question waits in the backlog for a gap after it.
  // The chat gets it only when no gap came for raiseExpireMs, Nexus leaves, speaking failed, or the room
  // said "先不展开". "停 / 算了" drops it.
  trySlow() {
    this.timers.clearTimeout(this.slowTimer);
    this.syncHand();
    const fromBacklog = !this.slowQueue.length;
    const item = this.slowQueue[0] || this.backlog[0];
    if (!this.running) return;
    if (!item) {
      if (this.waitingGapItem) {
        this.waitingGapItem = null;
        if (!this.speaking && !this.feeding && (!this.turn || this.turn.done))
          this.onBoard({ phase: 'listening', label: '继续听会' });
      }
      return;
    }
    if (item.job.voicePaused || item.job.turn?.voicePaused) {
      this.dropItem(item);
      if (!item.job.noChat && this.canUseAnswer(item.job.turn, item.job.inputSources))
        this.giveUp(item, 'speech_paused');
      return this.trySlow();
    }
    if (this.waitForSpeechGap) return this.trySpeechGap(item, fromBacklog);
    const job = item.job,
      now = this.clock();
    if (item.correction) {
      if (item.notice && (job.cancelled || !item.notice.valid())) {
        job.cancelled = true;
        this.dropItem(item);
        return this.trySlow();
      }
      if (!item.notice && now - item.readyAt > this.correctionExpireMs) {
        this.dropItem(item);
        if (!job.noChat) this.toChat(job, item.speech, 'correction_expired');
        this.syncHand();
        return this.trySlow();
      }
      const busy =
        this.speaking ||
        (this.turn && !this.turn.done) ||
        (this.feeding && this.heard) ||
        Boolean(this.bargeSeg && !this.bargeSeg.ignored);
      if (busy || now - this.lastVoiceAt < (job.others ? this.raisedQuietMs : this.slowQuietMs)) {
        this.slowTimer = this.timers.setTimeout(() => this.trySlow(), 300);
        return;
      }
      return this.speakQueued(item, { prefix: '', ...(job.others ? { via: 'raised_correction' } : {}) });
    }
    // Since Nexus's answer ended (or was cut off), has someone else said something real?
    const answeredAt = job.turn.timing?.endedAt ?? job.turn.timing?.interruptedAt ?? job.questionEndedAt;
    const busy =
      this.speaking ||
      (this.turn && !this.turn.done) ||
      (this.feeding && this.heard) ||
      Boolean(this.bargeSeg && !this.bargeSeg.ignored);
    const wait = () => {
      this.slowTimer = this.timers.setTimeout(() => this.trySlow(), 300);
    };
    // The conversation went to another question: this thought waits in the backlog for a gap after it.
    if (!fromBacklog && (job.toChat || this.latestAnswerId !== job.answerId)) {
      this.dropItem(item);
      this.defer(item, 'topic_changed');
      return this.trySlow();
    }
    // A result more than slowGiveUpMs after the question: not straight on, a raised hand.
    if (!item.raised && item.readyAt - job.questionEndedAt > this.slowGiveUpMs) this.raiseHand(item, 'result_too_late');
    // Hand raised (Nexus is a member of the meeting, not a footnote in the chat): spoken when someone calls
    // on it (speakRaised), else at the first natural pause; only after raiseExpireMs without one, the chat.
    if (item.raised) {
      if (now - item.raisedAt > this.raiseExpireMs) {
        this.dropItem(item);
        this.giveUp(item, 'never_got_a_gap');
        return this.trySlow();
      }
      // A backlog thought waits until the newer question has been answered in full.
      if (fromBacklog && this.slowJobs.has(this.latestAnswerId)) return wait();
      // Others were discussing: wait for a clear end of their round (raisedQuietMs), then step in with
      // "我补一句"; a barge-in stops it like any supplement and the rest goes to the chat.
      const discussed = this.othersSpoke(item);
      if (busy || now - this.lastVoiceAt < (discussed ? this.raisedQuietMs : this.slowQuietMs)) return wait();
      return this.speakQueued(item, {
        prefix: discussed ? (item.topic ? '关于刚才的「' + item.topic + '」，' : '我补一句，') : '',
        via: 'raised_pause',
      });
    }
    // The window: a fact question within slowAfterAnswerMs of the end of the fast answer (a 20 s fast answer
    // used to eat the whole window); an analysis question, whose fast answer is one sentence, until
    // slowDeepWindowMs after the question (thinking takes up to 25 s, 95th percentile). slowSpeakWindowMs
    // caps a fast answer that never came.
    const answerEnd = job.turn.timing?.endedAt ?? job.turn.timing?.interruptedAt;
    const late = job.deep
      ? now - job.questionEndedAt > this.slowDeepWindowMs &&
        (answerEnd == null ? job.turn.done : now - answerEnd > this.slowAfterAnswerMs)
      : answerEnd != null
        ? now - answerEnd > this.slowAfterAnswerMs
        : job.turn.done && now - job.questionEndedAt > this.slowSpeakWindowMs;
    // Too late, or someone else is talking now: raise a hand instead of dropping it into the chat.
    if (late || this.floorTakenAt >= answeredAt) {
      this.raiseHand(item, late ? 'too_late' : 'floor_taken');
      return wait();
    }
    // When the fast mouth gave nothing, the slow result speaks as soon as nobody else is being answered.
    const quiet = job.turn.fastFailed || now - this.lastVoiceAt >= this.slowQuietMs;
    if (busy || !quiet) return wait();
    const latest =
      job.interjection ||
      Boolean(
        this.turn && (this.turn.id === job.answerId || (this.turn.filler && this.turn.parentId === job.answerId)),
      );
    // Straight after its own fast answer it simply goes on, in its own words (10-28: a fixed "具体来说，" 13 times
    // sounded mechanical); later, after others spoke, it names the topic it is returning to.
    return this.speakQueued(item, {
      prefix: latest ? '' : item.topic ? '关于刚才「' + item.topic + '」，' : '',
      via: 'after_answer',
    });
  }
  trySpeechGap(item, fromBacklog) {
    const { job } = item;
    const now = this.clock();
    if (job.cancelled || job.turn?.cancelled || (item.notice && !item.notice.valid())) {
      this.dropItem(item);
      return this.trySlow();
    }
    const expiresAt = item.readyAt + (item.correction ? this.correctionExpireMs : this.raiseExpireMs);
    if (now >= expiresAt) {
      this.dropItem(item);
      if (item.notice || !job.noChat) this.giveUp(item, 'never_got_a_gap');
      return this.trySlow();
    }
    if (!item.correction && !fromBacklog && (job.toChat || this.latestAnswerId !== job.answerId)) {
      this.defer(item, 'topic_changed');
      return this.trySlow();
    }
    const busy =
      this.speaking ||
      (this.turn && !this.turn.done) ||
      this.pttHeld ||
      this.pttWindow ||
      (this.feeding && this.heard) ||
      Boolean(this.bargeSeg && !this.bargeSeg.ignored) ||
      (fromBacklog && this.slowJobs.has(this.latestAnswerId));
    const lastVoiceAt = Number.isFinite(this.lastVoiceAt) ? this.lastVoiceAt : item.readyAt;
    const quietRemaining = this.slowQuietMs - (now - lastVoiceAt);
    if (busy || quietRemaining > 0) {
      if (busy) this.waitingGapItem = null;
      else if (this.waitingGapItem !== item) {
        this.waitingGapItem = item;
        this.onBoard({ phase: 'waiting', label: '等待发言' });
      }
      const nextCheck = busy ? 300 : Math.min(300, quietRemaining);
      this.slowTimer = this.timers.setTimeout(() => this.trySlow(), Math.min(nextCheck, expiresAt - now));
      return;
    }
    this.waitingGapItem = null;
    this.onBoard({ phase: 'preparing', label: '准备发言' });
    const prefix = item.correction ? '' : this.returnPrefix(item);
    return this.speakQueued(item, { prefix, via: 'quiet_gap' });
  }
  // Waits for a gap after a newer question (raised hand on screen); never dropped into the chat just for that.
  defer(item, reason) {
    this.dropItem(item);
    this.backlog.push(item);
    this.emit('slow.deferred', { answerId: item.job.answerId, reason });
    if (!this.waitForSpeechGap && !item.raised) {
      item.raised = true;
      item.raisedAt = this.clock();
      this.emit('slow.hand_raised', { answerId: item.job.answerId, reason });
      this.showHand(item);
    }
  }
  dropItem(item) {
    this.slowQueue = this.slowQueue.filter((x) => x !== item);
    this.backlog = this.backlog.filter((x) => x !== item);
    this.syncHand();
  }
  // The raised hand is seen (10-26 live test: a corner label went unnoticed): a large badge on the screen that
  // stays until it is spoken or given up, and one line in the meeting chat when the hand goes up.
  showHand(item) {
    this.syncHand();
    if (this.raiseNotice && this.onChat && !item.noticed) {
      item.noticed = true;
      this.queueChat(
        { ...item.job, question: '' },
        '✋ Nexus 有一个判断' + (item.topic ? '（关于「' + item.topic + '」）' : '') + '，叫我「Nexus 你说」',
        'hand_raised',
      );
    }
  }
  syncHand() {
    // Only while no newer question is being handled (user 10-26): a new question takes the screen entirely.
    const latest = this.latestAnswerId,
      newer = (i) =>
        i.job.answerId !== latest &&
        (this.slowJobs.has(latest) ||
          (this.turn && !this.turn.done) ||
          (this.feeding && this.heard) ||
          this.slowQueue.some((x) => x.job.answerId === latest && !x.raised));
    const up = [...this.slowQueue, ...this.backlog].find(
      (i) => i.raised && (!i.correction || i.job.others) && (i.job.others || !newer(i)),
    );
    this.visibleRaisedItem = up || null;
    const hand = up ? { topic: up.topic || '' } : null;
    if (JSON.stringify(hand) !== JSON.stringify(this.handShown ?? null)) {
      this.handShown = hand;
      this.onBoard({ hand });
    }
  }
  // Nexus is leaving: what it never got to say goes to the chat now (one message each).
  flushUnspoken(reason) {
    for (const item of [...this.slowQueue, ...this.backlog]) {
      this.dropItem(item);
      this.giveUp(item, reason);
    }
    // A conclusion still waiting for its closing word goes in whole too (replay C35, r53).
    for (const turn of [...this.pendingClose]) {
      const job = turn.slowJob,
        r = turn.slowFull;
      this.pendingClose.delete(turn);
      if (!r || turn.closed || job.flushed || job.cancelled) continue;
      job.flushed = true;
      job.cancelled = true;
      this.timers.clearTimeout(turn.closeTimer);
      this.outcome({ job }, 'chat', reason);
      this.toChat(job, wholeVersion(r.supplement ? r.speech : '', r.chat), reason);
    }
  }
  // Where each slow conclusion ended up (for the spoken rate): spoken / partly_spoken / chat / dropped.
  outcome(item, outcome, reason) {
    const job = item.job;
    if (!job) return;
    if (job.outcomeSent) return;
    job.outcomeSent = true;
    if (outcome === 'dropped') this.overflow.delete(job.answerId);
    if (item.deep) this.settleDeep(item.deep, outcome, reason);
    this.emit('slow.outcome', {
      answerId: job.answerId,
      outcome,
      reason,
      raised: Boolean(item.raised),
      waitedMs: item.readyAt != null ? this.clock() - item.readyAt : null,
      sinceQuestionMs: job.questionEndedAt != null ? this.clock() - job.questionEndedAt : null,
    });
  }
  raiseHand(item, reason) {
    if (this.waitForSpeechGap || item.raised) return;
    item.raised = true;
    item.raisedAt = this.clock();
    this.emit('slow.hand_raised', { answerId: item.job.answerId, reason });
    this.showHand(item);
  }
  // Someone calls on Nexus ("Nexus，你说", the name alone, or an empty press of the button) while its hand is
  // up: it speaks right away.
  raisedItem() {
    const candidates = [...this.slowQueue, ...this.backlog].filter(
      (i) => i.raised && !i.job.cancelled && !i.job.outcomeSent && this.clock() - i.raisedAt <= this.raiseExpireMs,
    );
    return candidates.includes(this.visibleRaisedItem) ? this.visibleRaisedItem : candidates[0] || null;
  }
  calledTurnPending() {
    return this.turn?.kind === 'slow' && this.turn.via === 'called_on' && !this.turn.done;
  }
  holdCalledBeforeAudio() {
    if (!this.calledTurnPending() || this.turn.firstAudioAt) return false;
    const turn = this.turn;
    if (!turn.callHold) {
      let resolve;
      const promise = new Promise((r) => (resolve = r));
      turn.callHold = { promise, resolve };
    }
    this.timers.clearTimeout(this.firstAudioTimer);
    this.emit('slow.hand_invitation_waiting', { answerId: turn.parentId });
    return true;
  }
  resumeCalledTurn() {
    const turn = this.turn,
      hold = turn?.callHold;
    if (!hold) return;
    turn.callHold = null;
    this.closeWindow('hand_invitation_repeated');
    if (!turn.firstAudioAt) this.watchFirstAudio(turn);
    hold.resolve();
  }
  speakRaised({ invitation = '' } = {}) {
    const item = this.raisedItem();
    if (!item || this.speaking) return false;
    this.emit('slow.hand_called', {
      answerId: item.job.answerId,
      invitation: String(invitation).slice(0, 120),
      topic: item.topic || '',
    });
    this.speakQueued(item, { prefix: this.returnPrefix(item), via: 'called_on' });
    return true;
  }
  // "回到刚才「X」，" (X = the slow brain's topic name, never the raw question) only when someone else has spoken since Nexus's answer; straight after its own words it just
  // goes on (replay: no "我的判断是" either — the slow brain's first sentence is the judgement).
  othersSpoke(item) {
    const job = item.job,
      answeredAt = job.turn.timing?.endedAt ?? job.turn.timing?.interruptedAt ?? job.questionEndedAt;
    return this.floorTakenAt >= answeredAt;
  }
  returnPrefix(item) {
    return this.othersSpoke(item) && item.topic ? '关于刚才的「' + item.topic + '」，' : '';
  }
  // "等一下，我插一句，这个先不展开": the room asked Nexus to hold its thought on the current question. A raised
  // hand or a waiting supplement is withdrawn, neither said nor posted (doc 10-25); a thought still running too.
  holdBack(entry) {
    const text = String(entry?.text || '').replace(/[\s\p{P}]+/gu, '');
    if (entry?.final === false || entry.startMs === this.lastStopStart || !holdBackWords.test(text)) return false;
    if (this.feeding && this.pttHeld) return false;
    const hasAnswer = this.speaking || (this.turn && !this.turn.done) || this.slowWork().length;
    if (!hasAnswer) return false;
    this.lastStopStart = entry.startMs;
    if (withdrawOnly.test(text)) this.withdrawCurrent();
    else this.hush('spoken_pause');
    return true;
  }
  // ---------- slow thinking (TKOS Chat), asked for explicitly ----------
  // Runs alongside the fast mouth and the slow brain; never blocks them. Not with outside people present, and at
  // most one at a time. When it is ready it goes the raised-hand way: said at a gap, else to the chat.
  startDeep(turn, { sources, entries }) {
    if (!this.deepThink || !deepAsk.test(turn.body)) return false;
    if (!this.companyAvailable()) {
      this.emit('deep.skipped', { answerId: turn.id, reason: 'company_closed' });
      return false;
    }
    if (this.deepThink.busy()) {
      this.emit('deep.skipped', { answerId: turn.id, reason: 'busy' });
      return false;
    }
    const entry = {
      answerId: turn.id,
      question: turn.body,
      startedAt: this.clock(),
      finishedMs: null,
      withinLimit: false,
      outcome: null,
    };
    this.deepLog.push(entry);
    if (this.deepLog.length > 50) this.deepLog.shift();
    this.emit('deep.started', { answerId: turn.id });
    const all = preferCaptions(entries);
    const inputSources = structuredClone(sources);
    const validateInput = async ({ signal } = {}) =>
      this.canUseAnswer(turn, inputSources) &&
      (!this.revalidateSources || (await this.revalidateSources(inputSources, { signal }))) &&
      this.canUseAnswer(turn, inputSources);
    this.deepThink
      .run({
        answerId: turn.id,
        question: turn.body,
        meeting: meetingInfoOf(this.briefing),
        briefing: this.briefing,
        brief: this.briefing,
        sources: inputSources,
        executionContext: { ...turn.preparedContext, turnId: turn.id },
        validateInput,
        onExecution: (record) => this.emit('model.execution', { answerId: turn.id, record }),
        transcript: [this.earlierFor(all), recentTranscriptText(all, { chars: 60000 })].filter(Boolean).join('\n\n'),
      })
      .then(
        (result) => this.deepReady(turn, entry, result),
        (error) => this.deepFailed(turn, entry, error),
      );
    return true;
  }
  deepReady(turn, entry, result) {
    const record = result.record;
    entry.finishedMs = this.clock() - entry.startedAt;
    entry.withinLimit = true;
    entry.record = record;
    this.emit('deep.finished', {
      answerId: turn.id,
      ms: entry.finishedMs,
      runId: record.runId,
      conversationId: record.conversationId,
      timing: record.timing,
    });
    // The meeting is over: this version only logs it.
    if (!this.running) return this.settleDeep(entry, 'meeting_ended', 'closed');
    if (!this.canUseAnswer(turn)) return this.settleDeep(entry, 'cancelled', 'source_context_changed');
    const job = { answerId: turn.id, question: turn.body, turn, questionEndedAt: turn.startedAt };
    // Raised hand straight away: minutes have passed, the room has moved on.
    const item = {
      job,
      speech: result.speech,
      chat: result.chat || '',
      topic: result.topic || '',
      boards: result.boards || [],
      maxChars: 200,
      deep: entry,
      readyAt: this.clock(),
    };
    if (!result.speech) {
      this.settleDeep(entry, 'chat', 'nothing_to_say');
      if (result.chat) this.toChat(job, result.chat, 'deep_written');
      return;
    }
    if (this.latestAnswerId === turn.id) this.slowQueue.push(item);
    else this.backlog.push(item);
    this.raiseHand(item, 'deep_ready');
    this.trySlow();
  }
  deepFailed(turn, entry, error) {
    const record = error.record || {};
    entry.finishedMs = this.clock() - entry.startedAt;
    entry.record = record;
    this.emit('deep.failed', {
      answerId: turn.id,
      code: error.code || 'DEEP_FAILED',
      reason: error.reason || null,
      runId: record.runId || null,
      conversationId: record.conversationId || null,
      timing: record.timing || null,
    });
    // Someone said stop, or the meeting ended: nothing more. A real failure is said in the chat, never silent.
    if (error.code === 'DEEP_CANCELLED' || !this.running || !this.canUseAnswer(turn))
      return this.settleDeep(entry, 'cancelled', error.reason || 'cancelled');
    this.settleDeep(entry, 'failed', error.code || 'DEEP_FAILED');
    const short = String(turn.body).slice(0, 30);
    this.toChat(
      { answerId: turn.id, question: turn.body },
      error.code === 'DEEP_TIME_LIMIT'
        ? '深入查「' + short + '」这次没在 5 分钟内查完，先以会上已经说的为准。'
        : '深入查「' + short + '」这次没查成，先以会上已经说的为准。',
      'deep_failed',
    );
  }
  // Once per deep thought: its outcome (said, chat, failed, cancelled, never said) and the whole record for the trace.
  settleDeep(entry, outcome, reason) {
    if (entry.outcome) return;
    entry.outcome = outcome;
    this.emit('deep.outcome', {
      answerId: entry.answerId,
      outcome,
      reason,
      ms: entry.finishedMs,
      record: entry.record || null,
    });
  }
  // Up to two screens: the first as it starts speaking, the second about halfway through.
  deepScreens(turn, boards) {
    const show = (board) =>
      this.onBoard({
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
      this.timers.setTimeout(
        () => {
          if (this.turn === turn && !turn.done) show(boards[1]);
        },
        Math.min(30000, Math.max(4000, turn.speech.length * 110)),
      );
  }
  deepReport() {
    return { ...deepSummary(this.deepLog), limitMs: this.deepThink?.limitMs ?? null };
  }
  resetDeep() {
    this.deepThink?.reset();
    this.deepLog = [];
  }
  // Not said: one chat message with the judgement and the detail together.
  giveUp(item, reason) {
    if (item.notice) {
      item.job.cancelled = true;
      return;
    }
    if (!item.correction) this.outcome(item, 'chat', reason);
    this.toChat(
      item.job,
      item.correction ? item.speech : (reason === 'meeting_left' ? wholeVersion : fullVersion)(item.speech, item.chat),
      reason,
    );
  }
  // Every deep thought (supplement) is also left in the chat once, as its full written version — longer than
  // what was said, and it may repeat it (user 10-25: the meeting chat is quiet and keeps it for people to check).
  // A spoken correction is written down too ("更正一下"), outside that one message.
  postDetail(turn) {
    if (turn.chatPosted) return;
    if (turn.item?.correction && turn.item.job.noChat) {
      turn.chatPosted = true;
      return;
    }
    if (turn.item?.correction) {
      turn.chatPosted = true;
      this.toChat(turn.item.job, turn.speech, 'correction_note');
      return;
    }
    turn.chatPosted = true;
    // A correction from the closing word is also written down, ahead of the detail (replay C12, r53).
    this.toChat(
      turn.item?.job ?? { answerId: turn.parentId, question: turn.question, turn },
      (turn.item?.fix ? correctionVersion : fullVersion)(turn.item?.speech ?? turn.speech, turn.detail),
      turn.item?.fix ? 'correction_and_detail' : 'full_version',
    );
  }
  // An analysis question: the screen says Nexus is still thinking while the slow brain works. The fast mouth
  // promises nothing (user 10-26 evening: a promise made before the thinking is done only digs a hole); the slow
  // brain decides on its own whether to add, follows on if the moment allows, else raises a hand.
  awaitDeep(turn) {
    const job = this.slowJobs.get(turn.id);
    if (!job || !job.deep) return;
    this.onBoard({ label: '正在深入分析' });
  }
  speakQueued(item, { prefix = '', filler = false, queued = true, via = 'after_answer' } = {}) {
    const job = item.job,
      now = this.clock();
    if (queued) this.dropItem(item);
    this.closeWindow('slow_supplement');
    // Spoken words at most speechMaxChars, the prefix included (user's choice 2026-10-22: 150). Cut at a sentence end;
    // what did not fit leads the detail in the chat.
    const whole = item,
      fit = fitSpeech(item.speech, (item.maxChars || this.speechMaxChars) - prefix.length);
    if (fit.rest) {
      this.emit('supplement.trimmed', { answerId: job.answerId, chars: item.speech.length, kept: fit.text.length });
    }
    const text = prefix + fit.text;
    const turn = {
      id: randomUUID(),
      parentId: job.answerId,
      kind: 'slow',
      firstAnswer: Boolean(whole.firstAnswer),
      filler,
      via,
      item: filler ? null : whole,
      question: job.question,
      speech: text,
      detail: item.chat || '',
      startedAt: now,
      timing: {},
      spoken: '',
      done: false,
      allowDefault: true,
    };
    if (item.notice) item.notice.turn = turn;
    this.turn = turn;
    this.allowedReplies.clear();
    this.muted = false;
    try {
      if (!this.rt?.ready && !(this.renderPreparedSpeech && !filler && !item.notice))
        throw Error('Realtime unavailable');
      this.emit(item.notice ? 'notice.started' : filler ? 'supplement.filler' : 'supplement.started', {
        answerId: job.answerId,
        turnId: turn.id,
        ...(item.notice ? { reason: item.notice.reason } : { text }),
      });
      if (item.notice && this.renderReceipt) {
        turn.controlledNotice = true;
        this.watchFirstAudio(turn);
        turn.noticePending = this.playControlledNotice(turn);
        return;
      }
      if (this.renderPreparedSpeech && !filler) {
        turn.controlledPrepared = true;
        turn.preparedContext = job.turn?.preparedContext ?? this.capturePreparedContext();
        if (fit.rest) turn.detail = wholeVersion(item.speech, item.chat);
        turn.preparedValid = () => {
          try {
            return this.validatePreparedContext(
              turn.preparedContext,
              job.inputSources ?? job.turn?.sources ?? [],
              job.inputContext || null,
            );
          } catch {
            return false;
          }
        };
        if (!turn.preparedValid()) {
          this.cancelPrepared(turn, 'source_context_changed');
          return;
        }
        if (item.correction && job.turn) this.correctionOnScreen(job.turn, item.speech);
        if (item.boards?.length) this.deepScreens(turn, item.boards);
        this.watchFirstAudio(turn);
        turn.preparedPending = this.playPreparedSpeech(turn);
        return;
      }
      if (item.correction && job.turn) this.correctionOnScreen(job.turn, item.speech);
      if (item.boards?.length) this.deepScreens(turn, item.boards);
      // Live probe: a text query carrying the supplement is the only reliable way to speak
      // later in the same voice (ChatTTSText without a fresh query is silent).
      this.rt.textQuery(relay(text));
      this.watchFirstAudio(turn);
    } catch {
      turn.done = true;
      // The fallback microphone has no cancellation handle. Health notices stay
      // receiver-owned and retry later instead of leaking speech after leave/stop.
      if (whole.notice) {
        this.emit('notice.outcome', { reason: whole.notice.reason, outcome: 'failed' });
        return;
      }
      // Neither voice could say it: the thought is not lost, it goes to the chat.
      if (filler) return;
      const toChat = () => this.giveUp(whole, 'speak_failed');
      if (!this.speakFallback) toChat();
      else
        this.speakFallback(text)
          .then(() => {
            this.metrics.slowSpoken++;
            if (whole.notice && !turn.cancelled && !job.cancelled && this.running) whole.notice.spoken = true;
            if (!whole.correction) this.outcome(whole, 'spoken', 'fallback_voice');
            this.emit('answer.supplement_spoken', { answerId: job.answerId, text, fallback: true });
          })
          .catch(toChat);
    }
  }

  cancelPrepared(turn, reason) {
    turn.preparedController?.abort();
    turn.cancelled = true;
    turn.done = true;
    if (this.turn === turn) {
      this.timers.clearTimeout(this.firstAudioTimer);
      this.sentenceAllowed = false;
      this.speaking = false;
      this.allowedReplies.clear();
      this.player.abort().catch(() => {});
    }
    if (turn.item) this.outcome(turn.item, 'dropped', reason);
    this.emit('supplement.literal_cancelled', { answerId: turn.parentId, reason });
  }
  preparedToChat(turn, reason) {
    if (turn.preparedChatSent) return;
    turn.preparedChatSent = true;
    if (turn.kind === 'answer') {
      this.toChat({ answerId: turn.id, question: turn.body }, turn.speech, reason);
      return;
    }
    const item = turn.item;
    if (!item || item.job.noChat) return;
    this.outcome(item, 'chat', reason);
    this.toChat(item.job, wholeVersion(item.speech, item.chat), reason);
  }
  async playPreparedSpeech(turn) {
    const controller = new AbortController();
    turn.preparedController = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    let started = false;
    const current = () =>
      this.running && this.turn === turn && !turn.done && !turn.cancelled && !turn.superseded && !signal.aborted;
    this.emit('supplement.literal_requested', { answerId: turn.parentId, chars: turn.speech.length });
    try {
      await abortable(
        () =>
          this.renderPreparedSpeech(turn.speech, {
            signal,
            onAudio: async (buf) => {
              if (!current()) throw Object.assign(Error('Prepared speech cancelled'), { name: 'AbortError' });
              if (!turn.preparedValid()) {
                this.cancelPrepared(turn, 'source_context_changed');
                throw Object.assign(Error('Prepared source changed'), { name: 'AbortError' });
              }
              if (!started && turn.via === 'quiet_gap' && this.clock() - this.lastVoiceAt < this.slowQuietMs) {
                turn.done = true;
                this.timers.clearTimeout(this.firstAudioTimer);
                this.slowQueue.unshift(turn.item);
                controller.abort();
                this.trySlow();
                return;
              }
              if (!started) {
                started = true;
                this.onSentenceStart(
                  { tts_type: 'controlled_prepared', text: turn.speech, reply_id: 'prepared:' + turn.id },
                  true,
                );
              }
              this.onAudio(buf, true);
              await this.audioChain;
            },
          }),
        signal,
      );
      if (!current()) return;
      if (!started) throw Error('Prepared speech has no audio');
      this.onTtsEnded({ reply_id: 'prepared:' + turn.id }, true);
    } catch (error) {
      if (this.turn !== turn || turn.done || turn.cancelled || turn.superseded || !this.running) return;
      turn.done = true;
      this.sentenceAllowed = false;
      this.speaking = false;
      this.timers.clearTimeout(this.firstAudioTimer);
      await this.player.abort().catch(() => {});
      this.emit('supplement.literal_failed', {
        answerId: turn.parentId,
        code: typeof error.code === 'string' ? error.code : 'LITERAL_TTS_FAILED',
      });
      if (turn.preparedValid()) this.preparedToChat(turn, 'literal_tts_failed');
      else this.cancelPrepared(turn, 'source_context_changed');
      this.trySlow();
    }
  }

  async playControlledNotice(turn) {
    const controller = new AbortController();
    turn.noticeController = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    let started = false;
    const valid = () =>
      this.running && this.turn === turn && !turn.done && !turn.cancelled && !turn.superseded && !signal.aborted;
    try {
      await abortable(
        () =>
          this.renderReceipt(turn.speech, {
            signal,
            onAudio: async (buf) => {
              if (!valid()) throw Object.assign(Error('Notice cancelled'), { name: 'AbortError' });
              if (!turn.firstAudioAt && !turn.item.notice.valid()) {
                turn.item.notice.cancel();
                throw Object.assign(Error('Notice recovered'), { name: 'AbortError' });
              }
              if (!started) {
                started = true;
                this.onSentenceStart(
                  { tts_type: 'controlled_notice', text: turn.speech, reply_id: 'notice:' + turn.id },
                  true,
                );
              }
              this.onAudio(buf, true);
              await this.audioChain;
            },
          }),
        signal,
      );
      if (!valid()) return;
      if (!started) throw Error('Notice has no audio');
      this.onTtsEnded({ reply_id: 'notice:' + turn.id }, true);
    } catch {
      if (this.turn !== turn || turn.done || turn.cancelled || turn.superseded || !this.running) return;
      turn.done = true;
      this.sentenceAllowed = false;
      this.speaking = false;
      this.timers.clearTimeout(this.firstAudioTimer);
      await this.player.abort().catch(() => {});
      this.emit('notice.outcome', { reason: turn.item.notice.reason, outcome: 'failed' });
      this.trySlow();
    }
  }

  // onEvent 回调异常保留不抛语义，但不得无声吞掉：留一行结构化日志便于排查审计链路。
  emit(type, payload) {
    try {
      this.onEvent(type, payload);
    } catch (error) {
      console.error(
        JSON.stringify({
          type: 'on_event_callback_failed',
          event: type,
          message: String(error?.message || error).slice(0, 200),
        }),
      );
    }
  }
  state() {
    return {
      fastReadinessEnabled: Boolean(this.fastReadiness),
      feeding: this.feeding,
      speaking: this.speaking,
      realtimeReady: Boolean(this.rt?.ready),
      turn: this.turn
        ? { id: this.turn.id, kind: this.turn.kind, done: this.turn.done, timing: this.turn.timing }
        : null,
      slowQueue: this.slowQueue.length,
      slowThinking: this.slowJobs.size,
      briefingChars: this.briefing.length,
      anticipated: this.anticipated.length,
      standingBrief: this.standingBrief
        ? {
            refreshedAt: new Date(this.standingBrief.refreshedAt).toISOString(),
            ageSec: briefAgeSec(this.standingBrief, this.clock()),
            chars: this.standingBrief.text.length,
            objects: this.standingBrief.entries.length,
          }
        : null,
      firstAnswer: this.firstAnswerStats(),
      metrics: this.metrics,
      bargeIn: this.bargeIn
        ? {
            enabled: true,
            ducked: Boolean(this.ducked),
            lastProbability: this.bargeIn.lastP,
            segment: this.bargeSeg
              ? {
                  ms: this.clock() - this.bargeSeg.start,
                  confirmed: this.bargeSeg.confirmed,
                  chars: this.bargeChars(),
                  ignored: this.bargeSeg.ignored,
                }
              : null,
          }
        : { enabled: false },
    };
  }
  // Question end (model's end-of-speech) → first answer audio played, over the last 50 answers.
  firstAnswerStats() {
    const xs = this.firstAnswerMs.filter(Number.isFinite);
    if (!xs.length) return { count: 0, lastMs: null, p50Ms: null, p90Ms: null };
    const sorted = [...xs].sort((a, b) => a - b),
      at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    return { count: xs.length, lastMs: xs.at(-1), p50Ms: at(0.5), p90Ms: at(0.9) };
  }
  async close() {
    this.realtimePreparation?.abort();
    this.running = false;
    if (this.turn) {
      this.turn.cancelled = true;
      this.turn.done = true;
    }
    this.dropGuardAudio();
    this.turn?.readinessController?.abort();
    this.turn?.receiptController?.abort();
    this.turn?.preparedController?.abort();
    this.turn?.noticeController?.abort();
    this.cancelSlow('closing');
    this.deepThink?.cancel('closing');
    this.closeWindow('closing');
    await this.player.abort().catch(() => {});
    await this.rt?.close();
  }
}
