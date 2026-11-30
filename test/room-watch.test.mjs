import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoomWatch } from '@nexus/meeting/room-watch.mjs';

function fixture({ wasReminded } = {}) {
  const deliveries = [];
  let input = { now: 1000, meetingId: 'a', inMeeting: true, othersPresent: 1, entries: [] };
  const check = createRoomWatch({
    read: () => input,
    wasReminded,
    say(text, options) {
      const delivery = {
        text,
        ...options,
        state: 'queued',
        cancel() {
          this.state = 'cancelled';
        },
      };
      deliveries.push(delivery);
      return delivery;
    },
  });
  return {
    deliveries,
    update(change) {
      input = { ...input, ...change };
      check(input);
    },
    set(change) {
      input = { ...input, ...change };
    },
  };
}

const entry = (source, endMs, at = endMs) => ({ at, payload: { source, endMs, final: true } });

test('a quiet room or native transcription without local audio does not prompt', () => {
  const f = fixture();
  f.update({});
  f.update({ now: 121000 });
  f.update({ now: 126000, entries: [entry('feishu_native', 125000)] });
  assert.equal(f.deliveries.length, 0);
});

test('speech without Feishu transcription prompts once, including after same-instance rejoin', () => {
  const f = fixture();
  f.update({ entries: [entry('volc_live', 1000)] });
  for (let now = 26000; now <= 126000; now += 25000) {
    f.update({ now, entries: [entry('volc_live', now)] });
  }
  assert.equal(f.deliveries.length, 1);
  assert.match(f.deliveries[0].text, /AI 总结/);
  f.deliveries[0].onStart();
  f.update({ inMeeting: false });
  f.update({ now: 130000, inMeeting: true, entries: [entry('volc_live', 130000)] });
  for (let now = 155000; now <= 255000; now += 25000) {
    f.update({ now, entries: [entry('volc_live', now)] });
  }
  assert.equal(f.deliveries.length, 1);
});

test('a fresh Feishu transcript cancels queued speech before the next timer tick', () => {
  const f = fixture();
  f.update({ entries: [entry('volc_live', 1000)] });
  for (let now = 26000; now <= 126000; now += 25000) {
    f.update({ now, entries: [entry('volc_live', now)] });
  }
  assert.equal(f.deliveries.length, 1);
  f.set({ now: 127000, entries: [entry('aligned_dual', 127000)] });
  assert.equal(f.deliveries[0].valid(), false);
  f.update({});
  assert.equal(f.deliveries[0].state, 'cancelled');
});

test('one isolated utterance does not cause a delayed reminder', () => {
  const f = fixture();
  f.update({ entries: [entry('volc_live', 1000)] });
  f.update({ now: 121000, entries: [] });
  f.update({ now: 126000, entries: [entry('volc_live', 126000)] });
  assert.equal(f.deliveries.length, 0);
});

test('a late old transcript cannot cancel the reminder, but recovery can', () => {
  const f = fixture();
  f.update({ entries: [entry('volc_live', 1000)] });
  for (let now = 26000; now <= 126000; now += 25000) {
    f.update({ now, entries: [entry('volc_live', now)] });
  }
  f.set({ now: 127000, entries: [entry('feishu_native', 2000, 127000)] });
  assert.equal(f.deliveries[0].valid(), true);
  f.set({ entries: [entry('feishu_native', 126000, 127000)] });
  assert.equal(f.deliveries[0].valid(), false);
});

test('a restored reminder applies only to its meeting instance', () => {
  const f = fixture({ wasReminded: (id) => id === 'a' });
  for (const [meetingId, start] of [
    ['a', 1000],
    ['b', 151000],
  ]) {
    for (let now = start; now <= start + 125000; now += 25000) {
      f.update({ meetingId, now, entries: [entry('volc_live', now)] });
    }
    assert.equal(f.deliveries.length, meetingId === 'a' ? 0 : 1);
  }
});
