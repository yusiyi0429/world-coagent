import test from 'node:test';
import assert from 'node:assert/strict';
import { worldOrigin } from '../packages/config/src/env.mjs';
import { WorldReader } from '../packages/session/src/world.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';

test('the world address comes from MEETING_WORLD_URL and is reduced to its origin', () => {
  assert.equal(worldOrigin({}), null);
  assert.equal(worldOrigin({ MEETING_WORLD_URL: '  ' }), null);
  assert.equal(worldOrigin({ MEETING_WORLD_URL: 'https://world.test/' }), 'https://world.test');
  assert.equal(worldOrigin({ MEETING_WORLD_URL: 'https://world.test:8443' }), 'https://world.test:8443');
  assert.equal(
    worldOrigin({ MEETING_WORLD_URL: 'http://localhost:8080' }),
    'http://localhost:8080',
    'the local acceptance stack is plain http',
  );
  assert.equal(worldOrigin({ MEETING_WORLD_URL: 'http://127.0.0.1:8080' }), 'http://127.0.0.1:8080');
  for (const bad of [
    'world.test',
    'http://world.test',
    'https://world.test/v1',
    'https://u:p@world.test',
    'https://world.test?x=1',
    'https://<REPLACE_ME>',
  ])
    assert.throws(() => worldOrigin({ MEETING_WORLD_URL: bad }), { code: 'WORLD_URL_INVALID' }, bad);
});

test('WorldReader sends every request to the configured origin and is not ready without one', async () => {
  const urls = [];
  const transport = async (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ data: { business: { object_id: 'x' } } }), { status: 200 });
  };
  const reader = new WorldReader({
    client: createWorldClient({ token: 't', origin: 'http://localhost:8080', transport }),
  });
  assert.equal(reader.ready, true);
  await reader.object('00000000-0000-0000-0000-000000000001');
  assert.deepEqual(urls, ['http://localhost:8080/v1/world/objects/00000000-0000-0000-0000-000000000001']);

  const unconfigured = new WorldReader({ client: createWorldClient({ token: 't', transport }) });
  assert.equal(unconfigured.ready, false);
  await assert.rejects(unconfigured.list(), { code: 'WORLD_URL_MISSING' });
});
