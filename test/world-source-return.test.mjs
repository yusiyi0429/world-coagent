import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AfterMeetingQueue } from '../after-meeting/queue.mjs';
import { createWorldSourceReturn } from '../after-meeting/world-source-return.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';
import { normalizeWorldCandidates } from '../after-meeting/world-candidates.mjs';
import { returnReadyFacts } from '../after-meeting/world-return-runtime.mjs';

const ids = {
  scope: '20000000-0000-4000-8000-012345678901',
  person: '20000000-0000-4000-8000-012345678902',
  selection: '20000000-0000-4000-8000-012345678903',
  import: '20000000-0000-4000-8000-012345678904',
  task: '20000000-0000-4000-8000-012345678905',
};
const binding = { scope_id: ids.scope, principal_id: ids.person };
const body = () => ({
  selection_version: 1,
  increment: {
    source_id: 'doc-one',
    snapshot_version: 'v1',
    batch_id: 'conclusion-one',
    source_ready_at: '2026-11-01T02:00:00Z',
    items: [
      {
        item_id: 'conclusion-one',
        item_version: 'v1',
        classification: 'fact',
        target_ref: ids.task + '@2',
        field_key: 'state/current_state',
        value: '接口联调通过。',
        quote: '接口联调通过。',
        occurred_at: '2026-11-01T01:00:00Z',
        locator: 'feishu-verbatim:doc-one/turn/one',
        links: [],
      },
    ],
  },
});
function state() {
  const meta = {
    binding,
    grant: { selection_id: ids.selection, selection_version: 1 },
    selection: { choice: { source: { source_id: 'doc-one' }, version_scope: 'selected_snapshot' } },
    write_available: true,
  };
  const row = {
    import_id: ids.import,
    binding,
    source_item_id: 'conclusion-one',
    source_version: 'v1',
    version: 7,
    status: 'completed',
    result: { readback: 'verified' },
  };
  return {
    meta,
    row,
    proof() {
      return {
        import: this.row,
        source_authorization_current: true,
        task_verification:
          this.row.status === 'completed'
            ? { recorded: true, readback: 'verified', receipt: { receipt_id: 'state-receipt' } }
            : null,
      };
    },
  };
}
async function fixture(run) {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-world-return-')),
    tokenFile = join(directory, 'service.token'),
    file = join(directory, 'queue.sqlite');
  await writeFile(tokenFile, 'synthetic-own-service-secret', { mode: 0o600 });
  let queue = new AfterMeetingQueue(file);
  const ctx = {
    tokenFile,
    get queue() {
      return queue;
    },
    writer: (transport) =>
      createWorldSourceReturn({
        queue,
        tokenFile,
        binding,
        sourceId: 'doc-one',
        client: createWorldClient({ origin: 'https://world.test', transport }),
      }),
    restart() {
      queue.close();
      queue = new AfterMeetingQueue(file);
    },
  };
  try {
    await run(ctx);
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('unknown response after commit reuses the durable command and header across restart', async () =>
  fixture(async (ctx) => {
    const remote = state(),
      posts = [];
    let failAfterCommit = true,
      effects = 0;
    const transport = async (url, options) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/connection')) return Response.json(remote.meta);
      if (path.endsWith('/result')) return Response.json(remote.proof());
      posts.push({ body: options.body, selection: options.headers['If-World-Source-Selection'] });
      const durable = ctx.queue.db.prepare('SELECT receipt FROM effects').get();
      assert.ok(durable && JSON.parse(durable.receipt).intent.request.increment.items[0].item_id === 'conclusion-one');
      assert.equal(JSON.parse(durable.receipt).intent.headers['If-World-Source-Selection'], ids.selection + '@1');
      if (effects === 0) effects++;
      if (failAfterCommit) {
        failAfterCommit = false;
        throw TypeError('socket reset');
      }
      return Response.json({ imports: [remote.row] });
    };
    assert.equal((await ctx.writer(transport).submit(body())).status, 'needs_reconciliation');
    ctx.restart();
    assert.equal((await ctx.writer(transport).submit(body())).status, 'completed');
    assert.equal(effects, 1);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0], posts[1]);
    const held = JSON.parse(ctx.queue.db.prepare('SELECT receipt FROM effects').get().receipt);
    assert.equal(held.intent.binding.principal_id, ids.person);
    assert.equal(held.result.task_verification.receipt.receipt_id, 'state-receipt');
    assert.equal(JSON.stringify(held).includes('synthetic-own-service-secret'), false);
  }));

test('known import with a lost readback is read again without a second submit', async () =>
  fixture(async (ctx) => {
    const remote = state();
    let posts = 0,
      reads = 0;
    const transport = async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/connection')) return Response.json(remote.meta);
      if (path.endsWith('/result')) {
        if (++reads === 1) throw TypeError('lost read');
        return Response.json(remote.proof());
      }
      posts++;
      return Response.json({ imports: [remote.row] });
    };
    const first = await ctx.writer(transport).submit(body());
    assert.equal(first.importId, ids.import);
    assert.equal(first.status, 'needs_reconciliation');
    ctx.restart();
    assert.equal((await ctx.writer(transport).submit(body())).status, 'completed');
    assert.equal(posts, 1);
  }));

test('a recorded state with an unfinished workflow is not submitted or retried again', async () =>
  fixture(async (ctx) => {
    const remote = state();
    remote.row.status = 'state_submitting';
    let posts = 0;
    const transport = async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/connection')) return Response.json(remote.meta);
      if (path.endsWith('/result'))
        return Response.json({
          import: remote.row,
          source_authorization_current: true,
          task_verification: { recorded: true, readback: 'verified' },
        });
      posts++;
      return Response.json({ imports: [remote.row] });
    };
    assert.equal((await ctx.writer(transport).submit(body())).status, 'recorded_workflow_pending');
    assert.equal((await ctx.writer(transport).submit(body())).status, 'recorded_workflow_pending');
    assert.equal(posts, 1);
  }));

test('unfinished original stages resume by import version, while a recorded state is only read back', async () =>
  fixture(async (ctx) => {
    const remote = state();
    remote.row.status = 'event_recorded';
    const calls = [];
    const transport = async (url, options) => {
      const path = new URL(url).pathname;
      calls.push({
        path,
        method: options.method,
        body: options.body && JSON.parse(options.body),
        header: options.headers['If-World-Source-Selection'],
      });
      if (path.endsWith('/connection')) return Response.json(remote.meta);
      if (path.endsWith('/result')) return Response.json(remote.proof());
      if (path.endsWith('/retry')) {
        remote.row.status = 'completed';
        return Response.json({ import: remote.row });
      }
      return Response.json({ imports: [remote.row] });
    };
    assert.equal((await ctx.writer(transport).submit(body())).status, 'needs_reconciliation');
    assert.equal((await ctx.writer(transport).submit(body())).status, 'completed');
    const retry = calls.filter((c) => c.path.endsWith('/retry'));
    assert.equal(retry.length, 1);
    assert.deepEqual(retry[0].body, { expected_version: 7 });
    assert.equal(retry[0].header, ids.selection + '@1');
    assert.equal(calls.filter((c) => c.path.endsWith('/imports') && c.method === 'POST').length, 1);
    assert.equal((await ctx.writer(transport).submit(body())).status, 'completed');
    assert.equal(calls.filter((c) => c.path.endsWith('/retry')).length, 1);
  }));

test('changed exact content, company identity or selection cannot manufacture a new retry', async () =>
  fixture(async (ctx) => {
    const remote = state();
    let posts = 0;
    const transport = async (url) => {
      if (new URL(url).pathname.endsWith('/connection')) return Response.json(remote.meta);
      posts++;
      throw TypeError('unknown response');
    };
    await ctx.writer(transport).submit(body());
    const changed = body();
    changed.increment.items[0].value = '不同的结论';
    await assert.rejects(ctx.writer(transport).submit(changed), (e) => e.code === 'EFFECT_KEY_CONFLICT');
    assert.equal(posts, 1);
    remote.meta.binding = { ...binding, principal_id: ids.task };
    assert.equal((await ctx.writer(transport).submit(body())).status, 'blocked');
    assert.equal(posts, 1);
    remote.meta.binding = binding;
    remote.meta.grant.selection_id = ids.task;
    assert.equal((await ctx.writer(transport).submit(body())).status, 'needs_review');
    assert.equal(posts, 1);
  }));

test('correction keeps its original import, item identity, version baseline and source proof', async () =>
  fixture(async (ctx) => {
    const remote = state(),
      request = body();
    request.increment.items[0].item_version = 'v2';
    request.increment.snapshot_version = 'v2';
    request.expected_version = 8;
    request.correction_reference = 'feishu-message:explicit-source-correction';
    remote.row.source_version = 'v2';
    let sent;
    const writer = ctx.writer(async (url, options) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/connection')) return Response.json(remote.meta);
      if (path.endsWith('/result')) return Response.json(remote.proof());
      sent = { path, body: JSON.parse(options.body), header: options.headers['If-World-Source-Selection'] };
      return Response.json({ imports: [remote.row] });
    });
    assert.equal((await writer.correct(ids.task, request)).status, 'completed');
    assert.ok(sent.path.endsWith('/imports/' + ids.task + '/correct'));
    assert.equal(sent.body.expected_version, 8);
    assert.equal(sent.body.increment.items[0].item_id, 'conclusion-one');
    assert.equal(sent.header, ids.selection + '@1');
  }));

test('important changes remain personal candidates and never call a generic or personal write endpoint', async () =>
  fixture(async (ctx) => {
    const remote = state();
    remote.row.status = 'task_prepared';
    const calls = [];
    const writer = ctx.writer(async (url) => {
      const path = new URL(url).pathname;
      calls.push(path);
      return Response.json(
        path.endsWith('/connection')
          ? remote.meta
          : path.endsWith('/result')
            ? remote.proof()
            : { imports: [remote.row] },
      );
    });
    const request = body();
    Object.assign(request.increment.items[0], { classification: 'decision', field_key: 'new:definition/outcome' });
    assert.equal((await writer.submit(request)).status, 'needs_person');
    assert.ok(calls.every((path) => path.startsWith('/v1/world-service/sources/')));
  }));

for (const [businessStatus, readback, requiresGovernance, expected] of [
  ['written_verified', 'verified', false, 'completed'],
  ['written_unconfirmed_state', 'verified', false, 'completed'],
  ['written_with_later_changes', 'verified', false, 'completed'],
  ['written_awaiting_governance', 'verified', true, 'needs_governance'],
  ['committed_unverified', 'mismatch', false, 'needs_reconciliation'],
])
  test('a public decision result is observed without resubmission: ' + businessStatus, async () =>
    fixture(async (ctx) => {
      const remote = state();
      remote.row.status = 'event_recorded';
      let posts = 0,
        decided = false;
      const decision = {
        recorded: true,
        readback,
        status: businessStatus,
        requires_governance_confirmation: requiresGovernance,
        business_state: {
          lifecycle: { status: 'in_progress' },
          pending_change: requiresGovernance ? { kind: 'plan' } : null,
        },
        current_changed: businessStatus === 'written_with_later_changes',
        source_status: 'authorization_changed',
      };
      const transport = async (url) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/connection')) return Response.json(remote.meta);
        if (path.endsWith('/result'))
          return Response.json({ ...remote.proof(), decision_verification: decided ? decision : { recorded: false } });
        posts++;
        return Response.json({ imports: [remote.row] });
      };
      const request = body();
      Object.assign(request.increment.items[0], {
        classification: 'decision',
        operation: { action_type: 'world_assign', principal_id: ids.person },
        field_key: null,
      });
      await ctx.writer(transport).submit(request);
      decided = true;
      ctx.restart();
      const result = await ctx.writer(transport).submit(request);
      assert.equal(result.status, expected);
      assert.equal(posts, 1);
      assert.deepEqual(result.result.decision_verification, decision);
      if (requiresGovernance) assert.deepEqual(result.handler, { role: 'responsible_authority', notified: false });
    }),
  );

function candidateFixture() {
  const turn = {
    id: 'original-turn-one',
    text: '接口联调通过。',
    speakerId: 'human-one',
    speakerVerified: true,
    timeVerified: true,
    at: '2026-11-01T01:00:00Z',
    scopeVerified: true,
    scope: 'production',
  };
  const raw = {
    world: { classification: 'fact', target_ref: ids.task + '@2', field_key: 'state/current_state', value: turn.text },
  };
  const compiled = {
    summary: turn.text,
    semanticStatus: 'supported',
    proposedKind: 'discussion',
    evidence: [{ sourceId: 'doc-one', sourceVersion: 'v1', turnId: turn.id, quote: turn.text }],
  };
  return {
    meeting: { id: '1234567890123456', participants: [{ id: 'human-one', attended: true }] },
    sources: [{ id: 'doc-one', version: 'v1', hash: 'source-hash', turns: [turn] }],
    selector: { topics: [{ items: [raw] }] },
    topics: [{ items: [compiled] }],
    association: { items: [{ topicIndex: 0, itemIndex: 0, matches: [{ ref: ids.task + '@2' }] }] },
    redact: (text) => text,
  };
}
test('explicit supported source candidates retain original evidence instead of inferring facts from minutes labels', () => {
  const fixture = candidateFixture();
  const candidate = normalizeWorldCandidates(fixture)[0];
  assert.equal(candidate.status, 'ready');
  assert.equal(candidate.item.item_version, 'v1');
  assert.equal(candidate.item.quote, '接口联调通过。');
  assert.equal(candidate.item.occurred_at, '2026-11-01T01:00:00Z');
  delete fixture.selector.topics[0].items[0].world.classification;
  const missing = normalizeWorldCandidates(fixture)[0];
  assert.equal(missing.status, 'needs_clarification');
  assert.equal(missing.item.classification, 'unknown');
  fixture.selector.topics[0].items[0].world.classification = 'fact';
  fixture.selector.topics[0].items[0].world.field_key = 'new:definition/outcome';
  assert.ok(normalizeWorldCandidates(fixture)[0].pending.includes('important_field_requires_person'));
});
test('unknown source time, scope and target are specific pending conditions, never invented using processing time', () => {
  const fixture = candidateFixture(),
    turn = fixture.sources[0].turns[0];
  turn.timeVerified = false;
  turn.at = null;
  turn.scopeVerified = false;
  fixture.association.items[0].matches = [];
  const candidate = normalizeWorldCandidates(fixture)[0];
  assert.equal(candidate.status, 'needs_clarification');
  assert.equal(candidate.item.occurred_at, null);
  assert.ok(
    candidate.pending.includes('occurred_at') &&
      candidate.pending.includes('business_source_scope') &&
      candidate.pending.includes('target_ref'),
  );
});

test('the existing ready checkpoint submits only bounded necessary candidates and retains partial outcomes', async () =>
  fixture(async (ctx) => {
    const c = candidateFixture(),
      candidate = normalizeWorldCandidates(c)[0],
      job = ctx.queue.enqueue({ scopeId: 'synthetic', meetingId: c.meeting.id, sourceRevision: 'doc-one@v1' });
    const held = ctx.queue.claim({ jobKey: job.key });
    ctx.queue.save(held, {
      state: 'ready',
      payload: { ...held.payload, worldCandidateContract: 'nexus-world-candidates/0.1', worldCandidates: [candidate] },
    });
    const remote = state();
    remote.row.source_item_id = candidate.item.item_id;
    let sent,
      calls = 0;
    const writer = ctx.writer(async (url, options) => {
      const path = new URL(url).pathname;
      calls++;
      if (path.endsWith('/connection')) return Response.json(remote.meta);
      if (path.endsWith('/result')) return Response.json(remote.proof());
      sent = JSON.parse(options.body);
      return Response.json({ imports: [remote.row] });
    });
    const result = await returnReadyFacts(ctx.queue, writer, job.key);
    assert.equal(result.status, 'completed');
    assert.equal(sent.increment.items[0].quote, candidate.item.quote);
    assert.equal(sent.increment.snapshot_version, 'v1');
    assert.equal('rawDocument' in sent.increment, false);
    assert.equal('turns' in sent.increment, false);
    const pending = normalizeWorldCandidates({ ...c, association: { items: [] } })[0],
      previousCalls = calls;
    const incomplete = await writer.submitCandidate(pending);
    assert.equal(incomplete.status, 'needs_clarification');
    assert.equal(calls, previousCalls);
  }));

test('a necessary quote is not transferred when the existing source redactor identifies private content', () => {
  const fixture = candidateFixture();
  fixture.redact = (text) => text.replace('接口', '[private]');
  const candidate = normalizeWorldCandidates(fixture)[0];
  assert.equal(candidate.status, 'needs_clarification');
  assert.ok(candidate.pending.includes('quote_requires_bounded_excerpt'));
  assert.equal(candidate.handler.notified, false);
});

test('assignment and completion stay decision operations, and an assignee must be an actually read human', () => {
  const fixture = candidateFixture(),
    world = fixture.selector.topics[0].items[0].world;
  Object.assign(world, {
    classification: 'decision',
    field_key: null,
    operation: { action_type: 'world_assign', principal_id: ids.person },
  });
  fixture.objectCandidates = [
    {
      type: 'Task',
      ref: ids.task + '@2',
      responsible: { principals: [{ principal_id: ids.person, principal_type: 'human', display_name: 'Read person' }] },
    },
  ];
  let candidate = normalizeWorldCandidates(fixture)[0];
  assert.equal(candidate.status, 'ready');
  assert.deepEqual(candidate.item.operation, world.operation);
  assert.equal(candidate.item.field_key, null);
  fixture.objectCandidates = [];
  candidate = normalizeWorldCandidates(fixture)[0];
  assert.ok(candidate.pending.includes('assignee_unknown'));
  world.operation = { action_type: 'world_confirm_completion' };
  candidate = normalizeWorldCandidates(fixture)[0];
  assert.equal(candidate.status, 'ready');
  world.classification = 'fact';
  assert.ok(normalizeWorldCandidates(fixture)[0].pending.includes('operation_requires_person_decision'));
});

test('a formal dependency candidate accepts only Task refs actually read by the meeting object reader', () => {
  const fixture = candidateFixture(),
    world = fixture.selector.topics[0].items[0].world,
    dependency = ids.import + '@3';
  Object.assign(world, { classification: 'decision', field_key: 'depends_on', value: [dependency] });
  fixture.objectCandidates = [{ type: 'Task', ref: dependency }];
  const candidate = normalizeWorldCandidates(fixture)[0];
  assert.equal(candidate.status, 'ready');
  assert.deepEqual(candidate.item.value, [dependency]);
  fixture.objectCandidates = [];
  assert.ok(normalizeWorldCandidates(fixture)[0].pending.includes('dependency_refs_unknown'));
});

test('an outside-meeting clock or uncertain audio cannot become an ordinary fact', () => {
  const fixture = candidateFixture();
  fixture.meeting.startedAt = '2026-11-02T00:00:00Z';
  assert.ok(normalizeWorldCandidates(fixture)[0].pending.includes('occurred_at_outside_meeting'));
  fixture.sources[0].turns[0].needsAudioReview = true;
  assert.ok(normalizeWorldCandidates(fixture)[0].pending.includes('source_audio_review'));
});

test('an important date uses the actually read date field and an explicit source date rather than a prose value', () => {
  const fixture = candidateFixture(),
    world = fixture.selector.topics[0].items[0].world,
    quote = '接口联调任务的完成日期改为2026-11-05。';
  fixture.sources[0].turns[0].text = quote;
  fixture.topics[0].items[0].evidence[0].quote = quote;
  fixture.topics[0].items[0].summary = quote;
  Object.assign(world, { classification: 'decision', field_key: 'plan/activity-one/finish_date', value: '2026-11-05' });
  fixture.objectCandidates = [{ ref: ids.task + '@2', type: 'Task', fields: [{ key: world.field_key, kind: 'date' }] }];
  assert.equal(normalizeWorldCandidates(fixture)[0].status, 'ready');
  world.value = '2026-11-06';
  assert.ok(normalizeWorldCandidates(fixture)[0].pending.includes('date_value_unknown'));
});
