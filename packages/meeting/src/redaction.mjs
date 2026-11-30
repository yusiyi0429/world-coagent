import { readFileSync, existsSync } from 'node:fs';

// Model-call hardening (2026-10-22, docs/模型调用稳定性加固-20261022.md): before any text model sees our
// injected text (meeting transcript, ontology snippets, meeting materials, briefs), each clause that hits
// the shared sensitive-rules list is replaced by its placeholder "〔已隐去：××〕"; everything else is kept
// as is — only personal details are hidden, never the work itself. The fast mouth hears the meeting audio
// directly; only the text we inject into it can be filtered.

// The shared list (one source for review, decoding, Nexus). Missing → no filtering, one warning, Nexus runs.
export const defaultRulePaths = () => [process.env.NEXUS_SENSITIVE_RULES].filter(Boolean);

export function loadSensitiveRules(paths = defaultRulePaths()) {
  for (const path of paths) {
    try {
      if (!existsSync(path)) continue;
      const data = JSON.parse(readFileSync(path, 'utf8'));
      const rules = (data.rules || [])
        .filter((r) => r && r.name && r.pattern && r.placeholder)
        .map((r) => ({ name: r.name, placeholder: r.placeholder, re: new RegExp(r.pattern, 'u') }));
      if (rules.length) return { rules, source: path, version: String(data.version || '') };
    } catch (error) {
      return { rules: [], source: path, error: String(error.message).slice(0, 200) };
    }
  }
  return { rules: [], source: null, error: 'sensitive rules not found' };
}

// Clauses end after ，,。；！？ or a line break (the same split as the review tools' redact()).
export function redactText(text, rules) {
  const hits = {};
  if (!text || !rules?.length) return { text: String(text ?? ''), hits };
  const out = String(text)
    .split(/(?<=[，,。；！？\n])/u)
    .map((part) => {
      const rule = rules.find((r) => r.re.test(part));
      if (!rule) return part;
      hits[rule.name] = (hits[rule.name] || 0) + 1;
      const end = part.at(-1);
      return rule.placeholder + ('，,。；！？\n'.includes(end) ? end : '');
    });
  return { text: out.join(''), hits };
}

// Placeholders already in a text, by category (for traces of what a model actually received).
export function countRedactions(text) {
  const counts = {};
  for (const m of String(text || '').matchAll(/〔已隐去：([^〕]+)〕/gu)) counts[m[1]] = (counts[m[1]] || 0) + 1;
  return counts;
}

// One per meeting: filters, counts by flow and category, and keeps the refusals.
export class ModelGuard {
  constructor({ rules = [], source = null, error = null, onEvent = () => {}, clock = Date.now } = {}) {
    Object.assign(this, { rules, source, error, onEvent, clock });
    this.reset();
    if (!rules.length) this.emit('redaction.unavailable', { source, error });
  }
  reset() {
    this.redactions = {};
    this.refusals = [];
  }
  emit(type, payload) {
    try {
      this.onEvent(type, payload);
    } catch {}
  }
  // flow: slow_brain | correction | visual | rag | persona | anticipate
  redact(text, flow) {
    const { text: out, hits } = redactText(text, this.rules);
    if (Object.keys(hits).length) {
      const f = this.redactions[flow] || (this.redactions[flow] = {});
      for (const [k, v] of Object.entries(hits)) f[k] = (f[k] || 0) + v;
      this.emit('redaction.applied', { flow, hits });
    }
    return out;
  }
  redactor(flow) {
    return (text) => this.redact(text, flow);
  }
  refusal(flow, { attempt = 1, handled = '', code = 'MODEL_REFUSAL' } = {}) {
    const item = { flow, attempt, handled, code, at: new Date(this.clock()).toISOString() };
    this.refusals.push(item);
    if (this.refusals.length > 50) this.refusals.shift();
    this.emit('model.refusal', item);
  }
  state() {
    const total = Object.values(this.redactions).reduce((n, f) => n + Object.values(f).reduce((a, b) => a + b, 0), 0);
    return {
      rules: this.rules.length
        ? { source: this.source, count: this.rules.length }
        : { source: null, missing: true, error: this.error },
      redacted: total,
      byFlow: this.redactions,
      refusals: this.refusals.length,
      lastRefusals: this.refusals.slice(-5),
    };
  }
}
