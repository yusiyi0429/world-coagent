import { requestedPeriod, beijingPeriod } from '@nexus/session/meeting-period.mjs';
import { readCompanyProgress } from '@nexus/config/company-progress.mjs';
import { worldOrigin } from '@nexus/config/env.mjs';
import { initialMeeting } from './bootstrap.mjs';
import { explicitMeetingObjectAnchors } from '@nexus/meeting/object-anchors.mjs';
import { AnswerEvidenceRegion } from '@nexus/meeting/answer-evidence.mjs';
// Nexus fast-mouth / slow-brain entry. Replaces main.mjs in the same container
// (same control port and relay endpoints); main.mjs stays as the rollback path.
import { writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveMeetingReceipt } from './join-intent.mjs';
import { prepareMeetingRestore } from './restore-session.mjs';
import { SpeechClient } from '@nexus/session/speech.mjs';
import { MeetingStore } from '@nexus/session/store.mjs';
import { MeetingSession } from '@nexus/session/session.mjs';
import { WorldReader } from '@nexus/session/world.mjs';
import { createWorldClient } from '@nexus/world/client.ts';
import { PulseMicrophone, receiveMeetingAudio } from '@nexus/meeting/audio.mjs';
import { MeetingBoard } from '@nexus/meeting/board.mjs';
import { FastWake } from '@nexus/meeting/fast-wake.mjs';
import { voiceProfile } from '@nexus/meeting/voice-profile.mjs';
import { NativeCaptions, contextOnlyLoop } from '@nexus/meeting/native-captions.mjs';
import { handleNativeEvents } from './native-events.mjs';
import { appendBackgroundDiagnostic, startRuntimePersistence } from './persistence-runtime.mjs';
import { handleDurableCommand } from '@nexus/session/durable-command.mjs';
import { readinessResponse } from '@nexus/session/readiness-status.mjs';
import { fastslowRecordedEventTypes } from '@nexus/meeting/fastslow-event-policy.mjs';
import { OpenAudience } from '@nexus/meeting/audience.mjs';
import { MeetingMaterials } from '@nexus/meeting/meeting-materials.mjs';
import { MeetingDocumentReader } from '@nexus/meeting/meeting-documents.mjs';
import { RealtimeDialog } from '@nexus/meeting/realtime-dialog.mjs';
import { StreamPlayer } from '@nexus/meeting/stream-player.mjs';
import { AuricleVad } from '@nexus/meeting/auricle-vad.mjs';
import { FastSlowAgent, sessionConfig, fastSystemRole, baseSpeakingStyle } from '@nexus/meeting/fast-slow.mjs';
import {
  createSlowBrain,
  createVisualGen,
  createEarlierSummarizer,
  slowModelDefault,
  parseDeepWriter,
} from '@nexus/meeting/slow-brain.mjs';
import { createFastReadiness } from '@nexus/meeting/fast-readiness.mjs';
import { createManagedPrompts } from '@nexus/meeting/managed-prompts.mjs';
import { createInputControls } from '@nexus/meeting/input-controls.mjs';
import { chatConfig, createChatClient, createDeepThinker } from '@nexus/meeting/deep-think.mjs';
import { meetingCapabilities, capabilityNotes } from '@nexus/meeting/capabilities.mjs';
import { createRoomWatch } from '@nexus/meeting/room-watch.mjs';
import {
  MeetingCorrector,
  createFactChecker,
  createAnswerCheck,
  createSelfCheck,
  createCloser,
} from '@nexus/meeting/correction.mjs';
import { ModelGuard, loadSensitiveRules } from '@nexus/meeting/redaction.mjs';
import {
  buildBriefing,
  capSameTitle,
  createAnticipator,
  recentTranscriptText,
  fromWorld,
} from '@nexus/meeting/briefing.mjs';
import {
  buildStandingBrief,
  needsEarlyRefresh,
  searchIndex,
  timelineSource,
  briefSource,
  updateDiscussionState,
  formatDiscussionState,
  selectSnippets,
} from '@nexus/meeting/standing-brief.mjs';
import { meetingHotwords, wakeHotwords, legacyRealtimeHotwords } from '@nexus/meeting/hotwords.mjs';
import { correctTerms, expandQuery } from '@nexus/meeting/glossary.mjs';
import { createTracer } from '@nexus/meeting/langsmith-trace.mjs';
import { createTracer as createLangfuseTracer } from '@nexus/meeting/langfuse-trace.mjs';
import { validateMeetingInput } from '@nexus/meeting/input-scope.mjs';
import { sourceReferences } from '@nexus/meeting/model-dialogue.mjs';
import { saveExecution, readExecutionFromStore } from '@nexus/session/execution-archive.mjs';

export function realAdapters(env) {
  const player = new StreamPlayer({ rate: 24000 });
  // The low-confidence acknowledgement is literal TTS, not a generative answer.
  // Keep the realtime voice and the existing player's 24k PCM rate.
  const receiptSpeech = new SpeechClient({
    key: env.VOLC_SPEECH_API_KEY,
    ttsResource: env.VOLC_TTS_RESOURCE_ID,
    speaker: env.VOLC_REALTIME_SPEAKER || 'zh_male_yuanboxiaoshu_uranus_bigtts',
    sampleRate: player.rate,
  });
  return {
    microphone: (speech) => new PulseMicrophone({ speech }),
    player,
    synthesize: (text, options) => receiptSpeech.synthesize(text, options),
    receiveAudio: receiveMeetingAudio,
    realtime: (options) => new RealtimeDialog(options),
    world: new WorldReader({
      client: createWorldClient({ origin: worldOrigin(env), token: env.MEETING_WORLD_READ_TOKEN }),
      includeContext: true,
    }),
    models: {},
  };
}

export async function startFeishuRuntime({ env, directory, port = 14682, adapters = realAdapters(env) }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const controlToken = env.NEXUS_CONTROL_TOKEN;
  if (!/^[a-f0-9]{64}$/.test(controlToken || '')) throw Error('Invalid control credential');
  const cameraToken = env.NEXUS_CAMERA_TOKEN;
  if (!/^[a-f0-9]{64}$/.test(cameraToken || '')) throw Error('Invalid camera reader credential');

  let tracer = null,
    langfuseTracer = null,
    traceIssue = null,
    langfuseIssue = null;
  await Promise.all([
    createTracer(env, { redact: (text) => guard.redactor('trace')(text) })
      .then((value) => {
        tracer = value;
      })
      .catch(() => {
        traceIssue = 'LANGSMITH_INIT_FAILED';
      }),
    createLangfuseTracer(env, { redact: (text) => guard.redactor('trace')(text) })
      .then((value) => {
        langfuseTracer = value;
      })
      .catch(() => {
        langfuseIssue = 'LANGFUSE_INIT_FAILED';
      }),
  ]);
  const eachTracer = (method, ...args) => {
    for (const sink of [tracer, langfuseTracer])
      try {
        sink?.[method]?.(...args);
      } catch {}
  };
  const traceBridge = {
    onEvent: (type, payload) => eachTracer('onEvent', type, payload),
    newThread: (id) => eachTracer('newThread', id),
    recordCorrection: (d) => eachTracer('recordCorrection', d),
    recordDeepThink: (p) => eachTracer('recordDeepThink', p),
    close: async () => {
      await Promise.allSettled([tracer?.close(), langfuseTracer?.close()]);
    },
  };
  console.log(
    JSON.stringify({ type: 'tracing', enabled: Boolean(tracer), project: tracer?.project || null, issue: traceIssue }),
  );
  const board = new MeetingBoard();
  const answerEvidence = new AnswerEvidenceRegion({
    update: (patch) => board.set(patch),
    overflow: (rows) =>
      board.postChat(
        '更多原文依据：\n' +
          rows.map((r) => r.title + ' ' + (r.version ? 'v' + r.version : r.date) + '：' + r.quote).join('\n'),
        '',
      ),
  });
  // The Volcano streaming ASR is held to 16 hotwords (its cap is not documented; 16 is what has run): wake names plus the terms most often misheard.
  const speechHotwords = [
    ...wakeHotwords,
    'TKOS',
    'TokenHub',
    '本体',
    '战场',
    '能力域',
    'Domain',
    'DRI',
    'Mission',
    'E&O',
  ].slice(0, 16);
  // The full list (all meeting hotwords plus the names in the cheat sheet) for the streaming recognizer; the 16
  // above stay as the fallback if the recognizer refuses the long list (10-26; its cap is not documented).
  const longSpeechHotwords = () =>
    [
      ...new Set(
        [
          ...speechHotwords,
          ...meetingHotwords({ brief: standing, limit: 200, wake: false }),
          ...(standing?.all || []).map((e) => e.title),
        ].filter((w) => typeof w === 'string' && w.trim() && w.length <= 30),
      ),
    ].slice(0, 200);
  const speech = new SpeechClient({
    asrHotwordsFallback: speechHotwords,
    onHotwordFallback: (error) => {
      try {
        session?.append('fastslow.hotwords.asr_fallback', {
          count: speech.asrHotwordsFallback.length,
          error: String(error?.message || error).slice(0, 120),
        });
      } catch {}
    },
    key: env.VOLC_SPEECH_API_KEY,
    ttsResource: env.VOLC_TTS_RESOURCE_ID,
    asrResource: env.VOLC_ASR_RESOURCE_ID,
    speaker: voiceProfile.speaker,
    speechRate: voiceProfile.speechRate,
    speechInstruction: voiceProfile.instruction,
    asrHotwords: speechHotwords,
  });
  const modelTransport = (url, options) => {
    const target = new URL(url),
      host = target.host;
    if (target.hostname === 'host.docker.internal' && isIP(env.NEXUS_MODEL_GATEWAY_IP) === 4) {
      target.hostname = env.NEXUS_MODEL_GATEWAY_IP;
      return fetch(target, { ...options, headers: { ...options.headers, Host: host } });
    }
    return fetch(url, options);
  };
  const modelConfig = {
    key: env.MEETING_MODEL_API_KEY,
    base: env.MEETING_MODEL_BASE_URL,
    model: 'wangsu/gpt-6.1-sol',
    transport: modelTransport,
  };
  // Slow brain, in-meeting fact check and the slow-thinking rewrite: all Claude Sonnet 5.5 at medium (user 10-27; no Opus,
  // no automatic high for "深入/仔细").
  const slowModel = env.NEXUS_SLOW_MODEL || slowModelDefault;
  // Model-call hardening (docs/模型调用稳定性加固-20261022.md): every text model input goes through the shared
  // sensitive-rules list (NEXUS_SENSITIVE_RULES or the image's shared copy); refusals are handled and counted.
  // Without the list nothing is filtered: one warning, Nexus still runs.
  let session = null;
  // manager 的 scope 惰性读取当前 session；新 context 自动丢弃上一场临时选择。
  const managedPrompts = createManagedPrompts({
    config: env,
    getScope: () =>
      session
        ? {
            meetingId: session.id,
            contextId: session.context.id,
          }
        : null,
    redact: (text) => guard.redactor('managed_prompt')(text),
  });
  const inputControls = createInputControls({
    getScope: () => (session ? { meetingId: session.id, contextId: session.context.id } : null),
    redact: (text) => guard.redactor('input_override')(text),
  });
  const ruleSet = loadSensitiveRules();
  const guard = new ModelGuard({
    ...ruleSet,
    onEvent: (type, payload) => {
      if (type === 'redaction.unavailable') console.log(JSON.stringify({ type: 'redaction.unavailable', ...payload }));
      try {
        session?.append('fastslow.' + type, payload);
      } catch {}
    },
  });
  // What Nexus can perceive (capabilities.mjs): one switch, read by both the fast mouth and the slow brain.
  const capabilities = meetingCapabilities(env),
    capabilityNote = capabilityNotes(capabilities);
  // A stalled or failing channel retries on a different model (10/22: the Claude channel stalled for minutes).
  const slowFallback =
    env.NEXUS_SLOW_FALLBACK_MODEL === undefined ? 'wangsu/gpt-6.1-sol' : env.NEXUS_SLOW_FALLBACK_MODEL;
  // Analysis questions: no byte from the primary after 15 s → the backup starts alongside (NEXUS_SLOW_HEDGE_MS, 0 = off).
  const slowHedgeMs = env.NEXUS_SLOW_HEDGE_MS === undefined ? 15000 : Number(env.NEXUS_SLOW_HEDGE_MS) || 0;
  const slowBrain =
    adapters.models.slowBrain ??
    createSlowBrain({
      ...modelConfig,
      resolveInput: () => inputControls.state(),
      resolvePrompt: (args) => managedPrompts.resolve(args),
      model: slowModel,
      fallbackModel: slowFallback || null,
      hedgeMs: slowHedgeMs,
      notes: capabilityNote,
      effort: 'medium',
      redact: guard.redactor('slow_brain'),
      webSearch: env.BOCHA_API_KEY ? { apiKey: env.BOCHA_API_KEY } : null,
    });
  const fastReadiness =
    adapters.models.fastReadiness ??
    createFastReadiness({
      ...modelConfig,
      model: slowModel,
      effort: 'medium',
      threshold: Number(env.NEXUS_FAST_CONFIDENCE) || 0.8,
      timeoutMs: Math.min(3000, Math.max(250, Number(env.NEXUS_FAST_CHECK_MS) || 2500)),
      redact: guard.redactor('rag'),
    });
  // Slow thinking through TKOS Chat (first version, user 10-26): only when asked outright ("深入查一下"), off unless
  // NEXUS_DEEP_THINK=on with the Chat credentials; Chat researches, the slow brain rewrites it in Nexus's voice.
  let deepThink = null,
    deepIssue = null;
  try {
    const chatCfg = chatConfig(env);
    if (chatCfg) {
      const deepWriter = createSlowBrain({
        ...modelConfig,
        resolveInput: () => inputControls.state(),
        resolvePrompt: (args) => managedPrompts.resolve(args),
        mode: 'slow-deep',
        parse: parseDeepWriter,
        model: slowModel,
        fallbackModel: slowFallback || null,
        hedgeMs: 0,
        notes: capabilityNote,
        effort: 'medium',
        redact: guard.redactor('slow_brain'),
      });
      deepThink = createDeepThinker({
        chat: createChatClient(chatCfg),
        rewrite: deepWriter,
        limitMs: chatCfg.limitMs,
        redact: guard.redactor('deep_chat'),
      });
    }
  } catch (error) {
    deepIssue = String(error.message).slice(0, 200);
  }
  console.log(JSON.stringify({ type: 'deep_think', enabled: Boolean(deepThink), issue: deepIssue }));
  const anticipator = createAnticipator({
    ...modelConfig,
    effort: 'medium',
    redact: guard.redactor('anticipate'),
    onDiagnostic: (d) => session?.append('fastslow.briefing.anticipate_diagnostic', d),
  });
  // Speed first: a fast non-reasoning model draws the board (bar ~1.3 s, Gantt ~7 s measured).
  const visualGen = createVisualGen({
    ...modelConfig,
    model: 'aliyun/qwen3.8-flash',
    redact: guard.redactor('visual'),
  });
  const world = adapters.world;
  const companyProgress = world.ready ? null : readCompanyProgress();
  const companyBackground = () => (companyProgress ? [companyProgress] : [...(standing?.companyContext ?? [])]);
  const microphone = adapters.microphone(speech);
  await microphone.mute();
  const player = adapters.player;

  // 持久化引擎装配（方案 8.1/T5 接线）：只有 NEXUS_STORAGE_BACKEND=postgres 才创建引擎；
  // driver 由部署方显式注入（NEXUS_STORAGE_DRIVER_MODULE 指向部署侧模块，导出 createDriver()）。
  // backend=postgres 而没有可用 driver 时明确失败退出（STORAGE_DRIVER_MISSING/STORAGE_DRIVER_INVALID），
  // 不静默降级为内存模式。
  // backend 未设置时保持旧行为：persistenceEngine 为 null，内存投影，/native-events 不含持久化声明。
  const persistenceEngine = await startRuntimePersistence({ config: env });
  const store = new MeetingStore(
    join(directory, 'feishu-meetings.sqlite'),
    persistenceEngine ? { persistence: persistenceEngine } : {},
  );
  let closing = false,
    issue = null;
  // The current meeting can change at runtime (auto-join), so these are rebound per meeting.
  let meetingNo,
    meeting,
    audience,
    materials,
    nativeCaptions,
    joinTarget = null,
    leaveTarget = null;
  // 回调归属：bindMeeting 每次递增绑定世代；异步回调在任务创建时捕获世代，写 session 前复核。
  // 旧世代的迟到事件只留结构化审计日志或写回来源会议，绝不写入新会议的 session。
  let bindingGeneration = 0;
  let joinAttempt = 0;
  // 7.3 hydration 恢复：启动时读取权威水位并写入 storage.hydrated 审计标记。
  // 失败按 fail-closed：记脱敏错误码并拒绝开启持久模式（退出），不带着未知水位继续接纳新事件。
  async function hydrateMeeting(meetingId, generation) {
    if (!persistenceEngine) return null;
    try {
      return await store.hydrate(meetingId);
    } catch (error) {
      console.log(JSON.stringify({ type: 'storage.hydration_failed', code: error?.code || 'HYDRATION_FAILED' }));
      if (generation === bindingGeneration) closing = true;
      throw error;
    }
  }
  const companyAllowed = () =>
    !closing && !leaveTarget && Boolean(meetingNo) && Boolean(audience?.valid) && world.ready;
  // In-meeting fact correction (chat only); created further down once the brief and retrieval exist.
  let corrector = null;
  // The caption receiver needs session and input-mode fields; a bare shim made every caption batch throw.
  // Finished native captions (real speaker, Nexus's own lines filtered) also go to the fact correction.
  // Finished Feishu captions: the fact check, and a late fix of a misheard question for the slow brain.
  // 回环按会议绑定重建，并在创建时捕获绑定世代（见 bindMeeting）：迟到批次据此写回来源会议。
  // The slow-thinking lines of the report after a meeting (started, within 5 min, average time, said or not).
  function closeDeep(reason) {
    const report = agent.deepReport();
    if (report.started) session.append('fastslow.deep.summary', { ...report, reason });
    agent.resetDeep();
  }
  const NEXUS_OPEN_ID = 'ou_00000000000000000000000000000001';
  function openBoundSession(id) {
    return new MeetingSession(store, id, {
      projectMessages: true,
      onEvent: (event) => {
        if (event.type !== 'transcript.entry')
          console.log(
            JSON.stringify({
              at: new Date().toISOString(),
              type: event.type,
              code: event.payload.code,
              reason: event.payload.reason,
            }),
          );
      },
    });
  }
  function bindMeeting({ no, id = '', title = '' }) {
    if (no && !/^\d{9,12}$/.test(no)) throw Error('Invalid Feishu meeting number');
    if (id && !/^\d{15,22}$/.test(id)) throw Error('Invalid Feishu meeting id');
    nativeCaptions?.stop?.();
    if (meetingNo && no !== meetingNo) {
      traceBridge.newThread();
      corrector?.reset();
      guard.reset();
    }
    // 绑定世代在创建本次 session/回环时捕获：迟到的字幕批次在世代过期后只写回来源 session，
    // onEntry（纠错、onCaption）在世代过期后直接跳过，不触达新会议的 agent 状态。
    bindingGeneration++;
    const generation = bindingGeneration;
    meetingNo = no;
    meeting =
      store
        .list()
        .find((m) =>
          store
            .events(m.id)
            .some(
              (e) =>
                ['meeting.external_connection', 'meeting.client_ready'].includes(e.type) && e.payload.meetingNo === no,
            ),
        ) || store.create({ title: title || 'Nexus 飞书听会' });
    audience = new OpenAudience({ meetingNo: no, meetingId: id });
    materials = new MeetingMaterials({
      meetingId: id,
      meetingNo: no,
      reader: new MeetingDocumentReader(),
      allowed: companyAllowed,
      selfId: NEXUS_OPEN_ID,
      onEvent: () => {
        resetBrief();
        pushPersona();
      },
    });
    const boundSession = openBoundSession(meeting.id);
    session = boundSession;
    bindNativeCaptions({ no, generation, boundSession });
    const readyEvent = () => {
      if (generation !== bindingGeneration) return null;
      return boundSession.append('meeting.client_ready', {
        platform: 'feishu',
        meetingNo: no,
        identity: 'Nexus',
        joinVerified: false,
        speakerAttribution: 'mixed_audio',
        automaticRosterMonitoring: false,
        agentMode: 'fast_slow',
      });
    };
    // 无引擎（内存投影）时保持原同步接纳，不改动事件顺序；
    // 有引擎时先完成 hydration 恢复标记再接纳，7.3 要求恢复先于接纳新事件。
    if (!persistenceEngine) return readyEvent();
    return hydrateMeeting(meeting.id, generation).then(readyEvent);
  }
  function bindNativeCaptions({ no, generation, boundSession }) {
    const loop = contextOnlyLoop(
      () => boundSession,
      (entry) => {
        if (generation !== bindingGeneration) return;
        corrector?.onUtterance(entry);
        try {
          agent?.onCaption(entry);
        } catch {}
      },
    );
    nativeCaptions = new NativeCaptions({ loop, meetingNo: no, selfId: NEXUS_OPEN_ID, leaseMs: 15000 });
  }
  // 有引擎时 startup hydration 必须先完成再继续启动：恢复标记（7.3）先于任何新事件的接纳，
  // 也先于 server 开始监听；失败即 fail-closed 退出，不带着未知水位继续服务。
  // 无引擎时 bindMeeting 返回事件对象（非 Promise），保持原同步启动路径不变。
  const startupBinding = bindMeeting(initialMeeting(env));
  if (persistenceEngine)
    await startupBinding.catch((error) => {
      console.log(JSON.stringify({ type: 'storage.startup_failed', code: error?.code || 'HYDRATION_FAILED' }));
      process.exit(1);
    });
  // One warning per start when the shared sensitive-rules list is missing (nothing is filtered then).
  if (!guard.rules.length)
    session.append('fastslow.redaction.unavailable', { source: ruleSet.source, error: ruleSet.error });

  const realtimeConfig = {
    speaker: env.VOLC_REALTIME_SPEAKER || 'zh_male_yuanboxiaoshu_uranus_bigtts',
    model: env.VOLC_REALTIME_MODEL || '1.2.1.1',
    endSilenceMs: Number(env.VOLC_REALTIME_END_SILENCE_MS) || 1200,
  };
  // The fast mouth's system setting is the persona alone (doc 10-25): the cheat sheet goes whole to the slow brain
  // and in parts into each question's pack, so it is no longer cut at 3600 characters or pushed mid-meeting.
  const systemRole = () => (fastSystemRole() + (capabilityNote ? '\n\n' + capabilityNote : '')).slice(0, 3600);
  // Full hotword list (objects, terms, units, people, products, plus names from the current brief) for the
  // realtime voice; if a session with it fails to open, later sessions fall back to the earlier short list.
  let fullHotwords = true;
  const realtimeHotwords = () =>
    fullHotwords ? meetingHotwords({ brief: standing, limit: 100, wake: false }) : legacyRealtimeHotwords;
  const prepareRealtime = async ({ signal }) => {
    const resolved = await managedPrompts.resolve({ role: 'fast', baseSystem: systemRole(), signal, maxChars: 3600 });
    return { systemRole: resolved.instructions, prompt: resolved.prompt };
  };
  const createRealtime = ({ systemRole: compiledSystem = systemRole() }) => {
    const rt = adapters.realtime({
      appId: env.VOLC_REALTIME_APP_ID,
      accessKey: env.VOLC_REALTIME_ACCESS_KEY,
      apiKey: env.VOLC_REALTIME_API_KEY || env.VOLC_SPEECH_API_KEY,
      session: sessionConfig({
        ...realtimeConfig,
        hotwords: realtimeHotwords(),
        systemRole: compiledSystem,
        speakingStyle: baseSpeakingStyle,
      }),
    });
    // UpdateConfig 与本连接的 StartSession 用同一 system；临时选择只在下次重连解析。
    rt.configFor = () => ({
      tts: { speaker: realtimeConfig.speaker, audio_config: { speech_rate: 0, loudness_rate: 0 } },
      dialog: {
        bot_name: 'Nexus',
        system_role: compiledSystem,
        speaking_style: baseSpeakingStyle,
        dialog_id: rt.dialogId || '',
      },
    });
    return rt;
  };

  // Plans, schedules and progress: give the model this month's Mission list (owner, status, goal, dates
  // written in acceptance criteria) so it can generate a Gantt/table itself. Data supply only, no drawing here.
  const planQuestion = (q) => /排期|进度|甘特|项目管理|里程碑|计划|Mission|任务|战役|进展/i.test(q);
  const missionCache = new Map();
  async function missionDigest(signal, period) {
    const cached = missionCache.get(period);
    if (cached && Date.now() - cached.at < 60000) return cached.source;
    const catalog = await world.list(signal, { period }),
      units = new Map(catalog.filter((i) => i.object_type === 'PeriodGoal').map((i) => [i.object_id, i.title]));
    const missions = catalog.filter((i) => i.object_type === 'Mission');
    const rows = await Promise.all(
      missions.map(async (m) => {
        try {
          const o = await world.object(m.object_id, signal),
            b = o.business || {};
          const owner = (o.identity?.responsible?.principals || []).map((p) => p.display_name).join('、') || '未写';
          const goal = (b.relations || []).find((r) => r.field === 'goal_ref')?.value?.object_id;
          const comps = (b.blocks || []).flatMap((x) => x.components || []);
          const text = comps.map((c) => c.text).join(' ');
          const dates =
            [...new Set(text.match(/\d{1,2}\/\d{1,2}(?:\s*[–-]\s*\d{1,2})?/g) || [])].slice(0, 6).join('、') || '未写';
          const outcome = (comps.find((c) => c.type === 'outcome')?.text || '').slice(0, 90);
          const plan = (b.blocks || []).find((x) => x.id === 'execution_plan');
          const row = {
            id: m.object_id,
            title: b.title,
            owner,
            status: o.records?.lifecycle?.display_name || '未知',
            goal: units.get(goal) || '未写',
            complete: Boolean(b.title && units.has(goal)),
          };
          return {
            ...row,
            text: `- ${row.title}｜负责人：${owner}｜状态：${row.status}｜服务目标：${row.goal}｜周期：${period}｜文中日期：${dates}｜Task 全景：${plan?.empty === false ? '有' : '暂无'}｜结果：${outcome}`,
          };
        } catch {
          return {
            id: m.object_id,
            title: m.title,
            complete: false,
            text: `- ${m.title}｜状态：${m.lifecycle?.display_name || '未知'}`,
          };
        }
      }),
    );
    const source = {
      id: 'mission-digest:' + Date.now(),
      origin: 'world_context',
      title: period + ' Mission 清单（公司本体）',
      classification: 'object_header',
      period,
      complete: rows.every((r) => r.complete),
      missionRows: rows.map(({ text, ...row }) => row),
      text:
        period +
        ' 周期内的 Mission（本体当前没有 Task 起止日期时，只能按周期与文中日期安排）：\n' +
        rows.map((r) => r.text).join('\n'),
    };
    missionCache.set(period, { at: Date.now(), source });
    if (missionCache.size > 6) missionCache.delete(missionCache.keys().next().value);
    return source;
  }

  // Ontology plus the current meeting's pre-read documents; company data only after audience verification.
  // A failed ontology read is reported (state.issue + event), never silently treated as "no data".
  let worldIssue = null;
  const worldFailed = (error) => {
    const code = error?.code || 'WORLD_FAILED';
    if (signalAborted(error)) return;
    if (!worldIssue || Date.now() - worldIssue.at > 300000) session.append('fastslow.world.failed', { code });
    worldIssue = { code, at: Date.now() };
    issue = '本体读取失败（' + code + '）';
  };
  const signalAborted = (error) => error?.name === 'AbortError';
  const retrieve = async (asked, { signal, onWorldLookup } = {}) => {
    if (!companyAllowed()) return [];
    // Company shorthand searched under its ontology name too (10-28: "M2" found Method's items).
    const question = expandQuery(asked);
    const period = requestedPeriod(question);
    const historicalPeriod = period !== beijingPeriod(Date.now());
    const lease = audience.version;
    onWorldLookup?.();
    const [ontology, digest] = await Promise.all([
      world
        .search(question, { signal, period })
        .then((r) => {
          if (worldIssue) {
            worldIssue = null;
            if (issue?.startsWith('本体读取失败')) issue = null;
          }
          return r;
        })
        .catch((error) => {
          worldFailed(error);
          return [];
        }),
      planQuestion(question)
        ? missionDigest(signal, period).catch((error) => {
            worldFailed(error);
            return null;
          })
        : null,
    ]);
    const meetingSources = materials.sources(question, { documents: true });
    if (!companyAllowed() || lease !== audience.version) return [];
    session.append('company.access_used', {});
    // Read everything (10-26): objects whose title the question does not use are found by their content, records
    // included; a "what happened lately" question also gets the company-wide timeline.
    const found = new Set(ontology.map((x) => x.objectId).filter(Boolean));
    const byContent = historicalPeriod ? [] : searchIndex(standing, question, { exclude: found });
    const timeline =
      !historicalPeriod && /最近|最新|近况|进展|记录|写入|写进|发生|动态|这周|本周|上周|昨天|今天|这几天/.test(question)
        ? timelineSource(standing, { question })
        : null;
    // Never the same text twice in one pack (10-26: every source appeared twice).
    const seen = new Set();
    return [
      ...(historicalPeriod ? [] : companyBackground()),
      ...(digest ? [digest] : []),
      ...meetingSources,
      ...capSameTitle(ontology),
      ...byContent,
      ...(timeline ? [timeline] : []),
    ].filter((x) => {
      const k =
        (x.title || '') +
        '|' +
        String(x.text || '')
          .replace(/\s+/g, '')
          .slice(0, 400);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  // Check the ontology at start and every 10 minutes, so an expired credential shows before anyone asks.
  const worldProbe = () =>
    world
      .list()
      .then(() => {
        if (worldIssue) {
          worldIssue = null;
          if (issue?.startsWith('本体读取失败')) issue = null;
        }
      })
      .catch(worldFailed);
  if (world.ready) {
    setTimeout(() => {
      if (companyAllowed()) worldProbe();
    }, 5000).unref?.();
    setInterval(() => {
      if (companyAllowed()) worldProbe();
    }, 600000).unref?.();
  }
  // Barge-in: voice activity on the meeting mix ducks and then stops Nexus. NEXUS_BARGE_IN=0 turns it off.
  let vad = null,
    vadIssue = null;
  if (env.NEXUS_BARGE_IN !== '0') {
    try {
      vad = new AuricleVad();
    } catch (error) {
      vadIssue = String(error.message).slice(0, 200);
    }
  }
  // In-meeting fact correction → meeting chat only (user's choice 2026-10-22). NEXUS_CORRECTION="0" turns it off.
  // Evidence: the standing brief's objects plus ontology retrieval and this meeting's materials; nothing is
  // checked or posted while outside people are present (company access off).
  const briefEvidence = () =>
    (standing?.entries || [])
      .filter((e) => e.objectId)
      .map((e) => ({
        id: e.objectId,
        title: e.title,
        updated: e.at || '',
        text: Object.entries(e)
          .filter(([k, v]) => typeof v === 'string' && v && !['objectId', 'title', 'at'].includes(k))
          .map(([k, v]) => k + '：' + v)
          .join('\n'),
      }));
  const factChecker = env.NEXUS_CORRECTION === '0' ? null : createFactChecker({ ...modelConfig, model: slowModel });
  const correctionNames = () =>
    (standing?.all || [])
      .flatMap((e) => [e.title, e.unit, ...String(e.owner || '').split('、')])
      .filter((n) => n && String(n).length >= 2);
  corrector = factChecker
    ? new MeetingCorrector({
        check: factChecker,
        allowed: companyAllowed,
        redact: guard.redactor('correction'),
        names: correctionNames,
        evidence: async (text) => {
          const found = await retrieve(text).catch(() => []);
          return [
            ...briefEvidence(),
            ...found.map((s) => ({
              id: s.id,
              title: s.title,
              updated: s.updatedAt || s.updated_at || s.at || '',
              text: s.text,
            })),
          ].slice(0, 14);
        },
        postChat: (text) => board.postChat(text, ''),
        raiseHand: (speech) => agent?.raiseCorrection({ speech }),
        onDecision: (d) => {
          if (d.reason === 'model_refusal') guard.refusal('correction', { handled: 'sentence_skipped' });
          session.append('fastslow.correction.' + d.decision, {
            reason: d.reason,
            speaker: d.speaker,
            utterance: String(d.utterance).slice(0, 200),
            cues: d.cues,
            type: d.verdict?.type,
            confidence: d.verdict?.confidence,
            correct: d.verdict?.correct,
            sourceId: d.verdict?.source?.id,
            message: d.message,
            turnsLater: d.turnsLater,
          });
          traceBridge.recordCorrection(d);
        },
      })
    : null;
  // The exception: Nexus's own fast answer stating a fact wrongly is corrected aloud ("更正一下：…"), checked against
  // what that answer was given plus the standing brief. NEXUS_ANSWER_CORRECTION="0" turns it off.
  const answerCheck =
    factChecker && env.NEXUS_ANSWER_CORRECTION !== '0'
      ? createAnswerCheck({
          check: factChecker,
          allowed: companyAllowed,
          redact: guard.redactor('correction'),
          names: correctionNames,
          evidence: async () => briefEvidence(),
          onDecision: (d) => {
            if (d.reason === 'model_refusal') guard.refusal('correction', { handled: 'answer_check_skipped' });
            session.append('fastslow.answer_check.' + d.decision, {
              answerId: d.answerId,
              reason: d.reason,
              utterance: String(d.utterance).slice(0, 200),
              type: d.verdict?.type,
              confidence: d.verdict?.confidence,
              correct: d.verdict?.correct,
              sourceId: d.verdict?.source?.id,
              message: d.message,
            });
            traceBridge.recordCorrection(d);
          },
        })
      : null;
  // Nexus's own answer checked against the meeting record and the slow brain's conclusion; errors are corrected aloud.
  const selfCheck =
    env.NEXUS_SELF_CHECK === '0'
      ? null
      : createSelfCheck({
          ...modelConfig,
          model: slowModel,
          onDecision: (d) => session.append('fastslow.self_check', d),
        });
  // The one closing word after each answer (user 10-28): none / add / fix, seeing the fast answer and the slow brain.
  // NEXUS_CLOSER="0" turns it off (the slow brain's own verdict and the separate self check, as in r51/r52).
  const closer =
    env.NEXUS_CLOSER === '0'
      ? null
      : createCloser({ ...modelConfig, model: slowModel, onDecision: (d) => session.append('fastslow.closer', d) });
  // Wake mode: 'voice' (call the name, default) or 'ptt' (only the keyboard-mic button sends a question).
  // The push-to-talk helper switches to 'ptt' when it connects and back to 'voice' when it quits.
  // Long meetings: after 40 minutes the part before the slow brain's 12 000-character window is condensed (background).
  const summarizeEarlier = createEarlierSummarizer({ ...modelConfig, redact: guard.redactor('summary') });
  // No gap for this long after raising a hand → the chat (user 10-25: 90 s; 90 or 120 both fine; NEXUS_RAISE_EXPIRE_MS).
  const raiseExpireMs = Number(env.NEXUS_RAISE_EXPIRE_MS) || 90000;
  // Names Nexus knows (hotwords and cheat-sheet titles): to put misheard company names right.
  const knownNames = () => [
    ...meetingHotwords({ brief: standing, limit: 200, wake: false }),
    ...(standing?.all || []).map((e) => e.title).filter(Boolean),
  ];
  const slowSources = (question) => {
    if (!companyAllowed()) return [];
    const historicalPeriod = requestedPeriod(question) !== beijingPeriod(Date.now());
    const sources = historicalPeriod ? [] : companyBackground();
    if (standing) {
      if (!historicalPeriod) sources.push(timelineSource(standing));
      if (discussionState?.items?.length)
        sources.push({
          id: 'meeting-discussion-ledger',
          origin: 'meeting_transcript',
          classification: 'unverified_discussion',
          title: '本场讨论台账（分类待核对，不是正式共识）',
          text: formatDiscussionState(discussionState),
        });
    }
    return sources.filter(Boolean).map((source) => ({
      ...source,
      asOf: source.asOf ?? standing?.refreshedAt,
      objectVersions: [...new Set((source.records || []).map((r) => r.objectId).filter(Boolean))].map((id) => ({
        objectId: id,
        version: standing?.objects?.get(id)?.version ?? null,
      })),
    }));
  };
  const agent = new FastSlowAgent({
    waitForSpeechGap: true,
    waitBeforeReceipt: true,
    deepThink,
    redact: guard.redactor('rag'),
    summarizeEarlier,
    slowExtraSources: slowSources,
    knownNames,
    raiseExpireMs,
    createRealtime,
    prepareRealtime,
    player,
    retrieve,
    slowBrain,
    visualGen,
    vad,
    checkAnswer: answerCheck,
    selfCheck: selfCheck ? (args) => (companyAllowed() ? selfCheck(args) : null) : null,
    closer: closer ? (args) => (companyAllowed() ? closer(args) : null) : null,
    wakeMode: env.NEXUS_WAKE_MODE === 'ptt' ? 'ptt' : 'voice',
    fastReadiness,
    renderReceipt: adapters.synthesize,
    renderPreparedSpeech: adapters.synthesize,
    capturePreparedContext: () => ({
      meetingId: meeting.id,
      contextId: session.context.id,
      instanceId: audience.meetingId,
      audienceVersion: audience.version,
    }),
    validatePreparedContext: (scope, sources) =>
      validateMeetingInput({
        scope,
        sources,
        current: {
          meetingId: meeting.id,
          contextId: session.context.id,
          instanceId: audience.meetingId,
          audienceVersion: audience.version,
        },
        companyAllowed: companyAllowed(),
        worldAvailable: !worldIssue,
        readFailures: standing?.readFailures,
        objectVersion: (id) => standing?.objects?.get(id)?.version,
        progressCurrent: (source) =>
          (source.hash ?? sourceReferences([source])[0]?.hash) === sourceReferences([companyProgress])[0]?.hash,
        documentCurrent: (source) => {
          if (source.origin === 'feishu_meeting_context') return materials.usable();
          return [...materials.documents.values()].some(
            (doc) =>
              doc.status === 'ready' &&
              doc.source?.documentId === source.documentId &&
              doc.source.documentVersion === source.documentVersion &&
              doc.source.contentDigest === source.contentDigest,
          );
        },
      }),
    revalidateSources: async (sources, { signal } = {}) => {
      const restricted = sources.filter(
        (source) => fromWorld(source) || String(source.origin).startsWith('feishu_meeting_'),
      );
      if (restricted.length && !companyAllowed()) return false;
      const ontology = sources.filter((source) => fromWorld(source) && source.objectId && source.objectVersion != null);
      const documents = sources.filter((source) => String(source.origin).startsWith('feishu_meeting_'));
      if (ontology.length && !(await world.revalidate(ontology, { signal }))) return false;
      if (documents.length && !(await materials.revalidate(documents, { signal }))) return false;
      return true;
    },
    transcript: () => session.latestTranscript(),
    messageWindow: () => session.messageWindow(),
    companyAvailable: companyAllowed,
    meetingDocuments: () => materials.state().ready,
    speakFallback: (text) => microphone.play({ text }),
    onBoard: (patch) => board.set(patch),
    onChat: ({ text, question }) => board.postChat(text, question),
    onEvent: (type, payload) => {
      if (type === 'model.execution') {
        try {
          saveExecution(session, payload.record);
        } catch (error) {
          console.error(
            JSON.stringify({ type: 'execution.archive_failed', code: error.code || 'EXECUTION_ARCHIVE_FAILED' }),
          );
        }
        if (agent.canUseAnswer({ preparedContext: payload.record.context }, payload.record.sources))
          traceBridge.onEvent(type, payload);
        return;
      }
      traceBridge.onEvent(type, payload);
      if (type.startsWith('slow.')) session.recordReasoningTool(type, payload);
      if (type === 'question.accepted') answerEvidence.begin(payload.answerId);
      if (type === 'answer.evidence') answerEvidence.add(payload);
      if (type === 'answer.readiness') {
        const { trace, ...summary } = payload;
        session.append('fastslow.' + type, summary);
      }
      if (type === 'slow.search') {
        const { answerId, status, resultCount, failures, durationMs } = payload;
        session.append('fastslow.slow.search', {
          answerId,
          status,
          resultCount,
          durationMs,
          codes: failures.map((failure) => failure.code),
        });
      }
      if (type === 'answer.deferred') session.append('fastslow.' + type, payload);
      if (type === 'answer.receipt_requested' || type === 'answer.receipt_failed')
        session.append('fastslow.' + type, payload);
      if (type === 'answer.receipt_audio' || type === 'answer.first_substantive_audio')
        session.append('fastslow.' + type, payload);
      // Slow thinking: every step in the meeting record (ids and times, no text); the whole record goes to the trace.
      if (type.startsWith('deep.')) {
        const { record, ...rest } = payload || {};
        session.append('fastslow.' + type, rest);
        if (type === 'deep.outcome') traceBridge.recordDeepThink(payload);
      }
      // Refusals: the slow brain retries once without the background, then skips (the fast answer stands).
      if (payload?.code === 'MODEL_REFUSAL') {
        if (type === 'slow.retry') guard.refusal('slow_brain', { attempt: 1, handled: 'retry_without_background' });
        if (type === 'slow.failed') guard.refusal('slow_brain', { attempt: 2, handled: 'skipped' });
        if (type === 'visual.failed') guard.refusal('visual', { handled: 'no_visual' });
        if (type === 'earlier.failed') guard.refusal('summary', { handled: 'kept_previous_summary' });
      }
      if (fastslowRecordedEventTypes.includes(type))
        session.append(
          'fastslow.' + type,
          type === 'slow.retry'
            ? {
                answerId: payload.answerId,
                attempt: payload.attempt,
                code: payload.code,
                ...(payload.fallbackModel ? { fallbackModel: payload.fallbackModel } : {}),
              }
            : payload,
        );
      if (type === 'realtime.connect_failed') {
        issue = '实时语音通道连接失败';
        if (fullHotwords) {
          fullHotwords = false;
          session.append('fastslow.hotwords.fallback', { reason: payload?.code || 'REALTIME_CONNECT_FAILED' });
        }
      }
      if (type === 'realtime.connected' && issue === '实时语音通道连接失败') issue = null;
    },
  });

  // Meeting preparation: briefing for the realtime persona and anticipated answers from the slow brain.
  // The persona carries the meeting header plus the standing brief (company ontology digest, ~2000 chars),
  // rebuilt when the meeting changes, every NEXUS_BRIEF_REFRESH_MS (default 5 min) from the latest
  // discussion, and early (at most every 30 s) when someone names a battlefield/goal/Mission it lacks.
  let objectAnchorSignature = '';
  let briefingSignature = '',
    anticipatedSignature = '',
    preparing = false;
  const briefRefreshMs = Math.max(30000, Number(env.NEXUS_BRIEF_REFRESH_MS) || 60000);
  // The long hotword list for the streaming recognizer, unless it already fell back to the short one.
  const useLongHotwords = () => {
    if (speech.asrHotwords !== speech.asrHotwordsFallback) speech.asrHotwords = longSpeechHotwords();
  };
  let meetingHeader = null,
    standing = null,
    standingTriedAt = 0,
    personaPending = false,
    anticipationGeneration = 0,
    discussionState = null,
    discussionDirty = false,
    anticipationController = null;
  useLongHotwords();
  const personaBriefing = () =>
    meetingHeader
      ? buildBriefing({
          ...meetingHeader,
          standing: standing
            ? (formatDiscussionState(discussionState, { budget: 350 }) + '\n' + standing.text).slice(0, 2000)
            : '',
          company: standing ? '' : meetingHeader.company,
        })
      : '';
  // UpdateConfig rewrites the whole persona; never in the middle of an answer.
  const pushPersona = () => {
    if (agent.speaking || (agent.turn && !agent.turn.done)) {
      personaPending = true;
      return;
    }
    personaPending = false;
    agent.setBriefing(personaBriefing());
  };
  function resetBrief() {
    meetingHeader = null;
    standing = null;
    standingTriedAt = 0;
    personaPending = false;
    anticipationGeneration++;
    anticipationController?.abort();
    discussionState = null;
    discussionDirty = false;
    agent.setAnticipated([]);
    seenNames = new Set();
    participantsDirty = false;
    agent.setStandingBrief(null);
  }
  // Everyone seen in this meeting (names only grow): roster snapshots from different relays list people in
  // different orders or briefly without names, which must not rebuild the brief and the persona each time.
  let seenNames = new Set(),
    participantsDirty = false;
  async function refreshStanding(reason, newlyMentioned = []) {
    if (!meetingHeader || !companyAllowed()) return;
    standingTriedAt = Date.now();
    discussionDirty = false;
    const lease = audience.version,
      header = meetingHeader;
    // 任务创建时捕获绑定世代：brief 刷新与预期问答都是异步任务，完成时若已换会，只留审计日志
    const binding = bindingGeneration;
    try {
      // Merged transcript: Feishu captions (named speakers, fuller text) reconciled with Volcano ASR.
      const entries = session.latestTranscript();
      const next = await buildStandingBrief({
        world,
        companyProgress,
        topic: header.title,
        participants: header.participants,
        documents: header.documents,
        transcript: recentTranscriptText(entries, { chars: 2000 }),
        entries,
        previous: standing,
        objectTtlMs: Math.min(briefRefreshMs, 30000),
      });
      if (!companyAllowed() || lease !== audience.version || meetingHeader !== header) return;
      standing = Object.assign(next, { reason, newlyMentioned });
      agent.setStandingBrief(standing);
      pushPersona();
      useLongHotwords();
      // Refresh the anticipated Q&A with the evidence as well; late results from
      // an older refresh, meeting or audience lease cannot replace newer ones.
      const generation = ++anticipationGeneration;
      anticipationController?.abort();
      anticipationController = new AbortController();
      agent.setAnticipated([]);
      if (anticipator) {
        const sources = [
          ...materials.sources('', { documents: true }).filter((s) => s.origin === 'feishu_meeting_document'),
          briefSource(standing),
          ...searchIndex(standing, recentTranscriptText(entries, { chars: 2000 }), { max: 6 }).filter(
            (s) => !standing.readFailures?.includes(s.objectId),
          ),
        ].filter(Boolean);
        anticipator({
          briefing: personaBriefing(),
          sources,
          entries,
          discussionState,
          signal: anticipationController.signal,
        })
          .then((items) => {
            if (
              companyAllowed() &&
              lease === audience.version &&
              header === meetingHeader &&
              standing === next &&
              generation === anticipationGeneration
            )
              agent.setAnticipated(items);
          })
          .catch((error) => {
            // 旧世代的迟到失败不写入新会议的 session
            if (binding !== bindingGeneration) {
              console.log(JSON.stringify({ type: 'fastslow.briefing.anticipate_failed.stale', generation: binding }));
              return;
            }
            appendBackgroundDiagnostic({
              session,
              type: 'fastslow.briefing.anticipate_failed',
              payload: { code: error?.code || 'ANTICIPATE_FAILED' },
            });
          });
      }
      return true;
    } catch (error) {
      // 旧世代的迟到失败只留审计日志，绝不写入新会议的 session
      if (binding !== bindingGeneration) {
        console.log(JSON.stringify({ type: 'fastslow.briefing.refresh_failed.stale', generation: binding, reason }));
        return;
      }
      worldFailed(error);
      session.append('fastslow.briefing.refresh_failed', { code: error?.code || 'BRIEF_FAILED', reason });
    }
  }
  async function prepareMeeting() {
    if (preparing) return;
    // Access closed: the company digest leaves the persona and the answer packs.
    if (!companyAllowed()) {
      if (standing) {
        standing = null;
        discussionState = null;
        anticipationController?.abort();
        anticipationGeneration++;
        agent.setAnticipated([]);
        agent.setStandingBrief(null);
        pushPersona();
      }
      return;
    }
    if (personaPending) pushPersona();
    if (!materials.usable() || (!meetingHeader && !materials.readyForFirstBriefing())) return;
    const nextDiscussion = updateDiscussionState(discussionState, session.latestTranscript());
    if (nextDiscussion.signalId !== discussionState?.signalId) {
      discussionDirty = true;
      anticipationGeneration++;
      anticipationController?.abort();
      agent.setAnticipated([]);
    }
    discussionState = nextDiscussion;
    const materialSnapshot = materials,
      meta = materials.metadata || {},
      docs = materials.briefingDocuments();
    if (companyAllowed() && audience?.meetingId) {
      const anchors = explicitMeetingObjectAnchors(docs, audience.meetingId),
        signature = JSON.stringify([audience.meetingId, anchors]);
      if (signature !== objectAnchorSignature) {
        objectAnchorSignature = signature;
        session.append('meeting.object_anchors', { meetingId: audience.meetingId, anchors });
      }
    }
    // Topic and documents decide a full re-preparation (persona + anticipated answers); new participants only re-rank the brief.
    const signatureFor = (documents) =>
      JSON.stringify([
        meta.topic || '',
        documents
          .map((d) => [d.id, d.title, d.status, d.documentVersion, d.contentDigest])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ]);
    for (const p of meta.participants || [])
      if (p.name && p.name !== 'Nexus' && !seenNames.has(p.name)) {
        seenNames.add(p.name);
        participantsDirty = true;
      }
    preparing = true;
    try {
      if (!meetingHeader || signatureFor(docs) !== briefingSignature) {
        const query = (meta.topic || '') + ' 公司 本月 目标 战略 重点';
        const companySources = await world.search(query).catch(() => []);
        if (
          materialSnapshot !== materials ||
          !companyAllowed() ||
          !materials.usable() ||
          (!meetingHeader && !materials.readyForFirstBriefing())
        )
          return;
        const currentDocs = materials.briefingDocuments();
        const company = selectSnippets(companySources, query, { budget: 700, perSource: 350 })
          .map((s) => s.title + '：' + s.content)
          .join('\n');
        participantsDirty = false;
        meetingHeader = { title: meta.topic, participants: [...seenNames], documents: currentDocs, company };
        briefingSignature = signatureFor(currentDocs);
        // A successful refresh already pushed the persona; push the new header once only when it failed.
        if (!(await refreshStanding('meeting_prepared'))) pushPersona();
        return;
      }
      const age = standing ? Date.now() - standing.refreshedAt : Infinity;
      if (!standing) {
        if (Date.now() - standingTriedAt >= 60000) await refreshStanding('retry');
        return;
      }
      if (age >= briefRefreshMs) {
        participantsDirty = false;
        meetingHeader.participants = [...seenNames];
        await refreshStanding('periodic');
        return;
      }
      if (participantsDirty && Date.now() - standingTriedAt >= 60000) {
        participantsDirty = false;
        meetingHeader.participants = [...seenNames];
        await refreshStanding('participants');
        return;
      }
      if (Date.now() - standingTriedAt >= 30000) {
        if (discussionDirty) {
          discussionDirty = false;
          await refreshStanding('discussion_changed');
          return;
        }
        const named = needsEarlyRefresh(standing, recentTranscriptText(session.latestTranscript(), { chars: 600 }));
        if (named.length) await refreshStanding('mentioned', named);
      }
    } finally {
      preparing = false;
    }
  }

  // Continuous Volcano transcription: meeting context for both brains, and the wake signal.
  const fastWake = new FastWake({
    speech,
    allowQuestions: false,
    enabled: () => !closing,
    wakeEnabled: () => false,
    onWake: () => false,
    onContext: (raw) => {
      // Company names put right in the streaming text (after wake detection, which already ran on the raw text).
      let entry = raw;
      try {
        const fixed = correctTerms(raw.text, knownNames());
        if (fixed.fixed.length) entry = { ...raw, text: fixed.text };
      } catch {}
      const event = session.transcript(entry);
      try {
        agent.onContextEntry(entry);
      } catch {}
      return event;
    },
  });
  if (vadIssue) session.append('fastslow.bargein.failed', { code: 'VAD_LOAD_FAILED', message: vadIssue });
  // Barge-in reads the raw stream (small chunks, 30 ms capture latency) instead of waiting for 200 ms frames.
  const input = adapters.receiveAudio(
    (pcm, at) => {
      if (persistenceEngine && joinTarget && !joinTarget.meetingId) return;
      try {
        fastWake.push(pcm, at);
        agent.pushAudio(pcm, at);
      } catch {
        issue = '收音处理失败';
      }
    },
    () => {
      issue = '会议收音进程中断';
      fastWake.close();
    },
    vad ? { latencyMs: 30, onChunk: (pcm) => agent.pushVoice(pcm) } : {},
  );
  if (meetingNo) agent.ensure().catch(() => {});
  // 20 s after the last answer (or anything else on screen), the canvas returns to the Nexus orb.
  const boardBusy = () => Boolean(agent.speaking || (agent.turn && !agent.turn.done) || (agent.feeding && agent.heard));
  const timer = setInterval(() => {
    try {
      nativeCaptions.tick();
      fastWake.tick();
    } catch {
      issue = '字幕处理失败';
    }
    try {
      board.idleIfQuiet({ quietMs: 30000, busy: boardBusy() || Boolean(agent.waitingGapItem) });
    } catch {}
  }, 200);
  const prepTimer = setInterval(() => {
    prepareMeeting().catch(() => {});
  }, 10000);
  const roomWatchInput = () => ({
    now: Date.now(),
    meetingId: audience?.meetingId || null,
    inMeeting: Boolean(joinTarget && audience?.meetingId),
    entries: session.contextEvents().filter((event) => event.type === 'transcript.entry'),
    busy: boardBusy(),
  });
  const roomWatch = createRoomWatch({
    read: roomWatchInput,
    wasReminded: (meetingId) => {
      let boundId;
      return session.events().some((event) => {
        if (event.type === 'meeting.instance_bound') boundId = event.payload.meetingId;
        return (
          (event.payload.meetingId ?? boundId) === meetingId &&
          ['fastslow.room.captions_reminded', 'fastslow.room.silence_reminded'].includes(event.type)
        );
      });
    },
    say: (text, options) => agent.notice(text, 'room_watch', options),
    log: (type, payload) => {
      try {
        session.append('fastslow.' + type, payload);
      } catch (error) {
        console.error(JSON.stringify({ type: 'room.reminder_record_failed', code: error?.code || 'UNKNOWN' }));
      }
    },
  });
  const roomTimer = setInterval(() => {
    try {
      roomWatch(roomWatchInput());
    } catch (error) {
      console.error(JSON.stringify({ type: 'room.watch_failed', code: error?.code || 'UNKNOWN' }));
    }
  }, 5000);

  const state = () => ({
    at: new Date().toISOString(),
    meetingId: meeting.id,
    meetingNo,
    meetingInstanceId: audience.meetingId || null,
    joinTarget,
    identity: 'Nexus',
    agentMode: 'fast_slow',
    wakeMode: agent.wakeMode,
    issue,
    companyAccessEnabled: companyAllowed(),
    companyAccessMode: audience.mode,
    companyApprovalExpiresAt: audience.until || null,
    meetingMaterials: materials.state(),
    realtime: { ...realtimeConfig, hotwords: realtimeHotwords().length, fullHotwords },
    slowBrain: { model: slowModel, fallback: slowFallback || null, hedgeMs: slowHedgeMs, effort: 'medium' },
    capabilities,
    correction: corrector ? corrector.state() : { enabled: false },
    modelGuard: guard.state(),
    agent: agent.state(),
    tracing: tracer ? tracer.state() : { enabled: false, issue: traceIssue },
    langfuseTracing: langfuseTracer
      ? langfuseTracer.state()
      : {
          enabled: false,
          issue: langfuseIssue ?? (env.LANGFUSE_TRACING === 'true' ? 'LANGFUSE_CONFIG_MISSING' : null),
        },
    transcriptInput: nativeCaptions.state(),
    inputs: inputControls.state(),
    prompts: { ...managedPrompts.state(), activeFast: agent.rt?.prompt ?? null },
    transcript: session
      .latestTranscript()
      .slice(-20)
      .map((e) => ({ id: e.id, text: e.payload.text, final: e.payload.final })),
    latestAnswer: session.contextEvents().findLast((e) => e.type === 'fastslow.answer.generated')?.payload || null,
    board: board.snapshot({ companyAccess: companyAllowed() }),
    cameraStats,
  });
  let cameraStats = null;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(
          JSON.stringify({
            ok: !closing,
            agentMode: 'fast_slow',
            awaitingMeeting: !meetingNo,
            revision: env.NEXUS_BUILD_REVISION || null,
          }),
        );
      }
      // 8.4 /readyz：缓存的存储就绪状态；无引擎为内存模式 ready，lane 冻结/关闭时 503 并附脱敏原因码。
      // 只读引擎已发布状态，不查库、不做长查询、不阻塞事件循环。
      if (req.method === 'GET' && req.url === '/readyz') {
        const ready = readinessResponse({ closing, engine: persistenceEngine });
        res.writeHead(ready.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(ready.payload));
      }
      // The auto-join extension reads only which meeting number to be in (camera reader token).
      if (req.method === 'GET' && req.url === '/join-target') {
        const cameraAuth = req.headers.authorization || '',
          expected = 'Bearer ' + cameraToken;
        if (cameraAuth.length !== expected.length || !timingSafeEqual(Buffer.from(cameraAuth), Buffer.from(expected))) {
          res.writeHead(401);
          return res.end();
        }
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        // Leave only on an explicit, recent request; no target means "do nothing" (a restart never pulls Nexus out).
        const leaving = leaveTarget && Date.now() - leaveTarget.at < 120000 ? leaveTarget.meetingNo : null;
        return res.end(
          JSON.stringify(
            joinTarget
              ? { action: 'join', meetingNo: joinTarget.meetingNo, since: joinTarget.at }
              : leaving
                ? { action: 'leave', meetingNo: leaving }
                : { action: null, meetingNo: null },
          ),
        );
      }
      if (req.method === 'GET' && req.url === '/camera-state') {
        const cameraAuth = req.headers.authorization || '',
          expected = 'Bearer ' + cameraToken;
        if (cameraAuth.length !== expected.length || !timingSafeEqual(Buffer.from(cameraAuth), Buffer.from(expected))) {
          res.writeHead(401);
          return res.end();
        }
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(JSON.stringify(board.snapshot({ companyAccess: companyAllowed() })));
      }
      // Sender-side video stats from the camera page (resolution, fps, bitrate, limitation reason), diagnostics only.
      if (req.method === 'POST' && req.url === '/camera-stats') {
        const cameraAuth = req.headers.authorization || '',
          expected = 'Bearer ' + cameraToken;
        if (cameraAuth.length !== expected.length || !timingSafeEqual(Buffer.from(cameraAuth), Buffer.from(expected))) {
          res.writeHead(401);
          return res.end();
        }
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) {
            res.writeHead(413);
            return res.end();
          }
        }
        const s = JSON.parse(raw || '{}'),
          num = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
        cameraStats = {
          at: new Date().toISOString(),
          width: num(s.width),
          height: num(s.height),
          fps: num(s.fps),
          kbps: num(s.kbps),
          targetKbps: num(s.targetKbps),
          limitation: String(s.limitation || '').slice(0, 20),
          encoder: String(s.encoder || '').slice(0, 40),
          layers: num(s.layers),
          peers: num(s.peers),
          encoders: num(s.encoders),
        };
        return res.end('{"ok":true}');
      }
      const auth = req.headers.authorization || '',
        expected = 'Bearer ' + controlToken;
      if (
        req.headers.origin ||
        auth.length !== expected.length ||
        !timingSafeEqual(Buffer.from(auth), Buffer.from(expected))
      ) {
        res.writeHead(401);
        return res.end();
      }
      if (req.method === 'GET' && req.url === '/identity') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(
          JSON.stringify({
            ok: true,
            targetId: env.NEXUS_TARGET_ID || 'nexus-demo',
            revision: env.NEXUS_BUILD_REVISION || null,
            agentMode: 'fast_slow',
          }),
        );
      }
      if (req.method === 'GET' && /^\/executions\/[0-9a-f-]{36}$/.test(req.url)) {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        try {
          return res.end(
            JSON.stringify(
              await readExecutionFromStore(session, req.url.split('/').at(-1), {
                authorize: (scope, sources) => agent.canUseAnswer({ preparedContext: scope }, sources),
              }),
            ),
          );
        } catch (error) {
          res.writeHead(error.code === 'EXECUTION_ACCESS_DENIED' ? 403 : 404);
          return res.end(JSON.stringify({ code: error.code }));
        }
      }
      if (req.method === 'GET' && req.url === '/inputs') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(JSON.stringify(inputControls.state()));
      }
      if (req.method === 'GET' && req.url === '/executions') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(
          JSON.stringify({
            executions: session
              .contextEvents()
              .filter(
                (event) =>
                  event.type === 'model.execution.manifest' &&
                  agent.canUseAnswer({ preparedContext: event.payload.context }, event.payload.sources),
              )
              .slice(-16)
              .map((event) => ({ callId: event.payload.callId, turnId: event.payload.context.turnId, seq: event.seq })),
          }),
        );
      }
      if (req.method === 'GET' && req.url === '/prompts') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(JSON.stringify(managedPrompts.state()));
      }
      if (req.method === 'GET' && req.url === '/state') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(state()));
      }
      if (req.method !== 'POST') {
        res.writeHead(404);
        return res.end();
      }
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (
          raw.length >
          (['/native-events', '/meeting-context', '/meeting-context-events', '/roster-state'].includes(req.url)
            ? 262144
            : req.url === '/inputs'
              ? 32000
              : 4096)
        ) {
          res.writeHead(413);
          return res.end();
        }
      }
      const body = JSON.parse(raw || '{}');
      if (req.url === '/inputs') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        try {
          return res.end(JSON.stringify(inputControls.command(body)));
        } catch (error) {
          res.writeHead(error.code === 'INPUT_SCOPE_CHANGED' ? 409 : 400);
          return res.end(JSON.stringify({ code: error.code || 'INPUT_COMMAND_INVALID' }));
        }
      }
      if (req.url === '/prompts') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        try {
          return res.end(JSON.stringify(managedPrompts.command(body)));
        } catch (error) {
          res.writeHead(error.code === 'PROMPT_SCOPE_CHANGED' ? 409 : 400);
          return res.end(JSON.stringify({ code: error.code || 'PROMPT_COMMAND_INVALID' }));
        }
      }
      if (req.url === '/stop') {
        agent.stop('operator_stopped');
        await microphone.close();
      } else if (req.url === '/reset') {
        // 6.1 保存型操作：200 等待 context.reset 的 receipt；旧世代（bindingGeneration 不匹配）409。
        const generation = bindingGeneration;
        const ack = await handleDurableCommand({
          engine: persistenceEngine,
          body,
          generation,
          expectedGeneration: generation,
          status: 200,
          success: { ok: true },
          execute: () => {
            // session.resetContext 只停 legacy session.current；正在运行的 FastSlow turn 必须由 agent.stop 停止
            agent.stop('operator_reset');
            agent.resetConversation();
            nativeCaptions.stop();
            fastWake.stopStream();
            materials.reset();
            const event = session.resetContext('operator_reset');
            traceBridge.newThread(session.context.id || meeting.id);
            bindNativeCaptions({ no: meetingNo, generation: ++bindingGeneration, boundSession: session });
            briefingSignature = '';
            resetBrief();
            agent.setBriefing('');
            agent.setAnticipated([]);
            issue = null;
            return event;
          },
        });
        if (ack.status !== 200) {
          res.writeHead(ack.status, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(ack.payload));
        }
      } else if (req.url === '/join') {
        // Auto-join: switch to the meeting (new context) without restarting, then let the browser extension join it.
        if (!/^\d{9,12}$/.test(body.meetingNo || '')) throw Error('Invalid meeting number');
        const generation = bindingGeneration;
        let attempt;
        // 6.1：先持久接纳入会意图，再发布 joinTarget；旧世代命令 409 STALE_BINDING。
        const ack = await handleDurableCommand({
          engine: persistenceEngine,
          body,
          generation,
          expectedGeneration: generation,
          status: 200,
          success: { ok: true },
          execute: () => {
            attempt = ++joinAttempt;
            const switched = body.meetingNo !== meetingNo;
            let ready = null;
            if (switched) {
              closeDeep('meeting_switched');
              agent.stop('meeting_switched');
              agent.resetConversation();
              fastWake.stopStream();
              briefingSignature = '';
              anticipatedSignature = '';
              resetBrief();
              agent.setBriefing('');
              agent.setAnticipated([]);
              ready = bindMeeting({ no: body.meetingNo, title: String(body.title || '').slice(0, 120) });
            }
            // Entering a meeting starts from the orb, not the last answer of a previous one.
            // A repeated join for the same meeting never wipes an answer that is still being given.
            if (switched || !(agent.speaking || (agent.turn && !agent.turn.done))) board.idle();
            session.append('meeting.join_requested', {
              meetingNo: body.meetingNo,
              source: String(body.source || 'operator').slice(0, 40),
            });
            agent.ensure().catch(() => {});
            // 入会意图的权威锚点：换会时用新绑定的 client_ready，重复加入用本次 join_requested。
            return (
              ready ?? store.events(meeting.id).findLast((event) => event.type === 'meeting.join_requested') ?? null
            );
          },
        });
        if (ack.status !== 200) {
          res.writeHead(ack.status, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(ack.payload));
        }
        // 6.1：入会意图持久接纳（committed）之后才发布 joinTarget，扩展据此才真正入会；
        // 503（unknown/拒绝）时不发布，避免扩展加入一个尚未持久确认的会议。
        if (attempt !== joinAttempt) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, code: 'STALE_BINDING' }));
        }
        leaveTarget = null;
        joinTarget = {
          meetingNo: body.meetingNo,
          at: Date.now(),
          title: String(body.title || '').slice(0, 120),
          attempt,
          intent: randomUUID(),
        };
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ok: true, joinIntent: joinTarget.intent }));
      } else if (req.url === '/leave') {
        if (body.meetingNo && body.meetingNo !== joinTarget?.meetingNo) throw Error('Not the current target');
        if (body.joinIntent && body.joinIntent !== joinTarget?.intent) throw Error('Not the current join intent');
        leaveTarget = { meetingNo: body.meetingNo || joinTarget?.meetingNo || meetingNo, at: Date.now() };
        joinTarget = null;
        joinAttempt++;
        nativeCaptions.stop();
        closeDeep('meeting_left');
        agent.stop('meeting_left');
        board.idle();
        audience.revoke('meeting_left');
        session.append('meeting.leave_requested', { meetingNo, meetingId: audience.meetingId || null });
      } else if (req.url === '/meeting-id') {
        const previous =
          audience.meetingId ||
          session.contextEvents().findLast((event) => event.type === 'meeting.instance_bound')?.payload.meetingId;
        const decision = resolveMeetingReceipt({
          target: joinTarget,
          attempt: joinAttempt,
          meetingNo,
          previousId: previous,
          receipt: body,
        });
        if (!decision) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, code: 'STALE_BINDING' }));
        }
        if (decision !== 'duplicate') {
          if (!previous && persistenceEngine?.driver?.findFeishuSession) {
            let restored;
            try {
              restored = await prepareMeetingRestore({
                store,
                findSession: () =>
                  persistenceEngine.driver.findFeishuSession({ meetingNo, instanceId: body.meetingId }),
                currentBinding: () => ({
                  target: joinTarget,
                  session,
                  generation: bindingGeneration,
                  contextId: session.context.id,
                }),
              });
            } catch (error) {
              if (error.code !== 'STALE_BINDING') throw error;
              res.writeHead(409, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, code: 'STALE_BINDING' }));
            }
            if (restored) {
              agent.stop('restore_session');
              agent.resetConversation();
              fastWake.stopStream();
              nativeCaptions.stop();
              meeting = store.installRestore(restored);
              session = openBoundSession(meeting.id);
              bindNativeCaptions({ no: meetingNo, generation: ++bindingGeneration, boundSession: session });
              traceBridge.newThread(session.context.id || meeting.id);
              board.idle();
            }
          }
          const lifecycle = session
            .contextEvents()
            .findLast(
              (event) =>
                (event.type === 'meeting.leave_requested' || event.type === 'meeting.instance_bound') &&
                event.payload.meetingId === body.meetingId,
            );
          const ageMs = lifecycle?.type === 'meeting.leave_requested' ? Date.now() - lifecycle.at : null;
          const expiredReconnect = ageMs != null && (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 300000);
          if (decision === 'new_instance' || expiredReconnect) {
            closeDeep('new_meeting_instance');
            traceBridge.newThread();
            corrector?.reset();
            guard.reset();
            agent.stop('new_meeting_instance');
            agent.resetConversation();
            fastWake.stopStream();
            nativeCaptions.stop();
            materials.reset();
            session.resetContext('new_meeting_instance');
            bindNativeCaptions({ no: meetingNo, generation: ++bindingGeneration, boundSession: session });
            audience = new OpenAudience({ meetingNo, meetingId: body.meetingId });
            materials = new MeetingMaterials({
              meetingNo,
              meetingId: body.meetingId,
              reader: new MeetingDocumentReader(),
              allowed: companyAllowed,
              selfId: NEXUS_OPEN_ID,
              onEvent: () => {
                resetBrief();
                pushPersona();
              },
            });
            briefingSignature = '';
            anticipatedSignature = '';
            resetBrief();
            agent.setBriefing('');
            agent.setAnticipated([]);
            board.idle();
          }
          session.append('meeting.instance_bound', {
            meetingNo,
            meetingId: body.meetingId,
            continued: (decision === 'reconnect' || Boolean(lifecycle)) && !expiredReconnect,
          });
          audience.meetingId = body.meetingId;
          materials.meetingId = body.meetingId;
          traceBridge.newThread(session.context.id || meeting.id);
          if (body.replacesMeetingId) joinTarget.replacedMeetingId = body.replacesMeetingId;
          joinTarget.meetingId = body.meetingId;
        }
      }
      // Push to talk from the keyboard-mic helper: {action:'down'|'up'|'stop'}; the response says whether it took effect.
      // 'stop' (the helper's stop key) silences Nexus at once, fallback speech included, and returns the canvas to the orb.
      else if (req.url === '/ptt') {
        if (!['down', 'up', 'stop'].includes(body.action)) throw Error('Unexpected action');
        if (body.action === 'stop') {
          const applied = agent.hush('stop_key');
          if (microphone.current) microphone.close().catch(() => {});
          board.idle('继续听会');
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ ok: true, applied, wakeMode: agent.wakeMode }));
        }
        const applied = body.action === 'down' ? agent.pttDown() : agent.pttUp();
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ok: true, applied, wakeMode: agent.wakeMode }));
      } else if (req.url === '/wake-mode') {
        if (!['ptt', 'voice'].includes(body.mode)) throw Error('Unexpected mode');
        agent.setWakeMode(body.mode);
        session.append('fastslow.wake_mode', { mode: agent.wakeMode });
      } else if (req.url === '/native-start') {
        if (leaveTarget || body.meetingId !== audience.meetingId) throw Error('Unexpected native meeting');
        nativeCaptions.start(body);
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ok: true, companyAccessEnabled: companyAllowed(), bindingGeneration }));
      } else if (req.url === '/native-events') {
        // 6.1/6.2 ACK 语义：整批验证→查原 receipt→复核 generation→同步接纳→等待 durable→200；
        // 校验失败仍由外层 catch 映射 400。durable unknown → 503 COMMIT_UNKNOWN，确定拒绝 → 503 不可重试。
        const ack = await handleNativeEvents({
          body,
          captions: nativeCaptions,
          materials,
          engine: persistenceEngine,
          getBindingGeneration: () => bindingGeneration,
        });
        if (ack.status !== 200) {
          res.writeHead(ack.status, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(ack.payload));
        }
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ...ack.payload, companyAccessEnabled: companyAllowed() }));
      } else if (req.url === '/native-stop') {
        if (body.meetingId !== audience.meetingId || body.bindingGeneration !== bindingGeneration) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, code: 'STALE_BINDING' }));
        }
        nativeCaptions.stop();
      }
      // Stop the answer in flight only when access actually goes from open to closed; while it is
      // already closed, repeated roster or failure signals must not keep cutting Nexus off mid-sentence.
      else if (req.url === '/roster-state') {
        const was = audience.valid;
        if (!audience.observe(body) && was) agent.stop(audience.reason || 'meeting_audience_changed');
        materials.observe(body);
      } else if (req.url === '/meeting-context') {
        materials.observe(body);
      } else if (req.url === '/meeting-context-events') {
        materials.ingest({ ...body, history: true });
      } else if (req.url === '/company-approval') {
        if (body.enabled === true) {
          if (body.meetingNo !== meetingNo || body.verifiedAudience !== '林知远,Nexus')
            throw Error('Unexpected audience');
          audience.manual();
        } else {
          const was = audience.valid;
          audience.revoke();
          if (was) agent.stop('company_access_changed');
        }
      } else {
        res.writeHead(404);
        return res.end();
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, companyAccessEnabled: companyAllowed() }));
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ ok: false }));
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(JSON.stringify({ type: 'voice.ready', port, agentMode: 'fast_slow' }));
  const heartbeat = setInterval(
    () =>
      writeFile(
        join(directory, 'voice-status.json'),
        JSON.stringify({ at: new Date().toISOString(), running: !closing, issue, agent: agent.state() }),
        { mode: 0o600 },
      ).catch(() => {}),
    2000,
  );
  // 关停 drain 期限：与 deployment/start.sh 的 SHUTDOWN_GRACE_SECONDS=10 对齐，超时如实报告未排空。
  const SHUTDOWN_DRAIN_TIMEOUT_MS = 10000;
  async function shutdown() {
    if (closing) return;
    closing = true;
    try {
      closeDeep('shutdown');
    } catch {}
    clearInterval(timer);
    clearInterval(prepTimer);
    clearInterval(roomTimer);
    clearInterval(heartbeat);
    fastWake.close();
    input.close();
    await agent.close();
    await traceBridge.close();
    await microphone.close();
    // 8.4 关停顺序：closing → 停接纳 → 停副作用并收集终态 → 有期限 drain（默认 10s）→ 关 DB → 关服务；
    // drain 不完整时如实记录，不宣称 flush 完成。
    if (persistenceEngine) {
      const drained = await persistenceEngine.close({ drainTimeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS });
      if (!drained.drained)
        console.log(
          JSON.stringify({
            type: 'persistence.drain_incomplete',
            pending: drained.pending.length,
            unknown: drained.unknown.length,
          }),
        );
    }
    server.close();
    store.close();
  }
  return { server, agent, shutdown };
}
