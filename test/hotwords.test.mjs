import test from 'node:test';
import assert from 'node:assert/strict';
import { meetingHotwords, hotwordsFromBrief, legacyRealtimeHotwords } from '../packages/knowledge/src/hotwords.mjs';
import { sessionConfig } from '../packages/dialogue/src/fast-slow.mjs';

test('hotwords cover the confirmed groups, without the rejected words, deduplicated and within limits', () => {
  const words = meetingHotwords({ limit: 100, wake: false });
  for (const w of [
    '责任单元',
    'LTO',
    'Long-Term Outcome',
    'Responsible Entity',
    '能力域',
    'Domain',
    'Battlefield',
    '灯塔项目',
    'Talent & Organization',
    '郑书航',
    '韩立群',
    'Engine & Ontology',
    'M2',
    '天枢',
  ])
    assert.ok(words.includes(w), w);
  for (const w of [
    'PCO',
    'Engine Blueprint',
    'Semantic Component',
    'Content Pact',
    'Realization Logic',
    'Person',
    'Issue',
  ])
    assert.ok(!words.includes(w), w);
  assert.equal(new Set(words.map((w) => w.toLowerCase())).size, words.length);
  assert.ok(words.length <= 100 && words.every((w) => w.length <= 30));
  assert.ok(words.indexOf('郑书航') < words.indexOf('战场'), 'people before generic terms when a cap applies');
});

test('names of new units and owners come from the brief', () => {
  const brief = {
    all: [
      { type: 'ResponsibilityUnit', title: '新战场X', owner: '张三、李四' },
      { type: 'Mission', title: '很长的 Mission', owner: '王五' },
    ],
  };
  assert.deepEqual(hotwordsFromBrief(brief), ['新战场X', '张三', '李四', '王五']);
  assert.ok(meetingHotwords({ brief }).includes('新战场X'));
});

test('realtime session config carries the hotword list', () => {
  const cfg = sessionConfig({ systemRole: 'x', speakingStyle: 'y', hotwords: meetingHotwords({ wake: false }) });
  const sent = cfg.asr.extra.context.hotwords.map((h) => h.word);
  assert.ok(sent.includes('能力域') && sent.includes('Nexus'));
  assert.ok(legacyRealtimeHotwords.includes('Nexus'));
});
