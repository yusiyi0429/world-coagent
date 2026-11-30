import { readCompanyProgress } from '@nexus/config/company-progress.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer, WebSocket } from 'ws';
import { MeetingStore } from '@nexus/session/store.mjs';
import { MeetingSession } from '@nexus/session/session.mjs';
import { saveExecution, readExecutionFromStore } from '@nexus/session/execution-archive.mjs';
import { SpeechClient } from '@nexus/session/speech.mjs';
import { WorldReader } from '@nexus/session/world.mjs';
import { createWorldClient } from '@nexus/world/client.ts';
import { FastSlowAgent, sessionConfig, fastSystemRole, baseSpeakingStyle } from '@nexus/meeting/fast-slow.mjs';
import { RealtimeDialog } from '@nexus/meeting/realtime-dialog.mjs';
import { FastWake } from '@nexus/meeting/fast-wake.mjs';
import { MeetingBoard } from '@nexus/meeting/board.mjs';
import { AnswerEvidenceRegion } from '@nexus/meeting/answer-evidence.mjs';
import {
  createSlowBrain,
  createVisualGen,
  createEarlierSummarizer,
  parseDeepWriter,
} from '@nexus/meeting/slow-brain.mjs';
import { createFastReadiness } from '@nexus/meeting/fast-readiness.mjs';
import { createManagedPrompts } from '@nexus/meeting/managed-prompts.mjs';
import { createInputControls } from '@nexus/meeting/input-controls.mjs';
import { createAnswerCheck, createFactChecker, createCloser, createSelfCheck } from '@nexus/meeting/correction.mjs';
import { ModelGuard, loadSensitiveRules } from '@nexus/meeting/redaction.mjs';
import { createTracer } from '@nexus/meeting/langsmith-trace.mjs';
import { createTracer as createLangfuseTracer } from '@nexus/meeting/langfuse-trace.mjs';
import { chatConfig, createChatClient, createDeepThinker } from '@nexus/meeting/deep-think.mjs';
import { AuricleVad } from '@nexus/meeting/auricle-vad.mjs';
import { validateLiveConfig, worldOrigin } from '@nexus/config/env.mjs';
import { fastslowRecordedEventTypes } from '@nexus/meeting/fastslow-event-policy.mjs';
import { sourceReferences } from '@nexus/meeting/model-dialogue.mjs';
import { fromWorld } from '@nexus/meeting/briefing.mjs';
import { TextDialog } from './text-dialog.mjs';
import { createMockServices } from './mock-services.mjs';
import { BrowserPlayer } from './browser-player.mjs';
import { handleDurableCommand, staleGeneration } from '@nexus/session/durable-command.mjs';
import { readinessResponse } from '@nexus/session/readiness-status.mjs';

// 关停 drain 期限：与 deployment/start.sh 的 SHUTDOWN_GRACE_SECONDS=10 对齐，超时如实报告未排空。
const SHUTDOWN_DRAIN_TIMEOUT_MS = 10000;
// 保存型命令的 ACK 等待上限：与 /native-events 的 NATIVE_ACK_TIMEOUT_MS 同量级。
const COMMAND_TIMEOUT_MS = 5000;

// persistence 为可选注入的持久化引擎（T5 接线）：仅 live 模式接入；
// MemoryPersistence/离线 fixture 场景（mock 模式）保持现状，不注入引擎。
export function createLocalApp({
  config = {},
  mode = 'mock',
  services = null,
  persistence = null,
  commandTimeoutMs = COMMAND_TIMEOUT_MS,
  drainTimeoutMs = SHUTDOWN_DRAIN_TIMEOUT_MS,
} = {}) {
  if (!['mock', 'live'].includes(mode)) throw new Error('Invalid local mode');
  if (mode === 'live') validateLiveConfig(config);
  if (persistence && mode !== 'live') throw new Error('持久化引擎只允许在 live 模式注入');
  const store = new MeetingStore(':memory:', persistence ? { persistence } : {});
  const meeting = store.create({ title: 'Nexus 本地会中测试' });
  const session = new MeetingSession(store, meeting.id, { projectMessages: true });
  const board = new MeetingBoard();
  const evidence = new AnswerEvidenceRegion({ update: (patch) => board.set(patch) });
  const clients = new Set();
  const events = [];
  const broadcast = (data) => {
    const text = JSON.stringify(data);
    for (const client of clients) if (client.readyState === WebSocket.OPEN) client.send(text);
  };
  const player = new BrowserPlayer({ broadcast, mode });
  const guard = new ModelGuard(loadSensitiveRules(config.NEXUS_SENSITIVE_RULES ? [config.NEXUS_SENSITIVE_RULES] : []));
  const managedPrompts = createManagedPrompts({
    config,
    getScope: () => ({ meetingId: meeting.id, contextId: session.context.id }),
    redact: guard.redactor('managed_prompt'),
  });
  const resolvePrompt = (args) => managedPrompts.resolve(args);
  const inputControls = createInputControls({
    getScope: () => ({ meetingId: meeting.id, contextId: session.context.id }),
    redact: guard.redactor('input_override'),
  });
  const resolveInput = () => inputControls.state();
  const speech = new SpeechClient({
    key: config.VOLC_SPEECH_API_KEY,
    asrResource: config.VOLC_ASR_RESOURCE_ID,
    ttsResource: config.VOLC_TTS_RESOURCE_ID,
    speaker: config.VOLC_REALTIME_SPEAKER || 'zh_male_yuanboxiaoshu_uranus_bigtts',
    sampleRate: 24000,
  });
  const model = {
    key: config.MEETING_MODEL_API_KEY,
    base: config.MEETING_MODEL_BASE_URL,
    model: config.NEXUS_SLOW_MODEL || 'wangsu/claude-sonnet-5-5',
    effort: 'medium',
  };
  const world = new WorldReader({
    client: createWorldClient({ origin: worldOrigin(config), token: config.MEETING_WORLD_READ_TOKEN }),
    includeContext: true,
  });
  const companyAvailable = () =>
    services?.companyAvailable?.() ?? (mode === 'mock' || (config.NEXUS_LOCAL_WORLD === '1' && world.ready));
  const mock = mode === 'mock' ? createMockServices() : null;
  const runtime = services ||
    mock || {
      retrieve: async (question, options) =>
        companyAvailable() ? [...(await world.search(question, options)), readCompanyProgress()] : [],
      fastReadiness: createFastReadiness({
        ...model,
        redact: guard.redactor('rag'),
        threshold: Number(config.NEXUS_FAST_CONFIDENCE) || 0.8,
        timeoutMs: Number(config.NEXUS_FAST_CHECK_MS) || 2500,
      }),
      slowBrain: createSlowBrain({
        ...model,
        resolvePrompt,
        resolveInput,
        redact: guard.redactor('slow_brain'),
        webSearch: config.BOCHA_API_KEY ? { apiKey: config.BOCHA_API_KEY } : null,
        fallbackModel: config.NEXUS_SLOW_FALLBACK_MODEL ?? 'wangsu/gpt-6.1-sol',
        hedgeMs: Number(config.NEXUS_SLOW_HEDGE_MS ?? 15000),
      }),
      synthesize: (text, options) => speech.synthesize(text, options),
    };
  const sourceVersions = new Map();
  const sourceHashes = new Map();
  let sourceRead = 0;
  const versionOf = (source) =>
    source.version ?? source.objectVersion ?? String(source.id || '').match(/@(\d+)(?:#|$)/u)?.[1];
  const rememberSources = (sources) => {
    for (const source of sourceReferences(sources)) {
      if (source.objectId && versionOf(source) != null) sourceVersions.set(source.objectId, String(versionOf(source)));
      for (const item of source.objectVersions ?? []) sourceVersions.set(item.objectId, String(item.version));
      sourceHashes.set(source.id, source.hash);
    }
    for (const entries of [sourceVersions, sourceHashes])
      while (entries.size > 512) entries.delete(entries.keys().next().value);
  };
  const currentSources = (sources) =>
    sourceReferences(sources).every((source) => {
      if (source.objectId && sourceVersions.get(source.objectId) !== String(versionOf(source))) return false;
      if ((source.objectVersions ?? []).some((item) => sourceVersions.get(item.objectId) !== String(item.version)))
        return false;
      return Boolean(source.objectId || source.objectVersions?.length) || sourceHashes.get(source.id) === source.hash;
    });
  const retrieve = async (...args) => {
    const contextId = session.context.id;
    const read = ++sourceRead;
    try {
      const sources = await runtime.retrieve(...args);
      if (contextId === session.context.id && read === sourceRead) rememberSources(sources);
      return sources;
    } catch (error) {
      if (contextId === session.context.id && read === sourceRead) {
        sourceVersions.clear();
        sourceHashes.clear();
      }
      throw error;
    }
  };
  const revalidateEvidence = async (sources, options) => {
    sources = sourceReferences(sources);
    if (services?.validateSources) return services.validateSources(sources, options);
    if (mode === 'mock' || services) return currentSources(sources);
    const worldSources = sources.filter(fromWorld);
    if (worldSources.length && !(await world.revalidate(worldSources, options))) return false;
    return sources
      .filter((source) => source.origin === 'curated_company_progress')
      .every((source) => source.hash === sourceReferences([readCompanyProgress()])[0]?.hash);
  };
  let inputMode = 'text';
  // 绑定世代：保存型命令可携带 bindingGeneration，旧世代命令一律 409 STALE_BINDING。
  // 本地应用不切会，世代在 reset/stop 的短转换临界区递增。
  let requestGeneration = 0;
  let tracer = null;
  let langfuseTracer = null;
  let closing = false;
  let submitting = false;
  let interaction = 0;
  let fastWake = null;
  // 短转换临界区：reset/stop/input 的第一步全部同步完成——递增 token、静音、摘除旧句柄并复位状态，
  // 之后才异步关闭捕获的旧句柄。临界区不跨 await：期间到达的新请求只能看到已复位的状态，
  // 拿不到旧 agent.rt；旧句柄经局部引用关闭，不再经过可变的 agent.rt。
  const beginTransition = () => {
    interaction++;
    requestGeneration++;
    agent.stop('stop_key');
    const staleRt = agent.rt;
    agent.rt = null;
    return staleRt;
  };
  // 无显式 operationId 的同步接纳点（agent 发起的 fastslow.question.accepted）：
  // 先登记等待者，事件落入 session 时取出该接纳的 receipt，作为 HTTP 等待 durable 的锚点。
  // 等待上限由调用方持有的有界 deadline 控制：未观察到事件（引擎 pending 或该 turn 被丢弃）
  // 返回无 receipt 的成功码；引擎同步确定拒绝时把原错误传给等待者，由 HTTP 层映射 503。
  const pendingCommands = [];
  const pendingCommandReceipt = (eventType) => {
    let receipt = null,
      rejection = null,
      resolveReceipt;
    const promise = new Promise((resolve) => {
      resolveReceipt = resolve;
    });
    pendingCommands.push({
      eventType,
      finish: (value) => {
        receipt = value;
        resolveReceipt(value);
      },
      fail: (error) => {
        rejection = error;
        resolveReceipt(null);
      },
    });
    return {
      get receipt() {
        return receipt;
      },
      get rejection() {
        return rejection;
      },
      then: (ok, fail) => promise.then(ok, fail),
    };
  };
  const resolvePendingCommand = (eventType, event) => {
    if (!event?.operationId) return;
    for (const pending of pendingCommands) {
      if (pending.eventType !== eventType) continue;
      pending.finish(store.receiptOf(event.id));
    }
  };
  const rejectPendingCommand = (eventType, error) => {
    for (const pending of pendingCommands) {
      if (pending.eventType === eventType) pending.fail(error);
    }
  };
  const settlePendingCommand = (eventType) => {
    for (let index = pendingCommands.length - 1; index >= 0; index -= 1) {
      if (pendingCommands[index].eventType === eventType) pendingCommands.splice(index, 1);
    }
  };
  // 有界等待：只取消本次 ACK 等待，不取消共享写（6.1）。到期返回 null，由调用方按“未观察到接纳”处理。
  const boundedDeadline = (timeoutMs) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    });
  const onEvent = (type, payload) => {
    if (type === 'model.execution') {
      try {
        saveExecution(session, payload.record);
      } catch (error) {
        console.error(
          JSON.stringify({ type: 'execution.archive_failed', code: error.code || 'EXECUTION_ARCHIVE_FAILED' }),
        );
      }
      if (agent.canUseAnswer({ preparedContext: payload.record.context }, payload.record.sources)) {
        tracer?.onEvent(type, payload);
        langfuseTracer?.onEvent(type, payload);
      }
      return;
    }
    tracer?.onEvent(type, payload);
    langfuseTracer?.onEvent(type, payload);
    if (type === 'question.accepted') evidence.begin(payload.answerId);
    if (type === 'answer.evidence') evidence.add(payload);
    // live 模式事件策略与飞书统一：同一份生命周期清单落入 session（含持久化投影），
    // trace/record 等诊断字段不进入；mock 模式维持仅 UI 广播的现状。
    if (type.startsWith('slow.')) session.recordReasoningTool(type, payload);
    if (fastslowRecordedEventTypes.includes(type)) {
      const { trace, record, ...safe } = payload || {};
      // 记录失败必须可见：投影拒绝（满队列/已关闭）时留结构化日志，不静默吞掉；
      // 同时把拒绝传给正在等待该接纳的 HTTP 命令，不再声称 202 已持久接纳。
      try {
        resolvePendingCommand(type, session.append('fastslow.' + type, safe));
      } catch (error) {
        console.error(
          JSON.stringify({
            type: 'fastslow.session_append_failed',
            eventType: type,
            code: error?.code || 'APPEND_REJECTED',
          }),
        );
        rejectPendingCommand(type, error);
      }
    }
    if (type.endsWith('.trace') || type === 'answer.context') return;
    const { trace, record, ...safePayload } = payload || {};
    const event = { at: Date.now(), type, payload: safePayload };
    events.push(event);
    if (events.length > 200) events.shift();
    broadcast({ type: 'event', event });
  };
  const chat = mode === 'live' && !services ? chatConfig(config) : null;
  const deepThink = chat
    ? createDeepThinker({
        chat: createChatClient(chat),
        redact: guard.redactor('deep_chat'),
        limitMs: chat.limitMs,
        rewrite: createSlowBrain({
          ...model,
          resolvePrompt,
          resolveInput,
          mode: 'slow-deep',
          parse: parseDeepWriter,
          redact: guard.redactor('slow_brain'),
        }),
      })
    : null;
  const check = mode === 'live' && config.NEXUS_CORRECTION !== '0' ? createFactChecker(model) : null;
  const agent = new FastSlowAgent({
    // TextDialog 不使用实时模型 system，不把离线或文字夹具标成快口实验已生效。
    prepareRealtime: async ({ signal }) => {
      if (mode !== 'live' || services || inputMode !== 'voice') return {};
      const resolved = await managedPrompts.resolve({
        role: 'fast',
        baseSystem: fastSystemRole(),
        signal,
        maxChars: 3600,
      });
      return { systemRole: resolved.instructions, prompt: resolved.prompt };
    },
    createRealtime: ({ systemRole = fastSystemRole() } = {}) =>
      services?.createRealtime
        ? services.createRealtime()
        : inputMode === 'voice'
          ? new RealtimeDialog({
              apiKey: config.VOLC_REALTIME_API_KEY || config.VOLC_SPEECH_API_KEY,
              appId: config.VOLC_REALTIME_APP_ID,
              accessKey: config.VOLC_REALTIME_ACCESS_KEY,
              session: sessionConfig({
                systemRole,
                speakingStyle: baseSpeakingStyle,
                speaker: config.VOLC_REALTIME_SPEAKER || 'zh_male_yuanboxiaoshu_uranus_bigtts',
                model: config.VOLC_REALTIME_MODEL || '1.2.1.1',
              }),
            })
          : new TextDialog({ synthesize: runtime.synthesize }),
    player,
    retrieve,
    slowBrain: runtime.slowBrain,
    fastReadiness: runtime.fastReadiness,
    transcript: () => session.latestTranscript(),
    companyAvailable,
    messageWindow: () => session.messageWindow(),
    revalidateSources: revalidateEvidence,
    renderReceipt: runtime.synthesize,
    renderPreparedSpeech: runtime.synthesize,
    deepThink,
    redact: guard.redactor('rag'),
    ...(mode === 'live' && !services
      ? {
          visualGen: createVisualGen({ ...model, model: 'aliyun/qwen3.8-flash', redact: guard.redactor('visual') }),
          summarizeEarlier: createEarlierSummarizer({ ...model, redact: guard.redactor('summary') }),
          checkAnswer:
            check && config.NEXUS_ANSWER_CORRECTION !== '0'
              ? createAnswerCheck({ check, allowed: companyAvailable })
              : null,
          selfCheck: config.NEXUS_SELF_CHECK === '0' ? null : createSelfCheck(model),
          closer: config.NEXUS_CLOSER === '0' ? null : createCloser(model),
          vad: config.NEXUS_BARGE_IN === '0' ? null : new AuricleVad(),
        }
      : {}),
    capturePreparedContext: () => ({ meetingId: meeting.id, contextId: session.context.id }),
    validatePreparedContext: (lease, sources = []) =>
      lease?.meetingId === meeting.id &&
      lease.contextId === session.context.id &&
      (!sources.length || companyAvailable()) &&
      currentSources(sources),
    onBoard: (patch) => board.set(patch),
    onChat: ({ text, question }) => board.postChat(text, question),
    onEvent,
    slowQuietMs: mode === 'mock' ? 0 : 2000,
    followUpMs: mode === 'mock' ? 100 : 7000,
  });
  // 注入引擎时启动先 await loadMeeting hydration，并写入 storage.hydrated 恢复标记（7.3）；
  // 失败按 fail-closed 拒绝开启持久模式（ready 拒绝，调用方不得继续使用），原因以脱敏 code 记录。
  // tracer 失败维持原语义（记录事件不阻断）；hydration 失败不得被吞掉。
  const hydrate = persistence
    ? store.hydrate(meeting.id).catch((error) => {
        console.error(JSON.stringify({ type: 'storage.hydration_failed', code: error?.code || 'HYDRATION_FAILED' }));
        throw error;
      })
    : Promise.resolve(null);
  const ready =
    mode === 'live' && !services
      ? hydrate.then(() =>
          Promise.all([
            createTracer(config, { redact: guard.redactor('trace') }).then((value) => {
              if (closing) return value?.close();
              tracer = value;
              tracer?.newThread(session.context.id || meeting.id);
            }),
            createLangfuseTracer(config, { redact: guard.redactor('trace') }).then((value) => {
              if (closing) return value?.close();
              langfuseTracer = value;
              langfuseTracer?.newThread(session.context.id || meeting.id);
            }),
          ]).catch(() => onEvent('tracing.unavailable', {})),
        )
      : hydrate.then(() => {});
  const state = () => ({
    mode,
    inputMode,
    agent: agent.state(),
    board: board.snapshot({ companyAccess: companyAvailable() }),
    events: events.slice(),
    transcript: session.latestTranscript().map((e) => e.payload),
    inputs: inputControls.state(),
    prompts: {
      ...managedPrompts.state(),
      activeFast: agent.rt?.prompt ?? null,
      executionMode: mode === 'mock' ? 'fixture' : services ? 'injected' : inputMode === 'voice' ? 'voice' : 'text',
    },
    configuration: {
      model: mode === 'live' ? model.model : 'offline-fixture',
      world: config.NEXUS_LOCAL_WORLD === '1' && world.ready && !services && mode === 'live',
      tracing: Boolean(tracer || langfuseTracer),
      deepThink: Boolean(deepThink),
      redactionRules: guard.rules.length,
    },
  });
  const server = createServer(async (request, response) => {
    const json = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    try {
      const host = request.headers.host;
      if (!host || !/^127\.0\.0\.1:\d+$/.test(host)) return json(403, { code: 'HOST_REJECTED' });
      if (request.headers.origin && request.headers.origin !== 'http://' + host)
        return json(403, { code: 'ORIGIN_REJECTED' });
      if (request.method === 'GET' && /^\/api\/executions\/[0-9a-f-]{36}$/.test(request.url)) {
        if (request.headers.origin && request.headers.origin !== 'http://' + host)
          return json(403, { code: 'ORIGIN_REJECTED' });
        try {
          const evidence = await readExecutionFromStore(session, request.url.split('/').at(-1), {
            authorize: (scope, sources) => agent.canUseAnswer({ preparedContext: scope }, sources),
          });
          if (
            !(await revalidateEvidence(evidence.record.sources)) ||
            !agent.canUseAnswer({ preparedContext: evidence.record.context }, evidence.record.sources)
          )
            return json(403, { code: 'EXECUTION_ACCESS_DENIED' });
          return json(200, evidence);
        } catch (error) {
          return json(error.code === 'EXECUTION_ACCESS_DENIED' ? 403 : 404, {
            code: error.code || 'EXECUTION_UNAVAILABLE',
          });
        }
      }
      if (request.method === 'GET' && request.url === '/api/inputs') return json(200, inputControls.state());
      if (request.method === 'GET' && request.url === '/api/executions')
        return json(200, {
          executions: session
            .contextEvents()
            .filter(
              (event) =>
                event.type === 'model.execution.manifest' &&
                agent.canUseAnswer({ preparedContext: event.payload.context }, event.payload.sources),
            )
            .slice(-16)
            .map((event) => ({ callId: event.payload.callId, turnId: event.payload.context.turnId, seq: event.seq })),
        });
      if (request.method === 'GET' && request.url === '/api/prompts') return json(200, managedPrompts.state());
      if (request.method === 'GET' && request.url === '/api/state') return json(200, state());
      if (request.method === 'GET' && request.url === '/health') return json(200, { ok: true, mode });
      // 8.4：/healthz 语义为缓存存活；/readyz 表达存储就绪（无引擎=内存模式，有引擎看 lane 状态）。
      if (request.method === 'GET' && request.url === '/readyz') {
        const ready = readinessResponse({ closing, engine: persistence });
        return json(ready.status, ready.payload);
      }
      const assets = {
        '/': ['index.html', 'text/html'],
        '/app.js': ['app.js', 'text/javascript'],
        '/style.css': ['style.css', 'text/css'],
        '/capture-worklet.js': ['capture-worklet.js', 'text/javascript'],
      };
      if (request.method === 'GET' && request.url === '/render-board.js') {
        response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
        return response.end(
          await readFile(new URL('../../packages/meeting/src/camera/render-board.js', import.meta.url)),
        );
      }
      if (request.method === 'GET' && assets[request.url]) {
        const [file, type] = assets[request.url];
        response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        return response.end(await readFile(new URL('./public/' + file, import.meta.url)));
      }
      if (request.method !== 'POST') return json(404, { code: 'NOT_FOUND' });
      if (!request.headers['content-type']?.startsWith('application/json')) return json(415, { code: 'JSON_REQUIRED' });
      let raw = '';
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > 32000) return json(413, { code: 'BODY_TOO_LARGE' });
      }
      const body = JSON.parse(raw || '{}');
      if (request.url === '/api/inputs') {
        try {
          return json(200, inputControls.command(body));
        } catch (error) {
          return json(error.code === 'INPUT_SCOPE_CHANGED' ? 409 : 400, {
            code: error.code || 'INPUT_COMMAND_INVALID',
          });
        }
      }
      if (request.url === '/api/prompts') {
        try {
          return json(200, managedPrompts.command(body));
        } catch (error) {
          return json(error.code === 'PROMPT_SCOPE_CHANGED' ? 409 : 400, {
            code: error.code || 'PROMPT_COMMAND_INVALID',
          });
        }
      }
      if (['/api/question', '/api/context'].includes(request.url)) {
        if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 6000)
          return json(400, { code: 'TEXT_INVALID' });
      }
      if (request.url === '/api/question') {
        if (submitting || (agent.turn && !agent.turn.done)) return json(409, { code: 'ANSWER_BUSY' });
        submitting = true;
        const acceptedInteraction = interaction;
        // 6.1：202 = 命令已持久接纳（等待 receipt），不代表模型完成或已播放。
        // 只有存在权威写入（注入引擎或调用方给出 operationId）才等待 receipt；
        // 无引擎且无 operationId 的离线 fixture 保持原现行为：不等待、不声明持久化。
        const waitForReceipt = Boolean(persistence || body.operationId);
        const pending = waitForReceipt ? pendingCommandReceipt('question.accepted') : null;
        const ack = await handleDurableCommand({
          engine: persistence,
          body,
          generation: requestGeneration,
          expectedGeneration: requestGeneration,
          status: 202,
          success: { accepted: true },
          timeoutMs: commandTimeoutMs,
          execute: async () => {
            void (async () => {
              try {
                const rt = await agent.ensure();
                // token 复核必须在启动 handleQuestion 前完成：reset 期间以旧 token 提交的请求在临界区后不得执行
                if (closing || interaction !== acceptedInteraction) {
                  // ensure 可能已把为旧 token 打开的句柄装回 agent.rt；仍指向该句柄时同步摘除并关闭，
                  // 避免旧世代句柄泄漏存活或被新请求复用（新句柄已在临界区换新，不动它）
                  if (rt && agent.rt === rt) {
                    agent.rt = null;
                    try {
                      await rt.close();
                    } catch {}
                  }
                  return;
                }
                await agent.handleQuestion(body.text.trim(), { byButton: true });
              } catch {
                agent.failTurn('LOCAL_QUESTION_FAILED');
              } finally {
                submitting = false;
              }
            })();
            if (!pending) return null;
            const arrived = await Promise.race([pending, boundedDeadline(commandTimeoutMs)]);
            // 引擎同步确定拒绝：把原 PersistenceError 交给 ACK 层映射 503，不伪装成 202 已接纳。
            if (!arrived && pending.rejection) throw pending.rejection;
            return arrived;
          },
        });
        if (pending) settlePendingCommand('question.accepted');
        // 旧世代命令在 execute 之前就被拒：本次请求未启动任何 turn，必须撤回忙标记，
        // 否则后续问题会一直被 ANSWER_BUSY 挡住。
        if (ack.status === 409) submitting = false;
        return json(ack.status, ack.payload);
      }
      if (request.url === '/api/context') {
        // 6.1 保存型操作：201 等待对应 receipt；无引擎时保持原 201 形状。
        const ack = await handleDurableCommand({
          engine: persistence,
          body,
          generation: requestGeneration,
          expectedGeneration: requestGeneration,
          status: 201,
          success: { saved: true },
          timeoutMs: commandTimeoutMs,
          execute: () =>
            session.transcript({
              participantId: 'local-user',
              participantName: '本地测试者',
              text: body.text.trim(),
              startMs: Date.now(),
              endMs: Date.now(),
              source: 'local_typed',
              final: true,
            }),
        });
        return json(ack.status, ack.payload);
      }
      if (request.url === '/api/stop') {
        const staleRt = beginTransition();
        board.idle();
        await staleRt?.close();
        return json(200, { stopped: true });
      }
      if (request.url === '/api/reset') {
        // reset 自己推进世代：本次命令按请求到达时的世代判定，不能把自己的转换判成旧世代。
        const expectedGeneration = requestGeneration;
        if (staleGeneration({ body, generation: expectedGeneration, expectedGeneration })) {
          return json(409, { code: 'STALE_BINDING', retryable: false });
        }
        const staleRt = beginTransition();
        fastWake?.stopStream();
        agent.resetConversation();
        deepThink?.reset();
        // 6.1 保存型操作：200 等待对应 receipt（旧资源关闭仍在同步临界区之后执行）。
        const ack = await handleDurableCommand({
          engine: persistence,
          body,
          generation: requestGeneration,
          expectedGeneration,
          status: 200,
          timeoutMs: commandTimeoutMs,
          execute: () => session.resetContext('local_reset'),
        });
        events.length = 0;
        board.reset();
        await staleRt?.close();
        return json(ack.status, ack.payload);
      }
      if (request.url === '/api/input') {
        if (!['text', 'voice'].includes(body.mode)) return json(400, { code: 'INPUT_INVALID' });
        if (body.mode === 'voice' && mode !== 'live') return json(400, { code: 'VOICE_REQUIRES_LIVE' });
        if (body.mode === 'voice')
          validateLiveConfig(
            { ...config, VOLC_REALTIME_API_KEY: config.VOLC_REALTIME_API_KEY || config.VOLC_SPEECH_API_KEY },
            { voice: true },
          );
        const staleRt = beginTransition();
        fastWake?.close();
        inputMode = body.mode;
        await staleRt?.close();
        if (inputMode === 'voice') {
          fastWake = new FastWake({
            speech,
            enabled: () => !closing && inputMode === 'voice',
            wakeEnabled: () => false,
            onWake: () => false,
            onContext: (entry) => {
              session.transcript(entry);
              agent.onContextEntry(entry);
            },
          });
          await agent.ensure();
        }
        return json(200, { inputMode });
      }
      return json(404, { code: 'NOT_FOUND' });
    } catch (error) {
      return json(400, { code: error.code === 'CONFIG_MISSING' ? 'CONFIG_MISSING' : 'REQUEST_FAILED' });
    }
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64000 });
  server.on('upgrade', (request, socket, head) => {
    const expected = 'http://' + request.headers.host;
    if (
      request.url !== '/events' ||
      !/^127\.0\.0\.1:\d+$/.test(request.headers.host || '') ||
      request.headers.origin !== expected
    )
      return socket.destroy();
    sockets.handleUpgrade(request, socket, head, (client) => sockets.emit('connection', client));
  });
  sockets.on('connection', (client) => {
    clients.add(client);
    client.on('error', () => {});
    client.on('message', (data, binary) => {
      if (binary) {
        if (inputMode !== 'voice' || mode !== 'live' || data.length % 2) return;
        try {
          const at = Date.now() - data.length / 32;
          fastWake?.push(data, at);
          agent.pushAudio(data, at);
          agent.pushVoice(data);
        } catch {
          onEvent('audio.input_failed', {});
        }
        return;
      }
      try {
        const message = JSON.parse(data.toString());
        if (message.type === 'audio.played') player.acknowledge(message.id);
        if (message.type === 'audio.progress') player.progress(message.id, message.samples);
      } catch {}
    });
    client.on('close', () => {
      clients.delete(client);
      if (!clients.size) {
        agent.stop('stop_key');
        fastWake?.stopStream();
      }
    });
  });
  const tick = setInterval(() => fastWake?.tick(), 200);
  tick.unref();
  // store 随应用暴露：调用方（测试/编排）可核对投影与持久化接线状态
  return {
    server,
    state,
    ready,
    store,
    async close() {
      // 8.4 关停顺序：closing → 停接纳 → 停副作用 → 有期限 drain（默认 10s）→ 其余关闭。
      // drain 不完整时如实记录，不宣称 flush 完成。
      closing = true;
      interaction++;
      clearInterval(tick);
      fastWake?.close();
      await agent.close();
      if (persistence) {
        const drained = await persistence.close({ drainTimeoutMs });
        if (!drained.drained)
          onEvent('persistence.drain_incomplete', { pending: drained.pending.length, unknown: drained.unknown.length });
      }
      for (const client of clients) client.terminate();
      sockets.close();
      // ready 的失败（hydration fail-closed）已由 ready 本身暴露给调用方，close 不再重复抛出
      await ready.catch(() => {});
      await tracer?.close();
      await langfuseTracer?.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      store.close();
    },
  };
}
