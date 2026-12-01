import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFeishuRuntime } from '../apps/feishu/runtime.mjs';
import { BrowserPlayer } from '../apps/local/browser-player.mjs';
import { TextDialog } from '../apps/local/text-dialog.mjs';
import { createMockServices, mockSource } from '../apps/local/mock-services.mjs';
import { createdDrivers } from './fixtures/feishu-memory-driver.mjs';

const CONTROL_TOKEN = 'a'.repeat(64);
const CAMERA_TOKEN = 'b'.repeat(64);
const MEETING_NO = '123456789';
const MEETING_ID = '7000000000000000001';
const NEXT_MEETING_ID = '7000000000000000002';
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

async function start(t, extraEnv = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-runtime-'));
  const services = createMockServices();
  const world = fakeWorld();
  const dialogs = [];
  const spoken = [];
  const microphoneClosed = [];
  const runtime = await startFeishuRuntime({
    env: {
      NEXUS_CONTROL_TOKEN: CONTROL_TOKEN,
      NEXUS_CAMERA_TOKEN: CAMERA_TOKEN,
      NEXUS_BARGE_IN: '0',
      NEXUS_CORRECTION: '0',
      NEXUS_SELF_CHECK: '0',
      NEXUS_CLOSER: '0',
      NEXUS_SENSITIVE_RULES: join(directory, 'no-rules.txt'),
      ...extraEnv,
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
        async close() {
          microphoneClosed.push(true);
        },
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
  const stops = [];
  const stop = runtime.agent.stop.bind(runtime.agent);
  runtime.agent.stop = (reason) => {
    stops.push(reason);
    return stop(reason);
  };
  return { runtime, world, dialogs, spoken, microphoneClosed, stops, request, post, state };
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
  assert.deepEqual(s.stops.splice(0), ['meeting_switched']);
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

const meetingSnapshot = (status, participants = []) => ({
  meetingId: MEETING_ID,
  meetingNo: MEETING_NO,
  observedAt: Date.now(),
  meeting: { id: MEETING_ID, meeting_no: MEETING_NO, status, participants },
});

const activity = (eventId, type, items) => ({
  event_id: eventId,
  payload: { meeting: { id: MEETING_ID, meeting_no: MEETING_NO }, activity_event_type: type, [type + '_items']: items },
});

const chat = (eventId, content) =>
  activity(eventId, 'chat_received', [{ message_type: 1, content, sender: { id: 'ou_member', user_name: '林知远' } }]);

test('stop silences the agent, closes the microphone and acknowledges', async (t) => {
  const s = await start(t);
  const stopped = await s.post('/stop', {});
  assert.deepEqual(await stopped.json(), { ok: true, companyAccessEnabled: false });
  assert.deepEqual(s.stops, ['operator_stopped']);
  assert.equal(s.microphoneClosed.length, 1);
});

test('meeting-id: a repeated receipt is a no-op, a foreign intent is stale, a replacement starts a new context', async (t) => {
  const s = await start(t);
  const joined = await joinMeeting(s);
  const answered = await ask(s);
  assert.notEqual(answered.latestAnswer, null);
  const receipt = { meetingNo: MEETING_NO, meetingId: MEETING_ID, joinIntent: joined.joinIntent };
  const repeated = await s.post('/meeting-id', receipt);
  assert.deepEqual(await repeated.json(), { ok: true, companyAccessEnabled: true });
  assert.notEqual((await s.state()).latestAnswer, null, 'a duplicate receipt keeps the context');
  const foreign = await s.post('/meeting-id', { ...receipt, joinIntent: 'other' });
  assert.equal(foreign.status, 409);
  assert.deepEqual(await foreign.json(), { ok: false, code: 'STALE_BINDING' });
  const replaced = await s.post('/meeting-id', {
    ...receipt,
    meetingId: NEXT_MEETING_ID,
    replacesMeetingId: MEETING_ID,
  });
  assert.equal(replaced.status, 200);
  const state = await s.state();
  assert.equal(state.meetingInstanceId, NEXT_MEETING_ID);
  assert.equal(state.meetingMaterials.meetingInstanceId, NEXT_MEETING_ID);
  assert.equal(state.latestAnswer, null, 'a new instance starts a new context');
  assert.deepEqual(s.stops, ['new_meeting_instance']);
});

test('meeting-id after leaving and rejoining the same instance continues its context', async (t) => {
  const s = await start(t);
  const first = await joinMeeting(s);
  assert.notEqual((await ask(s)).latestAnswer, null);
  await s.post('/leave', { meetingNo: MEETING_NO, joinIntent: first.joinIntent });
  const rejoined = await (await s.post('/join', { meetingNo: MEETING_NO })).json();
  s.stops.length = 0;
  const bound = await s.post('/meeting-id', {
    meetingNo: MEETING_NO,
    meetingId: MEETING_ID,
    joinIntent: rejoined.joinIntent,
  });
  assert.equal(bound.status, 200);
  const state = await s.state();
  assert.equal(state.meetingInstanceId, MEETING_ID);
  assert.notEqual(state.latestAnswer, null, 'a reconnect keeps the context');
  assert.deepEqual(s.stops, []);
});

test('join: the same meeting keeps its record, another meeting switches to a new one', async (t) => {
  const s = await start(t);
  const first = await joinMeeting(s);
  const before = await s.state();
  const again = await (await s.post('/join', { meetingNo: MEETING_NO })).json();
  assert.notEqual(again.joinIntent, first.joinIntent);
  assert.equal((await s.state()).meetingId, before.meetingId);
  assert.deepEqual(s.stops, []);
  const other = await (await s.post('/join', { meetingNo: '987654321', title: '复盘' })).json();
  assert.equal(other.ok, true);
  const state = await s.state();
  assert.equal(state.meetingNo, '987654321');
  assert.notEqual(state.meetingId, before.meetingId);
  assert.equal(state.meetingInstanceId, null);
  assert.deepEqual(s.stops, ['meeting_switched']);
});

test('roster: the answer stops only when access goes from open to closed', async (t) => {
  const s = await start(t);
  await joinMeeting(s);
  const outsider = [{ id: 'ou_guest', user_type: 6, status: 1 }];
  const closed = await s.post('/roster-state', meetingSnapshot(2, outsider));
  assert.deepEqual(await closed.json(), { ok: true, companyAccessEnabled: false });
  assert.deepEqual(s.stops, ['outsider_present']);
  await s.post('/roster-state', meetingSnapshot(2, outsider));
  assert.deepEqual(s.stops, ['outsider_present'], 'still closed: no second stop');
  const reopened = await s.post('/roster-state', meetingSnapshot(2, [{ id: 'ou_member', user_type: 1, status: 1 }]));
  assert.deepEqual(await reopened.json(), { ok: true, companyAccessEnabled: true });
  assert.equal((await s.post('/roster-state', { ...meetingSnapshot(2), meetingId: NEXT_MEETING_ID })).status, 400);
});

test('meeting context: a snapshot reaches the materials, history events skip the chat', async (t) => {
  const s = await start(t);
  await joinMeeting(s);
  const epoch = (await s.state()).meetingMaterials.epoch;
  const ended = await s.post('/meeting-context', meetingSnapshot(1));
  assert.deepEqual(await ended.json(), { ok: true, companyAccessEnabled: true });
  assert.equal((await s.state()).meetingMaterials.epoch, epoch + 1, 'an ended meeting resets the materials');
  const history = await s.post('/meeting-context-events', { meetingId: MEETING_ID, events: [chat('h1', '旧消息')] });
  assert.equal(history.status, 200);
  assert.equal((await s.state()).meetingMaterials.chatCount, 0);
  assert.equal((await s.post('/meeting-context-events', { meetingId: NEXT_MEETING_ID, events: [] })).status, 400);
});

test('native captions: start, a batch into the transcript and the chat, stop', async (t) => {
  const s = await start(t);
  await joinMeeting(s);
  const started = await (await s.post('/native-start', { meetingId: MEETING_ID, meetingNo: MEETING_NO })).json();
  assert.equal(started.ok, true);
  assert.equal(started.companyAccessEnabled, true);
  assert.equal(Number.isInteger(started.bindingGeneration), true);
  assert.equal((await s.state()).transcriptInput.mode, 'feishu_native');
  const now = Date.now();
  const caption = activity('c1', 'transcript_received', [
    {
      sentence_id: 's1',
      speaker: { id: 'ou_member', user_name: '林知远' },
      text: '下周发布测试接口',
      start_time_ms: now - 1000,
      end_time_ms: now,
    },
  ]);
  const batch = await s.post('/native-events', { meetingId: MEETING_ID, events: [caption, chat('m1', '看文档')] });
  assert.deepEqual(await batch.json(), { ok: true, companyAccessEnabled: true });
  let state = await s.state();
  assert.equal(state.transcriptInput.received > 0, true);
  assert.equal(
    state.transcript.some((entry) => entry.text === '下周发布测试接口'),
    true,
  );
  assert.equal(state.meetingMaterials.chatCount, 1);
  assert.equal((await s.post('/native-events', { meetingId: NEXT_MEETING_ID, events: [] })).status, 400);
  const stopped = await s.post('/native-stop', { meetingId: MEETING_ID, bindingGeneration: started.bindingGeneration });
  assert.deepEqual(await stopped.json(), { ok: true, companyAccessEnabled: true });
  state = await s.state();
  assert.equal(state.transcriptInput.meetingId, null);
  assert.equal(state.transcriptInput.mode, 'asr');
});

test('meeting-id restores the stored session of the same meeting instance', async (t) => {
  const s = await start(t, {
    NEXUS_STORAGE_BACKEND: 'postgres',
    POSTGRES_APP_URL: 'postgres://runtime@127.0.0.1/meetings?sslmode=require',
    NEXUS_STORAGE_DRIVER_MODULE: new URL('./fixtures/feishu-memory-driver.mjs', import.meta.url).href,
    NEXUS_OWNER_ID: 'runtime-test',
    NEXUS_OWNER_EPOCH: '1',
    NEXUS_POSTGRES_DATABASE: 'meetings',
    NEXUS_POSTGRES_SCHEMA: 'public',
  });
  const before = (await s.state()).meetingId;
  const restoredId = 'restored-meeting';
  createdDrivers.at(-1).seedSession({
    meetingNo: MEETING_NO,
    instanceId: MEETING_ID,
    meeting: { id: restoredId, title: '周会', meetingUrl: '', createdAt: Date.now(), contextReset: null },
    history: [
      {
        id: 'restored-1',
        meetingId: restoredId,
        type: 'meeting.instance_bound',
        at: Date.now(),
        payload: { meetingNo: MEETING_NO, meetingId: MEETING_ID, continued: false },
        seq: 1,
      },
    ],
  });
  await joinMeeting(s);
  const state = await s.state();
  assert.notEqual(before, restoredId);
  assert.equal(state.meetingId, restoredId);
  assert.equal(state.meetingInstanceId, MEETING_ID);
  assert.deepEqual(s.stops, ['restore_session']);
});

test('native captions: a finished status sentence is noted as a clue of the bound meeting instance', async (t) => {
  const s = await start(t, {
    NEXUS_STORAGE_BACKEND: 'postgres',
    POSTGRES_APP_URL: 'postgres://runtime@127.0.0.1/meetings?sslmode=require',
    NEXUS_STORAGE_DRIVER_MODULE: new URL('./fixtures/feishu-memory-driver.mjs', import.meta.url).href,
    NEXUS_OWNER_ID: 'runtime-test',
    NEXUS_OWNER_EPOCH: '1',
    NEXUS_POSTGRES_DATABASE: 'meetings',
    NEXUS_POSTGRES_SCHEMA: 'public',
  });
  await joinMeeting(s);
  await s.post('/native-start', { meetingId: MEETING_ID, meetingNo: MEETING_NO });
  const now = Date.now();
  const sentences = [
    ['s1', '测试接口已经发布到预发环境了'],
    ['s2', '测试接口发布了吗？'],
  ];
  const captions = sentences.map(([id, text], index) =>
    activity('c' + index, 'transcript_received', [
      {
        sentence_id: id,
        speaker: { id: 'ou_member', user_name: '林知远' },
        text,
        start_time_ms: now + index * 1000,
        end_time_ms: now + 900 + index * 1000,
      },
    ]),
  );
  assert.equal((await s.post('/native-events', { meetingId: MEETING_ID, events: captions })).status, 200);
  const sessionId = (await s.state()).meetingId;
  let clues = [];
  await until(async () => {
    const { events } = await createdDrivers.at(-1).readEvents({ meetingId: sessionId });
    clues = events.filter((event) => event.type === 'claim.clue_noted');
    return clues.length > 0;
  });
  assert.deepEqual(
    clues.map((event) => [event.payload.meetingId, event.payload.kind, event.payload.speakerId, event.payload.quote]),
    [[MEETING_ID, 'status_change', 'ou_member', '测试接口已经发布到预发环境了']],
  );
});
