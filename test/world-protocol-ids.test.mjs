import test from 'node:test';
import assert from 'node:assert/strict';
import { WorldReader } from '../packages/session/src/world.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';
import { getCompanyContext } from '../packages/world/src/read.ts';
import { createMeetingObjectReader } from '../after-meeting/object-association.mjs';

const objectId = '50000000-0000-4000-8000-000000000001';
const scopeId = '50000000-0000-4000-8000-000000000002';
const client = (reply) =>
  createWorldClient({ origin: 'https://world.test', token: 't', transport: async (url) => reply(url) });
const object = (contractVersion) => ({
  business: {
    object_id: objectId,
    object_type: 'Task',
    version: 2,
    revision_id: 'r2',
    title: '接口联调',
    blocks: [{ id: 'summary', text: '接口联调进行中' }],
  },
  protocol: { contract_version: contractVersion },
});

for (const interfaceVersion of ['tkos.world-company-context/0.1', 'world-company-context/0.1'])
  test('company context is read under the protocol id ' + interfaceVersion, async () => {
    const world = client(() =>
      Response.json({
        interface_version: interfaceVersion,
        scope: { scope_id: scopeId },
        retrieval: { scanned_headers: 0, next_cursor: null },
        gaps: [],
        context_pack: { markdown: '', materials: [] },
      }),
    );
    const pack = await getCompanyContext(world, { question: '公司进展' });
    assert.equal(pack.scope.scope_id, scopeId);
  });

for (const contractVersion of ['tkos.world/0.3', 'world/0.3', 'world/0.2'])
  test('search and meeting object binding read objects under contract ' + contractVersion, async () => {
    const world = client((url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/v1/world/objects')
        return Response.json({
          items:
            searchParams.get('type') === 'Task'
              ? [{ object_id: objectId, object_type: 'Task', version: 2, revision_id: 'r2', title: '接口联调' }]
              : [],
        });
      if (pathname.endsWith('/events')) return Response.json({ events: [] });
      return Response.json(object(contractVersion));
    });
    const sources = await new WorldReader({ client: world }).search('接口联调的任务');
    assert.ok(sources.some((source) => source.objectId === objectId && source.contractVersion === contractVersion));

    const read = createMeetingObjectReader({
      getHead: async () => object(contractVersion),
      bindings: async () => [
        { objectId, sourceId: 'doc', sourceVersion: 'v1', sourceHash: 'h', quote: '见 ' + objectId },
      ],
    });
    const { candidates, review } = await read({ meeting: { id: 'm' } });
    assert.deepEqual(review, []);
    assert.equal(candidates[0].contractVersion, contractVersion);
  });
