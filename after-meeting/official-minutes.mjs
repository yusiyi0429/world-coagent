import { digest } from './queue.mjs';
// Auxiliary prose never becomes transcript evidence. Its exact source has its own authorization hash.
export function sourceUploadFingerprint(sources, official = null, objectCandidates = []) {
  const raw = sources.map((s) => ({ id: s.id, version: s.version, hash: s.hash || digest(s.turns) }));
  const aux = {
    raw,
    ...(official?.status === 'ready'
      ? { official: { meetingId: official.meetingId, id: official.id, version: official.version, hash: official.hash } }
      : {}),
    ...(objectCandidates.length ? { objectCandidates } : {}),
  };
  return official?.status === 'ready' || objectCandidates.length ? digest(aux) : digest(raw);
}
const MAX_OFFICIAL_PARAGRAPHS = 64;
const MAX_OFFICIAL_TEXT = 24000;
function officialParagraphs(full) {
  const readable = full
    .replace(
      /<title[^>]*>[\s\S]*?<\/title>|<blockquote[^>]*>[\s\S]*?<\/blockquote>|<whiteboard[^>]*>[\s\S]*?<\/whiteboard>/gu,
      '',
    )
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, '')
    .replace(/<cite\b[^>]*user-name="([^"]+)"[^>]*>\s*<\/cite>/gu, '$1');
  const rows = [];
  let section = '',
    used = 0,
    truncated = false;
  for (const line of readable.split(/\r?\n/u)) {
    const value = line.trim();
    if (!value || value.startsWith('>') || /^<\/?(?:grid|column)(?:\s|>)/u.test(value)) continue;
    const heading = value.match(/^#{1,6}\s+(.+)$/u) || value.match(/^[-*]\s+\*\*([^*]+)\*\*$/u);
    if (heading) {
      section = heading[1].replace(/\*\*/gu, '').trim().slice(0, 80);
      continue;
    }
    const body = value
      .replace(/^[-*]\s+|^\d+\.\s+/u, '')
      .replace(/\*\*/gu, '')
      .replace(/<[^>]+>/gu, '')
      .trim();
    if (!body) continue;
    if (body.length > 1200 || rows.length >= MAX_OFFICIAL_PARAGRAPHS || used + body.length > MAX_OFFICIAL_TEXT) {
      truncated = true;
      continue;
    }
    rows.push({ id: 'official-' + (rows.length + 1), ...(section ? { section } : {}), text: body });
    used += body.length;
  }
  return { paragraphs: rows, truncated };
}
export async function readOfficialMinutes({ meeting, note, read, signal, timeoutMs = 6000 }) {
  signal?.throwIfAborted();
  if (!note.note_doc_token) return { status: 'unavailable', reason: 'OFFICIAL_NOTE_NOT_AVAILABLE' };
  const controller = new AbortController(),
    abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  let timer;
  try {
    const fetched = await Promise.race([
      read(note.note_doc_token, controller.signal),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(Error(), { code: 'OFFICIAL_NOTE_TIMEOUT' }));
        }, timeoutMs);
      }),
    ]);
    signal?.throwIfAborted();
    const d = fetched?.document;
    if (
      !d ||
      d.document_id !== note.note_doc_token ||
      !d.revision_id ||
      typeof d.content !== 'string' ||
      !d.content.trim()
    )
      return { status: 'unavailable', reason: 'OFFICIAL_NOTE_BINDING_OR_BODY_INVALID' };
    const full = d.content,
      content = officialParagraphs(full);
    if (!content.paragraphs.length) return { status: 'unavailable', reason: 'OFFICIAL_NOTE_NO_READABLE_TEXT' };
    return {
      status: 'ready',
      meetingId: meeting.id,
      id: d.document_id,
      version: String(d.revision_id),
      hash: digest(full),
      url: 'https://example.feishu.cn/docx/' + d.document_id,
      ...content,
    };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    return {
      status: 'unavailable',
      reason: error?.code === 'OFFICIAL_NOTE_TIMEOUT' ? 'OFFICIAL_NOTE_TIMEOUT' : 'OFFICIAL_NOTE_READ_FAILED',
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
    signal?.removeEventListener('abort', abort);
  }
}
// Critical literals must occur in the selected original turns. The model separately judges meaning/negation.
// Unclear paraphrases fall back to the original; they are never promoted to a meeting decision.
export function reviewOfficialMinutes(official, review, sources) {
  if (official?.status !== 'ready')
    return { status: 'fallback_original', reason: official?.reason || 'OFFICIAL_NOTE_NOT_AVAILABLE', items: [] };
  const turns = new Map(sources.flatMap((s) => s.turns.map((t) => [t.id, t]))),
    rows = [];
  for (const p of official.paragraphs) {
    const isAction = /^(?:会议)?(?:待办(?:事项)?|行动项|行动计划)$/u.test(p.section || '');
    const claims = Array.isArray(review) ? review.filter((r) => r.paragraphId === p.id) : [];
    const r = claims.length === 1 ? claims[0] : null;
    const selected = Array.isArray(r?.turnIds) ? r.turnIds.map((id) => turns.get(id)) : [],
      raw = selected
        .filter(Boolean)
        .map((t) => t.text)
        .join('\n');
    const literals = p.text.match(/\d+(?:[.,]\d+)?(?:\s*[%％年月日号万元亿天周])?/gu) || [];
    const exact = literals.every((x) => raw.replace(/\s/gu, '').includes(x.replace(/\s/gu, '')));
    const polarityMismatch =
      /不(?:能|会|要|是|做|通过|负责)|尚未|没有|取消|撤回/u.test(raw) && !/不|未|没|取消|撤回/u.test(p.text);
    const supported =
      !polarityMismatch &&
      r?.verdict === 'supported' &&
      r?.criticalFieldsChecked === true &&
      selected.length > 0 &&
      selected.length <= 4 &&
      selected.every((t) => t && !t.self) &&
      exact;
    rows.push({
      paragraphId: p.id,
      ...(isAction ? { isAction: true } : {}),
      status: supported ? 'source_supported' : 'needs_review',
      turnIds: supported ? r.turnIds : [],
      reason: supported
        ? 'TRANSCRIPT_CROSS_CHECKED'
        : r?.verdict === 'conflict'
          ? 'OFFICIAL_TRANSCRIPT_CONFLICT'
          : 'OFFICIAL_CLAIM_UNVERIFIED',
    });
  }
  return {
    status: rows.some((r) => r.status === 'source_supported') ? 'official_assisted' : 'fallback_original',
    source: { id: official.id, version: official.version, hash: official.hash, url: official.url },
    items: rows,
  };
}
