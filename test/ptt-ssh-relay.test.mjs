import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { RelayTransport, relayBackoff } from '../apps/ptt-client/ssh-relay.mjs';
function fake() {
  const c = new EventEmitter();
  c.stdin = new PassThrough();
  c.stdout = new PassThrough();
  c.stderr = new PassThrough();
  c.kill = () => {
    c.killed = true;
  };
  return c;
}
const turn = () => new Promise((r) => setImmediate(r));
test('timeout reconnects and stale acknowledgement cannot complete next request', async () => {
  const children = [],
    events = [];
  const t = new RelayTransport({
    target: 'deploy@relay.test',
    paths: ['/native-events'],
    timeoutMs: 25,
    spawnProcess: () => {
      const c = fake();
      children.push(c);
      return c;
    },
    onEvent: (e) => events.push(e),
  });
  const a = t.send('/native-events');
  await turn();
  const old = JSON.parse(children[0].stdin.read().toString());
  await assert.rejects(a, /ack_timeout/);
  assert.equal(children[0].killed, true);
  let completed = false;
  const b = t.send('/native-events').then(() => {
    completed = true;
  });
  await turn();
  const next = JSON.parse(children[1].stdin.read().toString());
  children[0].stdout.write(JSON.stringify({ id: old.id, ok: true }) + '\n');
  await turn();
  assert.equal(completed, false);
  children[1].stdout.write(JSON.stringify({ id: next.id, ok: true }) + '\n');
  await b;
  assert.equal(children.length, 2);
  t.close();
});
test('process exits reject in-flight request and next send reconnects', async () => {
  const children = [];
  const t = new RelayTransport({
    target: 'deploy@relay.test',
    paths: ['/roster-state'],
    spawnProcess: () => {
      const c = fake();
      children.push(c);
      return c;
    },
  });
  const a = t.send('/roster-state');
  await turn();
  children[0].emit('exit', 255);
  await assert.rejects(a);
  const b = t.send('/roster-state');
  await turn();
  const q = JSON.parse(children[1].stdin.read().toString());
  children[1].stdout.write(JSON.stringify({ id: q.id, ok: true }) + '\n');
  await b;
  t.close();
  await assert.rejects(t.send('/roster-state'), /closed/);
});
test('concurrent jobs serialize requests and rejected response does not poison queue', async () => {
  const c = fake(),
    t = new RelayTransport({ target: 'deploy@relay.test', paths: ['/native-events'], spawnProcess: () => c });
  const a = t.send('/native-events'),
    b = t.send('/native-events');
  await turn();
  const q = JSON.parse(c.stdin.read().toString());
  assert.equal(c.stdin.read(), null);
  c.stdout.write(JSON.stringify({ id: q.id, ok: false }) + '\n');
  await assert.rejects(a);
  await turn();
  const r = JSON.parse(c.stdin.read().toString());
  c.stdout.write(JSON.stringify({ id: r.id, ok: true }) + '\n');
  await b;
  t.close();
  assert.equal(relayBackoff(99), 15000);
});
test('the SSH target and container come from configuration, not the source', async () => {
  let argv;
  const c = fake();
  const t = new RelayTransport({
    target: 'deploy@relay.test',
    container: 'demo',
    paths: ['/ptt'],
    spawnProcess: (cmd, args) => {
      argv = [cmd, ...args];
      return c;
    },
  });
  const a = t.send('/ptt', { action: 'down' });
  await turn();
  const q = JSON.parse(c.stdin.read().toString());
  c.stdout.write(JSON.stringify({ id: q.id, ok: true }) + '\n');
  await a;
  t.close();
  assert.equal(argv[0], 'ssh');
  assert.ok(argv.includes('deploy@relay.test'));
  assert.match(argv.at(-1), /^sudo -n docker exec -i 'demo' node -e /);
  assert.throws(() => new RelayTransport({ target: '', paths: ['/ptt'] }).connect(), /NEXUS_PTT_SSH_TARGET/);
});
