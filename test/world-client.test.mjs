import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorldClient, MAX_ATTEMPTS, requestWorld, WorldError } from '../packages/world/src/client.ts';
import { getObject } from '../packages/world/src/read.ts';

const origin = 'https://world.test';
const objectId = '40000000-0000-4000-8000-000000000001';
const failure = { message: '读取失败', httpCode: (status) => 'TEST_HTTP_' + status };
const busy = (seconds) =>
  new Response('{"error":{"code":"SERVICE_BUSY"}}', { status: 503, headers: { 'Retry-After': seconds } });

function scripted(replies) {
  const sent = [];
  const waits = [];
  const client = createWorldClient({
    origin,
    token: 'secret',
    transport: async (url, init) => {
      const { signal, ...rest } = init;
      sent.push({ url, ...rest });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  return { client, sent, waits };
}

test('HTTP failures carry the route code, status and message', async () => {
  const { client } = scripted([new Response('', { status: 404 })]);
  await assert.rejects(requestWorld(client, { method: 'GET', path: '/x', timeoutMs: 1000, failure }), (error) => {
    assert.ok(error instanceof WorldError);
    assert.equal(error.code, 'TEST_HTTP_404');
    assert.equal(error.status, 404);
    assert.equal(error.message, '读取失败');
    assert.equal(error.retryAfterMs, undefined);
    return true;
  });
});

test('the route reads the error body to choose its code', async () => {
  const { client } = scripted([Response.json({ error: { code: 'SOURCE_AUTHORIZATION_CHANGED' } }, { status: 409 })]);
  const bodyCode = { httpCode: (_status, body) => body.error.code };
  await assert.rejects(requestWorld(client, { method: 'GET', path: '/x', timeoutMs: 1000, failure: bodyCode }), {
    code: 'SOURCE_AUTHORIZATION_CHANGED',
    status: 409,
    message: 'SOURCE_AUTHORIZATION_CHANGED',
  });
});

test('transport and body failures propagate unless the route names a code for them', async () => {
  const lost = TypeError('socket hang up');
  const raw = scripted([lost, new Response('not json')]);
  const request = { method: 'GET', path: '/x', timeoutMs: 1000, failure };
  await assert.rejects(requestWorld(raw.client, request), (error) => error === lost);
  await assert.rejects(requestWorld(raw.client, request), SyntaxError);

  const mapped = scripted([lost, new Response('not json')]);
  const named = { ...failure, unreachableCode: 'TEST_UNKNOWN', invalidBodyCode: 'TEST_INVALID' };
  await assert.rejects(requestWorld(mapped.client, { ...request, failure: named }), (error) => {
    assert.equal(error.code, 'TEST_UNKNOWN');
    assert.equal(error.cause, lost);
    return true;
  });
  await assert.rejects(requestWorld(mapped.client, { ...request, failure: named }), { code: 'TEST_INVALID' });
});

test('a missing origin or token fails before any request', async () => {
  const transport = async () => assert.fail('no request');
  await assert.rejects(getObject(createWorldClient({ token: 't', transport }), objectId), {
    code: 'WORLD_URL_MISSING',
  });
  await assert.rejects(getObject(createWorldClient({ origin, token: '', transport }), objectId), {
    code: 'WORLD_CREDENTIAL_MISSING',
  });
  await assert.rejects(getObject(createWorldClient({ origin, token: 't', transport }), '../admin'), {
    code: 'WORLD_OBJECT_ID_INVALID',
  });
});

test('a busy world is retried after its Retry-After with the identical request', async () => {
  const { client, sent, waits } = scripted([busy('2'), busy('1'), Response.json({ ok: true })]);
  const result = await requestWorld(client, {
    method: 'POST',
    path: '/imports',
    body: { item: 1 },
    headers: { 'If-World-Source-Selection': 's@1' },
    timeoutMs: 1000,
    failure,
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(waits, [2000, 1000]);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], {
    url: origin + '/imports',
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json', 'If-World-Source-Selection': 's@1' },
    body: '{"item":1}',
  });
  assert.deepEqual(sent[1], sent[0]);
  assert.deepEqual(sent[2], sent[0]);
});

test('busy retries are bounded and the last wait is reported', async () => {
  const { client, sent } = scripted(Array.from({ length: MAX_ATTEMPTS }, () => busy('1')));
  await assert.rejects(requestWorld(client, { method: 'GET', path: '/x', timeoutMs: 1000, failure }), {
    code: 'TEST_HTTP_503',
    status: 503,
    retryAfterMs: 1000,
  });
  assert.equal(sent.length, MAX_ATTEMPTS);
});

test('a 503 without Retry-After or with a wait beyond the bound is not retried', async () => {
  const { client, sent, waits } = scripted([new Response('', { status: 503 }), busy('3600')]);
  const request = { method: 'GET', path: '/x', timeoutMs: 1000, failure };
  await assert.rejects(requestWorld(client, request), { code: 'TEST_HTTP_503', retryAfterMs: undefined });
  await assert.rejects(requestWorld(client, request), { code: 'TEST_HTTP_503', retryAfterMs: 3_600_000 });
  assert.equal(sent.length, 2);
  assert.deepEqual(waits, []);
});

test('aborting during the Retry-After wait stops without resending', async () => {
  let sent = 0;
  const client = createWorldClient({
    origin,
    token: 'secret',
    transport: async () => {
      sent++;
      return busy('1');
    },
  });
  const controller = new AbortController();
  const pending = requestWorld(client, {
    method: 'GET',
    path: '/x',
    timeoutMs: 5000,
    signal: controller.signal,
    failure,
  });
  setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(Date.now() - started < 900);
  assert.equal(sent, 1);
});
