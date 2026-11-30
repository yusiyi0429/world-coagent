// Nexus push-to-talk helper for the Mac that has the keyboard mic.
//   node apps/ptt-client/main.mjs --learn        press the button once to see its key code
//   node apps/ptt-client/main.mjs --key 105      hold the button to talk to Nexus, release to get the answer
//   node apps/ptt-client/main.mjs --key 45 --mods ctrl --stop-key 46 --stop-mods ctrl
//                                           ⌃N talks, ⌃M makes Nexus stop at once (the keyboard mic's ✗ button)
//   node apps/ptt-client/main.mjs --install --key 45 --mods ctrl --stop-key 46 --stop-mods ctrl
//                                           run it in the background from login (macOS launchd); --uninstall removes it.
//                                           As a service, calling the name stays on; a press switches to the button
//                                           and 10 minutes without a press switches back.
// The key tap (apps/ptt-client/KeyTap.swift) is compiled on first use into ~/.nexus-ptt/keytap.
// Presses travel over the same SSH relay the watcher uses; nothing is exposed on the server.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { RelayTransport } from './ssh-relay.mjs';
import { LABEL, buildPlist, createModeKeeper } from './service.mjs';

const args = process.argv.slice(2),
  learn = args.includes('--learn'),
  install = args.includes('--install'),
  uninstall = args.includes('--uninstall');
const fromStdin = args.includes('--from-stdin'),
  keepVoice = args.includes('--keep-voice-wake');
const keyIndex = args.indexOf('--key'),
  key = keyIndex >= 0 ? args[keyIndex + 1] : process.env.NEXUS_PTT_KEY;
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] || '' : '';
};
const mods = option('--mods'),
  stopKey = option('--stop-key') || process.env.NEXUS_PTT_STOP_KEY || '',
  stopMods = option('--stop-mods');
if ((!learn && !uninstall && !/^\d{1,4}$/.test(key || '')) || (stopKey && !/^\d{1,4}$/.test(stopKey))) {
  console.error(
    '用法：node apps/ptt-client/main.mjs --learn   或   node apps/ptt-client/main.mjs --key <键码> [--mods ctrl] [--stop-key <键码> --stop-mods ctrl]',
  );
  process.exit(2);
}
if (stopKey && stopKey === key && stopMods === mods) {
  console.error('停止键不能和说话键相同');
  process.exit(2);
}

const source = fileURLToPath(new URL('./KeyTap.swift', import.meta.url)),
  dir = join(homedir(), '.nexus-ptt'),
  binary = join(dir, 'keytap');
const keyArgs = [
  '--key',
  key,
  ...(mods ? ['--mods', mods] : []),
  ...(stopKey ? ['--stop-key', stopKey, ...(stopMods ? ['--stop-mods', stopMods] : [])] : []),
];
const plistPath = join(homedir(), 'Library', 'LaunchAgents', LABEL + '.plist'),
  domain = 'gui/' + process.getuid();
const launchctl = (...a) => {
  try {
    execFileSync('launchctl', a, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
// The service runs as keytap's child and reads its lines on stdin; keytap is already built.
if (!fromStdin && !uninstall && (!existsSync(binary) || statSync(binary).mtimeMs < statSync(source).mtimeMs)) {
  mkdirSync(dir, { recursive: true });
  console.log('正在编译按键小助手……');
  execFileSync('swiftc', ['-O', source, '-o', binary], { stdio: 'inherit' });
  if (existsSync(plistPath)) console.log('按键程序重新编译过：需要在「辅助功能」里重新勾选 ' + binary + '。');
}
if (install) {
  const log = join(homedir(), 'Library', 'Logs', 'nexus-ptt.log');
  // A key of its own (no passphrase, so it works right after a reboot). On the server it is limited to a forced
  // command that can only relay /ptt and /wake-mode: see ~/.nexus-ptt-relay.sh and authorized_keys there.
  const relayKey = join(dir, 'relay_ed25519'),
    env = existsSync(relayKey) ? { NEXUS_SSH_KEY: relayKey } : {};
  writeFileSync(
    plistPath,
    buildPlist({
      keytap: binary,
      node: process.execPath,
      script: fileURLToPath(import.meta.url),
      args: keyArgs,
      workingDirectory: fileURLToPath(new URL('.', import.meta.url)),
      log,
      env,
    }),
  );
  if (!env.NEXUS_SSH_KEY)
    console.log('提示：没有找到专用钥匙 ' + relayKey + '，后台服务会用你的 SSH 钥匙；电脑重启后若钥匙有口令会连不上。');
  launchctl('bootout', domain + '/' + LABEL);
  if (!launchctl('bootstrap', domain, plistPath)) {
    console.error('启动后台服务失败，请把这段输出发给 Claude。');
    process.exit(1);
  }
  console.log('已装好：登录后自动在后台运行，日志在 ' + log + '。');
  console.log(
    '第一次需要在「系统设置 > 隐私与安全性 > 辅助功能」里点 +，添加 ' +
      binary +
      '（按 ⌘⇧G 输入这个路径），并打开开关。',
  );
  console.log('之前在终端里手动开的小助手请先关掉（Ctrl-C），否则两个会同时响应按键。');
  process.exit(0);
}
if (uninstall) {
  const removed = launchctl('bootout', domain + '/' + LABEL);
  rmSync(plistPath, { force: true });
  // Give Nexus its name wake-up back in case the service had switched to the button.
  const relay = new RelayTransport({ paths: ['/wake-mode'], timeoutMs: 4000 });
  await relay.send('/wake-mode', { mode: 'voice' }).catch(() => {});
  relay.close();
  console.log(removed ? '已卸载后台服务，Nexus 恢复叫名字唤醒。' : '没有在运行的后台服务；已清理。');
  process.exit(0);
}
let quitting = false,
  tap = null,
  lines;
if (fromStdin) {
  lines = createInterface({ input: process.stdin });
} else {
  tap = spawn(binary, learn ? ['--learn'] : keyArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
  tap.on('exit', (code) => {
    if (quitting) return;
    if (code === 3) console.error('需要在「系统设置 > 隐私与安全性 > 辅助功能」里允许当前终端，然后重新运行。');
    process.exit(code ?? 1);
  });
  lines = createInterface({ input: tap.stdout });
}
if (learn) {
  lines.on('line', (line) =>
    console.log(
      line.startsWith('key ')
        ? '按键码：' + line.split(' ')[1] + (line.split(' ')[2] ? '（同时按着 ' + line.split(' ')[2] + '）' : '')
        : line.startsWith('modifier ')
          ? '按键码：' + line.split(' ')[1] + '（修饰键，如 ⌘ ⌥ ⇧）'
          : line.startsWith('system ')
            ? '系统事件：' + line.slice(7) + '（把这一行发给 Claude）'
            : line,
    ),
  );
} else {
  const relay = new RelayTransport({
    paths: ['/ptt', '/wake-mode'],
    timeoutMs: 4000,
    onEvent: (e) => {
      if (e.type === 'relay.disconnected') console.log('连接断开，下一次按键会自动重连');
    },
  });
  const send = async (path, body) => {
    const t = Date.now();
    try {
      await relay.send(path, body);
      return Date.now() - t;
    } catch (error) {
      console.log('发送失败：' + error.message);
      return null;
    }
  };
  const keeper = createModeKeeper({ send: (path, body) => relay.send(path, body), keepVoice });
  // Manual run: switch Nexus to push-to-talk now (this also warms the connection before the first press).
  // Service: leave the name wake-up on until the button is pressed.
  if (keepVoice)
    console.log(
      new Date().toLocaleString() + ' 后台服务已启动：叫名字唤醒保持开启，按麦克风键时切到按键模式，10 分钟不按切回。',
    );
  else {
    const t = Date.now();
    keeper
      .start()
      .then(() =>
        console.log(
          '已连上 Nexus（按键模式），往返 ' +
            (Date.now() - t) +
            ' 毫秒。按住按钮说话、松开回答；或者点一下开始、说完再点一下。' +
            (stopKey ? '按停止键让 Nexus 立刻停下。' : ''),
        ),
      )
      .catch((error) => console.log('发送失败：' + error.message));
  }
  // A Nexus restart (deploy) falls back to voice wake-up; re-assert push-to-talk every 30 s while in use.
  setInterval(() => {
    keeper.tick({ open }).catch(() => {});
  }, 30000);
  // Hold (> 300 ms): talk while held, release answers. Tap: first tap starts, next tap answers.
  // Button apps such as Ulanzi Studio often send a hotkey as an instant down+up, so taps must work.
  // A forgotten open question ends by itself after 60 s.
  const HOLD_MS = 300,
    MAX_OPEN_MS = 60000;
  let open = false,
    openedAt = 0,
    toggled = false,
    ignoreUp = false,
    guard = null;
  const start = async () => {
    open = true;
    openedAt = Date.now();
    toggled = false;
    clearTimeout(guard);
    guard = setTimeout(() => {
      if (open) {
        console.log('超过 60 秒没结束，自动收尾');
        finish();
      }
    }, MAX_OPEN_MS);
    await keeper.beforePress().catch((error) => console.log('发送失败：' + error.message));
    const ms = await send('/ptt', { action: 'down' });
    if (ms != null) console.log(new Date().toLocaleTimeString() + ' Nexus 在听，请说（' + ms + ' 毫秒）');
  };
  const finish = async () => {
    open = false;
    toggled = false;
    clearTimeout(guard);
    const ms = await send('/ptt', { action: 'up' });
    if (ms != null) console.log(new Date().toLocaleTimeString() + ' 说完了，Nexus 开始回答（' + ms + ' 毫秒）');
  };
  // Stop key: Nexus stops at once; an open question from this helper is dropped too.
  const hush = async () => {
    open = false;
    toggled = false;
    ignoreUp = false;
    clearTimeout(guard);
    const ms = await send('/ptt', { action: 'stop' });
    if (ms != null) console.log(new Date().toLocaleTimeString() + ' 已让 Nexus 停下（' + ms + ' 毫秒）');
  };
  lines.on('line', (line) => {
    if (line === 'stop') {
      hush();
      return;
    }
    if (line === 'down') {
      if (!open) start();
      else if (toggled) {
        ignoreUp = true;
        finish();
      }
    }
    if (line === 'up') {
      if (ignoreUp) {
        ignoreUp = false;
        return;
      }
      if (!open) return;
      if (Date.now() - openedAt >= HOLD_MS) finish();
      else {
        toggled = true;
        console.log('（点按模式：说完再点一下按钮）');
      }
    }
  });
  // Quitting the helper gives Nexus back its voice wake-up ("Nexus，……").
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    tap?.kill();
    await keeper.stop().catch(() => {});
    console.log('已退出，Nexus 恢复叫名字唤醒。');
    relay.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, quit);
  // As keytap's child: keytap went away (service stopped or restarted).
  if (fromStdin) lines.on('close', quit);
}
