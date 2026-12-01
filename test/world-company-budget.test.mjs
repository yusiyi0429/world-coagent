import test from 'node:test';
import assert from 'node:assert/strict';
import { WorldReader } from '../packages/session/src/world.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';
import { buildStandingBrief } from '../packages/knowledge/src/standing-brief.ts';

const now = Date.parse('2026-12-01T08:00:00Z');
const scopeId = '20000000-0000-4000-8000-000000000001';
const taskId = '20000000-0000-4000-8000-000000000002';
const otherId = '20000000-0000-4000-8000-000000000003';
const idOf = (n) => '20000000-0000-4000-8000-0000000001' + String(n).padStart(2, '0');
const at = (hoursAgo) => new Date(now - hoursAgo * 3600000).toISOString();
const recorded = (text, occurredAt) => ({
  event_id: '30000000-0000-4000-8000-' + String(Date.parse(occurredAt)).padStart(12, '0').slice(-12),
  kind: 'event.recorded',
  occurred_at: occurredAt,
  readable_text: '事实：' + text,
  content: { text: JSON.stringify({ classification: 'fact', value: text }) },
  withdrawn_by: [],
  corrected_by: [],
});

function fakeWorld({ omitted, titles }) {
  const state = { calls: [], events: new Map() };
  const object = (id) => ({
    business: {
      object_id: id,
      object_type: 'Task',
      version: 2,
      revision_id: 'revision-' + id.slice(-2),
      title: titles[id] ?? 'Task ' + id.slice(-2),
      blocks: [{ id: 'definition', text: '合成 Task' }],
    },
    identity: { responsible: { principals: [{ display_name: 'E&O 执行者' }] } },
    protocol: { contract_version: 'world/0.3' },
    records: {
      lifecycle: { display_name: '进行中' },
      latest_state: {
        object_id: idOf(99),
        version: 1,
        blocks: [{ id: 'current_state', text: '很长的累积状态'.repeat(9000) }],
      },
    },
  });
  const json = (body) => ({ ok: true, json: async () => body });
  state.client = createWorldClient({
    token: 'synthetic-read-only',
    origin: 'https://world.test',
    transport: async (url) => {
      const path = new URL(url).pathname;
      state.calls.push(path);
      if (path === '/v1/world/objects') return json({ items: [] });
      if (path === '/v1/world/company-context')
        return json({
          interface_version: 'world-company-context/0.1',
          observed_at: new Date(now).toISOString(),
          scope: { scope_id: scopeId },
          retrieval: { scanned_headers: 2 + omitted.length, next_cursor: null },
          gaps: [
            { reason: 'character_budget', omitted_refs: omitted.map((id) => id + '@2'), retrieve: 'world_get_context' },
          ],
          context_pack: {
            markdown: '# 公司会议取材',
            materials: [
              {
                object_id: otherId,
                ref: otherId + '@1',
                version: 1,
                revision_id: 'revision-other',
                title: '年度预算编制',
                events: [recorded('预算初稿已提交', at(30))],
              },
            ],
          },
        });
      const [, id, tail] = path.match(/^\/v1\/world\/objects\/([a-f0-9-]{36})(\/events)?$/) || [];
      if (id && tail) return json({ object_id: id, since: null, events: state.events.get(id) ?? [] });
      if (id) return json({ data: object(id) });
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
  return state;
}

test('an object the company pack leaves out for size reaches the brief with its latest fact and revalidates', async () => {
  const world = fakeWorld({ omitted: [taskId], titles: { [taskId]: '结算体系联调' } });
  const fact = '结算体系联调已经完成第一轮联调，记录号42。';
  world.events.set(taskId, [
    recorded('结算体系联调已在四十天前立项', at(24 * 40)),
    recorded('结算体系联调的接口文档已评审', at(5)),
    { event_id: '30000000-0000-4000-8000-000000000009', kind: 'state.refreshed', occurred_at: at(2) },
    recorded(fact, at(2)),
  ]);
  const reader = new WorldReader({ client: world.client, includeContext: true, clock: () => now });

  const brief = await buildStandingBrief({ world: reader, topic: '结算体系联调最新进展如何？', clock: () => now });

  assert.ok(brief.text.includes(fact), brief.text);
  const source = brief.companyContext.find((s) => s.objectId === taskId);
  assert.ok(source?.text.includes(fact));
  assert.equal(await reader.revalidate(brief.companyContext), true);

  const retrieved = (await reader.companySources('结算体系联调最新进展如何？')).find((s) => s.objectId === taskId);
  assert.ok(retrieved.text.length < 20000, 'the source leaves out the accumulated snapshot');
  assert.doesNotMatch(retrieved.text, /四十天前立项/u, 'events outside the company window stay out');

  world.events.set(taskId, [...world.events.get(taskId), recorded('结算体系联调第二轮联调延期', at(1))]);
  assert.equal(await reader.revalidate(brief.companyContext), false, 'a newer fact invalidates the read');
});

test('only the first three objects the company pack leaves out for size are read', async () => {
  const omitted = [1, 2, 3, 4, 5].map(idOf);
  const world = fakeWorld({ omitted, titles: {} });
  for (const id of omitted) world.events.set(id, [recorded('Task ' + id.slice(-2) + ' 有新进展', at(3))]);
  const reader = new WorldReader({ client: world.client, includeContext: true, clock: () => now });

  const sources = await reader.companySources('公司整体进展');

  const read = new Set(world.calls.filter((p) => /^\/v1\/world\/objects\/./u.test(p)).map((p) => p.split('/')[4]));
  assert.deepEqual([...read], omitted.slice(0, 3));
  assert.deepEqual(sources.map((s) => s.objectId).sort(), [otherId, ...omitted.slice(0, 3)].sort());
  assert.match(sources[0].coverageNote, /篇幅/u);
});
