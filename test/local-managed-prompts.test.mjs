import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalApp } from '../apps/local/app.mjs';

test('runtime assembly uses an HTTP-selected official SDK template in the next actual model request and archive', async (t) => {
  const nativeFetch = globalThis.fetch;
  const modelRequests = [];
  let promptReads = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url);
    if (target.hostname === '127.0.0.1') return nativeFetch(url, init);
    if (target.hostname === 'cloud.langfuse.com') {
      promptReads++;
      return Response.json({
        id: 'synthetic',
        name: 'nexus-test',
        version: 7,
        type: 'text',
        prompt: '{{base_system}}\nRUNTIME_MANAGED_V7',
        config: {},
        labels: [],
        tags: [],
        createdAt: new Date(0).toISOString(),
      });
    }
    if (target.hostname === 'synthetic.invalid') {
      const body = JSON.parse(init.body);
      modelRequests.push(body);
      if (!body.stream)
        return Response.json({
          content: [{ type: 'text', text: JSON.stringify({ action: 'think', confidence: 0.1, reason: '公开合成' }) }],
        });
      const text = JSON.stringify({ supplement: false, speech: '', chat: '' });
      return new Response(
        'data: ' +
          JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } }) +
          '\n\ndata: ' +
          JSON.stringify({ type: 'message_stop' }) +
          '\n\n',
      );
    }
    throw Error('Offline test blocked non-fixture service');
  });
  const app = createLocalApp({
    mode: 'live',
    config: {
      MEETING_MODEL_API_KEY: 'synthetic',
      MEETING_MODEL_BASE_URL: 'https://synthetic.invalid/v1',
      VOLC_SPEECH_API_KEY: 'synthetic',
      NEXUS_LANGFUSE_PROMPTS: 'true',
      LANGFUSE_PUBLIC_KEY: 'synthetic-public',
      LANGFUSE_SECRET_KEY: 'synthetic-secret',
      LANGFUSE_TRACING: 'false',
      LANGSMITH_TRACING: 'false',
      NEXUS_CORRECTION: '0',
      NEXUS_SELF_CHECK: '0',
      NEXUS_CLOSER: '0',
      NEXUS_BARGE_IN: '0',
      NEXUS_SLOW_HEDGE_MS: '0',
    },
  });
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (path, body) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const scope = (await (await fetch(base + '/api/prompts')).json()).scopeKey;
  assert.equal(
    (
      await post('/api/prompts', {
        action: 'select',
        role: 'slow-quick',
        selector: { name: 'nexus-test', version: 7 },
        expectedScope: scope,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await post('/api/inputs', {
        action: 'save',
        expectedScope: scope,
        briefingOverride: 'RUNTIME_MANUAL_BRIEF',
        excluded: ['summary'],
      })
    ).status,
    200,
  );
  assert.equal((await post('/api/question', { text: '请分析公开合成发布风险' })).status, 202);
  let manifest;
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    manifest = app.store.events(app.store.list()[0].id).find((event) => event.type === 'model.execution.manifest');
    if (manifest) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(manifest, 'an actual slow request must be archived');
  const evidenceResponse = await fetch(base + '/api/executions/' + manifest.payload.callId);
  assert.equal(evidenceResponse.status, 200);
  const { record } = await evidenceResponse.json();
  assert.equal(promptReads, 1);
  assert.equal(record.prompt.version, 7);
  assert.equal(record.prompt.source, 'langfuse');
  assert.ok(record.request.system.includes('RUNTIME_MANAGED_V7'));
  assert.ok(JSON.stringify(record.request).includes('RUNTIME_MANUAL_BRIEF'));
  assert.equal(record.inputComposition.blocks.find((block) => block.kind === 'briefing').origin, 'operator_unverified');
  const directory = await (await fetch(base + '/api/executions')).json();
  assert.ok(directory.executions.some((item) => item.callId === record.callId));
  assert.ok(!JSON.stringify(directory).includes('RUNTIME_MANUAL_BRIEF'));
  assert.deepEqual(
    record.request,
    modelRequests.find((body) => body.system?.includes('RUNTIME_MANAGED_V7')),
  );
  assert.equal(app.state().prompts.activeFast, null, 'text TTS does not claim the voice prompt is active');
  assert.equal(JSON.stringify(app.state()).includes('synthetic-secret'), false);
});

test('actual local HTTP supports scoped selection, restore, safe errors and reset clearing', async (t) => {
  const app = createLocalApp();
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const get = async () => await (await fetch(base + '/api/prompts')).json();
  const post = (body, headers = {}) =>
    fetch(base + '/api/prompts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const state = await get();
  assert.equal(typeof state.scopeKey, 'string');
  assert.equal(state.configured, false);
  const selection = {
    action: 'select',
    role: 'slow-quick',
    selector: { name: 'nexus-test', version: 7 },
    expectedScope: state.scopeKey,
  };
  assert.equal((await post(selection, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await post({ ...selection, expectedScope: 'old' })).status, 409);
  const selected = await post(selection);
  assert.equal(selected.status, 200);
  assert.equal((await selected.json()).selections['slow-quick'].version, 7);
  const production = await post({ ...selection, selector: { name: 'nexus-test', label: 'production' } });
  assert.equal(production.status, 400);
  assert.equal((await production.json()).code, 'PROMPT_SHARED_LABEL_NOT_ALLOWED');
  assert.equal((await post({ action: 'restore', expectedScope: state.scopeKey })).status, 200);
  assert.deepEqual((await get()).selections, {});
  await post(selection);
  assert.equal(
    (await fetch(base + '/api/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }))
      .status,
    200,
  );
  const next = await get();
  assert.notEqual(next.scopeKey, state.scopeKey);
  assert.deepEqual(next.selections, {});
  assert.equal((await post(selection)).status, 409);
  const html = await (await fetch(base + '/')).text();
  assert.ok(html.includes('id="prompt-select"'));
  assert.ok(html.includes('id="prompt-restore"'));
  assert.ok(html.includes('{{base_system}}'));
});
