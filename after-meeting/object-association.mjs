import { isKnownContractVersion } from '@nexus/world/read.ts';
import { digest } from './queue.mjs';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
// Reads only exact objects explicitly bound to this meeting's materials/configuration; no catalog search.
export function createMeetingObjectReader({ getHead, bindings = async () => [], timeoutMs = 2000 } = {}) {
  return async ({ meeting, signal }) => {
    signal?.throwIfAborted();
    let anchors;
    try {
      anchors = await bindings(meeting.id);
    } catch {
      return { candidates: [], review: [{ code: 'MEETING_BINDINGS_UNAVAILABLE' }] };
    }
    const selected = Array.isArray(anchors) ? anchors.slice(0, 30) : [],
      review = [],
      byRef = new Map(),
      heads = new Map();
    await Promise.all(
      selected.map(async (a) => {
        if (
          (a.meetingId && a.meetingId !== meeting.id) ||
          !uuid.test(a.objectId || '') ||
          !a.sourceId ||
          !a.sourceVersion ||
          !a.sourceHash ||
          !String(a.quote || '')
            .toLowerCase()
            .includes(a.objectId?.toLowerCase())
        ) {
          review.push({ code: 'MEETING_MATERIAL_ANCHOR_INVALID' });
          return;
        }
        try {
          if (!heads.has(a.objectId))
            heads.set(
              a.objectId,
              Promise.resolve().then(() =>
                getHead(a.objectId, {
                  signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
                }),
              ),
            );
          const h = await heads.get(a.objectId),
            b = h?.business;
          if (
            !b ||
            b.object_id !== a.objectId ||
            !['Mission', 'Task', 'PeriodGoal'].includes(b.object_type) ||
            !Number.isSafeInteger(b.version) ||
            !b.revision_id ||
            !b.title ||
            !isKnownContractVersion(h.protocol?.contract_version) ||
            (a.businessVersion != null && a.businessVersion !== b.version)
          )
            throw Error();
          const ref = b.object_id + '@' + b.version,
            anchor = {
              sourceId: a.sourceId,
              sourceVersion: a.sourceVersion,
              sourceHash: a.sourceHash,
              sourceUrl: a.sourceUrl || null,
              quote: a.quote,
            },
            aliases = [
              b.title,
              ...(a.aliases || []).filter((x) => typeof x === 'string' && x.length >= 4 && String(a.quote).includes(x)),
            ];
          if (!byRef.has(ref))
            byRef.set(ref, {
              ref,
              objectId: b.object_id,
              businessVersion: b.version,
              revisionId: b.revision_id,
              type: b.object_type,
              title: b.title,
              responsible: h.identity?.responsible || null,
              fields: (b.blocks || []).flatMap((block) =>
                (block.components || [])
                  .filter((item) => item.type === 'plan_item')
                  .flatMap((item) =>
                    ['start_date', 'finish_date'].map((attribute) => ({
                      key: block.id + '/' + item.id + '/' + attribute,
                      kind: 'date',
                      label: item.text,
                    })),
                  ),
              ),
              aliases: [...new Set(aliases)],
              anchors: [anchor],
              contractVersion: h.protocol.contract_version,
            });
          else byRef.get(ref).anchors.push(anchor);
        } catch {
          if (signal?.aborted) signal.throwIfAborted();
          review.push({ objectId: a.objectId, code: 'BOUND_OBJECT_NOT_READABLE_OR_VERSION_UNVERIFIED' });
        }
      }),
    );
    const candidates = [...byRef.values()].sort((a, b) => a.ref.localeCompare(b.ref));
    return { candidates, review, signature: digest(candidates) };
  };
}
// Read-only suggestions. Literal provenance checks are necessary but not a proof of semantic correctness.
export function associateMeetingItems(draft, candidates = []) {
  const items = [];
  const aliases = new Map();
  for (const c of candidates)
    for (const alias of c.aliases || []) {
      const ids = aliases.get(alias) || new Set();
      ids.add(c.ref);
      aliases.set(alias, ids);
    }
  for (const [topicIndex, topic] of draft.topics.entries())
    for (const [itemIndex, item] of topic.items.entries()) {
      const matches = [],
        rejected = [];
      for (const ref of [...new Set(item.objectRefs || [])]) {
        const cs = candidates.filter((c) => c.ref === ref),
          c = cs.length === 1 ? cs[0] : null;
        const proof = (item.objectBindings || []).find(
          (p) =>
            p.ref === ref &&
            typeof p.quote === 'string' &&
            p.quote.length >= 4 &&
            item.evidence.some((e) => e.turnId === p.turnId && e.quote.includes(p.quote)),
        );
        const relevant = c && proof && (c.aliases || []).filter((alias) => proof.quote.includes(alias));
        if (!c || !proof || !relevant.length || relevant.some((alias) => aliases.get(alias)?.size !== 1)) {
          rejected.push({ ref, code: 'RELATION_AMBIGUOUS_OR_UNSUPPORTED' });
          continue;
        }
        matches.push({
          ref: c.ref,
          title: c.title,
          businessVersion: c.businessVersion,
          revisionId: c.revisionId,
          anchors: c.anchors,
          turnId: proof.turnId,
          quote: proof.quote,
          status: 'source_linked_suggestion',
        });
      }
      items.push({
        topicIndex,
        itemIndex,
        status: matches.length ? 'suggested' : 'awaiting_association',
        matches,
        rejected,
      });
    }
  return { status: 'read_only', items, formalEffects: [], externalWrites: false };
}
export function renderAssociationAppendix(result, { compact = false, readerCompact = false } = {}) {
  if (!result) return '';
  const esc = (s) =>
    String(s).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
  if (readerCompact) {
    const titles = [...new Set(result.items.flatMap((i) => i.matches.map((m) => m.title)))];
    return titles.length
      ? '<h1 seq="auto">关联事项（待核对）</h1><p>' +
          esc(titles.join('、')) +
          '</p><p>仅供核对，不修改任务、责任或正式状态。</p>'
      : '';
  }
  if (compact && !result.items.some((i) => i.matches.length))
    return '<h1 seq="auto">关联事项</h1><p>暂未核清本场事项与具体任务的关联，未自动挂接。</p>';
  let body = '<h1 seq="auto">关联事项（待核对）</h1><p>以下只建议关联对象，不修改任务、责任或正式状态。</p>';
  for (const item of result.items) {
    const name = '议题' + (item.topicIndex + 1) + '，事项' + (item.itemIndex + 1);
    body +=
      '<p>' +
      esc(
        name +
          '：' +
          (item.matches.length ? item.matches.map((m) => m.title + '（' + m.ref + '）').join('；') : '待关联'),
      ) +
      '</p>';
    for (const m of item.matches)
      body +=
        '<blockquote><p>' +
        esc(m.quote) +
        '</p></blockquote><p>' +
        esc(
          '会议原稿段落：' +
            m.turnId +
            '；关联材料：' +
            m.anchors.map((a) => a.sourceId + '，修订' + a.sourceVersion).join('；'),
        ) +
        '</p>';
  }
  return body;
}
