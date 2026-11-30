// Company shorthand, in one place (replay C05, 10-23: the slow brain did not know "M2" and only asked back).
// Both the fast mouth's persona and the slow brain's instructions read it; add new terms here only.
export const glossary: [string, string][] = [
  // 10-28: "M2" was matched to items under Method; it is the Mission「Co-Agent 复盘与分解」. The meeting Nexus
  // (「Co-Agent 参加内部飞书会议」) is not M2.
  [
    'M2',
    '复盘与目标拆解产品（天枢 M2）：月度复盘、战略解码、目标拆解（PO / Mission / Task）的产品；本体里对应的 Mission 是「Co-Agent 复盘与分解」。不是 Method 下的条目，「Co-Agent 参加内部飞书会议」（会议 Nexus）也不是 M2',
  ],
  ['会议 Agent、会议 Nexus、Co-Agent 会议', '会议里的 Nexus，也就是你自己'],
  ['群聊 Nexus', '飞书群和单聊里的 Nexus 机器人'],
  ['E&O（也写作 ENO）', 'Engine & Ontology，本体里的责任单元标题是「E&O」'],
];

// What a shorthand is called in the ontology: added to the search query so retrieval finds the right object.
export const searchAliases: [RegExp, string][] = [[/(?<![A-Za-z0-9])M\s*2(?![0-9])/i, 'Co-Agent 复盘与分解']];
export const expandQuery = (question: unknown) => {
  const q = String(question || '');
  const extra = searchAliases.filter(([re]) => re.test(q)).map(([, name]) => name);
  return extra.length ? q + ' ' + extra.join(' ') : q;
};

export const glossaryNote = () =>
  '【公司内部叫法】\n' + glossary.map(([term, meaning]) => `- ${term}：${meaning}`).join('\n');

import { pinyinOf } from './pinyin-table.ts';

// Misheard company names in the question text (10-26 live test: "TokenHub" heard as "Open up", "Harness" as
// "Harries"). Known mishearings are listed here; other Latin words close in spelling to a known name are
// corrected too. Only the text Nexus works from changes, not the meeting record.
export const aliases: [RegExp, string][] = [
  [/open ?up|偷肯哈布|托肯哈布|token ?hap|托肯哈勃/gi, 'TokenHub'],
  [/high ?natures?|harries|hardis|哈尼斯|哈内斯/gi, 'Harness'],
  [/词源|慈源/g, '词元'],
  [/co[\s-]?agent|扣\s?agent|抠\s?agent|扣阿金特|扣艾金特/gi, 'Co-Agent'],
  // Unit and product codes said with a Chinese digit or a space: "M 二" → M2. E&O and ENO are the same unit
  // (Engine & Ontology, 林知远 10-26); every spelling becomes the ontology title "E&O".
  [/(?<![A-Za-z])E\s*(?:和|与|跟|&|and|N)\s*O(?![A-Za-z])/gi, 'E&O'],
];
const digits: Record<string, string> = {
  一: '1',
  二: '2',
  两: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
};
const codeWithDigit = /(?<![A-Za-z])([MPT])\s*([一二两三四五六七八九]|\d)(?![\d一二两三四五六七八九十百千万])/g;
// Three-character Chinese names (people): the same toneless pinyin, or only the surname different with the given
// name the same characters, counts as that name (10-26 eval on six misheard staff names).
// Only a real surname may be swapped (a phrase that merely contains the given name must not become the name).
const surnames =
  '王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤';
function fixChineseNames(text: string, names: string[], fixed: [string, string][]) {
  const people = [...new Set(names.filter((n) => /^[\u4e00-\u9fa5]{3}$/.test(n)))];
  if (!people.length) return text;
  const py = (s: string) => [...s].map(pinyinOf);
  const out = text;
  const chars = [...out];
  for (let i = 0; i + 3 <= chars.length; i++) {
    const w = chars.slice(i, i + 3).join('');
    if (!/^[\u4e00-\u9fa5]{3}$/.test(w) || people.includes(w)) continue;
    const wp = py(w);
    const hit = people.find((n) => {
      const np = py(n);
      return np.every((p, k) => p === wp[k]) || (n.slice(1) === w.slice(1) && n[0] !== w[0] && surnames.includes(w[0]));
    });
    if (hit) {
      fixed.push([w, hit]);
      chars.splice(i, 3, ...hit);
      i += 2;
    }
  }
  return chars.join('');
}
const latinName = (n: string) => /^[A-Za-z][A-Za-z0-9&.\s-]{2,}$/.test(n);
function distance(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export function correctTerms(text: unknown, names: string[] = []) {
  let out = String(text || '');
  const fixed: [string, string][] = [];
  for (const [re, to] of aliases)
    out = out.replace(re, (m) => {
      if (m !== to) fixed.push([m, to]);
      return to;
    });
  out = out.replace(codeWithDigit, (m, l: string, d: string) => {
    const to = l.toUpperCase() + (digits[d] || d);
    if (m !== to) fixed.push([m, to]);
    return to;
  });
  out = fixChineseNames(out, names, fixed);
  const known = [...new Set(names.filter(latinName).map((n) => n.trim()))];
  out = out.replace(/[A-Za-z][A-Za-z0-9]{3,}(?:\s[A-Za-z][A-Za-z0-9]{2,})?/g, (word) => {
    if (known.some((n) => n.toLowerCase() === word.toLowerCase())) return word;
    const w = word.toLowerCase().replace(/\s/g, '');
    let best: { n: string; dist: number } | null = null;
    for (const n of known) {
      const k = n.toLowerCase().replace(/\s/g, '');
      if (Math.abs(k.length - w.length) > 2) continue;
      const dist = distance(w, k);
      if (dist / Math.max(k.length, w.length) <= 0.25 && (!best || dist < best.dist)) best = { n, dist };
    }
    if (best) {
      fixed.push([word, best.n]);
      return best.n;
    }
    return word;
  });
  return { text: out, fixed };
}
