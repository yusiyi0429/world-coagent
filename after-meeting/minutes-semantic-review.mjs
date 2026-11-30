import { digest } from './queue.mjs';
import { randomUUID } from 'node:crypto';
const fail = (code) => Object.assign(Error(code), { code });
const safe = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max;

export function buildReviewPacket({ meeting, sources, selector }) {
  const byId = new Map(),
    order = [];
  for (const source of sources) {
    const shown = sourcePresentation(source);
    for (const turn of source.turns) {
      if (byId.has(turn.id)) throw fail('MINUTES_REVIEW_DUPLICATE_TURN');
      const entry = {
        id: turn.id,
        text: turn.text,
        speakerKnown: turn.speakerVerified === true,
        speakerName: shown.name(turn),
        self: turn.self === true,
        sourceId: source.id,
        sourceVersion: source.version,
      };
      byId.set(turn.id, entry);
      order.push(entry);
    }
  }
  const items = [];
  if (!Array.isArray(selector.topics) || selector.topics.length > 12) throw fail('MINUTES_REVIEW_INPUT_INVALID');
  for (const topic of selector.topics)
    for (const item of topic.items || []) {
      const turnIds = item.turnIds;
      if (
        items.length >= 40 ||
        !Array.isArray(turnIds) ||
        !turnIds.length ||
        turnIds.length > 4 ||
        new Set(turnIds).size !== turnIds.length ||
        turnIds.some((id) => !byId.has(id) || byId.get(id).self)
      )
        throw fail('MINUTES_REVIEW_INPUT_INVALID');
      const candidate = {
        kind: item.kind,
        summary: item.summary || '',
        turnIds,
        ...(item.world ? { world: item.world } : {}),
      };
      const itemId = 'item-' + (items.length + 1) + '-' + digest(candidate).slice(0, 12);
      const first = order.findIndex((t) => turnIds.includes(t.id));
      const corrections = order
        .slice(first + 1)
        .filter((t) => !t.self && !turnIds.includes(t.id) && /撤回|取消|更正|不对|改为/u.test(t.text))
        .map((t) => t.id);
      items.push({ itemId, ...candidate, correctionTurnIds: corrections });
    }
  const needed = new Set(items.flatMap((i) => [...i.turnIds, ...i.correctionTurnIds]));
  const packet = {
    meetingId: meeting.id,
    sources: sources.map((s) => ({ id: s.id, version: s.version, hash: s.hash || digest(s.turns) })),
    items,
    turns: order.filter((t) => needed.has(t.id)),
  };
  return { ...packet, inputHash: digest(packet) };
}

export function validateReviewOutput(output, packet) {
  if (
    output?.inputHash !== packet.inputHash ||
    !Array.isArray(output.items) ||
    output.items.length !== packet.items.length
  )
    throw fail('MINUTES_REVIEW_BINDING_INVALID');
  const seen = new Set(),
    turns = new Map(packet.turns.map((t) => [t.id, t]));
  return output.items.map((row) => {
    const item = packet.items.find((i) => i.itemId === row.itemId);
    if (
      !item ||
      seen.has(row.itemId) ||
      !['supported', 'contradicted', 'uncertain'].includes(row.verdict) ||
      !safe(row.reason, 1000) ||
      Object.keys(row).some((k) => !['itemId', 'verdict', 'reason', 'evidence'].includes(k))
    )
      throw fail('MINUTES_REVIEW_RESULT_INVALID');
    seen.add(row.itemId);
    if (
      !Array.isArray(row.evidence) ||
      row.evidence.length > 12 ||
      (row.verdict === 'supported' && !row.evidence.length)
    )
      throw fail('MINUTES_REVIEW_EVIDENCE_INVALID');
    for (const proof of row.evidence) {
      const allowed = row.verdict === 'supported' ? item.turnIds : [...item.turnIds, ...item.correctionTurnIds];
      if (
        !allowed.includes(proof.turnId) ||
        !safe(proof.quote, 2000) ||
        !turns.get(proof.turnId)?.text.includes(proof.quote)
      )
        throw fail('MINUTES_REVIEW_EVIDENCE_INVALID');
    }
    return { itemId: row.itemId, verdict: row.verdict, reason: row.reason, evidence: row.evidence };
  });
}

export async function reviewSummaries({
  meeting,
  sources,
  selector,
  request,
  model,
  policyHash = null,
  clock = Date.now,
  signal,
}) {
  const packet = buildReviewPacket({ meeting, sources, selector }),
    requestId = randomUUID(),
    startedAt = clock();
  const base = { version: 'semantic-review-v1', inputHash: packet.inputHash, requestId, model, policyHash, startedAt };
  if (!packet.items.length)
    return {
      ...base,
      status: 'reviewed',
      durationMs: 0,
      outputHash: digest({ inputHash: packet.inputHash, items: [] }),
      items: [],
    };
  try {
    signal?.throwIfAborted();
    const response = await request(packet, { signal });
    signal?.throwIfAborted();
    const output = response.output || response;
    const items = validateReviewOutput(output, packet);
    return {
      ...base,
      status: 'reviewed',
      durationMs: clock() - startedAt,
      requestInputHash: response.audit?.requestInputHash || packet.inputHash,
      modelOutputHash: response.audit?.modelOutputHash || digest(output),
      outputHash: digest({ inputHash: packet.inputHash, items }),
      items,
    };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    return {
      ...base,
      status: 'unavailable',
      durationMs: clock() - startedAt,
      errorCode: /^MINUTES_REVIEW_/u.test(error.code || '') ? error.code : 'MINUTES_REVIEW_FAILED',
      items: packet.items.map((i) => ({
        itemId: i.itemId,
        verdict: 'uncertain',
        reason: '语义复核未完成，不批准摘要。',
        evidence: [],
      })),
    };
  }
}

export function readSemanticReview({ meeting, sources, selector }) {
  const record = selector.semanticReview;
  if (!record) return null;
  try {
    const packet = buildReviewPacket({ meeting, sources, selector });
    if (record.version !== 'semantic-review-v1' || !['reviewed', 'unavailable'].includes(record.status))
      throw fail('MINUTES_REVIEW_BINDING_INVALID');
    if (
      record.status === 'unavailable' &&
      (!Array.isArray(record.items) || record.items.some((i) => i.verdict !== 'uncertain'))
    )
      throw fail('MINUTES_REVIEW_BINDING_INVALID');
    if (
      record.status === 'reviewed' &&
      record.outputHash !== digest({ inputHash: record.inputHash, items: record.items })
    )
      throw fail('MINUTES_REVIEW_BINDING_INVALID');
    const rows = validateReviewOutput(record, packet);
    return { record, packet, rows: new Map(rows.map((r) => [r.itemId, r])) };
  } catch {
    return {
      record: { status: 'unavailable', errorCode: 'MINUTES_REVIEW_BINDING_INVALID' },
      packet: null,
      rows: new Map(),
    };
  }
}

export function sourcePresentation(source) {
  const doc = source.rawDocument,
    verified =
      source.provenance?.identityVerified === true &&
      source.provenance?.fullDocument === true &&
      doc?.document_id === source.id &&
      String(doc?.revision_id) === String(source.version) &&
      typeof doc?.content === 'string' &&
      source.hash === digest({ content: doc.content, reference_map: doc.reference_map || {} });
  const url =
    source.url ||
    (verified && /^[A-Za-z0-9]{20,64}$/u.test(source.id) ? 'https://example.feishu.cn/docx/' + source.id : null);
  return {
    url,
    name(turn) {
      if (turn.speakerVerified !== true) return null;
      if (safe(turn.speakerName, 40) && !/[<>\n\r]/u.test(turn.speakerName)) return turn.speakerName;
      if (!verified || typeof turn.rawHeader !== 'string' || !doc.content.includes(turn.rawHeader)) return null;
      const tag = turn.rawHeader.match(/^\s*<cite\b[^>]*>\s*<\/cite>/u)?.[0];
      if (!tag) return null;
      const attrs = Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/gu)].map((m) => [m[1], m[2]]));
      const mapped = attrs['uid-ref'] ? doc.reference_map?.cite?.[attrs['uid-ref']]?.user_id : attrs['user-id'];
      if (mapped !== turn.speakerId || (attrs['user-id'] && attrs['user-id'] !== mapped)) return null;
      const name = attrs['user-name'];
      return safe(name, 40) && !/[<>\n\r]/u.test(name) ? name : null;
    },
  };
}
