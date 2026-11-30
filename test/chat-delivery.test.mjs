import test from 'node:test';
import assert from 'node:assert/strict';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import { postToChat } from './helpers/fast-slow-internals.mjs';

function setup(onChat) {
  const events = [];
  const agent = new FastSlowAgent({
    player: {},
    createRealtime: () => {},
    onChat,
    onEvent: (type, payload) => events.push({ type, payload }),
  });
  const job = {
    answerId: 'synthetic-turn',
    question: '合成问题',
    turn: { preparedContext: { contextId: 'synthetic' } },
  };
  return { agent, events, job };
}

test('accepting a browser outbox message does not claim it was posted to meeting chat', () => {
  const { agent, events, job } = setup(() => 'outbox-1');
  postToChat(agent, job, '合成消息', 'synthetic');
  assert.equal(
    events.some((event) => event.type === 'chat.posted'),
    false,
  );
  assert.equal(events.find((event) => event.type === 'chat.queued')?.payload.queueId, 'outbox-1');
});

test('only an explicit trusted posted receipt creates a delivered chat fact', async () => {
  const { agent, events, job } = setup(async () => ({
    status: 'posted',
    messageId: 'message-1',
    text: '实际合成正文',
  }));
  postToChat(agent, job, '合成消息', 'synthetic');
  await new Promise((resolve) => setImmediate(resolve));
  const delivery = events.find((event) => event.type === 'answer.delivered')?.payload;
  assert.equal(delivery?.status, 'chat_posted');
  assert.equal(delivery?.channel, 'chat');
  assert.equal(delivery?.text, '实际合成正文');
  assert.equal(delivery?.messageId, 'message-1');
});
