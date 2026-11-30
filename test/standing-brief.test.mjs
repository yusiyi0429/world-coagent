import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import {
  buildStandingBrief,
  needsEarlyRefresh,
  mentionedObjects,
  selectBriefEntries,
  briefAgeSec,
  renderBrief,
  meetingQuestions,
  sourceLabel,
} from '../packages/knowledge/src/standing-brief.mjs';
import { buildRagPack, buildBriefing, fromWorld } from '../packages/knowledge/src/briefing.mjs';
import { FastSlowAgent } from '../packages/dialogue/src/fast-slow.mjs';

const id = (n) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const AGENTS = 'd0000000-0000-4000-8000-000000000001',
  EO = 'd0000000-0000-4000-8000-000000000002';
const catalog = [
  { object_id: id(1), object_type: 'ResponsibilityUnit', title: 'Agents', version: 1, domain_id: AGENTS },
  { object_id: id(2), object_type: 'ResponsibilityUnit', title: 'E&O', version: 1, domain_id: EO },
  {
    object_id: id(3),
    object_type: 'PeriodGoal',
    title: 'Agents 10 月：在经营管理和产品研发两个方面全面进入实际使用',
    version: 1,
    domain_id: AGENTS,
    lifecycle: { display_name: '草稿' },
  },
  {
    object_id: id(4),
    object_type: 'PeriodGoal',
    title: 'E&O 10 月：完成整体业务与技术架构 V1',
    version: 2,
    domain_id: EO,
    lifecycle: { display_name: '已承诺' },
  },
  {
    object_id: id(5),
    object_type: 'Mission',
    title: '让Nexus参与真实复盘与目标拆解并完成修订确认',
    version: 2,
    domain_id: AGENTS,
    lifecycle: { display_name: '草稿' },
  },
  {
    object_id: id(6),
    object_type: 'Mission',
    title: 'Ontology & Data Grounding',
    version: 3,
    domain_id: EO,
    lifecycle: { display_name: '草稿' },
  },
  {
    object_id: id(7),
    object_type: 'Mission',
    title: '企业经营 Context 建模与数据供给',
    version: 4,
    domain_id: EO,
    lifecycle: { display_name: '草稿' },
  },
];
const object = (n, { owner, goal, outcome, progress, asOf = '2026-10-19T12:34:07Z', version }) => ({
  business: {
    object_id: id(n),
    object_type: 'Mission',
    title: catalog.find((i) => i.object_id === id(n)).title,
    version: version ?? catalog.find((i) => i.object_id === id(n)).version,
    relations: [{ field: 'goal_ref', value: { object_id: id(goal) } }],
    blocks: [{ id: 'definition', value: { components: [{ type: 'outcome', text: outcome }] } }],
  },
  identity: { responsible: { principals: [{ display_name: owner }] } },
  records: {
    lifecycle: { display_name: '草稿' },
    latest_state: {
      object_id: id(90 + n),
      version: 1,
      as_of: asOf,
      blocks: [{ id: 'current_state', value: { text: progress } }],
    },
  },
});
const unit = (n, kind, dri) => ({
  business: {
    object_id: id(n),
    object_type: 'ResponsibilityUnit',
    title: catalog.find((i) => i.object_id === id(n)).title,
    version: 1,
    attributes: { unit_kind: kind },
  },
  identity: { responsible: { principals: [{ display_name: dri }] } },
  records: {},
});
const objects = {
  [id(1)]: unit(1, 'domain', '赵文博'),
  [id(2)]: unit(2, 'domain', '郑书航、周以宁'),
  [id(5)]: object(5, {
    owner: '林知远',
    goal: 3,
    outcome: 'Nexus围绕真实共享内容给出有依据的建议。',
    progress: 'r31 已部署按键说话、让话；多人测试 5 次唤醒 3 次成功。',
  }),
  [id(6)]: object(6, { owner: '陆川', goal: 4, outcome: '本体与数据接地。', progress: '0.3 契约已上线。' }),
  [id(7)]: object(7, {
    owner: '周以宁',
    goal: 4,
    outcome: '经营 Context 数据供给。',
    progress: '五类数据对齐，清单 179 条。',
  }),
};
function fakeWorld() {
  const calls = { list: 0, get: [] };
  return {
    calls,
    async list() {
      calls.list++;
      return catalog;
    },
    async object(oid) {
      calls.get.push(oid);
      if (!objects[oid]) throw Object.assign(Error('x'), { code: 'WORLD_HTTP_404' });
      return objects[oid];
    },
    async events() {
      throw Object.assign(Error('x'), { code: 'WORLD_HTTP_404' });
    },
  };
}

test('standing brief ranks by participants and topic, stays in budget and cites every line', async () => {
  const world = fakeWorld();
  let now = Date.parse('2026-10-20T06:00:00Z');
  const brief = await buildStandingBrief({
    world,
    topic: 'Nexus 复盘体验评审',
    participants: ['林知远'],
    clock: () => now,
  });
  assert.ok(brief.text.length <= 2060);
  assert.match(brief.text, /10-20 14:00 刷新/, 'refresh time in Beijing time');
  const missionLines = brief.text.split('\n').filter((l) => l.startsWith('- Mission'));
  assert.match(missionLines[0], /让Nexus参与真实复盘/, 'participant-owned, on-topic Mission first');
  assert.match(missionLines[0], /负责人林知远/);
  assert.match(missionLines[0], /快照里的进展（10-19 20:34，负责人记的，未确认）/);
  assert.doesNotMatch(brief.text, /以下全部来自公司本体/, 'snapshots are not called ontology');
  // The persona copy drops object ids (the voice never reads them) but keeps snapshot times.
  assert.doesNotMatch(brief.text, /〔出处：/);
  assert.match(missionLines[0], /快照里的进展（10-19 20:34/);
  assert.match(
    brief.text,
    /- 能力域「E&O」｜DRI 郑书航、周以宁｜10 月目标：完成整体业务与技术架构 V1（已承诺）/,
    'unit DRI and goal on one line, unit name not repeated',
  );
  assert.match(brief.text, /Mission 负责人只对自己那条 Mission 负责/, 'unit DRI and Mission owner kept apart');
  assert.match(brief.text, /能力域E&O/, 'Missions carry their unit and its kind');
  // The per-answer copy keeps full sources.
  assert.ok(
    selectBriefEntries(brief, 'E&O 能力域谁负责').some((l) =>
      /DRI 郑书航、周以宁.*〔出处：ResponsibilityUnit 00000002@v1；PeriodGoal 00000004@v2〕/.test(l),
    ),
  );
  assert.equal(briefAgeSec(brief, now + 95000), 95);
  // Refresh reuses unchanged objects instead of re-reading them, within the object TTL (60 s).
  world.calls.get.length = 0;
  now += 30000;
  await buildStandingBrief({
    world,
    topic: 'Nexus 复盘体验评审',
    participants: ['林知远'],
    previous: brief,
    clock: () => now,
  });
  assert.equal(world.calls.get.length, 0);
});

test('a tight budget keeps every Mission at least as a short line or reports what was left out', () => {
  const missions = Array.from({ length: 12 }, (_, i) => ({
    objectId: id(i),
    type: 'Mission',
    title: '很长的 Mission 标题 ' + i + '号'.repeat(10),
    version: 1,
    owner: '某人',
    status: '草稿',
    goal: '',
    outcome: '结果'.repeat(40),
    progress: '进展'.repeat(120),
    progressAt: '2026-10-19T00:00:00Z',
    snapshotId: id(99),
    snapshotVersion: 1,
  }));
  const { text, included } = renderBrief({ goals: [], missions, refreshedAt: Date.now(), budget: 500 });
  assert.ok(text.length <= 560);
  assert.ok(included.length < 12);
  assert.match(text, /Mission 只列了一部分；问到某个单元有哪些 Mission 时，以本体检索结果为准/);
});

test('naming an object not covered in detail triggers an early refresh, once', async () => {
  const world = fakeWorld();
  const brief = await buildStandingBrief({ world, topic: 'Nexus 复盘', participants: ['林知远'] });
  assert.deepEqual(needsEarlyRefresh(brief, '今天天气不错，我们聊聊安排'), []);
  const named = needsEarlyRefresh(brief, '周以宁：企业经营 Context 建模那条现在卡在哪？');
  assert.ok(named.includes(id(7)) || brief.detailed.has(id(7)));
  const next = await buildStandingBrief({
    world,
    topic: 'Nexus 复盘',
    participants: ['林知远'],
    transcript: '企业经营 Context 建模那条现在卡在哪？',
    previous: brief,
  });
  assert.ok(next.mentioned.has(id(7)));
  assert.deepEqual(
    needsEarlyRefresh(next, '企业经营 Context 建模那条现在卡在哪？'),
    [],
    'already covered after the refresh',
  );
  // A short generic word alone is not a mention of every object that contains it.
  assert.deepEqual(
    mentionedObjects(
      catalog.filter((i) => i.object_type === 'PeriodGoal'),
      'Agents 这个词',
    ),
    [],
  );
});

test('answer pack carries the matching brief lines with sources; stale or closed brief falls back to the guard', async () => {
  const now = Date.parse('2026-10-20T06:00:00Z');
  const brief = await buildStandingBrief({ world: fakeWorld(), topic: '复盘', participants: [], clock: () => now });
  assert.ok(selectBriefEntries(brief, 'Ontology & Data Grounding 谁负责').some((l) => /陆川/.test(l)));
  const pack = buildRagPack({
    question: 'Ontology & Data Grounding 谁负责，进展到哪了',
    sources: [],
    standingBrief: brief,
    now: now + 60000,
  });
  const item = pack.find((i) => i.title.startsWith('【常驻简报·公司本体】'));
  assert.ok(item);
  assert.match(item.content, /负责人陆川/);
  assert.match(item.content, /出处：Mission/);
  // How to answer with or without evidence lives in the persona; each pack ends with one 本体依据 line.
  assert.deepEqual(pack.at(-1), { title: '本体依据', content: '有' }, 'a fresh brief line counts as ontology evidence');
  const stale = buildRagPack({
    question: 'Ontology & Data Grounding 谁负责',
    sources: [],
    standingBrief: brief,
    now: now + 16 * 60000,
  });
  assert.equal(stale.at(-1).content, '无', 'stale brief no longer counts');
  const closed = buildRagPack({
    question: 'Ontology & Data Grounding 谁负责',
    sources: [],
    standingBrief: brief,
    now,
    companyAvailable: false,
  });
  assert.equal(
    closed.some((i) => i.title.startsWith('【常驻简报')),
    false,
    'no company data while access is closed',
  );
  const unrelated = buildRagPack({ question: '今天午饭吃什么', sources: [], standingBrief: brief, now });
  assert.equal(unrelated.at(-1).content, '无', 'unmatched question keeps the no-numbers guard');
});

test('persona briefing with a standing brief fits the realtime system role', async () => {
  const brief = await buildStandingBrief({ world: fakeWorld(), topic: '复盘' });
  const text = buildBriefing({
    title: 'Nexus 复盘',
    participants: ['林知远', '周以宁'],
    documents: [{ title: '复盘稿', summary: 'x'.repeat(500) }],
    standing: brief.text,
  });
  assert.ok(text.length <= 2700);
  assert.match(text, /直接肯定地回答并点出出处/);
  assert.match(text, /常驻简报（world-02/);
  assert.match(text, /说的时候叫快照/);
  assert.doesNotMatch(
    buildBriefing({ title: 't', company: '公司背景' }),
    /常驻简报/,
    'old path unchanged without a brief',
  );
});

class FakeRealtime extends EventEmitter {
  constructor() {
    super();
    this.ready = false;
    this.rag = [];
  }
  async open() {
    this.ready = true;
  }
  pushAudio() {
    return true;
  }
  ragText(items) {
    this.rag.push(items);
  }
  textQuery() {}
  send() {}
  async close() {
    this.ready = false;
    this.emit('closed');
  }
}
test('first-answer time and brief freshness reach events and state', async () => {
  const events = [];
  let now = Date.parse('2026-10-20T06:00:00Z');
  const rts = [];
  const agent = new FastSlowAgent({
    createRealtime: () => {
      const rt = new FakeRealtime();
      rts.push(rt);
      return rt;
    },
    player: {
      async write(buf, onStart) {
        onStart?.();
      },
      async end() {},
      async abort() {},
    },
    retrieve: async () => [],
    transcript: () => [],
    onEvent: (type, payload) => events.push({ type, payload }),
    clock: () => now,
    followUpMs: 200,
    continuationGraceMs: 0,
    firstAudioTimeoutMs: 5000,
    slowQuietMs: 50,
    slowMaxWaitMs: 400,
  });
  await agent.ensure();
  const brief = await buildStandingBrief({ world: fakeWorld(), topic: '复盘', clock: () => now });
  agent.setStandingBrief(brief);
  assert.ok(events.some((e) => e.type === 'briefing.refreshed' && e.payload.objects > 0));
  now += 42000;
  await agent.handleQuestion('Nexus Ontology & Data Grounding 谁负责');
  const rag = events.find((e) => e.type === 'answer.rag_sent');
  assert.equal(rag.payload.briefAgeSec, 42);
  assert.equal(rag.payload.briefUsed, true);
  assert.ok(rts[0].rag[0].some((i) => /陆川/.test(i.content)));
  now += 1800;
  rts[0].emit('sentenceStart', { tts_type: 'external_rag', reply_id: 'r1', text: '陆川负责。' });
  rts[0].emit('audio', Buffer.alloc(480));
  await new Promise((r) => setTimeout(r, 10));
  const first = events.find((e) => e.type === 'answer.first_audio');
  assert.equal(first.payload.firstAudioMs, 1800);
  assert.equal(first.payload.briefAgeSec, 42);
  const state = agent.state();
  assert.deepEqual(state.firstAnswer, { count: 1, lastMs: 1800, p50Ms: 1800, p90Ms: 1800 });
  assert.equal(state.standingBrief.ageSec, 44);
  assert.ok(state.standingBrief.chars > 0);
  agent.setStandingBrief(null);
  assert.equal(agent.state().standingBrief, null);
  await agent.close();
});

test('mid-meeting refresh adds topics and questions from the merged transcript, and keeps earlier topics', async () => {
  const world = fakeWorld(),
    at = Date.parse('2026-10-20T06:10:00Z');
  const e = (who, text, source = 'feishu_native') => ({
    payload: { participantName: who, text, final: true, startMs: at - 2000, endMs: at, source },
  });
  const entries = [
    e('周以宁', '企业经营 Context 建模那条，五类数据现在对齐到哪了？'),
    e('林知远', '好的我们继续往下'),
    e(
      '陆川',
      '[同一时段转录存在差异，不能直接认定任一版本正确] 飞书：本体 0.3 什么时候切过去；火山：本题0.3什么时候切过去',
      'aligned_dual',
    ),
  ];
  const qs = meetingQuestions(entries);
  assert.deepEqual(
    qs.map((q) => q.text),
    ['企业经营 Context 建模那条，五类数据现在对齐到哪了？'],
    'questions only; a disagreed transcript is never taken as a question',
  );
  // Mentions fade with age (half-life 3 min), so the brief is built at the meeting's own time.
  const first = await buildStandingBrief({
    world,
    topic: '复盘',
    entries,
    transcript: entries.map((x) => x.payload.text).join('\n'),
    clock: () => at,
  });
  assert.match(first.text, /本场到目前讨论过（来自会上转录，不是本体）/);
  assert.match(first.text, /聊到：Mission「企业经营 Context 建模与数据供给」/);
  assert.match(first.text, /周以宁 14:10 「企业经营 Context 建模那条/);
  assert.ok(first.text.length <= 2060);
  const later = await buildStandingBrief({
    world,
    topic: '复盘',
    entries: [e('林知远', '下一个议题')],
    transcript: '下一个议题',
    previous: first,
    clock: () => at,
  });
  // Earlier topics stay known, but only recent mentions are listed as 聊到 (no permanent relevance boost).
  assert.ok(later.mentioned.has(id(7)), 'topics named earlier stay');
});

test('a company-wide question gets the unit overview even when it names no object', async () => {
  const brief = await buildStandingBrief({ world: fakeWorld(), topic: '复盘' });
  const lines = selectBriefEntries(brief, '这个月每个能力域的负责人分别是谁？');
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((l) => /^- 能力域|^- 战场/.test(l)));
  assert.ok(lines.some((l) => /DRI 赵文博/.test(l)));
  assert.deepEqual(selectBriefEntries(brief, '今天午饭吃什么'), []);
});

test('spoken names with spaces or other casing still match ontology names', async () => {
  const brief = await buildStandingBrief({ world: fakeWorld(), topic: '复盘' });
  assert.match(
    selectBriefEntries(brief, '现在本体中能看到我们那个 e and o 的进展吗')[0] || '',
    /./,
    'falls back to the overview for a broad question',
  );
  const lines = selectBriefEntries(brief, '现在本体中能看到我们那个 AGENTS 的进展吗？');
  assert.match(lines[0], /能力域「Agents」/, 'unit named in other casing ranks first');
  assert.ok(mentionedObjects(catalog, '我们看一下 A gents 这块').includes(id(1)));
});

test('charts get the full unit and Mission listing from the brief', async () => {
  const { briefSource } = await import('../packages/knowledge/src/standing-brief.mjs');
  const brief = await buildStandingBrief({ world: fakeWorld(), topic: '复盘', budget: 300 });
  const src = briefSource(brief);
  assert.match(src.text, /Mission 共 3 个/);
  for (const t of ['让Nexus参与真实复盘', 'Ontology & Data Grounding', '企业经营 Context 建模'])
    assert.ok(src.text.includes(t), 'listing keeps Missions the short persona copy left out');
  assert.match(src.text, /能力域「E&O」｜DRI 郑书航、周以宁/);
  assert.equal(briefSource(null), null);
});

test('live snapshot snippets are labeled as snapshots, still count as company evidence, and are never called ontology', async () => {
  const snap = {
    id: 's',
    origin: 'world_context',
    classification: 'unconfirmed_snapshot',
    title: 'Nexus Mission 日进展',
    text: 'r31 已部署按键说话。',
  };
  assert.equal(sourceLabel(snap), '快照（负责人记的进展，未确认）');
  assert.equal(fromWorld(snap), true);
  const pack = buildRagPack({ question: 'Nexus 日进展', sources: [snap] });
  assert.ok(pack.some((i) => i.title.startsWith('【快照（负责人记的进展，未确认）】')));
  assert.equal(pack.at(-1).content, '有', 'a snapshot counts as company evidence');
  // The rule not to call a snapshot ontology is in the persona now.
  assert.match(
    readFileSync(new URL('../packages/dialogue/src/persona/fast.md', import.meta.url), 'utf8'),
    /快照是负责人记的进展，未确认：就叫快照，不说成"本体里显示"/,
  );
});

test('a Mission count question is checked against the digest of its own period', () => {
  const digest = {
    id: 'mission-digest:1',
    origin: 'world_context',
    classification: 'object_header',
    title: '2026-10 Mission 清单（公司本体）',
    period: '2026-10',
    complete: true,
    missionRows: [{ title: '本体检索', owner: '林知远', status: '进行中', goal: 'E&O 10 月目标：检索可用' }],
    text: '- 本体检索｜负责人：林知远｜状态：进行中｜服务目标：E&O 10 月目标：检索可用',
  };
  const pack = buildRagPack({ question: 'E&O 有哪些 Mission？', sources: [digest] });
  const facts = pack.find((item) => item.title.endsWith('Mission 核对】'));
  assert.equal(facts.title, '【2026-10 Mission 核对】');
  assert.match(facts.content, /范围：2026-10E&O。共 1 条/);
});
