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

  assert.deepEqual(await reader.search('今天的任务是什么？'), [], 'company context names no object of the question');
  assert.ok(calls.includes('/v1/world/objects'));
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

test('a question naming an object outside this month falls back to company context, limited to named objects', async () => {
  const taskId = '10000000-0000-4000-8000-000000000011';
  const otherId = '10000000-0000-4000-8000-000000000012';
  const material = (objectId, title, text) => ({
    object_id: objectId,
    ref: objectId + '@3',
    version: 3,
    revision_id: 'test-revision',
    title,
    records: { recent_external_events: [text] },
  });
  let companyContext = 'ok';
  const reader = new WorldReader({
    includeContext: true,
    client: createWorldClient({
      token: 'synthetic-read-only',
      origin: 'https://world.test',
      transport: async (url) => {
        const path = new URL(url).pathname;
        if (path === '/v1/world/objects') return { ok: true, json: async () => ({ items: [] }) };
        if (companyContext === 'down') return { ok: false, status: 500, json: async () => ({}) };
        return {
          ok: true,
          json: async () => ({
            interface_version: 'world-company-context/0.1',
            scope: { scope_id: '10000000-0000-4000-8000-000000000002' },
            retrieval: { scanned_headers: 2, next_cursor: null },
            gaps: [],
            context_pack: {
              markdown: '',
              materials: [
                material(taskId, '青岚接口联调', '上月的联调已完成八成'),
                material(otherId, '年度预算编制', '预算初稿已提交'),
              ],
            },
          }),
        };
      },
    }),
  });

  const sources = await reader.search('青岚接口联调现在进展到哪了？');
  assert.deepEqual([...new Set(sources.map((s) => s.objectId))], [taskId]);
  assert.match(sources[0].text, /完成八成/u);

  companyContext = 'down';
  assert.deepEqual(await reader.search('青岚接口联调现在进展到哪了？'), [], 'a failing fallback keeps the old result');
});
