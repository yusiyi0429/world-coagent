import { sourcePresentation, readSemanticReview } from './minutes-semantic-review.mjs';
import {
  checkedNarrative,
  checkedHeading,
  renderReadableMinutes,
  renderLegacyReadableMinutes,
  renderOfficialFirstMinutes,
  officialFirstItems,
} from './minutes-readable.mjs';
import { associateMeetingItems, renderAssociationAppendix } from './object-association.mjs';
import { digest } from './queue.mjs';
import { reviewOfficialMinutes } from './official-minutes.mjs';
import { explicitDecision, validateSources } from './contracts.mjs';
const fail = (code) => Object.assign(Error(code), { code });
const escape = (s) =>
  String(s ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
const safe = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max;
// The summarizer selects and groups source turns. It cannot supply replacement
// factual prose, speaker identities, timestamps, or inferred owners.
export async function generateMinutesDraft({
  meeting,
  sources,
  generate,
  signal,
  officialSummary = null,
  objectCandidates = [],
}) {
  if (validateSources(sources, meeting.id)) throw fail('MINUTES_SOURCE_INVALID');
  if (sources.some((s) => !['native_transcript', 'minutes_transcript'].includes(s.kind) || s.coverage !== 'complete'))
    throw fail('MINUTES_SOURCE_KIND_OR_COVERAGE_INVALID');
  const presentations = new Map(sources.map((s) => [s.id, sourcePresentation(s)]));
  const index = new Map();
  for (const source of sources)
    for (const turn of source.turns) {
      if (typeof turn.id !== 'string' || !turn.id.trim()) throw fail('MINUTES_TURN_ID_INVALID');
      if (index.has(turn.id)) throw fail('MINUTES_DUPLICATE_TURN');
      index.set(turn.id, { source, turn });
    }
  const selector = await generate({
    meeting: structuredClone(meeting),
    sources: structuredClone(sources),
    officialSummary,
    objectCandidates,
    signal,
    contract:
      'Select up to 12 topics. Each title must be a verbatim excerpt from its referenced turns. At most 40 items total. Each topic title <=80 characters. Items: kind discussion/decision/proposal/open_question/action, turnIds containing 1 to 4 unique existing IDs (never 5 or more). Split an item into separate non-overlapping claims if more evidence is needed. Optional ownerQuote/deadlineQuote must be whole verbatim clauses from the same action. Return source references plus concise evidence-bound summaries; never invent facts, infer speakers, or invent dates.',
  });
  if (!Array.isArray(selector?.topics) || !selector.topics.length || selector.topics.length > 12)
    throw fail('MINUTES_TOPICS_INVALID');
  const semantic = readSemanticReview({ meeting, sources, selector });
  const officialReview = reviewOfficialMinutes(officialSummary, selector.officialReview, sources);
  const verifiedActions = new Map(
    officialReview.items
      .filter((row) => row.isAction && row.status === 'source_supported')
      .map((row) => [row.paragraphId, row.turnIds]),
  );
  const topics = [],
    review = [];
  let itemCount = 0;
  for (const topic of selector.topics) {
    if (!safe(topic.title, 80) || !Array.isArray(topic.items) || !topic.items.length)
      throw fail('MINUTES_TOPIC_INVALID');
    const items = [];
    for (const item of topic.items) {
      if (++itemCount > 40) throw fail('MINUTES_TOO_MANY_ITEMS');
      if (
        !['discussion', 'decision', 'proposal', 'open_question', 'action'].includes(item.kind) ||
        !Array.isArray(item.turnIds) ||
        !item.turnIds.length ||
        item.turnIds.length > 4 ||
        new Set(item.turnIds).size !== item.turnIds.length
      )
        throw fail('MINUTES_ITEM_INVALID');
      const evidence = item.turnIds.map((id) => {
        const r = index.get(id);
        if (!r || r.turn.self === true || meeting.participants?.some((p) => p.id === r.turn.speakerId && p.agent))
          throw fail('MINUTES_EVIDENCE_INVALID');
        if (!safe(r.turn.text, 5000)) throw fail('MINUTES_QUOTE_TOO_LONG_OR_EMPTY');
        return {
          turnId: id,
          sourceId: r.source.id,
          sourceVersion: r.source.version,
          quote: r.turn.text,
          sourceUrl: presentations.get(r.source.id).url,
          speakerName: presentations.get(r.source.id).name(r.turn),
          speakerId: r.turn.speakerId,
          speakerKnown: r.turn.speakerVerified === true,
          relativeTime: r.turn.relativeTime || null,
          at: r.turn.timeVerified === true ? r.turn.at : null,
          scope: r.turn.scopeVerified ? r.turn.scope : 'unknown',
        };
      });
      let kind = item.kind;
      const text = evidence.map((e) => e.quote).join('\n');
      if (kind === 'decision' && !explicitDecision(text)) {
        kind = 'discussion';
        review.push({ code: 'DECISION_LABEL_NOT_SUPPORTED', turnIds: item.turnIds });
      }
      const clauses = text
          .split(/[，,。；;！？!?\n]/u)
          .map((x) => x.trim())
          .filter(Boolean),
        conditional = /如果|假如|倘若|撤回|备选/u.test(text);
      const field = (value, label) => {
        if (value == null) return { status: 'not_extracted', text: '尚未提取，需查原稿' };
        const related =
          label === 'OWNER'
            ? /负责|负责人|由.+(?:做|处理)|来做/u.test(value)
            : /期限|时间|日期|周[一二三四五六日天]|[本下]周|月|日|号|今天|明天|后天|截至|之前|前完成/u.test(value);
        if (conditional || !safe(value, 200) || !clauses.includes(value) || !related) {
          review.push({ code: label + '_EXTRACTION_UNVERIFIED', turnIds: item.turnIds });
          return { status: 'needs_review', text: '尚未核清' };
        }
        return { status: 'source_quote', text: value };
      };
      const semanticRow = semantic?.rows.get(semantic.packet?.items[itemCount - 1]?.itemId),
        semanticStatus = semantic ? semanticRow?.verdict || 'uncertain' : null;
      const summary = semantic
        ? semanticStatus === 'supported' && safe(item.summary, 300)
          ? item.summary
          : null
        : checkedNarrative(item.summary, evidence, item.summaryQuotes);
      const officialParagraphIds =
        kind === 'action' && Array.isArray(item.officialParagraphIds)
          ? [
              ...new Set(
                item.officialParagraphIds.filter((id) =>
                  verifiedActions.get(id)?.some((turnId) => item.turnIds.includes(turnId)),
                ),
              ),
            ]
          : [];
      items.push({
        kind,
        text,
        evidence,
        summary,
        semanticStatus,
        ...(officialParagraphIds.length ? { officialParagraphIds } : {}),
        proposedKind: item.kind,
        proposedSummary: item.summary || null,
        summaryQuotes: Array.isArray(item.summaryQuotes) ? item.summaryQuotes.slice(0, 8) : null,
        objectRefs: Array.isArray(item.objectRefs)
          ? item.objectRefs.filter((x) => typeof x === 'string').slice(0, 12)
          : [],
        objectBindings: Array.isArray(item.objectBindings) ? item.objectBindings.slice(0, 12) : [],
        ...(kind === 'action'
          ? { owner: field(item.ownerQuote, 'OWNER'), deadline: field(item.deadlineQuote, 'DEADLINE') }
          : {}),
        companyFactEligible: false,
      });
    }
    const titleLinked = items.some((i) => i.evidence.some((e) => e.quote.includes(topic.title)));
    if (!titleLinked) review.push({ code: 'TOPIC_TITLE_NOT_SOURCE_LINKED', proposedTitle: topic.title });
    topics.push({
      title: titleLinked ? topic.title : '议题 ' + (topics.length + 1),
      proposedTitle: topic.title,
      titleLinked,
      heading: checkedHeading(
        topic.heading,
        items.flatMap((i) => i.evidence),
      ),
      items,
    });
  }
  const association = associateMeetingItems({ topics }, objectCandidates);
  return {
    presentationVersion: officialSummary?.status === 'ready' ? 'official-first-v1' : 'readable-v2',
    semanticReview: semantic?.record || null,
    generationProvenance: selector.generationProvenance || null,
    meetingStartedAt: meeting.startedAt || null,
    meetingEndedAt: meeting.endedAt || null,
    association,
    meetingId: meeting.id,
    title: meeting.title || '会议',
    status: 'draft',
    officialReview,
    scopeContext: /模拟|示例|演示/u.test(meeting.title || '')
      ? '本场标题含模拟、示例或演示；以下记录会议中的表述，不认定为真实业务承诺。'
      : '以下记录会议中的表述；业务范围未核实的内容不认定为公司事实。',
    topics,
    review,
    sourceFingerprint: digest(sources.map((s) => ({ id: s.id, version: s.version, hash: s.hash || digest(s.turns) }))),
    companyFactEligible: false,
    externalWrites: false,
  };
}
export function assertOfficialMinutesCoverage(draft) {
  if (draft.presentationVersion !== 'official-first-v1') return;
  const items = officialFirstItems(draft);
  if (!items.some((item) => item.display)) throw fail('MINUTES_NO_VERIFIED_CONTENT');
  const coveredActions = new Set(
    items.filter((item) => item.kind === 'action' && item.display).flatMap((item) => item.officialParagraphIds || []),
  );
  const missingAction = draft.officialReview.items.some(
    (row) => row.isAction && row.status === 'source_supported' && !coveredActions.has(row.paragraphId),
  );
  if (missingAction) throw fail('MINUTES_OFFICIAL_ACTION_MISSING');
}
export function renderMinutesDraftXml(draft) {
  if (draft.presentationVersion === 'official-first-v1')
    return renderOfficialFirstMinutes(draft) + renderAssociationAppendix(draft.association, { readerCompact: true });
  if (draft.presentationVersion === 'readable-v2')
    return renderReadableMinutes(draft) + renderAssociationAppendix(draft.association, { readerCompact: true });
  if (draft.presentationVersion === 'readable-v1')
    return renderLegacyReadableMinutes(draft) + renderAssociationAppendix(draft.association, { compact: true });
  const labels = {
    discussion: '讨论',
    decision: '决定表述',
    proposal: '建议',
    open_question: '未决问题',
    action: '责任安排',
  };
  let out =
    '<title>' +
    escape(draft.title + ' 会议纪要草稿') +
    '</title><p>由原始逐字稿整理，未经参会人审阅确认。</p><p>' +
    escape(draft.scopeContext) +
    '</p>';
  if (draft.officialReview?.source)
    out +=
      '<p>' +
      escape(
        '官方纪要辅助校对：' +
          (draft.officialReview.status === 'official_assisted'
            ? '已找到可与原稿核对的段落'
            : '尚未核清，正文保留原稿') +
          '；来源' +
          draft.officialReview.source.id +
          '，修订' +
          draft.officialReview.source.version +
          '。',
      ) +
      '</p>';
  for (const topic of draft.topics) {
    out += '<h1 seq="auto">' + escape(topic.title) + '</h1>';
    for (const item of topic.items) {
      out += '<h2 seq="auto">' + labels[item.kind] + '</h2>';
      for (const e of item.evidence) {
        const who = e.speakerKnown ? '逐字稿标识 ' + e.speakerId : '未识别说话人',
          time = e.at || '相对录音 ' + (e.relativeTime || '时间未标注');
        out +=
          '<p>' +
          escape(
            who +
              '｜' +
              time +
              '｜' +
              (e.scope === 'simulation' ? '模拟内容' : e.scope === 'production' ? '已核业务范围' : '业务/模拟范围未核'),
          ) +
          '</p><blockquote><p>' +
          escape(e.quote) +
          '</p></blockquote><p>' +
          escape('来源：' + e.sourceId + '，修订' + e.sourceVersion + '，段落' + e.turnId) +
          '</p>';
      }
      if (item.kind === 'action')
        out +=
          '<p>' +
          escape(
            '负责人表述：' +
              item.owner.text +
              '；期限表述：' +
              item.deadline.text +
              '。仅记录原话，不创建任务或确认责任。',
          ) +
          '</p>';
    }
  }
  if (draft.review.length)
    out +=
      '<h1 seq="auto">待核对</h1><p>' +
      escape(draft.review.length + '项标签或责任字段需核对；未采用无来源的提取结果。') +
      '</p>';
  return out + renderAssociationAppendix(draft.association);
}
