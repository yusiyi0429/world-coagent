import { digest } from './queue.mjs';
import { nexusMeetingIdentity } from '@nexus/meeting/meeting-identity.mjs';
const fail = (code) => Object.assign(Error(code), { code });
const iso = (seconds) =>
  /^\d{10,13}$/u.test(String(seconds)) && Number.isFinite(Number(seconds))
    ? new Date(Number(seconds) * 1000).toISOString()
    : null;
const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w-]+)="([^"]*)"/gu)].map((m) => [m[1], m[2]]));
const openId = (s) => (typeof s === 'string' && /^ou_[A-Za-z0-9_]+$/u.test(s) ? s : null);
function user(tag, refs) {
  const a = attrs(tag),
    mapped = a['uid-ref'] ? openId(refs?.[a['uid-ref']]?.user_id) : null,
    inline = openId(a['user-id']);
  if ((a['uid-ref'] && !mapped) || (mapped && inline && mapped !== inline)) return null;
  return mapped || inline;
}
// Parse an entire saved CLI fetch together with its reference_map. A recording
// offset is not a meeting wall-clock timestamp. No implicit production scope.
export function parseFeishuVerbatim({ meeting, note, document, provenance = {}, anchor = null, classifications = {} }) {
  const embedded = note?.note_display_type === 'unified';
  const expectedSource = embedded ? 'note:' + note.note_id : note?.verbatim_doc_token;
  if (
    !/^\d{15,22}$/u.test(meeting?.id || '') ||
    meeting.note_id !== note?.note_id ||
    !expectedSource ||
    expectedSource !== document?.document_id
  )
    throw fail('VERBATIM_INSTANCE_BINDING_INVALID');
  if (
    !['string', 'number'].includes(typeof document.revision_id) ||
    !String(document.revision_id) ||
    typeof document.content !== 'string' ||
    !document.content.trim()
  )
    throw fail('VERBATIM_DOCUMENT_INVALID');
  const version = String(document.revision_id),
    sourceId = document.document_id,
    refs = document.reference_map?.cite || {},
    content = document.content,
    lines = content.replace(/\r\n?/gu, '\n').split('\n'),
    headers = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].trimEnd().match(/^(.*?)\s+(\d{2,}:\d{2}:\d{2})$/u);
    if (!match || !/<cite\b|^说话人\s*\d+/u.test(match[1])) continue;
    const [h, m, s] = match[2].split(':').map(Number);
    if (m > 59 || s > 59) throw fail('VERBATIM_OFFSET_INVALID');
    headers.push({ line: i, label: match[1], relativeTime: match[2], offsetMs: (h * 3600 + m * 60 + s) * 1000 });
  }
  if (!headers.length) throw fail('VERBATIM_FORMAT_UNSUPPORTED');
  const participants = (meeting.participants || []).map((p) => ({
    id: p.id,
    idType: openId(p.id) ? 'open_id' : 'unknown',
    attended: Number(p.in_meeting_duration) > 0 && Number(p.first_join_time) > 0,
    external: p.is_external === true,
    agent: p.id === nexusMeetingIdentity.openId,
  }));
  const normalizedMeeting = {
    id: meeting.id,
    noteId: note.note_id,
    status: meeting.status,
    title: meeting.topic || '',
    startedAt: iso(meeting.start_time),
    endedAt: iso(meeting.end_time),
    participants,
  };
  const anchorOk =
    anchor?.verified === true &&
    anchor.kind === 'recording_zero' &&
    typeof anchor.at === 'string' &&
    /Z$|[+-]\d\d:\d\d$/u.test(anchor.at) &&
    Number.isFinite(Date.parse(anchor.at));
  const turns = headers.map((header, index) => {
    const text = lines
        .slice(header.line + 1, headers[index + 1]?.line ?? lines.length)
        .join('\n')
        .trim(),
      tags = [...header.label.matchAll(/<cite\b[^>]*>\s*<\/cite>/gu)],
      prefix = header.label.slice(0, tags[0]?.index ?? header.label.length).trim();
    const single = tags.length === 1 && header.label.trim() === tags[0][0],
      shared =
        tags.length === 2 &&
        !prefix &&
        header.label.slice(tags[0].index + tags[0][0].length, tags[1].index).trim() === '用' &&
        header.label.slice(tags[1].index + tags[1][0].length).trim() === '的设备';
    const speakerId = (single || shared) && tags[0] ? user(tags[0][0], refs) : null;
    const deviceId =
      /\s用\s/u.test(header.label) && tags.length > 1
        ? user(tags.at(-1)[0], refs)
        : prefix && /用\s/u.test(header.label) && tags[0]
          ? user(tags[0][0], refs)
          : null;
    const id = digest([sourceId, version, index, header.offsetMs, text]),
      classification = classifications[id],
      scopeVerified =
        classification?.verified === true &&
        classification.sourceVersion === version &&
        ['production', 'simulation'].includes(classification.scope),
      speakerVerified = !!speakerId && tags.length <= 2,
      at = anchorOk ? new Date(Date.parse(anchor.at) + header.offsetMs).toISOString() : null;
    return {
      id,
      text,
      rawHeader: header.label,
      relativeTime: header.relativeTime,
      offsetMs: header.offsetMs,
      speakerId,
      speakerVerified,
      deviceId,
      at,
      timeVerified: !!at,
      ambiguous: !text,
      self: speakerId === nexusMeetingIdentity.openId,
      scope: scopeVerified ? classification.scope : 'unknown',
      scopeVerified,
      parseIssues: [
        ...(!speakerVerified ? ['SPEAKER_UNRESOLVED'] : []),
        ...(!at ? ['RECORDING_TIME_ANCHOR_UNVERIFIED'] : []),
        ...(!scopeVerified ? ['STATEMENT_SCOPE_UNVERIFIED'] : []),
        ...(!text ? ['EMPTY_TURN'] : []),
      ],
    };
  });
  const embeddedUrl =
    embedded && /^[A-Za-z0-9]{20,64}$/u.test(note.note_doc_token || '')
      ? 'https://example.feishu.cn/docx/' + note.note_doc_token
      : null;
  const source = {
    id: sourceId,
    ...(embeddedUrl ? { url: embeddedUrl } : {}),
    meetingId: meeting.id,
    version,
    kind: 'minutes_transcript',
    coverage: provenance.fullDocument === true ? 'complete' : 'unknown',
    scope: 'unknown',
    scopeVerified: false,
    hash: digest({ content, reference_map: document.reference_map || {} }),
    turns,
    rawDocument: structuredClone(document),
    provenance: {
      identityVerified: provenance.identityVerified === true,
      fullDocument: provenance.fullDocument === true,
    },
    anchor: { verified: !!anchorOk, ...(anchorOk ? { kind: anchor.kind, at: anchor.at } : {}) },
    disclosure: { verified: false, viewers: [] },
  };
  // Identity is established by the reader, never inferred from a content field.
  if (!source.provenance.identityVerified) throw fail('VERBATIM_READER_IDENTITY_UNVERIFIED');
  return {
    meeting: normalizedMeeting,
    source,
    audit: {
      turns: turns.length,
      unresolvedSpeakers: turns.filter((t) => !t.speakerVerified).length,
      deviceQualified: turns.filter((t) => t.deviceId).length,
      unverifiedTimes: turns.filter((t) => !t.timeVerified).length,
      unclassifiedScope: turns.filter((t) => !t.scopeVerified).length,
      externalWrites: false,
    },
  };
}
