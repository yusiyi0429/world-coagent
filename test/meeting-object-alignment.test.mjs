import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeetingObjectReader } from '../after-meeting/object-association.mjs';
import { generateMinutesDraft } from '../after-meeting/minutes-draft.mjs';
import { reviewSummaries } from '../after-meeting/minutes-semantic-review.mjs';
import { normalizeWorldCandidates } from '../after-meeting/world-candidates.mjs';

const ids = {
  payments: '40000000-0000-4000-8000-000000000001',
  invoices: '40000000-0000-4000-8000-000000000002',
  outside: '40000000-0000-4000-8000-000000000003',
  mission: '40000000-0000-4000-8000-000000000004',
  grantedMission: '40000000-0000-4000-8000-000000000005',
};
const heads = {
  [ids.payments]: { type: 'Task', title: '支付接口联调' },
  [ids.invoices]: { type: 'Task', title: '发票接口联调' },
  [ids.outside]: { type: 'Task', title: '物流接口联调' },
  [ids.mission]: { type: 'Mission', title: '结算体系上线' },
  [ids.grantedMission]: { type: 'Mission', title: '对账体系上线' },
};
const head = (id) => ({
  business: {
    object_id: id,
    object_type: heads[id].type,
    version: 3,
    revision_id: 'revision-' + id.slice(-1),
    title: heads[id].title,
  },
  protocol: { contract_version: 'world/0.3' },
});

async function readCandidates(targetIds, anchors = []) {
  const requested = [];
  const read = createMeetingObjectReader({
    getHead: async (id) => {
      requested.push(id);
      return head(id);
    },
    bindings: async () => anchors,
    targets: async () => targetIds,
  });
  return { ...(await read({ meeting: { id: '1234567890123456' } })), requested };
}

// Runs the real minutes draft (association) and world candidate rules for one verified statement.
async function align({ text, candidates, proposedRef = null }) {
  const turn = {
    id: 'turn-1',
    text,
    speakerId: 'speaker',
    speakerVerified: true,
    timeVerified: true,
    at: '2026-11-01T01:00:00Z',
    scopeVerified: true,
    scope: 'production',
  };
  const meeting = {
    id: '1234567890123456',
    status: 'ended',
    title: '周会',
    startedAt: '2026-11-01T00:00:00Z',
    endedAt: '2026-11-01T02:00:00Z',
    participants: [{ id: 'speaker', attended: true, agent: false, external: false }],
  };
  const source = {
    id: 'doc-one',
    version: 'v1',
    meetingId: meeting.id,
    kind: 'minutes_transcript',
    coverage: 'complete',
    turns: [turn],
  };
  const proposed = proposedRef && candidates.find((c) => c.ref === proposedRef);
  const selector = {
    topics: [
      {
        title: '接口联调',
        items: [
          {
            kind: 'discussion',
            summary: text,
            turnIds: [turn.id],
            ...(proposedRef
              ? {
                  objectRefs: [proposedRef],
                  objectBindings: [
                    { ref: proposedRef, turnId: turn.id, quote: proposed?.title ?? heads[ids.outside].title },
                  ],
                }
              : {}),
            world: { classification: 'fact', target_ref: proposedRef, field_key: 'state/current_state', value: text },
          },
        ],
      },
    ],
  };
  selector.semanticReview = await reviewSummaries({
    meeting,
    sources: [source],
    selector,
    model: 'fixture-reviewer',
    policyHash: 'fixture',
    request: async (packet) => ({
      inputHash: packet.inputHash,
      items: packet.items.map((row) => ({
        itemId: row.itemId,
        verdict: 'supported',
        reason: 'Fixture exact-source review.',
        evidence: [{ turnId: turn.id, quote: text }],
      })),
    }),
  });
  const draft = await generateMinutesDraft({
    meeting,
    sources: [source],
    generate: async () => selector,
    objectCandidates: candidates,
  });
  const [candidate] = normalizeWorldCandidates({
    meeting,
    sources: [source],
    selector,
    topics: draft.topics,
    association: draft.association,
    objectCandidates: candidates,
    redact: (value) => value,
  });
  return { association: draft.association.items[0], candidate };
}

test('the object reader reads granted Tasks without a material anchor and nothing outside the grant', async () => {
  const anchor = {
    objectId: ids.mission,
    sourceId: 'agenda',
    sourceVersion: '1',
    sourceHash: 'hash',
    quote: '结算体系上线 ' + ids.mission,
  };
  const { candidates, review, requested } = await readCandidates([ids.payments, ids.grantedMission], [anchor]);
  assert.deepEqual(
    candidates.map((c) => [c.ref, c.granted === true, c.anchors.length]),
    [
      [ids.payments + '@3', true, 0],
      [ids.mission + '@3', false, 1],
    ],
  );
  assert.deepEqual(candidates.find((c) => c.granted).aliases, ['支付接口联调']);
  assert.deepEqual(review, [{ objectId: ids.grantedMission, code: 'SOURCE_TARGET_NOT_READABLE' }]);
  assert.deepEqual(requested.sort(), [ids.payments, ids.mission, ids.grantedMission].sort());
});

test('a granted Task binds when its title is the only granted title in the statement', async () => {
  const { candidates } = await readCandidates([ids.payments, ids.invoices]);
  const { association, candidate } = await align({
    text: '支付接口联调已经通过了验收。',
    candidates,
    proposedRef: ids.payments + '@3',
  });
  assert.equal(association.status, 'suggested');
  assert.deepEqual(
    association.matches.map((m) => [m.ref, m.quote]),
    [[ids.payments + '@3', '支付接口联调']],
  );
  assert.equal(candidate.status, 'ready');
  assert.equal(candidate.item.target_ref, ids.payments + '@3');
});

test('the title rule binds a granted Task even when the model gives no binding quote', async () => {
  const { candidates } = await readCandidates([ids.payments]);
  const { association } = await align({ text: '支付接口联调已经通过了验收。', candidates });
  assert.deepEqual(
    association.matches.map((m) => m.ref),
    [ids.payments + '@3'],
  );
});

test('two granted Tasks named in one statement stay pending instead of binding the proposed one', async () => {
  const { candidates } = await readCandidates([ids.payments, ids.invoices]);
  const { association, candidate } = await align({
    text: '支付接口联调和发票接口联调都已经通过了验收。',
    candidates,
    proposedRef: ids.payments + '@3',
  });
  assert.equal(association.status, 'awaiting_association');
  assert.deepEqual(association.matches, []);
  assert.deepEqual(
    association.rejected.filter((r) => r.code === 'TARGET_TITLE_AMBIGUOUS').map((r) => r.ref),
    [ids.payments + '@3', ids.invoices + '@3'],
  );
  assert.equal(candidate.status, 'needs_clarification');
  assert.ok(candidate.pending.includes('target_ref') && candidate.pending.includes('target_ambiguous'));
});

test('a Task outside the grant never binds, even when the model names it', async () => {
  const { candidates, requested } = await readCandidates([ids.payments]);
  assert.equal(requested.includes(ids.outside), false);
  const { association, candidate } = await align({
    text: '物流接口联调已经通过了验收。',
    candidates,
    proposedRef: ids.outside + '@3',
  });
  assert.equal(association.status, 'awaiting_association');
  assert.deepEqual(association.rejected, [{ ref: ids.outside + '@3', code: 'RELATION_AMBIGUOUS_OR_UNSUPPORTED' }]);
  assert.equal(candidate.status, 'needs_clarification');
  assert.ok(candidate.pending.includes('target_ref'));
});
