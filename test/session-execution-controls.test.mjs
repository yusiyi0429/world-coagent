import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalApp } from '../apps/local/app.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';
import { createPersistenceEngine } from '../packages/session/src/persistence.mjs';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { isPttHeld, useRealtime } from './helpers/fast-slow-internals.mjs';
import { createSlowBrain } from '../packages/dialogue/src/slow-brain.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = () =>
  new Response(
    'data: ' +
      JSON.stringify({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { type: 'message', content: [{ type: 'output_text', text: '{"supplement":false,"speech":"","chat":""}' }] },
          ],
        },
      }) +
      '\n\n',
  );

test('HTTP stop aborts actual model transport while the real persistence engine is unknown', {
  timeout: 5000,
}, async (t) => {
  const driver = {
    async commitBatch() {
      throw Object.assign(Error('synthetic'), { unknown: true });
    },
    async lookupReceipt() {
      throw Error('synthetic');
    },
    async loadMeeting() {
      return { committedThroughSeq: 0 };
    },
  };
  const persistence = createPersistenceEngine({ driver });
  const services = createMockServices();
  let requestSignal;
  services.slowBrain = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'synthetic',
    transport: async (_url, { signal }) => {
      requestSignal = signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    },
  });
  const app = createLocalApp({
    mode: 'live',
    services,
    persistence,
    commandTimeoutMs: 20,
    drainTimeoutMs: 0,
    config: {
      MEETING_MODEL_API_KEY: 'synthetic',
      MEETING_MODEL_BASE_URL: 'https://synthetic.invalid/v1',
      VOLC_SPEECH_API_KEY: 'synthetic',
    },
  });
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (path, body) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await post('/api/question', { text: '请分析合成问题' });
  for (let index = 0; index < 20 && !requestSignal; index++) await flush();
  assert.ok(requestSignal, 'actual model request must have started');
  assert.ok(Object.values(persistence.status().lanes).some((lane) => lane.state === 'unknown'));
  assert.equal((await post('/api/stop', {})).status, 200);
  assert.equal(requestSignal.aborted, true);
  assert.equal(app.state().agent.slowThinking, 0);
  await flush();
  assert.equal(
    app.state().events.some((event) => event.type === 'slow.finished'),
    false,
  );
});

test('an unresolved execution observer does not block stop or PTT release', async () => {
  const events = [];
  const slowBrain = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'synthetic',
    transport: async () => response(),
  });
  const agent = new FastSlowAgent({
    player: { async abort() {} },
    createRealtime: () => {
      throw Error('unexpected realtime');
    },
    retrieve: async () => [],
    transcript: () => [],
    slowBrain,
    timers: {
      setTimeout() {
        return 0;
      },
      clearTimeout() {},
    },
    onEvent: (type, payload) => {
      events.push({ type, payload });
      if (type === 'model.execution') return new Promise(() => {});
    },
  });
  useRealtime(agent, {
    ready: true,
    ragText() {},
    pushAudio() {
      return true;
    },
  });
  await agent.handleQuestion('合成问题', { byButton: true });
  await flush();
  assert.ok(events.some((event) => event.type === 'model.execution'));
  assert.ok(events.some((event) => event.type === 'slow.finished'));
  agent.stop('stop_key');
  useRealtime(agent, {
    ready: true,
    ragText() {},
    pushAudio() {
      return true;
    },
  });
  assert.equal(agent.pttDown(), true);
  assert.equal(agent.pttUp(), true);
  assert.equal(isPttHeld(agent), false);
  assert.ok(events.some((event) => event.type === 'ptt.up'));
  agent.stop('operator_reset');
});
