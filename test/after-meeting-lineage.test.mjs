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

const ids = {
  scope: '40000000-0000-4000-8000-012345678901',
  person: '40000000-0000-4000-8000-012345678902',
  selection: '40000000-0000-4000-8000-012345678903',
  task: '40000000-0000-4000-8000-012345678904',
  wrong: '40000000-0000-4000-8000-012345678905',
};
async function fixture(run, { loseCorrectionOnce = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-lineage-')),
    queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  try {
    const tokenFile = join(directory, 'synthetic.token');
    await writeFile(tokenFile, 'synthetic-own-service-secret', { mode: 0o600 });
    const meeting = {
      id: '1234567890123456',
      status: 'ended',
      title: '接口联调',
      startedAt: '2026-11-01T00:00:00Z',
      endedAt: '2026-11-01T02:00:00Z',
      participants: [{ id: 'synthetic-human', attended: true }],
    };
    const ref = ids.task + '@1',
      objectCandidates = [
        {
          ref,
          objectId: ids.task,
          businessVersion: 1,
          revisionId: 'revision-one',
          type: 'Task',
          title: '接口联调任务',
          aliases: ['接口联调任务'],
          anchors: [],
        },
      ];
    function packet(version, text, lineage) {
      const sourceHash = digest({ text, version }),
        turn = {
          id: digest(['doc-one', version, 0, text]),
          text,
          speakerId: 'synthetic-human',
          speakerName: 'Synthetic human',
          speakerVerified: true,
          timeVerified: true,
          at: '2026-11-01T01:00:00Z',
          scopeVerified: true,
          scope: 'production',
        };
      const evidence = {
        meetingId: meeting.id,
        sourceId: 'doc-one',
        sourceVersion: version,
        sourceHash,
        reference: 'source-proof:' + version,
        readyAtVerified: true,
        readyAt: '2026-11-01T03:00:00Z',
        ...(lineage ? { lineage } : {}),
      };
      const source = {
        id: 'doc-one',
        version,
        meetingId: meeting.id,
        kind: 'minutes_transcript',
        coverage: 'complete',
        hash: sourceHash,
        turns: [turn],
        readyAt: evidence.readyAt,
        provenance: {
          evidenceHash: digest(evidence),
          statementEvidenceReference: evidence.reference,
          lineage: lineage || null,
        },
      };
      return { status: 'ready', meeting, source, revision: 'doc-one@' + version, objectCandidates, evidence };
    }
    let current = packet('v1', '接口联调任务已经通过联调。'),
      posts = [];
    const imports = new Map();
    const select = async ({ sources }) => {
      const turn = sources[0].turns[0],
        selector = {
          topics: [
            {
              title: '接口联调任务',
              items: [
                {
                  kind: 'discussion',
                  summary: turn.text,
                  turnIds: [turn.id],
                  objectRefs: [ref],
                  objectBindings: [{ ref, turnId: turn.id, quote: turn.text }],
                  world: {
                    classification: 'fact',
                    target_ref: ref,
                    field_key: 'state/current_state',
                    value: turn.text,
                  },
                },
              ],
            },
          ],
        };
      selector.semanticReview = await reviewSummaries({
        meeting,
        sources,
        selector,
        model: 'synthetic-controlled-reviewer',
        request: async (packet) => ({
          inputHash: packet.inputHash,
          items: packet.items.map((item) => ({
            itemId: item.itemId,
            verdict: 'supported',
            reason: 'Synthetic source proof.',
            evidence: [{ turnId: turn.id, quote: turn.text }],
          })),
        }),
      });
      return selector;
    };
    select.enabled = true;
    select.redact = (text) => text;
    const binding = { scope_id: ids.scope, principal_id: ids.person };
    const connection = {
      binding,
      grant: { selection_id: ids.selection, selection_version: 1 },
      selection: {
        choice: {
          source: { source_id: 'doc-one' },
          version_scope: 'authorized_increments',
          history: { start_at: '2026-10-01T00:00:00Z', end_at: null },
        },
      },
      write_available: true,
    };
    const writer = createWorldSourceReturn({
      queue,
      tokenFile,
      binding,
      sourceId: 'doc-one',
      client: createWorldClient({
        origin: 'https://world.test',
        transport: async (url, options) => {
          const path = new URL(url).pathname;
          if (path.endsWith('/connection')) return Response.json(connection);
          if (path.endsWith('/result')) {
            const id = path.split('/').at(-2),
              record = imports.get(id);
            assert.ok(record);
            return Response.json({
              import: record.row,
              source_authorization_current: true,
              source_record: {
                event: {
                  event_id: 'event-' + record.row.source_version,
                  corrected_by: record.correctedBy || [],
                  withdrawn_by: [],
                },
              },
              task_verification: { recorded: true, readback: 'verified' },
            });
          }
          const body = JSON.parse(options.body),
            item = body.increment.items[0];
          posts.push({ path, body });
          const existing = [...imports.values()].find(
            (record) => record.row.source_item_id === item.item_id && record.row.source_version === item.item_version,
          );
          if (existing) return Response.json({ imports: [existing.row] });
          const id = '40000000-0000-4000-8000-' + String(imports.size + 10).padStart(12, '0');
          if (path.endsWith('/correct')) {
            const original = imports.get(path.split('/').at(-2));
            assert.ok(original);
            assert.equal(original.row.source_item_id, item.item_id);
            assert.equal(body.expected_version, original.row.version);
            original.correctedBy = ['event-' + item.item_version];
          }
          const row = {
            import_id: id,
            binding,
            source_item_id: item.item_id,
            source_version: item.item_version,
            version: 8,
            status: 'completed',
            result: { readback: 'verified' },
          };
          imports.set(id, { row });
          if (path.endsWith('/correct') && loseCorrectionOnce) {
            loseCorrectionOnce = false;
            throw TypeError('Synthetic correction response loss after commit');
          }
          return Response.json({ imports: [row] });
        },
      }),
    });
    const sourceAdapter = {
      getMeeting: async () => meeting,
      artifacts: async () => current,
      sourceEvidenceHint: async () => current.evidence,
    };
    const runtime = createAfterMeetingRuntime({
      queue,
      sourceAdapter,
      selector: select,
      enableSelection: true,
      publicationEnabled: false,
      allowedMeetingIds: [meeting.id],
      worldReturn: writer,
    });
    runtime.register(meeting.id);
    await runtime.run({ maxPolls: 1 });
    await run({
      queue,
      runtime,
      meeting,
      posts,
      imports,
      get current() {
        return current;
      },
      advance(mode) {
        const old = current,
          prior = runtime.status(meeting.id).payload.worldReturn.results[0];
        const version = 'v' + (Number(old.source.version.slice(1)) + 1),
          text = version === 'v2' ? '接口联调任务尚未通过联调。' : '接口联调任务经过复测已经通过。';
        current = packet(version, text);
        if (mode !== 'unknown') {
          const lineage = {
            parent_version: old.source.version,
            parent_hash: old.source.hash,
            changes: [
              {
                turn_id: current.source.turns[0].id,
                target_id: ids.task,
                field_key: 'state/current_state',
                correction_of: prior.conclusionId,
                import_id: mode === 'wrong' ? ids.wrong : prior.importId,
                reference: 'source-correction:explicit-provider-' + version,
              },
            ],
          };
          current = packet(version, text, lineage);
        }
      },
    });
  } finally {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('a bound new source version automatically corrects its original import without republishing Wiki', async () =>
  fixture(async (c) => {
    const before = c.runtime.status(c.meeting.id),
      originalJob = before.payload.jobKey,
      originalImport = before.payload.worldReturn.results[0].importId,
      conclusion = before.payload.worldReturn.results[0].conclusionId;
    c.advance('correct');
    await c.runtime.run({ maxPolls: 1 });
    const after = c.runtime.status(c.meeting.id);
    assert.equal(after.payload.worldReturn.status, 'completed');
    assert.equal(c.posts.length, 2);
    assert.ok(c.posts[1].path.endsWith('/imports/' + originalImport + '/correct'));
    assert.equal(c.posts[1].body.increment.items[0].item_id, conclusion);
    assert.equal(c.posts[1].body.increment.items[0].item_version, 'v2');
    assert.equal(c.posts[1].body.increment.items[0].quote, '接口联调任务尚未通过联调。');
    assert.equal(after.payload.packet.source.version, 'v1');
    assert.equal(after.payload.jobKey, originalJob);
    assert.equal(after.state, before.state);
    assert.equal(c.queue.get(originalJob).state, 'ready');
    assert.equal(c.queue.get(after.payload.worldUpdate.jobKey).payload.input.providerSourceRevision, 'doc-one@v2');
    await c.runtime.run({ maxPolls: 1 });
    assert.equal(c.posts.length, 2);
  }));

test('a new version without an explicit stable relationship is pending, never an independent new fact', async () =>
  fixture(async (c) => {
    c.advance('unknown');
    await c.runtime.run({ maxPolls: 1 });
    const result = c.runtime.status(c.meeting.id).payload.worldReturn;
    assert.equal(result.status, 'needs_clarification');
    assert.ok(result.results[0].pending.includes('lineage_unknown'));
    assert.equal(c.posts.length, 1);
  }));

test('a wrong original import is rejected against the durable source/conclusion mapping before any correction', async () =>
  fixture(async (c) => {
    c.advance('wrong');
    await c.runtime.run({ maxPolls: 1 });
    const result = c.runtime.status(c.meeting.id).payload.worldReturn;
    assert.equal(result.status, 'needs_clarification');
    assert.ok(result.results[0].pending.includes('lineage_import_mismatch'));
    assert.equal(c.posts.length, 1);
  }));

test('a correction response loss resumes its original command and retains one stable conclusion across later versions', async () =>
  fixture(
    async (c) => {
      const original = c.runtime.status(c.meeting.id).payload.worldReturn.results[0].conclusionId;
      c.advance('correct');
      await c.runtime.run({ maxPolls: 1 });
      assert.equal(c.runtime.status(c.meeting.id).payload.worldReturn.status, 'needs_reconciliation');
      await c.runtime.run({ maxPolls: 1 });
      assert.equal(c.runtime.status(c.meeting.id).payload.worldReturn.status, 'completed');
      assert.equal(c.imports.size, 2);
      assert.deepEqual(c.posts[1], c.posts[2]);
      c.advance('correct');
      await c.runtime.run({ maxPolls: 1 });
      const latest = c.runtime.status(c.meeting.id).payload.worldReturn.results[0];
      assert.equal(latest.conclusionId, original);
      assert.equal(c.posts.at(-1).body.increment.items[0].item_version, 'v3');
      assert.equal(c.imports.size, 3);
    },
    { loseCorrectionOnce: true },
  ));
