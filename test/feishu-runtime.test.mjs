import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFeishuRuntime } from '../apps/feishu/runtime.mjs';
import { BrowserPlayer } from '../apps/local/browser-player.mjs';
import { TextDialog } from '../apps/local/text-dialog.mjs';
import { createMockServices, mockSource } from '../apps/local/mock-services.mjs';

const CONTROL_TOKEN = 'a'.repeat(64);
const CAMERA_TOKEN = 'b'.repeat(64);
const MEETING_NO = '123456789';
const MEETING_ID = '7000000000000000001';
const QUESTION = '测试接口何时交付？';

function fakeWorld() {
  const searches = [];
  return {
    searches,
    ready: true,
    async search(question, options) {
      searches.push({ question, period: options?.period });
      return [{ ...mockSource, origin: 'test_fixture' }];
    },
    async list() {
      return [];
    },
    async object() {
      return {};
    },
    async revalidate() {
      return true;
    },
  };
}

async function start(t) {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-runtime-'));
  const services = createMockServices();
  const world = fakeWorld();
  const dialogs = [];
  const spoken = [];
  const runtime = await startFeishuRuntime({
    env: {
      NEXUS_CONTROL_TOKEN: CONTROL_TOKEN,
      NEXUS_CAMERA_TOKEN: CAMERA_TOKEN,
      NEXUS_BARGE_IN: '0',
      NEXUS_CORRECTION: '0',
      NEXUS_SELF_CHECK: '0',
      NEXUS_CLOSER: '0',
      NEXUS_SENSITIVE_RULES: join(directory, 'no-rules.txt'),
    },
    directory,
    port: 0,
    adapters: {
      microphone: () => ({
        current: null,
        async mute() {},
        async play({ text }) {
          spoken.push(text);
        },
        async close() {},
      }),
      player: new BrowserPlayer({ broadcast: () => {}, mode: 'mock' }),
      synthesize: services.synthesize,
      receiveAudio: () => ({ close() {} }),
      realtime: (options) => {
        const dialog = new TextDialog({ synthesize: services.synthesize });
        dialogs.push({ dialog, options });
        return dialog;
      },
      world,
      models: { slowBrain: services.slowBrain, fastReadiness: services.fastReadiness },
    },
  });
  t.after(async () => {
    await runtime.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + runtime.server.address().port;
  const request = (path, { method = 'GET', body, token = CONTROL_TOKEN, headers = {} } = {}) =>
    fetch(base + path, {
      method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const post = (path, body, options = {}) => request(path, { ...options, method: 'POST', body });
  const state = async () => (await request('/state')).json();
  return { runtime, world, dialogs, spoken, request, post, state };
}

async function until(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('timed out');
}

async function joinMeeting(s) {
  const joined = await (await s.post('/join', { meetingNo: MEETING_NO, title: '周会' })).json();
  assert.equal(joined.ok, true);
  const bound = await s.post('/meeting-id', {
    meetingNo: MEETING_NO,
    meetingId: MEETING_ID,
    joinIntent: joined.joinIntent,
  });
  assert.equal(bound.status, 200);
  return joined;
}

async function ask(s) {
  await s.runtime.agent.ensure();
  await s.runtime.agent.handleQuestion(QUESTION, { byButton: true });
  await until(async () => {
    const { agent } = await s.state();
    return agent.turn?.done && agent.slowThinking === 0 && agent.slowQueue === 0;
  });
  return s.state();
}

test('unauthenticated probes answer without the control credential', async (t) => {
  const s = await start(t);
  const health = await s.request('/healthz', { token: null });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, agentMode: 'fast_slow', awaitingMeeting: true, revision: null });
  const ready = await s.request('/readyz', { token: null });
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get('content-type'), 'application/json');
});

test('camera routes take only the camera credential', async (t) => {
  const s = await start(t);
  for (const path of ['/join-target', '/camera-state'])
    for (const token of [null, CONTROL_TOKEN]) assert.equal((await s.request(path, { token })).status, 401, path);
  const target = await s.request('/join-target', { token: CAMERA_TOKEN });
  assert.equal(target.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await target.json(), { action: null, meetingNo: null });
  const board = await s.request('/camera-state', { token: CAMERA_TOKEN });
  assert.equal(board.status, 200);
  assert.equal(typeof (await board.json()), 'object');
  assert.equal((await s.post('/camera-stats', {}, { token: CONTROL_TOKEN })).status, 401);
  assert.equal((await s.post('/camera-stats', 'x'.repeat(5000), { token: CAMERA_TOKEN })).status, 413);
  const stats = await s.post(
    '/camera-stats',
    { width: 1280.04, fps: 'fast', encoder: 'e'.repeat(60) },
    { token: CAMERA_TOKEN },
  );
  assert.equal(await stats.text(), '{"ok":true}');
  const { cameraStats } = await s.state();
  assert.equal(cameraStats.width, 1280);
  assert.equal(cameraStats.fps, null);
  assert.equal(cameraStats.encoder.length, 40);
});

test('control routes refuse a missing or wrong credential and any browser origin', async (t) => {
  const s = await start(t);
  assert.equal((await s.request('/state', { token: null })).status, 401);
  assert.equal((await s.request('/state', { token: CAMERA_TOKEN })).status, 401);
  assert.equal((await s.request('/state', { headers: { Origin: 'http://127.0.0.1' } })).status, 401);
  assert.equal((await s.post('/ptt', { action: 'down' }, { token: 'c'.repeat(64) })).status, 401);
  const identity = await s.request('/identity');
  assert.deepEqual(await identity.json(), { ok: true, targetId: 'nexus-demo', revision: null, agentMode: 'fast_slow' });
});

test('control reads: state, executions, inputs, prompts and unknown paths', async (t) => {
  const s = await start(t);
  const state = await s.state();
  assert.equal(state.identity, 'Nexus');
  assert.equal(state.agentMode, 'fast_slow');
  assert.equal(state.wakeMode, 'voice');
  assert.equal(state.companyAccessEnabled, false);
  assert.equal(state.meetingNo, '');
  const executions = await s.request('/executions');
  assert.equal(executions.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await executions.json(), { executions: [] });
  const missing = await s.request('/executions/00000000-0000-4000-8000-000000000000');
  assert.equal(missing.status, 404);
  for (const path of ['/inputs', '/prompts']) {
    const response = await s.request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
  }
  assert.equal((await s.request('/nowhere')).status, 404);
  assert.equal((await s.post('/nowhere', {})).status, 404);
});

test('control writes: body limits, invalid input and command errors', async (t) => {
  const s = await start(t);
  assert.equal((await s.post('/ptt', 'x'.repeat(5000))).status, 413);
  assert.equal((await s.post('/inputs', 'x'.repeat(33000))).status, 413);
  assert.equal((await s.post('/native-events', 'x'.repeat(300000))).status, 413);
  const broken = await s.post('/ptt', '{');
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { ok: false });
  assert.equal((await s.post('/ptt', { action: 'sideways' })).status, 400);
  assert.equal((await s.post('/wake-mode', { mode: 'loud' })).status, 400);
  assert.equal((await s.post('/join', { meetingNo: '12' })).status, 400);
  assert.equal(
    (await s.post('/company-approval', { enabled: true, meetingNo: '', verifiedAudience: 'x' })).status,
    400,
  );
  const input = await s.post('/inputs', { action: 'nonsense' });
  assert.equal(input.status, 409);
  assert.deepEqual(await input.json(), { code: 'INPUT_SCOPE_CHANGED' });
  const prompt = await s.post('/prompts', { action: 'nonsense' });
  assert.equal(prompt.status, 400);
  assert.deepEqual(await prompt.json(), { code: 'PROMPT_COMMAND_INVALID' });
  const stale = await s.post('/native-stop', { meetingId: 'x', bindingGeneration: -1 });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { ok: false, code: 'STALE_BINDING' });
  assert.equal((await s.post('/native-start', { meetingId: 'x' })).status, 400);
});

test('push to talk, stop key and wake mode answer with the agent state', async (t) => {
  const s = await start(t);
  const down = await (await s.post('/ptt', { action: 'down' })).json();
  assert.deepEqual(Object.keys(down).sort(), ['applied', 'ok', 'wakeMode']);
  assert.equal(down.ok, true);
  const stop = await (await s.post('/ptt', { action: 'stop' })).json();
  assert.deepEqual(stop, { ok: true, applied: true, wakeMode: 'voice' });
  const mode = await s.post('/wake-mode', { mode: 'ptt' });
  assert.deepEqual(await mode.json(), { ok: true, companyAccessEnabled: false });
  assert.equal((await s.state()).wakeMode, 'ptt');
});

test('join, bind, approve, leave: the meeting lifecycle over the control port', async (t) => {
  const s = await start(t);
  const joined = await joinMeeting(s);
  assert.match(joined.joinIntent, /^[0-9a-f-]{36}$/);
  const target = await (await s.request('/join-target', { token: CAMERA_TOKEN })).json();
  assert.equal(target.action, 'join');
  assert.equal(target.meetingNo, MEETING_NO);
  let state = await s.state();
  assert.equal(state.meetingNo, MEETING_NO);
  assert.equal(state.meetingInstanceId, MEETING_ID);
  assert.equal(state.companyAccessEnabled, true, 'an open audience allows company data once bound');
  assert.equal(state.companyAccessMode, 'default_open');
  assert.equal(s.dialogs.length > 0, true, 'joining opens the realtime dialog');
  assert.equal(s.dialogs[0].options.session.dialog.bot_name, 'Nexus');
  const revoked = await s.post('/company-approval', { enabled: false });
  assert.deepEqual(await revoked.json(), { ok: true, companyAccessEnabled: false });
  const wrong = await s.post('/company-approval', { enabled: true, meetingNo: MEETING_NO, verifiedAudience: '某人' });
  assert.equal(wrong.status, 400);
  const approved = await s.post('/company-approval', {
    enabled: true,
    meetingNo: MEETING_NO,
    verifiedAudience: '林知远,Nexus',
  });
  assert.deepEqual(await approved.json(), { ok: true, companyAccessEnabled: true });
  state = await s.state();
  assert.equal(state.companyAccessMode, 'default_open');
  const left = await s.post('/leave', { meetingNo: MEETING_NO, joinIntent: joined.joinIntent });
  assert.deepEqual(await left.json(), { ok: true, companyAccessEnabled: false });
  const leaving = await (await s.request('/join-target', { token: CAMERA_TOKEN })).json();
  assert.deepEqual(leaving, { action: 'leave', meetingNo: MEETING_NO });
  assert.equal((await s.post('/leave', { meetingNo: '987654321' })).status, 400);
  assert.equal((await s.post('/native-start', { meetingId: MEETING_ID })).status, 400, 'no captions after leaving');
});

test('reset answers ok and clears the issue', async (t) => {
  const s = await start(t);
  const reset = await s.post('/reset', {});
  assert.deepEqual(await reset.json(), { ok: true, companyAccessEnabled: false });
  const stale = await s.post('/reset', { bindingGeneration: -1 });
  assert.equal(stale.status, 409);
});

test('without company access the question never reaches the world', async (t) => {
  const s = await start(t);
  await joinMeeting(s);
  const revoked = await s.post('/company-approval', { enabled: false });
  assert.deepEqual(await revoked.json(), { ok: true, companyAccessEnabled: false });
  const state = await ask(s);
  assert.deepEqual(s.world.searches, []);
  assert.equal(state.agent.metrics.questions, 1);
  assert.equal(state.latestAnswer, null);
});

test('with company access the question is answered from the world through the assembled agent', async (t) => {
  const s = await start(t);
  await joinMeeting(s);
  await s.post('/company-approval', { enabled: true, meetingNo: MEETING_NO, verifiedAudience: '林知远,Nexus' });
  const state = await ask(s);
  assert.equal(s.world.searches.length, 1);
  assert.equal(s.world.searches[0].question, QUESTION);
  assert.match(s.world.searches[0].period, /^\d{4}-\d{2}$/);
  assert.equal(state.latestAnswer.text, '测试接口计划周五交付。');
  const board = await (await s.request('/camera-state', { token: CAMERA_TOKEN })).json();
  assert.equal(board.evidence[0].sourceId, mockSource.id);
  const revoked = await s.post('/company-approval', { enabled: false });
  assert.deepEqual(await revoked.json(), { ok: true, companyAccessEnabled: false });
});
