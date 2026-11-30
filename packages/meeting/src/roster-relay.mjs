// Live roster verification for the already approved two-member meeting.
// Nexus credentials stay in its isolated local config; only the specified
// meeting roster crosses SSH. No operator-account fallback is permitted.
import { RelayTransport, relayBackoff } from './relay-transport.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { createNexusMeetingCli } from './meeting-identity.mjs';
const [meetingId, meetingNo] = process.argv.slice(2);
if (!/^\d{15,22}$/.test(meetingId || '') || !/^\d{9,12}$/.test(meetingNo || ''))
  throw Error('Usage: node roster-relay.mjs <meeting_id> <meeting_no>');
const cli = createNexusMeetingCli();
const transport = new RelayTransport({
  paths: ['/roster-state', '/company-approval'],
  onEvent: (e) => console.log(JSON.stringify({ ...e, at: Date.now(), role: 'roster' })),
});
const send = (path, body) => transport.send(path, body);
let closing = false,
  failures = 0,
  lastState;
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    closing = true;
  });
try {
  while (!closing) {
    try {
      const result = await cli([
        'vc',
        'meeting',
        'get',
        '--as',
        'user',
        '--meeting-id',
        meetingId,
        '--with-participants',
      ]);
      if (!result.meeting) throw Error('Roster unavailable');
      const source = result.meeting;
      const meeting = {
        id: source.id,
        meeting_no: source.meeting_no,
        status: source.status,
        topic: source.topic,
        start_time: source.start_time,
        host_user: source.host_user,
        participants: source.participants?.map(
          ({ id, status, user_type, is_external, is_host, is_cohost, first_join_time, final_leave_time }) => ({
            id,
            status,
            user_type,
            is_external,
            is_host,
            is_cohost,
            first_join_time,
            final_leave_time,
          }),
        ),
      };
      await send('/roster-state', { meetingId, meetingNo, observedAt: Date.now(), meeting });
      if (failures) console.log(JSON.stringify({ type: 'roster.recovered', at: Date.now(), failures }));
      failures = 0;
      const state = JSON.stringify({
        meetingStatus: meeting.status,
        members: meeting.participants?.map((p) => ({
          id: p.id,
          status: p.status,
          user_type: p.user_type,
          is_external: p.is_external,
        })),
      });
      if (state !== lastState) {
        lastState = state;
        console.log(JSON.stringify({ type: 'roster.verified', at: Date.now(), meetingNo, ...JSON.parse(state) }));
      }
      if (meeting.status !== 2) break;
    } catch {
      console.error(JSON.stringify({ type: 'roster.check_failed', at: Date.now(), count: ++failures }));
    }
    await delay(failures ? relayBackoff(failures) : 5000);
  }
} finally {
  transport.close();
}
