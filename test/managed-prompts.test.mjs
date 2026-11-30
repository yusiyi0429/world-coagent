import test from 'node:test';
import assert from 'node:assert/strict';
import { LangfuseClient } from '@langfuse/client';
import { createManagedPrompts } from '../packages/observability/src/managed-prompts.mjs';

const config = {
  NEXUS_LANGFUSE_PROMPTS: 'true',
  LANGFUSE_PUBLIC_KEY: 'synthetic-public',
  LANGFUSE_SECRET_KEY: 'synthetic-secret',
};
const baseSystem = '公开合成人格底稿';
const compiled = (version = 7, template = '{{base_system}}\n实验指令') => ({
  name: 'nexus-test',
  version,
  prompt: template,
  compile: (vars) => template.replace('{{base_system}}', vars.base_system),
});
function fixture(options = {}) {
  let scope = 'meeting-one';
  const calls = [];
  const manager = createManagedPrompts({
    config,
    getScope: () => scope,
    loadClient: async () => ({
      prompt: {
        get: async (...args) => {
          calls.push(args);
          return compiled();
        },
      },
    }),
    ...options,
  });
  const select = (selector = { name: 'nexus-test', version: 7 }) =>
    manager.select({ role: 'slow-quick', selector, expectedScope: manager.state().scopeKey });
  return {
    manager,
    calls,
    select,
    resolve: (args) => manager.resolve({ role: 'slow-quick', baseSystem, ...args }),
    setScope: (value) => {
      scope = value;
    },
  };
}

test('explicit versions and test labels are loaded with cache and retries disabled', async () => {
  const f = fixture();
  f.select();
  const resolved = await f.resolve();
  assert.equal(resolved.instructions, baseSystem + '\n实验指令');
  assert.equal(resolved.prompt.version, 7);
  assert.equal(resolved.prompt.source, 'langfuse');
  assert.deepEqual(f.calls[0], [
    'nexus-test',
    { type: 'text', cacheTtlSeconds: 0, maxRetries: 0, fetchTimeoutMs: 2000, version: 7 },
  ]);
  f.select({ name: 'nexus-test', label: 'test-demo' });
  await f.resolve();
  assert.equal(f.calls[1][1].label, 'test-demo');
  assert.equal('version' in f.calls[1][1], false);
});

test('name-only, production, ambiguous selectors and stale scopes are rejected', () => {
  const f = fixture();
  for (const selector of [
    { name: 'nexus-test' },
    { name: 'nexus-test', label: 'PRODUCTION' },
    { name: 'nexus-test', version: 7, label: 'test' },
    { name: 'nexus-test', version: 0 },
  ]) {
    assert.throws(() => f.select(selector), {
      code: selector.label === 'PRODUCTION' ? 'PROMPT_SHARED_LABEL_NOT_ALLOWED' : 'PROMPT_SELECTOR_INVALID',
    });
  }
  assert.throws(
    () => f.manager.select({ role: 'fast', selector: { name: 'nexus-test', version: 7 }, expectedScope: 'old' }),
    { code: 'PROMPT_SCOPE_CHANGED' },
  );
});

for (const [name, cfg, reason] of [
  ['disabled', {}, 'PROMPT_MANAGEMENT_DISABLED'],
  ['missing keys', { NEXUS_LANGFUSE_PROMPTS: 'true' }, 'PROMPT_CONFIGURATION_MISSING'],
  ['invalid endpoint', { ...config, LANGFUSE_BASE_URL: 'https://example.invalid' }, 'PROMPT_ENDPOINT_INVALID'],
])
  test(name + ' falls back visibly without loading an SDK', async () => {
    let loaded = false;
    const f = fixture({
      config: cfg,
      loadClient: async () => {
        loaded = true;
        throw Error('private detail');
      },
    });
    f.select();
    const result = await f.resolve();
    assert.equal(loaded, false);
    assert.equal(result.instructions, baseSystem);
    assert.equal(result.prompt.reason, reason);
    assert.equal(result.prompt.version, null);
    assert.equal(result.prompt.isFallback, true);
  });

for (const [name, prompt, reason] of [
  ['wrong version', compiled(8), 'PROMPT_VERSION_MISMATCH'],
  ['duplicated base', compiled(7, '{{base_system}}{{base_system}}'), 'PROMPT_TEMPLATE_INVALID'],
  ['unknown variable', compiled(7, '{{base_system}}{{question}}'), 'PROMPT_TEMPLATE_INVALID'],
  ['no base', compiled(7, '独立人格'), 'PROMPT_TEMPLATE_INVALID'],
  [
    'compile failure',
    {
      ...compiled(),
      compile() {
        throw Error('private detail');
      },
    },
    'PROMPT_FETCH_FAILED',
  ],
])
  test(name + ' preserves one builtin default and safe fallback reason', async () => {
    const f = fixture({ loadClient: async () => ({ prompt: { get: async () => prompt } }) });
    f.select();
    const result = await f.resolve();
    assert.equal(result.instructions, baseSystem);
    assert.equal(result.prompt.reason, reason);
    assert.equal(JSON.stringify(result).includes('private detail'), false);
  });

test('oversize compiled fast prompts fall back without truncating the platform template', async () => {
  const f = fixture();
  f.select();
  const result = await f.resolve({ maxChars: baseSystem.length });
  assert.equal(result.prompt.reason, 'PROMPT_TOO_LARGE');
  assert.equal(result.instructions, baseSystem);
});

test('restore and changing meeting/context discard temporary selectors', async () => {
  const f = fixture();
  f.select();
  await f.resolve();
  f.manager.restore({ expectedScope: f.manager.state().scopeKey });
  assert.equal((await f.resolve()).prompt.isFallback, false);
  f.select();
  f.setScope('meeting-two');
  assert.deepEqual(f.manager.state().selections, {});
  assert.deepEqual(f.manager.state().last, {});
  assert.equal((await f.resolve()).prompt.source, 'builtin');
});

test('timeout is bounded and late fetch completion cannot install a result', async () => {
  let finish;
  const f = fixture({
    timeoutMs: 15,
    loadClient: async () => ({
      prompt: {
        get: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      },
    }),
  });
  f.select();
  const result = await f.resolve();
  assert.equal(result.prompt.reason, 'PROMPT_FETCH_TIMEOUT');
  finish(compiled());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.manager.state().last['slow-quick'].prompt.source, 'builtin');
});

test('cancellation and scope change never send late platform results', async () => {
  for (const cancel of [true, false]) {
    let finish, started;
    const pending = new Promise((resolve) => {
      started = resolve;
    });
    const f = fixture({
      loadClient: async () => ({
        prompt: {
          get: () => {
            started();
            return new Promise((resolve) => {
              finish = resolve;
            });
          },
        },
      }),
    });
    f.select();
    const controller = new AbortController();
    const result = f.resolve({ signal: controller.signal });
    await pending;
    if (cancel) controller.abort();
    else f.setScope('meeting-two');
    finish(compiled());
    await assert.rejects(result, { code: cancel ? 'PROMPT_CANCELLED' : 'PROMPT_SCOPE_CHANGED' });
    if (!cancel) assert.deepEqual(f.manager.state().last, {});
  }
});

test('load time, SDK cache bypass and label resolution distinguish saved from actually adopted versions', async () => {
  let saved = 1,
    labelVersion = 1;
  const f = fixture({
    loadClient: async () => ({ prompt: { get: async (_name, options) => compiled(options.version ?? labelVersion) } }),
  });
  f.select({ name: 'nexus-test', label: 'test-demo' });
  const first = await f.resolve();
  saved = 2;
  const unchanged = await f.resolve();
  assert.equal(saved, 2);
  assert.equal(unchanged.prompt.version, 1);
  labelVersion = 2;
  const updated = await f.resolve();
  assert.equal(updated.prompt.version, 2);
  for (const item of [first, unchanged, updated]) {
    assert.equal(item.prompt.load.cachePolicy, 'bypass_sdk_cache');
    assert.equal(item.prompt.load.cacheHit, false);
    assert.ok(item.prompt.load.loadedAt >= item.prompt.load.requestedAt);
    assert.ok(item.prompt.load.completedAt >= item.prompt.load.loadedAt);
  }
  f.select({ name: 'nexus-test', version: 1 });
  assert.equal((await f.resolve()).prompt.version, 1);
});

test('installed official SDK gets a text prompt and compiles the sole local base through injected HTTP', async (t) => {
  const requests = [];
  let loadedVersion = 7;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url: String(url), method: init?.method });
    return Response.json({
      id: 'synthetic',
      name: 'nexus-test',
      version: loadedVersion,
      type: 'text',
      prompt: '{{base_system}}\nSDK实验',
      config: {},
      labels: ['test'],
      tags: [],
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    });
  });
  const f = fixture({
    loadClient: async (cfg) =>
      new LangfuseClient({
        publicKey: cfg.publicKey,
        secretKey: cfg.secretKey,
        baseUrl: cfg.baseUrl,
        timeout: cfg.timeoutMs / 1000,
      }),
  });
  f.select();
  const result = await f.resolve();
  assert.equal(result.prompt.source, 'langfuse');
  assert.equal(result.instructions, baseSystem + '\nSDK实验');
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.includes('/api/public/v2/prompts/nexus-test'));
  assert.ok(requests[0].url.includes('version=7'));
  f.select({ name: 'nexus-test', label: 'test-demo' });
  assert.equal((await f.resolve()).prompt.version, 7);
  loadedVersion = 8;
  assert.equal((await f.resolve()).prompt.version, 8);
  assert.equal(
    requests.length,
    3,
    'TTL=0 must fetch again through the installed SDK instead of returning its cached label',
  );
});
