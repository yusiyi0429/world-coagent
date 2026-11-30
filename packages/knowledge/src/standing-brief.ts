// Standing brief: a ~2000-character digest of the company ontology kept beside the realtime voice.
// Before the meeting it is built from the topic, participants and documents; during the meeting it is
// refreshed every minute from the latest discussion, and early when someone names an object that
// is not in it yet. Every line carries its source object, version and snapshot time, so the fast mouth
// can state ontology facts plainly and say where they come from.
import type { ContentBlock, ObjectEvents, ObjectHeader, WorldObject } from '@nexus/world/read.ts';
import { correctTerms } from './glossary.ts';
import type { BriefEntry, ObjectRecord, RecordRow, Source, TranscriptEntry } from './types.ts';

export type Snippet = { title: string; content: string };
export type BriefWorld = {
  ready: boolean;
  list(signal?: AbortSignal): Promise<ObjectHeader[]>;
  object(objectId: string, signal?: AbortSignal): Promise<WorldObject>;
  events(objectId: string, signal?: AbortSignal): Promise<ObjectEvents>;
  companySources(question: string, signal?: AbortSignal): Promise<Source[]>;
};
type BriefObject = WorldObject & { domain_id?: string };
type Business = Partial<NonNullable<WorldObject['business']>>;
type ReadObject = {
  version: number;
  at: number;
  object: BriefObject | null;
  recordsFailed?: boolean;
  record?: RecordRow | null;
  records?: RecordRow[];
  type: string;
  title: string;
  failed?: boolean;
  refreshFailed?: boolean;
};
export type IndexedObject = {
  objectId: string;
  type: string;
  title: string;
  version: number | undefined;
  text: string;
  snapshot: string;
  snapshotAt: string | null;
  records: RecordRow[];
};
export type DocumentBrief = {
  sourceId: string;
  documentId: string | null;
  documentVersion: string | number | null;
  contentDigest: string | null;
  title: string;
  status: string;
  coverage: { readChars: number; truncated: boolean; selectedUnits: number; totalUnits: number };
  excerpts: { quote: string; unitIndex: number }[];
  text: string;
};
export type MeetingTurn = { id: string; text: string; who: string; at: number | string | null; conflict: boolean };
type DiscussionKind = 'rejection' | 'question' | 'stated_decision' | 'proposal';
type DiscussionItem = MeetingTurn & { kind: DiscussionKind; status: 'unverified' };
export type DiscussionState = {
  items: DiscussionItem[];
  updatedAt: number;
  omitted: number;
  latestId: string | null;
  latest: MeetingTurn | null;
  signalId: string | null;
};
type MeetingQuestion = { who: string; text: string; at: number | null };
type RankedEntry = BriefEntry & { score: number };
export type StandingBrief = {
  companyProgress: Source | null;
  companyContext: Source[] | null;
  index: IndexedObject[];
  timeline: ObjectRecord[];
  text: string;
  refreshedAt: number;
  documentBriefs: DocumentBrief[];
  discussion: {
    phase: 'discussion' | 'prior';
    turns: number;
    conflicts: number;
    active: string[];
    weights: Record<string, number>;
  };
  readFailures: string[];
  entries: BriefEntry[];
  all: BriefEntry[];
  detailed: Set<string | undefined>;
  objects: Map<string, ReadObject>;
  catalog: ObjectHeader[];
  mentioned: Set<string>;
};
type CompanyEvent = {
  kind?: string;
  readable_text?: string;
  content?: { text?: string };
  withdrawn_by?: unknown[];
  corrected_by?: unknown[];
  occurred_at?: string;
};

// "TOKEN Hub" in speech is "TokenHub" in the ontology: compare names without case, spaces or separators.
const squash = (v: unknown) =>
  String(v || '')
    .toLowerCase()
    .replace(/[\s·._\-/&]+/g, '');
const named = (text: string, name: string) => {
  const n = squash(name);
  return n.length >= 3 && squash(text).includes(n);
};
const overlap = (a: Set<string>, b: Set<string>) => {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n;
};
export function terms(value: unknown) {
  const set = new Set<string>(),
    text = String(value)
      .toLowerCase()
      // E&O, ENO, "E N O", "E 和 O" are one unit; single letters are not terms, so give them one shared term.
      .replace(/(?<![a-z])e\s*(?:和|与|跟|&|and|n)\s*o(?![a-z])/g, ' eno ')
      .replace(/engine\s*&\s*ontology/g, '$& eno');
  for (const part of text.match(/[a-z0-9]{2,}|[\p{Script=Han}]+/gu) || []) {
    if (/^[a-z0-9]/.test(part)) set.add(part);
    else for (let i = 0; i < part.length - 1; i++) set.add(part.slice(i, i + 2));
  }
  return set;
}

function chunks(text: string, size = 320) {
  const out: string[] = [],
    paragraphs = String(text)
      .split(/\n{1,}/)
      .map((p) => p.trim())
      .filter(Boolean);
  let buffer = '';
  for (const p of paragraphs) {
    if (buffer && buffer.length + p.length > size) {
      out.push(buffer);
      buffer = '';
    }
    if (p.length > size) {
      for (let i = 0; i < p.length; i += size) out.push(p.slice(i, i + size));
    } else buffer += (buffer ? '\n' : '') + p;
  }
  if (buffer) out.push(buffer);
  return out;
}

// Where a source came from, spoken plainly so the model can tell the user.
export function sourceLabel(source: Source | null | undefined) {
  switch (source?.origin) {
    case 'curated_company_progress':
      return '人工提供公司进展';
    case 'web_search':
      return '联网搜索结果';
    case 'feishu_meeting_document':
      return '本场关联文档';
    case 'feishu_meeting_context':
      return '本场会议信息（主题、参会人、聊天）';
    case 'feishu_knowledge':
      return '飞书知识库';
    // Snapshots are progress written by an owner or their Agent, not ontology content (user, 10-20).
    default:
      return source?.classification === 'record_collection'
        ? '进展与代录记录（未确认）'
        : source?.classification === 'unconfirmed_snapshot'
          ? '快照（负责人记的进展，未确认）'
          : '公司本体';
  }
}
// Company data read from world-02, whether ontology content or a snapshot: counts as evidence for the guard.
// Pick the most relevant paragraphs across sources within a character budget.
type Candidate = { index: number; source: Source; text: string; position: number; score: number };
export function selectSnippets(
  sources: Source[],
  question: string,
  { budget = 2200, perSource = 900 } = {},
): Snippet[] {
  const query = terms(question),
    candidates: Candidate[] = [];
  sources.forEach((source, index) => {
    const titleScore = overlap(query, terms(source.title || ''));
    chunks(source.text || '').forEach((text, position) =>
      candidates.push({
        index,
        source,
        text,
        position,
        score: overlap(query, terms(text)) * 2 + titleScore + (position === 0 ? 0.5 : 0),
      }),
    );
  });
  candidates.sort((a, b) => b.score - a.score || a.index - b.index || a.position - b.position);
  const used = new Map<number, number>();
  let total = 0;
  const picked: Candidate[] = [];
  for (const c of candidates) {
    if (c.score <= 0 && picked.length >= 2) break;
    const so = used.get(c.index) || 0;
    if (so + c.text.length > perSource || total + c.text.length > budget) continue;
    used.set(c.index, so + c.text.length);
    total += c.text.length;
    picked.push(c);
  }
  const grouped = new Map<number, { title: string; parts: string[] }>();
  for (const c of picked.sort((a, b) => a.index - b.index || a.position - b.position)) {
    const g = grouped.get(c.index) || {
      title: '【' + sourceLabel(c.source) + '】' + (c.source.title || '资料'),
      parts: [],
    };
    g.parts.push(c.text);
    grouped.set(c.index, g);
  }
  return [...grouped.values()].map((g) => ({ title: g.title, content: g.parts.join('\n…\n') }));
}

// Stretches with no transcript at all (10-27: both microphones were off for 33 minutes and Nexus did not know).
const clip = (s: unknown, n: number) => {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
// Beijing time, spoken plainly: "10-19 20:34".
export const stamp = (at: string | number | null | undefined) => {
  const d = new Date(new Date(at as string | number).getTime() + 8 * 3600e3).toISOString();
  return d.slice(5, 10) + ' ' + d.slice(11, 16);
};
const shortId = (id: unknown) => String(id || '').slice(0, 8);
const briefTypes = new Set(['Mission', 'PeriodGoal', 'ResponsibilityUnit']);
// Responsibility units are either battlefields (customer/market value) or capability domains (internal capability).
export const unitKind = (kind: string | undefined) => (kind === 'battlefield' ? '战场' : '能力域');
const components = (b: Business) =>
  (b?.blocks || []).flatMap((x: ContentBlock) => x.value?.components || x.components || []);

// Objects named in a text (title match), skipping the ones already known. Short or generic titles need
// most of their terms to appear; "Agents" alone in a sentence does not pull in every Agents object.
export function mentionedObjects(
  catalog: ObjectHeader[],
  text: string,
  known: ReadonlySet<string | undefined> = new Set(),
) {
  const said = terms(text),
    found: string[] = [];
  for (const item of catalog) {
    if (known.has(item.object_id) || !item.title) continue;
    const own = terms(item.title);
    if (!own.size) continue;
    const hit = overlap(own, said);
    if (
      (hit >= Math.min(4, own.size) && hit / own.size >= 0.5) ||
      (item.object_type === 'ResponsibilityUnit' && named(text, item.title))
    )
      found.push(item.object_id);
  }
  return found;
}

// Who is responsible, current lifecycle, the intended outcome and the latest unconfirmed snapshot.
type UnitName = { title: string; kind: string };
export function entryFrom(
  object: BriefObject,
  {
    goalTitles = new Map(),
    units = new Map(),
  }: {
    goalTitles?: ReadonlyMap<string | undefined, string>;
    units?: ReadonlyMap<string | undefined, UnitName>;
  } = {},
): BriefEntry {
  const b: Business = object.business || {},
    snap = object.records?.latest_state;
  const owner = (object.identity?.responsible?.principals || [])
    .map((p) => p.display_name)
    .filter(Boolean)
    .join('、');
  const comps = components(b);
  const goalId = (b.relations || []).find((r) => r.field === 'goal_ref')?.value?.object_id;
  const stateBlock = (snap?.blocks || []).find((x) => x.id === 'current_state');
  const progress = stateBlock?.value?.text || stateBlock?.text || '';
  const entries =
    (snap?.blocks || [])
      .find((x) => x.id === 'progress')
      ?.value?.components?.flatMap((c) => c.attributes?.entries || []) || [];
  const latestAt =
    entries
      .map((e) => e.at)
      .filter(Boolean)
      .sort()
      .at(-1) ||
    snap?.as_of ||
    null;
  return {
    objectId: b.object_id,
    type: b.object_type,
    title: b.title || '',
    version: b.version,
    domainId: object.domain_id || b.domain_id || null,
    owner,
    status: object.records?.lifecycle?.display_name || '',
    goal: goalTitles.get(goalId) || '',
    unit: units.get(object.domain_id)?.title || '',
    unitKind: units.get(object.domain_id)?.kind || '',
    outcome: comps.find((c) => c.type === 'outcome')?.text || '',
    progress,
    progressAt: latestAt,
    snapshotId: snap?.object_id || null,
    snapshotVersion: snap?.version || null,
  };
}

// The newest recorded event of an object (kind event.recorded, not withdrawn), for the brief.
export function latestRecord(ev: ObjectEvents | null | undefined): RecordRow | null {
  const list = (ev?.events || ev?.data?.events || [])
    .filter((e) => e.kind === 'event.recorded' && e.content?.text && !(e.withdrawn_by || []).length)
    .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  const e = list[0];
  return e
    ? { at: e.occurred_at, by: e.principal?.display_name || '', text: String(e.content?.text).replace(/\s+/g, ' ') }
    : null;
}
// All recorded events of an object, newest first (kind event.recorded, not withdrawn).
export function recordsOf(ev: ObjectEvents | null | undefined): RecordRow[] {
  return (ev?.events || ev?.data?.events || [])
    .filter((e) => e.kind === 'event.recorded' && e.content?.text && !(e.withdrawn_by || []).length)
    .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)))
    .map((e) => ({
      ...(e.id || e.event_id ? { id: e.id || e.event_id } : {}),
      at: e.occurred_at,
      by: e.principal?.display_name || '',
      text: String(e.content?.text).replace(/\s+/g, ' '),
    }));
}
// Everything read for the brief, searchable by content (not only titles), and one company-wide timeline.
export function indexOf(objects: Map<string, ReadObject>) {
  const index: IndexedObject[] = [],
    timeline: ObjectRecord[] = [];
  for (const [id, o] of objects) {
    if (!o.object) continue;
    const b: Business = o.object?.business || {},
      snap = o.object?.records?.latest_state;
    const texts: string[] = [];
    const walk = (blocks: ContentBlock[] | undefined) => {
      for (const x of blocks || []) {
        const text = x.text || x.value?.text;
        if (text) texts.push(text);
        for (const c of x.components || x.value?.components || []) if (c.text) texts.push(c.text);
      }
    };
    walk(b.blocks);
    const snapTexts: string[] = [];
    const before = texts.length;
    walk(snap?.blocks);
    snapTexts.push(...texts.splice(before));
    const title = b.title || o.title || '',
      type = b.object_type || o.type || '';
    index.push({
      objectId: id,
      type,
      title,
      version: b.version,
      text: texts.join('\n'),
      snapshot: snapTexts.join('\n'),
      snapshotAt: snap?.as_of || null,
      records: o.records || [],
    });
    for (const r of o.records || []) timeline.push({ ...r, objectId: id, title, type });
  }
  timeline.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { index, timeline };
}
// One spoken-ready line per object, with where it comes from.
// A battlefield or capability domain: its DRI and this month's goal (or that none is recorded).
function unitLine(u: BriefEntry, { ids = true } = {}) {
  const parts = [unitKind(u.unitKind) + '「' + clip(u.title, 30) + '」', u.owner ? 'DRI ' + u.owner : 'DRI 本体未写'];
  parts.push(
    u.goal
      ? '10 月目标：' +
          clip(u.goal.replace(/^[^：:]*10\s*月[：:]\s*/, ''), 56) +
          '（' +
          (u.goalStatus || '状态未写') +
          '）'
      : '本体里没有 10 月目标',
  );
  const source =
    '出处：ResponsibilityUnit ' +
    shortId(u.objectId) +
    '@v' +
    u.version +
    (u.goalId ? '；PeriodGoal ' + shortId(u.goalId) + '@v' + u.goalVersion : '');
  return '- ' + parts.join('｜') + (ids ? '〔' + source + '〕' : '');
}
// ids:false (the persona copy) keeps only the snapshot time: the voice never reads object ids, and the
// per-answer pack and events still carry them in full.
export function entryLine(e: BriefEntry, { progressChars = 160, outcomeChars = 70, ids = true } = {}) {
  if (e.type === 'ResponsibilityUnit') return unitLine(e, { ids });
  const kind =
    e.type === 'Mission'
      ? 'Mission'
      : e.type === 'PeriodGoal'
        ? '10 月目标'
        : e.type === 'ResponsibilityUnit'
          ? '战场'
          : e.type || '对象';
  const parts = [kind + '「' + clip(e.title, 48) + '」'];
  if (e.owner) parts.push('负责人' + e.owner);
  if (e.status) parts.push(e.status);
  if (e.unit && e.type === 'Mission') parts.push(unitKind(e.unitKind) + e.unit);
  if (e.outcome && outcomeChars) parts.push('要达成：' + clip(e.outcome, outcomeChars));
  if (e.progress && progressChars)
    parts.push('快照里的进展（' + stamp(e.progressAt) + '，负责人记的，未确认）：' + clip(e.progress, progressChars));
  // A recorded event newer than the snapshot (or the only progress there is) is shown as the latest record.
  if (e.record && progressChars && (!e.progress || String(e.record.at) > String(e.progressAt || '')))
    parts.push(
      '最近记录（' +
        stamp(e.record.at) +
        (e.record.by ? '，' + e.record.by : '') +
        '，未确认）：' +
        clip(e.record.text, Math.min(progressChars, 120)),
    );
  const source =
    '出处：' +
    (e.type || '对象') +
    ' ' +
    shortId(e.objectId) +
    '@v' +
    e.version +
    (e.snapshotId ? '；快照 ' + shortId(e.snapshotId) + '@v' + e.snapshotVersion + ' ' + stamp(e.progressAt) : '');
  return (
    '- ' + parts.join('｜') + (ids ? '〔' + source + '〕' : e.snapshotId ? '〔快照 ' + stamp(e.progressAt) + '〕' : '')
  );
}

// Rank by the meeting's focus: topic/documents/discussion terms, participants who own the object,
// and objects named in the recent discussion.
export function rankEntries(
  entries: BriefEntry[],
  {
    focus = '',
    prior = '',
    participants = [],
    mentioned = new Set(),
    mentionedDomains = new Set(),
    mentionWeights = null,
  }: {
    focus?: string;
    prior?: string;
    participants?: string[];
    mentioned?: ReadonlySet<string | undefined>;
    mentionedDomains?: ReadonlySet<string | undefined>;
    mentionWeights?: ReadonlyMap<string | undefined, number> | null;
  } = {},
): RankedEntry[] {
  const q = terms(focus),
    people = new Set(participants.filter(Boolean));
  return entries
    .map((e) => {
      let score =
        overlap(q, terms(e.title + ' ' + e.goal + ' ' + e.unit)) * 2 +
        overlap(q, terms(e.outcome + ' ' + e.progress.slice(0, 300))) * 0.2;
      score += overlap(terms(prior), terms(e.title + ' ' + e.goal + ' ' + e.unit)) * 0.5;
      if (e.owner && e.owner.split('、').some((n) => people.has(n))) score += 6;
      if (mentionWeights) score += Math.min(20, mentionWeights.get(e.objectId) || 0);
      else if (mentioned.has(e.objectId)) score += 10;
      if (e.domainId && mentionedDomains.has(e.domainId)) score += 4;
      return { ...e, score };
    })
    .sort((a, b) => b.score - a.score || String(a.title).localeCompare(String(b.title)));
}

// Extractive document summaries: complete source units, not generated conclusions.
// Scan the whole bounded pre-read body, then select again as the meeting focus changes.
export function documentBriefs(documents: Source[] = [], { focus = '', budget = 700 } = {}) {
  const query = terms(focus),
    out: DocumentBrief[] = [];
  let remaining = budget;
  for (const doc of documents.slice(0, 6)) {
    const sourceId = doc.id || '',
      version = doc.documentVersion ?? doc.version ?? null;
    const title = clip(doc.title || '会议关联文档', 50);
    const body = String(doc.text || '');
    const units =
      body
        .match(/[^。！？!?\n]+[。！？!?]?/gu)
        ?.map((t) => t.trim())
        .filter(Boolean) || [];
    const available = doc.status === 'ready' && body && sourceId;
    const allowance = Math.min(
      360,
      Math.max(80, Math.floor(remaining / Math.max(1, Math.min(documents.length, 6) - out.length))),
    );
    const ranked = units
      .map((quote, i) => ({
        quote,
        i,
        score:
          overlap(query, terms(quote)) * 3 +
          (/决定|交付|截止|负责|目标|风险|限制|禁止|不予|不得|尚未|待确认|结论|验收|安排|预算|计划/u.test(quote)
            ? 3
            : 0) +
          (i === 0 ? 1 : 0),
      }))
      .filter(
        (u) => u.quote.length <= 240 && !(doc.truncated && u.i === units.length - 1 && !/[。！？!?]$/u.test(u.quote)),
      )
      .sort((a, b) => b.score - a.score || a.i - b.i);
    const excerpts: { quote: string; i: number }[] = [];
    let used = 0;
    if (available)
      for (const unit of ranked) {
        if (excerpts.length >= 3) break;
        if (used + unit.quote.length + 1 > allowance) continue;
        excerpts.push(unit);
        used += unit.quote.length + 1;
      }
    excerpts.sort((a, b) => a.i - b.i);
    const coverage = {
      readChars: body.length,
      truncated: Boolean(doc.truncated),
      selectedUnits: excerpts.length,
      totalUnits: units.length,
    };
    const status = available
      ? excerpts.length
        ? 'ready'
        : 'no_bounded_excerpt'
      : doc.status === 'ready'
        ? 'no_body'
        : doc.status || 'unavailable';
    const line =
      '- ' +
      title +
      '〔文档版本 ' +
      (version ?? '未知') +
      '；' +
      (available
        ? '已读' + body.length + '字，摘要仅摘录' + excerpts.length + '处' + (doc.truncated ? '，原文未读全' : '')
        : '正文未提供：' + status) +
      '〕' +
      (excerpts.length ? '：' + excerpts.map((e) => e.quote).join(' ') : '；未形成正文摘要。');
    out.push({
      sourceId,
      documentId: doc.documentId || null,
      documentVersion: version,
      contentDigest: doc.contentDigest || null,
      title,
      status,
      coverage,
      excerpts: excerpts.map(({ quote, i }) => ({ quote, unitIndex: i })),
      text: line,
    });
    remaining -= used;
  }
  return out;
}
export function documentBriefLines(briefs: DocumentBrief[] = []) {
  return briefs.length
    ? ['本场关联文档摘要（BOT已读正文的原句摘录；不是会上决定，未摘录不代表原文没有）：', ...briefs.map((d) => d.text)]
    : [];
}
export function selectDocumentBriefs(brief: StandingBrief | null | undefined, question: string, { budget = 900 } = {}) {
  const docs = brief?.documentBriefs || [];
  if (!docs.length) return [];
  const broad = /小抄|简报|会前准备|关联文档|准备了什么|读了什么|读到什么/u.test(question),
    q = terms(question);
  const candidates = docs
    .map((d) => ({ d, score: overlap(q, terms(d.title + ' ' + d.excerpts.map((e) => e.quote).join(' '))) }))
    .filter((x) => broad || x.score >= 2)
    .sort((a, b) => b.score - a.score);
  const lines: string[] = [];
  let used = 0;
  for (const { d } of candidates) {
    if (used + d.text.length > budget) continue;
    lines.push(d.text);
    used += d.text.length;
  }
  return lines;
}

// Fit the brief into the budget: every Mission first gets a short line (owner, status, source), then the
// most relevant ones are upgraded with outcome and latest progress while the budget allows.
const richer = [
  { progressChars: 170, outcomeChars: 50 },
  { progressChars: 110, outcomeChars: 0 },
  { progressChars: 60, outcomeChars: 0 },
];
export function renderBrief({
  units = [],
  goals = [],
  missions = [],
  discussion = [],
  documents = [],
  refreshedAt,
  budget = 2000,
  detailed = 4,
  companyProgress = null,
  companyContext = null,
  focus = '',
}: {
  units?: BriefEntry[];
  goals?: BriefEntry[];
  missions?: BriefEntry[];
  discussion?: string[];
  documents?: DocumentBrief[];
  refreshedAt: number;
  budget?: number;
  detailed?: number;
  companyProgress?: Source | null;
  companyContext?: Source[] | null;
  focus?: string;
}) {
  const head =
    '常驻简报（world-02，' +
    stamp(refreshedAt) +
    ' 刷新；单元、目标、Mission 的定义、负责人、状态来自本体；「快照」是负责人或其 Agent 记的进展，未确认，引用时叫快照，不叫本体）';
  // Goals whose unit is not in the catalog still get a line of their own.
  const goalLines = goals.map(
    (g) =>
      '- ' +
      (g.unit && !String(g.title).startsWith(g.unit) ? g.unit + '：' : '') +
      clip(g.title, 60) +
      '（' +
      (g.status || '状态未写') +
      '）',
  );
  const ordered = [
    ...units.filter((u) => u.unitKind === 'battlefield'),
    ...units.filter((u) => u.unitKind !== 'battlefield'),
  ];
  const company = companyContext
    ? companyContextLines(companyContext, { budget: 600 })
    : { lines: [], sources: [] as Source[] };
  const progressLines =
    !companyContext && companyProgress
      ? [
          '人工提供公司进展（截至 ' + companyProgress.asOf + '；供背景参考，当前状态以更新资料核对）：',
          ...selectSnippets([companyProgress], focus, { budget: 600, perSource: 600 }).map((s) => s.content),
        ]
      : [];
  const top = [
    ...company.lines,
    ...progressLines,
    ...documentBriefLines(documents),
    head,
    ...discussion,
    ...(ordered.length
      ? [
          '战场与能力域（DRI 对整个单元负责；Mission 负责人只对自己那条 Mission 负责）：',
          ...ordered.map((u) => unitLine(u, { ids: false })),
        ]
      : []),
    ...(goalLines.length ? ['本月目标：', ...goalLines] : []),
    '本月 Mission（按与本场相关程度排序）：',
  ];
  const lines: string[] = [],
    included: (string | undefined)[] = [];
  let used = top.join('\n').length;
  for (const m of missions) {
    const line = entryLine(m, { progressChars: 0, outcomeChars: 0, ids: false });
    if (used + line.length + 1 > budget) break;
    lines.push(line);
    included.push(m.objectId);
    used += line.length + 1;
  }
  // Grow detail level by level, so every top Mission gets some progress before the first gets a lot.
  for (const o of [...richer].reverse())
    for (let i = 0; i < Math.min(detailed, lines.length); i++) {
      const line = entryLine(missions[i], { ...o, ids: false }),
        extra = line.length - lines[i].length;
      if (extra > 0 && used + extra <= budget) {
        lines[i] = line;
        used += extra;
      }
    }
  const omitted = missions.length - included.length;
  if (omitted > 0) lines.push('（Mission 只列了一部分；问到某个单元有哪些 Mission 时，以本体检索结果为准）');
  return { text: [...top, ...lines].join('\n'), included, companySources: company.sources };
}

const MODEL_RECORD_CHARS = 600;
function companyContextLines(sources: Source[], { budget }: { budget: number }) {
  const header =
    '本体公司上下文（world 公司范围；各对象最近一条进展记录，负责人或其 Agent 记的，未确认，引用时叫记录，不叫本体结论）：';
  const lines: string[] = [],
    included: Source[] = [];
  let used = header.length;
  for (const source of sources) {
    const material: { events?: CompanyEvent[] } = JSON.parse(source.text as string);
    const record = (material.events || [])
      .filter(
        (e) =>
          e.kind === 'event.recorded' &&
          (e.readable_text || e.content?.text) &&
          !(e.withdrawn_by || []).length &&
          !(e.corrected_by || []).length,
      )
      .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)))[0];
    if (!record) continue;
    const line =
      '- ' +
      clip(source.title, 40) +
      '（' +
      String(record.occurred_at).slice(5, 10) +
      '）：' +
      clip(record.readable_text || record.content?.text, 160);
    if (used + line.length + 1 > budget) continue;
    lines.push(line);
    included.push({
      ...source,
      text:
        source.title +
        '（' +
        String(record.occurred_at).slice(0, 10) +
        '，负责人或其 Agent 记的进展，未确认）：' +
        clip(record.readable_text || record.content?.text, MODEL_RECORD_CHARS),
    });
    used += line.length + 1;
  }
  return lines.length ? { lines: [header, ...lines], sources: included } : { lines: [], sources: [] };
}

const COMPANY_QUESTION = '公司整体进展';
const UNSUPPORTED_STATUSES = [404, 405, 501];

async function readCompanyContext(world: BriefWorld, question: string, signal: AbortSignal | undefined) {
  if (!world.ready) return null;
  try {
    return await world.companySources(question, signal);
  } catch (error) {
    const status = (error as { status?: unknown } | null | undefined)?.status;
    if (typeof status !== 'number' || !UNSUPPORTED_STATUSES.includes(status)) throw error;
    return [];
  }
}

// What this meeting has talked about so far, from the merged transcript (Feishu captions with speaker
// names plus Volcano ASR, already reconciled by the session): ontology objects named and recent questions.
const asked =
  /[？?]\s*$|[吗呢么嘛][。！!，,]?\s*$|(怎么|为什么|为啥|是不是|能不能|有没有|多少|哪个|哪些|哪里|谁|什么时候|几号|进展到|卡在)/;
// Exact, final human turns only. Never feed Nexus's own answer back as new evidence.
// The session normally resolves revisions; handle them here too for offline prefix evaluation.
export function meetingTurns(entries: TranscriptEntry[] = [], { max = 32, budget = 6000 } = {}): MeetingTurn[] {
  const replaced = new Set(entries.map((e) => (e.payload || e).revisionOf).filter(Boolean)),
    out: MeetingTurn[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i],
      p = e.payload || e,
      text = String(p.text || '').trim();
    if (
      (e.type && e.type !== 'transcript.entry') ||
      replaced.has(e.id) ||
      p.final === false ||
      !text ||
      p.self === true ||
      p.isAgent === true ||
      /^(nexus|agent|assistant)$/i.test(String(p.participantName || '')) ||
      /^(nexus|agent|assistant)$/i.test(String(p.participantId || '')) ||
      /^(agent|assistant|nexus|tts)/i.test(String(p.source || ''))
    )
      continue;
    // Keep conflicting transcripts visible, but never use either as a verified trigger.
    if (used + text.length > budget) {
      if (!out.length)
        out.unshift({
          id: 'meeting:' + (e.id || i),
          text: text.slice(-budget),
          who: p.participantName || '',
          at: p.endMs ?? e.at ?? null,
          conflict: true,
        });
      break;
    }
    out.unshift({
      id: 'meeting:' + (e.id || i),
      text,
      who: p.participantName || '',
      at: p.endMs ?? e.at ?? null,
      conflict: p.calibration === 'conflict' || text.startsWith('[同一时段转录存在差异'),
    });
    used += text.length;
    if (out.length >= max) break;
  }
  return out;
}
// A bounded, source-linked ledger, not model-written minutes or formal decisions.
// Keep earlier questions across the recent-dialogue window; never infer consensus or resolution.
const discussionKind = (text: string): DiscussionKind | null =>
  /先不|暂不|不同意|否决|不能|不要|不应该/u.test(text)
    ? 'rejection'
    : /[?？]|为什么|怎么|如何|是否|谁负责|多少|什么时候/u.test(text)
      ? 'question'
      : /决定|确认|达成一致|就按/u.test(text)
        ? 'stated_decision'
        : /建议|可以考虑|我觉得|不如|应该/u.test(text)
          ? 'proposal'
          : null;
export function updateDiscussionState(
  previous: DiscussionState | null | undefined,
  entries: TranscriptEntry[],
  { now = Date.now(), maxItems = 96 } = {},
): DiscussionState {
  const safe = meetingTurns(entries, { max: entries.length, budget: Infinity }).filter(
    (t) => !t.conflict && (!Number.isFinite(Number(t.at)) || Number(t.at) <= now),
  );
  const known = new Map(safe.map((t) => [t.id, t.text])),
    turns = safe.slice(-512);
  const items = new Map((previous?.items || []).filter((i) => known.get(i.id) === i.text).map((i) => [i.id, i]));
  for (const t of turns) {
    if (t.text.length > 500) continue; // Do not turn a clipped condition into a whole quote.
    const kind = discussionKind(t.text);
    if (kind) items.set(t.id, { ...t, kind, status: 'unverified' as const });
  }
  const all = [...items.values()],
    other = all
      .filter((i) => i.kind !== 'question')
      .slice()
      .reverse(),
    reserve = Math.min(24, Math.floor(maxItems / 3)),
    ordered = [...other.slice(0, reserve), ...all.filter((i) => i.kind === 'question'), ...other.slice(reserve)];
  const kept = ordered.slice(0, maxItems),
    latest = turns.at(-1),
    signal = [...turns].reverse().find((t) => discussionKind(t.text) || /换个话题|接下来讨论|回到/u.test(t.text));
  return {
    items: kept,
    updatedAt: now,
    omitted: Math.max(all.length - kept.length, previous?.omitted || 0),
    latestId: latest?.id || null,
    latest: latest && latest.text.length <= 300 ? latest : null,
    signalId: signal?.id || null,
  };
}
export function formatDiscussionState(state: DiscussionState | null | undefined, { budget = 2400 } = {}) {
  const labels: Record<DiscussionKind, string> = {
    question: '提过的问题（是否解决待核对）',
    proposal: '建议',
    rejection: '否定或限制',
    stated_decision: '确认性表述（不自动视为共识）',
  };
  const items = state?.items || [],
    questions = items.filter((i) => i.kind === 'question'),
    rest = items.filter((i) => i.kind !== 'question');
  // Give both the earliest outstanding questions and the latest discussion room.
  const selected = [...questions.slice(-6), ...rest.slice(0, 6), ...questions.slice(0, -6)];
  let text = '本场讨论台账：只记录人类原话；分类待核对，不能把建议或个人确认当作会议共识。',
    used = 0;
  if (state?.latest && text.length + state.latest.text.length + 40 < budget)
    text += '\n最新发言 [' + state.latest.id + ']：' + state.latest.text;
  for (const i of selected) {
    const line = '\n[' + i.id + '] ' + labels[i.kind] + (i.who ? ' ' + i.who : '') + '：' + i.text;
    if (text.length + line.length > budget) continue;
    text += line;
    used++;
  }
  return text + '\n未展示条目：' + (items.length - used + (state?.omitted || 0)) + '；没有回应记录不代表会上从未回应。';
}
// A decaying relevance score, not a Bayesian posterior or a truth probability.
export function discussionWeights(
  catalog: ObjectHeader[],
  turns: MeetingTurn[],
  { now = Date.now(), halfLifeMs = 180000 } = {},
) {
  const weights = new Map<string, number>();
  turns.forEach((t, i) => {
    if (t.conflict) return;
    const at = typeof t.at === 'number' ? t.at : Date.parse(String(t.at)),
      age = Number.isFinite(at) && at > 1e12 ? Math.max(0, now - at) : (turns.length - 1 - i) * 15000;
    const boost = 10 * Math.pow(0.5, age / halfLifeMs);
    for (const id of mentionedObjects(catalog, t.text)) weights.set(id, (weights.get(id) || 0) + boost);
  });
  return weights;
}
export function meetingQuestions(entries: TranscriptEntry[] = [], { max = 5, minChars = 6, maxChars = 60 } = {}) {
  const out: MeetingQuestion[] = [];
  for (const p of meetingTurns(entries, { max: 100, budget: 15000 }).reverse()) {
    if (p.conflict) continue;
    const text = p.text;
    if (text.length < minChars || !asked.test(text)) continue;
    if (out.some((q) => q.text === text)) continue;
    out.unshift({
      who: p.who || '',
      text: clip(text, maxChars),
      at: typeof p.at === 'number' && Number.isFinite(p.at) && p.at > 1e12 ? p.at : null,
    });
    if (out.length >= max) break;
  }
  return out;
}
export function discussionLines({
  mentioned = new Set(),
  catalog = [],
  questions = [],
  turns = [],
  budget = 420,
}: {
  mentioned?: ReadonlySet<string>;
  catalog?: ObjectHeader[];
  questions?: MeetingQuestion[];
  turns?: MeetingTurn[];
  budget?: number;
} = {}) {
  if (!mentioned.size && !questions.length && !turns.length) return [];
  const kind = (t: string) => (t === 'ResponsibilityUnit' ? '战场' : t === 'PeriodGoal' ? '目标' : t);
  const topics = catalog
    .filter((i) => mentioned.has(i.object_id))
    .map((i) => kind(i.object_type) + '「' + clip(i.title, 26) + '」');
  const lines = ['本场到目前讨论过（来自会上转录，不是本体）：'];
  if (turns.length)
    lines.push(
      '- 近期原话（问题、建议和确认以原话为准，不自动视为共识）：' +
        turns
          .slice(-3)
          .map(
            (t) =>
              (t.who ? t.who + '：' : '') + '「' + clip(t.text, 78) + '」' + (t.conflict ? '〔转录冲突，待核实〕' : ''),
          )
          .join('；'),
    );
  if (topics.length) lines.push('- 聊到：' + topics.slice(0, 6).join('、'));
  if (questions.length)
    lines.push(
      '- 提过的问题：' +
        questions
          .map((q) => (q.who ? q.who + ' ' : '') + (q.at ? stamp(q.at).slice(6) + ' ' : '') + '「' + q.text + '」')
          .join('；'),
    );
  let text = lines.join('\n');
  if (text.length > budget) text = text.slice(0, budget - 1) + '…';
  return text.split('\n');
}

// Read the ontology and build the brief. Reuses objects fetched before when their version is unchanged
// and the snapshot is recent, so a refresh costs only the catalog read plus changed objects.
export async function buildStandingBrief({
  world,
  topic = '',
  participants = [],
  documents = [],
  transcript = '',
  entries = [],
  previous = null,
  clock = Date.now,
  budget = 2000,
  objectTtlMs = 60000,
  signal,
  companyProgress = null,
}: {
  world: BriefWorld;
  topic?: string;
  participants?: string[];
  documents?: Source[];
  transcript?: string;
  entries?: TranscriptEntry[];
  previous?: StandingBrief | null;
  clock?: () => number;
  budget?: number;
  objectTtlMs?: number;
  signal?: AbortSignal;
  companyProgress?: Source | null;
}): Promise<StandingBrief> {
  const companyQuestion =
    String(transcript || topic)
      .slice(-2000)
      .trim() || COMPANY_QUESTION;
  const [catalog, companyContext] = await Promise.all([
    world.list(signal),
    readCompanyContext(world, companyQuestion, signal),
  ]);
  const goalsRaw = catalog.filter((i) => i.object_type === 'PeriodGoal'),
    missionsRaw = catalog.filter((i) => i.object_type === 'Mission').slice(0, 24);
  const unitsRaw = catalog.filter((i) => i.object_type === 'ResponsibilityUnit').slice(0, 20);
  const goalTitles = new Map(goalsRaw.map((i) => [i.object_id, i.title]));
  const cache = previous?.objects || new Map<string, ReadObject>(),
    objects = new Map<string, ReadObject>();
  // Every object in the catalog is read with its records, not only Missions and units (10-26: "所有东西都要读");
  // the brief text still lists units and Missions, the rest feeds the index and the timeline below.
  const othersRaw = catalog.filter((i) => !['Mission', 'ResponsibilityUnit'].includes(i.object_type)).slice(0, 80);
  await Promise.all(
    [...missionsRaw, ...unitsRaw, ...othersRaw].map(async (item) => {
      const old = cache.get(item.object_id);
      if (old && old.version === item.version && clock() - old.at < objectTtlMs) {
        objects.set(item.object_id, old);
        return;
      }
      // The object and its recorded events (daily progress and facts written into the ontology; 10-26: read it all).
      try {
        const [o, ev]: [WorldObject, ObjectEvents & { readFailed?: boolean }] = await Promise.all([
          world.object(item.object_id, signal),
          world.events(item.object_id, signal).catch(() => ({ readFailed: true })),
        ]);
        objects.set(item.object_id, {
          version: item.version,
          at: clock(),
          object: { ...o, domain_id: item.domain_id },
          recordsFailed: ev?.readFailed === true,
          record: latestRecord(ev),
          records: recordsOf(ev),
          type: item.object_type,
          title: item.title,
        });
      } catch (error) {
        // A failed read is remembered for the same time, so one unreadable object is not re-read on every refresh.
        if ((error as { name?: unknown } | null | undefined)?.name === 'AbortError') throw error;
        objects.set(
          item.object_id,
          old
            ? { ...old, refreshFailed: true }
            : {
                version: item.version,
                at: clock(),
                object: null,
                failed: true,
                type: item.object_type,
                title: item.title,
              },
        );
      }
    }),
  );
  const unitInfo = unitsRaw.map((item) => {
    const o = objects.get(item.object_id)?.object;
    const goal = goalsRaw.find((g) => g.domain_id === item.domain_id);
    return {
      objectId: item.object_id,
      type: 'ResponsibilityUnit',
      title: item.title,
      version: item.version,
      domainId: item.domain_id,
      unitKind: o?.business?.attributes?.unit_kind || '',
      owner: (o?.identity?.responsible?.principals || [])
        .map((p) => p.display_name)
        .filter(Boolean)
        .join('、'),
      goal: goal?.title || '',
      goalStatus: goal?.lifecycle?.display_name || '',
      goalId: goal?.object_id || null,
      goalVersion: goal?.version || null,
      status: '',
      outcome: '',
      progress: '',
      progressAt: null,
      snapshotId: null,
      unit: item.title,
    };
  });
  const unitNames = new Map(unitInfo.map((u) => [u.domainId, { title: u.title, kind: u.unitKind }]));
  const missions = missionsRaw.map((item): BriefEntry => {
    const read = objects.get(item.object_id);
    return read?.object
      ? {
          ...entryFrom(read.object, { goalTitles, units: unitNames }),
          record: read.record || null,
        }
      : {
          objectId: item.object_id,
          type: 'Mission',
          title: item.title,
          version: item.version,
          domainId: item.domain_id,
          status: item.lifecycle?.display_name || '',
          owner: '',
          goal: '',
          unit: unitNames.get(item.domain_id)?.title || '',
          unitKind: unitNames.get(item.domain_id)?.kind || '',
          outcome: '',
          progress: '',
          progressAt: null,
          snapshotId: null,
        };
  });
  const goals = goalsRaw
    .filter((i) => !unitInfo.some((u) => u.domainId === i.domain_id))
    .map(
      (i): BriefEntry => ({
        objectId: i.object_id,
        type: 'PeriodGoal',
        title: i.title,
        version: i.version,
        status: i.lifecycle?.display_name || '',
        unit: '',
        owner: '',
        goal: '',
        outcome: '',
        progress: '',
        progressAt: null,
        snapshotId: null,
      }),
    );
  const named = catalog.filter((i) => briefTypes.has(i.object_type));
  // History remains available, but does not keep a permanent relevance boost.
  const turns = meetingTurns(entries),
    mentionWeights = discussionWeights(named, turns, { now: clock() });
  if (!turns.length) for (const id of mentionedObjects(named, transcript)) mentionWeights.set(id, 10);
  const mentioned = new Set(
    [...(previous?.mentioned || []), ...mentionWeights.keys()].filter((id) => named.some((i) => i.object_id === id)),
  );
  const active = new Set([...mentionWeights].filter(([, weight]) => weight >= 2).map(([id]) => id));
  const mentionedDomains = new Set(
    named
      .filter((i) => active.has(i.object_id) && i.object_type !== 'Mission')
      .map((i) => i.domain_id)
      .filter(Boolean),
  );
  const docBriefs = documentBriefs(documents, {
    focus: [
      topic,
      ...turns
        .slice(-6)
        .filter((t) => !t.conflict)
        .map((t) => t.text),
      transcript,
    ].join(' '),
  });
  const prior = [topic, ...docBriefs.map((d) => d.title + ' ' + d.excerpts.map((e) => e.quote).join(' '))].join(' ');
  // A long silence can leave very old turns among the last six. Do not silently
  // give those old words the same current-focus weight as a fresh statement.
  const recent = turns
    .filter((t) => {
      const at = typeof t.at === 'number' ? t.at : Date.parse(String(t.at));
      return !Number.isFinite(at) || at <= 1e12 || clock() - at <= 300000;
    })
    .slice(-6);
  const ranked = rankEntries(missions, {
    focus: turns.length ? recent.map((t) => (t.conflict ? '' : t.text)).join(' ') : transcript || prior,
    prior: turns.length ? prior : '',
    participants,
    mentioned,
    mentionedDomains,
    mentionWeights,
  });
  const refreshedAt = clock();
  const discussion = discussionLines({
    mentioned: active,
    catalog: named,
    questions: meetingQuestions(entries),
    turns,
  });
  const { text, included, companySources } = renderBrief({
    units: unitInfo,
    goals,
    missions: ranked,
    discussion,
    documents: docBriefs,
    refreshedAt,
    budget,
    companyProgress,
    companyContext,
    focus: transcript || topic,
  });
  const { index, timeline } = indexOf(objects);
  return {
    companyProgress: companyContext ? null : companyProgress,
    companyContext: companyContext ? companySources : null,
    index,
    timeline,
    text,
    refreshedAt,
    documentBriefs: docBriefs,
    discussion: {
      phase: turns.length ? ('discussion' as const) : ('prior' as const),
      turns: turns.length,
      conflicts: turns.filter((t) => t.conflict).length,
      active: [...active],
      weights: Object.fromEntries(mentionWeights),
    },
    readFailures: [...objects].filter(([, v]) => v.failed || v.refreshFailed || v.recordsFailed).map(([id]) => id),
    entries: [...ranked.filter((m) => included.includes(m.objectId)), ...unitInfo, ...goals],
    all: [...unitInfo, ...goals, ...ranked],
    detailed: new Set(included.slice(0, 4)),
    objects,
    catalog: named,
    mentioned: new Set(mentioned),
  };
}

// Someone named a battlefield, goal or Mission the brief does not cover in detail yet: refresh early.
export function needsEarlyRefresh(brief: StandingBrief | null | undefined, transcript: string) {
  if (!brief?.catalog) return [];
  const known = new Set([...brief.mentioned, ...brief.detailed]);
  return mentionedObjects(brief.catalog, transcript, known);
}

const broadQuestion =
  /公司|本月|这个月|十月|10\s*月|最重要|重点|所有|全部|每个|每件|各个|哪些|战场|能力域|domain|battlefield|负责人|谁负责|DRI|整体|进展/i;
// The few brief lines that bear on this question, for the per-answer knowledge pack.
export function selectBriefEntries(
  brief: StandingBrief | null | undefined,
  question: string,
  { budget = 1000, max = 3 } = {},
) {
  if (!brief?.entries?.length) return [];
  const q = terms(question);
  const scored = brief.entries
    .map((e) => ({
      e,
      score:
        overlap(q, terms(e.title + ' ' + e.owner + ' ' + e.goal + ' ' + e.unit)) * 2 +
        overlap(q, terms(e.outcome + ' ' + e.progress)) * 0.3 +
        (named(question, e.title) ? 6 : 0) +
        (e.type !== 'ResponsibilityUnit' && named(question, e.unit) ? 2 : 0),
    }))
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, max);
  // A company-wide question ("这个月最重要的事""每个战场谁负责") matches no single object: give the unit overview.
  if (!scored.length && broadQuestion.test(question)) {
    const units = brief.entries.filter((e) => e.type === 'ResponsibilityUnit'),
      out: string[] = [];
    let used = 0;
    for (const u of [
      ...units.filter((u) => u.unitKind === 'battlefield'),
      ...units.filter((u) => u.unitKind !== 'battlefield'),
    ]) {
      const line = entryLine(u);
      if (used + line.length > budget) break;
      out.push(line);
      used += line.length;
    }
    return out;
  }
  const out: string[] = [];
  let used = 0;
  for (const { e } of scored) {
    const line = entryLine(e, { progressChars: 260, outcomeChars: 90 });
    if (used + line.length > budget) continue;
    out.push(line);
    used += line.length;
  }
  return out;
}

// Seconds since the brief was last refreshed (null before the first one).
export const briefAgeSec = (brief: StandingBrief | null | undefined, now = Date.now()) =>
  brief?.refreshedAt ? Math.max(0, Math.round((now - brief.refreshedAt) / 1000)) : null;

// Every unit and every Mission of the month as one source, for tables and charts drawn from the brief
// ("各战场有几个 Mission"): the persona copy may leave Missions out for length, this never does.
export function briefSource(brief: StandingBrief | null | undefined): Source | null {
  if (!brief?.all?.length) return null;
  const lines = brief.all.map((e) => entryLine(e, { progressChars: e.type === 'Mission' ? 80 : 0, outcomeChars: 0 }));
  return {
    id: 'standing-brief:' + brief.refreshedAt,
    origin: 'world_context',
    classification: 'standing_brief',
    stale: Boolean(brief.readFailures?.length),
    title: '本次已读的单元与 Mission（公司本体，' + stamp(brief.refreshedAt) + ' 刷新）',
    text:
      '本次已读取的战场、能力域与 Mission（已读 Mission 共 ' +
      brief.all.filter((e) => e.type === 'Mission').length +
      ' 个；未列出的可能未读取或未装入，不能据此断言不存在）：\n' +
      lines.join('\n'),
  };
}

// Retrieval by content over everything the brief read (10-26: a question that does not use an object's title
// still reaches it through its text, snapshot and records). Returns sources like the ontology search does.
export function searchIndex(
  brief: StandingBrief | null | undefined,
  question: string,
  { exclude = new Set(), max = 3, records = 8 }: { exclude?: ReadonlySet<string>; max?: number; records?: number } = {},
): Source[] {
  if (!brief?.index?.length) return [];
  const q = terms(question);
  if (!q.size) return [];
  return brief.index
    .filter((o) => !exclude.has(o.objectId))
    .map((o) => ({
      o,
      score:
        overlap(q, terms(o.title)) * 3 +
        overlap(q, terms(o.text + ' ' + o.snapshot)) +
        overlap(
          q,
          terms(
            o.records
              .slice(0, records)
              .map((r) => r.text)
              .join(' '),
          ),
        ),
    }))
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map(({ o }) => ({
      id: o.objectId + '@' + o.version + '#index',
      objectId: o.objectId,
      origin: 'world_context',
      classification: 'unconfirmed_snapshot',
      title: o.title,
      records: o.records.map((r) => ({ ...r, objectId: o.objectId, title: o.title, type: o.type })),
      text: [
        o.text && clip(o.text, 600),
        o.snapshot && '快照里的进展（负责人记的，未确认）：' + clip(o.snapshot, 400),
        o.records.length &&
          '最近进展记录（未确认）：\n' +
            o.records
              .slice(0, records)
              .map((r) => '- ' + stamp(r.at) + ' ' + (r.by ? r.by + '：' : '') + clip(r.text, 160))
              .join('\n'),
      ]
        .filter(Boolean)
        .join('\n'),
    }));
}
// "全公司最近发生了什么": the newest records across every object, in time order.
export function timelineSource(
  brief: StandingBrief | null | undefined,
  { max = 20, question = '', now = Date.now() } = {},
): Source | null {
  if (!brief?.timeline?.length) return null;
  const selected = selectRecordRows(brief.timeline, question, { now }),
    records = (selected ? selected.rows : brief.timeline).slice(0, max);
  return {
    id: 'timeline:' + brief.refreshedAt,
    origin: 'world_context',
    classification: 'record_collection',
    title: '已读取的进展与代录记录（按时间，最新在前）',
    records,
    text: records
      .map(
        (r) =>
          '- ' + stamp(r.at) + '｜' + clip(r.title, 60) + '｜记录人：' + (r.by || '未写') + '｜' + clip(r.text, 360),
      )
      .join('\n'),
  };
}

// Person/date filtering happens before the top-N cutoff. Absence in this
// locally read set never proves that a person did not write anything that day.
export function selectRecordRows(records: ObjectRecord[], question: string, { now = Date.now() } = {}) {
  const q = String(question || '');
  if (!/记录|进展|代录|写入|写进|入库/.test(q)) return null;
  const names = [
    ...new Set(
      records
        .flatMap((r) => [
          String(r.by || '').split(/的|（|\(/)[0],
          ...(String(r.text || '').match(/(?:按|待)([\p{Script=Han}]{2,4})(?=的书面要求|本人复核)/gu) || []).map((n) =>
            n.replace(/^(按|待)/, ''),
          ),
        ])
        .filter(Boolean),
    ),
  ];
  const normalized = correctTerms(q, names).text,
    people = names.filter((n) => normalized.includes(n));
  let day: string | null = null;
  const relative = q.includes('前天') ? -2 : q.includes('昨天') ? -1 : q.includes('今天') ? 0 : null;
  if (relative != null) day = new Date(now + 8 * 3600e3 + relative * 86400e3).toISOString().slice(0, 10);
  else {
    const date = q.match(/(20\d{2})[-年](\d{1,2})[-月](\d{1,2})/);
    if (date) day = `${date[1]}-${date[2].padStart(2, '0')}-${date[3].padStart(2, '0')}`;
  }
  if (!people.length && !day) return null;
  const dayOf = (at: string) => {
    const d = new Date(at);
    return Number.isNaN(d.getTime())
      ? String(at).slice(0, 10)
      : new Date(d.getTime() + 8 * 3600e3).toISOString().slice(0, 10);
  };
  const aboutPerson = (r: ObjectRecord, n: string) =>
    String(r.by || '').includes(n) ||
    String(r.text || '').includes('按' + n + '的书面要求') ||
    String(r.text || '').includes('待' + n + '本人复核') ||
    String(r.text || '').includes('【日进展】' + n) ||
    String(r.text || '').includes('【日进展】 ' + n);
  return {
    people,
    day,
    rows: records
      .filter((r) => (!day || dayOf(r.at) === day) && (!people.length || people.some((n) => aboutPerson(r, n))))
      .sort((a, b) => String(b.at).localeCompare(String(a.at))),
  };
}
