import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPersistenceEngine, PersistenceError } from '../packages/session/src/persistence.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { saveExecution, readExecution, readExecutionFromStore } from '../packages/session/src/execution-archive.mjs';
import { createExecutionCapture } from '../packages/meeting/src/model-execution.mjs';
import { sourceReferences } from '../packages/meeting/src/model-dialogue.mjs';

async function setup(t) {
  let unknown = false;
  const driver = {
    async commitBatch(batch) {
      if (unknown)
        throw Object.assign(new PersistenceError('COMMIT_UNKNOWN', 'synthetic uncertain commit'), { unknown: true });
      return {
        results: batch.operations.map((operation) => ({
          operationId: operation.operationId,
          requestHash: operation.requestHash,
          result: { ok: true, seq: operation.seq },
        })),
      };
    },
    async lookupReceipt() {
      throw Error('synthetic unavailable');
    },
  };
  const engine = createPersistenceEngine({ driver });
  t.after(() => engine.close());
  const store = new MeetingStore(':memory:', { persistence: engine });
  const meeting = store.create();
  await engine.durable(store.receiptOf(store.events(meeting.id)[0].id));
  const session = new MeetingSession(store, meeting.id, { projectMessages: true });
  const context = { meetingId: meeting.id, contextId: null, turnId: randomUUID() };
  const record = (content = '合成问题', sources = []) => ({
    version: 1,
    callId: randomUUID(),
    context,
    sources,
    request: { model: 'synthetic', messages: [{ role: 'user', content }] },
    response: { status: 200, events: [] },
    status: 'succeeded',
    omissions: [],
  });
  return {
    store,
    meeting,
    session,
    context,
    record,
    engine,
    makeUnknown: () => {
      unknown = true;
    },
  };
}

test('ordinary captured source references are accepted by the real persistence engine', async (t) => {
  const state = await setup(t);
  const sources = [{ id: 'object@7', origin: 'world_context', objectId: 'object', version: 7, text: '合成来源' }];
  const capture = createExecutionCapture({ context: state.context, sources });
  const attempt = capture.begin({
    request: { model: 'synthetic', input: '合成问题' },
    endpoint: new URL('https://synthetic.invalid/v1'),
  });
  attempt.finish('succeeded');
  const saved = saveExecution(state.session, capture.records[0]);
  await state.engine.durable(state.store.receiptOf(saved.eventId));
  const restored = await readExecutionFromStore(state.session, saved.callId, { authorize: () => true });
  assert.equal(restored.record.sources[0].version, 7);
});

test('delivered source references are persistable without optional undefined fields', async (t) => {
  const state = await setup(t);
  const answerId = randomUUID();
  state.session.append('fastslow.question.accepted', { answerId, question: '合成问题', inputScope: state.context });
  const event = state.session.append('fastslow.answer.delivered', {
    answerId,
    text: '合成已播回答',
    status: 'spoken',
    channel: 'audio',
    inputScope: state.context,
    inputSources: sourceReferences([
      { id: 'object@7', origin: 'world_context', objectId: 'object', version: 7, text: '合成来源' },
    ]),
  });
  await state.engine.durable(state.store.receiptOf(event.id));
  assert.ok(state.session.messageWindow().messages.some((message) => message.status === 'spoken'));
});

test('a snapshot above one commit batch budget is saved in ordered chunks before its manifest', async (t) => {
  const state = await setup(t);
  const record = state.record('x'.repeat(300000) + '最后一个合成原句');
  const saved = saveExecution(state.session, record);
  await state.engine.durable(state.store.receiptOf(saved.eventId));
  const restored = await readExecutionFromStore(state.session, saved.callId, { authorize: () => true });
  assert.deepEqual(restored.record.request, record.request);
  assert.equal(restored.persistence, 'committed');
});

test('execution projection retention evicts old snapshots while preserving meeting events', async (t) => {
  const state = await setup(t);
  const first = saveExecution(state.session, state.record(), { maxRecords: 2 });
  saveExecution(state.session, state.record(), { maxRecords: 2 });
  const third = saveExecution(state.session, state.record(), { maxRecords: 2 });
  assert.throws(() => readExecution(state.session, first.callId, { authorize: () => true }), {
    code: 'EXECUTION_UNAVAILABLE',
  });
  assert.equal(readExecution(state.session, third.callId, { authorize: () => true }).record.callId, third.callId);
  assert.ok(state.session.events().some((event) => event.type === 'meeting.created'));
});

test('unknown snapshot commits expose current receipt and both sequence watermarks', async (t) => {
  const state = await setup(t);
  state.makeUnknown();
  const saved = saveExecution(state.session, state.record());
  for (let index = 0; index < 20 && state.engine.status().lanes[state.meeting.id].state !== 'unknown'; index++)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.engine.status().lanes[state.meeting.id].state, 'unknown');
  const restored = await readExecutionFromStore(state.session, saved.callId, { authorize: () => true });
  assert.equal(restored.persistence, 'unknown');
  assert.ok(restored.receipt.operationId);
  assert.ok(restored.watermarks.acceptedThroughSeq > restored.watermarks.committedThroughSeq);
});
