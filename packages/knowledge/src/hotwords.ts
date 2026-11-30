import type { BriefEntry } from './types.ts';

// Recognition hotwords for both ears: the Doubao realtime voice (questions) and the Volcano streaming ASR
// (meeting record and wake). User-confirmed 2026-10-20 from the nine first-level objects of
// 《TKOS 一级业务对象 Content Pact v0.6》 plus this month's units, people and products.
// Units and people are also taken from the standing brief, so a new unit or owner needs no edit here.

export const wakeHotwords = ['Nexus', '奈克瑟斯', '内克萨斯', '内克瑟斯', '奈克萨斯', '奈克斯', '内克斯'];
// A. The nine first-level objects (Chinese and English names).
export const objectHotwords = [
  '公司',
  'Company',
  '战略',
  'Strategy',
  '责任单元',
  'RU',
  'Responsibility Unit',
  '战役',
  'Mission',
  '任务',
  'Task',
  '活动',
  'Activity',
  '长期目标',
  'LTO',
  'Long-Term Outcome',
  '周期目标',
  'PO',
  'Period Outcome',
  '责任主体',
  'Responsible Entity',
];
// B. Unit kinds and management terms ("domain" was heard as "抖妹" on 10-20).
export const termHotwords = [
  '战场',
  'Battlefield',
  '能力域',
  'Domain',
  'DRI',
  'RU DRI',
  'Mission DRI',
  'Task DRI',
  'Work Plan',
  '工作计划',
  'Outcome',
  'Success Criteria',
  '验收标准',
  '核心路径',
  'Core Path',
  '前置依赖',
  'Dependencies',
  '关键里程碑',
  'Milestone',
  '关键取舍',
  'Trade-off',
  '约束条件',
  'Constraints',
  '快照',
  'State',
  '状态快照',
];
// C. This month's battlefields and capability domains.
export const unitHotwords = [
  '灯塔项目',
  '灯塔',
  'Token Ops',
  '示例客户',
  'E&O',
  'Agents',
  'Method',
  'TokenHub',
  'Talent & Organization',
  'Finance',
  'Re-architecture',
];
// D. Unit DRIs and Mission owners.
export const peopleHotwords = [
  '林知远',
  '周以宁',
  '郑书航',
  '何景明',
  '许安安',
  '赵文博',
  '高启舟',
  '沈若宁',
  '韩立群',
];
// E. Products and projects (ENO = Engine & Ontology; "词元" was heard as "词源/慈源" on 10-22).
export const productHotwords = [
  'M2',
  '天枢',
  'ENO',
  'Engine & Ontology',
  'Ontology',
  '本体',
  'CEO Agent',
  'DRI Agent',
  'Co-Agent',
  'TKOS',
  '词元云集',
  '词元',
  'TokenKing',
  'Harness',
];

const valid = (w: unknown) => typeof w === 'string' && w.trim() && w.length <= 30;
const unique = (words: unknown[]) => {
  const seen = new Set<string>(),
    out: string[] = [];
  for (const w of words) {
    const k = String(w).trim();
    if (!valid(k) || seen.has(k.toLowerCase())) continue;
    seen.add(k.toLowerCase());
    out.push(k);
  }
  return out;
};

// Names worth hearing right from the current brief: unit titles and every DRI / Mission owner.
type BriefNames = { all?: BriefEntry[]; entries?: BriefEntry[] } | null;
export function hotwordsFromBrief(brief: BriefNames) {
  const out: string[] = [];
  for (const e of brief?.all || brief?.entries || []) {
    if (e.type === 'ResponsibilityUnit' && e.title) out.push(e.title);
    for (const name of String(e.owner || '').split('、')) if (name) out.push(name);
  }
  return unique(out);
}

// Priority order (wake, people, units, products, objects, terms): when a service caps the count, the
// words that are hardest to hear right and matter most come first.
export function meetingHotwords({
  brief = null,
  limit = 100,
  wake = true,
}: {
  brief?: BriefNames;
  limit?: number;
  wake?: boolean;
} = {}) {
  return unique([
    ...(wake ? wakeHotwords : ['Nexus', '奈克瑟斯']),
    ...peopleHotwords,
    ...hotwordsFromBrief(brief),
    ...unitHotwords,
    ...productHotwords,
    ...objectHotwords,
    ...termHotwords,
  ]).slice(0, limit);
}
// The earlier short list, kept as the fallback if the realtime service refuses the full one.
export const legacyRealtimeHotwords = [
  'Nexus',
  '奈克瑟斯',
  'ENO',
  'TKOS',
  'TokenHub',
  'Token Ops',
  'Method',
  'Agents',
  'Co-Agent',
  'Mission',
  'DRI',
  '灯塔',
  '示例客户',
  '词元云集',
  '词元',
];
