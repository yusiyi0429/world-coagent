import { randomUUID, createHash } from 'node:crypto';

export function sourceReferences(sources) {
  return sources.map((source) =>
    Object.fromEntries(
      Object.entries({
        id: source.id,
        origin: source.origin,
        objectId: source.objectId,
        version: source.version ?? source.objectVersion,
        objectVersion: source.objectVersion,
        revisionId: source.revisionId,
        contextKind: source.contextKind,
        scopeId: source.scopeId,
        contextQuestion: source.contextQuestion,
        companyRequest: source.companyRequest,
        classification: source.classification,
        objectVersions: source.objectVersions,
        asOf: source.asOf,
        stale: source.stale,
        meetingInstanceId: source.meetingInstanceId,
        contextEpoch: source.contextEpoch,
        documentId: source.documentId,
        documentVersion: source.documentVersion,
        contentDigest: source.contentDigest,
        hash:
          source.hash ??
          createHash('sha256')
            .update(String(source.text ?? ''))
            .digest('hex'),
      }).filter(([, value]) => value !== undefined),
    ),
  );
}

export function createExecutionCapture({
  context = {},
  sources = [],
  prompt = null,
  redact = (text) => text,
  onExecution = () => {},
  maxBytes = 4 * 1024 * 1024,
} = {}) {
  const records = [];
  const stats = { consumerFailures: 0, captureFailures: 0 };
  let previousCallId = null;
  const filtered = (value) => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(filtered);
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, filtered(item)]));
    return value;
  };
  return {
    records,
    stats,
    begin({
      request,
      endpoint,
      attempt,
      channel,
      selectedSources = sources,
      inputPolicy = {},
      inputComposition = null,
    }) {
      const serialized = JSON.stringify(request);
      const record = {
        version: 1,
        callId: randomUUID(),
        parentCallId: previousCallId,
        attempt,
        channel,
        context: structuredClone(context),
        sources: sourceReferences(selectedSources),
        inputPolicy,
        ...(inputComposition ? { inputComposition: structuredClone(inputComposition) } : {}),
        ...(prompt
          ? {
              prompt: {
                ...structuredClone(prompt),
                compiledHash: createHash('sha256')
                  .update(String(request.system ?? request.instructions ?? ''))
                  .digest('hex'),
              },
            }
          : {}),
        startedAt: Date.now(),
        endpoint: { origin: endpoint.origin, path: endpoint.pathname },
        request: structuredClone(request),
        requestHash: createHash('sha256').update(serialized).digest('hex'),
        response: { status: null, events: [] },
        status: 'running',
        omissions: [],
      };
      previousCallId = record.callId;
      let bytes = Buffer.byteLength(JSON.stringify(record));
      if (bytes > maxBytes) {
        record.request = null;
        record.omissions.push({ part: 'request', reason: 'capture_limit', bytes });
      }
      return {
        record,
        response(status) {
          record.response.status = status;
        },
        event(event) {
          try {
            const safe = filtered(event);
            const size = Buffer.byteLength(JSON.stringify(safe));
            if (bytes + size > maxBytes) {
              if (!record.omissions.some((item) => item.part === 'response.events'))
                record.omissions.push({ part: 'response.events', reason: 'capture_limit' });
              return;
            }
            bytes += size;
            record.response.events.push(safe);
          } catch {
            stats.captureFailures++;
            if (!record.omissions.some((item) => item.reason === 'redaction_failed'))
              record.omissions.push({ part: 'response.events', reason: 'redaction_failed' });
          }
        },
        finish(status, code = null) {
          record.status = status;
          record.code = code;
          record.endedAt = Date.now();
          let snapshot;
          try {
            snapshot = filtered(record);
          } catch {
            stats.captureFailures++;
            snapshot = {
              version: 1,
              callId: record.callId,
              context: {},
              request: null,
              sources: [],
              response: { status: record.response.status, events: [] },
              status,
              code,
              startedAt: record.startedAt,
              endedAt: record.endedAt,
              omissions: [{ part: 'record', reason: 'redaction_failed' }],
            };
          }
          records.push(snapshot);
          try {
            Promise.resolve(onExecution(structuredClone(snapshot))).catch(() => {
              stats.consumerFailures++;
            });
          } catch {
            stats.consumerFailures++;
          }
        },
      };
    },
  };
}
