import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVisualGen } from '../packages/dialogue/src/slow-brain.mjs';

test('Qwen receives source-backed visuals and returns the requested table', async () => {
  let request;
  const board = { kind: 'table', title: '合成验收', columns: ['周期', '件数'], rows: [['十月', '3']] };
  const run = createVisualGen({
    key: 'fixture',
    base: 'https://example.invalid/v1',
    model: 'aliyun/qwen3.8-flash',
    transport: async (url, options) => {
      request = { path: url.pathname, body: JSON.parse(options.body) };
      return Response.json({ choices: [{ message: { content: JSON.stringify({ board }) } }] });
    },
  });
  const result = await run({
    question: '请做一张表。',
    sources: [{ id: 'fixture', title: '虚构月报', text: '十月有 3 件。' }],
  });
  assert.equal(request.path, '/v1/chat/completions');
  assert.match(request.body.messages[1].content, /虚构月报\n十月有 3 件。/);
  assert.equal(result.board.kind, 'table');
  assert.deepEqual(result.board.rows, board.rows);
});
