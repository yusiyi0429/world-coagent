import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorldReader } from '../packages/session/src/world.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';
import { getCompanyContext, listObjects } from '../packages/world/src/read.ts';
import { AfterMeetingQueue } from '../after-meeting/queue.mjs';
import { createWorldSourceReturn } from '../after-meeting/world-source-return.mjs';

const origin = 'https://world.test';
const ids = {
  object: '30000000-0000-4000-8000-000000000001',
  scope: '30000000-0000-4000-8000-000000000002',
  person: '30000000-0000-4000-8000-000000000003',
  selection: '30000000-0000-4000-8000-000000000004',
  import: '30000000-0000-4000-8000-000000000005',
};
const binding = { scope_id: ids.scope, principal_id: ids.person };

const readClient = (transport) => createWorldClient({ token: 'read-secret', origin, transport });
const reader = (transport) => new WorldReader({ client: readClient(transport) });
const writer = ({ queue, tokenFile }, transport) =>
  createWorldSourceReturn({
    queue,
    tokenFile,
    binding,
    sourceId: 'doc-one',
    client: createWorldClient({ origin, transport }),
  });

function recorder(reply) {
  const calls = [];
  const transport = async (url, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    const { signal, ...rest } = init;
    calls.push({ url, ...rest });
    return reply(new URL(url).pathname, init);
  };
  return { calls, transport };
}

const companyPack = {
  interface_version: 'tkos.world-company-context/0.1',
  scope: { scope_id: ids.scope },
  retrieval: { scanned_headers: 0, next_cursor: null },
  gaps: [],
  context_pack: { markdown: '', materials: [] },
};

test('world reads send the same method, URL, headers and body on the wire', async () => {
  const { calls, transport } = recorder((path) => {
    if (path.endsWith('/context')) return Response.json({ data: { context_pack: { markdown: '上下文' } } });
    if (path.endsWith('/company-context')) return Response.json(companyPack);
    return Response.json({ data: { items: [] } });
  });
  const world = reader(transport);
  await listObjects(world.client, { type: 'Task', limit: 100 });
  await world.object(ids.object);
  await world.events(ids.object);
  await world.context(ids.object, '进展如何');
  await getCompanyContext(world.client, { question: '公司进展', object_limit: 100 });
  const auth = { Authorization: 'Bearer read-secret' };
  const json = { ...auth, 'Content-Type': 'application/json' };
  assert.deepEqual(calls, [
    { url: origin + '/v1/world/objects?type=Task&limit=100', method: 'GET', redirect: 'error', headers: auth },
    { url: origin + '/v1/world/objects/' + ids.object, method: 'GET', redirect: 'error', headers: auth },
    { url: origin + '/v1/world/objects/' + ids.object + '/events', method: 'GET', redirect: 'error', headers: auth },
    {
      url: origin + '/v1/world/objects/' + ids.object + '/context',
      method: 'POST',
      redirect: 'error',
      headers: json,
      body: JSON.stringify({
        question: '进展如何',
        budget: { max_chars: 12000, max_events_per_object: 3 },
        recent_days: 30,
      }),
    },
    {
      url: origin + '/v1/world/company-context',
      method: 'POST',
      redirect: 'error',
      headers: json,
      body: JSON.stringify({ question: '公司进展', object_limit: 100 }),
    },
  ]);
});

test('world read failures keep their codes and statuses', async () => {
  const world = reader(async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/context')) return new Response('', { status: 500 });
    if (path.endsWith('/company-context')) return new Response('', { status: 404 });
    return new Response('', { status: 403 });
  });
  await assert.rejects(world.object(ids.object), { code: 'WORLD_HTTP_403', status: 403 });
  await assert.rejects(world.context(ids.object, '问题'), { code: 'WORLD_CONTEXT_HTTP_500' });
  await assert.rejects(getCompanyContext(world.client, { question: '问题' }), {
    code: 'WORLD_COMPANY_CONTEXT_HTTP_404',
    status: 404,
  });
  const unconfigured = createWorldClient({ origin, transport: async () => assert.fail('no request without a token') });
  await assert.rejects(new WorldReader({ client: unconfigured }).object(ids.object), {
    code: 'WORLD_CREDENTIAL_MISSING',
  });
  await assert.rejects(getCompanyContext(unconfigured, { question: '问题' }), { code: 'WORLD_CREDENTIAL_MISSING' });
});

async function sourceFixture(run) {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-world-wire-'));
  const tokenFile = join(directory, 'service.token');
  await writeFile(tokenFile, 'source-secret\n', { mode: 0o600 });
  const queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  try {
    await run({ queue, tokenFile });
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const meta = {
  binding,
  grant: { selection_id: ids.selection, selection_version: 1 },
  selection: { choice: { source: { source_id: 'doc-one' }, version_scope: 'selected_snapshot' } },
  write_available: true,
};
const increment = (itemVersion) => ({
  selection_version: 1,
  increment: { source_id: 'doc-one', items: [{ item_id: 'conclusion-one', item_version: itemVersion }] },
});
const row = (status, sourceVersion) => ({
  import_id: ids.import,
  binding,
  source_item_id: 'conclusion-one',
  source_version: sourceVersion,
  version: 4,
  status,
});

test('world source return sends the same method, URL, headers and body on the wire', async () =>
  sourceFixture(async (context) => {
    let current = row('event_recorded', 'v1');
    const { calls, transport } = recorder((path) => {
      if (path.endsWith('/connection')) return Response.json(meta);
      if (path.endsWith('/result')) return Response.json({ import: current, source_authorization_current: true });
      if (path.endsWith('/retry')) current = { ...current, status: 'completed' };
      if (path.endsWith('/correct')) current = row('completed', 'v2');
      return Response.json({ imports: [current] });
    });
    await writer(context, transport).submit(increment('v1'));
    await writer(context, transport).submit(increment('v1'));
    await writer(context, transport).correct(ids.import, increment('v2'));
    const base = origin + '/v1/world-service/sources';
    const auth = { Authorization: 'Bearer source-secret' };
    const post = { ...auth, 'Content-Type': 'application/json', 'If-World-Source-Selection': ids.selection + '@1' };
    const get = (path) => ({ url: base + path, method: 'GET', redirect: 'error', headers: auth });
    const result = get('/imports/' + ids.import + '/result');
    assert.deepEqual(calls, [
      get('/connection'),
      {
        url: base + '/imports',
        method: 'POST',
        redirect: 'error',
        headers: post,
        body: JSON.stringify(increment('v1')),
      },
      result,
      get('/connection'),
      result,
      {
        url: base + '/imports/' + ids.import + '/retry',
        method: 'POST',
        redirect: 'error',
        headers: post,
        body: JSON.stringify({ expected_version: 4 }),
      },
      result,
      get('/connection'),
      {
        url: base + '/imports/' + ids.import + '/correct',
        method: 'POST',
        redirect: 'error',
        headers: post,
        body: JSON.stringify(increment('v2')),
      },
      result,
    ]);
  }));

test('world source return failures keep their codes', async () =>
  sourceFixture(async (context) => {
    const outcome = async (reply) => {
      const submitted = await writer(context, async (url) => {
        if (new URL(url).pathname.endsWith('/connection')) return reply();
        assert.fail('nothing is posted after a failed connection');
      }).submit(increment('v1'));
      return { status: submitted.status, code: submitted.code };
    };
    assert.deepEqual(
      await outcome(() => Response.json({ error: { code: 'SOURCE_SERVICE_RESTRICTED' } }, { status: 403 })),
      {
        status: 'blocked',
        code: 'SOURCE_SERVICE_RESTRICTED',
      },
    );
    assert.deepEqual(await outcome(() => Response.json({ error: { code: 'not a code' } }, { status: 422 })), {
      status: 'needs_review',
      code: 'WORLD_RETURN_HTTP_FAILED',
    });
    assert.deepEqual(await outcome(() => new Response('not json')), {
      status: 'needs_reconciliation',
      code: 'WORLD_RETURN_RESPONSE_INVALID',
    });
    assert.deepEqual(
      await outcome(() => {
        throw TypeError('socket hang up');
      }),
      { status: 'needs_reconciliation', code: 'WORLD_RETURN_RESPONSE_UNKNOWN' },
    );
  }));

test('an empty source token file blocks the return without a request', async () =>
  sourceFixture(async (context) => {
    await writeFile(context.tokenFile, '\n');
    const submitted = await writer(context, async () => assert.fail('no request without a token')).submit(
      increment('v1'),
    );
    assert.equal(submitted.status, 'blocked');
  }));
