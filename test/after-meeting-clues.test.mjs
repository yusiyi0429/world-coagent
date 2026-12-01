import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AfterMeetingQueue, digest } from '../after-meeting/queue.mjs';
import { reviewSummaries } from '../after-meeting/minutes-semantic-review.mjs';
import { createWorldSourceReturn } from '../after-meeting/world-source-return.mjs';
import { createStandaloneWorker } from '../after-meeting/standalone-worker.mjs';
import { createWorldClient } from '../packages/world/src/client.ts';
import { CLUE_EVENT, detectClue } from '../packages/claims/src/meeting-clues.ts';
import { createPostgresAfterMeetingSource } from '../packages/session/src/after-meeting-events.mjs';

const MEETING_ID = '1234567890123456';
const MEETING_NO = '123456789';
const STARTED_MS = Date.parse('2026-11-01T00:00:00Z');
const MINUTE_MS = 60_000;
const SCOPE_ID = '30000000-0000-4000-8000-012345678901';
const PERSON_ID = '30000000-0000-4000-8000-012345678902';
const SELECTION_ID = '30000000-0000-4000-8000-012345678903';
const TASK_REF = '30000000-0000-4000-8000-012345678905@2';

const turn = (id, speakerId, text, minute) => ({
  id,
  text,
  speakerId,
  speakerName: speakerId,
  speakerVerified: true,
  timeVerified: true,
  at: new Date(STARTED_MS + minute * MINUTE_MS).toISOString(),
  scopeVerified: true,
  scope: 'production',
});
const PICKED = turn('turn-picked', 'ou_alice', '接口联调任务已经通过了联调。', 10);
const MISSED = turn('turn-missed', 'ou_bob', '接口联调任务的压测也已经跑完了，结果符合预期。', 12);
const LATER = turn('turn-later', 'ou_bob', '下一个议题我们看预算。', 14);

const caption = (speakerId, text, minute) => ({
  participantId: speakerId,
  participantName: speakerId,
  text,
  startMs: STARTED_MS + minute * MINUTE_MS + 5000,
  endMs: STARTED_MS + minute * MINUTE_MS + 9000,
});

const CLUES = {
  matched: detectClue(MEETING_ID, caption('ou_bob', '接口联调任务的压侧也已经跑完了结果符合预期', 12)),
  captionOnly: detectClue(MEETING_ID, caption('ou_bob', '支付通道已经切换完成了', 12)),
  otherSpeaker: detectClue(MEETING_ID, caption('ou_alice', '接口联调任务的压测也已经跑完了，结果符合预期。', 12)),
  outsideWindow: detectClue(MEETING_ID, caption('ou_bob', '接口联调任务的压测也已经跑完了，结果符合预期。', 50)),
  pickedTurn: detectClue(MEETING_ID, caption('ou_alice', '接口联调任务已经通过联调了', 10)),
};

function fixtureSelector() {
  const select = async ({ meeting, sources }) => {
    const picked = sources[0].turns[0];
    const selector = {
      topics: [
        {
          title: '接口联调任务',
          heading: '接口联调',
          items: [
            {
              kind: 'discussion',
              summary: picked.text,
              turnIds: [picked.id],
              world: {
                classification: 'fact',
                target_ref: TASK_REF,
                field_key: 'state/current_state',
                value: picked.text,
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
      model: 'fixture-reviewer',
      policyHash: 'fixture',
      request: async (packet) => ({
        inputHash: packet.inputHash,
        items: packet.items.map((row) => ({
          itemId: row.itemId,
          verdict: 'supported',
          reason: 'Fixture exact-source review.',
          evidence: [{ turnId: picked.id, quote: picked.text }],
        })),
      }),
    });
    return selector;
  };
  select.enabled = true;
  select.redact = (text) => text;
  return select;
}

function fakeWorld() {
  const posted = [];
  const imports = new Map();
  const binding = { scope_id: SCOPE_ID, principal_id: PERSON_ID };
  const meta = {
    binding,
    grant: { selection_id: SELECTION_ID, selection_version: 1 },
    selection: { choice: { source: { source_id: 'doc-one' }, version_scope: 'selected_snapshot' } },
    write_available: true,
  };
  const transport = async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/connection')) return Response.json(meta);
    if (path.endsWith('/result')) {
      const record = imports.get(path.split('/').at(-2));
      return Response.json({
        import: record,
        source_authorization_current: true,
        task_verification: { recorded: true, readback: 'verified' },
      });
    }
    const item = JSON.parse(options.body).increment.items[0];
    posted.push(item);
    const importId = '30000000-0000-4000-8000-' + String(100000000000 + posted.length);
    const record = {
      import_id: importId,
      binding,
      source_item_id: item.item_id,
      source_version: item.item_version,
      version: 1,
      status: 'completed',
      result: { readback: 'verified' },
    };
    imports.set(importId, record);
    return Response.json({ imports: [record] });
  };
  return { posted, binding, client: createWorldClient({ origin: 'https://world.test', transport }) };
}

async function afterMeeting(clues, check) {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-after-meeting-clues-'));
  const queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  const eventDb = new DatabaseSync(':memory:');
  try {
    eventDb.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL)');
    const tokenFile = join(directory, 'synthetic.token');
    await writeFile(tokenFile, 'synthetic-own-service-secret', { mode: 0o600 });
    const meeting = {
      id: MEETING_ID,
      status: 'ended',
      title: '接口联调进展',
      startedAt: new Date(STARTED_MS).toISOString(),
      endedAt: new Date(STARTED_MS + 30 * MINUTE_MS).toISOString(),
      participants: ['ou_alice', 'ou_bob'].map((id) => ({ id, attended: true, agent: false, external: false })),
    };
    const turns = [PICKED, MISSED, LATER];
    const source = {
      id: 'doc-one',
      version: 'v1',
      meetingId: MEETING_ID,
      kind: 'minutes_transcript',
      coverage: 'complete',
      hash: digest(turns.map((row) => row.text)),
      turns,
      url: 'https://example.invalid/source',
    };
    const objectCandidates = [
      { ref: TASK_REF, type: 'Task', title: '接口联调任务', aliases: ['接口联调任务'], granted: true },
    ];
    const world = fakeWorld();
    const worker = createStandaloneWorker({
      queue,
      eventDb,
      eventSourceId: 'memory-events',
      sourceAdapter: {
        getMeeting: async () => meeting,
        artifacts: async () => ({ status: 'ready', meeting, source, revision: 'doc-one@v1' }),
      },
      objectReader: async () => ({ candidates: objectCandidates }),
      selector: fixtureSelector(),
      enableSelection: true,
      worldReturn: createWorldSourceReturn({
        queue,
        tokenFile,
        binding: world.binding,
        sourceId: 'doc-one',
        client: world.client,
      }),
    });
    const insert = eventDb.prepare('INSERT INTO events (type, payload) VALUES (?, ?)');
    insert.run('meeting.instance_bound', JSON.stringify({ meetingId: MEETING_ID, meetingNo: MEETING_NO }));
    for (const clue of clues) insert.run(CLUE_EVENT, JSON.stringify(clue));
    await worker.tick();
    const watch = worker.status(MEETING_ID);
    await check({ watch, job: queue.get(watch.payload.jobKey), posted: world.posted });
  } finally {
    eventDb.close();
    queue.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('clue fixtures are detected in the meeting as the cases they stand for', () => {
  assert.deepEqual(
    Object.values(CLUES).map((clue) => clue?.kind),
    ['status_change', 'status_change', 'status_change', 'status_change', 'status_change'],
  );
});

test('an unmatched, speaker-mismatched or caption-only clue is recorded unverified and never reaches world', () =>
  afterMeeting([CLUES.captionOnly, CLUES.otherSpeaker, CLUES.outsideWindow], ({ watch, job, posted }) => {
    assert.deepEqual(
      job.payload.clues.map((row) => [row.clue.id, row.status, row.reason]),
      [
        [CLUES.captionOnly.id, 'unverified', 'text_mismatch'],
        [CLUES.otherSpeaker.id, 'unverified', 'speaker_mismatch'],
        [CLUES.outsideWindow.id, 'unverified', 'no_turn_in_window'],
      ],
    );
    assert.deepEqual(
      posted.map((item) => item.quote),
      [PICKED.text],
    );
    assert.equal(job.payload.worldCandidates.length, 1);
    assert.equal(watch.payload.worldReturn.status, 'completed');
    assert.deepEqual(watch.payload.metrics, {
      itemsNoted: 4,
      cluesNoted: 3,
      cluesVerified: 0,
      candidatesFormed: 1,
      factsPlaced: 1,
      handedToPerson: 0,
    });
  }));

test('a clue matched to the formal transcript becomes a ready candidate with the formal turn and quote', () =>
  afterMeeting([CLUES.matched], ({ watch, job, posted }) => {
    assert.equal(job.payload.clues[0].status, 'verified');
    assert.equal(job.payload.clues[0].turnId, MISSED.id);
    const fromClue = job.payload.worldCandidates.find((candidate) => candidate.origin === 'in_meeting');
    assert.equal(fromClue.status, 'ready', JSON.stringify(fromClue.pending));
    assert.deepEqual(fromClue.pending, []);
    assert.equal(fromClue.source_turn_id, MISSED.id);
    assert.equal(fromClue.item.quote, MISSED.text);
    assert.equal(fromClue.item.value, MISSED.text);
    assert.equal(fromClue.item.target_ref, TASK_REF);
    assert.equal(fromClue.item.occurred_at, MISSED.at);
    assert.deepEqual(
      posted.map((item) => item.quote),
      [PICKED.text, MISSED.text],
    );
    assert.equal(
      posted.some((item) => item.quote === CLUES.matched.quote),
      false,
    );
    assert.equal(watch.payload.worldReturn.status, 'completed');
    assert.deepEqual(watch.payload.metrics, {
      itemsNoted: 2,
      cluesNoted: 1,
      cluesVerified: 1,
      candidatesFormed: 2,
      factsPlaced: 2,
      handedToPerson: 0,
    });
  }));

test('a clue on the statement the minutes already picked adds no second import', () =>
  afterMeeting([CLUES.pickedTurn], ({ job, posted }) => {
    assert.equal(job.payload.clues[0].status, 'verified');
    assert.equal(job.payload.worldCandidates.length, 1);
    assert.deepEqual(
      posted.map((item) => item.quote),
      [PICKED.text],
    );
  }));

test('a clue of another meeting or with a broken shape is not read for this meeting', () =>
  afterMeeting(
    [
      { ...CLUES.matched, meetingId: '6543210987654321' },
      { ...CLUES.matched, id: 'clue:broken', startMs: 'soon' },
    ],
    ({ job, posted }) => {
      assert.deepEqual(job.payload.clues, []);
      assert.deepEqual(
        posted.map((item) => item.quote),
        [PICKED.text],
      );
    },
  ));

test('the Postgres event source reads the clue events of one meeting instance', async () => {
  const queries = [];
  class FakePool {
    async query(sql, params) {
      queries.push({ sql, params });
      return { rows: [{ clue: CLUES.matched }] };
    }
  }
  const events = createPostgresAfterMeetingSource({
    connectionString: 'postgres://reader@127.0.0.1/meetings?sslmode=require',
    accountId: 'account-1',
    PoolClass: FakePool,
  });
  assert.deepEqual(await events.clues({ meetingId: MEETING_ID, limit: 500 }), [CLUES.matched]);
  assert.match(queries[0].sql, /e\.type='claim\.clue_noted'/u);
  assert.deepEqual(queries[0].params, ['account-1', MEETING_ID, 500]);
});
