import assert from 'node:assert/strict';
import { readConfig } from '@nexus/config/env.mjs';
import { createSlowBrain } from '@nexus/dialogue/slow-brain.mjs';

const config = readConfig();
assert.ok(config.BOCHA_API_KEY, 'BOCHA_API_KEY is required');
const slow = createSlowBrain({
  key: config.MEETING_MODEL_API_KEY,
  base: config.MEETING_MODEL_BASE_URL,
  model: config.NEXUS_SLOW_MODEL,
  webSearch: { apiKey: config.BOCHA_API_KEY },
});
const started = Date.now();
const result = await slow({
  question: '企业 AI Agent 上线前，应如何验证可靠性和业务价值？',
  initialAnswerPending: true,
  signal: AbortSignal.timeout(90000),
});
const search = result.webSearch;
console.log(
  JSON.stringify(
    {
      status: search.status,
      queries: search.queries,
      results: search.sources.length,
      failures: search.failures,
      searchMs: search.endedAt - search.startedAt,
      totalMs: Date.now() - started,
      answerProduced: Boolean(result.speech || result.chat),
    },
    null,
    2,
  ),
);
assert.equal(search.status, 'complete');
assert.equal(search.queries.length, 3);
assert.ok(search.sources.length > 0);
assert.ok(result.speech || result.chat);
