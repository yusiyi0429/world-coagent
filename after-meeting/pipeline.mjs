import { abortable } from '@nexus/session/abortable.mjs';
import { digest } from './queue.mjs';
import { validateSources } from './contracts.mjs';
import { assertOfficialMinutesCoverage, generateMinutesDraft, renderMinutesDraftXml } from './minutes-draft.mjs';
import { normalizeWorldCandidates } from '@nexus/claims/world-candidates.ts';
import { clueCandidates, verifyClues } from '@nexus/claims/clue-verification.ts';
import { associateMeetingItems } from './object-association.mjs';
const safeCode = (e) =>
  typeof e?.code === 'string' && /^[A-Z0-9_:-]{1,100}$/.test(e.code) ? e.code : 'ADAPTER_FAILED';
const permission = (code) => /PERMISSION|SCOPE|AUTH_REQUIRED/.test(code);
// One leased checkpoint per call. All external mutation is outside this worker and defaults off.
export async function runAfterMeetingStep(
  queue,
  adapters,
  { clock = Date.now, artifactWaitMs = 300000, pollMs = 15000, timeoutMs = 30000, signal: externalSignal, jobKey } = {},
) {
  externalSignal?.throwIfAborted();
  const job = queue.claim({ leaseMs: timeoutMs + 15000, jobKey });
  if (!job) return null;
  const data = structuredClone(job.payload),
    input = data.input,
    signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(externalSignal ? [externalSignal] : [])]);
  const call = (fn) => abortable(fn, signal),
    save = (phase, extra = {}) => queue.save(job, { phase, payload: data, ...extra });
  try {
    if (job.phase === 'detect_end') {
      const meeting = await call(() => adapters.meetings.get(input.meetingId, { signal }));
      if (meeting?.id !== input.meetingId) throw Object.assign(Error(), { code: 'MEETING_INSTANCE_MISMATCH' });
      data.meeting = meeting;
      if (meeting.status !== 3 && meeting.status !== 'ended') return save('detect_end', { dueAt: clock() + pollMs });
      data.artifactDeadline = clock() + artifactWaitMs;
      data.provisional = {
        status: 'waiting_artifacts',
        meetingId: input.meetingId,
        coverage: 'not_received',
        externalWrites: false,
      };
      return save('wait_artifacts');
    }
    if (job.phase === 'wait_artifacts') {
      const result = await call(() => adapters.artifacts.discover(input.meetingId, { signal }));
      data.discovery = result;
      if (result?.status === 'permission_denied')
        return save(job.phase, { state: 'blocked', error: 'ARTIFACT_PERMISSION_DENIED' });
      if (!['ready', 'pending'].includes(result?.status))
        return save(job.phase, { state: 'blocked', error: 'ARTIFACT_STATUS_UNKNOWN' });
      if (result?.status !== 'ready') {
        data.provisional = {
          ...data.provisional,
          sourceStatus: result?.status || 'unknown',
          attempts: (data.provisional.attempts || 0) + 1,
        };
        return save(
          job.phase,
          clock() >= data.artifactDeadline
            ? { state: 'blocked', error: 'ARTIFACT_DEADLINE' }
            : { dueAt: clock() + pollMs },
        );
      }
      data.provisional = { ...data.provisional, status: 'artifact_directory_available' };
      return save('read_sources');
    }
    if (job.phase === 'read_sources') {
      data.sources = await call(() => adapters.artifacts.read(data.discovery, { signal }));
      const invalid = validateSources(data.sources, input.meetingId);
      if (invalid) return save(job.phase, { state: 'blocked', error: invalid });
      data.sourceFingerprint = digest(
        data.sources.map((s) => ({ id: s.id, version: s.version, hash: s.hash || digest(s.turns || []) })),
      );
      data.provisional = {
        status: 'sources_available',
        meetingId: input.meetingId,
        sourceFingerprint: data.sourceFingerprint,
        coverage: data.sources.map((s) => ({ id: s.id, kind: s.kind, coverage: s.coverage })),
        externalWrites: false,
      };
      return save('summarize');
    }
    if (job.phase === 'summarize') {
      if (adapters.minutes?.generate) {
        let selected;
        const minutesDraft = await call(() =>
          generateMinutesDraft({
            meeting: data.meeting,
            sources: data.sources,
            generate: async (args) => {
              selected = await adapters.minutes.generate(args);
              return selected;
            },
            signal,
            officialSummary: adapters.minutes.officialSummary || null,
            objectCandidates: adapters.minutes.objectCandidates || [],
          }),
        );
        assertOfficialMinutesCoverage(minutesDraft);
        data.clues = verifyClues({ meeting: data.meeting, sources: data.sources, clues: adapters.clues || [] });
        if (adapters.world?.returnEnabled === true) {
          const minutesCandidates = normalizeWorldCandidates({
            meeting: data.meeting,
            sources: data.sources,
            selector: selected,
            topics: minutesDraft.topics,
            association: minutesDraft.association,
            objectCandidates: adapters.minutes.objectCandidates || [],
            redact: adapters.minutes.redact,
          });
          const itemIds = new Set(minutesCandidates.map((candidate) => candidate.item.item_id));
          const verifiedClueCandidates = clueCandidates({
            meeting: data.meeting,
            sources: data.sources,
            verifications: data.clues,
            objectCandidates: adapters.minutes.objectCandidates || [],
            redact: adapters.minutes.redact,
            associate: associateMeetingItems,
          }).filter((candidate) => !itemIds.has(candidate.item.item_id) && itemIds.add(candidate.item.item_id));
          data.worldCandidates = [...minutesCandidates, ...verifiedClueCandidates];
          data.worldCandidateContract = 'nexus-world-candidates/0.1';
        }
        data.minutes = {
          status: 'draft_ready',
          draft: minutesDraft,
          xml: renderMinutesDraftXml(minutesDraft),
          eligibleForCompanyFacts: false,
          externalWrites: false,
        };
      }
      data.provisional = { ...data.provisional, status: 'source_linked_draft' };
      return save('plan');
    }
    if (job.phase === 'plan') {
      data.final = {
        status: 'dry_run',
        meetingId: input.meetingId,
        sourceFingerprint: data.sourceFingerprint,
        sourceRevision: input.sourceRevision,
        ...(data.minutes ? { minutes: data.minutes } : {}),
        externalWrites: false,
      };
      return save('ready', { state: 'ready' });
    }
    throw Object.assign(Error(), { code: 'UNKNOWN_PHASE' });
  } catch (error) {
    const code = safeCode(error);
    if (code === 'JOB_LEASE_LOST') throw error;
    if (permission(code) || /^MINUTES_MODEL_.*(?:DISABLED|MISSING)$/u.test(code))
      return save(job.phase, { state: 'blocked', error: code });
    return queue.retry(job, code, { delayMs: pollMs });
  }
}
