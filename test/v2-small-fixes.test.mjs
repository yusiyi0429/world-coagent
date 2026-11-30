import test from 'node:test';
import assert from 'node:assert/strict';
import { WorldReader } from '../packages/session/src/world.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import {
  interceptQuestionWindow,
  settlePreparedSpeech,
  speakQueued,
  useRealtime,
} from './helpers/fast-slow-internals.mjs';

test('World search keeps the requested month separate from the current-month cache', async () => {
  const periods = [];
  const world = new WorldReader({
    client: createWorldClient({
      token: 'fixture',
      origin: 'https://world.test',
      transport: async (url) => {
        const query = new URL(url).searchParams;
        if (query.get('type') === 'Mission') periods.push(query.get('period'));
        return Response.json({ items: [] });
      },
    }),
    clock: () => Date.parse('2026-11-05T08:00:00+08:00'),
  });
  for (const q of ['十月有哪些 Mission', '本月有哪些 Mission', '我说的是十月 Mission']) await world.search(q);
  assert.deepEqual(periods, ['2026-10', '2026-11']);
});

function fixture() {
  const spoken = [],
    windows = [],
    regenerations = [];
  const player = {
    rate: 24000,
    async write(buffer, begin) {
      begin();
      return true;
    },
    async end() {
      return 320;
    },
    async abort() {},
  };
  const agent = new FastSlowAgent({
    player,
    retrieve: async () => [],
    transcript: () => [],
    fastReadiness: async () => ({ action: 'answer', answer: '周五复盘。' }),
    renderPreparedSpeech: async (text, { onAudio }) => {
      spoken.push(text);
      await onAudio(Buffer.alloc(640));
    },
  });
  useRealtime(agent, { ready: true, ragText: (items) => regenerations.push(items), close: async () => {} });
  interceptQuestionWindow(agent, async (_at, reason) => {
    windows.push(reason);
  });
  return { agent, spoken, windows, regenerations };
}

test('verified fast answer is spoken literally without asking the realtime model to rewrite it', async () => {
  const { agent, spoken, regenerations } = fixture();
  try {
    await agent.handleQuestion('哪天复盘？');
    await settlePreparedSpeech(agent);
    assert.deepEqual(spoken, ['周五复盘。']);
    assert.deepEqual(regenerations, []);
  } finally {
    await agent.close();
  }
});

test('finished first Sonnet answer opens a follow-up window unless the question used the keyboard', async () => {
  for (const byButton of [false, true]) {
    const { agent, windows } = fixture();
    try {
      speakQueued(
        agent,
        {
          speech: '正式状态是验收中。',
          firstAnswer: true,
          job: {
            answerId: 'a',
            question: '现在是什么状态？',
            turn: { byButton, timing: {} },
            controller: new AbortController(),
            inputSources: [],
          },
        },
        { queued: false },
      );
      await settlePreparedSpeech(agent);
      assert.deepEqual(windows, byButton ? [] : ['follow_up']);
    } finally {
      await agent.close();
    }
  }
});
