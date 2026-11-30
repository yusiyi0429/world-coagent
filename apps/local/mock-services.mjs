import { setTimeout as delay } from 'node:timers/promises';
import { readinessDecision } from '@nexus/dialogue/fast-readiness.mjs';

export const mockSource = {
  id: 'local-fixture@1',
  title: '公开测试夹具',
  version: '1',
  origin: 'feishu_meeting_document',
  classification: 'recorded_content',
  text: '测试接口计划周五交付。周四可以先做只读演示。计划尚未验收。',
};

export function createMockServices() {
  return {
    companyAvailable: () => true,
    retrieve: async () => [structuredClone(mockSource)],
    fastReadiness: async ({ question, sources }) => {
      if (!/何时|什么时候|交付/.test(question)) return { action: 'think', reason: 'mock_analysis_question' };
      return readinessDecision(
        JSON.stringify({
          action: 'answer',
          confidence: 1,
          answer: '测试接口计划周五交付。',
          evidence: [{ id: mockSource.id, quote: '测试接口计划周五交付。' }],
        }),
        sources,
      );
    },
    slowBrain: async ({ question, signal }) => {
      await delay(120, undefined, { signal });
      const analysis = !/何时|什么时候|交付/.test(question);
      return {
        supplement: analysis,
        speech: analysis ? '测试接口计划周五交付，计划尚未验收。建议先核对交付条件，再确定演示范围。' : '',
        chat: '本轮使用公开测试夹具，未调用外部模型。',
        relation: 'new',
        evidence: [{ sourceId: mockSource.id, title: mockSource.title, version: '1', quote: '计划尚未验收。' }],
      };
    },
    synthesize: async (text, { signal, onAudio }) => {
      signal?.throwIfAborted();
      await onAudio(Buffer.alloc(480));
    },
  };
}
