import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { runAfterMeetingStep } from './pipeline.mjs';
import { makeWikiDraftPlan } from './wiki-draft-plan.mjs';
import { publishWikiMinutes } from './wiki-publication.mjs';
import { meetingMetrics, meetingReadback, returnReadyFacts, sourceReturnStatus } from './world-return-runtime.mjs';
import { digest } from './queue.mjs';
import { evidenceReference } from './feishu-source-adapter.mjs';
import { sourceUploadFingerprint } from './official-minutes.mjs';
const AUTH_RETRY_MS = 60_000;
const fail = (code) => Object.assign(Error(code), { code });
const code = (e) => (/^[A-Z0-9_]{1,100}$/u.test(e?.code || '') ? e.code : 'AFTER_MEETING_ADAPTER_FAILED');
export function createAfterMeetingRuntime({
  queue,
  sourceAdapter,
  selector = null,
  enableSelection = false,
  publicationAdapter = null,
  publicationEnabled = false,
  allowedMeetingIds = [],
  scopeId = 'nexus-meeting-minutes',
  clock = Date.now,
  pollMs = 15000,
  artifactWaitMs = 300000,
  target,
  worldReturn = null,
  readFact = null,
} = {}) {
  if (!queue || !sourceAdapter?.getMeeting || !sourceAdapter?.artifacts || !scopeId)
    throw fail('RUNTIME_CONFIG_INVALID');
  const allowed = new Set(allowedMeetingIds);
  queue.db.exec(
    'CREATE TABLE IF NOT EXISTS meeting_watches (meeting_id TEXT PRIMARY KEY,state TEXT NOT NULL,due_at INTEGER NOT NULL,lease_until INTEGER,owner TEXT,attempts INTEGER NOT NULL DEFAULT 0,payload TEXT NOT NULL,error TEXT)',
  );
  const load = (id) => {
    const row = queue.db.prepare('SELECT * FROM meeting_watches WHERE meeting_id=?').get(id);
    return row ? { ...row, payload: JSON.parse(row.payload) } : null;
  };
  const save = (watch, state, payload, error = null, due = clock() + pollMs) => {
    const r = queue.db
      .prepare(
        'UPDATE meeting_watches SET state=?,payload=?,error=?,due_at=?,attempts=?,owner=NULL,lease_until=NULL WHERE meeting_id=? AND owner=? AND lease_until>=?',
      )
      .run(
        state,
        JSON.stringify(payload),
        error,
        due,
        !error || error === 'CANCELLED' || error === 'NEXUS_FEISHU_AUTH_REQUIRED' ? 0 : watch.attempts,
        watch.meeting_id,
        watch.owner,
        clock(),
      );
    if (r.changes !== 1) throw fail('WATCH_LEASE_LOST');
  };
  const register = (meetingId) => {
    if (!/^\d{15,22}$/u.test(meetingId || '')) throw fail('WATCH_MEETING_ID_INVALID');
    queue.db
      .prepare("INSERT OR IGNORE INTO meeting_watches(meeting_id,state,due_at,payload) VALUES(?,'watching',?,'{}')")
      .run(meetingId, clock());
    return load(meetingId);
  };
  const claim = () =>
    queue.transaction(() => {
      const now = clock(),
        row = queue.db
          .prepare(
            "SELECT meeting_id FROM meeting_watches WHERE due_at<=? AND (state IN ('watching','waiting_artifacts','awaiting_selection','processing','retry') OR (state='working' AND lease_until<=?)) ORDER BY due_at,meeting_id LIMIT 1",
          )
          .get(now, now);
      if (!row) return null;
      queue.db
        .prepare(
          "UPDATE meeting_watches SET state='working',owner=?,lease_until=?,attempts=attempts+1 WHERE meeting_id=?",
        )
        .run(randomUUID(), now + 300000, row.meeting_id);
      return load(row.meeting_id);
    });
  const packetAdapters = (packet, { forWorld = !!worldReturn } = {}) => ({
    meetings: { get: async () => packet.meeting },
    artifacts: { discover: async () => ({ status: 'ready' }), read: async () => [packet.source] },
    minutes: {
      officialSummary: packet.officialSummary || null,
      objectCandidates: packet.objectCandidates || [],
      redact: selector.redact,
      generate: (args) =>
        selector({
          ...args,
          officialSummary: packet.officialSummary || null,
          objectCandidates: packet.objectCandidates || [],
        }),
    },
    world: { returnEnabled: forWorld },
    clues: packet.clues || [],
  });
  const advanceJob = async (jobKey, adapters, signal) => {
    for (let i = 0; i < 5; i++) {
      signal?.throwIfAborted();
      const j = queue.get(jobKey);
      if (['ready', 'blocked', 'superseded'].includes(j.state)) break;
      const result = await runAfterMeetingStep(queue, adapters, { clock, pollMs, timeoutMs: 150000, signal, jobKey });
      if (!result || ['retry', 'blocked'].includes(result.state)) break;
    }
    return queue.package(jobKey);
  };
  const pollOnce = async ({ signal } = {}) => {
    signal?.throwIfAborted();
    const watch = claim();
    if (!watch) return null;
    const payload = watch.payload;
    try {
      if (!payload.packet) {
        const raw = await sourceAdapter.getMeeting(watch.meeting_id, { signal });
        signal?.throwIfAborted();
        if (raw?.id !== watch.meeting_id) throw fail('MEETING_INSTANCE_MISMATCH');
        if (![3, 'ended'].includes(raw.status)) {
          save(watch, 'watching', payload);
          return { status: 'waiting_for_actual_end', meetingId: raw.id };
        }
        payload.artifactDeadline ??= clock() + artifactWaitMs;
        const found = await sourceAdapter.artifacts(raw, { signal });
        signal?.throwIfAborted();
        if (found?.status !== 'ready') {
          if (found?.status !== 'pending') throw fail('SOURCE_ARTIFACT_STATUS_INVALID');
          if (clock() >= payload.artifactDeadline) {
            save(watch, 'blocked', payload, 'ARTIFACT_DEADLINE');
            return { status: 'blocked', code: 'ARTIFACT_DEADLINE' };
          }
          save(watch, 'waiting_artifacts', payload);
          return { status: 'waiting_artifacts' };
        }
        if (found.meeting?.id !== watch.meeting_id || found.source?.meetingId !== watch.meeting_id || !found.revision)
          throw fail('SOURCE_INSTANCE_MISMATCH');
        payload.packet = found;
      }
      const packet = payload.packet;
      signal?.throwIfAborted();
      const job = queue.enqueue({
        scopeId,
        meetingId: watch.meeting_id,
        sourceRevision: packet.revision,
        sourceFingerprint: packet.source.hash,
        scopePolicy: { verified: false, defaultScope: 'unknown' },
      });
      payload.jobKey = job.key;
      const canSelect = enableSelection === true && typeof selector === 'function' && selector.enabled !== false;
      if (!canSelect) {
        save(watch, 'awaiting_selection', payload);
        return { status: 'sources_ready_selection_disabled', jobKey: job.key, externalWrites: false };
      }
      const result = await advanceJob(job.key, packetAdapters(packet), signal);
      if (result.state === 'ready') {
        if (result.final?.minutes?.status !== 'draft_ready') throw fail('MINUTES_DRAFT_MISSING');
        payload.metrics = meetingMetrics(queue.get(job.key), null);
        save(watch, 'draft_ready', payload);
        return {
          status: 'draft_ready',
          jobKey: job.key,
          publicationEnabled: false,
          externalWrites: false,
          metrics: payload.metrics,
        };
      }
      if (result.state === 'blocked') {
        save(watch, 'blocked', payload, result.error);
        return { status: 'blocked', code: result.error, jobKey: job.key };
      }
      save(watch, 'processing', payload);
      return { status: 'processing', jobKey: job.key };
    } catch (error) {
      if (error?.code === 'WATCH_LEASE_LOST') throw error;
      const cancelled = signal?.aborted,
        diagnostic = cancelled ? 'CANCELLED' : code(error);
      if (diagnostic === 'NEXUS_FEISHU_AUTH_REQUIRED') {
        save(watch, 'retry', payload, diagnostic, clock() + AUTH_RETRY_MS);
        return { status: 'retry', code: diagnostic, meetingId: watch.meeting_id };
      }
      const blocked =
        !cancelled &&
        (error?.missingScopes?.length ||
          /INVALID|MISMATCH|UNSUPPORTED|NOT_IMPLEMENTED|UPLOAD_DISABLED|KEY_INPUT_CONFLICT|LINEAGE/u.test(diagnostic) ||
          watch.attempts >= 5);
      payload.missingScopes = error?.missingScopes || [];
      save(watch, blocked ? 'blocked' : 'retry', payload, diagnostic);
      if (cancelled) signal.throwIfAborted();
      return { status: blocked ? 'blocked' : 'retry', code: diagnostic, missingScopes: payload.missingScopes };
    }
  };
  const minutesInput = (watch) =>
    watch.payload.minutesRefresh || { jobKey: watch.payload.jobKey, packet: watch.payload.packet };
  const publicationPlan = async (meetingId) => {
    const watch = load(meetingId);
    if (!['draft_ready', 'published', 'publication_incomplete'].includes(watch?.state)) throw fail('MINUTES_NOT_READY');
    const { jobKey, packet } = minutesInput(watch);
    const job = queue.get(jobKey);
    if (job?.state !== 'ready' || !job.payload.final?.minutes?.draft) throw fail('MINUTES_NOT_READY');
    return makeWikiDraftPlan({
      meeting: packet.meeting,
      sources: [packet.source],
      draft: job.payload.final.minutes.draft,
      sourceRevision: packet.revision,
      target,
      objectCandidates: packet.objectCandidates || [],
      officialSummary: packet.officialSummary || null,
    });
  };
  const refreshOfficial = ({ watch, found, fingerprint }) => {
    const previous = watch.payload.minutesRefresh;
    const job = queue.enqueue({
      scopeId: scopeId + ':minutes-refresh',
      meetingId: watch.meeting_id,
      sourceRevision: found.revision + ':official:' + fingerprint,
      sourceFingerprint: found.source.hash,
      ...(previous ? { correctionOfJobKey: previous.jobKey } : {}),
    });
    watch.payload.minutesRefresh = { jobKey: job.key, packet: found };
    queue.db
      .prepare('UPDATE meeting_watches SET payload=? WHERE meeting_id=?')
      .run(JSON.stringify(watch.payload), watch.meeting_id);
  };
  const publishReady = async (meetingId, { signal } = {}) => {
    signal?.throwIfAborted();
    const watch = load(meetingId);
    const mayPublish = publicationEnabled === true && allowed.has(meetingId);
    const refresh = watch?.payload.minutesRefresh;
    if (mayPublish && refresh && queue.get(refresh.jobKey)?.state !== 'ready') {
      const result = await advanceJob(refresh.jobKey, packetAdapters(refresh.packet, { forWorld: false }), signal);
      if (['blocked', 'superseded'].includes(result.state)) throw fail(result.error || 'MINUTES_REFRESH_FAILED');
      return { status: 'refreshing_official_minutes', meetingId, externalWrites: false };
    }
    const plan = await publicationPlan(meetingId);
    if (!mayPublish) return { status: 'publication_disabled', planKey: plan.key, externalWrites: false };
    if (!publicationAdapter) throw fail('PUBLICATION_ADAPTER_MISSING');
    const current = await sourceAdapter.getMeeting(meetingId, { signal });
    signal?.throwIfAborted();
    if (current?.id !== meetingId) throw fail('PUBLICATION_SOURCE_CHANGED');
    const found = await sourceAdapter.artifacts(current, { signal });
    signal?.throwIfAborted();
    const { jobKey, packet } = minutesInput(watch);
    const sameTranscript =
      found?.status === 'ready' &&
      found.meeting?.id === meetingId &&
      found.source?.meetingId === meetingId &&
      found.source.hash === packet.source.hash &&
      found.revision === plan.sourceRevision;
    const pendingOfficial = found?.status === 'pending' && found.reason;
    const unreadOfficial =
      sameTranscript && found.officialSummary?.status === 'unavailable' && found.officialSummary.reason;
    if (
      packet.officialSummary?.status === 'ready' &&
      ['OFFICIAL_NOTE_TIMEOUT', 'OFFICIAL_NOTE_READ_FAILED'].includes(pendingOfficial || unreadOfficial)
    ) {
      const diagnostic = 'PUBLICATION_OFFICIAL_SOURCE_UNAVAILABLE';
      if (watch.state !== 'published') {
        queue.db
          .prepare("UPDATE meeting_watches SET state='publication_incomplete',error=?,due_at=? WHERE meeting_id=?")
          .run(diagnostic, clock() + pollMs, meetingId);
      }
      return { status: 'publication_waiting_for_sources', code: diagnostic, meetingId, externalWrites: false };
    }
    if (!sameTranscript) throw fail('PUBLICATION_SOURCE_CHANGED');
    const original = sourceUploadFingerprint([packet.source], packet.officialSummary);
    const currentFingerprint = sourceUploadFingerprint([found.source], found.officialSummary);
    if (currentFingerprint !== original) {
      if (
        found.officialSummary?.status !== 'ready' ||
        watch.state === 'published' ||
        queue.effect(plan.key + ':create')
      )
        throw fail('PUBLICATION_SOURCE_CHANGED');
      refreshOfficial({ watch, found, fingerprint: currentFingerprint });
      return { status: 'refreshing_official_minutes', meetingId, externalWrites: false };
    }
    const job = queue.get(jobKey);
    const freshPlan = await makeWikiDraftPlan({
      meeting: found.meeting,
      sources: [found.source],
      draft: job.payload.final.minutes.draft,
      sourceRevision: found.revision,
      target,
      objectCandidates: packet.objectCandidates || [],
      officialSummary: packet.officialSummary || null,
    });
    signal?.throwIfAborted();
    const result = await publishWikiMinutes(queue, publicationAdapter, freshPlan, { enabled: true, signal });
    const published = result.status === 'published';
    const dueAt = published ? clock() : clock() + pollMs;
    queue.db
      .prepare('UPDATE meeting_watches SET state=?,error=?,due_at=? WHERE meeting_id=?')
      .run(published ? 'published' : 'publication_incomplete', result.code || null, dueAt, meetingId);
    return {
      ...result,
      ...(result.status === 'published'
        ? {
            notification: {
              planKey: freshPlan.key,
              title: freshPlan.title,
              recipients: freshPlan.recipients,
              nodeToken: result.nodeToken,
              url: result.url || 'https://example.feishu.cn/wiki/' + result.nodeToken,
            },
          }
        : {}),
    };
  };
  const runWorldReturns = async ({ signal } = {}) => {
    const terminal = new Set([
      'completed',
      'needs_clarification',
      'blocked',
      'needs_review',
      'recorded_workflow_pending',
      'no_business_increment',
    ]);
    const awaiting = new Set(['needs_person', 'needs_governance']),
      updates = [];
    const watches = queue.db
      .prepare(
        "SELECT meeting_id FROM meeting_watches WHERE state IN ('draft_ready','published','publication_incomplete') ORDER BY meeting_id",
      )
      .all()
      .filter((w) => allowed.has(w.meeting_id));
    for (const row of watches) {
      const w = load(row.meeting_id),
        previous = w.payload.worldUpdate?.packet?.source || w.payload.packet.source;
      const persist = (result) => {
        const attempts = result.status === 'needs_reconciliation' ? (w.payload.worldReturn?.attempts || 0) + 1 : 0;
        w.payload.worldReturn = {
          ...result,
          attempts,
          ...(attempts >= 5
            ? {
                status: 'blocked',
                code: 'WORLD_RETURN_MAINTAINER_REQUIRED',
                handler: { role: 'maintainer', notified: false },
              }
            : {}),
        };
        w.payload.metrics = meetingMetrics(
          queue.get(w.payload.worldUpdate?.jobKey || w.payload.jobKey),
          w.payload.worldReturn,
        );
        queue.db
          .prepare('UPDATE meeting_watches SET payload=? WHERE meeting_id=?')
          .run(JSON.stringify(w.payload), w.meeting_id);
        return [...updates, { ...w.payload.worldReturn, metrics: w.payload.metrics, meetingId: w.meeting_id }];
      };
      const readBack = async (outcome, jobKey) => ({
        ...outcome,
        nextMeetingReadback: await meetingReadback(
          outcome.results || [],
          queue.get(jobKey)?.payload.worldCandidates || [],
          readFact,
          { signal },
        ),
      });
      try {
        const hint = await sourceAdapter.sourceEvidenceHint?.(row.meeting_id),
          evidenceHash = hint ? digest(hint) : null;
        const retryProbe =
          w.payload.worldProbePending === true && w.payload.worldReturn?.status === 'needs_reconciliation';
        const changed =
          hint &&
          (retryProbe ||
            (evidenceHash !== previous.provenance?.evidenceHash && evidenceHash !== w.payload.lastWorldHintHash));
        if (changed) {
          w.payload.lastWorldHintHash = evidenceHash;
          if (w.payload.worldReturn?.status === 'needs_reconciliation' && !w.payload.worldProbePending)
            return persist({
              status: 'needs_review',
              pending: ['source_changed_while_result_unknown'],
              handler: { role: 'maintainer', notified: false },
            });
          if (
            hint.meetingId !== w.meeting_id ||
            hint.sourceId !== previous.id ||
            !hint.sourceVersion ||
            !hint.sourceHash ||
            !evidenceReference(hint.reference)
          )
            return persist({
              status: 'needs_clarification',
              pending: ['source_evidence_binding'],
              handler: { role: 'source_authority', notified: false },
            });
          if (hint.sourceVersion === previous.version && hint.sourceHash !== previous.hash)
            return persist({
              status: 'needs_review',
              pending: ['source_version_reused_with_different_hash'],
              handler: { role: 'maintainer', notified: false },
            });
          w.payload.worldProbePending = true;
          const connection = await worldReturn.connection({ signal }),
            choice = connection.selection.choice;
          if (!connection.write_available || choice.source.source_id !== hint.sourceId)
            return persist({
              status: 'blocked',
              code: 'WORLD_RETURN_AUTHORIZATION_CHANGED',
              handler: { role: 'maintainer', notified: false },
            });
          if (choice.version_scope === 'selected_snapshot' && choice.selected_snapshot !== hint.sourceVersion)
            return persist({
              status: 'needs_clarification',
              pending: ['source_version_not_selected'],
              handler: { role: 'source_authority', notified: false },
            });
          if (choice.version_scope === 'authorized_increments') {
            const ready = hint.readyAtVerified === true ? Date.parse(hint.readyAt) : NaN,
              history = choice.history;
            if (
              !Number.isFinite(ready) ||
              !history ||
              ready < Date.parse(history.start_at) ||
              (history.end_at && ready >= Date.parse(history.end_at))
            )
              return persist({
                status: 'needs_clarification',
                pending: ['source_ready_at_or_history'],
                handler: { role: 'maintainer', notified: false },
              });
          }
          const meeting = await sourceAdapter.getMeeting(w.meeting_id, { signal }),
            packet = await sourceAdapter.artifacts(meeting, { signal });
          if (
            packet?.status !== 'ready' ||
            packet.meeting?.id !== w.meeting_id ||
            packet.source?.id !== hint.sourceId ||
            packet.source.version !== hint.sourceVersion ||
            packet.source.hash !== hint.sourceHash ||
            packet.source.provenance?.evidenceHash !== evidenceHash
          )
            return persist({
              status: 'needs_clarification',
              pending: ['current_source_evidence_unverified'],
              handler: { role: 'source_authority', notified: false },
            });
          const input = {
            scopeId: scopeId + ':world-return',
            meetingId: w.meeting_id,
            sourceRevision: packet.revision + ':world-evidence:' + evidenceHash,
            providerSourceRevision: packet.revision,
            sourceFingerprint: packet.source.hash,
            scopePolicy: { verified: false, defaultScope: 'unknown' },
            ...(w.payload.worldUpdate ? { correctionOfJobKey: w.payload.worldUpdate.jobKey } : {}),
          };
          const job = queue.enqueue(input);
          w.payload.worldUpdate = { jobKey: job.key, packet };
          w.payload.worldReturn = null;
          w.payload.worldProbePending = false;
          queue.db
            .prepare('UPDATE meeting_watches SET payload=? WHERE meeting_id=?')
            .run(JSON.stringify(w.payload), w.meeting_id);
        }
        if (
          w.payload.worldReturn?.status === 'blocked' &&
          w.payload.worldReturn.code === 'WORLD_RETURN_MAINTAINER_REQUIRED'
        )
          continue;
        let observedDecisions = w.payload.worldReturn?.results?.filter((result) => result.decisionReadback) || [];
        if (
          w.payload.worldReturn?.results?.some(
            (result) =>
              awaiting.has(result.status) || (result.decisionReadback && result.status === 'needs_reconciliation'),
          )
        ) {
          const results = [];
          for (const previousResult of w.payload.worldReturn.results) {
            if (
              previousResult.importId &&
              (awaiting.has(previousResult.status) ||
                (previousResult.decisionReadback && previousResult.status === 'needs_reconciliation'))
            ) {
              results.push({
                ...(await worldReturn.refresh(previousResult.key, { signal })),
                conclusionId: previousResult.conclusionId,
                decisionReadback: true,
              });
            } else results.push(previousResult);
          }
          observedDecisions = results.filter((result) => result.decisionReadback);
          if (!results.some((result) => result.status === 'needs_reconciliation' && !result.decisionReadback)) {
            const jobKey = w.payload.worldUpdate?.jobKey || w.payload.jobKey;
            updates.push(persist(await readBack({ status: sourceReturnStatus(results), results }, jobKey)).at(-1));
            continue;
          }
          w.payload.worldReturn = { ...w.payload.worldReturn, status: sourceReturnStatus(results), results };
        }
        if (terminal.has(w.payload.worldReturn?.status)) continue;
        if (w.payload.worldUpdate) {
          const update = w.payload.worldUpdate,
            result = await advanceJob(update.jobKey, packetAdapters(update.packet), signal);
          if (result.state !== 'ready')
            return persist({
              status: result.state === 'blocked' ? 'blocked' : 'needs_reconciliation',
              code: result.error || null,
              handler: { role: 'maintainer', notified: false },
            });
          return persist(
            await readBack(
              await returnReadyFacts(queue, worldReturn, update.jobKey, { signal, observedDecisions }),
              update.jobKey,
            ),
          );
        }
        return persist(
          await readBack(
            await returnReadyFacts(queue, worldReturn, w.payload.jobKey, { signal, observedDecisions }),
            w.payload.jobKey,
          ),
        );
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        return persist({
          status: 'needs_reconciliation',
          code: code(error),
          handler: { role: 'maintainer', notified: false },
        });
      }
    }
    return updates;
  };
  return {
    register,
    status: load,
    pollOnce,
    publicationPlan,
    publishReady,
    resume(meetingId) {
      const w = load(meetingId);
      if (
        w?.payload.worldReturn &&
        ['blocked', 'needs_review', 'needs_clarification'].includes(w.payload.worldReturn.status)
      ) {
        w.payload.worldReturn = {
          ...w.payload.worldReturn,
          status: 'needs_reconciliation',
          attempts: 0,
          results: w.payload.worldReturn.results?.map((result) =>
            result.decisionReadback && ['blocked', 'needs_review'].includes(result.status)
              ? { ...result, status: 'needs_reconciliation' }
              : result,
          ),
        };
        queue.db
          .prepare('UPDATE meeting_watches SET payload=? WHERE meeting_id=?')
          .run(JSON.stringify(w.payload), meetingId);
      }
      if (w?.state !== 'blocked') return;
      queue.transaction(() => {
        const jobKey = minutesInput(w).jobKey;
        if (jobKey)
          queue.db
            .prepare(
              "UPDATE jobs SET state='retry',due_at=?,attempts=0,error=NULL,owner=NULL,lease_until=NULL WHERE key=? AND state='blocked'",
            )
            .run(clock(), jobKey);
        queue.db
          .prepare(
            "UPDATE meeting_watches SET state='retry',due_at=?,attempts=0,error=NULL WHERE meeting_id=? AND state='blocked'",
          )
          .run(clock(), meetingId);
      });
    },
    async run({ signal, maxPolls = 1, wait = delay } = {}) {
      if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) throw fail('POLL_LIMIT_INVALID');
      const results = [];
      for (let i = 0; i < maxPolls; i++) {
        signal?.throwIfAborted();
        results.push(await pollOnce({ signal }));
        if (worldReturn) results.push(...(await runWorldReturns({ signal })));
        if (publicationEnabled === true) {
          const ready = queue.db
            .prepare(
              "SELECT meeting_id FROM meeting_watches WHERE state='draft_ready' OR (state='publication_incomplete' AND due_at<=?) ORDER BY due_at,meeting_id",
            )
            .all(clock())
            .find((w) => allowed.has(w.meeting_id));
          if (ready) {
            try {
              results.push(await publishReady(ready.meeting_id, { signal }));
            } catch (error) {
              if (signal?.aborted) signal.throwIfAborted();
              const diagnostic = code(error);
              queue.db
                .prepare("UPDATE meeting_watches SET state='blocked',error=? WHERE meeting_id=?")
                .run(diagnostic, ready.meeting_id);
              results.push({ status: 'blocked', code: diagnostic, externalWrites: false });
            }
          }
        }
        if (i + 1 < maxPolls) await wait(pollMs, undefined, { signal });
      }
      return results;
    },
  };
}
