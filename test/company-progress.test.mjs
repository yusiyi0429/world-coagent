import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStandingBrief, sourceLabel } from '@nexus/knowledge/standing-brief.mjs';
import { buildRagPack, fromWorld } from '@nexus/knowledge/briefing.mjs';

const progress = {
  id: 'company-progress:fixture',
  origin: 'curated_company_progress',
  classification: 'provided_background',
  title: '公司进展说明',
  asOf: '2026-10-31',
  text: '截至2026年10月底。\nAgents 原型已在内部使用，生产级稳定性尚待验证。\n外部客户长期使用价值仍待验证。',
};
const world = {
  async list() {
    return [];
  },
};

test('standing brief retains the complete provided progress and labels its date and provenance', async () => {
  const brief = await buildStandingBrief({ world, topic: 'Agents 生产化进展', companyProgress: progress });
  assert.deepEqual(brief.companyProgress, progress);
  assert.match(brief.text, /人工提供公司进展/);
  assert.match(brief.text, /2026-10-31/);
  assert.match(brief.text, /生产级稳定性尚待验证/);
});

test('fast answer receives provided progress with its provenance only while company access is open', async () => {
  const brief = await buildStandingBrief({ world, companyProgress: progress });
  const pack = buildRagPack({ question: 'Agents 生产级稳定性怎么样？', standingBrief: brief, sources: [progress] });
  assert.ok(pack.some((item) => item.title.includes('人工提供公司进展') && /生产级稳定性尚待验证/.test(item.content)));
  assert.equal(pack.filter((item) => item.title.includes('人工提供公司进展')).length, 1);
  assert.equal(fromWorld(progress), false);
  assert.match(sourceLabel(progress), /人工提供/);
  const closed = buildRagPack({
    question: 'Agents 生产级稳定性怎么样？',
    standingBrief: brief,
    companyAvailable: false,
  });
  assert.equal(JSON.stringify(closed).includes('生产级稳定性尚待验证'), false);
});

const taskId = '3f0c2a64-6d55-4f3a-9c1e-6b7f1d2e8a90';
function companyMaterial(events) {
  return {
    ref: taskId + '@2',
    object_id: taskId,
    version: 2,
    revision_id: 'revision-two',
    object_type: 'Task',
    title: '结算体系联调',
    events,
  };
}
function companySource(material) {
  return {
    id: material.ref + '#company-context/0123456789abcdef',
    objectId: material.object_id,
    objectVersion: material.version,
    revisionId: material.revision_id,
    title: material.title,
    origin: 'world_context',
    contextKind: 'company',
    classification: 'recorded_context',
    text: JSON.stringify(material),
    contentDigest: '0123456789abcdef',
    scopeId: '42fafa6b-8f57-4215-a8e7-f3bd325932cf',
    companyRequest: { question: '结算体系联调' },
  };
}
const recorded = (text, at, extra = {}) => ({
  event_id: 'event-' + at,
  kind: 'event.recorded',
  occurred_at: at,
  readable_text: text,
  content: { text: '{"format":"world-source-evidence/0.1"}' },
  withdrawn_by: [],
  corrected_by: [],
  ...extra,
});

test('a ready world replaces the provided progress with its company context in the standing brief', async () => {
  const source = companySource(
    companyMaterial([
      recorded('事实：结算体系完成第一轮联调', '2026-11-30T08:00:00Z'),
      recorded('事实：结算体系开始联调', '2026-11-20T08:00:00Z'),
    ]),
  );
  const asked = [];
  const ready = {
    ready: true,
    async list() {
      return [];
    },
    async companySources(question) {
      asked.push(question);
      return [source];
    },
  };
  const brief = await buildStandingBrief({ world: ready, topic: '结算体系联调', companyProgress: progress });
  assert.deepEqual(asked, ['结算体系联调']);
  assert.match(brief.text, /本体公司上下文/);
  assert.match(brief.text, /未确认/);
  assert.match(brief.text, /结算体系联调（11-30）：事实：结算体系完成第一轮联调/);
  assert.doesNotMatch(brief.text, /开始联调/);
  assert.doesNotMatch(brief.text, /人工提供公司进展|生产级稳定性尚待验证/);
  assert.equal(brief.companyProgress, null);
  assert.deepEqual(
    brief.companyContext.map((s) => s.id),
    [source.id],
  );
  assert.equal(fromWorld(brief.companyContext[0]), true);
});

test('the company context brief skips withdrawn and corrected records and objects without records', async () => {
  const quiet = companySource({ ...companyMaterial([]), title: '无记录对象' });
  const source = companySource(
    companyMaterial([
      recorded('事实：已撤回的说法', '2026-11-30T09:00:00Z', { withdrawn_by: ['event-x'] }),
      recorded('事实：被更正的说法', '2026-11-30T08:30:00Z', { corrected_by: ['event-y'] }),
      recorded('事实：更正后的说法', '2026-11-30T08:40:00Z'),
    ]),
  );
  const ready = {
    ready: true,
    async list() {
      return [];
    },
    async companySources() {
      return [quiet, source];
    },
  };
  const brief = await buildStandingBrief({ world: ready, topic: '结算' });
  assert.match(brief.text, /更正后的说法/);
  assert.doesNotMatch(brief.text, /已撤回|被更正|无记录对象/);
  assert.deepEqual(
    brief.companyContext.map((s) => s.id),
    [source.id],
  );
});

test('a world without company context leaves the brief without company background instead of the file', async () => {
  const ready = {
    ready: true,
    async list() {
      return [];
    },
    async companySources() {
      throw Object.assign(Error('not found'), { status: 404 });
    },
  };
  const brief = await buildStandingBrief({ world: ready, companyProgress: progress });
  assert.equal(brief.companyProgress, null);
  assert.deepEqual(brief.companyContext, []);
  assert.doesNotMatch(brief.text, /人工提供公司进展|本体公司上下文/);
  const failing = {
    ...ready,
    companySources: async () => Promise.reject(Object.assign(Error('down'), { status: 503 })),
  };
  await assert.rejects(buildStandingBrief({ world: failing, companyProgress: progress }), /down/);
});

test('without a ready world the standing brief keeps the provided progress file', async () => {
  const brief = await buildStandingBrief({ world: { ...world, ready: false }, companyProgress: progress });
  assert.deepEqual(brief.companyProgress, progress);
  assert.equal(brief.companyContext, null);
  assert.match(brief.text, /人工提供公司进展/);
});

test('company context handed to models carries the brief record, not the whole world material', async () => {
  const bulk = 'x'.repeat(30000);
  const source = companySource(
    companyMaterial([
      recorded('事实：结算体系完成第一轮联调', '2026-11-30T08:00:00Z'),
      recorded('早先记录' + bulk, '2026-11-10T08:00:00Z'),
    ]),
  );
  const ready = {
    ready: true,
    async list() {
      return [];
    },
    async companySources() {
      return [source];
    },
  };
  const brief = await buildStandingBrief({ world: ready, topic: '结算体系联调' });
  const [handed] = brief.companyContext;
  assert.ok(handed.text.length < 1000, 'bounded like the provided progress it replaces');
  assert.match(handed.text, /事实：结算体系完成第一轮联调/);
  assert.equal(handed.contentDigest, source.contentDigest, 'revalidation still checks the whole material');
  assert.deepEqual(handed.companyRequest, source.companyRequest);
});
