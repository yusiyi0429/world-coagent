import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw Error('INVALID_JSON_VALUE');
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  }
  if (
    ['undefined', 'function', 'symbol', 'bigint'].includes(typeof value) ||
    (typeof value === 'number' && !Number.isFinite(value))
  )
    throw Error('INVALID_JSON_VALUE');
  return value;
};
export const digest = (value) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
const fail = (code) => Object.assign(Error(code), { code });
// Safe structured diagnostics only. A scope name alone never proves a write was not sent.
export function effectDiagnostics(error = {}) {
  return {
    code: /^[A-Z0-9_]{1,100}$/u.test(error?.code || '') ? error.code : 'EFFECT_EXECUTION_FAILED',
    missingScopes: [
      ...new Set(
        (Array.isArray(error?.missingScopes) ? error.missingScopes : []).filter(
          (s) => typeof s === 'string' && /^[a-z][a-z0-9_.:-]{0,119}$/u.test(s),
        ),
      ),
    ].slice(0, 30),
    executionStatus: ['not_started', 'acknowledged'].includes(error?.executionStatus)
      ? error.executionStatus
      : 'unknown',
    exitCode:
      Number.isSafeInteger(error?.exitCode) && error.exitCode >= 0 && error.exitCode <= 255 ? error.exitCode : null,
    apiCode: Number.isSafeInteger(error?.apiCode)
      ? error.apiCode
      : typeof error?.apiCode === 'string' && /^\d{1,12}$/u.test(error.apiCode)
        ? error.apiCode
        : null,
    subtype:
      typeof error?.subtype === 'string' && /^[a-z][a-z0-9_.-]{0,79}$/u.test(error.subtype) ? error.subtype : null,
  };
}
export class AfterMeetingQueue {
  constructor(file, { clock = Date.now } = {}) {
    this.clock = clock;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS jobs (key TEXT PRIMARY KEY,input_hash TEXT NOT NULL,phase TEXT NOT NULL,state TEXT NOT NULL,due_at INTEGER NOT NULL,lease_until INTEGER,owner TEXT,attempts INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,error TEXT,payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS effects (key TEXT PRIMARY KEY,request_hash TEXT NOT NULL,state TEXT NOT NULL,receipt TEXT,updated_at INTEGER NOT NULL);',
    );
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  enqueue(input) {
    if (
      !/^\d{15,22}$/.test(input.meetingId || '') ||
      typeof input.scopeId !== 'string' ||
      !input.scopeId ||
      typeof input.sourceRevision !== 'string' ||
      !input.sourceRevision
    )
      throw fail('INVALID_JOB_IDENTITY');
    const key = digest([input.scopeId, input.meetingId, input.sourceRevision]),
      hash = digest(input),
      now = this.clock();
    return this.transaction(() => {
      const existing = this.get(key);
      if (existing) {
        if (existing.input_hash !== hash) throw fail('JOB_KEY_INPUT_CONFLICT');
        return existing;
      }
      const prior = this.db
        .prepare('SELECT key,payload FROM jobs ORDER BY rowid DESC')
        .all()
        .find((r) => {
          const i = JSON.parse(r.payload).input;
          return i.meetingId === input.meetingId && i.scopeId === input.scopeId;
        });
      if (prior && input.correctionOfJobKey !== prior.key) throw fail('SOURCE_REVISION_REQUIRES_LINEAGE');
      if (input.correctionOfJobKey && !prior) throw fail('SOURCE_REVISION_PARENT_MISSING');
      this.db
        .prepare(
          'INSERT INTO jobs(key,input_hash,phase,state,due_at,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?)',
        )
        .run(key, hash, 'detect_end', 'queued', now, now, now, JSON.stringify({ input }));
      if (prior)
        this.db
          .prepare("UPDATE jobs SET state='superseded',owner=NULL,lease_until=NULL,updated_at=? WHERE key=?")
          .run(now, prior.key);
      return this.get(key);
    });
  }
  get(key) {
    const r = this.db.prepare('SELECT * FROM jobs WHERE key=?').get(key);
    return r ? { ...r, payload: JSON.parse(r.payload) } : null;
  }
  claim({ leaseMs = 45000, jobKey } = {}) {
    return this.transaction(() => {
      const now = this.clock(),
        row = this.db
          .prepare(
            "SELECT key FROM jobs WHERE due_at<=? AND (state IN ('queued','retry') OR (state='working' AND lease_until<=?))" +
              (jobKey ? ' AND key=?' : '') +
              ' ORDER BY due_at,created_at,key LIMIT 1',
          )
          .get(now, now, ...(jobKey ? [jobKey] : []));
      if (!row) return null;
      this.db
        .prepare("UPDATE jobs SET state='working',owner=?,lease_until=?,attempts=attempts+1,updated_at=? WHERE key=?")
        .run(randomUUID(), now + leaseMs, now, row.key);
      return this.get(row.key);
    });
  }
  save(job, { phase = job.phase, state = 'queued', dueAt = this.clock(), payload = job.payload, error = null } = {}) {
    const now = this.clock(),
      r = this.db
        .prepare(
          'UPDATE jobs SET phase=?,state=?,due_at=?,lease_until=NULL,owner=NULL,attempts=?,updated_at=?,error=?,payload=? WHERE key=? AND owner=? AND lease_until>=?',
        )
        .run(
          phase,
          state,
          dueAt,
          phase === job.phase ? job.attempts : 0,
          now,
          error,
          JSON.stringify(payload),
          job.key,
          job.owner,
          now,
        );
    if (r.changes !== 1) throw fail('JOB_LEASE_LOST');
    return this.get(job.key);
  }
  retry(job, code, { delayMs = 15000, maxAttempts = 5 } = {}) {
    return this.save(job, {
      state: job.attempts >= maxAttempts ? 'blocked' : 'retry',
      dueAt: this.clock() + delayMs,
      error: code,
    });
  }
  package(key) {
    const j = this.get(key);
    return j
      ? {
          key: j.key,
          phase: j.phase,
          state: j.state,
          error: j.error,
          provisional: j.payload.provisional || null,
          final: j.payload.final || null,
          nextMeetingReadback: j.payload.nextMeetingReadback || { status: 'not_verified' },
        }
      : null;
  }
  reserveEffect(key, request, { retryNotStarted = false } = {}) {
    return this.transaction(() => {
      const hash = digest(request);
      const now = this.clock();
      const insert = this.db
        .prepare("INSERT OR IGNORE INTO effects(key,request_hash,state,updated_at) VALUES(?,?,'pending',?)")
        .run(key, hash, now);
      const effect = this.effect(key);
      if (effect.request_hash !== hash) throw fail('EFFECT_KEY_CONFLICT');
      const notStarted = effect.receipt?.diagnostic?.executionStatus === 'not_started';
      if (retryNotStarted && effect.state === 'uncertain' && notStarted && !effect.receipt.remoteId) {
        this.db.prepare("UPDATE effects SET state='pending',receipt=NULL,updated_at=? WHERE key=?").run(now, key);
        return { ...this.effect(key), created: true };
      }
      return { ...effect, created: insert.changes === 1 };
    });
  }
  effect(key) {
    const r = this.db.prepare('SELECT * FROM effects WHERE key=?').get(key);
    return r ? { ...r, receipt: r.receipt ? JSON.parse(r.receipt) : null } : null;
  }
  settleEffect(key, requestHash, state, receipt = null) {
    if (!['verified', 'uncertain'].includes(state)) throw fail('INVALID_EFFECT_STATE');
    const r = this.db
      .prepare('UPDATE effects SET state=?,receipt=?,updated_at=? WHERE key=? AND request_hash=?')
      .run(state, JSON.stringify(receipt), this.clock(), key, requestHash);
    if (r.changes !== 1) throw fail('EFFECT_KEY_CONFLICT');
  }
  close() {
    this.db.close();
  }
}
// Intents survive a crash. A prior pending intent is never blindly sent again.
export async function executeEffectOnce(queue, { key, request, enabled = false, perform, readBack }) {
  const hash = digest(request);
  if (!enabled) return { status: 'dry_run', key, requestHash: hash };
  const reservation = queue.reserveEffect(key, request, { retryNotStarted: true });
  if (!reservation.created)
    return reservation.state === 'verified'
      ? { status: 'verified', receipt: reservation.receipt }
      : { status: 'needs_reconciliation', key, ...effectDiagnostics(reservation.receipt?.diagnostic) };
  let receipt = null;
  try {
    receipt = await perform(request, { idempotencyKey: key });
    if (typeof receipt?.remoteId !== 'string' || !receipt.remoteId) throw fail('REMOTE_RECEIPT_MISSING');
    // Persist the returned ID before a separate readback can fail. A resumed
    // publisher can reconcile this same document instead of creating another.
    queue.settleEffect(key, hash, 'uncertain', receipt);
    const actual = await readBack(receipt);
    if (actual?.requestHash !== hash || actual?.remoteId !== receipt.remoteId || actual?.verified !== true)
      throw fail('REMOTE_READBACK_MISMATCH');
    queue.settleEffect(key, hash, 'verified', receipt);
    return { status: 'verified', receipt };
  } catch (error) {
    const diagnostic = effectDiagnostics(error);
    if (receipt?.remoteId) diagnostic.executionStatus = 'acknowledged';
    queue.settleEffect(key, hash, 'uncertain', { ...receipt, diagnostic });
    return { status: 'needs_reconciliation', key, ...diagnostic };
  }
}
