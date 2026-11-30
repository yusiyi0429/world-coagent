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
