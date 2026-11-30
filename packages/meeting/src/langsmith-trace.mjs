import { TurnTracer } from './turn-tracer.mjs';
export { TurnTracer, uuid7, modelRun, clip, usageMetadata } from './turn-tracer.mjs';

export function tracingConfig(env = {}) {
  const apiKey = String(env.LANGSMITH_API_KEY || '').trim();
  if (env.LANGSMITH_TRACING !== 'true' || !apiKey) return null;
  const apiUrl = String(env.LANGSMITH_ENDPOINT || 'https://api.smith.langchain.com').replace(/\/+$/, '');
  if (!/^https:\/\/([a-z0-9-]+\.)*smith\.langchain\.com$/.test(apiUrl)) throw Error('Invalid LangSmith endpoint');
  return { apiKey, apiUrl, project: String(env.LANGSMITH_PROJECT || 'nexus-meeting').slice(0, 100) };
}

export async function createTracer(
  env,
  {
    fetch: baseFetch = fetch,
    timeoutMs = 5000,
    maxQueueBytes = 8 * 1024 * 1024,
    load = () => import('langsmith'),
    ...options
  } = {},
) {
  const config = tracingConfig(env);
  if (!config) return null;
  const { Client, RunTree } = await load();
  let tracer;
  const guarded = async (url, init = {}) => {
    if (tracer?.paused()) throw Object.assign(Error('LangSmith paused after failures'), { status: 503 });
    try {
      const response = await baseFetch(url, {
        ...init,
        signal: init.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
      tracer?.sent(response.ok || response.status === 409, 'HTTP ' + response.status);
      return response;
    } catch (error) {
      tracer?.sent(false, error?.cause?.code || error?.name);
      throw error;
    }
  };
  const client = new Client({
    apiUrl: config.apiUrl,
    apiKey: config.apiKey,
    timeout_ms: timeoutMs,
    autoBatchTracing: true,
    maxIngestMemoryBytes: maxQueueBytes,
    callerOptions: { maxRetries: 0, maxConcurrency: 2, maxQueueSizeBytes: maxQueueBytes },
    traceBatchConcurrency: 2,
    blockOnRootRunFinalization: false,
    omitTracedRuntimeInfo: true,
    fetchImplementation: guarded,
  });
  tracer = new TurnTracer({ client, RunTree, project: config.project, ...options });
  return tracer;
}
