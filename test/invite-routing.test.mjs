import test from 'node:test';
import assert from 'node:assert/strict';
import { observedJoinReceipt, resolveMeetingReceipt } from '../apps/feishu/join-intent.mjs';
import {
  meetingsFromMessages,
  meetingFromCard,
  ringingMeetings,
  exitStep,
  exitVerdict,
} from '../apps/feishu/watcher-runtime.mjs';

test('Feishu direct links route to the requested meeting and exclude Nexus or bot echoes', () => {
  const at = Date.now();
  const messages = ['human', 'nexus', 'bot'].map((kind, index) => ({
    message_id: 'm' + index,
    create_time: at,
    sender: { id: kind, sender_type: kind === 'bot' ? 'bot' : 'user' },
    content: '请进会 https://vc.feishu.cn/j/123456789',
  }));
  const result = meetingsFromMessages({ messages }, { since: at - 1000, self: 'nexus' });
  assert.deepEqual(
    result.map((item) => item.messageId),
    ['m0'],
  );
  assert.equal(result[0].no, '123456789');
  assert.deepEqual(meetingsFromMessages({ messages }, { since: at + 1, self: 'nexus' }), []);
});

test('meeting invitation cards and ringing meetings resolve without changing an active target', () => {
  const card = meetingFromCard({
    items: [
      {
        sender: { id: 'human', sender_type: 'user' },
        body: { content: JSON.stringify({ meet_number: '123 456 789', topic: '公开测试' }) },
      },
    ],
  });
  assert.equal(card.no, '123456789');
  const result = ringingMeetings([{ no: '123456789' }, { no: '987654321' }, { no: '111222333' }], {
    current: { no: '123456789' },
    recentlyLeft: new Map([['987654321', 1000]]),
    now: 2000,
  });
  assert.deepEqual(result, [{ no: '111222333' }]);
});

test('transient missing active listings retain the meeting until repeated evidence and actual status agree', () => {
  let state = { missing: 0, since: null };
  for (let i = 0; i < 2; i++) {
    state = exitStep(state, { listed: false, now: 1000 + i });
    assert.equal(state.confirm, false);
  }
  state = exitStep(state, { listed: false, now: 1003 });
  assert.equal(state.confirm, true);
  assert.equal(exitVerdict({ status: 2, participants: [{ id: 'nexus', status: 2 }] }, 'nexus'), 'still_on');
  assert.equal(exitVerdict({ status: 3, participants: [] }, 'nexus'), 'ended');
});

test('a verified new instance under the same number resets context only for the current join intent', () => {
  const meetingNo = '123456789';
  const previousId = '7700000000000000001';
  const meetingId = '7700000000000000002';
  const target = { meetingNo, intent: 'new-intent', attempt: 4 };
  const receipt = { meetingNo, meetingId, joinIntent: target.intent };
  const decide = (changes = {}) =>
    resolveMeetingReceipt({ target, attempt: 4, meetingNo, previousId, receipt, ...changes });
  assert.equal(decide(), 'new_instance');
  assert.equal(decide({ receipt: { ...receipt, meetingId: previousId } }), 'reconnect');
  assert.equal(decide({ receipt: { ...receipt, joinIntent: 'old-intent' } }), null);
  assert.equal(decide({ receipt: { meetingNo, meetingId } }), null);
  assert.equal(decide({ attempt: 5 }), null);
  assert.equal(decide({ target: null }), null);
  assert.equal(decide({ target: { ...target, meetingId } }), 'duplicate');
  assert.equal(decide({ target: { ...target, meetingId }, receipt: { ...receipt, meetingId: previousId } }), null);
});

test('the watcher produces a receipt only for a unique active meeting after a join acknowledgement', () => {
  const meetingNo = '123456789';
  const active = { no: meetingNo, id: '7700000000000000002' };
  assert.deepEqual(observedJoinReceipt({ meetings: [active], meetingNo, joinIntent: 'fresh' }), {
    meetingNo,
    meetingId: active.id,
    joinIntent: 'fresh',
  });
  assert.equal(observedJoinReceipt({ meetings: [active], meetingNo, joinIntent: null }), null);
  assert.equal(
    observedJoinReceipt({
      meetings: [active, { ...active, id: '7700000000000000001' }],
      meetingNo,
      joinIntent: 'fresh',
    }),
    null,
  );
  assert.equal(observedJoinReceipt({ meetings: [], meetingNo, joinIntent: 'fresh' }), null);
});

test('a stale active listing cannot pin a new join intent to the previous meeting forever', () => {
  const meetingNo = '123456789';
  const oldId = '7700000000000000001';
  const newId = '7700000000000000002';
  const oldMeeting = { no: meetingNo, id: oldId };
  const newMeeting = { no: meetingNo, id: newId };
  const target = { meetingNo, intent: 'new-intent', attempt: 7 };
  let previousId = oldId;
  const observe = (meetings, endedMeetingId) =>
    observedJoinReceipt({ meetings, meetingNo, joinIntent: target.intent, endedMeetingId });
  const accept = (receipt) => resolveMeetingReceipt({ target, attempt: 7, meetingNo, previousId, receipt });
  const stale = observe([oldMeeting]);
  assert.equal(accept(stale), 'reconnect');
  target.meetingId = oldId;
  assert.equal(accept(observe([newMeeting])), null);
  assert.equal(observe([oldMeeting, newMeeting]), null);
  const replacement = observe([oldMeeting, newMeeting], oldId);
  assert.equal(accept(replacement), 'new_instance');
  target.replacedMeetingId = oldId;
  target.meetingId = previousId = newId;
  assert.equal(accept(replacement), 'duplicate');
  assert.equal(accept(stale), null);
  assert.equal(accept({ ...replacement, joinIntent: 'old-intent' }), null);
  assert.equal(accept({ ...stale, replacesMeetingId: newId }), null);
});
