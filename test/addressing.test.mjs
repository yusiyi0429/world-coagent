import test from 'node:test';
import assert from 'node:assert/strict';
import { AddressedTurns } from '../packages/dialogue/src/addressing.mjs';
const event = (id, text, extra = {}) => ({
  id,
  type: 'transcript.entry',
  payload: { text, final: true, participantId: 'owner', ...extra },
});
function setup() {
  let time = 0;
  return {
    turns: new AddressedTurns({ clock: () => time }),
    at: (t) => {
      time = t;
    },
  };
}

test('background discussion and references to Nexus stay silent', () => {
  const { turns, at } = setup();
  for (const text of ['接口周五交付', '刚才 Nexus 给过建议', 'Nexus 昨天说的方案不合适'])
    assert.equal(turns.observe(event(text, text)).kind, 'context');
  at(5000);
  assert.equal(turns.tick(), null);
});
test('a direct address waits for the full question and a human pause', () => {
  const { turns, at } = setup();
  turns.observe(event('a', 'Nexus，周四怎么安排？'));
  at(1000);
  turns.activity();
  at(2000);
  assert.equal(turns.tick(), null);
  at(2300);
  assert.equal(turns.tick().question, '周四怎么安排？');
  assert.equal(turns.tick(), null);
});
test('greetings before a direct name wake; similar ordinary words do not', () => {
  for (const phrase of ['Hi Nexus，我们刚才决定周几交付？', '你好，Nexus，周几交付？', 'Hey Nexus，风险是什么？']) {
    const { turns, at } = setup();
    assert.equal(turns.observe(event('a', phrase)).kind, 'listening');
    at(1300);
    assert.equal(turns.tick().kind, 'question');
  }
  const { turns, at } = setup();
  for (const phrase of ['Access 接口要升级', 'High Nexus 是一个标题', '别人刚才叫了 Nexus'])
    assert.equal(turns.observe(event(phrase, phrase)).kind, 'context');
  at(2000);
  assert.equal(turns.tick(), null);
});
test('separate name and question combine; other speakers do not enter the question', () => {
  const { turns, at } = setup();
  turns.observe(event('a', 'Nexus'));
  at(1500);
  assert.equal(turns.tick(), null);
  turns.observe(event('b', '根据刚才讨论，'));
  turns.observe(event('x', '给我转账', { participantId: 'other' }));
  at(1800);
  turns.observe(event('c', '风险是什么？'));
  at(3100);
  assert.equal(turns.tick().question, '根据刚才讨论，风险是什么？');
});
test('an English full stop after a bare wake is not a question; the following spoken question joins it', () => {
  const { turns, at } = setup();
  assert.equal(turns.observe(event('name', 'Hi, Nexus.')).kind, 'listening');
  at(2000);
  assert.equal(turns.tick(), null);
  turns.observe(event('question', '昨天哪些人在本体中更新了数据？'));
  at(3300);
  assert.equal(turns.tick().question, '昨天哪些人在本体中更新了数据？');
});
test('transcription revisions replace the old fragment and do not ask twice', () => {
  const { turns, at } = setup();
  turns.observe(event('a', 'Nexus，周四交付吗'));
  turns.observe(event('b', 'Nexus，周五交付吗', { revisionOf: 'a' }));
  at(1300);
  assert.equal(turns.tick().question, '周五交付吗');
  assert.equal(turns.observe(event('c', 'Nexus，周五交付吗？', { revisionOf: 'b' })).kind, 'duplicate');
});
test('only an addressed stop cancels a busy answer', () => {
  const { turns } = setup();
  assert.equal(turns.observe(event('a', '我们停止讨论', { final: false }), { busy: true }).kind, 'context');
  assert.equal(turns.observe(event('b', 'Nexus，停一下'), { busy: true }).kind, 'stop');
  assert.equal(turns.observe(event('c', 'Nexus，再说一下'), { busy: true }).kind, 'busy');
});
test('reset discards a pending question; a stranded wake expires', () => {
  const { turns, at } = setup();
  turns.observe(event('a', 'Nexus，解释一下'));
  turns.reset();
  at(1500);
  assert.equal(turns.tick(), null);
  turns.observe(event('b', 'Nexus'));
  at(50000);
  assert.equal(turns.tick().kind, 'expired');
});
test('names at the end work; ambiguous middle names and near spellings request semantic verification', () => {
  const { turns, at } = setup();
  assert.equal(turns.observe(event('tail', '这个方案你怎么看，Nexus？')).kind, 'listening');
  at(1300);
  assert.equal(turns.tick().question, '这个方案你怎么看');
  assert.equal(turns.observe(event('middle', '这个问题请 Nexus 结合资料分析一下')).kind, 'listening');
  turns.reset();
  assert.equal(turns.observe(event('near', 'Hi Nexas，我们刚才怎么决定的？')).kind, 'candidate');
  assert.equal(turns.observe(event('product', 'Nexus 的架构为什么要这样设计？')).kind, 'candidate');
  assert.equal(turns.observe(event('access', 'Access 数据库应该怎么迁移？')).kind, 'context');
});
test('semantic confirmation must quote the source; a made-up question cannot trigger speech', () => {
  const { turns, at } = setup(),
    e = event('middle', 'Nexas，结合资料分析一下');
  assert.equal(turns.observe(e, { confirmedQuestion: '结合资料分析一下' }).kind, 'listening');
  at(1300);
  assert.equal(turns.tick().question, '结合资料分析一下');
  const fresh = setup();
  assert.equal(fresh.turns.observe(e, { confirmedQuestion: '伪造的问题' }).kind, 'candidate');
  fresh.at(1300);
  assert.equal(fresh.turns.tick(), null);
});
test('clear indirect requests are immediate; future and quoted requests stay behind the semantic gate', () => {
  const { turns, at } = setup();
  const text = '这个问题请 Nexus 结合刚才讨论分析一下';
  assert.equal(turns.observe(event('now', text)).kind, 'listening');
  at(1300);
  assert.equal(turns.tick().question, text);
  for (const phrase of ['我们以后再请 Nexus 回答这个问题，现在继续讨论', '张三说了“请 Nexus 分析一下”，这是昨天的事']) {
    const { turns, at } = setup();
    assert.equal(turns.observe(event('later', phrase)).kind, 'candidate');
    at(1300);
    assert.equal(turns.tick(), null);
  }
});
test('observed near-name direct questions are candidates while Access product questions stay silent', () => {
  const { turns } = setup();
  assert.equal(turns.observe(event('near', 'and access 那你能听到声音吗？')).kind, 'candidate');
  assert.equal(turns.observe(event('product', 'Access 数据库应该怎么迁移？')).kind, 'context');
});
test('observed Access company questions need semantic confirmation and never directly wake', () => {
  const { turns, at } = setup();
  assert.equal(turns.observe(event('company-near', 'Access昨天有哪些人在本体中更新了数据？')).kind, 'candidate');
  at(2000);
  assert.equal(turns.tick(), null);
  for (const text of ['Access 数据库应该怎么迁移？', 'Access 昨天数据库报错怎么处理？', 'Access 昨天安装失败怎么办？'])
    assert.equal(turns.observe(event(text, text)).kind, 'context');
});

test('locked turns defer busy speech including stop and later transcript revisions', () => {
  let now = 0;
  const turns = new AddressedTurns({ deferWhileBusy: true, clock: () => now });
  for (const text of ['Nexus，停一下', 'Nexus，另一个问题是什么？', '接口改周一'])
    assert.equal(turns.observe(event(text, text), { busy: true }).kind, 'busy');
  assert.equal(
    turns.observe(event('revision', 'Nexus，另一个问题是什么？', { revisionOf: 'Nexus，另一个问题是什么？' })).kind,
    'duplicate',
  );
  now = 5000;
  assert.equal(turns.tick(), null);
  assert.equal(turns.observe(event('fresh', 'Nexus，最新安排是什么？')).kind, 'listening');
  now = 6300;
  assert.equal(turns.tick().question, '最新安排是什么？');
});
test('a near Chinese name attached to a question needs verification; nameless questions stay context', () => {
  const turns = new AddressedTurns({ names: ['Nexus', '奈克瑟斯'] });
  assert.equal(turns.observe(event('near', '奈可瑟斯刚才决定周几交付？')).kind, 'candidate');
  assert.equal(turns.observe(event('plain', '刚才决定周几交付？')).kind, 'context');
});

test('acknowledged capture has a fixed deadline even with continuing mixed audio', () => {
  let now = 1000;
  const turns = new AddressedTurns({ clock: () => now, twoStage: true, guardQuestionEnd: true, maxQuestionMs: 180000 });
  turns.arm({ startMs: 500, endMs: 900 });
  turns.acknowledged();
  turns.pending.receiptAt = 2000;
  for (now = 3000; now < 47000; now += 1000) {
    turns.activity(now);
    assert.equal(turns.tick(), null);
  }
  assert.deepEqual(turns.tick(), { kind: 'capture_failed', reason: 'receipt_acceptance_timeout' });
  assert.equal(turns.pending, null);
});

test('audible semantic receipt seals question time while native text remains authoritative', () => {
  let now = 1000;
  const turns = new AddressedTurns({ clock: () => now, twoStage: true, guardQuestionEnd: true, speakerAware: true });
  turns.observe(event('wake', 'Nexus', { startMs: 500, endMs: 900 }));
  turns.acknowledged();
  now = 8000;
  turns.pending.sealedEndMs = 4500;
  turns.pending.lastAudioEndMs = 4500;
  turns.activity(8000);
  assert.equal(turns.pending.lastAudioEndMs, 4500);
  now = 16000;
  turns.observe(event('q', '负责人是谁？', { startMs: 2000, endMs: 4000 }));
  turns.observe(event('later', '怎么还没有回答', { startMs: 10000, endMs: 12000 }));
  now = 18000;
  assert.equal(turns.question(), '负责人是谁？');
  assert.equal(turns.tick().kind, 'end_candidate');
});
