import { isIP } from 'node:net';
import { createClueNoter } from '@nexus/claims/meeting-clues.ts';
import { saveExecution, readExecutionFromStore } from '@nexus/session/execution-archive.mjs';
import { AnswerEvidenceRegion } from '@nexus/dialogue/answer-evidence.ts';
import { AuricleVad } from '@nexus/dialogue/auricle-vad.ts';
import { MeetingBoard } from '@nexus/dialogue/board.ts';
import { createAnswerCheck, createCloser, createFactChecker, createSelfCheck } from '@nexus/dialogue/correction.ts';
import { chatConfig, createChatClient, createDeepThinker } from '@nexus/dialogue/deep-think.ts';
import { FastSlowAgent } from '@nexus/dialogue/fast-slow.ts';
import type { FastSlowOptions } from '@nexus/dialogue/fast-slow.ts';
import { createFastReadiness } from '@nexus/dialogue/fast-readiness.ts';
import { createInputControls } from '@nexus/dialogue/input-controls.ts';
import { createTracer as createLangfuseTracer } from '@nexus/observability/langfuse-trace.mjs';
import { createTracer } from '@nexus/observability/langsmith-trace.mjs';
import { createManagedPrompts } from '@nexus/observability/managed-prompts.mjs';
import type { ModelGuard } from '@nexus/dialogue/redaction.ts';
import {
  createEarlierSummarizer,
  createSlowBrain,
  createVisualGen,
  parseDeepWriter,
  slowModelDefault,
} from '@nexus/dialogue/slow-brain.ts';

type Config = Record<string, string | undefined>;
type UntypedJs = any;
type Payload = UntypedJs;
type Session = {
  id: string;
  context: { id: string };
  append: (type: string, payload: Payload) => unknown;
  recordReasoningTool: (type: string, payload: Payload) => unknown;
  latestTranscript: () => UntypedJs[];
  messageWindow: NonNullable<FastSlowOptions['messageWindow']>;
  contextEvents: () => UntypedJs[];
};
type Sink = Record<string, UntypedJs> | null;

export type TraceBridge = ReturnType<typeof createTraceBridge>;

export type MeetingModels = Pick<
  FastSlowOptions,
  | 'slowBrain'
  | 'fastReadiness'
  | 'deepThink'
  | 'visualGen'
  | 'summarizeEarlier'
  | 'checkAnswer'
  | 'selfCheck'
  | 'closer'
>;

export type SharedControls = {
  managedPrompts: ReturnType<typeof createManagedPrompts>;
  inputControls: ReturnType<typeof createInputControls>;
};

export type MeetingAdapters = {
  player: FastSlowOptions['player'];
  synthesize: FastSlowOptions['renderReceipt'];
  createRealtime: FastSlowOptions['createRealtime'];
  retrieve: FastSlowOptions['retrieve'];
  companyAvailable: () => boolean;
  revalidateSources: NonNullable<FastSlowOptions['revalidateSources']>;
  capturePreparedContext: NonNullable<FastSlowOptions['capturePreparedContext']>;
  validatePreparedContext: NonNullable<FastSlowOptions['validatePreparedContext']>;
};

export type AssembleMeetingOptions = {
  config: Config;
  session: () => Session;
  guard: ModelGuard;
  tracer: TraceBridge;
  models: (shared: SharedControls) => { agent: MeetingModels };
  fastPrompt: { system: () => string; enabled: () => boolean };
  adapters: MeetingAdapters;
  agent?: Record<string, unknown>;
  onEvent?: (type: string, payload: Payload) => void;
  meetingInstanceId?: () => string | null | undefined;
};

export function assembleMeeting({
  config,
  session,
  guard,
  tracer,
  models,
  fastPrompt,
  adapters,
  agent: agentOptions = {},
  onEvent: appEvent = () => {},
  meetingInstanceId = () => null,
}: AssembleMeetingOptions) {
  const board = new MeetingBoard();
  const evidence = new AnswerEvidenceRegion({
    update: (patch: Payload) => board.set(patch),
    overflow: (rows: Payload[]) =>
      board.postChat(
        '更多原文依据：\n' +
          rows.map((r) => r.title + ' ' + (r.version ? 'v' + r.version : r.date) + '：' + r.quote).join('\n'),
        '',
      ),
  } as UntypedJs);
  const scope = () => {
    const current = session();
    return current ? { meetingId: current.id, contextId: current.context.id } : null;
  };
  // manager 的 scope 惰性读取当前 session；新 context 自动丢弃上一场临时选择。
  const managedPrompts = createManagedPrompts({
    config,
    getScope: scope,
    redact: guard.redactor('managed_prompt'),
  } as UntypedJs);
  const inputControls = createInputControls({ getScope: scope, redact: guard.redactor('input_override') } as UntypedJs);
  const built = models({ managedPrompts, inputControls });
  const onEvent = (type: string, payload: Payload) => {
    if (type === 'model.execution') {
      try {
        saveExecution(session(), payload.record);
      } catch (error) {
        console.error(
          JSON.stringify({
            type: 'execution.archive_failed',
            code: (error as UntypedJs).code || 'EXECUTION_ARCHIVE_FAILED',
          }),
        );
      }
      if (agent.canUseAnswer({ preparedContext: payload.record.context }, payload.record.sources))
        tracer.onEvent(type, payload);
      return;
    }
    tracer.onEvent(type, payload);
    if (type.startsWith('slow.')) session().recordReasoningTool(type, payload);
    if (type === 'question.accepted') evidence.begin(payload.answerId);
    if (type === 'answer.evidence') evidence.add(payload as UntypedJs);
    appEvent(type, payload);
  };
  const agent = new FastSlowAgent({
    ...agentOptions,
    ...built.agent,
    player: adapters.player,
    createRealtime: adapters.createRealtime,
    prepareRealtime: async ({ signal }: { signal?: AbortSignal }) => {
      if (!fastPrompt.enabled()) return {};
      const resolved = await managedPrompts.resolve({
        role: 'fast',
        baseSystem: fastPrompt.system(),
        signal,
        maxChars: 3600,
      });
      return { systemRole: resolved.instructions, prompt: resolved.prompt };
    },
    retrieve: adapters.retrieve,
    companyAvailable: adapters.companyAvailable,
    revalidateSources: adapters.revalidateSources,
    capturePreparedContext: adapters.capturePreparedContext,
    validatePreparedContext: adapters.validatePreparedContext,
    renderReceipt: adapters.synthesize,
    renderPreparedSpeech: adapters.synthesize,
    redact: guard.redactor('rag'),
    transcript: () => session().latestTranscript(),
    messageWindow: () => session().messageWindow(),
    onBoard: (patch: Payload) => board.set(patch),
    onChat: ({ text, question }: Payload) => board.postChat(text, question),
    onEvent,
  });
  const clues = createClueNoter({
    meetingId: meetingInstanceId,
    append: (type, clue) => session().append(type, clue),
  });
  const authorize = (scope: unknown, sources?: Parameters<FastSlowAgent['canUseAnswer']>[1]) =>
    agent.canUseAnswer({ preparedContext: scope }, sources);
  return {
    board,
    evidence,
    managedPrompts,
    inputControls,
    models: built,
    agent,
    clues,
    listExecutions: () =>
      session()
        .contextEvents()
        .filter(
          (event) =>
            event.type === 'model.execution.manifest' && authorize(event.payload.context, event.payload.sources),
        )
        .slice(-16)
        .map((event) => ({ callId: event.payload.callId, turnId: event.payload.context.turnId, seq: event.seq })),
    readExecution: (callId: string) => readExecutionFromStore(session(), callId, { authorize }),
    commandInputs: (body: unknown) =>
      runCommand(() => inputControls.command(body), 'INPUT_SCOPE_CHANGED', 'INPUT_COMMAND_INVALID'),
    commandPrompts: (body: unknown) =>
      runCommand(() => managedPrompts.command(body), 'PROMPT_SCOPE_CHANGED', 'PROMPT_COMMAND_INVALID'),
  };
}

function runCommand(command: () => unknown, conflictCode: string, invalidCode: string) {
  try {
    return { status: 200, payload: command() };
  } catch (error) {
    const { code } = error as UntypedJs;
    return { status: code === conflictCode ? 409 : 400, payload: { code: code || invalidCode } };
  }
}

export type MeetingModelOptions = SharedControls & {
  guard: ModelGuard;
  tracer: TraceBridge;
  session: () => Session;
  allowed: () => boolean;
  notes?: string;
  names?: () => string[];
  evidence?: () => Promise<UntypedJs[]>;
};

export function createMeetingModels(
  config: Config,
  {
    managedPrompts,
    inputControls,
    guard,
    tracer,
    session,
    allowed,
    notes = '',
    names = () => [],
    evidence = async () => [],
  }: MeetingModelOptions,
) {
  const modelTransport = (url: string, options: Payload) => {
    const target = new URL(url),
      host = target.host;
    if (target.hostname === 'host.docker.internal' && isIP(config.NEXUS_MODEL_GATEWAY_IP ?? '') === 4) {
      target.hostname = config.NEXUS_MODEL_GATEWAY_IP as string;
      return fetch(target, { ...options, headers: { ...options.headers, Host: host } });
    }
    return fetch(url, options);
  };
  const modelConfig = {
    key: config.MEETING_MODEL_API_KEY,
    base: config.MEETING_MODEL_BASE_URL,
    model: 'wangsu/gpt-6.1-sol',
    transport: modelTransport,
  };
  // Slow brain, in-meeting fact check and the slow-thinking rewrite: all Claude Sonnet 5.5 at medium (user 10-27; no Opus,
  // no automatic high for "深入/仔细").
  const slowModel = config.NEXUS_SLOW_MODEL || slowModelDefault;
  // A stalled or failing channel retries on a different model (10/22: the Claude channel stalled for minutes).
  const slowFallback =
    config.NEXUS_SLOW_FALLBACK_MODEL === undefined ? 'wangsu/gpt-6.1-sol' : config.NEXUS_SLOW_FALLBACK_MODEL;
  // Analysis questions: no byte from the primary after 15 s → the backup starts alongside (NEXUS_SLOW_HEDGE_MS, 0 = off).
  const slowHedgeMs = config.NEXUS_SLOW_HEDGE_MS === undefined ? 15000 : Number(config.NEXUS_SLOW_HEDGE_MS) || 0;
  const slowBrain = createSlowBrain({
    ...modelConfig,
    resolveInput: () => inputControls.state(),
    resolvePrompt: (args: UntypedJs) => managedPrompts.resolve(args),
    model: slowModel,
    fallbackModel: slowFallback || null,
    hedgeMs: slowHedgeMs,
    notes,
    effort: 'medium',
    redact: guard.redactor('slow_brain'),
    webSearch: config.BOCHA_API_KEY ? { apiKey: config.BOCHA_API_KEY } : null,
  } as UntypedJs);
  const fastReadiness = createFastReadiness({
    ...modelConfig,
    model: slowModel,
    effort: 'medium',
    threshold: Number(config.NEXUS_FAST_CONFIDENCE) || 0.8,
    timeoutMs: Math.min(3000, Math.max(250, Number(config.NEXUS_FAST_CHECK_MS) || 2500)),
    redact: guard.redactor('rag'),
  } as UntypedJs);
  // Slow thinking through TKOS Chat (first version, user 10-26): only when asked outright ("深入查一下"), off unless
  // NEXUS_DEEP_THINK=on with the Chat credentials; Chat researches, the slow brain rewrites it in Nexus's voice.
  let deepThink = null,
    deepIssue = null;
  try {
    const chatCfg = chatConfig(config);
    if (chatCfg) {
      const deepWriter = createSlowBrain({
        ...modelConfig,
        resolveInput: () => inputControls.state(),
        resolvePrompt: (args: UntypedJs) => managedPrompts.resolve(args),
        mode: 'slow-deep',
        parse: parseDeepWriter,
        model: slowModel,
        fallbackModel: slowFallback || null,
        hedgeMs: 0,
        notes,
        effort: 'medium',
        redact: guard.redactor('slow_brain'),
      } as UntypedJs);
      deepThink = createDeepThinker({
        chat: createChatClient(chatCfg),
        rewrite: deepWriter,
        limitMs: chatCfg.limitMs,
        redact: guard.redactor('deep_chat'),
      } as UntypedJs);
    }
  } catch (error) {
    deepIssue = String((error as UntypedJs).message).slice(0, 200);
  }
  console.log(JSON.stringify({ type: 'deep_think', enabled: Boolean(deepThink), issue: deepIssue }));
  // Speed first: a fast non-reasoning model draws the board (bar ~1.3 s, Gantt ~7 s measured).
  const visualGen = createVisualGen({
    ...modelConfig,
    model: 'aliyun/qwen3.8-flash',
    redact: guard.redactor('visual'),
  } as UntypedJs);
  // In-meeting fact correction → meeting chat only (user's choice 2026-10-22). NEXUS_CORRECTION="0" turns it off.
  const factChecker =
    config.NEXUS_CORRECTION === '0' ? null : createFactChecker({ ...modelConfig, model: slowModel } as UntypedJs);
  // The exception: Nexus's own fast answer stating a fact wrongly is corrected aloud ("更正一下：…"), checked against
  // what that answer was given plus the standing brief. NEXUS_ANSWER_CORRECTION="0" turns it off.
  const checkAnswer =
    factChecker && config.NEXUS_ANSWER_CORRECTION !== '0'
      ? createAnswerCheck({
          check: factChecker,
          allowed,
          redact: guard.redactor('correction'),
          names,
          evidence,
          onDecision: (d: Payload) => {
            if (d.reason === 'model_refusal') guard.refusal('correction', { handled: 'answer_check_skipped' });
            session().append('fastslow.answer_check.' + d.decision, {
              answerId: d.answerId,
              reason: d.reason,
              utterance: String(d.utterance).slice(0, 200),
              type: d.verdict?.type,
              confidence: d.verdict?.confidence,
              correct: d.verdict?.correct,
              sourceId: d.verdict?.source?.id,
              message: d.message,
            });
            tracer.recordCorrection(d);
          },
        } as UntypedJs)
      : null;
  // Nexus's own answer checked against the meeting record and the slow brain's conclusion; errors are corrected aloud.
  const selfCheck =
    config.NEXUS_SELF_CHECK === '0'
      ? null
      : createSelfCheck({
          ...modelConfig,
          model: slowModel,
          onDecision: (d: Payload) => session().append('fastslow.self_check', d),
        } as UntypedJs);
  // The one closing word after each answer (user 10-28): none / add / fix, seeing the fast answer and the slow brain.
  // NEXUS_CLOSER="0" turns it off (the slow brain's own verdict and the separate self check, as in r51/r52).
  const closer =
    config.NEXUS_CLOSER === '0'
      ? null
      : createCloser({
          ...modelConfig,
          model: slowModel,
          onDecision: (d: Payload) => session().append('fastslow.closer', d),
        } as UntypedJs);
  // Long meetings: after 40 minutes the part before the slow brain's 12 000-character window is condensed (background).
  const summarizeEarlier = createEarlierSummarizer({ ...modelConfig, redact: guard.redactor('summary') } as UntypedJs);
  return {
    base: modelConfig,
    slowModel,
    slowFallback,
    slowHedgeMs,
    factChecker,
    agent: {
      slowBrain,
      fastReadiness,
      deepThink,
      visualGen,
      summarizeEarlier,
      checkAnswer,
      selfCheck: selfCheck ? (args: UntypedJs) => (allowed() ? selfCheck(args) : null) : null,
      closer: closer ? (args: UntypedJs) => (allowed() ? closer(args) : null) : null,
    } satisfies MeetingModels,
  };
}

// Barge-in: voice activity on the meeting mix ducks and then stops Nexus. NEXUS_BARGE_IN=0 turns it off.
export function loadVad(config: Config) {
  if (config.NEXUS_BARGE_IN === '0') return { vad: null, issue: null };
  try {
    return { vad: new AuricleVad(), issue: null };
  } catch (error) {
    return { vad: null, issue: String((error as UntypedJs).message).slice(0, 200) };
  }
}

export function createTraceBridge() {
  let langsmith: Sink = null,
    langfuse: Sink = null,
    langsmithIssue: string | null = null,
    langfuseIssue: string | null = null;
  const each = (method: string, ...args: unknown[]) => {
    for (const sink of [langsmith, langfuse])
      try {
        sink?.[method]?.(...args);
      } catch {}
  };
  return {
    async start(config: Config, { redact }: { redact: (text: string) => string }) {
      await Promise.all([
        createTracer(config, { redact } as UntypedJs)
          .then((value: Sink) => {
            langsmith = value;
          })
          .catch(() => {
            langsmithIssue = 'LANGSMITH_INIT_FAILED';
          }),
        createLangfuseTracer(config, { redact } as UntypedJs)
          .then((value: Sink) => {
            langfuse = value;
          })
          .catch(() => {
            langfuseIssue = 'LANGFUSE_INIT_FAILED';
          }),
      ]);
    },
    get enabled() {
      return Boolean(langsmith || langfuse);
    },
    get failed() {
      return Boolean(langsmithIssue || langfuseIssue);
    },
    summary: () => ({
      type: 'tracing',
      enabled: Boolean(langsmith),
      project: langsmith?.project || null,
      issue: langsmithIssue,
    }),
    state: (config: Config) => ({
      tracing: langsmith ? langsmith.state() : { enabled: false, issue: langsmithIssue },
      langfuseTracing: langfuse
        ? langfuse.state()
        : {
            enabled: false,
            issue: langfuseIssue ?? (config.LANGFUSE_TRACING === 'true' ? 'LANGFUSE_CONFIG_MISSING' : null),
          },
    }),
    onEvent: (type: string, payload: Payload) => each('onEvent', type, payload),
    newThread: (id?: string) => each('newThread', id),
    recordCorrection: (d: Payload) => each('recordCorrection', d),
    recordDeepThink: (p: Payload) => each('recordDeepThink', p),
    close: async () => {
      await Promise.allSettled([langsmith?.close(), langfuse?.close()]);
    },
  };
}
