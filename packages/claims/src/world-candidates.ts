import { createHash } from 'node:crypto';

export type Classification = 'fact' | 'decision' | 'suggestion' | 'question' | 'unknown';

export type PendingReason =
  | 'one_unambiguous_source_statement'
  | 'semantic_review'
  | 'classification_requires_decision'
  | 'target_ref'
  | 'target_ambiguous'
  | 'operation_requires_person_decision'
  | 'operation_and_field_conflict'
  | 'assignee_unknown'
  | 'operation'
  | 'field_key'
  | 'important_field_requires_person'
  | 'classification_conflicts_with_minutes'
  | 'date_value_unknown'
  | 'dependency_refs_unknown'
  | 'value'
  | 'occurred_at'
  | 'occurred_at_outside_meeting'
  | 'source_audio_review'
  | 'speaker_identity'
  | 'business_source_scope'
  | 'quote'
  | 'source_redaction_not_verified'
  | 'quote_requires_bounded_excerpt'
  | 'source_identity';

export type HandlerRole = 'maintainer' | 'source_authority' | 'responsible_authority' | 'source_author';

export type ClaimOperation =
  | { action_type: 'world_confirm_completion' }
  | { action_type: 'world_assign'; principal_id: string };

export type ClaimItem = {
  item_id: string;
  item_version: string;
  classification: Classification;
  target_ref: string | null;
  field_key: string | null;
  value: unknown;
  quote: string | null;
  occurred_at: string | null;
  locator: string | null;
  links: [];
  constraint: 'none';
  operation?: ClaimOperation;
};

export type ClaimOrigin = 'in_meeting' | 'after_meeting';

export type Claim = {
  origin: ClaimOrigin;
  status: 'ready' | 'needs_clarification';
  pending: PendingReason[];
  handler: { role: HandlerRole; notified: false };
  meeting_id: string;
  source_id: string | null;
  source_version: string | null;
  source_hash: string | null;
  source_evidence_ref: string | null;
  source_turn_id: string | null;
  lineage: unknown;
  source_ready_at: string | null;
  item: ClaimItem;
};

export type SourceTurn = {
  id: string;
  text?: string;
  at?: unknown;
  timeVerified?: boolean;
  needsAudioReview?: boolean;
  ambiguous?: boolean;
  speakerVerified?: boolean;
  speakerId?: string;
  self?: boolean;
  scopeVerified?: boolean;
  scope?: string;
};

export type MeetingSource = {
  id: string;
  version: string;
  hash?: string;
  readyAt?: string;
  turns: SourceTurn[];
  provenance?: { statementEvidenceReference?: string; lineage?: unknown };
};

export type Meeting = {
  id: string;
  startedAt?: string;
  endedAt?: string;
  participants?: { id: string; attended?: boolean; agent?: boolean; external?: boolean }[];
};

export type RawWorldCandidate = {
  classification?: unknown;
  target_ref?: unknown;
  field_key?: unknown;
  value?: unknown;
  operation?: { action_type?: unknown; principal_id?: unknown } | null;
};

export type CompiledItem = {
  summary?: string;
  semanticStatus?: string;
  proposedKind?: string;
  evidence?: { sourceId: string; sourceVersion: string; turnId: string; quote?: string }[];
};

export type ObjectCandidate = {
  ref: string;
  type?: string;
  responsible?: { principals?: { principal_type?: string; principal_id?: string }[] };
  fields?: { key: string; kind?: string }[];
};

export type WorldCandidateInput = {
  meeting: Meeting;
  sources: MeetingSource[];
  selector?: { topics?: { items?: { world?: RawWorldCandidate | null }[] }[] };
  topics?: { items?: CompiledItem[] }[];
  association?: {
    items?: {
      topicIndex: number;
      itemIndex: number;
      matches?: { ref: string }[];
      rejected?: { code: string }[];
    }[];
  };
  objectCandidates?: ObjectCandidate[];
  redact?: (text: string) => string;
  origin?: ClaimOrigin;
};

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,199}$/u;
const ref = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})@([1-9]\d*)$/iu;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const classifications = new Set<unknown>(['fact', 'decision', 'suggestion', 'question', 'unknown']);
const ordinary = new Set<string | null>([
  'state/current_state',
  'state/progress',
  'state/blockers',
  'state/materials',
  'record/progress',
]);

export const worldCandidateContract =
  '如有需要回流的明确进展，可在对应纪要item增加world:{classification:"fact|decision|suggestion|question|unknown",target_ref:"已给候选的精确ref或null",field_key:"准确字段或null",value:"与本item被复核summary完全一致的必要结论，材料位置可给原话明确包含的链接数组"}。仅真实普通进展、阻塞、产物可标fact；观点、因果推断、建议、请求或尚未办理的重要变更不能标fact。重要责任、计划、标准、日期、正式依赖或完成用decision候选，仍须本人办理。没有把握时留空或unknown，不从discussion/action标签推断。责任指派或正式完成可给operation:{action_type:"world_assign",principal_id:"已真实读取的人员UUID"}或operation:{action_type:"world_confirm_completion"}，只能classification=decision，field_key可null；未知受让人不得造UUID。正式depends_on可给value为已真实读取的Task ref数组，只列新增项即可，不搬整份旧关系。operation与字段改动不能混写。实际读取的日期字段可给原话明确出现的YYYY-MM-DD值，不将相对日期、未知或空白推成新日期；operation的value仍必须与本条摘要完全一致。item_id/item_version/quote/occurred_at由程序按真实来源填，不造ID或时间，不输出全量原稿。';

// A candidate uses one source statement. It never turns a minutes label into authority.
export function normalizeWorldCandidates({
  meeting,
  sources,
  selector,
  topics,
  association,
  objectCandidates = [],
  redact,
  origin = 'after_meeting',
}: WorldCandidateInput): Claim[] {
  const candidates: Claim[] = [];
  for (const [topicIndex, topic] of (selector?.topics || []).entries())
    for (const [itemIndex, raw] of (topic.items || []).entries()) {
      if (!raw.world) continue;
      const world = raw.world,
        compiled = topics?.[topicIndex]?.items?.[itemIndex],
        pending: PendingReason[] = [];
      const proofs = compiled?.evidence || [],
        proof = proofs.length === 1 ? proofs[0] : null;
      const source =
        proof && sources.find((source) => source.id === proof.sourceId && source.version === proof.sourceVersion);
      const turn = source?.turns.find((turn) => turn.id === proof?.turnId);
      if (!proof || !source || !turn) pending.push('one_unambiguous_source_statement');
      if (compiled?.semanticStatus !== 'supported') pending.push('semantic_review');
      const classification = (
        classifications.has(world.classification) ? world.classification : 'unknown'
      ) as Classification;
      if (classification === 'unknown' || classification === 'suggestion' || classification === 'question')
        pending.push('classification_requires_decision');
      const match = typeof world.target_ref === 'string' ? ref.exec(world.target_ref) : null;
      const associated = association?.items?.find(
        (row) => row.topicIndex === topicIndex && row.itemIndex === itemIndex,
      );
      const associations = associated?.matches || [];
      if (!match || !associations.some((item) => item.ref === world.target_ref)) pending.push('target_ref');
      if (associated?.rejected?.some((row) => row.code === 'TARGET_TITLE_AMBIGUOUS')) pending.push('target_ambiguous');
      const field = typeof world.field_key === 'string' && world.field_key.length <= 300 ? world.field_key : null;
      let operation: ClaimOperation | null = null;
      if (world.operation != null) {
        if (classification !== 'decision') pending.push('operation_requires_person_decision');
        if (field) pending.push('operation_and_field_conflict');
        const principalId = world.operation.principal_id;
        if (world.operation.action_type === 'world_confirm_completion' && Object.keys(world.operation).length === 1)
          operation = { action_type: 'world_confirm_completion' };
        else if (world.operation.action_type === 'world_assign') {
          const people = objectCandidates.flatMap((candidate) => candidate.responsible?.principals || []);
          if (
            typeof principalId !== 'string' ||
            !uuid.test(principalId) ||
            !people.some((person) => person.principal_type === 'human' && person.principal_id === principalId)
          )
            pending.push('assignee_unknown');
          else if (Object.keys(world.operation).some((key) => !['action_type', 'principal_id'].includes(key)))
            pending.push('operation');
          else operation = { action_type: 'world_assign', principal_id: principalId };
        } else pending.push('operation');
      } else if (!field) pending.push('field_key');
      if (classification === 'fact' && !ordinary.has(field)) pending.push('important_field_requires_person');
      if (classification === 'fact' && compiled?.proposedKind !== 'discussion')
        pending.push('classification_conflicts_with_minutes');
      const value = world.value;
      const dateField = objectCandidates
        .find((candidate) => candidate.ref === world.target_ref)
        ?.fields?.some((candidate) => candidate.key === field && candidate.kind === 'date');
      if (dateField && !world.operation) {
        if (
          classification !== 'decision' ||
          typeof value !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/u.test(value) ||
          !proof?.quote?.includes(value)
        )
          pending.push('date_value_unknown');
      } else if (field === 'depends_on' && !world.operation) {
        const known = new Set<unknown>(
          objectCandidates.filter((candidate) => candidate.type === 'Task').map((candidate) => candidate.ref),
        );
        if (
          classification !== 'decision' ||
          !Array.isArray(value) ||
          !value.length ||
          value.length > 50 ||
          value.some((value) => !known.has(value))
        )
          pending.push('dependency_refs_unknown');
      } else if (field === 'state/materials' && !world.operation) {
        if (
          !Array.isArray(value) ||
          !value.length ||
          value.length > 20 ||
          value.some((link) => {
            if (typeof link !== 'string' || !proof?.quote?.includes(link)) return true;
            try {
              const u = new URL(link);
              return (
                !['https:', 'http:'].includes(u.protocol) ||
                u.username ||
                u.password ||
                [...u.searchParams.keys()].some((k) => /token|secret|password|signature|^sig$|^key$|^x-amz-/iu.test(k))
              );
            } catch {
              return true;
            }
          })
        )
          pending.push('value');
      } else if (typeof value !== 'string' || !value.trim() || value.length > 4000 || value !== compiled?.summary)
        pending.push('value');
      const actualTime =
        turn?.timeVerified === true && typeof turn.at === 'string' && Number.isFinite(Date.parse(turn.at))
          ? turn.at
          : null;
      if (!actualTime) pending.push('occurred_at');
      if (
        actualTime &&
        ((meeting.startedAt && Date.parse(actualTime) < Date.parse(meeting.startedAt)) ||
          (meeting.endedAt && Date.parse(actualTime) > Date.parse(meeting.endedAt)))
      )
        pending.push('occurred_at_outside_meeting');
      if (turn?.needsAudioReview === true || turn?.ambiguous === true) pending.push('source_audio_review');
      if (
        turn?.speakerVerified !== true ||
        turn.self === true ||
        !meeting.participants?.some(
          (person) => person.id === turn.speakerId && person.attended === true && !person.agent && !person.external,
        )
      )
        pending.push('speaker_identity');
      if (turn?.scopeVerified !== true || turn.scope !== 'production') pending.push('business_source_scope');
      const quote = proof?.quote;
      if (typeof quote !== 'string' || !quote.trim() || quote.length > 2000 || quote !== turn?.text)
        pending.push('quote');
      if (typeof redact !== 'function') pending.push('source_redaction_not_verified');
      else if (typeof quote === 'string' && redact(quote) !== quote) pending.push('quote_requires_bounded_excerpt');
      if (!source || !identifier.test(source.id) || !identifier.test(source.version)) pending.push('source_identity');
      const itemId =
        'nexus:' +
        digest([
          meeting.id,
          source?.id || null,
          turn?.id || null,
          match?.[1] || null,
          operation?.action_type || world.operation?.action_type || field,
        ]);
      const handler: HandlerRole = pending.some((field) =>
        ['occurred_at', 'occurred_at_outside_meeting', 'source_redaction_not_verified'].includes(field),
      )
        ? 'maintainer'
        : pending.includes('business_source_scope')
          ? 'source_authority'
          : pending.includes('important_field_requires_person')
            ? 'responsible_authority'
            : 'source_author';
      candidates.push({
        origin,
        status: pending.length ? 'needs_clarification' : 'ready',
        pending: [...new Set(pending)],
        handler: { role: handler, notified: false },
        meeting_id: meeting.id,
        source_id: source?.id || null,
        source_version: source?.version || null,
        source_hash: source?.hash || null,
        source_evidence_ref: source?.provenance?.statementEvidenceReference || null,
        source_turn_id: turn?.id || null,
        lineage: source?.provenance?.lineage || null,
        source_ready_at: source?.readyAt || null,
        item: {
          item_id: itemId,
          item_version: source?.version || 'unknown',
          classification,
          target_ref: match ? (world.target_ref as string) : null,
          field_key: field,
          value: value ?? null,
          quote: typeof quote === 'string' && quote.length <= 2000 ? quote : null,
          occurred_at: actualTime,
          locator: source && turn ? 'feishu-verbatim:' + source.id + '/turn/' + turn.id : null,
          links: [],
          constraint: 'none',
          ...(operation ? { operation } : {}),
        },
      });
    }
  return candidates;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw Error('INVALID_JSON_VALUE');
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  if (
    ['undefined', 'function', 'symbol', 'bigint'].includes(typeof value) ||
    (typeof value === 'number' && !Number.isFinite(value))
  )
    throw Error('INVALID_JSON_VALUE');
  return value;
}

function digest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}
