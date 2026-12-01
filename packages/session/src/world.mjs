import { beijingPeriod, requestedPeriod } from './meeting-period.mjs';
import {
  getCompanyContext,
  getObject,
  getObjectContext,
  getObjectEvents,
  isKnownContractVersion,
  listObjects,
} from '@nexus/world/read.ts';
import { createHash } from 'node:crypto';
const idPattern = /^[a-f0-9-]{36}$/;
const digest = (value) => createHash('sha256').update(value).digest('hex');
function words(value) {
  return new Set([
    ...(value.toLowerCase().match(/[a-z0-9]{2,}/g) || []),
    ...[...value.matchAll(/(?=([\u3400-\u9fff]{2}))/g)].map((m) => m[1]),
  ]);
}
const OMITTED_READS = 3;
function companySource(material, question, fields) {
  const contentDigest = digest(JSON.stringify(material));
  return {
    id: material.ref + '#company-context/' + contentDigest.slice(0, 16),
    objectId: material.object_id,
    objectVersion: material.version,
    revisionId: material.revision_id,
    title: material.title,
    origin: 'world_context',
    contextKind: 'company',
    classification: 'recorded_context',
    text: JSON.stringify(material),
    contentDigest,
    contextQuestion: question,
    contractVersion: 'tkos.world/0.3',
    lifecycle: material.lifecycle,
    formal: material.formal,
    responsible: material.responsible,
    ...fields,
  };
}
const score = (query, value) => {
  const known = words(value);
  return [...words(query)].filter((x) => known.has(x)).length;
};
export class WorldReader {
  constructor({ client, clock = Date.now, includeContext = false }) {
    this.client = client;
    this.clock = clock;
    this.catalogs = new Map();
    this.includeContext = includeContext;
  }
  get ready() {
    return Boolean(this.client.token && this.client.origin);
  }
  object(objectId, signal) {
    return getObject(this.client, objectId, signal);
  }
  events(objectId, signal) {
    return getObjectEvents(this.client, objectId, signal);
  }
  async list(signal, { period = beijingPeriod(this.clock()) } = {}) {
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period)) throw Error('Invalid World period');
    const cached = this.catalogs.get(period);
    if (cached && this.clock() - cached.at < 30000) return cached.items;
    // The six core types must list; the other first-level types are read when the service has them (10-26: read everything).
    const core = ['Company', 'ResponsibilityUnit', 'LongTermGoal', 'PeriodGoal', 'Mission', 'Task'],
      extra = ['Activity', 'Strategy', 'ResponsibleEntity'];
    const groups = await Promise.all(
      [...core, ...extra].map(async (type) => {
        const items = [];
        let cursor = null;
        for (let page = 0; page < 10; page++) {
          const query = {
            type,
            limit: 100,
            period: ['PeriodGoal', 'Mission', 'Task'].includes(type) ? period : undefined,
            cursor,
          };
          let result;
          try {
            result = await listObjects(this.client, query, signal);
          } catch (error) {
            if (extra.includes(type) && error?.name !== 'AbortError') return items;
            throw error;
          }
          items.push(...result.items);
          cursor = result.next_cursor;
          if (!cursor) break;
          if (page === 9) throw Object.assign(Error('本体清单超过读取上限'), { code: 'WORLD_CATALOG_TOO_LARGE' });
        }
        return items;
      }),
    );
    const items = groups.flat();
    this.catalogs.set(period, { at: this.clock(), items });
    if (this.catalogs.size > 6) this.catalogs.delete(this.catalogs.keys().next().value);
    return items;
  }
  context(objectId, question, signal) {
    const request = { question, budget: { max_chars: 12000, max_events_per_object: 3 }, recent_days: 30 };
    return getObjectContext(this.client, objectId, request, signal);
  }
  async companySources(question, signal) {
    const request = { question, object_limit: 100, max_chars: 60000, recent_days: 30, max_events_per_object: 5 };
    const candidates = [],
      gaps = [];
    let cursor = null,
      scopeId = null,
      scanned = 0,
      pages = 0;
    do {
      const query = { ...request, ...(cursor ? { cursor } : {}) },
        pack = await getCompanyContext(this.client, query, signal);
      if (scopeId && pack.scope.scope_id !== scopeId) throw Error('本体公司范围已变化，停止读取');
      scopeId = pack.scope.scope_id;
      scanned += pack.retrieval.scanned_headers;
      pages++;
      gaps.push(...pack.gaps);
      for (const material of pack.context_pack.materials) {
        if (
          !idPattern.test(material.object_id) ||
          !Number.isInteger(material.version) ||
          typeof material.revision_id !== 'string' ||
          material.ref !== material.object_id + '@' + material.version
        )
          throw Error('公司材料对象或版本无法核验');
        candidates.push(
          companySource(material, question, { companyRequest: query, scopeId, retrievedAt: pack.observed_at }),
        );
      }
      cursor = pack.retrieval.next_cursor;
      if (cursor && pages === 10)
        throw Object.assign(Error('公司全局资料超过读取上限，尚未读完整'), { code: 'WORLD_COMPANY_CONTEXT_TOO_LARGE' });
    } while (cursor);
    const companyRead = {
        since: new Date(this.clock() - request.recent_days * 86400000).toISOString(),
        events: request.max_events_per_object,
      },
      omitted = [
        ...new Set(
          gaps
            .filter((g) => g.reason === 'character_budget')
            .flatMap((g) => g.omitted_refs || [])
            .map((ref) => String(ref).split('@')[0]),
        ),
      ].slice(0, OMITTED_READS);
    const read = await Promise.all(omitted.map((id) => this.companyObjectMaterial(id, companyRead, signal)));
    candidates.push(
      ...read.map((material) =>
        companySource(material, question, { companyRead, scopeId, retrievedAt: new Date(this.clock()).toISOString() }),
      ),
    );
    candidates.sort((a, b) => score(question, b.text + ' ' + b.title) - score(question, a.text + ' ' + a.title));
    const selected = [];
    let chars = 0;
    for (const source of candidates) {
      if (selected.length === 20 || chars + source.text.length > 60000) continue;
      selected.push(source);
      chars += source.text.length;
    }
    const coverage =
      '公司范围取材：' +
      pages +
      '页、扫描' +
      scanned +
      '个对象头，本次提供' +
      selected.length +
      '/' +
      candidates.length +
      '项正文；事件限最近30天每对象最新5条。' +
      (selected.length < candidates.length ? '其余正文未进入本次模型材料。' : '') +
      (read.length ? '其中' + read.length + '项超出公司取材篇幅，改读对象头与最近事件，不含正文块与快照。' : '') +
      (gaps.length ? '已知缺口：' + [...new Set(gaps.map((g) => g.reason))].join('、') + '。' : '') +
      '不含未读取的外部资料。按日期及原始会议来源核对归属；无法对应具体会议时，只作为相关历史记录。快照按as_of解释且未经确认。';
    return selected.map((source) => ({ ...source, coverageNote: coverage }));
  }
  async companyObjectMaterial(objectId, { since, events: limit }, signal) {
    const [object, events] = await Promise.all([this.object(objectId, signal), this.events(objectId, signal)]);
    const b = object.business;
    if (!b || b.object_id !== objectId || !Number.isInteger(b.version) || typeof b.revision_id !== 'string')
      throw Error('公司材料对象或版本无法核验');
    return {
      ref: b.object_id + '@' + b.version,
      object_id: b.object_id,
      version: b.version,
      revision_id: b.revision_id,
      object_type: b.object_type,
      title: b.title,
      domain_id: b.domain_id,
      responsible: object.identity?.responsible,
      lifecycle: object.records?.lifecycle,
      formal: b.formal,
      events: (events.events || [])
        .filter((e) => Date.parse(e.occurred_at) >= Date.parse(since))
        .slice(-limit)
        .map((e) => ({ ref: 'event:' + e.event_id, ...e })),
    };
  }
  async namedInCompanyContext(question, signal) {
    try {
      const sources = await this.companySources(question, signal);
      return sources.filter((source) => score(question, source.title || '') > 0);
    } catch {
      signal?.throwIfAborted();
      return [];
    }
  }
  async search(question, { signal, period = requestedPeriod(question, { at: this.clock() }) } = {}) {
    if (
      this.includeContext &&
      /上(?:一场|一次|次|场)会|前一场会|之前.{0,6}(?:会议|会上)|前几场会|prior meeting|previous meeting/iu.test(
        question,
      )
    ) {
      try {
        return await this.companySources(question, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (![404, 405, 501].includes(error?.status)) throw error;
      }
    }
    const catalog = await this.list(signal, { period });
    const requestedType = /Mission|使命/i.test(question)
      ? 'Mission'
      : /Task|任务/i.test(question)
        ? 'Task'
        : /长期目标|LTO/i.test(question)
          ? 'LongTermGoal'
          : /本月目标|月度目标|PeriodGoal/i.test(question)
            ? 'PeriodGoal'
            : null;
    const headers = requestedType ? catalog.filter((item) => item.object_type === requestedType) : [];
    const headerSources = headers.slice(0, 40).map((item) => ({
      id: item.object_id + '@' + item.version + '#object-header',
      objectId: item.object_id,
      objectVersion: item.version,
      revisionId: item.revision_id,
      title: item.title,
      text: item.title + '；当前生命周期：' + JSON.stringify(item.lifecycle),
      classification: 'object_header',
      retrievedAt: new Date(this.clock()).toISOString(),
      contractVersion: item.contract_version,
      coverageNote:
        '该类型共' + headers.length + '项，本次列出前' + Math.min(40, headers.length) + '项；对象头不包含完整计划。',
    }));
    const ranked = catalog
      .map((item) => ({ item, score: score(question, item.title || '') }))
      .sort((a, b) => b.score - a.score);
    const company = catalog.find((i) => i.object_type === 'Company');
    const namesCatalogObject = ranked.some((r) => r.score > 0 && r.item.object_id !== company?.object_id);
    if (this.includeContext && !namesCatalogObject) {
      const named = await this.namedInCompanyContext(question, signal);
      if (named.length) return named;
    }
    const selected = [
      ...(company ? [company] : []),
      ...ranked
        .filter((r) => r.item.object_id !== company?.object_id && r.score > 0)
        .slice(0, 4)
        .map((r) => r.item),
    ];
    const groups = await Promise.all(
      selected.map(async (item) => {
        const sources = [];
        if (!idPattern.test(item.object_id)) throw Error('本体对象编号无效');
        const [object, context, events] = await Promise.all([
          this.object(item.object_id, signal),
          this.includeContext && item.object_type === 'Company' ? this.context(item.object_id, question, signal) : null,
          // Recent progress written for this unit/goal/Mission (daily progress and the like), read alongside it (10-26).
          item.object_type !== 'Company' ? this.events(item.object_id, signal).catch(() => null) : null,
        ]);
        const b = object.business;
        if (
          !b ||
          b.object_id !== item.object_id ||
          !Number.isInteger(b.version) ||
          !isKnownContractVersion(object.protocol?.contract_version)
        )
          throw Error('本体对象或版本无法核验');
        const metadata = {
          objectId: b.object_id,
          objectVersion: b.version,
          revisionId: b.revision_id,
          title: b.title,
          retrievedAt: new Date(this.clock()).toISOString(),
          contractVersion: object.protocol.contract_version,
          recordOrigin: object.protocol.record_origin || null,
          lifecycle: object.records?.lifecycle || null,
          formal: b.formal || null,
          planConfirmation: b.plan_confirmation || null,
          pendingChange: b.pending_change || null,
          responsible: object.identity?.responsible || null,
        };
        const candidates = [];
        if (context) {
          const contentDigest = digest(context.markdown);
          sources.push({
            ...metadata,
            id: b.object_id + '@' + b.version + '#context/' + contentDigest.slice(0, 16),
            origin: 'world_context',
            classification: 'recorded_context',
            text: context.markdown,
            contextQuestion: question,
            contentDigest,
            coverageNote: '本体组装的公司上下文。快照和记录仍未经确认，具体状态按正文与来源核对。',
          });
        }
        const collect = (blocks, prefix, label, version) => {
          for (const block of blocks || []) {
            const components = block.components || block.value?.components || [];
            if (block.text || block.value?.text)
              candidates.push({
                ...metadata,
                id: prefix + '#' + block.id,
                text: block.text || block.value.text,
                classification: label,
                blockName: block.display_name || block.id,
                sourceVersion: version,
              });
            for (const component of components)
              if (component.text)
                candidates.push({
                  ...metadata,
                  id: prefix + '#' + block.id + '/' + component.id,
                  text: component.text,
                  classification: label,
                  blockName: block.display_name || block.id,
                  sourceVersion: version,
                });
          }
        };
        collect(b.blocks, b.object_id + '@' + b.version, b.candidate ? 'candidate' : 'recorded_content', b.version);
        const snapshot = object.records?.latest_state;
        if (snapshot?.object_id && snapshot.version)
          collect(
            snapshot.blocks,
            snapshot.object_id + '@' + snapshot.version,
            'unconfirmed_snapshot',
            snapshot.version,
          );
        candidates.sort((a, b) => score(question, b.text) - score(question, a.text));
        // The latest snapshot always comes along with a hit object, even when its wording scores low.
        const top = candidates.slice(0, 5),
          snap = candidates.find((c) => c.classification === 'unconfirmed_snapshot');
        if (snap && !top.includes(snap)) top[top.length - 1] = snap;
        sources.push(...top.map((s) => ({ ...s, text: s.text.slice(0, 5000), truncated: s.text.length > 5000 })));
        const recorded = (events?.events || events?.data?.events || [])
          .filter((e) => e.kind === 'event.recorded' && e.content?.text && !(e.withdrawn_by || []).length)
          .sort((x, y) => String(y.occurred_at).localeCompare(String(x.occurred_at)))
          .slice(0, 8);
        if (recorded.length)
          sources.push({
            ...metadata,
            id: b.object_id + '@' + b.version + '#events/' + recorded[0].event_id,
            classification: 'unconfirmed_snapshot',
            blockName: '最近进展记录',
            text:
              '最近进展记录（负责人或其 Agent 记的，未确认）：\n' +
              recorded
                .map(
                  (e) =>
                    '- ' +
                    String(e.occurred_at).slice(5, 10) +
                    ' ' +
                    (e.principal?.display_name || '') +
                    '：' +
                    String(e.content.text).replace(/\s+/g, ' ').slice(0, 300),
                )
                .join('\n'),
          });
        return sources;
      }),
    );
    // The same text from two routes (header and content, two blocks with one text) counts once.
    const seen = new Set();
    return [...headerSources, ...groups.flat()]
      .filter((s) => {
        const k = String(s.text || '').replace(/\s+/g, '');
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 20 + headerSources.length);
  }
  async revalidate(sources, { signal } = {}) {
    const company = sources.filter((s) => s.contextKind === 'company'),
      packs = new Map();
    const reread = await Promise.all(
      company
        .filter((s) => s.companyRead)
        .map(async (s) => {
          const material = await this.companyObjectMaterial(s.objectId, s.companyRead, signal);
          return digest(JSON.stringify(material)) === s.contentDigest;
        }),
    );
    if (!reread.every(Boolean)) return false;
    for (const source of company.filter((s) => !s.companyRead)) {
      const key = JSON.stringify(source.companyRequest);
      if (!packs.has(key)) packs.set(key, await getCompanyContext(this.client, source.companyRequest, signal));
      const pack = packs.get(key),
        material = pack.context_pack.materials.find(
          (item) => item.ref === source.objectId + '@' + source.objectVersion,
        );
      if (
        pack.scope.scope_id !== source.scopeId ||
        !material ||
        digest(JSON.stringify(material)) !== source.contentDigest
      )
        return false;
    }
    sources = sources.filter((s) => s.contextKind !== 'company');
    const ids = [...new Set(sources.map((s) => s.objectId))];
    if (ids.some((id) => !idPattern.test(id))) return false;
    const results = await Promise.all(
      ids.map(async (id) => {
        const expected = sources.filter((s) => s.objectId === id),
          contexts = expected.filter((s) => s.origin === 'world_context');
        const [current, ...packs] = await Promise.all([
          this.object(id, signal),
          ...contexts.map((source) => this.context(id, source.contextQuestion, signal)),
        ]);
        if (
          expected.some(
            (s) => current.business?.version !== s.objectVersion || current.business?.revision_id !== s.revisionId,
          )
        )
          return false;
        for (const source of expected.filter((s) => s.classification === 'unconfirmed_snapshot')) {
          const snapshot = current.records?.latest_state;
          if (!snapshot || !source.id.startsWith(snapshot.object_id + '@' + snapshot.version + '#')) return false;
        }
        if (contexts.some((source, i) => digest(packs[i].markdown) !== source.contentDigest)) return false;
        return true;
      }),
    );
    return results.every(Boolean);
  }
}
