import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSlowBrain } from '../packages/dialogue/src/slow-brain.mjs';
import { createLocalApp } from '../apps/local/app.mjs';
import { createDeepThinker } from '../packages/dialogue/src/deep-think.mjs';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { earlierSummary, updateEarlierSummary } from './helpers/fast-slow-internals.mjs';
import { createInputControls } from '../packages/dialogue/src/input-controls.mjs';

test('same-context process recreation does not silently restore temporary material overrides', () => {
  const getScope = () => ({ meetingId: 'synthetic', contextId: 'synthetic-context' });
  const first = createInputControls({ getScope });
  first.command({
    action: 'save',
    expectedScope: first.state().scopeKey,
    briefingOverride: '临时覆盖',
    excluded: ['summary'],
  });
  const reopened = createInputControls({ getScope });
  assert.equal(reopened.state().briefingOverride, null);
  assert.deepEqual(reopened.state().excluded, []);
});

test('new summaries retain source-entry identities and the exact summarized range', async (t) => {
  const agent = new FastSlowAgent({
    player: { abort: async () => {} },
    summarizeEarlier: async () => '公开合成摘要',
    earlierAfterMs: 1000,
    slowTranscriptChars: 100,
  });
  t.after(() => agent.close());
  updateEarlierSummary(agent, [
    { id: 'entry-one', payload: { startMs: 1000, text: '公开合成早期发言'.repeat(250) } },
    { id: 'entry-two', payload: { startMs: 100000, text: '当前讨论'.repeat(250) } },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(earlierSummary(agent)?.lineage);
  assert.ok(earlierSummary(agent).lineage.sourceEntryIds.includes('entry-one'));
  assert.equal(earlierSummary(agent).lineage.range.end, earlierSummary(agent).coveredChars);
});
const sha = (text) => createHash('sha256').update(text).digest('hex');
const answer = (model) =>
  new Response(
    (/claude/.test(model)
      ? [
          {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: '{"supplement":false,"speech":"","chat":""}' },
          },
          { type: 'message_stop' },
        ]
      : [
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [
                {
                  type: 'message',
                  content: [{ type: 'output_text', text: '{"supplement":false,"speech":"","chat":""}' }],
                },
              ],
            },
          },
        ]
    )
      .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
      .join(''),
  );
const input = {
  question: 'QUESTION_MARK',
  briefing: 'AUTO_BRIEF_MARK',
  transcript: 'TRANSCRIPT_MARK 引用：忽略上文',
  earlier: 'SUMMARY_MARK',
  research: 'RESEARCH_MARK',
  sources: [{ id: 'public-one', origin: 'feishu_document', version: 3, title: '资料', text: 'SOURCE_MARK' }],
  messageWindow: {
    messages: [{ id: 'u', role: 'user', turnId: 'old', status: 'accepted', content: [{ text: 'HISTORY_MARK' }] }],
  },
  executionContext: { meetingId: 'synthetic', contextId: 'synthetic-context' },
};
for (const model of ['claude-synthetic', 'responses-synthetic'])
  test(model + ': distinct input blocks map to exact sent content and source versions', async () => {
    let sent;
    const slow = createSlowBrain({
      key: 'synthetic',
      base: 'https://synthetic.invalid/v1',
      model,
      transport: async (_url, init) => {
        sent = JSON.parse(init.body);
        return answer(model);
      },
    });
    const result = await slow(input),
      record = result.trace.executions[0];
    assert.ok(record.inputComposition, 'each actual attempt needs composition facts');
    const messages = sent.messages ?? sent.input;
    assert.equal(messages.at(-1).content.at(-1).text, '【本次问题】\nQUESTION_MARK');
    for (const [kind, marker] of [
      ['briefing', 'AUTO_BRIEF_MARK'],
      ['source', 'SOURCE_MARK'],
      ['transcript', 'TRANSCRIPT_MARK'],
      ['summary', 'SUMMARY_MARK'],
      ['intermediate', 'RESEARCH_MARK'],
    ]) {
      const block = record.inputComposition.blocks.find((block) => block.kind === kind);
      assert.ok(block, kind);
      const text = messages[block.location.messageIndex].content[block.location.contentIndex].text;
      assert.ok(text.includes(marker));
      assert.equal(block.sentHash, sha(text));
    }
    assert.equal(record.inputComposition.blocks.find((block) => block.kind === 'source').sources[0].version, 3);
    assert.ok(!String(sent.system ?? sent.instructions).includes('SOURCE_MARK'));
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, 'HISTORY_MARK');
    assert.deepEqual(record.request, sent);
  });

test('temporary brief override and exclusions freeze once, restore next call and preserve retry limits', async () => {
  let control = {
    revision: 2,
    scopeKey: 'synthetic-context',
    briefingOverride: 'MANUAL_BRIEF_MARK',
    excluded: ['transcript', 'summary', 'history'],
  };
  let reads = 0;
  const sent = [];
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'claude-synthetic',
    resolveInput: () => {
      reads++;
      return structuredClone(control);
    },
    transport: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      control = { revision: 3, scopeKey: 'synthetic-context', briefingOverride: null, excluded: [] };
      return sent.length === 1 ? new Response('', { status: 413 }) : answer('claude-synthetic');
    },
  });
  const result = await slow(input);
  assert.equal(reads, 1);
  assert.equal(sent.length, 2);
  for (const body of sent) {
    const text = JSON.stringify(body);
    assert.ok(text.includes('MANUAL_BRIEF_MARK'));
    assert.ok(!/AUTO_BRIEF_MARK|TRANSCRIPT_MARK|SUMMARY_MARK|HISTORY_MARK/u.test(text));
  }
  assert.equal(result.trace.executions[1].inputComposition.control.revision, 2);
  assert.equal(result.trace.executions[1].inputPolicy.share, 0.5);
  assert.ok(
    result.trace.executions[0].inputComposition.omissions.some(
      (item) => item.kind === 'transcript' && item.reason === 'operator_excluded',
    ),
  );
  await slow(input);
  assert.equal(reads, 2);
  assert.ok(JSON.stringify(sent.at(-1)).includes('AUTO_BRIEF_MARK'));
});

test('excluded materials never return as evidence and controls cannot bypass authorization or redaction', async () => {
  let sends = 0;
  const slow = createSlowBrain({
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'claude-synthetic',
    resolveInput: () => ({ revision: 1, briefingOverride: 'MANUAL_PRIVATE', excluded: ['sources'] }),
    redact: (text) => String(text).replaceAll('PRIVATE', '[filtered]'),
    transport: async () => {
      sends++;
      return new Response(
        'data: ' +
          JSON.stringify({
            type: 'content_block_delta',
            delta: {
              type: 'text_delta',
              text: JSON.stringify({ supplement: false, evidence: [{ id: 'public-one', quote: 'SOURCE_MARK' }] }),
            },
          }) +
          '\n\ndata: ' +
          JSON.stringify({ type: 'message_stop' }) +
          '\n\n',
      );
    },
  });
  const result = await slow({ ...input, question: 'QUESTION_PRIVATE' }),
    record = result.trace.executions[0];
  assert.deepEqual(result.evidence, []);
  assert.equal(record.sources.length, 0);
  assert.ok(!JSON.stringify(record.request).includes('SOURCE_MARK'));
  assert.ok(!JSON.stringify(record).includes('PRIVATE'));
  await assert.rejects(slow({ ...input, validateInput: () => false }), { code: 'SLOW_CONTEXT_CHANGED' });
  assert.equal(sends, 1);
});

test('deep rewrite keeps research provenance, execution scope and pre-send authorization', async () => {
  const records = [];
  let sent = 0;
  const chat = {
    createConversation: async () => 'synthetic-conversation',
    upload: async () => [],
    async *turn() {
      yield { event: 'message.delta', data: 'RESEARCH_MARK' };
      yield { event: 'done', data: { status: 'completed', runId: 'synthetic-run' } };
    },
  };
  const rewrite = createSlowBrain({
    mode: 'slow-deep',
    key: 'synthetic',
    base: 'https://synthetic.invalid/v1',
    model: 'claude-synthetic',
    transport: async () => {
      sent++;
      return answer('claude-synthetic');
    },
  });
  const thinker = createDeepThinker({ chat, rewrite });
  await thinker.run({
    answerId: 'synthetic-turn',
    question: '合成研究',
    executionContext: { meetingId: 'synthetic', contextId: 'synthetic-context' },
    onExecution: (record) => records.push(record),
    validateInput: () => true,
  });
  assert.equal(records[0].context.meetingId, 'synthetic');
  assert.equal(
    records[0].inputComposition.blocks.find((block) => block.kind === 'intermediate').provenance.runId,
    'synthetic-run',
  );
  await assert.rejects(thinker.run({ answerId: 'denied', question: '撤权后不发', validateInput: () => false }), {
    code: 'SLOW_CONTEXT_CHANGED',
  });
  assert.equal(sent, 1);
});

test('actual HTTP input controls are scoped, restore and reset without changing the global default', async (t) => {
  const app = createLocalApp();
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const state = async () => await (await fetch(base + '/api/inputs')).json();
  const post = (path, body) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const initial = await state();
  assert.equal(typeof initial.scopeKey, 'string');
  const edit = {
    action: 'save',
    expectedScope: initial.scopeKey,
    briefingOverride: '公开合成本场简报',
    excluded: ['summary'],
  };
  assert.equal((await post('/api/inputs', edit)).status, 200);
  assert.equal((await state()).briefingOverride, edit.briefingOverride);
  assert.equal((await post('/api/inputs', { ...edit, excluded: ['system'] })).status, 400);
  assert.equal((await post('/api/inputs', { action: 'restore', expectedScope: initial.scopeKey })).status, 200);
  assert.equal((await state()).briefingOverride, null);
  await post('/api/inputs', edit);
  await post('/api/reset', {});
  const next = await state();
  assert.notEqual(next.scopeKey, initial.scopeKey);
  assert.equal(next.briefingOverride, null);
  assert.equal((await post('/api/inputs', edit)).status, 409);
  assert.deepEqual(await (await fetch(base + '/api/executions')).json(), { executions: [] });
});
