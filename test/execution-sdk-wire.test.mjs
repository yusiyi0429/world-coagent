import test from 'node:test';
import assert from 'node:assert/strict';
import { createTracer as createSmith } from '../packages/observability/src/langsmith-trace.mjs';
import { createTracer as createFuse } from '../packages/observability/src/langfuse-trace.mjs';

const callId = '10000000-0000-4000-8000-000000000005';
const record = {
  version: 1,
  callId,
  context: { meetingId: 'synthetic-meeting', turnId: 'synthetic-turn' },
  request: {
    model: 'wangsu/claude-sonnet-5-5',
    messages: [
      { role: 'user', content: '合成问题' },
      { role: 'assistant', content: '已播合成回答' },
      { role: 'user', content: '合成追问' },
    ],
  },
  sources: [],
  requestHash: 'synthetic',
  startedAt: Date.now(),
  endedAt: Date.now() + 10,
  response: { status: 200, events: [{ type: 'message_stop' }] },
  status: 'succeeded',
  omissions: [],
};

test('installed LangSmith SDK serializes the generic execution through an injected HTTP transport', async () => {
  const uploads = [];
  const tracer = await createSmith(
    { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'synthetic-only', LANGSMITH_PROJECT: 'synthetic' },
    {
      fetch: async (url, init) => {
        uploads.push({ url: String(url), text: await new Response(init.body).text() });
        return Response.json({});
      },
    },
  );
  tracer.onEvent('model.execution', { answerId: record.context.turnId, record });
  await new Promise((resolve) => setImmediate(resolve));
  await tracer.close(1000);
  assert.ok(uploads.length > 0);
  const serialized = uploads.map((upload) => upload.text).join('\n');
  assert.match(serialized, /合成追问/);
  assert.match(serialized, /execution_id/);
  assert.match(serialized, new RegExp(callId));
});

test('installed Langfuse and OTel SDKs export the same execution to an injected local exporter', async () => {
  const { NodeSDK } = await import('@opentelemetry/sdk-node');
  const { LangfuseSpanProcessor } = await import('@langfuse/otel');
  const spans = [];
  let sdk;
  const tracer = await createFuse(
    { LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'synthetic', LANGFUSE_SECRET_KEY: 'synthetic' },
    {
      createSdk: async (config) => {
        const exporter = {
          export(batch, callback) {
            spans.push(...batch);
            callback({ code: 0 });
          },
          async shutdown() {},
        };
        const processor = new LangfuseSpanProcessor({
          exporter,
          mediaUploadEnabled: false,
          publicKey: config.publicKey,
          secretKey: config.secretKey,
          baseUrl: config.baseUrl,
        });
        sdk = new NodeSDK({ spanProcessors: [processor] });
        sdk.start();
        return { flush: () => processor.forceFlush() };
      },
    },
  );
  try {
    tracer.onEvent('model.execution', {
      answerId: record.context.turnId,
      record: {
        ...record,
        prompt: { source: 'langfuse', name: 'synthetic-sdk-prompt', version: 7, isFallback: false },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    await tracer.close(1000);
    assert.ok(spans.length > 0);
    const serialized = JSON.stringify(spans.map((span) => span.attributes));
    assert.match(serialized, /合成追问/);
    assert.match(serialized, new RegExp(callId));
    assert.match(serialized, /tokenhub|claude-sonnet-5-5/);
    assert.ok(spans.some((span) => span.attributes['langfuse.observation.prompt.name'] === 'synthetic-sdk-prompt'));
    assert.ok(spans.some((span) => Number(span.attributes['langfuse.observation.prompt.version']) === 7));
  } finally {
    await sdk?.shutdown();
  }
});
