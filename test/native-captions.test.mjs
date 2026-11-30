import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeCaptions } from '../packages/meeting/src/native-captions.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';
import { VoiceLoop } from '../packages/meeting/src/voice-loop.mjs';
const id = '7700000000000000102',
  no = '100000008';
function setup(t) {
  let now = 1792124000000;
  const store = new MeetingStore();
  const session = new MeetingSession(store, store.create().id, {
    clock: () => now,
    deferSpeechDuringAnswer: true,
    answerer: async () => ({ text: '周五交付。', sourceIds: [] }),
    player: async () => ({ kind: 'player_ack' }),
  });
  const loop = new VoiceLoop({
    session,
    clock: () => now,
    speech: {},
    createAsr: () => assert.fail('native mode must not open another ASR'),
  });
  const captions = new NativeCaptions({ loop, meetingNo: no, selfId: 'nexus', clock: () => now });
  captions.start({ meetingId: id, meetingNo: no });
  t.after(() => {
    loop.close();
    store.close();
  });
  const event = (text, sentence = 'a', speaker = 'human', time = now) => ({
    payload: {
      meeting: { id, meeting_no: no },
      activity_event_type: 'transcript_received',
      transcript_received_items: [
        {
          sentence_id: sentence,
          speaker: { id: speaker, user_name: speaker },
          text,
          start_time_ms: new Date(time).toISOString(),
          end_time_ms: String(time),
        },
      ],
    },
  });
  return {
    captions,
    loop,
    session,
    event,
    at: (value) => {
      now = value;
    },
    get now() {
      return now;
    },
    ingest: (events) => captions.ingest({ meetingId: id, events }),
  };
}
test('native captions preserve real speakers, deduplicate, revise and filter Nexus without opening ASR', async (t) => {
  const s = setup(t);
  s.loop.push(Buffer.alloc(6400));
  s.ingest([s.event('周四交付')]);
  s.ingest([s.event('周四交付')]);
  assert.equal(s.session.latestTranscript().length, 1);
  s.ingest([s.event('周五交付')]);
  assert.equal(s.session.latestTranscript().length, 1);
  assert.match(s.session.latestTranscript()[0].payload.text, /周五/);
  s.ingest([s.event('Nexus，自己触发自己？', 'self', 'nexus')]);
  assert.equal(s.session.latestTranscript().length, 1);
  s.ingest([s.event('Nexus，刚才决定周几交付？', 'q')]);
  s.at(s.now + 1300);
  s.loop.tick();
  await s.session.current.done;
  assert.equal(s.session.current.status, 'completed');
  assert.equal(s.captions.state().selfFiltered, 1);
  assert.equal(s.captions.state().duplicates, 1);
});
test('native captions reject cross-meeting data and ignore history before relay; stale speech never wakes', (t) => {
  const s = setup(t);
  s.ingest([s.event('Nexus，旧问题？', 'old', 'human', s.now - 1000)]);
  assert.equal(s.session.latestTranscript().length, 0);
  const bad = s.event('Nexus，跨会问题？');
  bad.payload.meeting.id = '1111111111111111111';
  assert.throws(() => s.ingest([bad]));
  assert.equal(s.session.latestTranscript().length, 0);
  const at = s.now;
  s.at(at + 62000);
  s.ingest([s.event('Nexus，迟到的问题？', 'late', 'human', at)]);
  s.at(s.now + 1300);
  s.loop.tick();
  assert.equal(s.session.current, null);
  assert.equal(s.session.latestTranscript().length, 1);
});
test('a live named question delayed thirteen seconds by Feishu can still wake', async (t) => {
  const s = setup(t),
    at = s.now;
  s.at(at + 13000);
  s.ingest([s.event('Nexus，刚才决定周几交付？', 'delayed', 'human', at)]);
  s.at(s.now + 1300);
  s.loop.tick();
  await s.session.current.done;
  assert.equal(s.session.current.status, 'completed');
});
test('a relay outage returns to ASR; recovery discards overlap and does not replay a pending wake', (t) => {
  const s = setup(t);
  s.ingest([s.event('Nexus，刚才决定周几交付？')]);
  const at = s.now;
  s.at(at + 7000);
  s.captions.tick();
  assert.equal(s.loop.inputMode, 'asr');
  s.loop.tick();
  assert.equal(s.session.current, null);
  s.ingest([s.event('Nexus，刚才决定周几交付？', 'overlap', 'human', at + 2000)]);
  assert.equal(s.loop.inputMode, 'feishu_native');
  assert.equal(s.session.latestTranscript().length, 1);
  s.captions.stop();
  assert.throws(() => s.ingest([]));
});
test('dual input recovers missed captions without losing boundary, duplicating or submitting questions', (t) => {
  const s = setup(t);
  s.loop.lowLatencyQuestions = true;
  const start = s.now;
  s.ingest([s.event('之前周四交付', 'before')]);
  s.at(start + 7000);
  s.captions.tick();
  assert.equal(s.loop.inputMode, 'asr');
  s.captions.start({ meetingId: id, meetingNo: no });
  assert.equal(s.captions.connection.startedAt, start);
  assert.equal(s.loop.inputMode, 'asr');
  s.ingest([
    s.event('之前周四交付', 'before', 'human', start),
    s.event('Nexus，改成周五了吗？', 'missed', 'human', start + 3000),
  ]);
  assert.equal(s.session.latestTranscript().length, 2);
  assert.equal(s.loop.metrics.questions, 0);
  assert.equal(s.loop.inputMode, 'feishu_native');
  assert.equal(s.captions.metrics.duplicates, 1);
  s.ingest([s.event('Nexus，改成周五了吗？', 'missed', 'human', start + 3000)]);
  assert.equal(s.session.latestTranscript().length, 2);
  assert.equal(s.loop.metrics.questions, 0);
});

import { contextOnlyLoop } from '../packages/meeting/src/native-captions.mjs';
test('fast/slow context loop accepts caption batches, keeps speaker names, and survives outages', (t) => {
  let now = 1792124000000;
  const store = new MeetingStore();
  t.after(() => store.close());
  const session = new MeetingSession(store, store.create().id, { clock: () => now });
  const captions = new NativeCaptions({
    loop: contextOnlyLoop(() => session),
    meetingNo: no,
    selfId: 'nexus',
    clock: () => now,
    leaseMs: 15000,
  });
  captions.start({ meetingId: id, meetingNo: no });
  const ev = (text, sentence, time = now) => ({
    payload: {
      meeting: { id, meeting_no: no },
      activity_event_type: 'transcript_received',
      transcript_received_items: [
        {
          sentence_id: sentence,
          speaker: { id: 'ou_x', user_name: '林知远' },
          text,
          start_time_ms: String(time - 1000),
          end_time_ms: String(time),
        },
      ],
    },
  });
  captions.ingest({ meetingId: id, events: [] });
  now += 2000;
  captions.ingest({ meetingId: id, events: [ev('本月有几个 Mission？', 's1')] });
  assert.equal(captions.state().received, 1);
  assert.equal(session.latestTranscript()[0].payload.participantName, '林知远');
  now += 20000;
  captions.tick();
  now += 1000;
  captions.ingest({ meetingId: id, events: [ev('谁负责灯塔项目？', 's2')] });
  assert.equal(captions.state().received, 2);
});
