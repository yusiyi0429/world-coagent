import test from 'node:test';
import assert from 'node:assert/strict';
import { TurnTracer } from '../packages/observability/src/langsmith-trace.mjs';

class Run {
  constructor(spec) {
    Object.assign(this, spec);
  }
  createChild(spec) {
    return new Run(spec);
  }
  async end(outputs) {
    this.outputs = outputs;
  }
  async postRun() {}
  async patchRun() {}
}

test('LangSmith receives ordered role messages and correlated tool results', async () => {
  const trace = new TurnTracer({ client: {}, RunTree: Run, project: 'synthetic' });
  const push = (type, data) => trace.onEvent(type, { answerId: 'first', ...data });
  push('question.accepted', { kind: 'answer', question: '十月是哪几项？' });
  const first = trace.turns.get('first').root;
  push('answer.context', { retrieval: { startedAt: 1, endedAt: 2 }, sources: [{ id: 'verified', title: '十月清单' }] });
  push('answer.generated', { text: '已查到三项。' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(first.inputs.messages, [{ role: 'user', content: '十月是哪几项？' }]);
  assert.deepEqual(
    first.outputs.messages.map((m) => m.role),
    ['assistant'],
  );
  assert.equal(
    first.outputs.messages.some((message) => message.tool_calls),
    false,
  );
  const calls = first.outputs.tool_executions;
  assert.deepEqual(
    calls.map((call) => call.name),
    ['retrieve:world-02', 'retrieve:meeting-materials'],
  );
  assert.ok(calls.every((call) => call.kind === 'orchestration' && call.input.query === '十月是哪几项？'));
  assert.equal(new Set(calls.map((call) => call.id)).size, 2);
  assert.equal(calls[0].result.sources[0].id, 'verified');
  assert.equal(first.outputs.messages.at(-1).content, '已查到三项。');
  trace.onEvent('question.accepted', { answerId: 'second', kind: 'answer', question: '第一项谁负责？' });
  assert.equal(trace.turns.get('second').root.metadata.thread_id, first.metadata.thread_id);
  trace.onEvent('answer.stopped', { answerId: 'second' });
});
