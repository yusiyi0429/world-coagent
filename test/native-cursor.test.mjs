import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeEventCursor } from '../packages/meeting/src/native-cursor.mjs';

test('native polling retains the final cursor for newly published captions and late revisions', () => {
  const cursor = new NativeEventCursor('7700000000000000103', 1792132000000);
  const initial = cursor.params();
  assert.equal(initial.start_time, '1792131999');
  cursor.accept({ events: [{ text: 'first' }], has_more: false, page_token: 'after-first' });
  assert.equal(cursor.params().page_token, 'after-first');
  cursor.accept({ events: [], has_more: false, page_token: 'after-first' });
  assert.equal(cursor.params().page_token, 'after-first');
  cursor.accept({ events: [{ text: 'late older utterance' }], has_more: false, page_token: 'after-late' });
  assert.equal(cursor.params().page_token, 'after-late');
  assert.equal(cursor.params().start_time, undefined);
  cursor.accept({ events: [{ text: 'correction' }], has_more: true, page_token: 'after-revision' });
  assert.equal(cursor.params().page_token, 'after-revision');
});
test('malformed or stalled multi-page responses fail without losing the acknowledged cursor', () => {
  const cursor = new NativeEventCursor('meeting');
  cursor.accept({ events: [], page_token: 'saved' });
  for (const data of [
    { events: [], has_more: true },
    { events: [], has_more: true, page_token: 'saved' },
    { events: [], page_token: 42 },
    { events: null, page_token: 'bad' },
  ])
    assert.throws(() => cursor.accept(data));
  assert.equal(cursor.params().page_token, 'saved');
  // A transient request/delivery failure does not call accept at all.
  assert.deepEqual(cursor.params(), cursor.params());
});
