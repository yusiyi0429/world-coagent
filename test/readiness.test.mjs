import test from 'node:test';
import assert from 'node:assert/strict';
import { readinessDecision } from '@nexus/dialogue/fast-readiness.mjs';

const sources = [{ id: 's1', text: '测试接口计划周五交付。暂未验收。' }];
const decide = (patch) =>
  readinessDecision(
    JSON.stringify({
      action: 'answer',
      confidence: 0.99,
      answer: '测试接口计划周五交付。',
      evidence: [{ id: 's1', quote: '测试接口计划周五交付。' }],
      ...patch,
    }),
    sources,
  );

test('fast release requires complete source quotes and an extractive answer', () => {
  assert.equal(decide({}).action, 'answer');
  assert.equal(decide({ answer: '测试接口已经交付。' }).action, 'think');
  assert.equal(decide({ evidence: [{ id: 'unknown', quote: '测试接口计划周五交付。' }] }).action, 'think');
  assert.equal(decide({ answer: '已验收。', evidence: [{ id: 's1', quote: '已验收。' }] }).action, 'think');
  assert.equal(decide({ confidence: 0.5 }).action, 'think');
});

test('a quote cannot discard the negation from a source sentence', () => {
  const result = readinessDecision(
    JSON.stringify({
      action: 'answer',
      confidence: 1,
      answer: '已经验收。',
      evidence: [{ id: 's2', quote: '已经验收。' }],
    }),
    [{ id: 's2', text: '这不代表已经验收。' }],
  );
  assert.equal(result.action, 'think');
});
