import test from 'node:test';
import assert from 'node:assert/strict';
import { readOfficialMinutes } from '../after-meeting/official-minutes.mjs';

test('official first draft uses readable topics and claims, dropping Feishu layout markup and boilerplate', async () => {
  const content = [
    '<title>智能纪要</title>',
    '<blockquote><p>参会人：参与者</p></blockquote>',
    '> 智能会议纪要由 AI 生成，可能不准确',
    '# 总结',
    '<whiteboard token="unrelated-board"></whiteboard>',
    '- **项目依赖**',
    '  <grid>',
    '  <column width-ratio="0.640000">',
    '  - **接口方案**：接口预计周五冻结，仍需确认安全条件。',
    '  ![画面](https://example.invalid/only-image)',
    '  </column>',
    '  </grid>',
    '# 待办',
    '- 核对安全条件后再确认交付时间。',
  ].join('\n');
  const result = await readOfficialMinutes({
    meeting: { id: 'meeting' },
    note: { note_doc_token: 'NoteDoc' },
    read: async () => ({ document: { document_id: 'NoteDoc', revision_id: 7, content } }),
  });
  assert.deepEqual(
    result.paragraphs.map(({ section, text }) => ({ section, text })),
    [
      { section: '项目依赖', text: '接口方案：接口预计周五冻结，仍需确认安全条件。' },
      { section: '待办', text: '核对安全条件后再确认交付时间。' },
    ],
  );
});

import { renderMinutesDraftXml } from '../after-meeting/minutes-draft.mjs';

test('official-led minutes group each topic once and keep decisions, tasks and unresolved items distinguishable', () => {
  const item = (kind, summary, turnId) => ({
    kind,
    summary,
    semanticStatus: 'supported',
    evidence: [{ turnId, quote: summary, sourceUrl: 'https://example.invalid/transcript', relativeTime: '00:01:00' }],
  });
  const body = renderMinutesDraftXml({
    title: '交付评审',
    presentationVersion: 'official-first-v1',
    officialReview: {
      source: { url: 'https://example.invalid/official' },
      status: 'official_assisted',
    },
    topics: [
      {
        title: '接口安排',
        items: [
          item('decision', '周五冻结接口。', 'd'),
          item('discussion', '安全条件仍待核对。', 's'),
          item('action', '周四核对安全条件。', 'd'),
          item('open_question', '最终交付日期待定。', 'q'),
        ],
      },
    ],
  });
  assert.equal(body.match(/>接口安排<\/h2>/gu)?.length, 1);
  assert.match(body, />关键结论<\/h1>/u);
  assert.match(body, />待办<\/h1>/u);
  assert.match(body, />未决与待核实<\/h1>/u);
  assert.match(body, /href="https:\/\/example.invalid\/official"/u);
});

import { createFeishuSourceAdapter } from '../after-meeting/feishu-source-adapter.mjs';

test('an ended meeting gives its official summary time to appear before using only the transcript', async () => {
  const meeting = {
    id: '123456789012345678',
    status: 3,
    note_id: 'NoteOne',
    start_time: '1793790000',
    end_time: '1793793600',
  };
  let now = 1793793600000 + 30000;
  let withOfficial = false;
  const note = { note_id: meeting.note_id, note_display_type: 'normal', verbatim_doc_token: 'TranscriptOne' };
  const response = (data) => ({ ok: true, identity: 'user', data });
  const cli = async (args) => {
    if (args.includes('+detail'))
      return response({ note: { ...note, ...(withOfficial ? { note_doc_token: 'OfficialOne' } : {}) } });
    const id = args[args.indexOf('--doc') + 1];
    return response({
      document: {
        document_id: id,
        revision_id: 1,
        content: id === 'OfficialOne' ? '# 总结\n- 冻结时间仍待确认。' : '说话人 1 00:00:01\n冻结时间仍待确认。',
      },
    });
  };
  const adapter = createFeishuSourceAdapter({ cli, clock: () => now });
  assert.deepEqual(await adapter.artifacts(meeting), { status: 'pending', reason: 'OFFICIAL_NOTE_NOT_AVAILABLE' });
  withOfficial = true;
  assert.equal((await adapter.artifacts(meeting)).officialSummary.status, 'ready');
  withOfficial = false;
  now += 120000;
  assert.equal((await adapter.artifacts(meeting)).status, 'ready');
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AfterMeetingQueue } from '../after-meeting/queue.mjs';
import { createAfterMeetingRuntime } from '../after-meeting/runtime-bridge.mjs';

test('expired authorization keeps an ended-meeting watch eligible after the account is reauthorized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'minutes-auth-'));
  const queue = new AfterMeetingQueue(join(dir, 'queue.sqlite'));
  try {
    const meetingId = '123456789012345678';
    let now = 0;
    let expired = true;
    const runtime = createAfterMeetingRuntime({
      queue,
      clock: () => now,
      sourceAdapter: {
        async getMeeting() {
          if (expired) throw Object.assign(new Error('authorization expired'), { code: 'NEXUS_FEISHU_AUTH_REQUIRED' });
          return { id: meetingId, status: 3 };
        },
        async artifacts() {
          return {
            status: 'ready',
            revision: 'test@1',
            meeting: { id: meetingId },
            source: { meetingId, id: 'test', version: '1', hash: 'a'.repeat(64) },
          };
        },
      },
    });
    runtime.register(meetingId);
    for (let i = 0; i < 6; i++) {
      const result = await runtime.pollOnce();
      assert.equal(result.status, 'retry');
      assert.equal(result.code, 'NEXUS_FEISHU_AUTH_REQUIRED');
      now += 60000;
    }
    expired = false;
    assert.equal((await runtime.pollOnce()).status, 'sources_ready_selection_disabled');
  } finally {
    queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

import { runAfterMeetingStep } from '../after-meeting/pipeline.mjs';
import { makeWikiDraftPlan } from '../after-meeting/wiki-draft-plan.mjs';
import { assertOfficialMinutesCoverage, generateMinutesDraft } from '../after-meeting/minutes-draft.mjs';
import { reviewSummaries } from '../after-meeting/minutes-semantic-review.mjs';

test('a publishable draft cannot silently omit a verified official action', async () => {
  const meeting = {
    id: '123456789012345678',
    title: '项目评审',
    status: 3,
    startedAt: '2026-11-04T10:00:00Z',
    endedAt: '2026-11-04T11:00:00Z',
    participants: [{ id: 'ou_fixture', idType: 'open_id', attended: true }],
  };
  const source = {
    id: 'source',
    meetingId: meeting.id,
    version: '1',
    kind: 'minutes_transcript',
    coverage: 'complete',
    turns: [
      { id: 'plan', text: '接口方案还在讨论。' },
      { id: 'task', text: '林舟负责整理验收清单，周五前完成。' },
    ],
  };
  const official = {
    status: 'ready',
    id: 'note',
    version: '1',
    hash: 'fixture',
    meetingId: meeting.id,
    paragraphs: [
      { id: 'official-1', section: '待办', text: '林舟负责整理验收清单。' },
      { id: 'official-2', section: '待办', text: '另有一条待核安排。' },
    ],
  };
  const select = (includeTask) => async () => {
    const items = [{ kind: 'discussion', summary: '接口方案还在讨论。', turnIds: ['plan'] }];
    if (includeTask)
      items.push({
        kind: 'action',
        summary: '林舟负责整理验收清单，周五前完成。',
        turnIds: ['task'],
        officialParagraphIds: ['official-1'],
        ownerQuote: '林舟负责整理验收清单',
        deadlineQuote: '周五前完成',
      });
    const selector = {
      topics: [{ title: '接口方案', items }],
      officialReview: [
        { paragraphId: 'official-1', verdict: 'supported', criticalFieldsChecked: true, turnIds: ['task'] },
        { paragraphId: 'official-2', verdict: 'conflict', criticalFieldsChecked: true, turnIds: ['plan'] },
      ],
    };
    selector.semanticReview = await reviewSummaries({
      meeting,
      sources: [source],
      selector,
      model: 'offline-fixture',
      request: async (packet) => ({
        inputHash: packet.inputHash,
        items: packet.items.map((item) => ({
          itemId: item.itemId,
          verdict: 'supported',
          reason: '合成测试证据',
          evidence: [{ turnId: item.turnIds[0], quote: source.turns.find((t) => t.id === item.turnIds[0]).text }],
        })),
      }),
    });
    return selector;
  };
  const makeDraft = (includeTask) =>
    generateMinutesDraft({
      meeting,
      sources: [source],
      officialSummary: official,
      generate: select(includeTask),
    });
  const plan = (draft) =>
    makeWikiDraftPlan({ meeting, sources: [source], draft, officialSummary: official, sourceRevision: 'source@1' });
  await assert.rejects(plan(await makeDraft(false)), { code: 'MINUTES_OFFICIAL_ACTION_MISSING' });
  const result = await plan(await makeDraft(true));
  assert.match(result.body, /林舟负责整理验收清单/);
  assert.match(result.body, /智能纪要另有 1 条待办未获原稿支持/);
  assert.doesNotMatch(result.body, /另有一条待核安排/);

  const dir = await mkdtemp(join(tmpdir(), 'minutes-coverage-'));
  let now = 100000,
    tries = 0;
  const queue = new AfterMeetingQueue(join(dir, 'queue.sqlite'), { clock: () => now });
  try {
    const job = queue.enqueue({ scopeId: 'fixture', meetingId: meeting.id, sourceRevision: 'source@1' });
    const adapters = {
      meetings: { get: async () => meeting },
      artifacts: { discover: async () => ({ status: 'ready' }), read: async () => [source] },
      summary: { generate: async () => ({ items: [] }) },
      minutes: { officialSummary: official, generate: async () => select(++tries > 1)() },
      world: { map: async () => ({ mappings: [], objects: [] }) },
    };
    const step = () => runAfterMeetingStep(queue, adapters, { clock: () => now, pollMs: 5000, jobKey: job.key });
    for (let phase = 0; phase < 3; phase++) await step();
    assert.equal((await step()).error, 'MINUTES_OFFICIAL_ACTION_MISSING');
    assert.equal(queue.get(job.key).state, 'retry');
    assert.equal(queue.package(job.key).final, null);
    now += 5000;
    assert.equal((await step()).phase, 'plan');
    assert.equal((await step()).state, 'ready');
    assert.match(queue.package(job.key).final.minutes.xml, /林舟负责整理验收清单/);
    assert.equal(tries, 2);
  } finally {
    queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a late official draft replaces the fallback and survives a temporary source outage before delivery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'minutes-late-official-'));
  const queuePath = join(directory, 'queue.sqlite');
  let queue = new AfterMeetingQueue(queuePath);
  try {
    const id = '123456789012345678';
    const meeting = {
      id,
      status: 3,
      title: '合成会',
      startedAt: '2026-11-04T10:00:00Z',
      endedAt: '2026-11-04T11:00:00Z',
      participants: [{ id: 'ou_fixture', idType: 'open_id', attended: true }],
    };
    const text = '交付时间仍在讨论。';
    const source = {
      id: 'doc-one',
      version: '1',
      meetingId: id,
      kind: 'minutes_transcript',
      coverage: 'complete',
      turns: [{ id: 'turn', text }],
      hash: 'synthetic-transcript-hash',
    };
    const officialSummary = {
      status: 'ready',
      meetingId: id,
      id: 'official-note',
      version: '1',
      hash: 'official-hash',
      url: 'https://example.feishu.cn/docx/OfficialNoteFixture',
      paragraphs: [{ id: 'official-1', section: '总结', text }],
    };
    let reads = 0,
      creates = 0,
      body = '',
      selected = [],
      now = 100000,
      officialUnavailable = false;
    const sourceAdapter = {
      getMeeting: async () => meeting,
      artifacts: async () => ({
        status: 'ready',
        revision: 'doc-one@1',
        meeting,
        source,
        officialSummary: officialUnavailable
          ? { status: 'unavailable', reason: 'OFFICIAL_NOTE_TIMEOUT' }
          : ++reads > 1
            ? officialSummary
            : null,
      }),
    };
    const selector = async ({ sources, officialSummary }) => {
      selected.push(officialSummary?.id || null);
      const selector = {
        topics: [{ title: '交付时间', items: [{ kind: 'discussion', summary: text, turnIds: ['turn'] }] }],
      };
      selector.semanticReview = await reviewSummaries({
        meeting,
        sources,
        selector,
        model: 'offline-fixture',
        request: async (packet) => ({
          inputHash: packet.inputHash,
          items: packet.items.map((item) => ({
            itemId: item.itemId,
            verdict: 'supported',
            reason: '合成证据',
            evidence: [{ turnId: 'turn', quote: text }],
          })),
        }),
      });
      return selector;
    };
    const publicationAdapter = {
      inspect: async (parent) => ({ node_token: parent, space_id: 'local' }),
      create: async () => {
        creates++;
        return { remoteId: 'node', nodeToken: 'node', docId: 'doc' };
      },
      verifyNode: async () => true,
      append: async (_receipt, plan) => {
        body = plan.body;
        return { remoteId: 'doc' };
      },
      read: async () => ({ body }),
      matches: (doc, plan) => doc.body === plan.body,
      members: async () => [{ member_type: 'openid', member_id: 'ou_fixture', perm: 'view' }],
    };
    const start = () =>
      createAfterMeetingRuntime({
        queue,
        clock: () => now,
        sourceAdapter,
        selector,
        enableSelection: true,
        publicationEnabled: true,
        publicationAdapter,
        allowedMeetingIds: [id],
      });
    let runtime = start();
    runtime.register(id);
    assert.equal((await runtime.run()).at(-1).status, 'refreshing_official_minutes');
    const originalJob = runtime.status(id).payload.jobKey;
    assert.equal(creates, 0);
    queue.close();
    queue = new AfterMeetingQueue(queuePath);
    runtime = start();
    officialUnavailable = true;
    await runtime.run();
    assert.equal((await runtime.run()).at(-1).status, 'publication_waiting_for_sources');
    assert.equal(runtime.status(id).state, 'publication_incomplete');
    assert.equal(creates, 0);
    officialUnavailable = false;
    await runtime.run();
    assert.equal(creates, 0);
    now += 15000;
    await runtime.run();
    assert.equal(runtime.status(id).state, 'published');
    assert.equal(runtime.status(id).payload.jobKey, originalJob);
    assert.equal(creates, 1);
    assert.deepEqual(selected, [null, 'official-note']);
    assert.match(body, /飞书智能纪要/);
    officialUnavailable = true;
    assert.equal((await runtime.publishReady(id)).status, 'publication_waiting_for_sources');
    assert.equal(runtime.status(id).state, 'published');
    officialUnavailable = false;
    assert.equal((await runtime.publishReady(id)).status, 'published');
    officialSummary.version = '2';
    officialSummary.hash = 'different-official';
    await assert.rejects(runtime.publishReady(id), { code: 'PUBLICATION_SOURCE_CHANGED' });
    assert.equal(creates, 1);
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an incomplete publication does not hold up the next meeting and retries when due', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'minutes-publication-fairness-'));
  let now = 100000;
  const clock = () => now;
  const queue = new AfterMeetingQueue(join(dir, 'queue.sqlite'), { clock });
  t.after(async () => {
    queue.close();
    await rm(dir, { recursive: true, force: true });
  });

  const first = '123456789012345678';
  const second = '123456789012345679';
  const text = '交付日期仍待确认。';
  const sourceAdapter = {
    getMeeting: async (id) => ({
      id,
      status: 3,
      title: '合成会',
      startedAt: '2026-11-04T10:00:00Z',
      endedAt: '2026-11-04T11:00:00Z',
      participants: [{ id: 'ou_fixture', idType: 'open_id', attended: true }],
    }),
    artifacts: async (meeting) => ({
      status: 'ready',
      meeting,
      revision: 'doc@1',
      officialSummary: null,
      source: {
        id: 'doc',
        version: '1',
        meetingId: meeting.id,
        kind: 'minutes_transcript',
        coverage: 'complete',
        turns: [{ id: 'turn', text }],
        hash: 'transcript-' + meeting.id,
      },
    }),
  };
  const selector = async ({ meeting, sources }) => {
    const selected = { topics: [{ title: '交付', items: [{ kind: 'discussion', summary: text, turnIds: ['turn'] }] }] };
    selected.semanticReview = await reviewSummaries({
      meeting,
      sources,
      selector: selected,
      model: 'offline-fixture',
      request: async (packet) => ({
        inputHash: packet.inputHash,
        items: packet.items.map((item) => ({
          itemId: item.itemId,
          verdict: 'supported',
          reason: '合成证据',
          evidence: [{ turnId: 'turn', quote: text }],
        })),
      }),
    });
    return selected;
  };
  const documents = new Map();
  const granted = new Set([second]);
  const grantAttempts = [];
  const publicationAdapter = {
    inspect: async (parent) => ({ node_token: parent, space_id: 'local' }),
    create: async (plan) => ({ remoteId: plan.meetingId, nodeToken: plan.meetingId, docId: plan.meetingId }),
    verifyNode: async () => true,
    append: async (receipt, plan) => {
      documents.set(receipt.docId, plan.body);
      return { remoteId: receipt.docId };
    },
    read: async (receipt) => documents.get(receipt.docId),
    matches: (body, plan) => body === plan.body,
    members: async (receipt) =>
      granted.has(receipt.nodeToken) ? [{ member_type: 'openid', member_id: 'ou_fixture', perm: 'view' }] : [],
    grant: async (receipt, id) => {
      grantAttempts.push(receipt.nodeToken);
      if (grantAttempts.length === 1)
        throw Object.assign(Error('preflight denied'), { executionStatus: 'not_started' });
      granted.add(receipt.nodeToken);
      return { remoteId: receipt.nodeToken + ':' + id };
    },
  };
  const runtime = createAfterMeetingRuntime({
    queue,
    sourceAdapter,
    selector,
    enableSelection: true,
    publicationEnabled: true,
    publicationAdapter,
    allowedMeetingIds: [first, second],
    clock,
    pollMs: 15000,
  });
  runtime.register(first);
  runtime.register(second);
  await runtime.run();
  assert.equal(runtime.status(first).state, 'publication_incomplete');
  await runtime.run();
  assert.equal(runtime.status(second).state, 'published');
  assert.deepEqual(grantAttempts, [first]);

  now += 15000;
  await runtime.run();
  assert.equal(runtime.status(first).state, 'published');
  assert.deepEqual(grantAttempts, [first, first]);
  assert.equal(documents.size, 2);
});

test('an unresolved duplicate of an independently verified official action does not pollute the minutes', async () => {
  const meeting = {
    id: '123456789012345678',
    title: '交付评审',
    status: 3,
    startedAt: '2026-11-04T10:00:00Z',
    endedAt: '2026-11-04T11:00:00Z',
    participants: [{ id: 'ou_fixture', idType: 'open_id', attended: true }],
  };
  const summary = '林舟负责整理验收清单，周五前完成。';
  const source = {
    id: 'transcript',
    version: '1',
    meetingId: meeting.id,
    kind: 'minutes_transcript',
    coverage: 'complete',
    turns: [{ id: 'task', text: summary }],
  };
  const official = {
    status: 'ready',
    id: 'official',
    version: '1',
    hash: 'sample',
    meetingId: meeting.id,
    paragraphs: [{ id: 'official-action', section: '待办', text: summary }],
  };
  const action = {
    kind: 'action',
    summary,
    officialParagraphIds: ['official-action'],
    turnIds: ['task'],
    ownerQuote: '林舟负责整理验收清单',
    deadlineQuote: '周五前完成',
  };
  const draft = await generateMinutesDraft({
    meeting,
    sources: [source],
    officialSummary: official,
    generate: async () => {
      const selector = {
        topics: [{ title: '验收清单', items: [{ ...action }, { ...action }] }],
        officialReview: [
          { paragraphId: 'official-action', verdict: 'supported', criticalFieldsChecked: true, turnIds: ['task'] },
        ],
      };
      selector.semanticReview = await reviewSummaries({
        meeting,
        sources: [source],
        selector,
        model: 'offline-fixture',
        request: async (packet) => ({
          inputHash: packet.inputHash,
          items: packet.items.map((item, index) => ({
            itemId: item.itemId,
            verdict: index ? 'supported' : 'uncertain',
            reason: '合成语义复核',
            evidence: index ? [{ turnId: 'task', quote: summary }] : [],
          })),
        }),
      });
      return selector;
    },
  });
  assert.equal(draft.topics[0].items[0].summary, null);
  assert.doesNotThrow(() => assertOfficialMinutesCoverage(draft));
  const body = renderMinutesDraftXml(draft);
  assert.match(body, /<h1>待办<\/h1>/u);
  assert.equal(body.match(/林舟负责整理验收清单，周五前完成。/gu)?.length, 1);
  assert.doesNotMatch(body, /<h1>未决与待核实<\/h1>/u);
  const plan = await makeWikiDraftPlan({
    meeting,
    sources: [source],
    officialSummary: official,
    draft,
    sourceRevision: 'transcript@1',
  });
  assert.doesNotMatch(plan.body, /<h1>未决与待核实<\/h1>/u);
  assert.equal(plan.body.match(/林舟负责整理验收清单，周五前完成。/gu)?.length, 1);

  const conflicted = structuredClone(draft);
  conflicted.topics[0].items[0].semanticStatus = 'contradicted';
  assert.throws(() => assertOfficialMinutesCoverage(conflicted), { code: 'MINUTES_NO_VERIFIED_CONTENT' });
});
