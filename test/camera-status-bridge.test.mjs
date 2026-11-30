import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = (name) => readFileSync(new URL('../packages/meeting/src/camera/' + name, import.meta.url), 'utf8');

test('camera bridge polls promptly and keeps only one request outstanding', async () => {
  let tick,
    resolve,
    requests = 0;
  const messages = [];
  runInNewContext(code('bridge.js'), {
    chrome: {
      runtime: {
        sendMessage: () => {
          requests++;
          return new Promise((r) => {
            resolve = r;
          });
        },
      },
    },
    window: { postMessage: (state) => messages.push(state), addEventListener() {} },
    location: { origin: 'https://vc.feishu.cn' },
    setInterval(fn, delay) {
      assert.ok(delay <= 200);
      tick = fn;
    },
  });
  tick();
  tick();
  assert.equal(requests, 1);
  resolve({ label: '可以说了' });
  await new Promise((r) => setImmediate(r));
  assert.equal(messages[0].state.label, '可以说了');
  tick();
  assert.equal(requests, 2);
});
