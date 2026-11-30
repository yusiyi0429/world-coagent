import { spawn } from 'node:child_process';
import { mkdtemp, readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createLocalApp } from '../apps/local/app.mjs';

const app = createLocalApp({ config: {}, mode: 'mock' });
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + app.server.address().port;
const profile = await mkdtemp(join(tmpdir(), 'nexus-browser-'));
const chrome =
  process.env.CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
const child = spawn(
  chrome,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    '--autoplay-policy=no-user-gesture-required',
    url,
  ],
  { stdio: 'ignore' },
);
let processError = null;
child.on('error', (error) => {
  processError = error;
});
const exited = new Promise((resolve) => child.once('exit', resolve));
let socket = null;
const errors = [];
const pending = new Map();
let sequence = 0;
async function until(check, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (processError) throw processError;
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  throw new Error('Browser check timed out');
}
function command(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('CDP timeout: ' + method));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error('Browser expression failed');
  return result.result.value;
}
try {
  const port = await until(async () => {
    try {
      return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
    } catch {
      return null;
    }
  });
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const target = targets.find((target) => target.type === 'page');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  socket.on('message', (raw) => {
    const message = JSON.parse(raw);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    if (!message.id) return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  await command('Runtime.enable');
  await command('Page.enable');
  await until(() => evaluate('document.querySelector("#mode")?.textContent === "离线夹具"'));
  await evaluate('document.querySelector("#ask").click()');
  await until(() => evaluate('document.querySelector("#answers").textContent.includes("周五")'));
  await until(() => evaluate('document.querySelector("#events").textContent.includes("slow.finished")'));
  await evaluate(
    'document.querySelector("#context").value="浏览器上下文测试";document.querySelector("#add-context").click()',
  );
  await until(() => evaluate('document.querySelector("#transcript").textContent.includes("浏览器上下文测试")'));
  await evaluate('document.querySelector("#question").value="请分析发布风险";document.querySelector("#ask").click()');
  await until(() => evaluate('document.querySelector("#answers").textContent.includes("建议先核对")'));
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false);
  const output = resolve('.runtime/browser');
  await mkdir(output, { recursive: true });
  const screenshot = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  await writeFile(join(output, 'local-lab.png'), Buffer.from(screenshot.data, 'base64'));
  await evaluate('document.querySelector("#reset").click()');
  await until(() =>
    evaluate(
      'document.querySelector("#answers").textContent === "" && document.querySelector("#transcript").textContent === ""',
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: 'passed',
      fastAnswer: true,
      slowAnswer: true,
      context: true,
      reset: true,
      runtimeErrors: 0,
      screenshot: '.runtime/browser/local-lab.png',
    }),
  );
} finally {
  socket?.close();
  for (const request of pending.values()) clearTimeout(request.timer);
  child.kill('SIGTERM');
  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
  await app.close();
  await rm(profile, { recursive: true, force: true });
}
