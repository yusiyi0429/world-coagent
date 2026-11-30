import { randomBytes } from 'node:crypto';
import { TurnTracer, clip } from './turn-tracer.mjs';

const SPAN_TYPES = { llm: 'generation', retriever: 'retriever', tool: 'tool' };
const hex = (id) => String(id).replace(/-/g, '');
const newSpanId = () => randomBytes(8).toString('hex');

export function tracingConfig(env = {}) {
  if (env.LANGFUSE_TRACING !== 'true') return null;
  const publicKey = String(env.LANGFUSE_PUBLIC_KEY || '').trim();
  const secretKey = String(env.LANGFUSE_SECRET_KEY || '').trim();
  if (!publicKey || !secretKey) return null;
  const baseUrl = String(env.LANGFUSE_BASE_URL || 'https://cloud.langfuse.com').replace(/\/+$/, '');
  if (!/^https:\/\/([a-z0-9-]+\.)*langfuse\.com$/.test(baseUrl)) throw Error('Invalid Langfuse endpoint');
  return { publicKey, secretKey, baseUrl, project: String(env.LANGFUSE_PROJECT || 'nexus-meeting').slice(0, 100) };
}

function createRunClass({ startObservation, propagateAttributes, project }) {
  return class LangfuseRun {
    constructor(config, parent = null) {
      this.config = config;
      this.exactExecution = Boolean(config.metadata?.execution_id);
      this.traceId = parent?.traceId || hex(config.id || '');
      this.spanId = newSpanId();
      this.spanContext = { traceId: this.traceId, spanId: this.spanId, traceFlags: 1 };
      this.firstPacket = false;
      this.posted = false;
      this.events = [];
      this.span = this.open(config, parent);
    }

    open(config, parent) {
      const asType = SPAN_TYPES[config.run_type] || (String(config.name).startsWith('agent:') ? 'agent' : 'span');
      const attributes = {
        input: this.exactExecution ? structuredClone(config.inputs) : clip(config.inputs),
        metadata: clip(config.metadata),
      };
      const modelName = config.metadata?.ls_model_name;
      if (asType === 'generation' && modelName) attributes.model = modelName;
      const prompt = config.metadata?.prompt;
      if (
        asType === 'generation' &&
        prompt?.source === 'langfuse' &&
        typeof prompt.name === 'string' &&
        Number.isSafeInteger(prompt.version) &&
        prompt.version > 0 &&
        !prompt.isFallback
      ) {
        attributes.prompt = { name: prompt.name, version: prompt.version, isFallback: false };
      }
      const options = {
        asType,
        startTime: new Date(config.start_time ?? Date.now()),
        parentSpanContext: parent ? parent.spanContext : this.spanContext,
      };
      const sessionId = String(config.metadata?.thread_id || '');
      return propagateAttributes(
        parent ? { sessionId } : { sessionId, traceName: String(config.name), tags: [project] },
        () =>
          parent
            ? parent.span.startObservation(config.name, attributes, options)
            : startObservation(config.name, attributes, options),
      );
    }

    createChild(config) {
      const Child = Object.getPrototypeOf(this).constructor;
      return new Child(config, this);
    }

    async end(outputs, error, endTime) {
      if (!this.span || this.span.ended) return;
      const attributes = { output: this.exactExecution ? structuredClone(outputs || {}) : clip(outputs || {}) };
      if (outputs?.usage_metadata) attributes.usageDetails = outputs.usage_metadata;
      if (error) {
        attributes.level = 'ERROR';
        attributes.statusMessage = String(error).slice(0, 300);
      }
      if (this.events.length) attributes.metadata = { ...(this.config?.metadata || {}), events: this.events };
      this.span.update(attributes);
      this.span.end(endTime != null ? new Date(endTime) : undefined);
    }

    addEvent(event) {
      this.events.push({ name: event.name, time: event.time, ...(event.kwargs ? { kwargs: clip(event.kwargs) } : {}) });
      this.span?.update({ metadata: { ...(this.config?.metadata || {}), events: this.events } });
    }

    async postRun() {}
    async patchRun() {}
  };
}

async function defaultSdk(config) {
  const { NodeSDK } = await import('@opentelemetry/sdk-node');
  const { LangfuseSpanProcessor } = await import('@langfuse/otel');
  const processor = new LangfuseSpanProcessor({
    publicKey: config.publicKey,
    secretKey: config.secretKey,
    baseUrl: config.baseUrl,
    timeout: 5,
    flushAt: 16,
    flushInterval: 1,
    mediaUploadEnabled: false,
  });
  const sdk = new NodeSDK({ spanProcessors: [processor] });
  sdk.start();
  return { flush: () => processor.forceFlush(), shutdown: () => sdk.shutdown() };
}

export async function createTracer(
  env,
  { load = () => import('@langfuse/tracing'), createSdk = defaultSdk, ...options } = {},
) {
  const config = tracingConfig(env);
  if (!config) return null;
  const { startObservation, propagateAttributes } = await load();
  const { flush, shutdown } = await createSdk(config);
  const RunClass = createRunClass({ startObservation, propagateAttributes, project: config.project });
  return new TurnTracer({
    client: {
      awaitPendingTraceBatches: async () => {
        try {
          await flush();
        } finally {
          await shutdown?.();
        }
      },
    },
    RunTree: RunClass,
    project: config.project,
    ...options,
  });
}
