import { getObject, getObjectEvents } from '@nexus/world/read.ts';
import { returnSourceCandidate } from './world-source-lineage.mjs';

export function sourceReturnStatus(results) {
  const statuses = results.map((result) => result.status);
  return (
    [
      'needs_reconciliation',
      'blocked',
      'needs_review',
      'needs_person',
      'needs_governance',
      'needs_clarification',
      'recorded_workflow_pending',
    ].find((status) => statuses.includes(status)) || (results.length ? 'completed' : 'no_business_increment')
  );
}

// Called from the existing after-meeting ready checkpoint; Wiki publication stays separate.
export async function returnReadyFacts(queue, adapter, jobKey, { signal, observedDecisions = [] } = {}) {
  const job = queue.get(jobKey);
  if (job?.state !== 'ready' || job.payload.worldCandidateContract !== 'nexus-world-candidates/0.1')
    return { status: 'needs_clarification', pending: ['world_candidate_contract_not_available'], results: [] };
  const candidates = job.payload.worldCandidates;
  if (!Array.isArray(candidates)) return { status: 'needs_clarification', pending: ['world_candidates'], results: [] };
  const results = [];
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    const observed = observedDecisions.find((result) => result.conclusionId === candidate.item?.item_id);
    if (observed) {
      results.push(observed);
      continue;
    }
    try {
      const result = await returnSourceCandidate(queue, adapter, candidate, { signal });
      results.push({
        ...result,
        conclusionId: result.result?.import?.source_item_id || candidate.item?.item_id || null,
      });
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      results.push({
        status: 'needs_review',
        code: /^[A-Z0-9_]{1,100}$/u.test(error?.code || '') ? error.code : 'WORLD_RETURN_FAILED',
        handler: { role: 'maintainer', notified: false },
      });
    }
  }
  return { status: sourceReturnStatus(results), results };
}

// Reads a returned fact where a meeting reads it: the Task's latest state snapshot and its recorded events.
export function createFactReadback(world) {
  return async ({ target_ref: targetRef, value }, { signal } = {}) => {
    const objectId = targetRef.split('@')[0];
    const [object, history] = await Promise.all([
      getObject(world, objectId, signal),
      getObjectEvents(world, objectId, signal),
    ]);
    const inSnapshot = (object.records?.latest_state?.blocks || []).some((block) =>
      String(block.text ?? block.value?.text ?? '').includes(value),
    );
    const inEvents = (history.events || history.data?.events || []).some(
      (event) =>
        event.kind === 'event.recorded' &&
        !(event.withdrawn_by || []).length &&
        String(event.content?.text ?? '').includes(value),
    );
    return inSnapshot || inEvents;
  };
}

// readable only when every completed fact is visible to the read identity; not_verified without one.
export async function meetingReadback(results, candidates, readFact, { signal } = {}) {
  if (!readFact) return { status: 'not_verified' };
  const facts = results
    .filter((result) => result.status === 'completed')
    .map((result) => candidates.find((candidate) => candidate.item?.item_id === result.conclusionId)?.item)
    .filter((item) => typeof item?.target_ref === 'string' && typeof item.value === 'string');
  if (!facts.length) return { status: 'not_verified' };
  for (const item of facts) {
    let visible = false;
    try {
      visible = await readFact(item, { signal });
    } catch {
      if (signal?.aborted) signal.throwIfAborted();
    }
    if (!visible) return { status: 'not_readable', conclusionId: item.item_id };
  }
  return { status: 'readable' };
}

// The four flywheel counts for one meeting: minutes items noted, world candidates formed, ordinary facts placed in
// world, and items handed to a person.
export function meetingMetrics(job, worldReturn) {
  const results = worldReturn?.results || [];
  return {
    itemsNoted: (job?.payload.minutes?.draft.topics || []).reduce((count, topic) => count + topic.items.length, 0),
    candidatesFormed: (job?.payload.worldCandidates || []).length,
    factsPlaced: results.filter((result) => result.status === 'completed').length,
    handedToPerson: results.filter((result) => ['needs_person', 'needs_governance'].includes(result.status)).length,
  };
}
