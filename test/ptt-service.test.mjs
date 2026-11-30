import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPlist, createModeKeeper, LABEL } from '../apps/ptt-client/service.mjs';

test('login service: keytap is the launchd program and runs the helper as its child', () => {
  const args = ['--key', '45', '--mods', 'ctrl', '--stop-key', '46', '--stop-mods', 'ctrl'];
  const plist = buildPlist({
    keytap: '/Users/x/.nexus-ptt/keytap',
    node: '/opt/node/bin/node',
    script: '/a & b/tools/nexus-ptt.mjs',
    args,
    workingDirectory: '/a & b',
    log: '/Users/x/Library/Logs/nexus-ptt.log',
  });
  const program = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  assert.equal(program[0], LABEL);
  const argv = program.slice(1, program.indexOf('/a &amp; b'));
  assert.equal(argv[0], '/Users/x/.nexus-ptt/keytap', 'only keytap needs Accessibility');
  assert.deepEqual(argv.slice(1, argv.indexOf('--spawn')), args, 'keytap gets the key flags before --spawn');
  assert.deepEqual(argv.slice(argv.indexOf('--spawn') + 1, argv.indexOf('--spawn') + 5), [
    '/opt/node/bin/node',
    '/a &amp; b/tools/nexus-ptt.mjs',
    '--from-stdin',
    '--keep-voice-wake',
  ]);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  // A valid property list as far as macOS is concerned.
  if (process.platform === 'darwin') {
    const dir = mkdtempSync(join(tmpdir(), 'ptt-'));
    const file = join(dir, 'p.plist');
    writeFileSync(file, plist);
    try {
      execFileSync('plutil', ['-lint', file], { stdio: 'pipe' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('as a service the name wake-up stays on until the button is used, and comes back after 10 idle minutes', async () => {
  let now = 0;
  const sent = [];
  const keeper = createModeKeeper({
    send: async (path, body) => {
      sent.push(body.mode);
    },
    keepVoice: true,
    clock: () => now,
  });
  await keeper.start();
  assert.deepEqual(sent, [], 'nothing switched at login');
  await keeper.tick();
  assert.deepEqual(sent, [], 'idle service never forces push-to-talk');
  await keeper.beforePress();
  await keeper.beforePress();
  assert.deepEqual(sent, ['ptt'], 'first press switches once');
  now += 5 * 60_000;
  await keeper.tick();
  assert.deepEqual(sent, ['ptt', 'ptt'], 're-asserted while in use (survives a Nexus restart)');
  now += 10 * 60_000;
  await keeper.tick({ open: true });
  assert.equal(sent.length, 2, 'never switched back in the middle of a question');
  await keeper.tick();
  assert.deepEqual(sent.at(-1), 'voice');
  assert.equal(keeper.mode, 'voice');
  await keeper.tick();
  await keeper.stop();
  assert.equal(sent.length, 3, 'nothing more once back on the name');
});

test('a manual run keeps the old behaviour: push-to-talk while it runs, name wake-up when it quits', async () => {
  const sent = [];
  const keeper = createModeKeeper({
    send: async (path, body) => {
      sent.push(body.mode);
    },
  });
  await keeper.start();
  await keeper.tick();
  await keeper.beforePress();
  await keeper.stop();
  assert.deepEqual(sent, ['ptt', 'ptt', 'voice']);
});

test('the service carries the dedicated relay key, and the relay then offers only that key', async () => {
  const plist = buildPlist({
    keytap: '/k',
    node: '/n',
    script: '/s',
    args: ['--key', '45'],
    workingDirectory: '/w',
    log: '/l',
    env: { NEXUS_SSH_KEY: '/Users/x/.nexus-ptt/relay_ed25519' },
  });
  assert.match(plist, /<key>NEXUS_SSH_KEY<\/key><string>\/Users\/x\/.nexus-ptt\/relay_ed25519<\/string>/);
  const { RelayTransport } = await import('../apps/ptt-client/ssh-relay.mjs');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const argsFor = (key) => {
    const saved = process.env.NEXUS_SSH_KEY;
    if (key) process.env.NEXUS_SSH_KEY = key;
    else delete process.env.NEXUS_SSH_KEY;
    let got;
    const r = new RelayTransport({
      target: 'deploy@relay.test',
      paths: ['/ptt'],
      spawnProcess: (cmd, a) => {
        got = a;
        const c = new EventEmitter();
        c.stdin = new PassThrough();
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        c.kill = () => {};
        return c;
      },
    });
    r.connect();
    r.close();
    if (saved === undefined) delete process.env.NEXUS_SSH_KEY;
    else process.env.NEXUS_SSH_KEY = saved;
    return got;
  };
  const dedicated = argsFor('/Users/x/.nexus-ptt/relay_ed25519');
  assert.equal(dedicated[dedicated.indexOf('-i') + 1], '/Users/x/.nexus-ptt/relay_ed25519');
  assert.ok(dedicated.join(' ').includes('IdentitiesOnly=yes'), 'agent keys are not offered with the dedicated key');
  assert.ok(!argsFor(null).join(' ').includes('IdentitiesOnly'), 'default behaviour unchanged without it');
});
