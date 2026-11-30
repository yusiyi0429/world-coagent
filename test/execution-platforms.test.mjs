import test from 'node:test';
import assert from 'node:assert/strict';
import { createTracer as createSmith } from '../packages/observability/src/langsmith-trace.mjs';
import { createTracer as createFuse } from '../packages/observability/src/langfuse-trace.mjs';

function fixtures() {
  const smithRuns = [];
  class RunTree {
    constructor(config) {
      Object.assign(this, config);
      smithRuns.push(this);
    }
    createChild(config) {
      return new RunTree(config);
    }
    async end(outputs, error) {
      this.outputs = outputs;
      this.error = error;
    }
    async postRun() {}
    async patchRun() {}
  }
  class Client {
    async awaitPendingTraceBatches() {}
  }
  const fuseSpans = [];
  const startObservation = (name, attributes) => {
    const span = {
      name,
      attributes,
      update(patch) {
        Object.assign(this.attributes, patch);
      },
      end() {
        this.ended = true;
      },
      startObservation,
    };
    fuseSpans.push(span);
    return span;
  };
  return {
    smithRuns,
    fuseSpans,
    smithLoad: async () => ({ RunTree, Client }),
    fuseLoad: async () => ({ startObservation, propagateAttributes: (_attributes, callback) => callback() }),
  };
}

test('standing trace roots apply the same sensitive filter before either platform receives input', async () => {
  const fixture = fixtures();
  const redact = (text) => text.replaceAll('synthetic-private-person', '[redacted]');
  const smith = await createSmith(
    { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'synthetic' },
    { load: fixture.smithLoad, redact },
  );
  const fuse = await createFuse(
    { LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'synthetic', LANGFUSE_SECRET_KEY: 'synthetic' },
    { load: fixture.fuseLoad, createSdk: async () => ({ flush: async () => {} }), redact },
  );
  const event = { answerId: 'synthetic-turn', kind: 'answer', question: 'synthetic-private-person 的合成问题' };
  smith.onEvent('question.accepted', event);
  fuse.onEvent('question.accepted', event);
  assert.doesNotMatch(JSON.stringify(fixture.smithRuns.map((run) => run.inputs)), /synthetic-private-person/);
  assert.doesNotMatch(
    JSON.stringify(fixture.fuseSpans.map((span) => span.attributes.input)),
    /synthetic-private-person/,
  );
  assert.match(JSON.stringify(fixture.smithRuns.map((run) => run.inputs)), /redacted/);
  await smith.close();
  await fuse.close();
});

test('a source check failure before transport does not fabricate an LLM execution', async () => {
  const fixture = fixtures();
  const tracer = await createSmith(
    { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'synthetic' },
    { load: fixture.smithLoad },
  );
  tracer.onEvent('question.accepted', { answerId: 'synthetic-turn', kind: 'answer', question: '合成问题' });
  tracer.onEvent('slow.started', { answerId: 'synthetic-turn', executionCapture: true, model: 'synthetic' });
  tracer.onEvent('slow.trace', { answerId: 'synthetic-turn', executions: [] });
  tracer.onEvent('slow.failed', { answerId: 'synthetic-turn', code: 'SLOW_CONTEXT_CHANGED' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.smithRuns.filter((run) => run.run_type === 'llm').length, 0);
  await tracer.close();
});

test('a failing platform flush reports a safe failure code', async () => {
  const fixture = fixtures();
  const tracer = await createFuse(
    { LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'synthetic', LANGFUSE_SECRET_KEY: 'synthetic' },
    {
      load: fixture.fuseLoad,
      createSdk: async () => ({
        flush: async () => {
          throw Error('private transport detail');
        },
      }),
    },
  );
  await tracer.close();
  assert.equal(tracer.state().failures, 1);
  assert.equal(tracer.state().lastError, 'TRACE_FLUSH_FAILED');
});

test('both independent platform adapters receive the same actual request without silent long-content clipping', async () => {
  const fixture = fixtures();
  const smith = await createSmith(
    { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'synthetic' },
    { load: fixture.smithLoad },
  );
  const fuse = await createFuse(
    { LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'synthetic', LANGFUSE_SECRET_KEY: 'synthetic' },
    { load: fixture.fuseLoad, createSdk: async () => ({ flush: async () => {} }) },
  );
  const request = {
    model: 'wangsu/claude-sonnet-5-5',
    system: '合成规则',
    messages: [
      { role: 'user', content: '合成长内容'.repeat(12000) + '最后一个原句' },
      { role: 'assistant', content: '已播合成回答' },
      { role: 'user', content: '合成追问' },
    ],
  };
  const record = {
    version: 1,
    callId: '10000000-0000-4000-8000-000000000006',
    context: { turnId: 'turn-1', meetingId: 'meeting-1' },
    request,
    requestHash: 'synthetic-hash',
    sources: [],
    startedAt: 1,
    endedAt: 2,
    status: 'succeeded',
    omissions: [],
    response: { status: 200, events: [{ type: 'message_stop' }] },
  };
  smith.onEvent('model.execution', { answerId: 'turn-1', record });
  fuse.onEvent('model.execution', { answerId: 'turn-1', record });
  await new Promise((resolve) => setImmediate(resolve));
  const smithRun = fixture.smithRuns.find((run) => run.metadata?.execution_id === record.callId);
  const fuseSpan = fixture.fuseSpans.find((span) => span.attributes.metadata?.execution_id === record.callId);
  assert.ok(smithRun, 'Smith must consume the generic execution');
  assert.ok(fuseSpan, 'Fuse must consume the same generic execution');
  assert.deepEqual(smithRun.inputs.request, request);
  assert.deepEqual(fuseSpan.attributes.input.request, request);
  assert.deepEqual(smithRun.outputs.response, record.response);
  assert.deepEqual(fuseSpan.attributes.output.response, record.response);
  await smith.close();
  await fuse.close();
});
