import type { Source } from '@nexus/knowledge/types.ts';

export type EvidenceRow = {
  sourceId: string;
  title: string;
  version: string | null;
  date: string | null;
  quote: string;
  kind: string;
};

type EvidenceSource = Source & {
  objectVersion?: number | string | null;
  sourceVersion?: number | string | null;
  revision?: number | string | null;
  updatedAt?: string;
  updated_at?: string;
  updated?: string;
};

type EvidenceChoice = { id?: string; sourceId?: string; quote?: unknown };

const clean = (s: unknown, n: number) =>
  String(s || '')
    .replace(/[\u0000-\u001f]/gu, ' ')
    .trim()
    .slice(0, n);
export function checkedAnswerEvidence(selection: unknown, sources: EvidenceSource[] = []) {
  const result: EvidenceRow[] = [],
    seen = new Set<string>();
  for (const item of (Array.isArray(selection) ? selection : []) as EvidenceChoice[]) {
    const source = sources.find((s) => s.id === (item.id || item.sourceId)),
      quote = typeof item.quote === 'string' ? item.quote.trim() : '';
    if (
      !source ||
      source.stale ||
      !source.title ||
      !quote ||
      quote.length < 4 ||
      quote.length > 240 ||
      !String(source.text || '').includes(quote)
    )
      continue;
    const version =
        source.version ??
        source.documentVersion ??
        source.objectVersion ??
        source.sourceVersion ??
        source.revision ??
        String(source.id).match(/@(\d+)(?:#|$)/u)?.[1],
      date = source.updatedAt || source.updated_at || source.updated || source.asOf;
    if (version == null && !date) continue;
    const key = source.id + '|' + quote;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      sourceId: source.id,
      title: clean(source.title, 40),
      version: version == null ? null : String(version),
      date: date ? clean(date, 24) : null,
      quote,
      kind: source.classification === 'unconfirmed_snapshot' ? '报告原文' : '依据原文',
    });
  }
  return result;
}
// A region may only append to the current answer. It never changes the main board or starts work.
export class AnswerEvidenceRegion {
  declare update: (patch: { evidenceAnswerId: string | null; evidence: EvidenceRow[] }) => void;
  declare overflow: (rows: EvidenceRow[]) => void;
  declare id: string | null;
  declare rows: EvidenceRow[];
  declare seen: Set<string>;
  constructor({
    update = () => {},
    overflow = () => {},
  }: {
    update?: (patch: { evidenceAnswerId: string | null; evidence: EvidenceRow[] }) => void;
    overflow?: (rows: EvidenceRow[]) => void;
  } = {}) {
    this.update = update;
    this.overflow = overflow;
    this.id = null;
    this.rows = [];
    this.seen = new Set();
  }
  begin(id: string) {
    this.id = id;
    this.rows = [];
    this.seen.clear();
    this.update({ evidenceAnswerId: id, evidence: [] });
  }
  add({ answerId, evidence }: { answerId?: string; evidence?: EvidenceRow[] }) {
    if (!answerId || answerId !== this.id) return false;
    const extra = [];
    let changed = false;
    for (const row of evidence || []) {
      if (!row?.sourceId || !row.quote || !row.title || (row.version == null && !row.date)) continue;
      const key = row.sourceId + '|' + row.quote;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      if (this.rows.length < 2) {
        this.rows.push(row);
        changed = true;
      } else extra.push(row);
    }
    if (changed) this.update({ evidenceAnswerId: this.id, evidence: this.rows.slice() });
    if (extra.length) this.overflow(extra);
    return changed;
  }
}
