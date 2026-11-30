import { digest } from './queue.mjs';
const kinds = new Set(['fact', 'proposal', 'decision', 'correction', 'rejection', 'open_question']);
const objectTypes = new Set(['PeriodGoal', 'Mission', 'Task']);
const timestamp = (at) => typeof at === 'string' && /[zZ]|[+-]\d\d:\d\d$/.test(at) && Number.isFinite(Date.parse(at));
export function explicitDecision(text) {
  const clauses = String(text)
    .split(/[，,。；;！？!?\n]|但是|不过|但/u)
    .map((s) => s.trim())
    .filter(Boolean);
  // Require an affirmative decision clause. A keyword inside a proposal,
  // question or an unconfirmed decision is not evidence of a decision.
  const unsettled = (clause) =>
    /(?:不|没|未|尚|待|还没|没有).{0,10}(?:决定|确认|达成一致)|(?:决定|决议).{0,10}(?:未|尚未|没有|没得到|待确认|待定)/u.test(
      clause,
    );
  if (/如果|假如|倘若|只有.{0,30}才|除非|撤回|当前不执行|只是提议|备选方案/u.test(text) || clauses.some(unsettled))
    return false;
  return clauses.some(
    (clause) =>
      !/(?:如果|假如|建议|考虑|可能|是否|能否|打算|希望|争取)/u.test(clause) &&
      /(?:已经|已|我们|大家|最终|正式|明确)?决定[^？?]+|就按.+(?:做|执行|办)|(?:已经|已|大家|我们)达成一致|(?:正式|明确|已经|已)确认(?:了|由|采用|按|这项|此项)/u.test(
        clause,
      ),
  );
}
export function validateSources(sources, meetingId) {
  if (!Array.isArray(sources) || !sources.length) return 'SOURCE_NOT_AVAILABLE';
  const ids = new Set();
  for (const source of sources) {
    if (source?.meetingId !== meetingId) return 'SOURCE_MEETING_INSTANCE_MISMATCH';
    if (
      typeof source.id !== 'string' ||
      !source.id ||
      ids.has(source.id) ||
      typeof source.version !== 'string' ||
      !source.version ||
      !Array.isArray(source.turns)
    )
      return 'SOURCE_IDENTITY_INVALID';
    ids.add(source.id);
  }
  return null;
}
export function validateStatements(
  draft,
  sources,
  { participants = [], defaultScope = 'unknown', mixedSimulationMeeting = false, meetingStart, meetingEnd } = {},
) {
  const index = new Map(),
    ambiguous = new Set();
  for (const source of sources)
    for (const turn of source.turns || []) {
      if (index.has(turn.id)) ambiguous.add(turn.id);
      index.set(turn.id, { source, turn });
    }
  const actual = new Map(participants.filter((p) => p.attended === true).map((p) => [p.id, p])),
    accepted = [],
    review = [],
    rejected = [];
  for (const item of Array.isArray(draft?.items) ? draft.items : []) {
    const issues = [];
    if (!kinds.has(item.kind) || !Array.isArray(item.evidence) || !item.evidence.length) {
      review.push({ issues: ['MISSING_EVIDENCE_OR_KIND'] });
      continue;
    }
    const evidence = [];
    for (const e of item.evidence) {
      const record = index.get(e.turnId);
      if (
        !record ||
        ambiguous.has(e.turnId) ||
        typeof e.quote !== 'string' ||
        e.quote.trim() !== String(record.turn.text || '').trim()
      ) {
        issues.push('QUOTE_MISMATCH');
        continue;
      }
      const { source, turn } = record,
        p = actual.get(turn.speakerId);
      if (turn.self === true || p?.agent === true) {
        issues.push('AGENT_UTTERANCE');
        continue;
      }
      if (!p || !turn.speakerVerified || !timestamp(turn.at)) issues.push('SPEAKER_OR_TIME_UNVERIFIED');
      if (
        timestamp(turn.at) &&
        ((timestamp(meetingStart) && Date.parse(turn.at) < Date.parse(meetingStart)) ||
          (timestamp(meetingEnd) && Date.parse(turn.at) > Date.parse(meetingEnd)))
      )
        issues.push('OUTSIDE_MEETING_TIME');
      if (turn.needsAudioReview === true || turn.ambiguous === true) issues.push('AUDIO_REVIEW_REQUIRED');
      if (p?.external) issues.push('EXTERNAL_PARTICIPANT');
      if (source.coverage !== 'complete' || !['native_transcript', 'minutes_transcript'].includes(source.kind))
        issues.push('INCOMPLETE_OR_FALLBACK_SOURCE');
      // Scope is trusted adapter metadata, never the summarizer's self-declared confidence or label.
      const scope =
        turn.scopeVerified === true
          ? turn.scope
          : mixedSimulationMeeting
            ? 'unknown'
            : source.scopeVerified === true
              ? source.scope
              : defaultScope;
      if (scope !== 'production') issues.push(scope === 'simulation' ? 'SIMULATED_STATEMENT' : 'SCOPE_UNVERIFIED');
      evidence.push({
        turnId: turn.id,
        quote: e.quote.trim(),
        speakerId: turn.speakerId || null,
        at: turn.at || null,
        sourceId: source.id,
        sourceVersion: source.version || null,
        sourceHash: source.hash || digest(source.turns),
      });
    }
    if (!evidence.length || issues.includes('AGENT_UTTERANCE')) {
      rejected.push({ issues: [...new Set(issues)] });
      continue;
    }
    const text = evidence.map((e) => e.quote).join('\n');
    if (item.kind === 'decision' && !explicitDecision(text)) issues.push('DECISION_NOT_EXPLICIT');
    const verified = {
      id: digest([item.kind, evidence]),
      kind: item.kind,
      text,
      evidence,
      status: issues.length ? 'needs_review' : 'source_report',
      issues: [...new Set(issues)],
    };
    (issues.length ? review : accepted).push(verified);
  }
  return { accepted, review, rejected };
}
export function planSharing(statements, sources, participants) {
  const used = new Set(statements.flatMap((s) => s.evidence.map((e) => e.sourceId))),
    relevant = sources.filter((s) => used.has(s.id));
  const unknown =
    !statements.length ||
    !relevant.length ||
    relevant.some((s) => s.disclosure?.verified !== true || !Array.isArray(s.disclosure.viewers));
  const viewers = unknown
    ? []
    : participants
        .filter(
          (p) =>
            p.attended === true &&
            !p.agent &&
            !p.external &&
            relevant.every((s) => s.disclosure.viewers.includes(p.id)),
        )
        .map((p) => p.id);
  return {
    status: unknown ? 'needs_review' : 'planned',
    reuseOriginalAcl: relevant.map((s) => s.id),
    newSummary: {
      role: 'view',
      viewers: [...new Set(viewers)],
      includedStatementIds: statements.map((s) => s.id),
      publicLink: false,
    },
    excluded: participants.filter((p) => !viewers.includes(p.id)).map((p) => p.id),
    issues: unknown ? ['DISCLOSURE_AUDIENCE_UNKNOWN'] : [],
    execute: false,
  };
}
export function planWorldEvents(
  statements,
  mappings,
  objects,
  { meetingId, scopeId, sourceRevision, previousEventRefs = {} },
) {
  const events = [],
    review = [];
  for (const statement of statements) {
    const choices = mappings.filter((m) => m.statementId === statement.id);
    if (choices.length !== 1 || choices[0].ambiguous) {
      review.push({ statementId: statement.id, code: 'OBJECT_AMBIGUOUS_OR_MISSING' });
      continue;
    }
    const m = choices[0],
      object = objects.find((o) => o.id === m.objectId);
    if (
      !object ||
      !objectTypes.has(object.type) ||
      !Number.isSafeInteger(object.businessVersion) ||
      object.businessVersion < 1 ||
      object.businessVersion !== m.businessVersion ||
      object.visible !== true ||
      m.conflict
    ) {
      review.push({ statementId: statement.id, code: 'OBJECT_VERSION_PERMISSION_OR_CONFLICT' });
      continue;
    }
    const previous = previousEventRefs[statement.id];
    if (previous && typeof previous !== 'string') {
      review.push({ statementId: statement.id, code: 'PRIOR_RECEIPT_UNVERIFIED' });
      continue;
    }
    const subject = object.id + '@' + object.businessVersion,
      key = digest([scopeId, meetingId, sourceRevision, subject, statement.id]);
    events.push({
      key,
      status: 'draft',
      statementId: statement.id,
      sourceEvidence: statement.evidence,
      request: {
        category: previous ? 'correction' : 'meeting',
        subject_refs: [subject],
        occurred_at: statement.evidence.at(-1).at,
        content: {
          text: '会议源报告（不是正式生命周期确认）：\n' + statement.text,
          refs: previous ? ['event:' + previous] : [],
          artifacts: [],
        },
        ...(previous ? { supersedes_event_id: previous } : {}),
        declaration: {
          scene: subject,
          trigger: 'Nexus会后源事实回流 ' + meetingId,
          human_acceptance: { required: false },
        },
      },
      stateCandidate: {
        status: 'waiting_registered_schema_and_event_receipt',
        subject_ref: subject,
        sourceEventKey: key,
      },
      formalActions: [],
    });
  }
  return {
    events,
    review,
    execute: false,
    readback: { status: 'not_written' },
    nextMeetingReadback: { status: 'not_verified' },
  };
}
