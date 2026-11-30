import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlowBrain, parseSlowBrain, sseEvents } from '../packages/dialogue/src/slow-brain.mjs';

const output = JSON.stringify({ supplement: true, speech: '公开合成回答', chat: '' });
const protocols = ['claude-synthetic', 'responses-synthetic'];
const eventsFor = (model) =>
  model.startsWith('claude')
    ? [{ type: 'content_block_delta', delta: { type: 'text_delta', text: output } }, { type: 'message_stop' }]
    : [
        { type: 'response.created' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: output }] }],
          },
        },
      ];
const responseFor = (model) =>
  new Response(
    eventsFor(model)
      .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
      .join(''),
  );
const config = { key: 'synthetic', base: 'https://synthetic.invalid/v1' };

for (const model of protocols) {
  test(model + ': a transport that ignores abort cannot turn its late response into success', {
    timeout: 1500,
  }, async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const controller = new AbortController();
    const records = [];
    let calls = 0;
    let bodyCancelled = false;
    t.after(() => release.resolve());
    const slow = createSlowBrain({
      ...config,
      model,
      transport: async () => {
        calls++;
        entered.resolve();
        await release.promise;
        const bytes = new TextEncoder().encode(
          eventsFor(model)
            .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
            .join(''),
        );
        return new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(bytes);
            },
            cancel() {
              bodyCancelled = true;
            },
          }),
        );
      },
    });
    const rejected = assert.rejects(
      slow({ question: '公开合成取消', signal: controller.signal, onExecution: (record) => records.push(record) }),
      { code: 'SLOW_CANCELLED' },
    );
    await entered.promise;
    controller.abort();
    release.resolve();
    await rejected;
    assert.equal(calls, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'cancelled');
    assert.equal(records[0].code, 'SLOW_CANCELLED');
    assert.equal(records[0].response.status, 200);
    assert.deepEqual(records[0].response.events, []);
    assert.equal(bodyCancelled, true);
  });

  test(model + ': abort between two events already buffered in one chunk stops the iterator', async () => {
    const controller = new AbortController();
    const iterator = sseEvents(responseFor(model).body, () => {}, controller.signal);
    assert.equal((await iterator.next()).done, false);
    controller.abort();
    await assert.rejects(iterator.next(), { name: 'AbortError' });
  });

  test(model + ': cancellation during parsing is recorded before a successful return', async () => {
    const controller = new AbortController();
    const records = [];
    let calls = 0;
    const slow = createSlowBrain({
      ...config,
      model,
      transport: async () => {
        calls++;
        return responseFor(model);
      },
      parse: (raw) => {
        const parsed = parseSlowBrain(raw);
        controller.abort();
        return parsed;
      },
    });
    await assert.rejects(
      slow({ question: '公开合成取消', signal: controller.signal, onExecution: (record) => records.push(record) }),
      { code: 'SLOW_CANCELLED' },
    );
    assert.equal(calls, 1);
    assert.equal(records[0].status, 'cancelled');
    assert.equal(records[0].code, 'SLOW_CANCELLED');
  });

  for (const winner of ['primary', 'backup']) {
    test(model + ': late ' + (winner === 'primary' ? 'backup' : 'primary') + ' hedge keeps its cancellation fact', {
      timeout: 1500,
    }, async (t) => {
      const backupModel = model.startsWith('claude') ? 'responses-synthetic' : 'claude-synthetic';
      const backupEntered = Promise.withResolvers();
      const primaryRelease = Promise.withResolvers();
      const backupRelease = Promise.withResolvers();
      const allRecords = Promise.withResolvers();
      const records = [];
      t.after(() => {
        primaryRelease.resolve();
        backupRelease.resolve();
      });
      const slow = createSlowBrain({
        ...config,
        model,
        fallbackModel: backupModel,
        hedgeMs: 1,
        hedgeTotalMs: 0,
        transport: async (_url, init) => {
          const sent = JSON.parse(init.body);
          if (sent.model === model) await primaryRelease.promise;
          else {
            backupEntered.resolve();
            await backupRelease.promise;
          }
          return responseFor(sent.model);
        },
      });
      const running = slow({
        question: '公开合成并发取消',
        hedge: true,
        onExecution: (record) => {
          records.push(record);
          if (records.length === 2) allRecords.resolve();
        },
      });
      await backupEntered.promise;
      (winner === 'primary' ? primaryRelease : backupRelease).resolve();
      const result = await running;
      assert.equal(result.metrics.model, winner === 'primary' ? model : backupModel);
      (winner === 'primary' ? backupRelease : primaryRelease).resolve();
      await allRecords.promise;
      assert.equal(records.find((record) => record.channel === winner).status, 'succeeded');
      const loser = records.find((record) => record.channel !== winner);
      assert.equal(loser.status, 'cancelled');
      assert.equal(loser.code, 'SLOW_CANCELLED');
      assert.deepEqual(loser.response.events, []);
    });
  }
}

test('an already aborted signal cancels the buffered stream before emitting its first event', async () => {
  const controller = new AbortController();
  controller.abort();
  const iterator = sseEvents(responseFor(protocols[0]).body, () => {}, controller.signal);
  await assert.rejects(iterator.next(), { name: 'AbortError' });
});

test('abort in the byte callback prevents a buffered event from escaping', async () => {
  const controller = new AbortController();
  const iterator = sseEvents(responseFor(protocols[1]).body, () => controller.abort(), controller.signal);
  await assert.rejects(iterator.next(), { name: 'AbortError' });
});

test('cancelling a pending read rejects instead of ending the iterator successfully', async () => {
  const controller = new AbortController();
  const waiting = Promise.withResolvers();
  const body = new ReadableStream({
    pull() {
      waiting.resolve();
    },
  });
  const iterator = sseEvents(body, () => {}, controller.signal);
  const rejected = assert.rejects(iterator.next(), { name: 'AbortError' });
  await waiting.promise;
  controller.abort();
  await rejected;
});
