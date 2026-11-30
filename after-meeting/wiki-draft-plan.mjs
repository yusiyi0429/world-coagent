import { digest } from './queue.mjs';
import { assertOfficialMinutesCoverage, generateMinutesDraft, renderMinutesDraftXml } from './minutes-draft.mjs';
import { nexusMeetingIdentity } from '@nexus/meeting/meeting-identity.mjs';
import { resolveWikiTarget, wikiDestinationKey } from './wiki-publication.mjs';
const fail = (code) => Object.assign(Error(code), { code });
const esc = (s) =>
  String(s).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
export async function makeWikiDraftPlan({
  meeting,
  sources,
  draft,
  sourceRevision,
  objectCandidates = [],
  officialSummary = null,
  target = 'https://example.feishu.cn/wiki/ExampleWikiNodeToken0000001',
}) {
  const destination = resolveWikiTarget(target);
  if (
    !/^\d{15,22}$/u.test(meeting?.id || '') ||
    ![3, 'ended'].includes(meeting.status) ||
    draft?.meetingId !== meeting.id ||
    !sourceRevision
  )
    throw fail('WIKI_DRAFT_INSTANCE_INVALID');
  if (
    !Number.isFinite(Date.parse(meeting.startedAt)) ||
    !Number.isFinite(Date.parse(meeting.endedAt)) ||
    Date.parse(meeting.startedAt) > Date.parse(meeting.endedAt)
  )
    throw fail('MEETING_TIME_INVALID');
  if (!Array.isArray(meeting.participants) || !meeting.participants.some((p) => p.attended && !p.agent))
    throw fail('MEETING_ATTENDEES_UNAVAILABLE');
  const selector = {
    semanticReview: draft.semanticReview,
    generationProvenance: draft.generationProvenance,
    officialReview: (draft.officialReview?.items || [])
      .filter((r) => r.status === 'source_supported')
      .map((r) => ({
        paragraphId: r.paragraphId,
        verdict: 'supported',
        criticalFieldsChecked: true,
        turnIds: r.turnIds,
      })),
    topics: draft.topics.map((topic) => ({
      title: topic.title,
      heading: topic.heading,
      items: topic.items.map((item) => ({
        kind: item.proposedKind || item.kind,
        summary: item.proposedSummary || item.summary,
        summaryQuotes: item.summaryQuotes,
        objectRefs: item.objectRefs || [],
        objectBindings: item.objectBindings || [],
        officialParagraphIds: item.officialParagraphIds,
        turnIds: item.evidence.map((e) => e.turnId),
        ...(item.kind === 'action'
          ? {
              ...(item.owner?.status === 'source_quote'
                ? { ownerQuote: item.owner.text }
                : item.owner?.status === 'needs_review'
                  ? { ownerQuote: '[待核对]' }
                  : {}),
              ...(item.deadline?.status === 'source_quote'
                ? { deadlineQuote: item.deadline.text }
                : item.deadline?.status === 'needs_review'
                  ? { deadlineQuote: '[待核对]' }
                  : {}),
            }
          : {}),
      })),
    })),
  };
  const rebuilt = await generateMinutesDraft({
    meeting,
    sources,
    generate: async () => selector,
    objectCandidates,
    officialSummary,
  });
  if (draft.presentationVersion) rebuilt.presentationVersion = draft.presentationVersion;
  else delete rebuilt.presentationVersion;
  assertOfficialMinutesCoverage(rebuilt);
  if (!draft.association) delete rebuilt.association; // Preserve already-published legacy bodies/effect hashes.
  const recipients = [],
    unresolved = [];
  for (const p of meeting.participants.filter(
    (p) => p.attended === true && !p.agent && p.id !== nexusMeetingIdentity.openId,
  )) {
    if (p.idType !== 'open_id' || !/^ou_[A-Za-z0-9_]+$/u.test(p.id || '') || p.room) {
      unresolved.push(p.id || 'unresolved');
      continue;
    }
    if (!recipients.includes(p.id)) recipients.push(p.id);
  }
  const date = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(meeting.startedAt)),
    title = date + ' ' + String(meeting.title || '会议') + ' 会议纪要';
  const body =
    (rebuilt.presentationVersion
      ? ''
      : '<p>' + esc('会议时间：' + meeting.startedAt + ' 至 ' + meeting.endedAt) + '</p>') +
    renderMinutesDraftXml(rebuilt).replace(/^<title>[\s\S]*?<\/title>/u, '');
  return {
    key: wikiDestinationKey(meeting.id, destination),
    meetingId: meeting.id,
    ...destination,
    title,
    sourceRevision,
    sourceFingerprint: rebuilt.sourceFingerprint,
    body,
    fullXml: '<title>' + esc(title) + '</title>' + body,
    recipients,
    unresolved,
    operatorId: nexusMeetingIdentity.openId,
    companyFactEligible: false,
    externalWrites: false,
  };
}
