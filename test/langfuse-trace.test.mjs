import test from 'node:test';
import assert from 'node:assert/strict';
import { createTracer, tracingConfig } from '../packages/observability/src/langfuse-trace.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const envOn = { LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'pk-lf-test', LANGFUSE_SECRET_KEY: 'sk-lf-test' };

function fakeTracing() {
  const spans = [];
  const propagated = [];
  const make = (name, attributes, options, parent) => {
    const span = {
      name,
      attributes: attributes ? { ...attributes } : {},
      options: options ? { ...options } : {},
      parent,
      events: [],
      ended: false,
      endTime: null,
    };
    span.update = (patch) => {
      Object.assign(span.attributes, patch);
      return span;
    };
    span.end = (time) => {
      span.ended = true;
      span.endTime = time ?? null;
    };
    span.startObservation = (childName, childAttributes, childOptions = {}) =>
      make(childName, childAttributes, childOptions, span);
    spans.push(span);
    return span;
  };
  return {
    spans,
    propagated,
    byName: (name) => spans.filter((s) => s.name === name),
    startObservation: (name, attributes, options = {}) => make(name, attributes, options, null),
    propagateAttributes: (params, fn) => {
      propagated.push(params);
      return fn();
    },
  };
}

function tracerWith(tracing, options = {}) {
  let flushes = 0;
  const flush = async () => {
    flushes++;
  };
  const createSdk = async () => ({ flush });
  const promise = createTracer(envOn, { load: async () => tracing, createSdk, ...options });
  return promise.then((tracer) => ({
    tracer,
    spans: tracing.spans,
    propagated: tracing.propagated,
    byName: tracing.byName,
    flushed: () => flushes,
  }));
}

test('tracing 只在 LANGFUSE_TRACING=true 且成对密钥时启用,端点必须为官方 https 域名', () => {
  assert.equal(tracingConfig({}), null);
  assert.equal(tracingConfig({ LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' }), null);
  assert.equal(tracingConfig({ LANGFUSE_TRACING: 'true' }), null);
  assert.equal(tracingConfig({ LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'pk' }), null);
  assert.equal(tracingConfig({ LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: '  ' }), null);
  assert.deepEqual(tracingConfig({ ...envOn, LANGFUSE_BASE_URL: 'https://us.cloud.langfuse.com/' }), {
    publicKey: 'pk-lf-test',
    secretKey: 'sk-lf-test',
    baseUrl: 'https://us.cloud.langfuse.com',
    project: 'nexus-meeting',
  });
  assert.equal(tracingConfig({ ...envOn, LANGFUSE_PROJECT: 'demo' }).project, 'demo');
  assert.throws(() => tracingConfig({ ...envOn, LANGFUSE_BASE_URL: 'https://evil.example.com' }));
});

test('关闭时不加载 Langfuse 模块,也不启动 OTel', async () => {
  let loaded = 0,
    built = 0;
  const load = async () => {
    loaded++;
    return {};
  };
  const createSdk = async () => {
    built++;
    return { flush: async () => {} };
  };
  assert.equal(await createTracer({}, { load, createSdk }), null);
  assert.equal(await createTracer({ LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' }, { load, createSdk }), null);
  assert.equal(await createTracer({ LANGFUSE_TRACING: 'true' }, { load, createSdk }), null);
  assert.equal(loaded, 0);
  assert.equal(built, 0);
});

test('一个问题形成 turn 根与 agent 观测,确定性与会话属性齐全', async () => {
  const tracing = fakeTracing();
  const { tracer, spans, propagated } = await tracerWith(tracing);
  tracer.onEvent('question.accepted', { answerId: 'a1', question: 'A 和 B', kind: 'answer' });
  const roots = spans.filter((s) => s.name.startsWith('turn:'));
  assert.equal(roots.length, 1);
  const root = roots[0];
  assert.equal(root.options.asType, 'span');
  assert.match(root.name, /^turn:[0-9a-f-]{36}#a1$/);
  assert.equal(root.options.parentSpanContext.traceFlags, 1);
  assert.match(root.options.parentSpanContext.traceId, /^[0-9a-f]{32}$/);
  assert.match(root.options.parentSpanContext.spanId, /^[0-9a-f]{16}$/);
  const agent = tracing.byName('agent:nexus-meeting')[0];
  assert.equal(agent.options.asType, 'agent');
  assert.equal(agent.options.parentSpanContext.traceId, root.options.parentSpanContext.traceId);
  assert.equal(agent.options.parentSpanContext.spanId, root.options.parentSpanContext.spanId);
  const meta = root.attributes.metadata;
  assert.equal(meta.attempt, 1);
  assert.equal(meta.scope, 'meeting');
  assert.equal(meta.thread_id, tracer.threadId);
  assert.ok(propagated.some((p) => p.sessionId === tracer.threadId && p.traceName === root.name));
  tracer.onEvent('question.accepted', { answerId: 'w', question: 'Nexus', kind: 'wake' });
  assert.equal(spans.filter((s) => s.name.startsWith('turn:')).length, 1);
});

test('模型观测为 generation 并携带真实用量;检索与工具使用专用类型', async () => {
  const tracing = fakeTracing();
  const { tracer } = await tracerWith(tracing);
  tracer.onEvent('question.accepted', { answerId: 'a1', question: 'q', kind: 'answer' });
  tracer.onEvent('answer.readiness', {
    answerId: 'a1',
    action: 'answer',
    confidence: 0.9,
    trace: {
      model: 'aliyun/qwen3.8-flash',
      usage: { prompt_tokens: 10, completion_tokens: 5 },
      instructions: 'i',
      input: 'x',
      effort: 'low',
      startedAt: 1000,
    },
  });
  const gen = tracing.byName('model:aliyun/qwen3.8-flash')[0];
  assert.equal(gen.options.asType, 'generation');
  assert.equal(gen.attributes.model, 'qwen3.8-flash');
  assert.deepEqual(gen.attributes.usageDetails, { input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  assert.deepEqual(gen.attributes.input, { instructions: 'i', input: 'x', effort: 'low' });
  assert.equal(gen.ended, true);
  tracer.onEvent('answer.context', {
    answerId: 'a1',
    items: [],
    sources: [
      { id: 'w1', origin: 'world_context', title: '十月目标', text: 'x' },
      { id: 'd1', origin: 'feishu_meeting_document', title: '会前材料', text: 'y' },
    ],
    retrieval: { startedAt: 1, endedAt: 2 },
  });
  const world = tracing.byName('retrieve:world-02')[0];
  const materials = tracing.byName('retrieve:meeting-materials')[0];
  assert.equal(world.options.asType, 'retriever');
  assert.equal(world.attributes.output.documents[0].metadata.id, 'w1');
  assert.equal(materials.attributes.output.documents[0].metadata.id, 'd1');
  tracer.onEvent('chat.text', { answerId: 'a1', text: '补充' });
  tracer.onEvent('chat.posted', { answerId: 'a1', chars: 2 });
  const tool = tracing.byName('tool:feishu-chat-post')[0];
  assert.equal(tool.options.asType, 'tool');
  assert.deepEqual(tool.attributes.output, { ok: true, chars: 2 });
});

test('实时首包记为 new_token 事件;回答完成关闭整轮且共享同一 trace', async () => {
  const tracing = fakeTracing();
  const { tracer } = await tracerWith(tracing);
  tracer.onEvent('question.accepted', { answerId: 'a1', question: 'q', kind: 'answer' });
  tracer.onEvent('answer.context', { answerId: 'a1', items: [], sources: [], retrieval: { startedAt: 1, endedAt: 2 } });
  const fast = tracing.byName('model:volcengine/doubao-realtime')[0];
  assert.equal(fast.options.asType, 'generation');
  tracer.onEvent('answer.first_packet', { answerId: 'a1' });
  tracer.onEvent('answer.generated', { answerId: 'a1', text: '先看 A。' });
  assert.ok(fast.attributes.metadata.events.some((e) => e.name === 'new_token'));
  assert.deepEqual(fast.attributes.output, { text: '先看 A。' });
  await wait(10);
  const open = tracing.spans.filter((s) => !s.ended);
  assert.equal(open.length, 0);
  const traceIds = new Set(
    tracing.spans.filter((s) => s.options.parentSpanContext).map((s) => s.options.parentSpanContext.traceId),
  );
  assert.equal(traceIds.size, 1);
  assert.equal(fast.attributes.output.usage_metadata, undefined);
});

test('失败标记 ERROR 级别;close 触发一次 flush', async () => {
  const tracing = fakeTracing();
  const { tracer, flushed } = await tracerWith(tracing);
  tracer.onEvent('question.accepted', { answerId: 'a1', question: 'q', kind: 'answer' });
  tracer.onEvent('answer.failed', { answerId: 'a1', code: 'MODEL_DOWN' });
  await wait(10);
  const agent = tracing.byName('agent:nexus-meeting')[0];
  assert.equal(agent.attributes.level, 'ERROR');
  assert.equal(agent.attributes.statusMessage, 'MODEL_DOWN');
  assert.equal(await tracer.close(), undefined);
  assert.equal(flushed(), 1);
});

test('整轮追踪器故障不得抛入业务事件循环', async () => {
  const tracing = fakeTracing();
  const { tracer } = await tracerWith(tracing);
  assert.doesNotThrow(() => {
    tracer.onEvent('question.accepted', { answerId: 'a1', question: 'q', kind: 'answer' });
    tracer.onEvent('answer.context', {
      answerId: 'a1',
      items: [],
      sources: [],
      retrieval: { startedAt: 1, endedAt: 2 },
    });
    tracer.onEvent('answer.generated', { answerId: 'a1', text: 't' });
    tracer.onEvent('answer.failed', { answerId: 'missing', code: 'X' });
  });
});
