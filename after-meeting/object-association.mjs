import { isKnownContractVersion } from '@nexus/world/read.ts';
import { digest } from './queue.mjs';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const MIN_BINDING_CHARS = 4;
// Reads only exact objects: those bound to this meeting's materials/configuration and the Tasks the source grant
// targets. No catalog search.
export function createMeetingObjectReader({
  getHead,
  bindings = async () => [],
  targets = async () => [],
  timeoutMs = 2000,
} = {}) {
  return async ({ meeting, signal }) => {
    signal?.throwIfAborted();
    let anchors;
    try {
      anchors = await bindings(meeting.id);
    } catch {
      return { candidates: [], review: [{ code: 'MEETING_BINDINGS_UNAVAILABLE' }] };
    }
    const review = [],
      byRef = new Map(),
      heads = new Map();
    let targetIds = [];
    try {
      targetIds = await targets(meeting.id);
    } catch {
      if (signal?.aborted) signal.throwIfAborted();
      review.push({ code: 'SOURCE_TARGETS_UNAVAILABLE' });
    }
    const readHead = async (objectId, { types, businessVersion }) => {
      if (!heads.has(objectId))
        heads.set(
          objectId,
          Promise.resolve().then(() =>
            getHead(objectId, {
              signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
            }),
          ),
        );
      const h = await heads.get(objectId),
        b = h?.business;
      if (
        !b ||
        b.object_id !== objectId ||
        !types.includes(b.object_type) ||
        !Number.isSafeInteger(b.version) ||
        !b.revision_id ||
        !b.title ||
        !isKnownContractVersion(h.protocol?.contract_version) ||
        (businessVersion != null && businessVersion !== b.version)
      )
        throw Error();
      return h;
    };
    const add = (h, { anchor = null, aliases = [], granted = false }) => {
      const b = h.business,
        ref = b.object_id + '@' + b.version;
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
          aliases: [b.title],
          anchors: [],
          contractVersion: h.protocol.contract_version,
        });
      const candidate = byRef.get(ref);
      candidate.aliases = [...new Set([...candidate.aliases, ...aliases])];
      if (anchor) candidate.anchors.push(anchor);
      if (granted) candidate.granted = true;
    };
    const anchored = (Array.isArray(anchors) ? anchors.slice(0, 30) : []).map(async (a) => {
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
        const h = await readHead(a.objectId, {
          types: ['Mission', 'Task', 'PeriodGoal'],
          businessVersion: a.businessVersion,
        });
        add(h, {
          anchor: {
            sourceId: a.sourceId,
            sourceVersion: a.sourceVersion,
            sourceHash: a.sourceHash,
            sourceUrl: a.sourceUrl || null,
            quote: a.quote,
          },
          aliases: (a.aliases || []).filter(
            (x) => typeof x === 'string' && x.length >= MIN_BINDING_CHARS && String(a.quote).includes(x),
          ),
        });
      } catch {
        if (signal?.aborted) signal.throwIfAborted();
        review.push({ objectId: a.objectId, code: 'BOUND_OBJECT_NOT_READABLE_OR_VERSION_UNVERIFIED' });
      }
    });
    const granted = (Array.isArray(targetIds) ? targetIds.slice(0, 30) : []).map(async (objectId) => {
      if (!uuid.test(objectId || '')) {
        review.push({ code: 'SOURCE_TARGET_INVALID' });
        return;
      }
      try {
        add(await readHead(objectId, { types: ['Task'] }), { granted: true });
      } catch {
        if (signal?.aborted) signal.throwIfAborted();
        review.push({ objectId, code: 'SOURCE_TARGET_NOT_READABLE' });
      }
    });
    await Promise.all([...anchored, ...granted]);
    const candidates = [...byRef.values()].sort((a, b) => a.ref.localeCompare(b.ref));
    return { candidates, review, signature: digest(candidates) };
  };
}
// Read-only suggestions. Literal provenance checks are necessary but not a proof of semantic correctness.
// A model proposal binds a material-bound candidate. A granted Task binds only by rule: exactly one granted Task
// has its title or a declared alias in the item's own evidence.
export function associateMeetingItems(draft, candidates = []) {
  const items = [];
  const aliases = new Map();
  for (const c of candidates)
    for (const alias of c.aliases || []) {
      const ids = aliases.get(alias) || new Set();
      ids.add(c.ref);
      aliases.set(alias, ids);
    }
  const grantedOnly = (c) => c.granted === true && !c.anchors?.length;
  const granted = candidates.filter((c) => c.granted === true);
  const titleProof = (c, item) => {
    for (const alias of c.aliases || []) {
      if (alias.length < MIN_BINDING_CHARS) continue;
      const evidence = item.evidence.find((e) => e.quote.includes(alias));
      if (evidence) return { turnId: evidence.turnId, quote: alias };
    }
    return null;
  };
  const match = (c, proof) => ({
    ref: c.ref,
    title: c.title,
    businessVersion: c.businessVersion,
    revisionId: c.revisionId,
    anchors: c.anchors,
    turnId: proof.turnId,
    quote: proof.quote,
    status: 'source_linked_suggestion',
  });
  for (const [topicIndex, topic] of draft.topics.entries())
    for (const [itemIndex, item] of topic.items.entries()) {
      const matches = [],
        rejected = [];
      for (const ref of [...new Set(item.objectRefs || [])]) {
        const cs = candidates.filter((c) => c.ref === ref && !grantedOnly(c)),
          c = cs.length === 1 ? cs[0] : null;
        const proof = (item.objectBindings || []).find(
          (p) =>
            p.ref === ref &&
            typeof p.quote === 'string' &&
            p.quote.length >= MIN_BINDING_CHARS &&
            item.evidence.some((e) => e.turnId === p.turnId && e.quote.includes(p.quote)),
        );
        const relevant = c && proof && (c.aliases || []).filter((alias) => proof.quote.includes(alias));
        if (!c || !proof || !relevant.length || relevant.some((alias) => aliases.get(alias)?.size !== 1)) {
          rejected.push({ ref, code: 'RELATION_AMBIGUOUS_OR_UNSUPPORTED' });
          continue;
        }
        matches.push(match(c, proof));
      }
      const titled = granted.map((c) => ({ c, proof: titleProof(c, item) })).filter((row) => row.proof);
      if (titled.length > 1) for (const { c } of titled) rejected.push({ ref: c.ref, code: 'TARGET_TITLE_AMBIGUOUS' });
      else if (titled.length === 1 && !matches.some((m) => m.ref === titled[0].c.ref))
        matches.push(match(titled[0].c, titled[0].proof));
      items.push({
        topicIndex,
        itemIndex,
        status: matches.length ? 'suggested' : 'awaiting_association',
        matches,
        rejected: rejected.filter((row) => !matches.some((m) => m.ref === row.ref)),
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
