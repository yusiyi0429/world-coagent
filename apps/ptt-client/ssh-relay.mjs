import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
// One request in flight. A timeout destroys the whole generation, so a late
// acknowledgement can never acknowledge the next request on a new connection.
export class RelayTransport {
  constructor({
    paths,
    spawnProcess = spawn,
    timeoutMs = 8000,
    onEvent = () => {},
    target = process.env.NEXUS_PTT_SSH_TARGET,
    container = process.env.NEXUS_PTT_CONTAINER || 'nexus-feishu-demo',
  }) {
    Object.assign(this, { paths, spawnProcess, timeoutMs, onEvent, target, container });
    this.channel = Promise.resolve();
    this.generation = 0;
    this.closed = false;
  }
  connect() {
    if (this.closed) throw Error('Relay closed');
    if (this.child) return;
    const remote = `const {readFile}=require('node:fs/promises');const {createInterface}=require('node:readline');(async()=>{const token=(await readFile('/data/control-token','utf8')).trim();for await(const line of createInterface({input:process.stdin})){let id;try{const request=JSON.parse(line);id=request.id;const {path,body}=request;if(!${JSON.stringify(this.paths)}.includes(path)||(path==='/company-approval'&&body.enabled!==false))throw Error();const r=await fetch('http://127.0.0.1:14682'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});console.log(JSON.stringify({id,ok:r.ok}));}catch{console.log(JSON.stringify({id,ok:false}));}}})()`;
    // The helper runs on the meeting-room Mac and reaches the container over SSH. The SSH target is
    // deployment-specific, so it comes from the environment; the container name matches deployment/compose.yaml.
    const { target, container } = this;
    if (!target) throw Error('Set NEXUS_PTT_SSH_TARGET (user@host) for the push-to-talk relay');
    const child = this.spawnProcess(
      'ssh',
      [
        ...(process.env.NEXUS_SSH_KEY ? ['-i', process.env.NEXUS_SSH_KEY, '-o', 'IdentitiesOnly=yes'] : []),
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5',
        '-o',
        'ServerAliveInterval=5',
        '-o',
        'ServerAliveCountMax=2',
        ...(process.env.NEXUS_SSH_KNOWN_HOSTS ? ['-o', 'UserKnownHostsFile=' + process.env.NEXUS_SSH_KNOWN_HOSTS] : []),
        target,
        'sudo -n docker exec -i ' + quote(container) + ' node -e ' + quote(remote),
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.child = child;
    const generation = ++this.generation;
    this.reader = createInterface({ input: child.stdout });
    child.stderr?.resume();
    child.stdin.on('error', () => this.disconnect(child, 'write_failed'));
    child.on('error', () => this.disconnect(child, 'process_failed'));
    child.on('exit', () => this.disconnect(child, 'disconnected'));
    this.reader.on('line', (line) => {
      if (this.child !== child) return;
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return this.disconnect(child, 'invalid_reply');
      }
      const p = this.pending;
      if (!p || reply.id !== p.id) return;
      this.pending = null;
      clearTimeout(p.timer);
      if (reply.ok) p.resolve();
      else p.reject(Error('Relay request rejected'));
    });
    this.onEvent({ type: 'relay.connecting', generation });
  }
  disconnect(child = this.child, reason = 'disconnected') {
    if (!child || this.child !== child) return;
    this.child = null;
    this.reader?.close();
    this.reader = null;
    child.kill();
    const p = this.pending;
    this.pending = null;
    if (p) {
      clearTimeout(p.timer);
      p.reject(Error(reason));
    }
    this.onEvent({ type: 'relay.disconnected', generation: this.generation, reason });
  }
  send(path, body = {}) {
    const task = this.channel.then(() => {
      this.connect();
      return new Promise((resolve, reject) => {
        const id = randomUUID(),
          child = this.child;
        const timer = setTimeout(() => this.disconnect(child, 'ack_timeout'), this.timeoutMs);
        this.pending = { id, timer, resolve, reject };
        child.stdin.write(JSON.stringify({ id, path, body }) + '\n');
      });
    });
    this.channel = task.catch(() => {});
    return task;
  }
  close() {
    this.closed = true;
    this.disconnect();
  }
}
export const relayBackoff = (failures) => Math.min(15000, 1000 * 2 ** Math.min(Math.max(0, failures - 1), 4));
