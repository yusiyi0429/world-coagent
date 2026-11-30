import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalApp } from '../apps/local/app.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';
import { readinessDecision } from '../packages/dialogue/src/fast-readiness.mjs';
import { createSlowBrain } from '../packages/dialogue/src/slow-brain.mjs';

test('local HTTP entry rejects changed source evidence and removes its prior assistant history', {
  timeout: 5000,
}, async (t) => {
  let version = 7;
  const requests = [],
    executions = [];
  const services = createMockServices();
  const source = () => ({
    id: 'synthetic-object@' + version,
    objectId: 'synthetic-object',
    version,
    origin: 'world_context',
    title: '合成进展',
    text: version === 7 ? '测试接口计划周五交付。' : '测试接口延期交付。',
  });
  services.retrieve = async () => [source()];
  services.validateSources = async (sources) => sources.every((item) => Number(item.version) === version);
  services.fastReadiness = async ({ sources }) =>
    readinessDecision(
      JSON.stringify({
        action: 'answer',
        confidence: 1,
        answer: source().text,
        evidence: [{ id: source().id, quote: source().text }],
      }),
      sources,
    );
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'claude-synthetic',
    transport: async (_url, { body }) => {
      requests.push(JSON.parse(body));
      const text = JSON.stringify({ supplement: false, speech: '', chat: '' });
      return new Response(
        'data: ' +
          JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } }) +
          '\n\n' +
          'data: ' +
          JSON.stringify({ type: 'message_stop' }) +
          '\n\n',
      );
    },
  });
  services.slowBrain = async (input) => {
    const result = await slow(input);
    executions.push(...result.trace.executions);
    return result;
  };
  const app = createLocalApp({ mode: 'mock', services });
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (text) =>
    fetch(base + '/api/question', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  const until = async (check) => {
    const end = Date.now() + 2000;
    while (Date.now() < end) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('Synthetic source answer did not complete');
  };
  assert.equal((await post('测试接口何时交付？')).status, 202);
  await until(() => app.state().events.some((event) => event.type === 'answer.delivered'));
  const path = '/api/executions/' + executions[0].callId;
  assert.equal((await fetch(base + path)).status, 200);
  version = 8;
  assert.equal((await fetch(base + path)).status, 403);
  assert.equal((await post('请说明新的交付安排')).status, 202);
  await until(() => requests.length === 2);
  assert.deepEqual(
    requests[1].messages.map((message) => message.role),
    ['user'],
  );
  assert.doesNotMatch(JSON.stringify(requests[1]), /计划周五交付/);
});
