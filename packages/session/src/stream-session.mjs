import { abortable } from './abortable.mjs';
// Optional Feishu sentence path. The existing Google Meet run() remains unchanged.
export async function runStream(session, job) {
  const accepted = [],
    checkedSources = new Set(),
    sourceMap = new Map(),
    visualSourceIds = new Set(),
    pending = new Set(),
    preparations = new Set();
  let tail = Promise.resolve(),
    firstAudio = false,
    playbackInitiated = false,
    modelMetrics,
    latestVisual,
    waitingNotice = Promise.resolve();
  const deadline = setTimeout(
    () => job.abort.abort(Object.assign(new Error('Answer deadline exceeded'), { code: 'ANSWER_DEADLINE' })),
    session.answerTimeoutMs,
  );
  const signal = job.abort.signal,
    metrics = { streaming: true, segmentCount: 0 },
    contextId = session.context.id;
  if (Number.isFinite(job.timing?.voiceLastAt)) metrics.speechEndToQuestionMs = job.startedAt - job.timing.voiceLastAt;
  if (Number.isFinite(job.timing?.finalTranscriptAt))
    metrics.finalTranscriptToQuestionMs = job.startedAt - job.timing.finalTranscriptAt;
  const fail = (error) => {
    if (session.current !== job || ['stopped', 'failed', 'completed'].includes(job.status)) return;
    job.status = 'failed';
    job.reason = 'stream_or_playback_failed';
    job.abort.abort();
    job.failureCode =
      typeof error.code === 'string' && /^[A-Z0-9_]{1,60}$/.test(error.code)
        ? error.code
        : error.name === 'TimeoutError'
          ? 'SPEECH_OR_MODEL_TIMEOUT'
          : null;
    modelMetrics ??= error.metrics;
    session.append('answer.failed', {
      answerId: job.id,
      reason: job.reason,
      partialAudio: firstAudio,
      code: job.failureCode,
    });
  };
  const acknowledgement = session.acknowledger
    ? Promise.resolve()
        .then(() =>
          session.alive(job)
            ? abortable(
                (inner) =>
                  session.acknowledger({
                    answerId: job.id,
                    question: job.question,
                    audioEndMs: job.timing?.voiceLastAt,
                    signal: inner,
                  }),
                signal,
                session.noticeTimeoutMs,
              )
            : null,
        )
        .catch(() => null)
    : Promise.resolve();
  const progressTimer = setTimeout(() => {
    if (!session.alive(job) || playbackInitiated) return;
    session.append('answer.waiting', { answerId: job.id, elapsedMs: session.clock() - job.startedAt });
    waitingNotice = acknowledgement
      .then(() =>
        session.alive(job) && !playbackInitiated
          ? abortable((inner) => session.progressNotifier?.({ signal: inner }), signal, session.noticeTimeoutMs)
          : null,
      )
      .catch(() => null);
  }, session.progressAfterMs);
  const checkContext = async (segment) => {
    if (!session.alive(job)) throw Error('Answer cancelled');
    if (session.deferSpeechDuringAnswer) return;
    const checkedAt = session.revision;
    if (checkedAt !== job.revision) {
      if (!(await session.validateAnswer?.({ text: segment.text, entries: session.latestTranscript(), signal }))) {
        session.stop('context_changed_before_playback');
        throw Error('Context changed');
      }
      job.revision = checkedAt;
    }
  };
  const checkEvidence = async (segment) => {
    if (!session.alive(job)) throw Error('Answer cancelled');
    const pool = segment.externalSources || [],
      known = new Set((job.entries ?? session.latestTranscript()).map((e) => e.id));
    for (const source of pool) known.add(source.id);
    if (!Array.isArray(segment.sourceIds) || segment.sourceIds.some((id) => !known.has(id)))
      throw Error('Unknown sentence source');
    const sources = pool.filter((s) => segment.sourceIds.includes(s.id));
    for (const source of sources) sourceMap.set(source.id, source);
    const unchecked = sources.filter((s) => !checkedSources.has(s.id)),
      started = session.clock();
    if (unchecked.length && !(await session.validateSources?.(unchecked, { signal }))) {
      session.stop('company_sources_changed');
      throw Error('Sources changed');
    }
    metrics.sourceCheckMs = (metrics.sourceCheckMs || 0) + (session.clock() - started);
    unchecked.forEach((s) => checkedSources.add(s.id));
    job.sources = [...sourceMap.values()];
    if (!job.sourceTimer && job.sources.length)
      job.sourceTimer = setInterval(async () => {
        if (job.checkingSources || !session.alive(job)) return;
        job.checkingSources = true;
        try {
          if (!(await session.validateSources(job.sources, { signal })) && session.alive(job))
            session.stop('company_sources_changed');
        } catch {
          if (session.alive(job)) session.stop('company_source_check_failed');
        } finally {
          job.checkingSources = false;
        }
      }, 5000);
    await checkContext(segment);
    return pool;
  };
  try {
    const history = session
      .contextEvents()
      .filter((e) => ['answer.generated', 'answer.segment', 'answer.completed', 'answer.stopped'].includes(e.type))
      .slice(-40);
    const entries = () => job.entries ?? session.latestTranscript();
    const result = await abortable(
      () =>
        session.answerer({
          question: job.question,
          questionContext: job.timing?.questionSource
            ? { source: job.timing.questionSource, participantId: job.timing.questionParticipantId ?? null }
            : undefined,
          entries: entries(),
          history,
          signal,
          onStage: (stage) => {
            if (session.alive(job) && ['retrieving', 'reasoning'].includes(stage)) {
              job.status = stage;
              session.append('answer.stage', { answerId: job.id, stage });
            }
          },
          onVisual: async (visual) => {
            const text = accepted.map((s) => s.text).join(''),
              segment = { ...visual, text };
            const pool = await checkEvidence(segment);
            const next = session.segmentBoard?.(segment, { entries: entries(), sources: pool });
            if (!next) return;
            latestVisual = next;
            visual.sourceIds.forEach((id) => visualSourceIds.add(id));
            metrics.visualReadyMs = session.clock() - job.startedAt;
            session.append('answer.visual', { answerId: job.id, board: next, sourceIds: visual.sourceIds });
          },
          onSegment: async (segment) => {
            while (pending.size >= 2) await Promise.race(pending);
            if (!session.alive(job)) throw Error('Answer cancelled');
            if (
              typeof segment.text !== 'string' ||
              !segment.text.trim() ||
              segment.text.length > 300 ||
              !Array.isArray(segment.sourceIds)
            )
              throw Error('Invalid sentence');
            const pool = await checkEvidence(segment);
            const normalized = {
              ...segment,
              board: session.segmentBoard?.(segment, { entries: entries(), sources: pool }) ?? segment.board,
            };
            accepted.push(normalized);
            metrics.firstSegmentReadyMs ??= session.clock() - job.startedAt;
            metrics.segmentCount++;
            const prepared = session.prepareSpeech?.({ text: normalized.text, signal });
            if (prepared) preparations.add(prepared);
            const index = accepted.length - 1;
            const task = tail.then(async () => {
              await acknowledgement;
              if (prepared?.ready) await abortable(() => prepared.ready, signal);
              await waitingNotice;
              if (!session.alive(job)) return;
              await checkContext(normalized);
              if (!session.alive(job)) return;
              job.status = 'playing';
              job.sources = [...sourceMap.values()];
              if (!job.sourceTimer && job.sources.length)
                job.sourceTimer = setInterval(async () => {
                  if (job.checkingSources || !session.alive(job)) return;
                  job.checkingSources = true;
                  try {
                    if (!(await session.validateSources(job.sources, { signal })) && session.alive(job))
                      session.stop('company_sources_changed');
                  } catch {
                    if (session.alive(job)) session.stop('company_source_check_failed');
                  } finally {
                    job.checkingSources = false;
                  }
                }, 5000);
              const started = session.clock();
              playbackInitiated = true;
              const receipt = await abortable(
                () =>
                  session.player({
                    answerId: job.id,
                    text: normalized.text,
                    signal,
                    prepared,
                    onStart: () => {
                      if (!session.alive(job)) return;
                      if (!firstAudio) {
                        if (prepared?.metrics) metrics.firstSpeechPreparation = { ...prepared.metrics };
                        firstAudio = true;
                        metrics.firstAudioMs = session.clock() - job.startedAt;
                        if (Number.isFinite(job.timing?.voiceLastAt))
                          metrics.speechEndToFirstAudioMs = session.clock() - job.timing.voiceLastAt;
                      }
                      job.text = (job.text || '') + normalized.text;
                      session.append('answer.segment', {
                        answerId: job.id,
                        index,
                        text: normalized.text,
                        board: normalized.board,
                        sourceIds: normalized.sourceIds,
                        firstAudioMs: session.clock() - started,
                      });
                    },
                  }),
                signal,
              );
              if (!receipt || !['receiver_ack', 'player_ack'].includes(receipt.kind))
                throw Error('Missing sentence playback receipt');
            });
            tail = task;
            pending.add(task);
            task.catch(fail).finally(() => {
              pending.delete(task);
              if (preparations.delete(prepared)) prepared.cancel();
            });
          },
        }),
      signal,
    );
    modelMetrics = result.metrics;
    await abortable(() => tail, signal);
    if (!session.alive(job)) return;
    metrics.totalMs = session.clock() - job.startedAt;
    metrics.model = modelMetrics;
    session.append('answer.generated', {
      answerId: job.id,
      text: accepted.map((s) => s.text).join(''),
      board: latestVisual || accepted.findLast((s) => s.board)?.board,
      sourceIds: [...new Set([...accepted.flatMap((s) => s.sourceIds), ...visualSourceIds])],
      companySources: [...sourceMap.values()],
      metrics,
      readyMs: metrics.firstSegmentReadyMs,
      playback: 'player_ack',
    });
    job.status = 'completed';
    session.append('answer.completed', {
      answerId: job.id,
      receipt: { kind: 'player_ack', segments: accepted.length },
      metrics,
    });
  } catch (error) {
    fail(error);
  } finally {
    for (const prepared of preparations) prepared.cancel();
    preparations.clear();
    clearTimeout(deadline);
    clearTimeout(progressTimer);
    clearInterval(job.sourceTimer);
    clearTimeout(job.recheckTimer);
    await Promise.allSettled(
      [acknowledgement, waitingNotice, ...pending].map((p) => abortable(() => p, signal, session.noticeTimeoutMs)),
    );
    metrics.totalMs ??= session.clock() - job.startedAt;
    const accessStopped =
      job.status === 'stopped' &&
      [
        'company_audience_approval_expired',
        'meeting_audience_changed',
        'meeting_roster_unavailable',
        'company_sources_changed',
        'company_source_check_failed',
      ].includes(job.reason);
    if (
      (job.status === 'failed' || accessStopped) &&
      session.current === job &&
      session.context.id === contextId &&
      session.failureNotifier
    ) {
      const terminalStatus = job.status;
      job.status = 'reporting_failure';
      job.failureAbort = new AbortController();
      session.append('answer.failure_notice_started', { answerId: job.id, code: job.failureCode });
      try {
        await abortable(
          (inner) =>
            session.failureNotifier({
              partialAudio: firstAudio,
              code: job.failureCode,
              reason: accessStopped ? job.reason : null,
              signal: inner,
            }),
          job.failureAbort.signal,
          session.noticeTimeoutMs,
        );
        if (job.status === 'reporting_failure') session.append('answer.failure_notice_completed', { answerId: job.id });
      } catch {
        if (job.status === 'reporting_failure') session.append('answer.failure_notice_failed', { answerId: job.id });
      } finally {
        if (job.status === 'reporting_failure') job.status = terminalStatus;
      }
    }
    if (session.context.id === contextId)
      session.append('answer.timing', {
        answerId: job.id,
        ...metrics,
        ...(modelMetrics ? { model: modelMetrics } : {}),
      });
  }
}
