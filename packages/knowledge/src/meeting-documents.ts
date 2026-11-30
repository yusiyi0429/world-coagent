import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { attachmentFormat, extractAttachmentText } from './meeting-attachment-text.ts';
import type { Source } from './types.ts';

export type DocumentRef = {
  kind: string;
  token: string;
  url?: string;
  title?: string;
  size?: number | string;
  calendarId?: string;
  eventId?: string;
};
export type MeetingDocument = {
  objectId: string;
  version: string;
  title: string | undefined;
  text: string;
  contentDigest: string;
  truncated: boolean;
};
export type CliRunner = (args: string[], signal?: AbortSignal, options?: { cwd?: string }) => Promise<unknown>;
type CliReply = { ok?: unknown; identity?: unknown; data?: unknown };
type WikiNode = { obj_type?: string; obj_token: string };
type FetchedDocument = { document_id?: string; content?: unknown; revision_id?: unknown; title?: string };
type CliData = WikiNode & { node?: WikiNode; document?: FetchedDocument };
type CliFailure = {
  ok?: unknown;
  identity?: unknown;
  error?: { retryable?: unknown; type?: unknown; subtype?: unknown; retry_after_seconds?: unknown };
};
const execute = promisify(execFile),
  hash = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const tokenPattern = /^[A-Za-z0-9_-]{5,128}$/;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const ATTACHMENT_RETRY_DELAY_MS = 300;
const attachmentError = (code: string) => Object.assign(Error('Meeting attachment unavailable to Nexus'), { code });
function attachmentRetryDelay(error: unknown) {
  const { code, stderr } = (error ?? {}) as { code?: unknown; stderr?: unknown };
  if (typeof code === 'string' && ['ECONNRESET', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE'].includes(code))
    return ATTACHMENT_RETRY_DELAY_MS;
  if (typeof stderr !== 'string' || stderr.length > 16_384) return null;
  let response: CliFailure | null;
  try {
    response = JSON.parse(stderr);
  } catch {
    return null;
  }
  const detail = response?.error;
  if (response?.ok !== false || response.identity !== 'bot' || detail?.retryable !== true) return null;
  const eligible = detail.type === 'network' || (detail.type === 'api' && detail.subtype === 'rate_limit');
  if (!eligible) return null;
  const delay = Number(detail.retry_after_seconds ?? 0) * 1000;
  if (!Number.isFinite(delay) || delay < 0 || delay > 1000) return null;
  return Math.max(ATTACHMENT_RETRY_DELAY_MS, delay);
}
export function documentReference(value: string | undefined): DocumentRef | null {
  try {
    const url = new URL(String(value));
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !/(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)
    )
      return null;
    const match = url.pathname.match(/^\/(docx|wiki|docs|sheets|slides|base|file)\/([A-Za-z0-9_-]{5,128})\/?$/);
    if (!match) return null;
    return { kind: match[1], token: match[2], url: url.origin + '/' + match[1] + '/' + match[2] };
  } catch {
    return null;
  }
}

// Exact, meeting-linked documents only. No catalog search, linked-page crawl,
// personal identity fallback, or persistent private-content cache.
export class MeetingDocumentReader {
  run: CliRunner;

  constructor({ binary = process.env.NEXUS_LARK_CLI || 'lark-cli', run }: { binary?: string; run?: CliRunner } = {}) {
    this.run =
      run ||
      ((args, signal, options = {}) => {
        const env: NodeJS.ProcessEnv = { ...process.env, LARKSUITE_CLI_NO_UPDATE_CHECK: '1' };
        delete env.LARKSUITE_CLI_APP_ID;
        delete env.LARKSUITE_CLI_APP_SECRET;
        return execute(binary, args, { signal, timeout: 18000, maxBuffer: 3 * 1024 * 1024, env, ...options }).then(
          (r) => r.stdout,
        );
      });
  }
  async cli(args: string[], signal: AbortSignal | undefined): Promise<CliData> {
    signal?.throwIfAborted();
    try {
      const raw = await this.run(['--profile', 'nexus-meeting-reader', ...args, '--as', 'bot'], signal);
      const result = (typeof raw === 'string' ? JSON.parse(raw) : raw) as CliReply;
      if (result.ok !== true || result.identity !== 'bot') throw Error('Document reader identity or access rejected');
      return result.data as CliData;
    } catch (error) {
      signal?.throwIfAborted();
      // Never include command stdout/stderr, document text or credentials in logs.
      throw Object.assign(Error('Meeting document unavailable to Nexus'), { code: 'MEETING_DOCUMENT_UNAVAILABLE' });
    }
  }
  async resolve(ref: DocumentRef, signal: AbortSignal | undefined) {
    if (!tokenPattern.test(ref.token) || !['docx', 'wiki'].includes(ref.kind))
      throw Object.assign(Error('Unsupported meeting document'), { code: 'MEETING_DOCUMENT_UNSUPPORTED' });
    if (ref.kind === 'docx') return ref.token;
    const data = await this.cli(['wiki', '+node-get', '--node-token', ref.token], signal),
      node = data.node || data;
    if (node.obj_type !== 'docx' || !tokenPattern.test(node.obj_token))
      throw Object.assign(Error('Unsupported linked wiki content'), { code: 'MEETING_DOCUMENT_UNSUPPORTED' });
    return node.obj_token;
  }
  async downloadAttachment(ref: DocumentRef, signal: AbortSignal | undefined) {
    const size = Number(ref.size);
    if (!ref.calendarId || !ref.eventId || !tokenPattern.test(ref.token) || !attachmentFormat(ref.title))
      throw attachmentError('MEETING_DOCUMENT_UNSUPPORTED');
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ATTACHMENT_BYTES)
      throw attachmentError('MEETING_ATTACHMENT_SIZE');
    const cwd = await mkdtemp(join(tmpdir(), 'nexus-meeting-attachment-'));
    const filename = 'material.' + attachmentFormat(ref.title);
    const path = join(cwd, filename);
    const args = [
      '--profile',
      'nexus-meeting-reader',
      'api',
      'GET',
      '/open-apis/drive/v1/medias/' + ref.token + '/download',
      '--output',
      filename,
      '--as',
      'bot',
    ];
    try {
      let raw: unknown;
      try {
        raw = await this.run(args, signal, { cwd });
      } catch (error) {
        signal?.throwIfAborted();
        const delay = attachmentRetryDelay(error);
        if (delay === null) throw error;
        await rm(path, { force: true });
        await wait(delay, undefined, { signal });
        raw = await this.run(args, signal, { cwd });
      }
      const receipt = (typeof raw === 'string' ? JSON.parse(raw) : raw) as CliReply;
      const actual = (await stat(path)).size;
      if (
        receipt.ok === false ||
        (receipt.identity && receipt.identity !== 'bot') ||
        actual !== size ||
        actual > MAX_ATTACHMENT_BYTES
      )
        throw attachmentError('MEETING_ATTACHMENT_INTEGRITY');
      return await readFile(path, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as { code?: unknown } | null | undefined)?.code === 'MEETING_ATTACHMENT_INTEGRITY') throw error;
      throw attachmentError('MEETING_DOCUMENT_UNAVAILABLE');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  async read(ref: DocumentRef, { signal }: { signal?: AbortSignal } = {}): Promise<MeetingDocument> {
    if (ref.kind === 'file') {
      const bytes = await this.downloadAttachment(ref, signal);
      const digest = hash(bytes);
      try {
        const extracted = await extractAttachmentText(bytes, attachmentFormat(ref.title), { signal });
        return { objectId: ref.token, version: digest, title: ref.title, contentDigest: digest, ...extracted };
      } catch {
        signal?.throwIfAborted();
        throw attachmentError('MEETING_ATTACHMENT_NO_TEXT');
      }
    }
    const objectId = await this.resolve(ref, signal);
    const data = await this.cli(['docs', '+fetch', '--doc', objectId, '--doc-format', 'markdown'], signal),
      doc = data.document;
    if (
      !doc ||
      (doc.document_id && doc.document_id !== objectId) ||
      typeof doc.content !== 'string' ||
      !doc.content.trim() ||
      !/^\d+$/.test(String(doc.revision_id))
    )
      throw Object.assign(Error('Invalid meeting document'), { code: 'MEETING_DOCUMENT_INVALID' });
    const text = doc.content.slice(0, 14000);
    return {
      objectId,
      version: String(doc.revision_id),
      title: String(doc.title || ref.title || '会议关联文档').slice(0, 200),
      text,
      contentDigest: hash(doc.content),
      truncated: doc.content.length > text.length,
    };
  }
  async validate(ref: DocumentRef, source: Source, { signal }: { signal?: AbortSignal } = {}) {
    if (ref.kind === 'file')
      return (
        ref.token === source.documentId && hash(await this.downloadAttachment(ref, signal)) === source.contentDigest
      );
    const id = await this.resolve(ref, signal);
    if (id !== source.documentId) return false;
    const data = await this.cli(['api', 'GET', '/open-apis/docx/v1/documents/' + id], signal);
    return String(data.document?.revision_id) === String(source.documentVersion);
  }
}
