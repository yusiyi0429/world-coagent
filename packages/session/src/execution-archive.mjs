import { createHash } from 'node:crypto';

const CHUNK_CHARS = 16000;
const MAX_BYTES = 4 * 1024 * 1024;
const MANIFEST = 'model.execution.manifest';
const CHUNK = 'model.execution.chunk';

export function saveExecution(session, record, { maxRecords = 16, maxBytes = 8 * 1024 * 1024 } = {}) {
  const context = record?.context;
  if (!record?.callId || context?.meetingId !== session.id || context.contextId !== session.context.id)
    throw Object.assign(Error('Execution scope changed'), { code: 'EXECUTION_SCOPE_CHANGED' });
  const serialized = JSON.stringify(record);
  const bytes = Buffer.byteLength(serialized);
  if (bytes > MAX_BYTES)
    throw Object.assign(Error('Execution exceeds archive limit'), { code: 'EXECUTION_ARCHIVE_LIMIT' });
  const hash = createHash('sha256').update(serialized).digest('hex');
  const prior = session
    .contextEvents()
    .find((event) => event.type === MANIFEST && event.payload.callId === record.callId);
  if (prior) {
    if (prior.payload.hash !== hash) throw Object.assign(Error('Execution conflict'), { code: 'EXECUTION_CONFLICT' });
    return { callId: record.callId, eventId: prior.id, hash, ...executionPersistence(session, prior) };
  }
  const chunks = [];
  for (let offset = 0; offset < serialized.length; offset += CHUNK_CHARS)
    chunks.push(serialized.slice(offset, offset + CHUNK_CHARS));
  try {
    const events = chunks.map((text, index) =>
      session.store.append(session.id, CHUNK, { callId: record.callId, index, text }),
    );
    const manifest = session.store.append(session.id, MANIFEST, {
      version: 1,
      callId: record.callId,
      context,
      sources: record.sources,
      hash,
      bytes,
      chunks: chunks.length,
      chunkIds: events.map((event) => event.id),
    });
    return { callId: record.callId, eventId: manifest.id, hash, ...executionPersistence(session, manifest) };
  } finally {
    boundArchiveProjection(session, { maxRecords, maxBytes });
  }
}

function boundArchiveProjection(session, { maxRecords, maxBytes }) {
  const groups = new Map();
  for (const event of session.events()) {
    if (event.type !== CHUNK && event.type !== MANIFEST) continue;
    let group = groups.get(event.payload.callId);
    if (!group) {
      group = { callId: event.payload.callId, bytes: 0 };
      groups.set(group.callId, group);
    }
    group.bytes += Buffer.byteLength(JSON.stringify(event.payload));
  }
  let bytes = [...groups.values()].reduce((sum, group) => sum + group.bytes, 0);
  let count = groups.size;
  const evicted = [];
  for (const group of groups.values()) {
    if (bytes <= maxBytes && count <= maxRecords) break;
    evicted.push(group.callId);
    bytes -= group.bytes;
    count--;
  }
  if (evicted.length) session.store.evictExecutionProjection(session.id, evicted);
}

export function readExecution(session, callId, { authorize = () => false } = {}) {
  const events = session.contextEvents();
  const manifest = events.findLast((event) => event.type === MANIFEST && event.payload.callId === callId);
  if (!manifest) throw Object.assign(Error('Execution unavailable'), { code: 'EXECUTION_UNAVAILABLE' });
  const metadata = manifest.payload;
  if (
    metadata.context.meetingId !== session.id ||
    metadata.context.contextId !== session.context.id ||
    authorize(metadata.context, metadata.sources) !== true
  )
    throw Object.assign(Error('Execution access changed'), { code: 'EXECUTION_ACCESS_DENIED' });
  const byId = new Map(events.filter((event) => event.type === CHUNK).map((event) => [event.id, event]));
  const chunks = metadata.chunkIds.map((id, index) => {
    const event = byId.get(id);
    if (event?.payload.callId !== callId || event.payload.index !== index)
      throw Object.assign(Error('Execution snapshot incomplete'), { code: 'EXECUTION_UNAVAILABLE' });
    return event.payload.text;
  });
  const serialized = chunks.join('');
  if (createHash('sha256').update(serialized).digest('hex') !== metadata.hash)
    throw Object.assign(Error('Execution snapshot mismatch'), { code: 'EXECUTION_CORRUPT' });
  return { record: JSON.parse(serialized), hash: metadata.hash, ...executionPersistence(session, manifest) };
}

function executionPersistence(session, manifest) {
  if (!session.store.persistence) return { persistence: 'volatile', receipt: null, watermarks: null };
  const lane = session.store.persistence.status?.().lanes?.[session.id];
  const watermarks = {
    acceptedThroughSeq: lane?.acceptedThroughSeq ?? session.store.nextSeqOf(session.id) - 1,
    committedThroughSeq: lane?.committedThroughSeq ?? session.store.committedThrough.get(session.id) ?? 0,
  };
  let persistence = 'accepted';
  if (manifest.seq <= watermarks.committedThroughSeq) persistence = 'committed';
  else if (lane?.state === 'unknown') persistence = 'unknown';
  else if (lane?.state === 'closed') persistence = 'rejected';
  return {
    persistence,
    receipt: session.store.receiptOf(manifest.id),
    watermarks,
    ...(lane?.code ? { persistenceCode: lane.code } : {}),
  };
}

export async function readExecutionFromStore(session, callId, options) {
  try {
    return readExecution(session, callId, options);
  } catch (error) {
    if (error.code !== 'EXECUTION_UNAVAILABLE' || !session.store.persistence) throw error;
  }
  const context = session.context;
  const events = new Map(session.contextEvents().map((event) => [event.id, event]));
  const driver = session.store.persistence.driver;
  if (driver?.readExecutionEvents) {
    const throughSeq = session.store.nextSeqOf(session.id) - 1;
    const loaded = await driver.readExecutionEvents({ meetingId: session.id, callId, throughSeq });
    for (const event of loaded) if (event.seq >= context.seq) events.set(event.id, event);
  } else {
    let page = String(Math.max(0, context.seq - 1));
    let bytes = 0;
    for (let index = 0; index < 32; index++) {
      const result = await session.store.readEvents(session.id, { page });
      if (context !== session.context)
        throw Object.assign(Error('Execution context changed'), { code: 'EXECUTION_ACCESS_DENIED' });
      bytes += Buffer.byteLength(JSON.stringify(result.events));
      if (bytes > 12 * 1024 * 1024)
        throw Object.assign(Error('Execution read limit'), { code: 'EXECUTION_UNAVAILABLE' });
      for (const event of result.events)
        if (event.seq >= context.seq && [MANIFEST, CHUNK].includes(event.type) && event.payload.callId === callId)
          events.set(event.id, event);
      if (
        result.events.some((event) => event.type === MANIFEST && event.payload.callId === callId) ||
        result.nextPage == null
      )
        break;
      if (Number(result.nextPage) <= Number(page))
        throw Object.assign(Error('Execution cursor stalled'), { code: 'EXECUTION_UNAVAILABLE' });
      page = result.nextPage;
    }
  }
  if (context !== session.context)
    throw Object.assign(Error('Execution context changed'), { code: 'EXECUTION_ACCESS_DENIED' });
  const restored = { id: session.id, context, store: session.store, contextEvents: () => [...events.values()] };
  return { ...readExecution(restored, callId, options), persistence: 'committed' };
}
