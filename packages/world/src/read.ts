import { type FailureModel, requestWorld, type WorldClient, WorldError } from './client.ts';

export type Lifecycle = { display_name?: string };

export type ObjectHeader = {
  object_id: string;
  object_type: string;
  version: number;
  revision_id: string;
  title: string;
  lifecycle?: Lifecycle;
  contract_version?: string;
  domain_id?: string;
};

export type ObjectPage = { items: ObjectHeader[]; next_cursor?: string | null };

export type ObjectQuery = { type: string; limit: number; period?: string | undefined; cursor?: string | null };

export type BlockComponent = { id: string; type?: string; text?: string; attributes?: { entries?: { at?: string }[] } };

export type ContentBlock = {
  id: string;
  display_name?: string;
  text?: string;
  type?: string;
  components?: BlockComponent[];
  value?: { text?: string; components?: BlockComponent[] };
};

export type WorldObject = {
  business?: {
    object_id: string;
    object_type?: string;
    domain_id?: string;
    version: number;
    revision_id: string;
    title: string;
    attributes?: { unit_kind?: string };
    candidate?: boolean;
    formal?: unknown;
    plan_confirmation?: unknown;
    pending_change?: unknown;
    blocks?: ContentBlock[];
    relations?: { field: string; value?: { object_id?: string } }[];
  };
  identity?: { responsible?: { principals?: { display_name?: string }[] } };
  protocol?: { contract_version?: string; record_origin?: string };
  records?: {
    lifecycle?: Lifecycle;
    latest_state?: { object_id?: string; version?: number; as_of?: string; blocks?: ContentBlock[] };
  };
};

export type WorldEvent = {
  id?: string;
  event_id: string;
  kind: string;
  occurred_at: string;
  content?: { text?: string };
  withdrawn_by?: unknown[];
  principal?: { display_name?: string };
};

export type ObjectEvents = { events?: WorldEvent[]; data?: { events?: WorldEvent[] } };

export type ObjectContextRequest = {
  question: string;
  budget: { max_chars: number; max_events_per_object: number };
  recent_days: number;
};

export type ObjectContext = { markdown: string; context_pack?: { markdown?: string } };

export type CompanyContextRequest = {
  question: string;
  object_limit?: number;
  max_chars?: number;
  recent_days?: number;
  max_events_per_object?: number;
  cursor?: string;
};

export type CompanyMaterial = {
  object_id: string;
  version: number;
  revision_id: string;
  ref: string;
  title?: string;
  lifecycle?: unknown;
  formal?: unknown;
  responsible?: unknown;
};

export type CompanyContext = {
  interface_version: (typeof COMPANY_CONTEXT_VERSIONS)[number];
  observed_at?: string;
  scope: { scope_id: string };
  retrieval: { scanned_headers: number; next_cursor: string | null };
  gaps: { reason: string }[];
  context_pack: { markdown: string; materials: CompanyMaterial[] };
};

const CONTRACT_VERSIONS = ['tkos.world/0.2', 'tkos.world/0.3', 'world/0.2', 'world/0.3'] as const;
const COMPANY_CONTEXT_VERSIONS = ['tkos.world-company-context/0.1', 'world-company-context/0.1'] as const;

const READ_TIMEOUT_MS = 15_000;
const COMPANY_CONTEXT_TIMEOUT_MS = 25_000;
const MAX_CONTEXT_CHARS = 80_000;
const MAX_COMPANY_CONTEXT_CHARS = 200_000;
const MAX_COMPANY_QUESTION_CHARS = 2000;
const MAX_CURSOR_CHARS = 4096;
const OBJECT_ID = /^[a-f0-9-]{36}$/;
const SCOPE_ID = /^[a-f0-9-]{36}$/;

const objectFailure: FailureModel = { message: '本体读取失败', httpCode: (status) => 'WORLD_HTTP_' + status };
const contextFailure: FailureModel = {
  message: '本体上下文读取失败',
  httpCode: (status) => 'WORLD_CONTEXT_HTTP_' + status,
};
const companyFailure: FailureModel = {
  message: '公司全局资料读取失败',
  httpCode: (status) => 'WORLD_COMPANY_CONTEXT_HTTP_' + status,
};

export async function listObjects(client: WorldClient, query: ObjectQuery, signal?: AbortSignal): Promise<ObjectPage> {
  const search = new URLSearchParams({
    type: query.type,
    limit: String(query.limit),
    ...(query.period ? { period: query.period } : {}),
    ...(query.cursor ? { cursor: query.cursor } : {}),
  });
  const page = unwrap(await read(client, '/v1/world/objects?' + search, signal)) as ObjectPage;
  if (!Array.isArray(page.items)) throw Error('本体清单格式不符');
  return page;
}

export async function getObject(client: WorldClient, objectId: string, signal?: AbortSignal): Promise<WorldObject> {
  return unwrap(await read(client, objectPath(objectId), signal)) as WorldObject;
}

export async function getObjectEvents(
  client: WorldClient,
  objectId: string,
  signal?: AbortSignal,
): Promise<ObjectEvents> {
  return unwrap(await read(client, objectPath(objectId) + '/events', signal)) as ObjectEvents;
}

export async function getObjectContext(
  client: WorldClient,
  objectId: string,
  request: ObjectContextRequest,
  signal?: AbortSignal,
): Promise<ObjectContext> {
  const body = await requestWorld(client, {
    method: 'POST',
    path: objectPath(objectId) + '/context',
    body: request,
    timeoutMs: READ_TIMEOUT_MS,
    signal,
    failure: contextFailure,
  });
  const result = unwrap(body) as ObjectContext;
  const markdown = result.context_pack?.markdown || result.markdown;
  if (typeof markdown !== 'string' || !markdown.trim() || markdown.length > MAX_CONTEXT_CHARS)
    throw Error('本体上下文格式不符');
  return { ...result, markdown };
}

export async function getCompanyContext(
  client: WorldClient,
  request: CompanyContextRequest,
  signal?: AbortSignal,
): Promise<CompanyContext> {
  if (
    typeof request.question !== 'string' ||
    !request.question.trim() ||
    request.question.length > MAX_COMPANY_QUESTION_CHARS
  )
    throw Error('请给出2000字以内的具体公司问题');
  const body = await requestWorld(client, {
    method: 'POST',
    path: '/v1/world/company-context',
    body: request,
    timeoutMs: COMPANY_CONTEXT_TIMEOUT_MS,
    signal,
    failure: companyFailure,
  });
  const result = unwrap(body) as CompanyContext;
  if (
    !isKnown(COMPANY_CONTEXT_VERSIONS, result.interface_version) ||
    !SCOPE_ID.test(result.scope?.scope_id || '') ||
    !Array.isArray(result.context_pack?.materials) ||
    typeof result.context_pack.markdown !== 'string' ||
    result.context_pack.markdown.length > MAX_COMPANY_CONTEXT_CHARS ||
    !Number.isInteger(result.retrieval?.scanned_headers) ||
    !(
      result.retrieval.next_cursor === null ||
      (typeof result.retrieval.next_cursor === 'string' && result.retrieval.next_cursor.length <= MAX_CURSOR_CHARS)
    ) ||
    !Array.isArray(result.gaps)
  )
    throw Error('公司全局资料格式不符');
  return result;
}

export function isKnownContractVersion(version: unknown): boolean {
  return isKnown(CONTRACT_VERSIONS, version);
}

function isKnown(versions: readonly string[], version: unknown) {
  return typeof version === 'string' && versions.includes(version);
}

function read(client: WorldClient, path: string, signal: AbortSignal | undefined) {
  return requestWorld(client, { method: 'GET', path, timeoutMs: READ_TIMEOUT_MS, signal, failure: objectFailure });
}

function objectPath(objectId: string) {
  if (!OBJECT_ID.test(objectId)) throw new WorldError('WORLD_OBJECT_ID_INVALID', { message: '本体读取路径不允许' });
  return '/v1/world/objects/' + objectId;
}

function unwrap(body: unknown): unknown {
  const envelope = body as { data?: unknown } | null;
  return envelope?.data || body;
}
