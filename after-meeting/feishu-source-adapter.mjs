import { parseFeishuVerbatim } from './feishu-verbatim-source.mjs';
import { readOfficialMinutes } from './official-minutes.mjs';
import { digest } from './queue.mjs';
const fail = (code) => Object.assign(Error(code), { code });
const OFFICIAL_READY_GRACE_MS = 90_000;
export function evidenceReference(value) {
  if (typeof value !== 'string' || value.length > 500 || !/^[a-z][a-z0-9+.-]*:[A-Za-z0-9._:/@%+~#?&=,-]+$/u.test(value))
    return false;
  if (!/^https?:/u.test(value)) return true;
  try {
    const url = new URL(value);
    return (
      !!url.hostname &&
      !url.username &&
      !url.password &&
      ![...url.searchParams.keys()].some((key) => /token|secret|password|signature|^sig$|^key$|^x-amz-/iu.test(key))
    );
  } catch {
    return false;
  }
}
export function createFeishuSourceAdapter({ cli, sourceEvidence = async () => null, clock = Date.now }) {
  const read = async (args, signal) => {
    signal?.throwIfAborted();
    const r = await cli([...args, '--as', 'user', '--format', 'json'], { signal });
    signal?.throwIfAborted();
    if (r?.ok !== true || r.identity !== 'user')
      throw Object.assign(fail('NEXUS_SOURCE_READ_FAILED'), { missingScopes: r?.error?.missing_scopes || [] });
    return r.data;
  };
  return {
    sourceEvidenceHint: (meetingId) => sourceEvidence({ meetingId }),
    async getMeeting(meetingId, { signal } = {}) {
      if (!/^\d{15,22}$/u.test(meetingId || '')) throw fail('SOURCE_MEETING_ID_INVALID');
      const d = await read(
        [
          'vc',
          'meeting',
          'get',
          '--params',
          JSON.stringify({ meeting_id: meetingId, with_participants: true, user_id_type: 'open_id' }),
        ],
        signal,
      );
      if (d.meeting?.id !== meetingId) throw fail('MEETING_INSTANCE_MISMATCH');
      return d.meeting;
    },
    async artifacts(meeting, { signal } = {}) {
      if (![3, 'ended'].includes(meeting?.status)) return { status: 'waiting_for_actual_end' };
      if (!meeting.note_id) return { status: 'pending', reason: 'NOTE_NOT_YET_AVAILABLE' };
      const d = await read(['note', '+detail', '--note-id', meeting.note_id], signal),
        note = d.note;
      if (note?.note_id !== meeting.note_id) throw fail('NOTE_INSTANCE_MISMATCH');
      const embedded = note.note_display_type === 'unified';
      if (!embedded && !['normal', 'unknown'].includes(note.note_display_type))
        throw fail('NOTE_DISPLAY_TYPE_UNSUPPORTED');
      if (!embedded && !note.verbatim_doc_token) return { status: 'pending', reason: 'VERBATIM_NOT_YET_AVAILABLE' };
      const officialSummary = await readOfficialMinutes({
        meeting,
        note,
        signal,
        read: (token, signal) =>
          read(['docs', '+fetch', '--doc', token, '--detail', 'full', '--doc-format', 'markdown'], signal),
      });
      const endedAt = Number(meeting.end_time) * 1000;
      if (
        officialSummary.status !== 'ready' &&
        Number.isFinite(endedAt) &&
        endedAt > 0 &&
        clock() < endedAt + OFFICIAL_READY_GRACE_MS
      )
        return { status: 'pending', reason: officialSummary.reason };
      let document;
      if (embedded) {
        const transcript = await read(
          ['note', '+transcript', '--note-id', note.note_id, '--output', 'transcript.md'],
          signal,
        );
        if (
          transcript?.note_id !== note.note_id ||
          transcript.transcript_format !== 'markdown' ||
          typeof transcript.content !== 'string' ||
          !transcript.content.trim()
        )
          throw fail('UNIFIED_TRANSCRIPT_INVALID');
        document = {
          document_id: 'note:' + note.note_id,
          revision_id: digest(transcript.content),
          content: transcript.content,
        };
      } else {
        const fetched = await read(
          ['docs', '+fetch', '--doc', note.verbatim_doc_token, '--detail', 'full', '--doc-format', 'markdown'],
          signal,
        );
        document = fetched.document;
      }
      if (!document) throw fail('VERBATIM_DOCUMENT_INVALID');
      const hash = digest({ content: document.content, reference_map: document.reference_map || {} });
      let evidence,
        evidenceUnavailable = false;
      try {
        evidence = await sourceEvidence({
          meetingId: meeting.id,
          sourceId: document.document_id,
          sourceVersion: String(document.revision_id),
          sourceHash: hash,
        });
      } catch {
        evidenceUnavailable = true;
      }
      const bound =
        evidence?.meetingId === meeting.id &&
        evidence.sourceId === document.document_id &&
        evidence.sourceVersion === String(document.revision_id) &&
        evidence.sourceHash === hash &&
        evidenceReference(evidence.reference);
      const parsed = parseFeishuVerbatim({
        meeting,
        note,
        document,
        provenance: { identityVerified: true, fullDocument: true },
        anchor: bound ? evidence.anchor : null,
        classifications: bound ? evidence.classifications || {} : {},
      });
      if (evidence) {
        parsed.audit.sourceEvidenceStatus = bound ? 'bound' : 'binding_mismatch';
        parsed.source.provenance.statementEvidenceReference = bound ? evidence.reference : null;
        parsed.source.provenance.lineage = bound ? evidence.lineage || null : null;
        parsed.source.provenance.evidenceHash = bound ? digest(evidence) : null;
      }
      if (evidenceUnavailable) parsed.audit.sourceEvidenceStatus = 'unavailable';
      if (
        bound &&
        evidence.readyAtVerified === true &&
        typeof evidence.readyAt === 'string' &&
        /Z$|[+-]\d\d:\d\d$/u.test(evidence.readyAt) &&
        Number.isFinite(Date.parse(evidence.readyAt))
      )
        parsed.source.readyAt = evidence.readyAt;
      return { status: 'ready', ...parsed, officialSummary, revision: parsed.source.id + '@' + parsed.source.version };
    },
  };
}
