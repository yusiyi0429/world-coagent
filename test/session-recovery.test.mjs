import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { saveExecution, readExecution } from '../packages/session/src/execution-archive.mjs';

function fixture() {
  const store = new MeetingStore();
  const meeting = store.create();
  const session = new MeetingSession(store, meeting.id, { projectMessages: true });
  const current = { meetingId: meeting.id, instanceId: 'synthetic-instance-1', contextId: null, audienceVersion: 0 };
  const answerId = randomUUID();
  const source = { id: 'synthetic-object@7', objectId: 'synthetic-object', origin: 'world_context', version: 7 };
  session.append('fastslow.question.accepted', { answerId, question: '之前的合成问题', inputScope: current });
  session.append('fastslow.answer.generated', { answerId, text: '没有播出的草稿尾巴' });
  session.append('fastslow.answer.delivered', {
    answerId,
    text: '实际播出的合成片段',
    channel: 'audio',
    status: 'partially_spoken',
    inputScope: current,
    inputSources: [source],
  });
  const toolCallId = randomUUID();
  session.recordReasoningTool('slow.started', { answerId, toolCallId, model: 'synthetic' });
  const callId = randomUUID();
  const record = {
    version: 1,
    callId,
    context: { ...current, turnId: answerId },
    sources: [source],
    request: {
      model: 'claude-synthetic',
      messages: [{ role: 'user', content: '合成长正文'.repeat(12000) + '最后一个原句' }],
    },
    response: { status: 200, events: [{ type: 'message_stop' }] },
    status: 'succeeded',
    omissions: [],
  };
  saveExecution(session, record);
  return { store, meeting, session, current, toolCallId, callId, record };
}
function recover(fixture, overrides = {}) {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./fixtures/restore-session-process.mjs', import.meta.url))],
    {
      input: JSON.stringify({
        meeting: fixture.meeting,
        events: fixture.session.events(),
        current: fixture.current,
        toolCallId: fixture.toolCallId,
        callId: fixture.callId,
        allowed: true,
        currentVersion: 7,
        ...overrides,
      }),
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('another Node process restores actual roles and long execution evidence without replaying old effects', () => {
  const state = fixture();
  const result = recover(state);
  assert.deepEqual(
    result.bodies[0].messages.map((message) => message.role),
    ['user', 'assistant', 'user'],
  );
  assert.match(result.bodies[0].messages[1].content, /实际播出的合成片段/);
  assert.doesNotMatch(JSON.stringify(result.bodies), /没有播出的草稿尾巴/);
  assert.deepEqual(result.evidence.record.request, state.record.request);
  assert.equal(result.restoredToolStatus, 'unknown');
  assert.equal(result.externalCalls, 0);
  assert.equal(result.bodies.length, 1);
});

for (const [name, overrides] of [
  ['source permission revoked', { allowed: false }],
  ['source version changed', { currentVersion: 8 }],
  [
    'new instance of the same room',
    { current: { meetingId: null, instanceId: 'synthetic-instance-2', contextId: null, audienceVersion: 0 } },
  ],
]) {
  test('recovery excludes old history and denies evidence when ' + name, () => {
    const state = fixture();
    const options = overrides.current
      ? { ...overrides, current: { ...overrides.current, meetingId: state.meeting.id } }
      : overrides;
    const result = recover(state, options);
    assert.deepEqual(
      result.bodies[0].messages.map((message) => message.role),
      ['user'],
    );
    assert.doesNotMatch(JSON.stringify(result.bodies), /之前的合成问题|实际播出的合成片段/);
    assert.equal(result.evidence.code, 'EXECUTION_ACCESS_DENIED');
    assert.equal(result.externalCalls, 0);
  });
}

test('sparse history outside the last 256 events is restored from bounded authority reads', () => {
  const state = fixture();
  for (let index = 0; index < 400; index++) state.session.append('synthetic.diagnostic', { index });
  const result = recover(state);
  assert.deepEqual(
    result.bodies[0].messages.map((message) => message.role),
    ['user', 'assistant', 'user'],
  );
  assert.deepEqual(result.evidence.record.request, state.record.request);
  assert.equal(result.externalCalls, 0);
});

test('execution snapshot is unavailable after context reset and denied by default', () => {
  const state = fixture();
  assert.throws(() => readExecution(state.session, state.callId), { code: 'EXECUTION_ACCESS_DENIED' });
  state.session.resetContext();
  assert.throws(() => readExecution(state.session, state.callId, { authorize: () => true }), {
    code: 'EXECUTION_UNAVAILABLE',
  });
});
