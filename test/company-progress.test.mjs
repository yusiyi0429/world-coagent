import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStandingBrief } from '@nexus/meeting/standing-brief.mjs';
import { buildRagPack, sourceLabel, fromWorld } from '@nexus/meeting/briefing.mjs';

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
