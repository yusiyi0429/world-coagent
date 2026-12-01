import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorldClient } from '../packages/world/src/client.ts';
import { getObject, getObjectEvents } from '../packages/world/src/read.ts';
import { getSourceConnection } from '../packages/world/src/sources.ts';
import { WorldReader } from '../packages/session/src/world.mjs';
import { readinessDecision } from '../packages/dialogue/src/fast-readiness.ts';
import { buildStandingBrief } from '../packages/knowledge/src/standing-brief.ts';
import { AfterMeetingQueue, digest } from '../after-meeting/queue.mjs';
import { reviewSummaries } from '../after-meeting/minutes-semantic-review.mjs';
import { createWorldSourceReturn } from '../after-meeting/world-source-return.mjs';
import { createFactReadback } from '../after-meeting/world-return-runtime.mjs';
import { createStandaloneWorker, createWorldObjectReader } from '../after-meeting/standalone-worker.mjs';
import { createLocalApp } from '../apps/local/app.mjs';
import { createMockServices } from '../apps/local/mock-services.mjs';

const origin = (process.env.WORLD_CONTRACT_URL ?? '').trim();
const skip = origin ? false : 'WORLD_CONTRACT_URL is not set';
const tokenFile = (name) => {
  const file = (process.env[name] ?? '').trim();
  assert.ok(file, name + ' must name a token file');
  return file;
};
const MINUTE_MS = 60_000;

async function until(check, timeoutMs, message) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}

function fixtureSelector({ title }) {
  const select = async ({ meeting, sources, objectCandidates }) => {
    const turn = sources[0].turns[0];
    const named = objectCandidates.filter((candidate) => turn.text.includes(candidate.title));
    const target = named.length === 1 ? named[0] : null;
    const item = {
      kind: 'discussion',
      summary: turn.text,
      turnIds: [turn.id],
      ...(target
        ? {
            objectRefs: [target.ref],
            objectBindings: [{ ref: target.ref, turnId: turn.id, quote: target.title }],
          }
        : {}),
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

test('a meeting statement about a granted Task returns to world and answers a later question', { skip }, async (t) => {
  const sourceTokenFile = tokenFile('WORLD_CONTRACT_SOURCE_TOKEN_FILE');
  const read = createWorldClient({
    origin,
    token: (await readFile(tokenFile('WORLD_CONTRACT_READ_TOKEN_FILE'), 'utf8')).trim(),
  });
  const source = createWorldClient({ origin, token: (await readFile(sourceTokenFile, 'utf8')).trim() });
  const connection = await getSourceConnection(source);
  const choice = connection.selection.choice;
  const taskId = choice.target_task_ids?.[0];
  assert.ok(taskId, 'the source selection names a target Task');
  const title = (await getObject(read, taskId)).business.title;

  const run = String(Date.now());
  const latestEventMs = Math.max(
    0,
    ...((await getObjectEvents(read, taskId)).events ?? []).map((event) => Date.parse(event.occurred_at) || 0),
  );
  const settleMs = latestEventMs + 1500 - Date.now();
  if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
  const now = Date.now();
  const statement = title + '已经完成第一轮联调，记录号' + run + '。';
  const turn = {
    id: 'flywheel-turn-' + run,
    text: statement,
    speakerId: 'flywheel-speaker',
    speakerName: 'Synthetic participant',
    speakerVerified: true,
    timeVerified: true,
    at: new Date(now - 1000).toISOString(),
    scopeVerified: true,
    scope: 'production',
  };
  const meeting = {
    id: '777' + run,
    status: 'ended',
    title: '合成周会',
    startedAt: new Date(now - 30 * MINUTE_MS).toISOString(),
    endedAt: new Date(now).toISOString(),
    participants: [{ id: turn.speakerId, attended: true, agent: false, external: false }],
  };
  const transcript = {
    id: choice.source.source_id,
    version: choice.selected_snapshot,
    meetingId: meeting.id,
    kind: 'minutes_transcript',
    coverage: 'complete',
    hash: digest([statement]),
    turns: [turn],
    url: 'https://example.invalid/flywheel',
  };

  const directory = await mkdtemp(join(tmpdir(), 'nexus-flywheel-'));
  const queue = new AfterMeetingQueue(join(directory, 'queue.sqlite'));
  t.after(async () => {
    queue.close();
    await rm(directory, { recursive: true, force: true });
  });
  const worldReturn = createWorldSourceReturn({
    queue,
    tokenFile: sourceTokenFile,
    binding: connection.binding,
    sourceId: choice.source.source_id,
    client: createWorldClient({ origin }),
  });
  const worker = createStandaloneWorker({
    queue,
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
    selector: fixtureSelector({ title }),
    enableSelection: true,
    worldReturn,
    readFact: createFactReadback(read),
  });
  worker.register(meeting.id);
  await worker.tick();

  const worldResult = worker.status(meeting.id).payload.worldReturn;
  assert.equal(
    worldResult?.status,
    'completed',
    'world return: ' +
      JSON.stringify({
        status: worldResult?.status,
        pending: worldResult?.results?.[0]?.pending,
        worldPending: worldResult?.results?.[0]?.result?.import?.pending?.code,
      }),
  );
  const proof = worldResult.results[0].result;
  assert.equal(proof.import.status, 'completed');
  assert.equal(proof.task_verification?.readback, 'verified');
  assert.deepEqual(worldResult.nextMeetingReadback, { status: 'readable' });
  assert.deepEqual(worker.status(meeting.id).payload.metrics, {
    itemsNoted: 1,
    cluesNoted: 0,
    cluesVerified: 0,
    candidatesFormed: 1,
    factsPlaced: 1,
    handedToPerson: 0,
  });

  const events = (await getObjectEvents(read, taskId)).events ?? [];
  assert.ok(
    events.some((event) => event.kind === 'event.recorded' && String(event.content?.text).includes(statement)),
    'the read identity sees the new fact on the Task',
  );

  const reader = new WorldReader({ client: read, includeContext: true });
  const brief = await buildStandingBrief({ world: reader, topic: title + '最新进展如何？' });
  assert.ok(
    brief.text.includes(statement),
    'next meeting brief: ' + JSON.stringify({ companyContext: brief.companyContext?.map((s) => s.objectId) }),
  );
  assert.ok(brief.companyContext.some((s) => s.objectId === taskId && s.text.includes(statement)));
  assert.equal(await reader.revalidate(brief.companyContext), true);
  const retrieved = [];
  const services = {
    ...createMockServices(),
    retrieve: async (question, options) => {
      const sources = await reader.search(question, options);
      retrieved.push(...sources);
      return sources;
    },
    fastReadiness: async ({ sources }) => {
      const carrier = sources.find((candidate) => String(candidate.text ?? '').includes(statement));
      if (!carrier) return { action: 'think', reason: 'fixture_no_source_carries_the_fact' };
      return readinessDecision(
        JSON.stringify({
          action: 'answer',
          confidence: 1,
          answer: statement,
          evidence: [{ id: carrier.id, quote: statement }],
        }),
        sources,
      );
    },
  };
  const app = createLocalApp({ config: {}, mode: 'mock', services });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const asked = await fetch(base + '/api/question', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: title + '最新进展如何？' }),
  });
  assert.equal(asked.status, 202);
  const readiness = await until(
    async () => {
      const state = await (await fetch(base + '/api/state')).json();
      return state.events.find((event) => event.type === 'answer.readiness')?.payload;
    },
    20_000,
    'the bench recorded no readiness decision',
  );
  assert.equal(
    readiness.action,
    'answer',
    'bench answer: ' +
      JSON.stringify({
        reason: readiness.reason,
        retrievedObjects: [...new Set(retrieved.map((s) => s.objectId ?? s.id))],
        taskRetrieved: retrieved.some((s) => s.objectId === taskId),
      }),
  );
  assert.ok(readiness.evidenceIds.length);
  for (const id of readiness.evidenceIds) {
    const cited = retrieved.find((s) => s.id === id);
    assert.equal(cited?.objectId, taskId);
    assert.ok(cited.text.includes(statement));
  }
});
