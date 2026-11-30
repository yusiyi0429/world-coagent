import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileTranscripts } from '../packages/session/src/transcript-context.mjs';
const row = (id, source, text, startMs = 10000, endMs = 13000) => ({
  id,
  seq: 1,
  payload: {
    source,
    text,
    startMs,
    endMs,
    final: true,
    participantId: source === 'volc_live' ? 'volc-mixed' : 'person',
    participantName: source === 'volc_live' ? '' : '林舟',
  },
});
test('instant context remains without native captions', () => {
  const a = row('a', 'volc_live', '周五交付');
  assert.deepEqual(reconcileTranscripts([a]), [a]);
});
test('late same text merges once and enriches speaker without mutating snapshot', () => {
  const a = row('a', 'volc_live', '我们决定周五交付接口'),
    b = row('b', 'feishu_native', '我们决定周五交付接口。');
  const snapshot = reconcileTranscripts([a]);
  const result = reconcileTranscripts([a, b]);
  assert.equal(result.length, 1);
  assert.equal(result[0].payload.participantName, '林舟');
  assert.equal(result[0].payload.calibration, 'agreed');
  assert.equal(snapshot[0].payload.source, 'volc_live');
});
test('critical contradiction retains both alternatives', () => {
  const result = reconcileTranscripts([
    row('a', 'volc_live', '我们决定周五交付接口'),
    row('b', 'feishu_native', '我们决定周四交付接口'),
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].payload.calibration, 'conflict');
  assert.match(result[0].payload.text, /周五/);
  assert.match(result[0].payload.text, /周四/);
});
test('repeated content at another time is never merged', () =>
  assert.equal(
    reconcileTranscripts([row('a', 'volc_live', '周五交付'), row('b', 'feishu_native', '周五交付', 20000, 23000)])
      .length,
    2,
  ));
test('ambiguous simultaneous speakers remain separate', () =>
  assert.equal(
    reconcileTranscripts([
      row('a', 'volc_live', '周五交付'),
      row('b', 'feishu_native', '周五交付'),
      row('c', 'feishu_native', '周五交付'),
    ]).length,
    3,
  ));
test('unrelated overlapping speech remains separate', () =>
  assert.equal(
    reconcileTranscripts([row('a', 'volc_live', '预算只有十八万'), row('b', 'feishu_native', '下周再讨论上线')]).length,
    2,
  ));
import { FastWake } from '../packages/dialogue/src/fast-wake.mjs';
test('continuous stream keeps context while wake is disabled and through wake handoff', () => {
  let now = 10000,
    canWake = false,
    callbacks,
    closed = 0,
    wakes = 0;
  const context = [];
  const detector = new FastWake({
    speech: {},
    enabled: () => true,
    wakeEnabled: () => canWake,
    clock: () => now,
    onContext: (e) => {
      context.push(e);
      return { id: 'ctx' + context.length };
    },
    onWake: () => {
      wakes++;
      canWake = false;
      return true;
    },
    createAsr: (_, o) => {
      callbacks = o;
      return {
        push() {},
        close() {
          closed++;
        },
      };
    },
  });
  const pcm = Buffer.alloc(6400);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(1000, i);
  detector.push(pcm, 9800);
  callbacks.onTranscript({ text: '周五交付', startMs: 9800, endMs: 10000, final: true });
  detector.tick();
  assert.equal(wakes, 0);
  assert.equal(context.length, 1);
  canWake = true;
  callbacks.onTranscript({ text: 'Nexus', startMs: 10000, endMs: 10200, final: true });
  now = 10500;
  detector.tick();
  assert.equal(wakes, 1);
  assert.equal(closed, 0);
  callbacks.onTranscript({ text: '接着讨论预算', startMs: 10500, endMs: 11000, final: true });
  assert.equal(context.length, 3);
  assert.equal(context[2].participantId, 'volc-mixed');
  assert.equal(context[2].source, 'volc_live');
  detector.close();
  callbacks.onTranscript({ text: '旧连接迟到', startMs: 10000, endMs: 11000, final: true });
  assert.equal(context.length, 3);
});
test('one ASR utterance aligns to two native sentences', () => {
  const a = row('a', 'volc_live', '蓝桥接口哪天交付？预算是多少？', 10000, 17000);
  const b = row('b', 'feishu_native', '蓝桥接口哪天交付？', 10000, 14000),
    c = row('c', 'feishu_native', '预算是多少？', 14000, 17000);
  const result = reconcileTranscripts([a, b, c]);
  assert.equal(result.length, 1);
  assert.equal(result[0].payload.calibration, 'agreed');
  assert.deepEqual(result[0].payload.evidenceIds, ['a', 'b', 'c']);
});
test('final context from draining old ASR survives new stream but busy speech cannot wake', () => {
  let now = 10000;
  const streams = [],
    context = [];
  let wakes = 0;
  const d = new FastWake({
    speech: {},
    enabled: () => true,
    wakeEnabled: () => false,
    clock: () => now,
    onContext: (e) => {
      context.push(e);
      return { id: 'x' + context.length };
    },
    onWake: () => {
      wakes++;
      return true;
    },
    createAsr: (_, options) => {
      const s = { options, push() {}, close() {} };
      streams.push(s);
      return s;
    },
  });
  const pcm = Buffer.alloc(6400);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(1000, i);
  d.push(pcm, 9800);
  const old = streams[0];
  old.ended = true;
  now = 13000;
  d.push(pcm, 12800);
  old.options.onTranscript({ text: '白鹭周三验收，预算26万元', startMs: 9800, endMs: 10000, final: true });
  assert.equal(context.length, 1);
  assert.equal(context[0].final, true);
  old.options.onTranscript({ text: 'Nexus', startMs: 9800, endMs: 10000, final: true });
  now = 13500;
  d.tick();
  assert.equal(wakes, 0);
  d.stopStream();
  old.options.onTranscript({ text: '旧上下文', startMs: 9800, endMs: 10000, final: true });
  assert.equal(context.length, 2);
});
test('whole-second native endpoints align identical split text with 1843ms boundary drift', () => {
  const a = row('a', 'volc_live', '奈克瑟斯蓝桥接口刚才决定周几交付？预算上限是多少？', 82505, 89843);
  const b = row('b', 'feishu_native', '奈克瑟斯蓝桥接口刚才决定周几交付？', 82000, 86000),
    c = row('c', 'feishu_native', '预算上限是多少？', 87000, 88000);
  const result = reconcileTranscripts([a, b, c]);
  assert.equal(result.length, 1);
  assert.equal(result[0].payload.calibration, 'agreed');
  c.payload.text = '预算上限是不是二十万？';
  assert.equal(reconcileTranscripts([a, b, c]).length, 3);
});
test('exact full group wins over a similar prefix without accepting ambiguous speakers', () => {
  const a = row('a', 'volc_live', '蓝桥接口哪天交付？预算是多少？', 10000, 17000);
  const b = row('b', 'feishu_native', '蓝桥接口哪天交付？', 10000, 15500),
    c = row('c', 'feishu_native', '预算是多少？', 15500, 17000);
  const result = reconcileTranscripts([a, b, c]);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].payload.evidenceIds, ['a', 'b', 'c']);
});
test('fresh question final from draining stream can wake exactly once after next stream starts', () => {
  let now = 10000,
    enabled = true,
    wakes = 0;
  const streams = [];
  const d = new FastWake({
    speech: {},
    enabled: () => true,
    wakeEnabled: () => enabled,
    allowQuestions: true,
    clock: () => now,
    onContext: () => ({ id: 'ctx' }),
    onWake: () => {
      wakes++;
      return true;
    },
    createAsr: (_, options) => {
      const s = { options, push() {}, close() {} };
      streams.push(s);
      return s;
    },
  });
  const pcm = Buffer.alloc(6400);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(1000, i);
  d.push(pcm, 9800);
  const old = streams[0];
  old.ended = true;
  now = 13000;
  d.push(pcm, 12800);
  const e = { text: 'Nexus，负责人是谁？', startMs: 9800, endMs: 12000, final: true };
  old.options.onTranscript(e);
  d.tick();
  assert.equal(wakes, 1);
  old.options.onTranscript(e);
  d.tick();
  assert.equal(wakes, 1);
  enabled = false;
  now = 14000;
  d.push(pcm, 13800);
  enabled = true;
  now = 15000;
  streams[1].options.onTranscript({ text: 'Nexus，预算是多少？', startMs: 13800, endMs: 14000, final: true });
  d.tick();
  assert.equal(wakes, 1);
  d.close();
});
