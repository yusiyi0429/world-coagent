import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorldClient } from '../packages/world/src/client.ts';
import { getObject, getObjectEvents } from '../packages/world/src/read.ts';
import { getSourceConnection } from '../packages/world/src/sources.ts';
import { CLUE_EVENT, detectClue } from '../packages/claims/src/meeting-clues.ts';
import { AfterMeetingQueue, digest } from '../after-meeting/queue.mjs';
import { reviewSummaries } from '../after-meeting/minutes-semantic-review.mjs';
import { createWorldSourceReturn } from '../after-meeting/world-source-return.mjs';
import { createFactReadback } from '../after-meeting/world-return-runtime.mjs';
import { createStandaloneWorker, createWorldObjectReader } from '../after-meeting/standalone-worker.mjs';

const origin = (process.env.WORLD_CONTRACT_URL ?? '').trim();
const skip = origin ? false : 'WORLD_CONTRACT_URL is not set';
const tokenFile = (name) => {
  const file = (process.env[name] ?? '').trim();
  assert.ok(file, name + ' must name a token file');
  return file;
};
const MINUTE_MS = 60_000;

function firstTurnSelector({ title }) {
  const select = async ({ meeting, sources, objectCandidates }) => {
    const turn = sources[0].turns[0];
    const target = objectCandidates.find((candidate) => candidate.title === title);
    const item = {
      kind: 'discussion',
      summary: turn.text,
      turnIds: [turn.id],
      world: {
        classification: 'fact',
        target_ref: target?.ref ?? null,
        field_key: 'state/current_state',
        value: turn.text,
      },
    };
    const selector = { topics: [{ title, heading: '任务进展', items: [item] }] };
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
          evidence: [{ turnId: turn.id, quote: turn.text }],
        })),
      }),
    });
    return selector;
  };
  select.enabled = true;
  select.redact = (text) => text;
  return select;
}

test('a statement the minutes did not pick still reaches world through a re-verified in-meeting clue', {
  skip,
}, async (t) => {
  const sourceTokenFile = tokenFile('WORLD_CONTRACT_SOURCE_TOKEN_FILE');
  const read = createWorldClient({
    origin,
    token: (await readFile(tokenFile('WORLD_CONTRACT_READ_TOKEN_FILE'), 'utf8')).trim(),
  });
  const connection = await getSourceConnection(
    createWorldClient({ origin, token: (await readFile(sourceTokenFile, 'utf8')).trim() }),
  );
  const choice = connection.selection.choice;
  const taskId = choice.target_task_ids?.[0];
  assert.ok(taskId, 'the source selection names a target Task');
  const title = (await getObject(read, taskId)).business.title;

  const run = String(Date.now());
  const latestEventMs = Math.max(
    0,
    ...((await getObjectEvents(read, taskId)).events ?? []).map((event) => Date.parse(event.occurred_at) || 0),
  );
  const settleMs = latestEventMs + 5500 - Date.now();
  if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
  const now = Date.now();
  const speakerId = 'flywheel-speaker';
  const turn = (id, text, agoMs) => ({
    id: id + '-' + run,
    text,
    speakerId,
    speakerName: 'Synthetic participant',
    speakerVerified: true,
    timeVerified: true,
    at: new Date(now - agoMs).toISOString(),
    scopeVerified: true,
    scope: 'production',
  });
  const picked = turn('picked', title + '已经完成第一轮联调，记录号' + run + '。', 4000);
  const missed = turn('missed', title + '的回归测试也已经跑完了，记录号' + run + '。', 2000);
  const meeting = {
    id: '778' + run,
    status: 'ended',
    title: '合成周会',
    startedAt: new Date(now - 30 * MINUTE_MS).toISOString(),
    endedAt: new Date(now).toISOString(),
    participants: [{ id: speakerId, attended: true, agent: false, external: false }],
  };
  const transcript = {
    id: choice.source.source_id,
    version: choice.selected_snapshot,
    meetingId: meeting.id,
    kind: 'minutes_transcript',
    coverage: 'complete',
    hash: digest([picked.text, missed.text]),
    turns: [picked, missed],
    url: 'https://example.invalid/flywheel-clues',
  };
  const captionStartMs = Date.parse(missed.at) + 300;
  const clue = detectClue(meeting.id, {
    participantId: speakerId,
    participantName: 'Synthetic participant',
    text: missed.text.replace('回归测试', '回归测式').replace(/[，。]/gu, ''),
    startMs: captionStartMs,
    endMs: captionStartMs + 1500,
  });
  assert.equal(clue?.kind, 'status_change');

  const directory = await mkdtemp(join(tmpdir(), 'nexus-flywheel-clues-'));
  const queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  const eventDb = new DatabaseSync(':memory:');
  t.after(async () => {
    eventDb.close();
    queue.close();
    await rm(directory, { recursive: true, force: true });
  });
  eventDb.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL)');
  const worldReturn = createWorldSourceReturn({
    queue,
    tokenFile: sourceTokenFile,
    binding: connection.binding,
    sourceId: choice.source.source_id,
    client: createWorldClient({ origin }),
  });
  const worker = createStandaloneWorker({
    queue,
    eventDb,
    eventSourceId: 'flywheel-clues-events',
    sourceAdapter: {
      getMeeting: async () => meeting,
      artifacts: async () => ({
        status: 'ready',
        meeting,
        source: transcript,
        revision: transcript.id + '@' + transcript.version,
      }),
    },
    objectReader: createWorldObjectReader({ world: read, worldReturn }),
    selector: firstTurnSelector({ title }),
    enableSelection: true,
    worldReturn,
    readFact: createFactReadback(read),
  });
  const insert = eventDb.prepare('INSERT INTO events (type, payload) VALUES (?, ?)');
  insert.run('meeting.instance_bound', JSON.stringify({ meetingId: meeting.id, meetingNo: '123456789' }));
  insert.run(CLUE_EVENT, JSON.stringify(clue));
  await worker.tick();

  const payload = worker.status(meeting.id).payload;
  const worldResult = payload.worldReturn;
  assert.equal(
    worldResult?.status,
    'completed',
    'world return: ' +
      JSON.stringify({
        status: worldResult?.status,
        results: worldResult?.results?.map((r) => ({
          status: r.status,
          pending: r.pending,
          worldPending: r.result?.import?.pending?.code,
        })),
        candidates: queue.get(payload.jobKey)?.payload.worldCandidates?.map((c) => [c.origin, c.status, c.pending]),
      }),
  );
  assert.equal(queue.get(payload.jobKey).payload.clues[0].status, 'verified');
  assert.deepEqual(payload.metrics, {
    itemsNoted: 2,
    cluesNoted: 1,
    cluesVerified: 1,
    candidatesFormed: 2,
    factsPlaced: 2,
    handedToPerson: 0,
  });
  assert.deepEqual(worldResult.nextMeetingReadback, { status: 'readable' });
  const recorded = ((await getObjectEvents(read, taskId)).events ?? [])
    .filter((event) => event.kind === 'event.recorded')
    .map((event) => String(event.content?.text));
  assert.ok(
    recorded.some((text) => text.includes(missed.text)),
    'the read identity sees the clue statement on the Task',
  );
  assert.equal(
    recorded.some((text) => text.includes(clue.quote)),
    false,
    'the caption text itself is never written',
  );
});
