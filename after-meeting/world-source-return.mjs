import { readFile } from 'node:fs/promises';
import { createWorldClient } from '@nexus/world/client.ts';
import {
  getImportResult,
  getSourceConnection,
  importPath,
  postImport,
  retryImport,
  SELECTION_HEADER,
  selectionOf,
} from '@nexus/world/sources.ts';
import { digest } from './queue.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,199}$/u;
const fail = (code, status) => Object.assign(Error(code), { code, ...(status ? { status } : {}) });
const keyFor = (body, corrects) =>
  'nexus-world-source:' +
  digest([
    body.increment.source_id,
    body.increment.items[0].item_id,
    body.increment.items[0].item_version,
    corrects || null,
  ]);

// Reuses the after-meeting queue's durable effects. No general action or personal credential path.
export function createWorldSourceReturn({ queue, tokenFile, binding, sourceId, client } = {}) {
  if (
    !client?.origin ||
    !queue?.reserveEffect ||
    !queue?.settleEffect ||
    !queue?.effect ||
    !tokenFile ||
    !uuid.test(binding?.scope_id || '') ||
    !uuid.test(binding?.principal_id || '') ||
    !identifier.test(sourceId || '')
  )
    throw fail('WORLD_RETURN_CONFIG_INVALID');
  binding = structuredClone(binding);
  async function connect(signal) {
    const session = createWorldClient({ ...client, token: (await readFile(tokenFile, 'utf8')).trim() }),
      meta = await getSourceConnection(session, signal);
    if (
      meta.binding?.scope_id !== binding.scope_id ||
      meta.binding?.principal_id !== binding.principal_id ||
      !uuid.test(meta.grant?.selection_id || '') ||
      !Number.isSafeInteger(meta.grant?.selection_version) ||
      !meta.selection?.choice
    )
      throw fail('WORLD_RETURN_BINDING_MISMATCH');
    return { session, meta };
  }
  function checkImport(row, intent) {
    const item = intent.request.increment.items[0];
    if (
      !uuid.test(row?.import_id || '') ||
      row.binding?.scope_id !== binding.scope_id ||
      row.binding?.principal_id !== binding.principal_id ||
      row.source_item_id !== item.item_id ||
      row.source_version !== item.item_version
    )
      throw fail('WORLD_RETURN_IMPORT_MISMATCH');
    return row;
  }
  function outcome(proof) {
    const decision = proof.decision_verification;
    if (decision?.recorded) {
      if (decision.readback !== 'verified') return 'needs_reconciliation';
      return decision.requires_governance_confirmation ? 'needs_governance' : 'completed';
    }
    const row = proof.import,
      verified = proof.task_verification || proof.fact_verification;
    if (
      row.status === 'completed' &&
      ['verified', 'verified_but_superseded'].includes(verified?.readback || row.result?.readback)
    )
      return 'completed';
    if (verified?.recorded && ['verified', 'verified_but_superseded'].includes(verified.readback))
      return 'recorded_workflow_pending';
    if (row.status === 'task_prepared') return 'needs_person';
    if (row.status === 'pending') return 'needs_clarification';
    if (row.status === 'blocked') return row.retryable ? 'needs_reconciliation' : 'blocked';
    return 'needs_reconciliation';
  }
  async function observe(session, held, { signal } = {}) {
    const proof = await getImportResult(session, held.remoteId, signal);
    checkImport(proof.import, held.intent);
    const status = outcome(proof),
      receipt = { ...held, status, result: proof };
    queue.settleEffect(
      held.key,
      held.requestHash,
      status === 'needs_reconciliation' ? 'uncertain' : 'verified',
      receipt,
    );
    return {
      status,
      key: held.key,
      importId: held.remoteId,
      result: proof,
      handler:
        status === 'needs_governance'
          ? { role: 'responsible_authority', notified: false }
          : proof.import.handler ||
            (status === 'recorded_workflow_pending' ? { role: 'maintainer', notified: false } : null),
    };
  }
  async function resume(session, meta, held, { signal } = {}) {
    const observed = await observe(session, held, { signal }),
      proof = observed.result;
    if (
      observed.status !== 'needs_reconciliation' ||
      proof.task_verification?.recorded ||
      proof.decision_verification?.recorded
    )
      return observed;
    const row = proof.import,
      resumable =
        ['received', 'event_prepared', 'event_recorded', 'state_submitting'].includes(row.status) ||
        (row.status === 'blocked' && row.retryable);
    if (!resumable) return observed;
    if (
      !meta.write_available ||
      !proof.source_authorization_current ||
      held.intent.headers[SELECTION_HEADER] !== selectionOf(meta.grant)
    )
      throw fail('WORLD_RETURN_AUTHORIZATION_CHANGED', 403);
    const retry = { import_id: held.remoteId, expected_version: row.version };
    held = { ...held, retry };
    queue.settleEffect(held.key, held.requestHash, 'uncertain', held);
    await retryImport(session, {
      importId: retry.import_id,
      expectedVersion: retry.expected_version,
      selection: held.intent.headers[SELECTION_HEADER],
      signal,
    });
    return observe(session, held, { signal });
  }
  function diagnostic(error) {
    const code = /^[A-Z0-9_]{1,100}$/u.test(error?.code || '') ? error.code : 'WORLD_RETURN_FAILED';
    const status =
      error.status === 401 ||
      error.status === 403 ||
      code === 'WORLD_RETURN_BINDING_MISMATCH' ||
      code === 'WORLD_CREDENTIAL_MISSING'
        ? 'blocked'
        : error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)
          ? 'needs_review'
          : 'needs_reconciliation';
    return { status, code, handler: { role: 'maintainer', notified: false } };
  }
  async function submit(body, { signal, corrects, provenance = null } = {}) {
    const items = body?.increment?.items;
    if (
      !Array.isArray(items) ||
      items.length !== 1 ||
      body.increment.source_id !== sourceId ||
      !identifier.test(items[0]?.item_id || '') ||
      !identifier.test(items[0]?.item_version || '') ||
      !Number.isSafeInteger(body.selection_version) ||
      body.selection_version < 1 ||
      (corrects && !uuid.test(corrects))
    )
      throw fail('WORLD_RETURN_REQUEST_INVALID');
    const path = importPath(corrects),
      key = keyFor(body, corrects);
    let credentials,
      headers = queue.effect(key)?.receipt?.intent?.headers;
    if (!headers) {
      try {
        credentials = await connect(signal);
        headers = { [SELECTION_HEADER]: selectionOf(credentials.meta.grant) };
      } catch (error) {
        return { ...diagnostic(error), key, importId: null };
      }
    }
    const intent = { binding, sourceId, path, request: structuredClone(body), headers, provenance };
    const reservation = queue.reserveEffect(key, intent);
    let held = reservation.receipt || { key, requestHash: reservation.request_hash, intent, status: 'prepared' };
    // The exact command, company/person binding and selection baseline are durable before POST.
    queue.settleEffect(key, reservation.request_hash, 'uncertain', held);
    try {
      const { session, meta } = credentials || (await connect(signal));
      if (held.remoteId) return await resume(session, meta, held, { signal });
      if (
        !meta.write_available ||
        meta.selection.choice.source?.source_id !== sourceId ||
        meta.grant.selection_version !== held.intent.request.selection_version
      )
        throw fail('WORLD_RETURN_AUTHORIZATION_CHANGED', 403);
      const selection = selectionOf(meta.grant);
      if (held.intent.headers[SELECTION_HEADER] !== selection) throw fail('WORLD_RETURN_SELECTION_CHANGED', 409);
      const response = await postImport(session, {
        path: held.intent.path,
        body: held.intent.request,
        selection,
        signal,
      });
      if (!Array.isArray(response.imports) || response.imports.length !== 1)
        throw fail('WORLD_RETURN_RESPONSE_INVALID');
      const imported = checkImport(response.imports[0], held.intent);
      held = { ...held, remoteId: imported.import_id, status: 'received', submission: response };
      queue.settleEffect(key, reservation.request_hash, 'uncertain', held);
      return await observe(session, held, { signal });
    } catch (error) {
      const { code, status, handler } = diagnostic(error);
      queue.settleEffect(key, reservation.request_hash, 'uncertain', {
        ...held,
        status,
        handler,
        error: { code, status: error.status || null },
      });
      return { status, key, importId: held.remoteId || null, code, handler };
    }
  }
  return {
    submit,
    async refresh(key, { signal } = {}) {
      const held = queue.effect(key)?.receipt;
      if (
        !held?.remoteId ||
        held.intent?.binding?.scope_id !== binding.scope_id ||
        held.intent?.binding?.principal_id !== binding.principal_id
      )
        throw fail('WORLD_RETURN_IMPORT_MISMATCH');
      try {
        const { session } = await connect(signal);
        return await observe(session, held, { signal });
      } catch (error) {
        return { ...diagnostic(error), key, importId: held.remoteId };
      }
    },
    correct: (importId, body, options = {}) => submit(body, { ...options, corrects: importId }),
    async connection({ signal } = {}) {
      return (await connect(signal)).meta;
    },
    async targetTaskIds({ signal } = {}) {
      const ids = (await connect(signal)).meta.selection.choice.target_task_ids;
      return Array.isArray(ids) ? ids.filter((id) => uuid.test(id)) : [];
    },
    async readResult(importId, { signal } = {}) {
      if (!uuid.test(importId || '')) throw fail('WORLD_RETURN_IMPORT_MISMATCH');
      const { session } = await connect(signal),
        proof = await getImportResult(session, importId, signal);
      if (
        proof.import?.import_id !== importId ||
        proof.import.binding?.scope_id !== binding.scope_id ||
        proof.import.binding?.principal_id !== binding.principal_id
      )
        throw fail('WORLD_RETURN_IMPORT_MISMATCH');
      return proof;
    },
    async submitCandidate(candidate, { signal, correction } = {}) {
      if (candidate?.status !== 'ready')
        return {
          status: 'needs_clarification',
          pending: candidate?.pending || ['candidate_not_ready'],
          handler: candidate?.handler || null,
        };
      const { meta } = await connect(signal);
      if (candidate.source_id !== sourceId) return { status: 'needs_clarification', pending: ['source_not_selected'] };
      if (meta.selection.choice.version_scope === 'authorized_increments' && !candidate.source_ready_at)
        return {
          status: 'needs_clarification',
          pending: ['source_ready_at'],
          handler: { role: 'maintainer', notified: false },
        };
      const body = {
        selection_version: meta.grant.selection_version,
        ...(correction
          ? { expected_version: correction.expected_version, correction_reference: correction.reference }
          : {}),
        increment: {
          format: 'world-source-increment/0.1',
          source_id: sourceId,
          origin_scope_id: binding.scope_id,
          snapshot_version: candidate.source_version,
          batch_id: candidate.item.item_id,
          source_ready_at: candidate.source_ready_at || null,
          items: [candidate.item],
        },
      };
      return submit(body, {
        signal,
        corrects: correction?.import_id,
        provenance: {
          meeting_id: candidate.meeting_id,
          source_id: candidate.source_id,
          source_version: candidate.source_version,
          source_hash: candidate.source_hash || null,
          source_evidence_ref: candidate.source_evidence_ref || null,
          source_turn_id: candidate.source_turn_id || null,
          source_change_ref: candidate.source_change_ref || null,
          lineage_parent_version: candidate.lineage_parent_version || null,
          lineage_parent_hash: candidate.lineage_parent_hash || null,
          conclusion_id: candidate.item.item_id,
        },
      });
    },
  };
}
