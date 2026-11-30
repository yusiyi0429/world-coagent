import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createLocalApp } from '../apps/local/app.mjs';

async function until(read) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Synthetic written supplement did not arrive');
}

test('actual HTTP reset removes the prior written supplement while stop retains it', async (t) => {
  const app = createLocalApp({ mode: 'mock', config: {} });
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (path, text = '') =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  const state = async () => await (await fetch(base + '/api/state')).json();
  assert.equal((await post('/api/question', '请分析发布风险')).status, 202);
  const first = await until(async () => {
    const current = await state();
    return current.board.chat?.text && current.events.some((event) => event.type === 'slow.finished') ? current : null;
  });
  const previous = first.board.chat;
  assert.equal((await post('/api/stop')).status, 200);
  assert.deepEqual((await state()).board.chat, previous, 'stopping is not a context reset');
  assert.equal((await post('/api/context', '公开合成旧上下文')).status, 201);
  assert.equal((await post('/api/reset')).status, 200);
  const cleared = await state();
  assert.equal(cleared.board.chat, undefined, 'a new context must not display the old supplement or outbox ID');
  assert.deepEqual(cleared.transcript, []);
  assert.deepEqual(cleared.events, []);
  assert.deepEqual(cleared.board.points, []);
  assert.deepEqual(cleared.board.evidence, []);
  assert.equal(cleared.board.question, '');
  assert.equal((await post('/api/question', '新上下文：测试接口何时交付？')).status, 202);
  const next = await until(async () => {
    const current = await state();
    return current.board.chat?.id && current.board.chat.id !== previous.id ? current : null;
  });
  assert.notEqual(next.board.chat.id, previous.id);
  assert.doesNotMatch(next.board.chat.text, /请分析发布风险/);
});

test('the actual reset button preserves unsent question and context drafts without submitting them', async () => {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        value: '',
        textContent: '',
        replaceChildren() {},
        append() {},
        getContext() {
          return {};
        },
      });
    return elements.get(id);
  };
  element('question').value = '公开合成：尚未提交的问题草稿';
  element('context').value = '公开合成：尚未保存的讨论草稿';
  const posts = [];
  const empty = {
    mode: 'mock',
    board: { points: [], evidence: [] },
    events: [],
    transcript: [],
    agent: { slowThinking: 0, slowQueue: 0 },
    configuration: { model: 'offline-fixture' },
  };
  const source = await readFile(new URL('../apps/local/public/app.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    document: { getElementById: element, createElement: () => ({ textContent: '', append() {} }) },
    WebSocket: class {},
    location: { host: '127.0.0.1:4319' },
    window: {},
    setInterval: () => 0,
    setTimeout,
    clearTimeout,
    performance,
    fetch: async (path, options) => {
      if (options) posts.push({ path, body: JSON.parse(options.body) });
      return { ok: true, json: async () => (options ? { operationId: 'synthetic-reset' } : empty) };
    },
  });
  await element('reset').onclick();
  assert.equal(element('question').value, '公开合成：尚未提交的问题草稿');
  assert.equal(element('context').value, '公开合成：尚未保存的讨论草稿');
  assert.deepEqual(posts, [{ path: '/api/reset', body: {} }]);
  assert.equal(element('message').textContent, '当前上下文已清空');
});
