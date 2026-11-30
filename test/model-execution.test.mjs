import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlowBrain } from '../packages/dialogue/src/slow-brain.mjs';

const payload = JSON.stringify({ supplement: true, speech: '合成回答', chat: '' });
const answer = () =>
  new Response(
    'data: ' +
      JSON.stringify({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: payload }] }],
          usage: { input_tokens: 17, output_tokens: 9 },
        },
      }) +
      '\n\n',
  );

test('each actual retry has its own immutable request, response and correlation', async () => {
  const sent = [];
  const records = [];
  const slow = createSlowBrain({
    key: 'do-not-record-key',
    base: 'https://synthetic.invalid/v1',
    model: 'primary',
    fallbackModel: 'backup',
    transport: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return sent.length === 1 ? new Response('private provider diagnostic', { status: 500 }) : answer();
    },
  });
  const result = await slow({
    question: '合成问题',
    sources: [{ id: 'synthetic@7', version: 7, text: '合成证据' }],
    executionContext: { meetingId: 'synthetic-meeting', contextId: 'synthetic-context', turnId: 'synthetic-turn' },
    onExecution: (record) => records.push(record),
  });
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record) => record.request),
    sent,
  );
  assert.deepEqual(
    records.map((record) => record.status),
    ['failed', 'succeeded'],
  );
  assert.notEqual(records[0].callId, records[1].callId);
  assert.equal(records[1].parentCallId, records[0].callId);
  assert.equal(records[0].response.status, 500);
  assert.equal(records[1].response.events[0].response.usage.input_tokens, 17);
  assert.equal(records[0].context.turnId, 'synthetic-turn');
  assert.equal(records[0].sources[0].version, 7);
  assert.equal(result.trace.executions.length, 2);
  assert.doesNotMatch(JSON.stringify(records), /do-not-record-key|private provider diagnostic/);
  assert.equal(records[0].request.model, 'primary');
  assert.equal(records[1].request.model, 'backup');
});

test('revocation just before a hedge prevents the backup send without an uncaught timer error', {
  timeout: 1000,
}, async () => {
  let allowed = true;
  let calls = 0;
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'primary',
    fallbackModel: 'backup',
    hedgeMs: 1,
    hedgeTotalMs: 0,
    stallMs: 25,
    thinkingStallMs: 25,
    transport: async (_url, { signal }) => {
      calls++;
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    },
  });
  await assert.rejects(
    slow({
      question: '合成问题',
      hedge: true,
      validateInput: () => allowed,
      onHedge: () => {
        allowed = false;
      },
    }),
    (error) => error.errors?.some((channel) => channel.code === 'SLOW_CONTEXT_CHANGED'),
  );
  assert.equal(calls, 1);
});

test('a response evidence filter failure is visible without failing or retrying the answer', async () => {
  let calls = 0;
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'primary',
    redact: (text) => {
      if (text === 'synthetic-filter-failure') throw Error('synthetic');
      return text;
    },
    transport: async () => {
      calls++;
      return new Response(
        'data: ' +
          JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              metadata: 'synthetic-filter-failure',
              output: [{ type: 'message', content: [{ type: 'output_text', text: payload }] }],
            },
          }) +
          '\n\n',
      );
    },
  });
  const result = await slow({ question: '合成问题' });
  assert.equal(result.speech, '合成回答');
  assert.equal(calls, 1);
  assert.equal(result.trace.captureStats.captureFailures, 1);
  assert.equal(result.trace.executions[0].omissions[0].reason, 'redaction_failed');
  assert.doesNotMatch(JSON.stringify(result.trace.executions), /synthetic-filter-failure/);
});

test('tracing consumer failure cannot turn a successful answer into a retry', async () => {
  let calls = 0;
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'primary',
    transport: async () => {
      calls++;
      return answer();
    },
  });
  const result = await slow({
    question: '合成问题',
    onExecution: () => {
      throw Error('consumer failed');
    },
  });
  assert.equal(result.speech, '合成回答');
  assert.equal(calls, 1);
  assert.equal(result.trace.executions.length, 1);
  assert.equal(result.trace.captureStats.consumerFailures, 1);
});
