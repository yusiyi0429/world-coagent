import test from 'node:test';
import assert from 'node:assert/strict';
import { WorldReader } from '../packages/session/src/world.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';

test('questions about the previous meeting use the company record and reject changed evidence', async () => {
  const objectId = '10000000-0000-4000-8000-000000000001';
  const scopeId = '10000000-0000-4000-8000-000000000002';
  const calls = [];
  let progress = '飞书会议原话确认接口待验收';
  let supportsCompanyContext = true;
  const reader = new WorldReader({
    includeContext: true,
    client: createWorldClient({
      token: 'synthetic-read-only',
      origin: 'https://world.test',
      transport: async (url, options) => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === '/v1/world/objects') return { ok: true, json: async () => ({ items: [] }) };
        assert.equal(path, '/v1/world/company-context');
        assert.equal(options.method, 'POST');
        if (!supportsCompanyContext) return { ok: false, status: 404 };
        return {
          ok: true,
          json: async () => ({
            interface_version: 'tkos.world-company-context/0.1',
            scope: { scope_id: scopeId },
            retrieval: { scanned_headers: 1, next_cursor: null },
            gaps: [],
            context_pack: {
              markdown: progress,
              materials: [
                {
                  object_id: objectId,
                  ref: objectId + '@2',
                  version: 2,
                  revision_id: 'test-revision',
                  title: '青岚交付',
                  records: { recent_external_events: [progress] },
                },
              ],
            },
          }),
        };
      },
    }),
  });

  assert.deepEqual(await reader.search('今天的任务是什么？'), []);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((path) => path === '/v1/world/objects'));
  calls.length = 0;

  const sources = await reader.search('上一场会议里青岚交付有什么结论？');
  assert.deepEqual(calls, ['/v1/world/company-context']);
  assert.match(sources[0].text, /接口待验收/u);
  assert.equal(await reader.revalidate(sources), true);
  progress = '飞书会议原话更正为尚未提交';
  assert.equal(await reader.revalidate(sources), false);
  supportsCompanyContext = false;
  assert.deepEqual(await reader.search('上次会议讨论了什么？'), []);
});
