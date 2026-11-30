const esc = (s) =>
  String(s ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
const neg = /尚未|还没|未通过|未完成|没有|不能|不(?:能|会|要|是)|取消|撤回|做不到|难以|不愿/u,
  conditional =
    /如果|只有|假如|建议|拟|可能|争取|拟定|打算|考虑|待定|未定|尚未确定|没[^，。]{0,8}问题[^。]{0,6}再|能否|是否|尝试|希望|计划|的话/u;
// Expand a uniquely located verbatim span outward to complete source sentences.
// ASR punctuation is irregular; the model need not reproduce those boundaries.
// Full turns stay in evidence, and a span cannot cut away its own conditions.
export function summaryEvidence(quotes, evidence) {
  if (quotes == null) return evidence;
  if (!Array.isArray(quotes) || !quotes.length || quotes.length > 8) return evidence;
  const result = [],
    covered = new Set();
  for (const q of quotes) {
    const e = evidence.find((e) => e.turnId === q?.turnId);
    if (!e || typeof q.quote !== 'string' || !q.quote.trim() || q.quote.length > 1000 || !e.quote.includes(q.quote))
      return evidence;
    const start = e.quote.indexOf(q.quote),
      end = start + q.quote.length;
    if (e.quote.indexOf(q.quote, start + 1) >= 0) return evidence;
    const spans = [...e.quote.matchAll(/[^。！？!?；;\n]+[。！？!?；;]?/gu)],
      sentences = spans.map((s) => s[0]);
    const n = spans.findIndex((s) => s.index + s[0].length > start),
      last = spans.findLastIndex((s) => s.index < end);
    if (n < 0 || last < n) return evidence;
    let quote = sentences
      .slice(n, last + 1)
      .join('')
      .trim();
    if (n > 0 && /如果|只有|除非|的话|前提|检查.*问题/u.test(sentences[n - 1])) quote = sentences[n - 1].trim() + quote;
    // A later explicit withdrawal is relevant even when an unrelated sentence
    // separates it from the selected claim. Do not let citation selection hide it.
    for (const later of sentences.slice(last + 1)) if (/撤回|取消|更正|不对|改为/u.test(later)) quote += later.trim();
    result.push({ ...e, quote });
    covered.add(e.turnId);
  }
  return evidence.every((e) => covered.has(e.turnId)) ? result : evidence;
}
export function checkedNarrative(value, evidence, quotes = null) {
  const selected = summaryEvidence(quotes, evidence);
  const text = typeof value === 'string' ? value.trim() : '',
    raw = selected.map((e) => e.quote).join('\n');
  if (!text || text.length > 300 || /ou_[A-Za-z0-9_]+|\b[a-f0-9]{32,}\b|<\/?[a-z]/iu.test(text)) return null;
  const numbers = text.match(/\d+(?:\.\d+)?/gu) || [];
  if (numbers.some((n) => !raw.includes(n))) return null;
  const correction = raw.match(/改为([^。！？!?；;\n]+)/u);
  if (correction && !text.includes(correction[1].trim())) return null;
  const grams = (s) => new Set([...s.matchAll(/(?=([\u3400-\u9fff]{2}))/gu)].map((m) => m[1])),
    own = grams(text.replace(/发言者(?:认为|观点|表示)?|说话人(?:认为|观点|表示)?|会上(?:报告|观点)?/gu, '')),
    known = grams(raw);
  if (own.size >= 6 && [...own].filter((g) => known.has(g)).length / own.size < 0.45) return null;
  for (const name of text.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/gu) || []) if (!raw.includes(name)) return null;
  for (const field of ['负责人', '期限'])
    if (
      new RegExp(field + '[^。；;，,]{0,8}(?:未定|待定|未明确|尚未确定)').test(raw) &&
      new RegExp(field).test(text) &&
      !new RegExp(field + '[^。；;，,]{0,8}(?:未定|待定|未明确|尚未确定)').test(text)
    )
      return null;
  const tentative = /争取|尽量|可能|打算|拟议|拟定|计划尝试/u;
  if (tentative.test(raw) && !tentative.test(text)) return null;
  const attribution = text.match(/(?:^|[。；])([^。；，,：:]{2,12})(?:认为|表示|指出|报告|提出)/u);
  if (
    attribution &&
    !['发言者', '说话人', '会上'].includes(attribution[1]) &&
    !raw.includes(attribution[1]) &&
    !evidence.some((e) => e.speakerKnown && e.speakerName === attribution[1])
  )
    return null;
  if ((neg.test(raw) && !neg.test(text)) || (conditional.test(raw) && !conditional.test(text))) return null;
  return text;
}
export function checkedHeading(value, evidence) {
  const text = typeof value === 'string' ? value.trim() : '',
    raw = evidence.map((e) => e.quote).join('\n');
  if (!text || text.length > 32 || /[<>]|ou_|[a-f0-9]{32}/iu.test(text)) return null;
  if ((text.match(/\d+/gu) || []).some((n) => !raw.includes(n))) return null;
  if (/已|未|完成|通过|决定|确认|负责/u.test(text)) return raw.includes(text) ? text : null;
  const parts = [...text.matchAll(/(?=([\u3400-\u9fff]{2}))/gu)].map((m) => m[1]);
  return parts.some((p) => raw.includes(p)) ? text : null;
}
export const localMeetingTime = (iso) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
function sourceLink(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}
export function renderReadableMinutes(draft) {
  let out = '<title>' + esc(draft.title + ' 会议纪要') + '</title>';
  if (draft.meetingStartedAt && draft.meetingEndedAt)
    out +=
      '<p>' +
      esc(
        '会议时间（北京时间）：' +
          localMeetingTime(draft.meetingStartedAt) +
          ' 至 ' +
          localMeetingTime(draft.meetingEndedAt),
      ) +
      '</p>';
  if (/模拟|示例|演示/u.test(draft.title)) out += '<p>本场包含模拟内容，不作为实际业务承诺。</p>';
  out += '<p>按原始逐字稿整理，未经参会人审阅确认；会上观点与进展报告不等于已核实事实。</p>';
  const unique = new Map(),
    rank = { action: 5, open_question: 4, decision: 3, proposal: 2, discussion: 1 };
  for (const topic of draft.topics)
    for (const item of topic.items) {
      const key = item.evidence
          .map((e) => e.turnId)
          .sort()
          .join('|'),
        old = unique.get(key);
      if (!old || rank[item.kind] > rank[old.kind]) unique.set(key, { ...item, topic: topic.heading || topic.title });
    }
  const items = [...unique.values()].map((item, n) => {
    const raw = item.evidence.map((e) => e.quote).join('；');
    return {
      ...item,
      display: item.semanticStatus
        ? item.semanticStatus === 'supported'
          ? item.summary
          : null
        : checkedNarrative(item.summary, item.evidence, item.summaryQuotes) || (raw.length <= 160 ? raw : null),
      anchor: n + 1,
    };
  });
  // Unchecked long prose remains in stored evidence. Never truncate it or
  // silently substitute an entire paragraph into the reader's summary.
  const groups = [
    ['议题与结论', items.filter((i) => i.display && !['open_question', 'action'].includes(i.kind))],
    ['会上提出的安排', items.filter((i) => i.display && i.kind === 'action')],
    ['待定与待核对', items.filter((i) => !i.display || i.kind === 'open_question')],
  ];
  for (const [title, rows] of groups) {
    if (!rows.length) continue;
    out += '<h1 seq="auto">' + title + '</h1>';
    for (const i of rows) {
      out += '<h2 seq="auto">' + esc(i.topic) + '</h2>';
      const names = [...new Set(i.evidence.filter((e) => e.speakerKnown && e.speakerName).map((e) => e.speakerName))],
        who = names.length ? names.join('、') : '未识别说话人';
      const label =
        i.kind === 'discussion'
          ? '会上观点／报告（' + who + '）：'
          : i.kind === 'proposal'
            ? '建议（' + who + '）：'
            : i.kind === 'decision'
              ? '会上的决定表述：'
              : '';
      out += '<p>' + esc(i.display ? label + i.display : '本项概括尚需核对，请按来源时间查看原稿。') + '</p>';
      if (i.kind === 'action')
        out +=
          '<p>' +
          esc(
            '负责人表述：' +
              (i.owner?.status === 'source_quote' ? i.owner.text : '待核对') +
              '；时间与条件：' +
              (i.deadline?.status === 'source_quote' ? i.deadline.text : '待核对') +
              '。待讨论，不作为已派工或完成回报。',
          ) +
          '</p>';
      out += '<p>' + esc('原稿依据 ' + i.anchor) + '</p>';
    }
  }
  out += '<h1 seq="auto">原稿来源</h1>';
  const links = [...new Set(items.flatMap((i) => i.evidence.map((e) => sourceLink(e.sourceUrl)).filter(Boolean)))];
  for (const [n, url] of links.entries())
    out += '<p><a href="' + esc(url) + '">查看原始逐字稿' + (links.length > 1 ? ' ' + (n + 1) : '') + '</a></p>';
  for (const i of items) {
    const times = [...new Set(i.evidence.map((e) => e.relativeTime).filter(Boolean))],
      refs = [
        ...new Set(
          i.evidence.map((e) => {
            const link = sourceLink(e.sourceUrl);
            return link ? '逐字稿' + (links.length > 1 ? ' ' + (links.indexOf(link) + 1) : '') : '来源链接待核对';
          }),
        ),
      ];
    out +=
      '<p>' +
      esc(
        '依据 ' +
          i.anchor +
          '：' +
          refs.join('、') +
          '；' +
          (times.length ? '相对录音 ' + times.join('、') : '时间未标注') +
          (i.evidence.some((e) => !e.speakerKnown) ? '；含未识别说话人' : ''),
      ) +
      '</p>';
  }
  if (draft.officialReview?.source)
    out +=
      '<p>' +
      esc(
        '官方纪要辅助校对：' +
          (draft.officialReview.status === 'official_assisted'
            ? '已找到与原稿相符的内容'
            : '存在未核清内容，保留待核状态'),
      ) +
      '</p>';
  return out;
}

export function officialFirstItems(draft) {
  const unique = new Map(),
    rank = { action: 5, open_question: 4, decision: 3, proposal: 2, discussion: 1 };
  const reviewPriority = (item) => (item.semanticStatus === 'contradicted' ? 2 : Number(Boolean(item.display)));
  for (const topic of draft.topics)
    for (const item of topic.items) {
      const claim = String(item.summary || item.proposedSummary || '').replace(/\s+/gu, '');
      const key = JSON.stringify([item.evidence.map((e) => e.turnId).sort(), claim]);
      const display = item.semanticStatus
        ? item.semanticStatus === 'supported'
          ? item.summary
          : null
        : checkedNarrative(item.summary, item.evidence, item.summaryQuotes);
      const candidate = { ...item, topic: topic.heading || topic.title, display };
      const previous = unique.get(key);
      if (
        !previous ||
        reviewPriority(candidate) > reviewPriority(previous) ||
        (reviewPriority(candidate) === reviewPriority(previous) && rank[item.kind] > rank[previous.kind])
      ) {
        unique.set(key, candidate);
      } else if (
        previous.kind === 'action' &&
        previous.semanticStatus === 'supported' &&
        item.kind === 'action' &&
        item.semanticStatus === 'supported' &&
        item.officialParagraphIds?.length
      ) {
        previous.officialParagraphIds = [
          ...new Set([...(previous.officialParagraphIds || []), ...item.officialParagraphIds]),
        ];
      }
    }
  return [...unique.values()].map((item, index) => ({ ...item, anchor: index + 1 }));
}

export function renderOfficialFirstMinutes(draft) {
  const items = officialFirstItems(draft);
  const decisions = items.filter((i) => i.display && i.kind === 'decision');
  const actions = items.filter((i) => i.display && i.kind === 'action');
  const unresolved = items.filter((i) => !i.display || i.kind === 'open_question');
  const topics = new Map();
  for (const item of items.filter((i) => i.display && ['discussion', 'proposal'].includes(i.kind))) {
    const rows = topics.get(item.topic) || [];
    rows.push(item);
    topics.set(item.topic, rows);
  }
  const section = (title) => '<h1>' + esc(title) + '</h1>';
  const list = (rows, format) =>
    rows.length
      ? '<ul>' + rows.map((i) => '<li>' + esc(format(i) + ' [依据 ' + i.anchor + ']') + '</li>').join('') + '</ul>'
      : '';
  const sourceLinks = [
    ...new Set(items.flatMap((i) => i.evidence.map((e) => sourceLink(e.sourceUrl)).filter(Boolean))),
  ];
  const link = (url, label) => '<p><a href="' + esc(url) + '">' + esc(label) + '</a></p>';
  let out = '<title>' + esc(draft.title + ' 会议纪要') + '</title>';
  if (draft.meetingStartedAt && draft.meetingEndedAt)
    out +=
      '<p>' + esc(localMeetingTime(draft.meetingStartedAt) + ' 至 ' + localMeetingTime(draft.meetingEndedAt)) + '</p>';
  if (/模拟|示例|演示/u.test(draft.title)) out += '<p>本场包含模拟内容，实际业务承诺待核实。</p>';
  out += '<p>依据飞书智能纪要和原始逐字稿整理。待核实事项单独标注。</p>';
  if (decisions.length) out += section('关键结论') + list(decisions, (i) => i.display);
  if (topics.size) {
    out += section('议题摘要');
    for (const [title, rows] of topics)
      out +=
        '<h2>' + esc(title) + '</h2>' + list(rows, (i) => (i.kind === 'proposal' ? '建议｜' + i.display : i.display));
  }
  if (actions.length)
    out +=
      section('待办') +
      list(
        actions,
        (i) =>
          i.display +
          '｜' +
          (i.owner?.status === 'source_quote' ? i.owner.text : '责任人待确认') +
          '｜' +
          (i.deadline?.status === 'source_quote' ? i.deadline.text : '时间待确认'),
      );
  const unverifiedActions = (draft.officialReview?.items || []).filter(
    (row) => row.isAction && row.status !== 'source_supported',
  ).length;
  if (unresolved.length || unverifiedActions)
    out += section('未决与待核实') + list(unresolved, (i) => i.display || i.topic + '（参见原稿）');
  if (unverifiedActions) out += '<p>' + esc('智能纪要另有 ' + unverifiedActions + ' 条待办未获原稿支持。') + '</p>';
  out += section('原始资料与依据');
  const officialUrl = sourceLink(draft.officialReview?.source?.url);
  if (officialUrl) out += link(officialUrl, '飞书智能纪要');
  for (const [index, url] of sourceLinks.entries()) out += link(url, '原始逐字稿 ' + (index + 1));
  for (const item of items) {
    const times = [...new Set(item.evidence.map((e) => e.relativeTime).filter(Boolean))];
    const indexes = [
      ...new Set(item.evidence.map((e) => sourceLinks.indexOf(sourceLink(e.sourceUrl)) + 1).filter(Boolean)),
    ];
    out +=
      '<p>' +
      esc(
        '依据 ' +
          item.anchor +
          '｜' +
          (indexes.length ? '逐字稿 ' + indexes.join('、') : '来源待核实') +
          '｜' +
          (times.join('、') || '时间未标注'),
      ) +
      '</p>';
  }
  return out;
}

export function renderLegacyReadableMinutes(draft) {
  let out = '<title>' + esc(draft.title + ' 会议纪要') + '</title>';
  if (draft.meetingStartedAt && draft.meetingEndedAt)
    out +=
      '<p>' +
      esc(
        '会议时间（北京时间）：' +
          localMeetingTime(draft.meetingStartedAt) +
          ' 至 ' +
          localMeetingTime(draft.meetingEndedAt),
      ) +
      '</p>';
  const names = [
    ...new Set(
      draft.topics.flatMap((t) => t.items.flatMap((i) => i.evidence.map((e) => e.speakerName).filter(Boolean))),
    ),
  ];
  if (names.length) out += '<p>' + esc('逐字稿中的参会人：' + names.join('、')) + '</p>';
  if (/模拟|示例|演示/u.test(draft.title)) out += '<p>本场包含模拟内容，不作为实际业务承诺。</p>';
  out += '<p>以下按原稿整理，未经参会人审阅确认；建议与未决事项不作为派工。</p>';
  const unique = new Map(),
    rank = { action: 5, open_question: 4, decision: 3, proposal: 2, discussion: 1 };
  for (const topic of draft.topics)
    for (const item of topic.items) {
      const key = item.evidence
          .map((e) => e.turnId)
          .sort()
          .join('|'),
        old = unique.get(key);
      if (!old || rank[item.kind] > rank[old.kind]) unique.set(key, { ...item, topic: topic.heading || topic.title });
    }
  const items = [...unique.values()].map((item, i) => ({ ...item, anchor: i + 1 }));
  const groups = [
    ['讨论摘要', items.filter((i) => !['open_question', 'action'].includes(i.kind))],
    ['未决问题', items.filter((i) => i.kind === 'open_question')],
    ['待办与待讨论安排', items.filter((i) => i.kind === 'action')],
  ];
  for (const [title, rows] of groups) {
    if (!rows.length) continue;
    out += '<h1 seq="auto">' + title + '</h1>';
    for (const i of rows) {
      out +=
        '<h2 seq="auto">' +
        esc(i.topic) +
        '</h2><p>' +
        esc(
          i.summary ||
            (i.evidence.map((e) => e.quote).join('\n').length <= 300
              ? i.evidence.map((e) => e.quote).join('\n')
              : '本项概括尚需核对，请查看末尾原稿来源。'),
        ) +
        '</p>';
      if (i.kind === 'action')
        out +=
          '<p>' +
          esc(
            '负责人：' +
              (i.owner?.status === 'source_quote' ? i.owner.text : '未明确') +
              '；期限：' +
              (i.deadline?.status === 'source_quote' ? i.deadline.text : '未明确') +
              '。' +
              (i.owner?.status === 'source_quote' && i.deadline?.status === 'source_quote'
                ? ''
                : '待讨论，不作为已派工。'),
          ) +
          '</p>';
      out += '<p>' + esc('原稿依据见附录 ' + i.anchor) + '</p>';
    }
  }
  out += '<h1 seq="auto">来源与核对</h1>';
  for (const i of items) {
    out += '<h2 seq="auto">' + esc('依据 ' + i.anchor) + '</h2>';
    for (const e of i.evidence) {
      out +=
        '<p>' +
        esc(
          (e.speakerName || '未识别说话人') +
            '｜' +
            (e.relativeTime ? '相对录音 ' + e.relativeTime : '时间未标注') +
            '｜原稿修订' +
            e.sourceVersion,
        ) +
        '</p><blockquote><p>' +
        esc(e.quote) +
        '</p></blockquote>';
      if (e.sourceUrl && /^https:\/\//u.test(e.sourceUrl))
        out += '<p><a href="' + esc(e.sourceUrl) + '">查看原始逐字稿</a></p>';
    }
  }
  if (draft.officialReview?.source)
    out +=
      '<p>' +
      esc(
        '官方纪要辅助校对：' +
          (draft.officialReview.status === 'official_assisted'
            ? '已找到与原稿相符的内容'
            : '存在未核清内容，正文以原稿为依据'),
      ) +
      '</p>';
  return out;
}
