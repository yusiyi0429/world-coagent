import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingAudience } from '../packages/meeting/src/audience.mjs';
const id = '7700000000000000103',
  no = '100000004';
const ids = ['ou_00000000000000000000000000000002', 'ou_00000000000000000000000000000001'];
const snapshot = (at) => ({
  meetingId: id,
  meetingNo: no,
  observedAt: at,
  meeting: {
    id,
    meeting_no: no,
    status: 2,
    participants: ids.map((id) => ({ id, status: 2, user_type: 1, is_external: false })),
  },
});
test('fresh identical live roster renews without cancelling the accepted answer version; missing updates expire', () => {
  let now = 10000;
  const a = new MeetingAudience({ meetingId: id, meetingNo: no, clock: () => now });
  assert.equal(a.valid, false);
  a.observe(snapshot(now));
  const version = a.version;
  now += 10000;
  a.observe(snapshot(now));
  assert.equal(a.version, version);
  assert.equal(a.valid, true);
  assert.equal(a.mode, 'platform_verified_live_roster');
  now += 15001;
  assert.equal(a.valid, false);
});
test('an extra internal member keeps access (internal-only policy)', () => {
  const a = new MeetingAudience({ meetingId: id, meetingNo: no, clock: () => 10000 }),
    s = snapshot(10000);
  s.meeting.participants.push({ id: 'ou_colleague', status: 2, user_type: 1, is_external: false });
  assert.equal(a.observe(s), true);
  assert.equal(a.valid, true);
});
test('external member, phone/room device, departed Nexus and stopped meeting revoke immediately', () => {
  for (const kind of ['device', 'left', 'external', 'ended']) {
    const a = new MeetingAudience({ meetingId: id, meetingNo: no, clock: () => 10000 });
    a.observe(snapshot(10000));
    const version = a.version,
      s = snapshot(10000);
    if (kind === 'device') s.meeting.participants.push({ id: 'room1', status: 2, user_type: 3, is_external: false });
    if (kind === 'left') s.meeting.participants[1].status = 4;
    if (kind === 'external') s.meeting.participants[0].is_external = true;
    if (kind === 'ended') s.meeting.status = 3;
    assert.equal(a.observe(s), false);
    assert.equal(a.valid, false);
    assert.ok(a.version > version);
  }
});
test('cross-meeting and stale evidence cannot renew access; manual duration remains bounded', () => {
  let now = 10000;
  const a = new MeetingAudience({ meetingId: id, meetingNo: no, clock: () => now });
  assert.throws(() => a.observe({ ...snapshot(now), meetingId: 'other' }));
  assert.throws(() => a.observe(snapshot(now - 11000)));
  assert.equal(a.valid, false);
  a.manual();
  const version = a.version;
  now += 1000;
  a.manual();
  assert.equal(a.version, version);
  now += 120001;
  assert.equal(a.valid, false);
});

test('roster IDs from the old application cannot renew the Nexus-application audience lease', () => {
  const a = new MeetingAudience({ meetingId: id, meetingNo: no, clock: () => 10000 }),
    s = snapshot(10000);
  s.meeting.participants[0].id = 'ou_00000000000000000000000000000003';
  s.meeting.participants[1].id = 'ou_00000000000000000000000000000004';
  assert.equal(a.observe(s), false);
  assert.equal(a.valid, false);
});

import { OpenAudience } from '../packages/meeting/src/audience.mjs';
test('fast/slow audience is open by default and survives missing roster reads', () => {
  let now = 10000;
  const a = new OpenAudience({ meetingId: id, meetingNo: no, clock: () => now });
  assert.equal(a.valid, true);
  now += 600000;
  assert.equal(a.valid, true, 'no roster for 10 minutes keeps it open');
  const s = snapshot(now);
  s.meeting.participants.push(
    { id: 'room1', status: 2, user_type: 2, is_external: false },
    { id: 'ou_colleague', status: 2, user_type: 1, is_external: false },
  );
  assert.equal(a.observe(s), true);
  assert.equal(a.valid, true);
});
test('fast/slow audience closes for external, guest, phone and SIP members and reopens when they leave', () => {
  for (const extra of [{ is_external: true, user_type: 1 }, { user_type: 5 }, { user_type: 6 }, { user_type: 7 }]) {
    const a = new OpenAudience({ meetingId: id, meetingNo: no, clock: () => 10000 }),
      s = snapshot(10000),
      version = a.version;
    s.meeting.participants.push({ id: 'x', status: 2, is_external: false, ...extra });
    assert.equal(a.observe(s), false);
    assert.equal(a.valid, false);
    assert.ok(a.version > version);
    s.meeting.participants.at(-1).status = 4;
    assert.equal(a.observe(s), true);
    assert.equal(a.valid, true);
  }
});
test('fast/slow audience ignores ended-meeting rosters and still rejects other meetings or stale evidence', () => {
  const a = new OpenAudience({ meetingId: id, meetingNo: no, clock: () => 10000 }),
    s = snapshot(10000);
  s.meeting.status = 3;
  assert.equal(a.observe(s), true);
  assert.throws(() => a.observe({ ...snapshot(10000), meetingId: 'other' }));
  assert.throws(() => a.observe(snapshot(-5000)));
  a.revoke('meeting_left');
  assert.equal(a.valid, false);
});
