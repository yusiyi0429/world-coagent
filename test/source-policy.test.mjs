import test from 'node:test';
import assert from 'node:assert/strict';
import { requestsKnowledge } from '../packages/knowledge/src/source-policy.mjs';
test('ordinary company and meeting questions never opt into knowledge documents', () => {
  for (const question of [
    '公司当前短期战略重点是什么？',
    '按最新进展，本月三个战场哪个风险最大？',
    'Nexus，刚才谁负责、哪天复盘？',
    '只读本体，不查知识库。',
    '不要查文档，按会上刚才说的回答。',
    '知识库太慢是什么原因？',
    '我们要不要建一个知识库？',
    '为什么你去读知识库？',
    '能帮我生成会议纪要吗？',
  ])
    assert.equal(requestsKnowledge(question), false, question);
});
test('an explicit document request permits knowledge for this question only', () => {
  for (const question of [
    '查一下知识库中的战略规划。',
    '请读这份报告再回答。',
    '对照合同原文核实条款。',
    '那份报告里写的截止日期是什么？',
    '总结这份合同。',
  ])
    assert.equal(requestsKnowledge(question), true, question);
  assert.equal(requestsKnowledge('那公司本月目标呢？'), false);
});
