import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
// Never log raw child output: errors can contain credentials or transcript bodies.
export function relayDiagnostic(value) {
  const out = {};
  for (const k of ['type', 'phase', 'code', 'reason', 'role'])
    if (typeof value?.[k] === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value[k])) out[k] = value[k];
  for (const k of [
    'at',
    'status',
    'durationMs',
    'count',
    'events',
    'apiMs',
    'forwardMs',
    'generation',
    'receivedAt',
    'failures',
  ])
    if (Number.isFinite(value?.[k])) out[k] = value[k];
  for (const k of ['ok', 'cursorAdvanced', 'hasMore']) if (typeof value?.[k] === 'boolean') out[k] = value[k];
  return out;
}
// One request in flight. A timeout destroys the whole generation, so a late
// acknowledgement can never acknowledge the next request on a new connection.
export class RelayTransport {
  constructor({ paths, spawnProcess = spawn, timeoutMs = 8000, onEvent = () => {} }) {
    Object.assign(this, { paths, spawnProcess, timeoutMs, onEvent });
    this.channel = Promise.resolve();
    this.generation = 0;
    this.closed = false;
  }
  connect() {
    if (this.closed) throw Error('Relay closed');
    if (this.child) return;
    const remote = `const {createInterface}=require('node:readline');(async()=>{const token=process.env.NEXUS_CONTROL_TOKEN;if(!/^[a-f0-9]{64}$/.test(token||''))throw Error('Control credential missing');for await(const line of createInterface({input:process.stdin})){let id;const started=Date.now();try{const request=JSON.parse(line);id=request.id;const {path,body}=request;if(!${JSON.stringify(this.paths)}.includes(path)||(path==='/company-approval'&&body.enabled!==false))throw Error();const r=await fetch('http://127.0.0.1:14682'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});let responseBody=null;try{responseBody=await r.json();}catch{};console.log(JSON.stringify({id,ok:r.ok,status:r.status,body:responseBody&&typeof responseBody==='object'?{ok:responseBody.ok,bindingGeneration:Number.isInteger(responseBody.bindingGeneration)?responseBody.bindingGeneration:null,persisted:responseBody.persisted===true,joinIntent:typeof responseBody.joinIntent==='string'&&responseBody.joinIntent.length===36?responseBody.joinIntent:null}:null,durationMs:Date.now()-started}));}catch(error){console.log(JSON.stringify({id,ok:false,code:['TimeoutError','AbortError'].includes(error.name)?error.name:'CONTROL_REQUEST_FAILED',durationMs:Date.now()-started}));}}})()`;
    const child = this.spawnProcess(process.execPath, ['-e', remote], { stdio: ['pipe', 'pipe', 'pipe'] });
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
      const details = relayDiagnostic(reply);
      // 响应 body 的白名单字段（如 bindingGeneration）带回发送方；correlation id 与业务 operationId 互不相关。
      if (reply.body && typeof reply.body === 'object') details.body = reply.body;
      this.onEvent({ type: 'relay.request', phase: p.path.slice(1), ...details });
      if (reply.ok) p.resolve(details);
      else
        p.reject(
          Object.assign(Error('Relay request rejected'), {
            code: details.code || 'CONTROL_REJECTED',
            status: details.status,
            durationMs: details.durationMs,
          }),
        );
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
        this.pending = { id, path, timer, resolve, reject };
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
