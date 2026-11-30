import { type FailureModel, requestWorld, type WorldClient, type WorldRequest } from './client.ts';

export const SELECTION_HEADER = 'If-World-Source-Selection';

export type SourceBinding = { scope_id: string; principal_id: string };

export type SourceGrant = { selection_id: string; selection_version: number };

export type SourceConnection = {
  binding?: SourceBinding;
  grant?: SourceGrant;
  selection?: {
    choice?: {
      source?: { source_id?: string };
      version_scope?: string;
      selected_snapshot?: string;
      target_task_ids?: string[];
    };
  };
  write_available?: boolean;
};

export type ImportRow = {
  import_id: string;
  binding?: SourceBinding;
  source_item_id: string;
  source_version: string;
  version: number;
  status: string;
  retryable?: boolean;
  result?: { readback?: string };
  handler?: unknown;
};

export type Verification = { recorded?: boolean; readback?: string; requires_governance_confirmation?: boolean };

export type ImportResult = {
  import: ImportRow;
  source_authorization_current?: boolean;
  task_verification?: Verification | null;
  fact_verification?: Verification | null;
  decision_verification?: Verification | null;
};

export type ImportSubmission = { imports: ImportRow[] };

export type ImportPost = { path: string; body: unknown; selection: string; signal?: AbortSignal | undefined };

export type ImportRetry = {
  importId: string;
  expectedVersion: number;
  selection: string;
  signal?: AbortSignal | undefined;
};

const SOURCES_PATH = '/v1/world-service/sources';
const SOURCE_TIMEOUT_MS = 30_000;
const ERROR_CODE = /^[A-Z0-9_]{1,100}$/u;

const sourceFailure: FailureModel = {
  httpCode: (_status, body) => {
    const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
    return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'WORLD_RETURN_HTTP_FAILED';
  },
  unreachableCode: 'WORLD_RETURN_RESPONSE_UNKNOWN',
  invalidBodyCode: 'WORLD_RETURN_RESPONSE_INVALID',
};

export function selectionOf(grant: SourceGrant): string {
  return grant.selection_id + '@' + grant.selection_version;
}

export function importPath(correctsImportId?: string | null): string {
  return correctsImportId ? '/imports/' + correctsImportId + '/correct' : '/imports';
}

export async function getSourceConnection(client: WorldClient, signal?: AbortSignal): Promise<SourceConnection> {
  return (await source(client, { method: 'GET', path: '/connection', signal })) as SourceConnection;
}

export async function getImportResult(
  client: WorldClient,
  importId: string,
  signal?: AbortSignal,
): Promise<ImportResult> {
  return (await source(client, { method: 'GET', path: '/imports/' + importId + '/result', signal })) as ImportResult;
}

export async function postImport(
  client: WorldClient,
  { path, body, selection, signal }: ImportPost,
): Promise<ImportSubmission> {
  const headers = { [SELECTION_HEADER]: selection };
  return (await source(client, { method: 'POST', path, body, headers, signal })) as ImportSubmission;
}

export async function retryImport(
  client: WorldClient,
  { importId, expectedVersion, selection, signal }: ImportRetry,
): Promise<unknown> {
  return source(client, {
    method: 'POST',
    path: '/imports/' + importId + '/retry',
    body: { expected_version: expectedVersion },
    headers: { [SELECTION_HEADER]: selection },
    signal,
  });
}

function source(client: WorldClient, request: Omit<WorldRequest, 'timeoutMs' | 'failure'>) {
  return requestWorld(client, {
    ...request,
    path: SOURCES_PATH + request.path,
    timeoutMs: SOURCE_TIMEOUT_MS,
    failure: sourceFailure,
  });
}
