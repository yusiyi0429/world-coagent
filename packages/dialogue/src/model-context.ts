import { createHash } from 'node:crypto';
import { sourceReferences } from '@nexus/observability/model-execution.mjs';
import { fromWorld, activeAnticipated, formatAnticipated } from '@nexus/knowledge/briefing.ts';
import { sourceLabel } from '@nexus/knowledge/standing-brief.ts';
import type { Anticipated } from '@nexus/knowledge/briefing.ts';
import type { Source } from '@nexus/knowledge/types.ts';
import type { InputControlState } from './input-controls.ts';
import type { MessageWindow } from './model-dialogue.ts';
import type { WebResearch } from './web-search.ts';

type Metadata = { origin?: string; headerNote?: string; [field: string]: unknown };

export type ContextBlock = Metadata & {
  id: string;
  kind: string;
  title: string;
  origin: string;
  inputChars: number;
  text: string;
};

type Omission = { kind: string; reason: string; [field: string]: unknown };

export type ModelContext = {
  blocks: ContextBlock[];
  omissions: Omission[];
  selectedSources: Source[];
  input: string;
};

type RequestMessage = { content: string | { text: string }[] };

const hash = (text: unknown) => createHash('sha256').update(String(text)).digest('hex');

// 每个块保留材料身份；这里只装配原有合法输入，控制只能减少输入或替换本场简报。
export function buildModelContext({
  mode,
  briefing = '',
  sources = [],
  transcript = '',
  earlier = '',
  research = null,
  fastAnswer = '',
  search = null,
  anticipated = [],
  silence = '',
  deliveryHistory = '',
  messageWindow = null,
  previousQuestion = '',
  interjection = false,
  initialAnswerPending = false,
  question = '',
  inputOrigins = {},
  control = {},
  redact = (text) => text,
  share = 1,
  lean = false,
}: {
  mode: string;
  briefing?: string;
  sources?: Source[];
  transcript?: string;
  earlier?: string;
  research?: string | null;
  fastAnswer?: string;
  search?: WebResearch | null;
  anticipated?: Anticipated[];
  silence?: string;
  deliveryHistory?: string;
  messageWindow?: MessageWindow | null;
  previousQuestion?: string;
  interjection?: boolean;
  initialAnswerPending?: boolean;
  question?: string;
  inputOrigins?: Record<string, unknown>;
  control?: Readonly<Partial<InputControlState>>;
  redact?: (text: string) => string;
  share?: number;
  lean?: boolean;
}): ModelContext {
  const blocks: ContextBlock[] = [],
    omissions: Omission[] = [];
  const excluded = new Set(control.excluded ?? []);
  if (excluded.has('history')) omissions.push({ kind: 'history', reason: 'operator_excluded' });
  const add = (kind: string, title: string, value: unknown, metadata: Metadata = {}) => {
    const raw = redact(String(value ?? ''));
    if (excluded.has(kind) || (kind === 'source' && excluded.has('sources'))) {
      omissions.push({ kind, reason: 'operator_excluded', ...metadata, inputChars: raw.length });
      return;
    }
    blocks.push({
      id: kind + ':' + blocks.length,
      kind,
      title,
      origin: metadata.origin ?? 'runtime',
      ...metadata,
      inputChars: raw.length,
      text: '【' + title + '】' + (metadata.headerNote ?? '') + '\n' + raw,
    });
  };
  const manual = typeof control.briefingOverride === 'string';
  if (manual) omissions.push({ kind: 'briefing', reason: 'manual_override', hash: hash(redact(briefing)) });
  add(
    'briefing',
    manual ? '本场人工简报（操作者提供，未独立核实）' : '会前准备',
    manual ? control.briefingOverride : briefing || '（无）',
    {
      origin: manual ? 'operator_unverified' : 'runtime_briefing',
      version: manual ? control.revision : null,
      provenance: manual
        ? { scopeKey: control.scopeKey, savedAt: control.savedAt ?? null }
        : (inputOrigins.briefing ?? { availability: 'not_recorded' }),
      hash: hash(redact(manual ? control.briefingOverride : briefing)),
    },
  );
  if (search)
    add(
      'search',
      '本轮联网搜索',
      JSON.stringify({ status: search.status, queries: search.queries, failures: search.failures }) +
        '；只执行这一轮。失败或无结果的方向仍有证据缺口，不能说已查证。',
    );
  const pending = activeAnticipated(anticipated);
  if (pending.length) {
    if (lean) omissions.push({ kind: 'anticipation', reason: 'lean_retry' });
    else
      add('anticipation', '滚动预判·待核对', redact(formatAnticipated(pending.slice(0, 4))).slice(0, 3000), {
        origin: 'derived_prediction',
      });
  }
  const pool = lean ? sources.filter(fromWorld) : sources;
  const selectedSources = excluded.has('sources') ? [] : pool.slice(0, Math.max(1, Math.ceil(pool.length * share)));
  for (const source of sources)
    if (!selectedSources.includes(source))
      omissions.push({
        kind: 'source',
        source: sourceReferences([source])[0],
        reason: excluded.has('sources')
          ? 'operator_excluded'
          : lean && !fromWorld(source)
            ? 'lean_retry'
            : 'input_budget',
      });
  if (!selectedSources.some((s) => fromWorld(s) || s.origin === 'curated_company_progress'))
    add(
      'constraint',
      '注意',
      '本次没有取到任何公司本体资料：不要给出任何公司的数字、比例、人名、负责人、日期或进展；需要时直说本体里没查到。',
    );
  if (selectedSources.length)
    selectedSources.forEach((source, index) => {
      const original = String(source.text || '');
      const text = redact(share < 1 ? original.slice(0, Math.ceil(original.length * share)) : original);
      add(
        'source',
        '公司与会议资料 ' + (index + 1),
        `[${index + 1}]【${sourceLabel(source)}】${source.title}${mode === 'slow-quick' ? '\n资料ID：' + source.id : ''}\n${text}`,
        {
          origin: source.origin ?? 'unknown',
          sources: sourceReferences([source]),
          originalChars: original.length,
          redactedOriginalChars: redact(original).length,
          retainedTextChars: text.length,
          range: {
            basis: 'source_before_redaction',
            start: 0,
            end: share < 1 ? Math.ceil(original.length * share) : original.length,
          },
          ...(share < 1 ? { reduction: 'input_budget' } : {}),
        },
      );
    });
  else add('constraint', '公司与会议资料', '（本次没有可用的公司资料）');
  if (earlier) {
    if (lean) omissions.push({ kind: 'summary', reason: 'lean_retry' });
    else
      add(
        'summary',
        '前半场摘要',
        '（更早的讨论，下面的会议记录原文里已经没有；由程序后台整理；已定的事按时间排，标了开会第几分钟。问到"开头定了什么"时只说最早定的那几条，后来才定的要分开说）\n' +
          earlier,
        { origin: 'derived_summary', provenance: inputOrigins.summary ?? { availability: 'not_recorded' } },
      );
  }
  if (silence) add('runtime', '没收到声音', silence);
  if (deliveryHistory && !messageWindow && !lean)
    add('history', '本场已播出的问答', String(deliveryHistory).slice(-600), {
      origin: 'verified_delivery',
      headerNote: '（用于承接指代，不作为公司事实的新证据）',
    });
  const text = redact(String(transcript || ''));
  if (lean) omissions.push({ kind: 'transcript', reason: 'lean_retry' });
  else
    add(
      'transcript',
      '会议记录（按时间）',
      (share < 1 ? text.slice(-Math.ceil(text.length * share)) : text) || '（暂无）',
      {
        origin: 'meeting_transcript',
        originalChars: text.length,
        range: { start: share < 1 ? Math.max(0, text.length - Math.ceil(text.length * share)) : 0, end: text.length },
        provenance: inputOrigins.transcript ?? { availability: 'not_recorded' },
        ...(share < 1 ? { reduction: 'input_budget' } : {}),
      },
    );
  add(
    'intermediate',
    research == null ? '快速回答已说' : '研究结果（TKOS Chat 交回，未经改写）',
    research == null ? fastAnswer || '（尚未生成）' : research || '（空：没有拿到研究结果）',
    {
      origin: research == null ? 'agent_delivery_note' : 'derived_research',
      provenance: inputOrigins.intermediate ?? { availability: 'not_recorded' },
    },
  );
  if (previousQuestion) add('runtime', '上一个还没回答完的问题', previousQuestion);
  if (interjection)
    add('runtime', '说明', '本次问题是有人在 Nexus 回答时直接插话说的，没有叫 Nexus；也可能是会上其他人之间的交流。');
  if (initialAnswerPending)
    add(
      'runtime',
      '尚未给出结论',
      '前面只表达了正在思考或查证，没有给过答案。这次给能独立成立的第一份实质回答，supplement=true，speech必须直接回答本次问题。不是对前面的回应作更正，不以“更正一下”开头。没有依据就如实说明缺口，不编事实。',
    );
  return {
    blocks,
    omissions,
    selectedSources,
    input: [...blocks.map((block) => block.text), '【本次问题】\n' + redact(question)].join('\n\n'),
  };
}

// 位置和摘要来自已经组好的发送体；不在导出或读取时重新拼输入。
export function locateInputComposition(
  request: { messages?: RequestMessage[]; input?: RequestMessage[]; system?: unknown },
  context: ModelContext,
  {
    control,
    systemParts = [],
    persona,
    hasWindow,
  }: { control: unknown; systemParts?: unknown[]; persona: string; hasWindow: boolean },
) {
  const field = request.messages ? 'messages' : 'input',
    messages = request[field]!,
    messageIndex = messages.length - 1;
  const content = messages[messageIndex].content;
  let offset = 0;
  const blocks = context.blocks.map((block, index) => {
    const { text, ...metadata } = block;
    const actual = Array.isArray(content) ? content[index].text : content.slice(offset, offset + text.length);
    const location = {
      field,
      messageIndex,
      contentIndex: Array.isArray(content) ? index : null,
      ...(!Array.isArray(content) ? { start: offset, end: offset + text.length } : {}),
    };
    offset += text.length + 2;
    return { ...metadata, location, sentChars: actual.length, sentHash: hash(actual) };
  });
  return {
    version: 1,
    control: structuredClone(control),
    system: { field: request.system !== undefined ? 'system' : 'instructions', persona, parts: systemParts },
    blocks,
    omissions: context.omissions,
    materialRole: 'user_reference_data',
    historyMessages: hasWindow ? messageIndex : 0,
  };
}
