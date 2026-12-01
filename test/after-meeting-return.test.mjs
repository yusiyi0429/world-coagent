import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AfterMeetingQueue, digest } from '../after-meeting/queue.mjs';
import { createAfterMeetingRuntime } from '../after-meeting/runtime-bridge.mjs';
import { reviewSummaries } from '../after-meeting/minutes-semantic-review.mjs';
import { createWorldSourceReturn } from '../after-meeting/world-source-return.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';
import { runStandaloneCli } from '../after-meeting/standalone-worker.mjs';
import { createFactReadback } from '../after-meeting/world-return-runtime.mjs';

const ids = {
  scope: '30000000-0000-4000-8000-012345678901',
  person: '30000000-0000-4000-8000-012345678902',
  selection: '30000000-0000-4000-8000-012345678903',
  import: '30000000-0000-4000-8000-012345678904',
  task: '30000000-0000-4000-8000-012345678905',
};
async function scenario(
  {
    unverified = false,
    important = false,
    tamper = false,
    unknownOnce = false,
    enableWorld = true,
    operation = null,
    readFact = null,
  } = {},
  run,
) {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-worker-integration-')),
    queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  try {
    const tokenFile = join(directory, 'synthetic.token');
    await writeFile(tokenFile, 'synthetic-own-service-secret', { mode: 0o600 });
    const ref = ids.task + '@2',
      needsPerson = important || !!operation,
      quote = operation
        ? '我们决定给接口联调任务办理一项本人动作。'
        : important
          ? '我们决定接口联调任务的验收标准要增加读回。'
          : '接口联调任务已经通过了联调。';
    const turn = {
      id: 'stable-source-turn',
      text: quote,
      speakerId: 'synthetic-human',
      speakerName: 'Synthetic participant',
      speakerVerified: true,
      timeVerified: !unverified,
      at: unverified ? null : '2026-11-01T01:00:00Z',
      scopeVerified: !unverified,
      scope: unverified ? 'unknown' : 'production',
    };
    const meeting = {
      id: '1234567890123456',
      status: 'ended',
      title: '接口联调进展',
      startedAt: '2026-11-01T00:00:00Z',
      endedAt: '2026-11-01T02:00:00Z',
      participants: [{ id: 'synthetic-human', attended: true, agent: false, external: false }],
    };
    const source = {
      id: 'doc-one',
      version: 'v1',
      meetingId: meeting.id,
      kind: 'minutes_transcript',
      coverage: 'complete',
      hash: digest([quote]),
      turns: [turn],
      url: 'https://example.invalid/source',
    };
    const objectCandidates = [
      {
        ref,
        objectId: ids.task,
        businessVersion: 2,
        revisionId: 'synthetic-revision',
        type: 'Task',
        title: '接口联调任务',
        responsible: {
          principals: [{ principal_id: ids.person, principal_type: 'human', display_name: 'Read human' }],
        },
        aliases: ['接口联调任务'],
        anchors: [
          {
            sourceId: 'synthetic-meeting-anchor',
            sourceVersion: '1',
            sourceHash: 'synthetic-hash',
            quote: '接口联调任务 ' + ids.task,
          },
        ],
      },
    ];
    let selectors = 0,
      reviewers = 0,
      posts = 0,
      effects = 0,
      record = null,
      decision = null;
    const select = async () => {
      selectors++;
      const selector = {
        topics: [
          {
            title: '接口联调任务',
            heading: '接口联调',
            items: [
              {
                kind: needsPerson ? 'decision' : 'discussion',
                summary: quote,
                turnIds: [turn.id],
                objectRefs: [ref],
                objectBindings: [{ ref, turnId: turn.id, quote }],
                world: {
                  classification: needsPerson ? 'decision' : 'fact',
                  target_ref: ref,
                  field_key: operation ? null : important ? 'new:definition/outcome' : 'state/current_state',
                  value: quote,
                  ...(operation ? { operation } : {}),
                },
              },
            ],
          },
        ],
      };
      selector.semanticReview = await reviewSummaries({
        meeting,
        sources: [source],
        selector,
        model: 'synthetic-controlled-reviewer',
        policyHash: 'synthetic',
        request: async (packet) => {
          reviewers++;
          assert.equal(packet.items[0].world.target_ref, ref);
          return {
            inputHash: packet.inputHash,
            items: packet.items.map((item) => ({
              itemId: item.itemId,
              verdict: 'supported',
              reason: 'Synthetic exact-source review.',
              evidence: [{ turnId: turn.id, quote }],
            })),
          };
        },
      });
      if (tamper) selector.topics[0].items[0].world.value = 'A different statement after review';
      return selector;
    };
    select.enabled = true;
    select.redact = (text) => text;
    const binding = { scope_id: ids.scope, principal_id: ids.person },
      meta = {
        binding,
        grant: { selection_id: ids.selection, selection_version: 1 },
        selection: { choice: { source: { source_id: 'doc-one' }, version_scope: 'selected_snapshot' } },
        write_available: true,
      };
    const worldReturn = createWorldSourceReturn({
      queue,
      tokenFile,
      binding,
      sourceId: 'doc-one',
      client: createWorldClient({
        origin: 'https://world.test',
        transport: async (url, options) => {
          const path = new URL(url).pathname;
          assert.ok(path.startsWith('/v1/world-service/sources/'));
          if (path.endsWith('/connection')) return Response.json(meta);
          if (path.endsWith('/result'))
            return Response.json({
              import: record,
              source_authorization_current: true,
              decision_verification: decision,
              task_verification: needsPerson ? null : { recorded: true, readback: 'verified' },
            });
          posts++;
          assert.equal(options.headers['If-World-Source-Selection'], ids.selection + '@1');
          const body = JSON.parse(options.body);
          assert.equal(body.increment.items.length, 1);
          assert.equal('turns' in body.increment, false);
          assert.equal(body.increment.items[0].occurred_at, turn.at);
          assert.equal(body.increment.items[0].quote, quote);
          if (operation) assert.deepEqual(body.increment.items[0].operation, operation);
          if (!record) {
            effects++;
            record = {
              import_id: ids.import,
              binding,
              source_item_id: body.increment.items[0].item_id,
              source_version: 'v1',
              version: 7,
              status: needsPerson ? 'task_prepared' : 'completed',
              result: { readback: needsPerson ? 'not_executed' : 'verified' },
            };
          }
          if (unknownOnce) {
            unknownOnce = false;
            throw TypeError('Synthetic response loss after commit');
          }
          return Response.json({ imports: [record] });
        },
      }),
    });
    const runtime = createAfterMeetingRuntime({
      queue,
      sourceAdapter: {
        getMeeting: async () => meeting,
        artifacts: async () => ({ status: 'ready', meeting, source, revision: 'doc-one@v1', objectCandidates }),
      },
      selector: select,
      enableSelection: true,
      publicationEnabled: false,
      allowedMeetingIds: [meeting.id],
      worldReturn: enableWorld ? worldReturn : null,
      readFact,
    });
    runtime.register(meeting.id);
    await runtime.run({ maxPolls: 1 });
    await run({
      queue,
      runtime,
      meeting,
      source,
      decide(value) {
        decision = value;
      },
      get posts() {
        return posts;
      },
      get effects() {
        return effects;
      },
      get selectors() {
        return selectors;
      },
      get reviewers() {
        return reviewers;
      },
    });
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('the actual existing after-meeting phases produce one ordinary bounded import with no Wiki publication', async () =>
  scenario({}, async (c) => {
    const watch = c.runtime.status(c.meeting.id);
    assert.equal(watch.state, 'draft_ready');
    assert.equal(watch.payload.worldReturn.status, 'completed');
    assert.equal(c.posts, 1);
    assert.equal(c.effects, 1);
    assert.equal(c.selectors, 1);
    assert.equal(c.reviewers, 1);
    const job = c.queue.get(watch.payload.jobKey);
    assert.equal(job.payload.worldCandidates[0].status, 'ready');
    assert.equal(job.payload.minutes.draft.externalWrites, false);
    assert.equal(job.payload.minutes.draft.companyFactEligible, false);
    assert.equal('worldCandidates' in job.payload.minutes.draft, false); // Wiki body and publication contract are not repurposed.
    await c.runtime.run({ maxPolls: 1 });
    assert.equal(c.posts, 1);
  }));
test('a completed return is read back with the read identity before the next meeting', async () => {
  const read = [];
  await scenario(
    {
      readFact: async (item) => {
        read.push([item.target_ref, item.value]);
        return true;
      },
    },
    async (c) => {
      const worldReturn = c.runtime.status(c.meeting.id).payload.worldReturn;
      assert.equal(worldReturn.status, 'completed');
      assert.deepEqual(worldReturn.nextMeetingReadback, { status: 'readable' });
      assert.deepEqual(read, [[ids.task + '@2', '接口联调任务已经通过了联调。']]);
    },
  );
});
test('a completed fact the read identity cannot see is not_readable, and no read identity leaves it unverified', async () => {
  await scenario({ readFact: async () => false }, async (c) => {
    const readback = c.runtime.status(c.meeting.id).payload.worldReturn.nextMeetingReadback;
    assert.equal(readback.status, 'not_readable');
  });
  await scenario({}, async (c) => {
    assert.deepEqual(c.runtime.status(c.meeting.id).payload.worldReturn.nextMeetingReadback, {
      status: 'not_verified',
    });
  });
});
test('a personal decision still waiting is not read back as a fact', async () =>
  scenario({ important: true, readFact: async () => assert.fail('nothing completed to read') }, async (c) => {
    const worldReturn = c.runtime.status(c.meeting.id).payload.worldReturn;
    assert.equal(worldReturn.status, 'needs_person');
    assert.deepEqual(worldReturn.nextMeetingReadback, { status: 'not_verified' });
  }));
test('the fact readback finds the value in the snapshot or a recorded event, never a withdrawn one', async () => {
  const value = '接口联调任务已经通过了联调。';
  const visible = async ({ snapshot = [], events = [] }) => {
    const requests = [];
    const world = createWorldClient({
      origin: 'https://world.test',
      token: 'read-token',
      transport: async (url, options) => {
        requests.push([new URL(url).pathname, options.headers.Authorization]);
        if (new URL(url).pathname.endsWith('/events')) return Response.json({ events });
        return Response.json({ business: { object_id: ids.task }, records: { latest_state: { blocks: snapshot } } });
      },
    });
    const seen = await createFactReadback(world)({ target_ref: ids.task + '@2', value });
    assert.deepEqual(requests.sort(), [
      ['/v1/world/objects/' + ids.task, 'Bearer read-token'],
      ['/v1/world/objects/' + ids.task + '/events', 'Bearer read-token'],
    ]);
    return seen;
  };
  assert.equal(await visible({ snapshot: [{ id: 'current_state', text: '旧进展\n\n' + value }] }), true);
  assert.equal(
    await visible({ events: [{ kind: 'event.recorded', content: { text: '{"value":"' + value + '"}' } }] }),
    true,
  );
  assert.equal(
    await visible({
      events: [{ kind: 'event.recorded', content: { text: value }, withdrawn_by: ['event:later'] }],
      snapshot: [{ id: 'current_state', text: '旧进展' }],
    }),
    false,
  );
});
test('each meeting records the four flywheel counts with its status', async () => {
  const counts = (c) => c.runtime.status(c.meeting.id).payload.metrics;
  await scenario({}, async (c) =>
    assert.deepEqual(counts(c), {
      itemsNoted: 1,
      cluesNoted: 0,
      cluesVerified: 0,
      candidatesFormed: 1,
      factsPlaced: 1,
      handedToPerson: 0,
    }),
  );
  await scenario({ important: true }, async (c) =>
    assert.deepEqual(counts(c), {
      itemsNoted: 1,
      cluesNoted: 0,
      cluesVerified: 0,
      candidatesFormed: 1,
      factsPlaced: 0,
      handedToPerson: 1,
    }),
  );
  await scenario({ unverified: true }, async (c) =>
    assert.deepEqual(counts(c), {
      itemsNoted: 1,
      cluesNoted: 0,
      cluesVerified: 0,
      candidatesFormed: 1,
      factsPlaced: 0,
      handedToPerson: 0,
    }),
  );
  await scenario({ enableWorld: false }, async (c) =>
    assert.deepEqual(counts(c), {
      itemsNoted: 1,
      cluesNoted: 0,
      cluesVerified: 0,
      candidatesFormed: 0,
      factsPlaced: 0,
      handedToPerson: 0,
    }),
  );
});
test('a personal decision that later completes moves from handed to a person to placed', async () =>
  scenario({ important: true }, async (c) => {
    c.decide({
      recorded: true,
      readback: 'verified',
      requires_governance_confirmation: false,
      business_state: { pending_change: null },
    });
    const [update] = (await c.runtime.run({ maxPolls: 1 })).filter((row) => row?.metrics);
    const expected = {
      itemsNoted: 1,
      cluesNoted: 0,
      cluesVerified: 0,
      candidatesFormed: 1,
      factsPlaced: 1,
      handedToPerson: 0,
    };
    assert.deepEqual(update.metrics, expected);
    assert.deepEqual(c.runtime.status(c.meeting.id).payload.metrics, expected);
  }));
test('source metadata gaps remain pending while the existing minutes workflow remains usable', async () =>
  scenario({ unverified: true }, async (c) => {
    const watch = c.runtime.status(c.meeting.id);
    assert.equal(watch.state, 'draft_ready');
    assert.equal(watch.payload.worldReturn.status, 'needs_clarification');
    assert.equal(c.posts, 0);
    const candidate = c.queue.get(watch.payload.jobKey).payload.worldCandidates[0];
    assert.ok(candidate.pending.includes('occurred_at') && candidate.pending.includes('business_source_scope'));
    assert.equal(candidate.handler.role, 'maintainer');
  }));
test('the source return is a personal candidate for an important change, not a formal business action', async () =>
  scenario({ important: true }, async (c) => {
    const watch = c.runtime.status(c.meeting.id);
    assert.equal(watch.payload.worldReturn.status, 'needs_person');
    assert.equal(c.posts, 1);
    assert.equal(c.effects, 1);
  }));
test('normal worker ticks refresh a personal decision through governance without resubmitting it', async () =>
  scenario({ important: true }, async (c) => {
    c.decide({
      recorded: true,
      readback: 'verified',
      requires_governance_confirmation: true,
      business_state: { pending_change: { kind: 'plan' } },
    });
    await c.runtime.run({ maxPolls: 1 });
    assert.equal(c.runtime.status(c.meeting.id).payload.worldReturn.status, 'needs_governance');
    c.decide({
      recorded: true,
      readback: 'verified',
      requires_governance_confirmation: false,
      business_state: { pending_change: null },
    });
    await c.runtime.run({ maxPolls: 1 });
    assert.equal(c.runtime.status(c.meeting.id).payload.worldReturn.status, 'completed');
    assert.equal(c.posts, 1);
    assert.equal(c.effects, 1);
    assert.equal(c.selectors, 1);
  }));

test('a waiting personal meeting does not prevent another meeting from returning its facts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-worker-fairness-')),
    queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  const meetings = ['1234567890123456', '1234567890123457'];
  let submitted = 0,
    refreshed = 0;
  try {
    const runtime = createAfterMeetingRuntime({
      queue,
      sourceAdapter: { getMeeting: async () => {}, artifacts: async () => {} },
      allowedMeetingIds: meetings,
      worldReturn: {
        submitCandidate: async (candidate) => ({
          status: ++submitted === 1 ? 'needs_person' : 'completed',
          key: candidate.item.item_id,
          importId: 'synthetic-import',
        }),
        refresh: async (key) => {
          refreshed++;
          return { status: 'needs_person', key, importId: 'synthetic-import' };
        },
      },
    });
    for (const meetingId of meetings) {
      const job = queue.enqueue({ scopeId: 'synthetic-fairness', meetingId, sourceRevision: 'v1' }),
        held = queue.claim({ jobKey: job.key });
      queue.save(held, {
        state: 'ready',
        payload: {
          ...held.payload,
          worldCandidateContract: 'nexus-world-candidates/0.1',
          worldCandidates: [
            {
              status: 'ready',
              meeting_id: meetingId,
              source_id: 'source-' + meetingId,
              source_version: 'v1',
              item: { item_id: 'proposal-' + meetingId, item_version: 'v1' },
            },
          ],
        },
      });
      runtime.register(meetingId);
      queue.db
        .prepare("UPDATE meeting_watches SET state='draft_ready',payload=? WHERE meeting_id=?")
        .run(JSON.stringify({ packet: { source: {} }, jobKey: job.key }), meetingId);
    }
    await runtime.run({ maxPolls: 1 });
    await runtime.run({ maxPolls: 1 });
    assert.equal(runtime.status(meetings[0]).payload.worldReturn.status, 'needs_person');
    assert.equal(runtime.status(meetings[1]).payload.worldReturn.status, 'completed');
    assert.equal(submitted, 2);
    assert.equal(refreshed, 1);
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
});
for (const secondStatus of ['blocked', 'needs_review', 'needs_reconciliation'])
  test('a mixed ' + secondStatus + ' batch still reads its human decision and preserves other recovery', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nexus-worker-partial-')),
      queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
    const meetingId = '1234567890123456';
    let firstSubmits = 0,
      secondSubmits = 0,
      reads = 0;
    try {
      const runtime = createAfterMeetingRuntime({
        queue,
        sourceAdapter: { getMeeting: async () => {}, artifacts: async () => {} },
        allowedMeetingIds: [meetingId],
        worldReturn: {
          submitCandidate: async (candidate) => {
            const first = candidate.item.item_id === 'personal';
            if (first) firstSubmits++;
            else secondSubmits++;
            return {
              status: first ? 'needs_person' : secondSubmits > 1 ? 'completed' : secondStatus,
              key: candidate.item.item_id,
              importId: 'synthetic-import',
            };
          },
          refresh: async (key) => ({
            status:
              ++reads === 1 ? (secondStatus === 'needs_review' ? 'blocked' : 'needs_reconciliation') : 'completed',
            key,
            importId: 'synthetic-import',
          }),
        },
      });
      const job = queue.enqueue({ scopeId: 'synthetic-partial', meetingId, sourceRevision: 'v1' }),
        held = queue.claim({ jobKey: job.key });
      queue.save(held, {
        state: 'ready',
        payload: {
          ...held.payload,
          worldCandidateContract: 'nexus-world-candidates/0.1',
          worldCandidates: ['personal', 'other'].map((id) => ({
            status: 'ready',
            meeting_id: meetingId,
            source_id: 'source-' + id,
            source_version: 'v1',
            item: { item_id: id, item_version: 'v1' },
          })),
        },
      });
      runtime.register(meetingId);
      queue.db
        .prepare("UPDATE meeting_watches SET state='draft_ready',payload=? WHERE meeting_id=?")
        .run(JSON.stringify({ packet: { source: {} }, jobKey: job.key }), meetingId);
      await runtime.run({ maxPolls: 1 });
      await runtime.run({ maxPolls: 1 });
      if (secondStatus === 'needs_review') {
        await runtime.run({ maxPolls: 1 });
        assert.equal(reads, 1); // Authority failures stop until explicit maintenance recovery.
        runtime.resume(meetingId);
      }
      await runtime.run({ maxPolls: 1 });
      const result = runtime.status(meetingId).payload.worldReturn;
      assert.equal(result.results[0].status, 'completed');
      assert.equal(reads, 2);
      assert.equal(firstSubmits, 1);
      assert.equal(result.results[1].status, secondStatus === 'needs_reconciliation' ? 'completed' : secondStatus);
      assert.equal(secondSubmits, secondStatus === 'needs_reconciliation' ? 2 : 1);
    } finally {
      queue.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
test('five failed decision reads stop polling until explicit maintenance resumes the original result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-worker-maintenance-')),
    queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  const meetingId = '1234567890123456';
  let posts = 0,
    reads = 0;
  try {
    const runtime = createAfterMeetingRuntime({
      queue,
      sourceAdapter: { getMeeting: async () => {}, artifacts: async () => {} },
      allowedMeetingIds: [meetingId],
      worldReturn: {
        submitCandidate: async () => {
          posts++;
          return { status: 'needs_person', key: 'personal', importId: 'synthetic-original-import' };
        },
        refresh: async (key) => ({
          status: ++reads > 5 ? 'completed' : 'needs_reconciliation',
          key,
          importId: 'synthetic-original-import',
        }),
      },
    });
    const job = queue.enqueue({ scopeId: 'synthetic-maintenance', meetingId, sourceRevision: 'v1' }),
      held = queue.claim({ jobKey: job.key });
    queue.save(held, {
      state: 'ready',
      payload: {
        ...held.payload,
        worldCandidateContract: 'nexus-world-candidates/0.1',
        worldCandidates: [
          {
            status: 'ready',
            meeting_id: meetingId,
            source_id: 'source',
            source_version: 'v1',
            item: { item_id: 'personal', item_version: 'v1' },
          },
        ],
      },
    });
    runtime.register(meetingId);
    queue.db
      .prepare("UPDATE meeting_watches SET state='draft_ready',payload=? WHERE meeting_id=?")
      .run(JSON.stringify({ packet: { source: {} }, jobKey: job.key }), meetingId);
    for (let i = 0; i < 7; i++) await runtime.run({ maxPolls: 1 });
    assert.equal(reads, 5);
    assert.equal(runtime.status(meetingId).payload.worldReturn.code, 'WORLD_RETURN_MAINTAINER_REQUIRED');
    runtime.resume(meetingId);
    await runtime.run({ maxPolls: 1 });
    assert.equal(reads, 6);
    assert.equal(posts, 1);
    assert.equal(runtime.status(meetingId).payload.worldReturn.status, 'completed');
    assert.equal(runtime.status(meetingId).payload.worldReturn.code, undefined);
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test('changing structured classification content after semantic review stops automatic transfer', async () =>
  scenario({ tamper: true }, async (c) => {
    const watch = c.runtime.status(c.meeting.id);
    assert.equal(watch.payload.worldReturn.status, 'needs_clarification');
    assert.equal(c.posts, 0);
    assert.ok(c.queue.get(watch.payload.jobKey).payload.worldCandidates[0].pending.includes('semantic_review'));
  }));
test('the existing polling flow resumes the same durable source after an unknown response', async () =>
  scenario({ unknownOnce: true }, async (c) => {
    assert.equal(c.runtime.status(c.meeting.id).payload.worldReturn.status, 'needs_reconciliation');
    await c.runtime.run({ maxPolls: 1 });
    assert.equal(c.runtime.status(c.meeting.id).payload.worldReturn.status, 'completed');
    assert.equal(c.posts, 2);
    assert.equal(c.effects, 1);
    assert.equal(c.selectors, 1);
  }));

test('the original minutes-only workflow has no source-service effect when the new mode is disabled', async () =>
  scenario({ enableWorld: false }, async (c) => {
    const watch = c.runtime.status(c.meeting.id);
    assert.equal(watch.state, 'draft_ready');
    assert.equal(watch.payload.worldReturn, undefined);
    assert.equal(c.queue.get(watch.payload.jobKey).payload.worldCandidates, undefined);
    assert.equal(c.posts, 0);
    assert.equal(c.queue.db.prepare('SELECT count(*) AS n FROM effects').get().n, 0);
  }));

test('enabling source return without its explicit selection/configuration fails before reading any provider file', async () => {
  await assert.rejects(
    runStandaloneCli([
      '--queue',
      '/synthetic/not-created.sqlite',
      '--meeting-id',
      '1234567890123456',
      '--enable-world-return',
    ]),
    (e) => e.code === 'STANDALONE_WORLD_RETURN_CONFIG_REQUIRED',
  );
});

for (const operation of [
  { action_type: 'world_assign', principal_id: ids.person },
  { action_type: 'world_confirm_completion' },
])
  test('the actual ready flow retains ' + operation.action_type + ' as a personal proposal', async () =>
    scenario({ operation }, async (c) => {
      assert.equal(c.runtime.status(c.meeting.id).payload.worldReturn.status, 'needs_person');
      assert.equal(c.posts, 1);
    }),
  );
