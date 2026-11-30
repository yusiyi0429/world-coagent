import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeetingStore } from '../packages/session/src/store.mjs';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('字符串路径入参仅作投影标签，不落盘不报错', () => {
  const directory = mkdtempSync(join(tmpdir(), 'memory-store-'));
  const store = new MeetingStore(join(directory, 'feishu-meetings.sqlite'));
  const meeting = store.create();
  store.append(meeting.id, 'transcript.entry', { text: '你好' });
  assert.equal(existsSync(join(directory, 'feishu-meetings.sqlite')), false);
  assert.deepEqual(readdirSync(directory), []);
  store.close();
});

test('append 立即返回稳定 id 与递增 seq', () => {
  let now = 1792124000000;
  const store = new MeetingStore(':memory:', { clock: () => now });
  const meeting = store.create();
  const first = store.append(meeting.id, 'transcript.entry', { text: '一' });
  const second = store.append(meeting.id, 'transcript.entry', { text: '二' });
  assert.match(first.id, uuidPattern);
  assert.match(second.id, uuidPattern);
  assert.notEqual(first.id, second.id);
  assert.equal(second.seq, first.seq + 1);
  assert.equal(first.at, now);
  assert.equal(second.at, now);
  assert.deepEqual(Object.keys(first).sort(), ['at', 'id', 'meetingId', 'payload', 'seq', 'type']);
  const stored = store.events(meeting.id).find((e) => e.id === first.id);
  assert.equal(stored.seq, first.seq);
  assert.equal(stored.payload.text, '一');
  store.close();
});

test('events 与 append 顺序一致且返回副本', () => {
  const store = new MeetingStore();
  const meeting = store.create();
  const appended = ['question.opened', 'question.closed', 'answer.started'].map(
    (type) => store.append(meeting.id, type, {}).type,
  );
  const events = store.events(meeting.id);
  assert.deepEqual(
    events.map((e) => e.type),
    ['meeting.created', ...appended],
  );
  events.push(events[0]);
  assert.equal(store.events(meeting.id).length, appended.length + 1);
  store.close();
});

test('close 后 append 抛错', () => {
  const store = new MeetingStore();
  const meeting = store.create();
  store.close();
  assert.throws(() => store.append(meeting.id, 'transcript.entry', {}), /关闭/);
});

test('多会议隔离且 seq 为 meeting 内单调（3.3 不以全局顺序为前提）', () => {
  const store = new MeetingStore();
  const first = store.create();
  const second = store.create();
  const a1 = store.append(first.id, 'transcript.entry', { text: '甲' });
  const b1 = store.append(second.id, 'transcript.entry', { text: '乙' });
  const a2 = store.append(first.id, 'transcript.entry', { text: '丙' });
  const textsOf = (meetingId) =>
    store
      .events(meetingId)
      .filter((e) => e.type === 'transcript.entry')
      .map((e) => e.payload.text);
  assert.deepEqual(textsOf(first.id), ['甲', '丙']);
  assert.deepEqual(textsOf(second.id), ['乙']);
  assert.ok(a2.seq > a1.seq);
  assert.equal(a1.seq, b1.seq);
  const reopened = new MeetingStore();
  const fresh = reopened.create();
  assert.equal(reopened.append(fresh.id, 'transcript.entry', {}).seq, 2);
  reopened.close();
  store.close();
});

test('预留 persistence 注入口（T5 接线后要求注入可用引擎形状）', () => {
  const receipts = [];
  const store = new MeetingStore(':memory:', {
    persistence: {
      submit: (meetingId, plan) => {
        const receipt = { operationId: plan.operationId ?? 'op-' + (receipts.length + 1), meetingId, seq: 1 };
        receipts.push(receipt);
        return { receipt, event: null, duplicate: false };
      },
    },
  });
  const meeting = store.create();
  assert.equal(store.append(meeting.id, 'answer.started', {}).type, 'answer.started');
  assert.equal(receipts.length, 2);
  store.close();
});
