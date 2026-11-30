import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalApp } from '../apps/local/app.mjs';
import WebSocket from 'ws';
import { TextDialog } from '../apps/local/text-dialog.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';

async function setup(t, options = {}) {
  const app = createLocalApp({ config: {}, mode: 'mock', ...options });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (path, body) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { app, base, post };
}

async function until(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('Timed out waiting for an observable answer');
}

test('local question runs the extracted agent through evidence, fast answer and slow completion', async (t) => {
  const { post, base } = await setup(t);
  const result = await post('/api/question', { text: '测试接口何时交付？' });
  assert.equal(result.status, 202);
  await until(async () => {
    const state = await (await fetch(base + '/api/state')).json();
    return (
      state.events.some((e) => e.type === 'slow.finished') && state.events.some((e) => e.type === 'answer.generated')
    );
  });
  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.mode, 'mock');
  assert.ok(state.events.some((e) => e.type === 'question.accepted'));
  assert.ok(state.events.some((e) => e.type === 'answer.readiness' && e.payload.action === 'answer'));
  assert.ok(state.events.some((e) => e.type === 'answer.generated' && e.payload.text.includes('周五')));
  assert.ok(state.board.evidence.length);
});

test('stop cancels an in-flight slow answer and a new question can run', async (t) => {
  const { post, base } = await setup(t);
  assert.equal((await post('/api/question', { text: '请分析发布风险' })).status, 202);
  await until(async () => (await (await fetch(base + '/api/state')).json()).agent.slowThinking > 0);
  assert.equal((await post('/api/stop', {})).status, 200);
  let state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.agent.slowThinking, 0);
  assert.ok(state.events.some((e) => e.type === 'slow.cancelled'));
  await post('/api/question', { text: '测试接口何时交付？' });
  await until(
    async () =>
      (await (await fetch(base + '/api/state')).json()).events.filter((e) => e.type === 'question.accepted').length ===
      2,
  );
});

test('context reset excludes prior transcript and rejects malformed questions and cross-origin mutation', async (t) => {
  const { post, base } = await setup(t);
  assert.equal((await post('/api/context', { text: '之前讨论的独特内容' })).status, 201);
  assert.equal((await post('/api/reset', {})).status, 200);
  let state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.transcript.length, 0);
  assert.equal((await post('/api/question', { text: '' })).status, 400);
  const response = await fetch(base + '/api/question', {
    method: 'POST',
    headers: { Origin: 'https://example.org', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '不得执行' }),
  });
  assert.equal(response.status, 403);
  state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.events.filter((e) => e.type === 'question.accepted').length, 0);
});

test('thinking receipt is followed by a substantive slow answer', async (t) => {
  const { post, base } = await setup(t);
  assert.equal((await post('/api/question', { text: '请分析发布风险' })).status, 202);
  await until(async () =>
    (await (await fetch(base + '/api/state')).json()).events.some((e) => e.type === 'answer.supplement_spoken'),
  );
  const state = await (await fetch(base + '/api/state')).json();
  assert.ok(state.events.some((e) => e.type === 'answer.receipt_audio'));
  assert.ok(state.events.some((e) => e.type === 'answer.first_substantive_audio'));
  assert.equal(state.events.filter((e) => e.type === 'answer.supplement_spoken').length, 1);
});

test('browser PCM delivery waits for the matching playback acknowledgement and keeps credentials server-side', async (t) => {
  const secret = 'test-credential-never-return';
  const { post, base } = await setup(t, {
    mode: 'live',
    services: createMockServices(),
    config: {
      MEETING_MODEL_API_KEY: secret,
      MEETING_MODEL_BASE_URL: 'https://example.invalid/v1',
      VOLC_SPEECH_API_KEY: secret,
    },
  });
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/events', { origin: base });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  t.after(() => ws.terminate());
  const messages = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw)));
  await post('/api/question', { text: '测试接口何时交付？' });
  await until(() => messages.some((m) => m.type === 'audio.end'));
  let state = await (await fetch(base + '/api/state')).json();
  assert.equal(
    state.events.some((e) => e.type === 'answer.generated'),
    false,
  );
  ws.send(JSON.stringify({ type: 'audio.played', id: 'wrong-generation' }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  state = await (await fetch(base + '/api/state')).json();
  assert.equal(
    state.events.some((e) => e.type === 'answer.generated'),
    false,
  );
  const end = messages.find((m) => m.type === 'audio.end');
  ws.send(JSON.stringify({ type: 'audio.played', id: end.id }));
  await until(async () =>
    (await (await fetch(base + '/api/state')).json()).events.some((e) => e.type === 'answer.generated'),
  );
  assert.ok(messages.some((m) => m.type === 'audio' && Buffer.from(m.pcm, 'base64').length > 0));
  assert.equal(JSON.stringify(messages).includes(secret), false);
  assert.equal((await (await fetch(base + '/api/state')).text()).includes(secret), false);
});

test('stop while opening a dialog cannot start the accepted question later', async (t) => {
  let release;
  const services = createMockServices();
  services.createRealtime = () => {
    const dialog = new TextDialog({ synthesize: services.synthesize });
    dialog.open = async () => {
      await new Promise((resolve) => {
        release = resolve;
      });
      dialog.ready = true;
      return dialog;
    };
    return dialog;
  };
  const { post, base } = await setup(t, { services });
  await post('/api/question', { text: '测试接口何时交付？' });
  await until(() => typeof release === 'function');
  await post('/api/stop', {});
  release();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(
    state.events.some((e) => e.type === 'question.accepted'),
    false,
  );
});
