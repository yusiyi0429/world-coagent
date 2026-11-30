import { digest } from './queue.mjs';
import { evidenceReference } from './feishu-source-adapter.mjs';

const slot = (item) => item.operation?.action_type || item.field_key;
const objectId = (item) => item.target_ref?.split('@')[0];
const pending = (code) => ({
  status: 'needs_clarification',
  pending: [code],
  handler: { role: 'source_authority', notified: false },
});

function sourceRecords(queue, candidate) {
  return queue.db
    .prepare(
      "SELECT receipt FROM effects WHERE key LIKE 'nexus-world-source:%' AND json_extract(receipt,'$.intent.provenance.meeting_id')=? AND json_extract(receipt,'$.intent.provenance.source_id')=?",
    )
    .all(candidate.meeting_id, candidate.source_id)
    .map((row) => JSON.parse(row.receipt));
}

function sameCandidate(candidate, record) {
  const original = record.intent.request.increment.items[0];
  return digest({ ...candidate.item, item_id: original.item_id }) === digest(original);
}

async function resumeOriginal(adapter, record, signal) {
  const matched = record.intent.path.match(/^\/imports\/([^/]+)\/correct$/u);
  return adapter.submit(record.intent.request, {
    signal,
    provenance: record.intent.provenance,
    corrects: matched?.[1],
  });
}

// Only provider/maintainer evidence bound to the current source can link versions; never model similarity.
export async function returnSourceCandidate(queue, adapter, candidate, { signal } = {}) {
  if (candidate.status !== 'ready') return adapter.submitCandidate(candidate, { signal });
  const records = sourceRecords(queue, candidate),
    item = candidate.item;
  const current = records.filter(
    (record) =>
      record.intent.provenance.source_version === candidate.source_version &&
      record.intent.provenance.source_hash === candidate.source_hash &&
      record.intent.provenance.source_turn_id === candidate.source_turn_id &&
      slot(record.intent.request.increment.items[0]) === slot(item) &&
      objectId(record.intent.request.increment.items[0]) === objectId(item),
  );
  const prior = records.filter((record) => record.intent.provenance.source_version !== candidate.source_version);
  const lineage = candidate.lineage;
  if (!prior.length && !lineage) {
    if (current.length === 1)
      return sameCandidate(candidate, current[0])
        ? resumeOriginal(adapter, current[0], signal)
        : pending('source_candidate_changed');
    return adapter.submitCandidate(candidate, { signal });
  }
  if (
    !lineage ||
    typeof lineage.parent_version !== 'string' ||
    typeof lineage.parent_hash !== 'string' ||
    !Array.isArray(lineage.changes)
  )
    return pending('lineage_unknown');
  const parents = prior.filter(
    (record) =>
      record.intent.provenance.source_version === lineage.parent_version &&
      record.intent.provenance.source_hash === lineage.parent_hash,
  );
  if (!parents.length) return pending('lineage_parent_not_known');
  const changes = lineage.changes.filter(
    (change) =>
      change.turn_id === candidate.source_turn_id &&
      change.target_id === objectId(item) &&
      (change.operation || change.field_key) === slot(item),
  );
  if (!changes.length)
    return lineage.complete_diff === true
      ? { status: 'source_unchanged', reference: candidate.source_evidence_ref }
      : pending('lineage_unknown');
  if (changes.length !== 1 || !evidenceReference(changes[0].reference)) return pending('lineage_ambiguous');
  const change = changes[0];
  if (change.new === true && !change.correction_of && !change.import_id) {
    if (current.length === 1) {
      if (!sameCandidate(candidate, current[0]) || current[0].intent.provenance.source_change_ref !== change.reference)
        return pending('source_candidate_changed');
      return resumeOriginal(adapter, current[0], signal);
    }
    return adapter.submitCandidate(
      {
        ...candidate,
        source_change_ref: change.reference,
        lineage_parent_version: lineage.parent_version,
        lineage_parent_hash: lineage.parent_hash,
      },
      { signal },
    );
  }
  const originals = parents.filter((record) => record.intent.provenance.conclusion_id === change.correction_of);
  if (originals.length !== 1) return pending('lineage_original_not_known');
  const original = originals[0],
    oldItem = original.intent.request.increment.items[0];
  if (!original.remoteId || change.import_id !== original.remoteId) return pending('lineage_import_mismatch');
  if (objectId(oldItem) !== objectId(item) || slot(oldItem) !== slot(item)) return pending('lineage_target_mismatch');
  if (current.length) {
    if (
      current.length !== 1 ||
      !sameCandidate(candidate, current[0]) ||
      current[0].intent.path !== '/imports/' + original.remoteId + '/correct' ||
      current[0].intent.request.correction_reference !== change.reference
    )
      return pending('source_candidate_changed');
    return resumeOriginal(adapter, current[0], signal);
  }
  const proof = await adapter.readResult(original.remoteId, { signal });
  if (
    proof.import.source_item_id !== oldItem.item_id ||
    proof.import.source_version !== lineage.parent_version ||
    !Number.isSafeInteger(proof.import.version)
  )
    return pending('lineage_original_mismatch');
  if (proof.source_record?.event?.corrected_by?.length || proof.source_record?.event?.withdrawn_by?.length)
    return pending('lineage_original_superseded');
  return adapter.submitCandidate(
    {
      ...candidate,
      item: { ...item, item_id: oldItem.item_id },
      source_change_ref: change.reference,
      lineage_parent_version: lineage.parent_version,
      lineage_parent_hash: lineage.parent_hash,
    },
    {
      signal,
      correction: { import_id: original.remoteId, expected_version: proof.import.version, reference: change.reference },
    },
  );
}
