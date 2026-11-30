const normalize = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, '');
const grams = (text) => new Set(Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2)));
function similarity(a, b) {
  if (a === b) return 1;
  const x = grams(a),
    y = grams(b);
  return (2 * [...x].filter((t) => y.has(t)).length) / Math.max(1, x.size + y.size);
}
// Immutable evidence view: native segmentation can split one ASR utterance.
// Align bounded, unambiguous groups; retain both texts whenever they disagree.
export function reconcileTranscripts(entries) {
  const native = entries
    .filter((e) => e.payload.source === 'feishu_native' && e.payload.final)
    .sort((a, b) => a.payload.startMs - b.payload.startMs);
  const live = entries.filter((e) => e.payload.source === 'volc_live' && e.payload.final),
    candidates = new Map();
  for (const a of live) {
    const p = a.payload,
      matches = [];
    for (let i = 0; i < native.length; i++) {
      const group = [];
      for (let j = i; j < Math.min(i + 8, native.length); j++) {
        const b = native[j],
          q = b.payload,
          previous = group.at(-1)?.payload;
        if (
          previous &&
          (q.participantId !== previous.participantId ||
            q.startMs < previous.endMs - 300 ||
            q.startMs - previous.endMs > 1800)
        )
          break;
        group.push(b);
        const exact = normalize(p.text) === normalize(group.map((e) => e.payload.text).join(''));
        // Native timestamps can be rounded to whole seconds. Permit the wider
        // boundary only for identical text, never for conflicting evidence.
        const tolerance = exact ? 2500 : 1800;
        if (Math.abs(p.startMs - group[0].payload.startMs) > 2500) break;
        if (
          Math.abs(p.startMs - group[0].payload.startMs) <= tolerance &&
          Math.abs(p.endMs - q.endMs) <= tolerance &&
          Math.min(p.endMs, q.endMs) > Math.max(p.startMs, group[0].payload.startMs) &&
          similarity(normalize(p.text), normalize(group.map((e) => e.payload.text).join(''))) >= 0.65
        )
          matches.push([...group]);
      }
    }
    const exactMatches = matches.filter(
      (group) => normalize(p.text) === normalize(group.map((e) => e.payload.text).join('')),
    );
    const eligible = exactMatches.length ? exactMatches : matches;
    if (eligible.length === 1) candidates.set(a.id, eligible[0]);
  }
  const removed = new Set(),
    replacement = new Map();
  for (const a of live) {
    const group = candidates.get(a.id);
    if (!group) continue;
    if (
      [...candidates.entries()].some(
        ([id, other]) => id !== a.id && other.some((e) => group.some((g) => g.id === e.id)),
      )
    )
      continue;
    const b = group[0],
      nativeText = group.map((e) => e.payload.text).join(''),
      equal = normalize(a.payload.text) === normalize(nativeText);
    replacement.set(b.id, {
      ...b,
      payload: {
        ...b.payload,
        endMs: group.at(-1).payload.endMs,
        source: 'aligned_dual',
        calibration: equal ? 'agreed' : 'conflict',
        nativeText,
        liveText: a.payload.text,
        text: equal
          ? nativeText
          : `[同一时段转录存在差异，不能直接认定任一版本正确] 飞书：${nativeText}；火山：${a.payload.text}`,
        evidenceIds: [a.id, ...group.map((e) => e.id)],
      },
    });
    removed.add(a.id);
    for (const g of group.slice(1)) removed.add(g.id);
  }
  return entries
    .filter((e) => !removed.has(e.id))
    .map((e) => replacement.get(e.id) || e)
    .sort((a, b) => a.payload.startMs - b.payload.startMs || a.seq - b.seq);
}
