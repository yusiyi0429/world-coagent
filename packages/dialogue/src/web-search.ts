import { personaPrompt } from './persona.ts';
import type { CodedError, ModelTarget, Transport } from './types.ts';

export type WebSource = {
  id: string;
  origin: string;
  classification: string;
  title: string;
  url: string;
  query: string;
  siteName: string;
  asOf: string;
  retrievedAt: string;
  text: string;
};

type SearchPlan = {
  queries: string[];
  model: string;
  usage: unknown;
  instructions: string;
  input: string;
};

export type WebResearch = {
  status: string;
  queries: string[];
  sources: WebSource[];
  failures: { query?: string; code: string }[];
  plan?: SearchPlan;
  startedAt: number;
  endedAt: number;
};

type ModelContent = { type?: string; text?: string };
type PlanResponse = {
  content?: ModelContent[];
  output?: { type?: string; content?: ModelContent[] }[];
  usage?: unknown;
};
type SearchPage = {
  url: string;
  name?: unknown;
  summary?: unknown;
  snippet?: unknown;
  siteName?: unknown;
  datePublished?: unknown;
};

export async function researchWeb({
  question,
  signal,
  target,
  fallbackTarget,
  key,
  apiKey,
  modelTransport,
  transport = fetch,
  redact = (text) => text,
  onLookup = () => {},
  planTimeoutMs = 12000,
  timeoutMs = 10000,
}: {
  question: string;
  signal?: AbortSignal;
  target: ModelTarget;
  fallbackTarget?: ModelTarget | null;
  key: string;
  apiKey: string;
  modelTransport: Transport;
  transport?: Transport;
  redact?: (text: string) => string;
  onLookup?: () => void;
  planTimeoutMs?: number;
  timeoutMs?: number;
}): Promise<WebResearch> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  let queries: string[];
  let plan: SearchPlan;
  try {
    const options = {
      question: redact(question),
      signal,
      target,
      key,
      transport: modelTransport,
      timeoutMs: planTimeoutMs,
    };
    try {
      plan = await planQueries(options);
    } catch (caught) {
      const error = caught as CodedError;
      signal?.throwIfAborted();
      const retryable =
        error.name === 'TimeoutError' ||
        error.name === 'TypeError' ||
        /^SEARCH_PLAN_HTTP_(408|429|5\d\d)$/.test(String(error.code));
      if (!fallbackTarget || !retryable) throw error;
      plan = await planQueries({ ...options, target: fallbackTarget });
    }
    queries = plan.queries;
  } catch (error) {
    signal?.throwIfAborted();
    return {
      status: 'failed',
      queries: [],
      sources: [],
      failures: [{ code: (error as CodedError).code || 'SEARCH_PLAN_FAILED' }],
      startedAt,
      endedAt: Date.now(),
    };
  }
  onLookup();
  const results = await Promise.allSettled(
    queries.map((query) => searchQuery({ query, apiKey, signal, transport, timeoutMs })),
  );
  signal?.throwIfAborted();
  const sources = new Map<string, WebSource>();
  const failures: WebResearch['failures'] = [];
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      failures.push({ query: queries[index], code: result.reason?.code || 'WEB_SEARCH_FAILED' });
      return;
    }
    for (const source of result.value) if (!sources.has(source.url)) sources.set(source.url, source);
  });
  return {
    status: failures.length === 3 ? 'failed' : failures.length ? 'partial' : 'complete',
    queries,
    sources: [...sources.values()],
    failures,
    plan,
    startedAt,
    endedAt: Date.now(),
  };
}

async function planQueries({
  question,
  signal,
  target,
  key,
  transport,
  timeoutMs,
}: {
  question: string;
  signal?: AbortSignal;
  target: ModelTarget;
  key: string;
  transport: Transport;
  timeoutMs: number;
}): Promise<SearchPlan> {
  const instructions = personaPrompt('search-query');
  const input = '当前日期：' + new Date().toISOString().slice(0, 10) + '\n本次问题：' + question;
  const body = target.claude
    ? {
        model: target.model,
        max_tokens: 700,
        stream: false,
        system: instructions,
        messages: [{ role: 'user', content: input }],
      }
    : {
        model: target.model,
        store: false,
        stream: false,
        reasoning: { effort: 'low' },
        max_output_tokens: 700,
        instructions,
        input: [{ role: 'user', content: input }],
      };
  const response = await transport(target.endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      ...(target.claude ? { 'anthropic-version': '2023-06-01' } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw Object.assign(Error('Search planning failed'), { code: 'SEARCH_PLAN_HTTP_' + response.status });
  const data = (await response.json()) as PlanResponse;
  const raw = target.claude
    ? (data.content || [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('')
    : (data.output || [])
        .filter((o) => o.type === 'message')
        .flatMap((o) => o.content || [])
        .filter((c) => c.type === 'output_text')
        .map((c) => c.text)
        .join('');
  let value: { queries?: unknown } | null;
  try {
    value = JSON.parse(
      raw
        .trim()
        .replace(/^```(?:json)?\s*/, '')
        .replace(/\s*```$/, ''),
    );
  } catch {
    throw Object.assign(Error('Search plan is not valid JSON'), { code: 'SEARCH_PLAN_INVALID' });
  }
  const queries = value?.queries;
  if (
    !Array.isArray(queries) ||
    queries.length !== 3 ||
    queries.some((q) => typeof q !== 'string' || !q.trim() || q.length > 120) ||
    new Set(queries.map((q) => q.trim().toLowerCase())).size !== 3
  ) {
    throw Object.assign(Error('Search plan must contain three distinct phrases'), { code: 'SEARCH_PLAN_INVALID' });
  }
  return { queries: queries.map((q) => q.trim()), model: target.model, usage: data.usage ?? null, instructions, input };
}

async function searchQuery({
  query,
  apiKey,
  signal,
  transport,
  timeoutMs,
}: {
  query: string;
  apiKey: string;
  signal?: AbortSignal;
  transport: Transport;
  timeoutMs: number;
}): Promise<WebSource[]> {
  const response = await transport('https://api.bocha.cn/v1/web-search', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, freshness: 'noLimit', summary: true, count: 3 }),
  });
  if (!response.ok) throw Object.assign(Error('Web search failed'), { code: 'WEB_SEARCH_HTTP_' + response.status });
  const result = (await response.json()) as { code?: unknown; data?: { webPages?: { value?: SearchPage[] } } };
  const pages = result.data?.webPages?.value ?? [];
  if (result.code !== 200 || !result.data || !Array.isArray(pages)) {
    throw Object.assign(Error('Web search response invalid'), { code: 'WEB_SEARCH_RESPONSE_INVALID' });
  }
  const retrievedAt = new Date().toISOString();
  return pages.slice(0, 3).flatMap((page) => {
    let url: URL;
    try {
      url = new URL(page.url);
      if (!['https:', 'http:'].includes(url.protocol)) return [];
    } catch {
      return [];
    }
    const title = typeof page.name === 'string' ? page.name.slice(0, 200) : url.hostname;
    const text = typeof page.summary === 'string' ? page.summary : page.snippet;
    if (typeof text !== 'string' || !text.trim()) return [];
    return [
      {
        id: 'web:' + url.href,
        origin: 'web_search',
        classification: 'public_web',
        title,
        url: url.href,
        query,
        siteName: typeof page.siteName === 'string' ? page.siteName.slice(0, 100) : url.hostname,
        asOf: typeof page.datePublished === 'string' ? page.datePublished : retrievedAt,
        retrievedAt,
        text: '链接：' + url.href + '\n发布日期：' + (page.datePublished || '未提供') + '\n' + text.slice(0, 1800),
      },
    ];
  });
}
