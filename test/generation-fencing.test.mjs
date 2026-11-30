import test from 'node:test';
import assert from 'node:assert/strict';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';
import {
  earlierSummary,
  emitEvent,
  isEarlierSummaryBusy,
  resetEarlierSummary,
  updateEarlierSummary,
} from './helpers/fast-slow-internals.mjs';
import { createLocalApp } from '../apps/local/app.mjs';
import { TextDialog } from '../apps/local/text-dialog.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';

// 竞态复现：earlier summary 的 Promise 链没有任务 token 时，
// resetEarlier 之后旧 Promise 的 finally 会清除新任务的 earlierBusy，旧 then 还会写回旧摘要。
test('resetEarlier 后旧 summary 的 then/finally 不得污染新任务', async (t) => {
  const pending = [];
  let now = 1792124000000;
  const events = [];
  const agent = new FastSlowAgent({
    createRealtime: () => {
      throw Error('本测试不打开实时通道');
    },
    player: { abort: async () => {} },
    retrieve: async () => [],
    transcript: () => [],
    summarizeEarlier: () => new Promise((resolve) => pending.push(resolve)),
    onEvent: (type, payload) => events.push({ type, payload }),
    clock: () => now,
    earlierAfterMs: 60000,
    earlierEveryMs: 0,
    slowTranscriptChars: 800,
  });
  const entries = Array.from({ length: 30 }, (_, i) => ({
    id: 'e' + i,
    startMs: now + i * 3000,
    payload: {
      startMs: now + i * 3000,
      participantName: '甲',
      text: '第' + i + '轮讨论的既定内容' + '细节'.repeat(38),
    },
  }));
  updateEarlierSummary(agent, entries);
  // 第一个摘要任务已启动并占用 busy
  assert.equal(pending.length, 1);
  assert.equal(isEarlierSummaryBusy(agent), true);
  resetEarlierSummary(agent);
  updateEarlierSummary(agent, entries);
  assert.equal(pending.length, 2, '复位后必须能立刻启动新摘要任务');
  assert.equal(isEarlierSummaryBusy(agent), true, '新任务运行中 busy 必须为真');
  // 旧任务的 Promise 在复位之后才完成：不得写回旧摘要、不得发事件、不得清除新任务的 busy
  pending[0]('旧会议的摘要');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(earlierSummary(agent), null, '旧 then 不得写回旧摘要');
  assert.equal(isEarlierSummaryBusy(agent), true, '旧 finally 不得清除新任务的 earlierBusy');
  assert.equal(
    events.some((e) => e.type === 'earlier.summarized'),
    false,
  );
  // 新任务正常完成：写回新摘要并解除 busy
  pending[1]('新会议的摘要');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(earlierSummary(agent).text, '新会议的摘要');
  assert.equal(isEarlierSummaryBusy(agent), false);
  assert.equal(events.filter((e) => e.type === 'earlier.summarized').length, 1);
});

// onEvent 回调抛错必须保留“不向上抛”的语义，但不得无声吞掉：至少留一行结构化日志。
test('emit 对 onEvent 异常保留不抛语义并记录结构化日志', async () => {
  const agent = new FastSlowAgent({
    createRealtime: () => {
      throw Error('本测试不打开实时通道');
    },
    player: { abort: async () => {} },
    retrieve: async () => [],
    transcript: () => [],
    onEvent: () => {
      throw Error('审计写入失败');
    },
  });
  const original = console.error;
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    emitEvent(agent, 'answer.generated', { text: 'x' });
  } finally {
    console.error = original;
  }
  assert.equal(lines.length >= 1, true, '异常不得被无声吞掉');
  assert.match(lines[0], /on_event_callback_failed/);
  assert.match(lines[0], /answer\.generated/);
});

async function setup(t, options = {}) {
  const app = createLocalApp({ config: {}, mode: 'mock', ...options });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const post = (path, body) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { app, base, post };
}

async function until(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('Timed out waiting for an observable state');
}

// 竞态复现：question 的 ensure() 挂起期间进入 reset。旧实现先 await close 再清 agent.rt，
// 临界区跨 await：为旧 token 打开的句柄会在复位后被装回 agent.rt 并泄漏存活。
test('reset 与 question 并发时旧 token 问题不执行且旧句柄被关闭', async (t) => {
  let release;
  const dialogs = [];
  const services = createMockServices();
  services.createRealtime = () => {
    const dialog = new TextDialog({ synthesize: services.synthesize });
    // 只有第一个句柄被挂起，用来构造 reset 与 ensure 并发的交错
    if (dialogs.length === 0) {
      dialog.open = async () => {
        await new Promise((resolve) => {
          release = resolve;
        });
        dialog.ready = true;
        return dialog;
      };
    }
    const close = dialog.close.bind(dialog);
    dialog.close = async () => {
      dialog.closedByTransition = true;
      await close();
    };
    dialogs.push(dialog);
    return dialog;
  };
  const { app, post, base } = await setup(t, { services });
  assert.equal((await post('/api/question', { text: '测试接口何时交付？' })).status, 202);
  await until(() => typeof release === 'function');
  assert.equal((await post('/api/reset', {})).status, 200);
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const state = await (await fetch(base + '/api/state')).json();
  // 旧 token 提交的问题在临界区后不得执行
  assert.equal(
    state.events.some((e) => e.type === 'question.accepted'),
    false,
  );
  // 复位临界区后不得留下存活的旧句柄：必须被关闭且不再被 agent 引用
  assert.equal(dialogs[0].closedByTransition, true, '旧句柄必须被关闭，不得泄漏');
  assert.equal(state.agent.realtimeReady, false, 'agent.rt 不得继续指向旧句柄');
  // 复位后的新问题必须正常完成（清理不得破坏正常链路）
  assert.equal((await post('/api/question', { text: '测试接口何时交付？' })).status, 202);
  await until(async () =>
    (await (await fetch(base + '/api/state')).json()).events.some((e) => e.type === 'answer.generated'),
  );
});

test('local reset from an old generation leaves the current request running', async (t) => {
  let release;
  const services = createMockServices();
  const read = services.retrieve;
  services.retrieve = async (...args) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return read(...args);
  };
  const { post, base } = await setup(t, { services });
  assert.equal((await post('/api/question', { text: '测试接口何时交付？' })).status, 202);
  await until(() => Boolean(release));
  const stale = await post('/api/reset', { bindingGeneration: 99 });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'STALE_BINDING');
  release();
  await until(async () =>
    (await (await fetch(base + '/api/state')).json()).events.some((event) => event.type === 'answer.generated'),
  );
});
