import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareMeetingRestore } from '../apps/feishu/restore-session.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';

for (const change of ['generation', 'context']) {
  test('a ' + change + ' change during authority restore cannot resurrect prior history', async () => {
    const store = new MeetingStore();
    const meeting = store.create();
    const session = new MeetingSession(store, meeting.id);
    const target = { intent: 'synthetic-join' };
    let generation = 1;
    let release;
    const lookup = new Promise((resolve) => {
      release = resolve;
    });
    const result = prepareMeetingRestore({
      store,
      findSession: () => lookup,
      currentBinding: () => ({ target, session, generation, contextId: session.context.id }),
    });
    if (change === 'generation') generation++;
    else session.resetContext();
    release(null);
    await assert.rejects(result, { code: 'STALE_BINDING' });
  });
}

test('an unchanged verified binding may complete restore preparation', async () => {
  const binding = { target: { intent: 'synthetic' }, session: {}, generation: 1, contextId: null };
  const restored = await prepareMeetingRestore({
    store: {},
    findSession: async () => null,
    currentBinding: () => binding,
  });
  assert.equal(restored, null);
});
