import { createHash } from 'node:crypto';

const ROLES = new Set(['fast', 'slow-quick', 'slow-deep']);
const fail = (code) => Object.assign(Error(code), { code });
const hash = (text) => createHash('sha256').update(text).digest('hex');
const safeCode = (error) => (/^PROMPT_[A-Z_]+$/u.test(error?.code || '') ? error.code : 'PROMPT_FETCH_FAILED');

export function createManagedPrompts({
  config = {},
  getScope = () => null,
  loadClient = defaultClient,
  redact = (text) => text,
  onDiagnostic = () => {},
  timeoutMs = 2000,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw fail('PROMPT_TIMEOUT_INVALID');
  const enabled = config.NEXUS_LANGFUSE_PROMPTS === 'true';
  const publicKey = String(config.LANGFUSE_PUBLIC_KEY || '').trim();
  const secretKey = String(config.LANGFUSE_SECRET_KEY || '').trim();
  const baseUrl = String(config.LANGFUSE_BASE_URL || 'https://cloud.langfuse.com').replace(/\/+$/u, '');
  const validUrl = /^https:\/\/([a-z0-9-]+\.)*langfuse\.com$/u.test(baseUrl);
  const configured = Boolean(enabled && publicKey && secretKey && validUrl);
  let scopeKey;
  let revision = 0;
  let client;
  let selections = {};
  let last = {};
  const latest = new Map();
  let diagnosticFailures = 0;
  const current = () => {
    const scope = getScope();
    const key =
      typeof scope === 'string'
        ? scope
        : scope?.meetingId
          ? JSON.stringify([scope.meetingId, scope.contextId ?? null])
          : null;
    if (key !== scopeKey) {
      scopeKey = key;
      revision++;
      selections = {};
      last = {};
      latest.clear();
    }
    return scopeKey;
  };
  const assertScope = (expected) => {
    const actual = current();
    if (actual === null) throw fail('PROMPT_SCOPE_UNAVAILABLE');
    if (expected !== actual) throw fail('PROMPT_SCOPE_CHANGED');
  };
  const report = (role, instructions, prompt, token) => {
    if (latest.get(role) === token && current() === prompt.scopeKey) last[role] = { instructions, prompt };
    try {
      Promise.resolve(onDiagnostic('prompt.resolved', { role, prompt })).catch(() => {
        diagnosticFailures++;
      });
    } catch {
      diagnosticFailures++;
    }
    return { instructions, prompt };
  };
  const state = () => {
    current();
    return {
      enabled,
      configured,
      scopeKey,
      revision,
      selections: structuredClone(selections),
      last: structuredClone(last),
      issue: enabled && !configured ? (validUrl ? 'PROMPT_CONFIGURATION_MISSING' : 'PROMPT_ENDPOINT_INVALID') : null,
      diagnosticFailures,
    };
  };
  function select({ role, selector, expectedScope }) {
    if (!ROLES.has(role)) throw fail('PROMPT_ROLE_INVALID');
    assertScope(expectedScope);
    selections[role] = normalizeSelector(selector);
    revision++;
    return state();
  }
  function restore({ role = null, expectedScope }) {
    assertScope(expectedScope);
    if (role !== null && !ROLES.has(role)) throw fail('PROMPT_ROLE_INVALID');
    if (role === null) selections = {};
    else delete selections[role];
    revision++;
    return state();
  }
  async function resolve({ role, baseSystem, signal, maxChars = 64000 }) {
    if (!ROLES.has(role) || typeof baseSystem !== 'string' || !baseSystem) throw fail('PROMPT_BASE_INVALID');
    signal?.throwIfAborted();
    const scope = current();
    const selected = selections[role] ? structuredClone(selections[role]) : null;
    const frozenRevision = revision;
    const token = Symbol(role);
    latest.set(role, token);
    const base = redact(baseSystem);
    const evidence = {
      source: 'builtin',
      role,
      name: null,
      version: null,
      isFallback: Boolean(selected),
      requested: selected,
      selectionRevision: frozenRevision,
      scopeKey: scope,
      baseHash: hash(base),
      compiledHash: hash(base),
      reason: null,
      load: {
        cachePolicy: 'bypass_sdk_cache',
        cacheHit: false,
        requestedAt: null,
        loadedAt: null,
        completedAt: null,
        stage: 'not_requested',
      },
    };
    const fallback = (reason) =>
      report(role, base, { ...evidence, reason, load: { ...evidence.load, completedAt: Date.now() } }, token);
    if (!selected) return fallback(null);
    if (!enabled) return fallback('PROMPT_MANAGEMENT_DISABLED');
    if (!configured) return fallback(validUrl ? 'PROMPT_CONFIGURATION_MISSING' : 'PROMPT_ENDPOINT_INVALID');
    evidence.load.requestedAt = Date.now();
    evidence.load.stage = 'fetch';
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let abort;
    const cancelled = new Promise((_resolve, reject) => {
      abort = () => reject(fail(signal?.aborted ? 'PROMPT_CANCELLED' : 'PROMPT_FETCH_TIMEOUT'));
      combined.addEventListener('abort', abort, { once: true });
    });
    try {
      const fetchAndCompile = async () => {
        client ??= Promise.resolve().then(() => loadClient({ publicKey, secretKey, baseUrl, timeoutMs }));
        const sdk = await client;
        combined.throwIfAborted();
        const prompt = await sdk.prompt.get(selected.name, {
          type: 'text',
          cacheTtlSeconds: 0,
          maxRetries: 0,
          fetchTimeoutMs: timeoutMs,
          ...(selected.version !== null ? { version: selected.version } : { label: selected.label }),
        });
        combined.throwIfAborted();
        evidence.load.loadedAt = Date.now();
        evidence.load.stage = 'validate';
        if (
          prompt?.isFallback ||
          prompt?.name !== selected.name ||
          !Number.isSafeInteger(prompt.version) ||
          prompt.version < 1 ||
          (selected.version !== null && prompt.version !== selected.version)
        )
          throw fail('PROMPT_VERSION_MISMATCH');
        if (typeof prompt.prompt !== 'string' || typeof prompt.compile !== 'function')
          throw fail('PROMPT_TYPE_INVALID');
        const variables = [...prompt.prompt.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/gu)].map((match) => match[1]);
        if (variables.length !== 1 || variables[0] !== 'base_system' || !prompt.prompt.includes('{{base_system}}')) {
          throw fail('PROMPT_TEMPLATE_INVALID');
        }
        evidence.load.stage = 'compile';
        const compiled = await prompt.compile({ base_system: base });
        if (typeof compiled !== 'string' || !compiled.includes(base)) throw fail('PROMPT_COMPILE_INVALID');
        const instructions = redact(compiled);
        if (instructions.length > maxChars) throw fail('PROMPT_TOO_LARGE');
        return {
          instructions,
          prompt: {
            ...evidence,
            source: 'langfuse',
            name: prompt.name,
            version: prompt.version,
            isFallback: false,
            compiledHash: hash(instructions),
            reason: null,
            load: { ...evidence.load, stage: 'compiled', completedAt: Date.now() },
          },
        };
      };
      const result = await Promise.race([fetchAndCompile(), cancelled]);
      signal?.throwIfAborted();
      if (current() !== scope) throw fail('PROMPT_SCOPE_CHANGED');
      return report(role, result.instructions, result.prompt, token);
    } catch (error) {
      if (signal?.aborted) throw fail('PROMPT_CANCELLED');
      if (current() !== scope) throw fail('PROMPT_SCOPE_CHANGED');
      return fallback(safeCode(error));
    } finally {
      clearTimeout(timer);
      combined.removeEventListener('abort', abort);
    }
  }
  // 临时选择只属于当前 context；控制入口不写平台标签，也不持久化为全局默认。
  function command(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('PROMPT_COMMAND_INVALID');
    if (body.action === 'select') return select(body);
    if (body.action === 'restore') return restore(body);
    throw fail('PROMPT_COMMAND_INVALID');
  }
  return { select, restore, state, resolve, command };
}

function normalizeSelector(selector) {
  if (
    !selector ||
    typeof selector !== 'object' ||
    Array.isArray(selector) ||
    Object.keys(selector).some((key) => !['name', 'version', 'label'].includes(key)) ||
    typeof selector.name !== 'string' ||
    !/^[-A-Za-z0-9_/.:]{1,200}$/u.test(selector.name)
  )
    throw fail('PROMPT_SELECTOR_INVALID');
  const version = selector.version ?? null;
  const label = selector.label ?? null;
  if (
    (version === null) === (label === null) ||
    (version !== null && (!Number.isSafeInteger(version) || version < 1)) ||
    (label !== null && (typeof label !== 'string' || !/^[-A-Za-z0-9_.]{1,80}$/u.test(label)))
  )
    throw fail('PROMPT_SELECTOR_INVALID');
  if (label?.toLowerCase() === 'production') throw fail('PROMPT_SHARED_LABEL_NOT_ALLOWED');
  return { name: selector.name, version, label };
}

async function defaultClient(config) {
  const { LangfuseClient } = await import('@langfuse/client');
  return new LangfuseClient({
    publicKey: config.publicKey,
    secretKey: config.secretKey,
    baseUrl: config.baseUrl,
    timeout: config.timeoutMs / 1000,
  });
}
