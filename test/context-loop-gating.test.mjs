import test from 'node:test';
import assert from 'node:assert/strict';
import { contextOnlyLoop, NativeCaptions } from '../packages/meeting/src/native-captions.mjs';
import { MeetingStore } from '../packages/session/src/store.mjs';
import { MeetingSession } from '../packages/session/src/session.mjs';

function newSession(t, clock = () => 1792124000000) {
  const store = new MeetingStore();
  t.after(() => store.close());
  return new MeetingSession(store, store.create().id, { clock });
}

// 门控语义：session 忽略的条目（event.id 为 null，如 reset 后早于新上下文的迟到转录）
// 不得触发 onEntry——纠错与 agent 回调不得看到未被接纳的转录。
test('contextOnlyLoop 对被忽略的条目不调用 onEntry', (t) => {
  const session = newSession(t);
  const now = 1792124000000;
  session.transcript({
    participantId: 'p',
    participantName: '甲',
    text: '旧内容',
    startMs: now,
    endMs: now,
    final: true,
  });
  // resetContext 之后，startMs 早于新上下文起点的迟到条目会被 session 忽略
  session.resetContext('local_reset');
  const seen = [];
  const loop = contextOnlyLoop(
    () => session,
    (entry) => seen.push(entry),
  );
  const event = loop.transcript({
    participantId: 'p',
    participantName: '甲',
    text: '迟到内容',
    startMs: now - 1000,
    endMs: now,
    final: true,
  });
  assert.equal(event.id, null);
  assert.equal(seen.length, 0, '被忽略的条目不得触发 onEntry');
  // 被接纳的条目照常触发一次
  const accepted = loop.transcript({
    participantId: 'p',
    participantName: '甲',
    text: '新内容',
    startMs: now + 5000,
    endMs: now + 6000,
    final: true,
  });
  assert.notEqual(accepted.id, null);
  assert.equal(seen.length, 1);
});

// 回调归属（bindMeeting 的绑定世代模式，见 apps/feishu/runtime.mjs）：绑定切换后，
// 旧回环迟到的字幕只写回来源 session，绝不写入新会议的 session，也不触发新绑定的纠错回调。
test('旧绑定的迟到字幕写回来源会议且不触发新绑定的回调', (t) => {
  let bindingGeneration = 0;
  const now = 1792124000000;
  const clock = () => now;
  const seen = [];
  // 与 runtime.mjs bindMeeting 相同的构造方式：创建时捕获世代，写 session 前复核
  const bind = () => {
    bindingGeneration++;
    const generation = bindingGeneration;
    const boundSession = newSession(t, clock);
    const loop = contextOnlyLoop(
      () => boundSession,
      (entry) => {
        if (generation !== bindingGeneration) return;
        seen.push({ generation, entry });
      },
    );
    return { generation, loop, session: boundSession };
  };
  const first = bind();
  const second = bind();
  const captions = new NativeCaptions({
    loop: first.loop,
    meetingNo: '100000008',
    selfId: 'nexus',
    clock,
    leaseMs: 15000,
  });
  captions.start({ meetingId: '7700000000000000102', meetingNo: '100000008', startedAt: now - 2000 });
  // 逆序完成：旧绑定的 hydration/迟到批次在新绑定发布后才到达
  captions.ingest({
    meetingId: '7700000000000000102',
    events: [
      {
        payload: {
          meeting: { id: '7700000000000000102', meeting_no: '100000008' },
          activity_event_type: 'transcript_received',
          transcript_received_items: [
            {
              sentence_id: 's1',
              speaker: { id: 'ou_old', user_name: '旧会参会人' },
              text: '旧会议的迟到发言',
              start_time_ms: String(now - 2500),
              end_time_ms: String(now - 1500),
            },
          ],
        },
      },
    ],
  });
  assert.equal(first.session.latestTranscript().length, 1, '迟到审计写回来源会议');
  assert.equal(second.session.latestTranscript().length, 0, '绝不写入新会议的 session');
  assert.equal(seen.length, 0, '旧世代的纠错/agent 回调必须被跳过');
});
