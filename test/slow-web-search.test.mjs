import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlowBrain } from '@nexus/dialogue/slow-brain.mjs';

const queries = ['企业 Agent 会议应用', '企业 Agent 质量评测', '企业 Agent 持续记忆'];
const textResponse = (text) => ({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
const answer = () =>
  new Response(
    'data: ' +
      JSON.stringify({
        type: 'response.completed',
        response: {
          ...textResponse(
            JSON.stringify({ supplement: true, speech: '建议先验证质量。', chat: '公开资料支持先建立评测。' }),
          ),
          status: 'completed',
        },
      }) +
      '\n\n',
  );
const page = (i) => ({
  code: 200,
  data: {
    webPages: {
      value: [
        {
          name: '公开资料' + i,
          url: 'https://example.org/source/' + i,
          summary: '公开资料' + i + '支持先建立评测。',
          datePublished: '2026-10-30',
        },
      ],
    },
  },
});

test('slow brain plans three phrases, searches concurrently once and synthesizes all results', {
  timeout: 3000,
}, async () => {
  const requests = [];
  const waiting = [];
  let lookupStarted = false;
  let finalInput = '';
  const slow = createSlowBrain({
    key: 'model-test-key',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async (_url, options) => {
      const body = JSON.parse(options.body);
      if (!body.stream) return Response.json(textResponse(JSON.stringify({ queries })));
      finalInput = body.input[0].content;
      return answer();
    },
    webSearch: {
      apiKey: 'search-test-key',
      transport: (_url, options) =>
        new Promise((resolve) => {
          assert.equal(lookupStarted, true);
          const i = requests.length;
          requests.push(JSON.parse(options.body));
          waiting.push(() => resolve(Response.json(page(i))));
          if (requests.length === 3) waiting.forEach((release) => release());
        }),
    },
  });
  const result = await slow({
    question: '企业 Agent 该先验证什么？',
    initialAnswerPending: true,
    onWebLookup: () => {
      lookupStarted = true;
    },
  });
  assert.deepEqual(
    requests.map((r) => r.query),
    queries,
  );
  assert.ok(requests.every((r) => r.summary === true));
  for (let i = 0; i < 3; i++) assert.ok(finalInput.includes('https://example.org/source/' + i));
  assert.match(result.speech, /验证质量/);
  assert.equal(result.webSearch.status, 'complete');
});

test('cancelling before planning makes no external request and reports slow cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async () => {
      assert.fail('cancelled work must not call a provider');
    },
    webSearch: { apiKey: 'test' },
  });
  await assert.rejects(slow({ question: '公开研究', signal: controller.signal }), { code: 'SLOW_CANCELLED' });
});

test('a partial search failure preserves successful sources and exposes the gap without retrying', async () => {
  let input = '';
  let calls = 0;
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async (_url, options) => {
      const body = JSON.parse(options.body);
      if (!body.stream) return Response.json(textResponse(JSON.stringify({ queries })));
      input = body.input[0].content;
      return answer();
    },
    webSearch: {
      apiKey: 'private-test-key',
      transport: async () => {
        calls++;
        return calls === 2
          ? new Response('private-test-key provider diagnostic', { status: 403 })
          : Response.json(page(0));
      },
    },
  });
  const result = await slow({ question: '企业 Agent 的质量如何验证？' });
  assert.equal(calls, 3);
  assert.equal(result.webSearch.status, 'partial');
  assert.equal(result.webSearch.sources.length, 1);
  assert.match(input, /WEB_SEARCH_HTTP_403/);
  assert.match(input, /https:\/\/example.org\/source\/0/);
  assert.equal(JSON.stringify(result).includes('private-test-key'), false);
});

test('answer retry reuses one search round', async () => {
  let plans = 0;
  let searches = 0;
  let answers = 0;
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async (_url, options) => {
      if (!JSON.parse(options.body).stream) {
        plans++;
        return Response.json(textResponse(JSON.stringify({ queries })));
      }
      answers++;
      return answers === 1 ? new Response('', { status: 500 }) : answer();
    },
    webSearch: {
      apiKey: 'test',
      transport: async () => {
        searches++;
        return Response.json(page(searches));
      },
    },
  });
  const result = await slow({ question: '企业 Agent 怎么评测？' });
  assert.equal(result.metrics.attempts, 2);
  assert.equal(plans, 1);
  assert.equal(searches, 3);
});

test('invalid query plans do not send a partial or repeated search round', async () => {
  let searches = 0;
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async (_url, options) =>
      JSON.parse(options.body).stream
        ? answer()
        : Response.json(textResponse(JSON.stringify({ queries: ['同一个词', '同一个词', '另一个词'] }))),
    webSearch: {
      apiKey: 'test',
      transport: async () => {
        searches++;
        return Response.json(page(0));
      },
    },
  });
  const result = await slow({ question: '公开研究' });
  assert.equal(searches, 0);
  assert.equal(result.webSearch.status, 'failed');
  assert.equal(result.webSearch.failures[0].code, 'SEARCH_PLAN_INVALID');
});

test('cancelling during parallel search aborts all requests and skips answer generation', async () => {
  const controller = new AbortController();
  let searches = 0;
  let cancelled = 0;
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async (_url, options) => {
      assert.equal(JSON.parse(options.body).stream, false);
      return Response.json(textResponse(JSON.stringify({ queries })));
    },
    webSearch: {
      apiKey: 'test',
      transport: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              cancelled++;
              reject(signal.reason);
            },
            { once: true },
          );
          if (++searches === 3) controller.abort();
        }),
    },
  });
  await assert.rejects(slow({ question: '公开研究', signal: controller.signal }), { code: 'SLOW_CANCELLED' });
  assert.equal(cancelled, 3);
});

test('Claude planning uses its own protocol and synthesis retains the full provided company source', async () => {
  let finalInput = '';
  const progress = '开头。' + '背景段落。'.repeat(500) + '末尾事实：外部持续使用效果尚待验证。';
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/openai/v1',
    model: 'claude-test',
    transport: async (url, options) => {
      assert.match(String(url), /anthropic\/v1\/messages$/);
      const body = JSON.parse(options.body);
      if (!body.stream) return Response.json({ content: [{ type: 'text', text: JSON.stringify({ queries }) }] });
      finalInput = body.messages[0].content;
      return new Response(
        'data: ' +
          JSON.stringify({
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: JSON.stringify({ supplement: true, speech: '外部效果仍待验证。' }) },
          }) +
          '\n\n' +
          'data: ' +
          JSON.stringify({ type: 'message_stop' }) +
          '\n\n',
      );
    },
    webSearch: { apiKey: 'test', transport: async () => Response.json(page(0)) },
  });
  const result = await slow({
    question: '公司外部效果如何？',
    sources: [
      {
        id: 'company-progress:1',
        title: '人工提供进展',
        origin: 'curated_company_progress',
        asOf: '2026-10-31',
        text: progress,
      },
    ],
  });
  assert.equal(result.supplement, true);
  assert.match(finalInput, /末尾事实：外部持续使用效果尚待验证/);
  assert.match(finalInput, /人工提供公司进展/);
  assert.equal(finalInput.includes('本次没有取到任何公司本体资料'), false);
});

test('missing Bocha credentials preserve the existing single answer call', async () => {
  let calls = 0;
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async (_url, options) => {
      calls++;
      assert.equal(JSON.parse(options.body).stream, true);
      return answer();
    },
  });
  const result = await slow({ question: '说明已有资料。' });
  assert.equal(calls, 1);
  assert.equal(result.webSearch, undefined);
});

test('all search failures are reported and answering can still use the supplied meeting evidence', async () => {
  let input = '';
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'test-model',
    transport: async (_url, options) => {
      const body = JSON.parse(options.body);
      if (!body.stream) return Response.json(textResponse(JSON.stringify({ queries })));
      input = body.input[0].content;
      return answer();
    },
    webSearch: { apiKey: 'test', transport: async () => new Response('', { status: 429 }) },
  });
  const result = await slow({ question: '现在有哪些依据？', transcript: '本场人类发言：先建立评测。' });
  assert.equal(result.webSearch.status, 'failed');
  assert.equal(result.webSearch.failures.length, 3);
  assert.match(input, /本场人类发言：先建立评测/);
  assert.match(input, /不能说已查证/);
});

test('Claude request carries delivered dialogue separately from sources', async () => {
  let prompt;
  const slow = createSlowBrain({
    key: 'fixture',
    base: 'https://model.example/openai/v1',
    model: 'claude-test',
    transport: async (_url, { body }) => {
      prompt = JSON.parse(body).messages[0].content;
      return new Response(
        'data: ' +
          JSON.stringify({
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: JSON.stringify({ supplement: true, speech: '第二项是复盘。' }) },
          }) +
          '\n\n' +
          'data: ' +
          JSON.stringify({ type: 'message_stop' }) +
          '\n\n',
      );
    },
  });
  await slow({ question: '第二项是什么？', deliveryHistory: '问：刚才哪两件事？\n已播：第一项交付，第二项复盘。' });
  assert.match(
    prompt,
    /【本场已播出的问答】.*不作为公司事实的新证据）\n问：刚才哪两件事？\n已播：第一项交付，第二项复盘。/,
  );
  assert.match(prompt, /【本次问题】\n第二项是什么？/);
});

test('a temporary failure on the planning model retries through the backup before searching', async () => {
  const planning = [];
  let searched = 0;
  const slow = createSlowBrain({
    key: 'test',
    base: 'https://model.example/v1',
    model: 'primary',
    fallbackModel: 'backup',
    transport: async (_url, { body }) => {
      const request = JSON.parse(body);
      if (request.stream) return answer();
      planning.push(request.model);
      if (request.model === 'primary') return new Response('', { status: 503 });
      return Response.json(textResponse(JSON.stringify({ queries })));
    },
    webSearch: { apiKey: 'test', transport: async () => Response.json(page(++searched)) },
  });
  const result = await slow({ question: '请联网查企业 Agent 的公开资料' });
  assert.deepEqual(planning, ['primary', 'backup']);
  assert.equal(searched, 3);
  assert.equal(result.webSearch.status, 'complete');
});
