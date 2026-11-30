import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createNexusMeetingCli,
  nexusMeetingEnvironment,
  nexusMeetingIdentity,
} from '@nexus/meeting/meeting-identity.mjs';
import { effectDiagnostics } from './queue.mjs';
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_FILE = 'transcript.md';
const fail = (code) => Object.assign(Error(code), { code });
// Official v1.0.92 node-create emits this fixed progress line before its JSON error.
// Parse the entire remaining envelope; never search arbitrary text for a JSON substring.
export function parsePublicationCliError(stream) {
  if (typeof stream !== 'string' || stream.length > 262144) return null;
  let text = stream.trim(),
    prefixed = false;
  const prefix = /^Creating wiki node\.\.\.\r?\n/u.exec(text);
  if (prefix) {
    prefixed = true;
    text = text.slice(prefix[0].length).trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    parsed?.ok !== false ||
    parsed.identity !== 'user' ||
    !parsed.error ||
    typeof parsed.error !== 'object' ||
    Array.isArray(parsed.error)
  )
    return null;
  return { detail: parsed.error, prefixed };
}
const runFile = (file, args, options) =>
  new Promise((resolve, reject) => {
    const { input, ...opts } = options;
    const child = execFile(file, args, opts, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
const surfaces = {
  'wiki +node-get': ['--node-token'],
  'wiki +node-create': ['--parent-node-token', '--obj-type', '--title'],
  'docs +fetch': ['--doc', '--detail'],
  'docs +update': ['--doc', '--command', '--doc-format', '--content'],
  'drive +member-list': ['--token', '--type', '--perm-type'],
  'drive +member-add': [
    '--token',
    '--type',
    '--perm-type',
    '--member-id',
    '--member-type',
    '--perm',
    '--need-notification=false',
    '--yes',
  ],
  'vc meeting get': ['--params'],
  'note +detail': ['--note-id'],
  'note +transcript': ['--note-id', '--output'],
  'im +messages-send': ['--user-id', '--text', '--idempotency-key'],
  'im +messages-mget': ['--message-ids', '--no-reactions'],
};
function check(args) {
  const key = args.slice(0, 3).join(' ') === 'vc meeting get' ? 'vc meeting get' : args.slice(0, 2).join(' '),
    expected =
      key === 'wiki +node-create' && args.includes('--space-id')
        ? ['--space-id', '--obj-type', '--title']
        : surfaces[key];
  if (!expected) throw fail('PUBLICATION_COMMAND_REJECTED');
  const values = {},
    allowed = new Set([
      ...expected,
      ...(key === 'docs +fetch' && args.includes('--doc-format') ? ['--doc-format'] : []),
      '--as',
      '--format',
    ]);
  for (let i = key.split(' ').length; i < args.length; i++) {
    const name = args[i];
    if (!allowed.has(name) || Object.hasOwn(values, name)) throw fail('PUBLICATION_COMMAND_REJECTED');
    values[name] = ['--yes', '--need-notification=false', '--no-reactions'].includes(name) ? true : args[++i];
    if (values[name] === undefined || (typeof values[name] === 'string' && values[name].startsWith('--')))
      throw fail('PUBLICATION_COMMAND_REJECTED');
  }
  if ([...allowed].some((k) => !Object.hasOwn(values, k)) || values['--as'] !== 'user' || values['--format'] !== 'json')
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (
    (key === 'wiki +node-create' && values['--obj-type'] !== 'docx') ||
    (key === 'docs +fetch' && values['--detail'] !== 'full') ||
    (key === 'docs +update' &&
      (values['--command'] !== 'append' || values['--doc-format'] !== 'xml' || values['--content'] !== '-'))
  )
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (key === 'wiki +node-create' && Object.hasOwn(values, '--space-id') && !/^\d{15,22}$/u.test(values['--space-id']))
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (
    key === 'im +messages-send' &&
    (!/^ou_[A-Za-z0-9_]+$/u.test(values['--user-id']) ||
      !/^after-[a-f0-9]{40}$/u.test(values['--idempotency-key']) ||
      typeof values['--text'] !== 'string' ||
      values['--text'].length > 1000 ||
      !values['--text'].startsWith('会议纪要已整理：') ||
      !/^https:\/\/example\.feishu\.cn\/wiki\/[A-Za-z0-9]+$/u.test(values['--text'].split('\n').at(-1)))
  )
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (key === 'im +messages-mget' && !/^om_[A-Za-z0-9_]+$/u.test(values['--message-ids']))
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (
    key.startsWith('drive ') &&
    (values['--type'] !== 'wiki' ||
      values['--perm-type'] !== 'single_page' ||
      (key.endsWith('+member-add') &&
        (values['--perm'] !== 'view' ||
          values['--member-type'] !== 'openid' ||
          !/^ou_[A-Za-z0-9_]+$/u.test(values['--member-id']))))
  )
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (key === 'docs +fetch' && values['--doc-format'] && !['xml', 'markdown'].includes(values['--doc-format']))
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (
    key === 'note +transcript' &&
    (!/^\d{15,22}$/u.test(values['--note-id']) || values['--output'] !== TRANSCRIPT_FILE)
  )
    throw fail('PUBLICATION_COMMAND_REJECTED');
  if (key === 'vc meeting get') {
    let p;
    try {
      p = JSON.parse(values['--params']);
    } catch {
      throw fail('PUBLICATION_COMMAND_REJECTED');
    }
    if (
      !p ||
      Object.keys(p).sort().join(',') !== 'meeting_id,user_id_type,with_participants' ||
      !/^\d{15,22}$/u.test(p.meeting_id || '') ||
      p.user_id_type !== 'open_id' ||
      p.with_participants !== true
    )
      throw fail('PUBLICATION_COMMAND_REJECTED');
  }
  return key;
}
// Uses the deployed watcher's environment and pinned, dedicated Nexus config.
// This does not broaden the existing read-only meeting CLI surface.
export function createNexusPublicationCli({
  env = process.env,
  configDir = nexusMeetingIdentity.configDir,
  allowWrites = false,
  allowNotifications = false,
  allowedRootSpaceIds = [],
  run = runFile,
  readConfig = () => readFile(join(configDir, 'config.json'), 'utf8'),
  readIdentity = () => readFile(join(configDir, 'identity.json'), 'utf8'),
} = {}) {
  if (
    !Array.isArray(allowedRootSpaceIds) ||
    allowedRootSpaceIds.some((id) => typeof id !== 'string' || !/^\d{15,22}$/u.test(id))
  )
    throw fail('PUBLICATION_ROOT_ALLOWLIST_INVALID');
  const roots = new Set(allowedRootSpaceIds);
  const isolated = nexusMeetingEnvironment(env, configDir),
    guard = createNexusMeetingCli({
      env: isolated,
      readConfig,
      readIdentity,
      run: (file, args, options) => run(file, args, { ...options, env: isolated }),
    });
  return async (args, { input, signal } = {}) => {
    signal?.throwIfAborted();
    const command = check(args),
      writing = ['wiki +node-create', 'docs +update', 'drive +member-add', 'im +messages-send'].includes(command);
    if (command === 'im +messages-send' && allowNotifications !== true)
      throw Object.assign(fail('MINUTES_NOTIFICATIONS_DISABLED'), { executionStatus: 'not_started' });
    if (
      command === 'wiki +node-create' &&
      args.includes('--space-id') &&
      !roots.has(args[args.indexOf('--space-id') + 1])
    )
      throw Object.assign(fail('PUBLICATION_ROOT_SPACE_NOT_ALLOWED'), { executionStatus: 'not_started' });
    if (writing && allowWrites !== true)
      throw Object.assign(fail('NEXUS_PUBLICATION_WRITES_DISABLED'), { executionStatus: 'not_started' });
    try {
      await guard.verify();
    } catch (error) {
      if (writing) error.executionStatus = 'not_started';
      throw error;
    }
    signal?.throwIfAborted();
    const transcriptDir = command === 'note +transcript' ? await mkdtemp(join(tmpdir(), 'nexus-verbatim-')) : null;
    try {
      let result;
      try {
        result = await run('lark-cli', ['--profile', nexusMeetingIdentity.profile, ...args], {
          env: isolated,
          input,
          signal,
          timeout: 45000,
          maxBuffer: 8 * 1024 * 1024,
          ...(transcriptDir ? { cwd: transcriptDir } : {}),
        });
      } catch (error) {
        let acknowledged;
        try {
          acknowledged = JSON.parse(error.stdout);
        } catch {}
        if (writing && acknowledged?.ok === true && acknowledged.identity === 'user') return acknowledged;
        if (signal?.aborted) signal.throwIfAborted();
        const diagnostic = parsePublicationCliError(error.stderr) || parsePublicationCliError(error.stdout),
          detail = diagnostic?.detail;
        throw Object.assign(
          fail('NEXUS_PUBLICATION_CLI_FAILED'),
          effectDiagnostics({
            code: 'NEXUS_PUBLICATION_CLI_FAILED',
            missingScopes: detail?.missing_scopes || [],
            executionStatus:
              writing && error.code === 3 && detail?.subtype === 'missing_scope' && !diagnostic.prefixed
                ? 'not_started'
                : 'unknown',
            exitCode: Number.isSafeInteger(error.code) ? error.code : null,
            apiCode: detail?.code ?? null,
            subtype: detail?.subtype ?? null,
          }),
        );
      }
      // A completed write acknowledgement must reach the durable effect ledger.
      // The publisher checks cancellation before any subsequent content/ACL call.
      if (!writing) signal?.throwIfAborted();
      let parsed;
      try {
        parsed = JSON.parse(result.stdout);
      } catch {
        throw fail('NEXUS_PUBLICATION_RESPONSE_INVALID');
      }
      if (parsed.ok !== true || parsed.identity !== 'user')
        throw Object.assign(
          fail('NEXUS_PUBLICATION_CLI_FAILED'),
          effectDiagnostics({
            code: 'NEXUS_PUBLICATION_CLI_FAILED',
            missingScopes: parsed.error?.missing_scopes || [],
            apiCode: parsed.error?.code ?? null,
            subtype: parsed.error?.subtype ?? null,
          }),
        );
      if (transcriptDir) {
        const path = join(transcriptDir, TRANSCRIPT_FILE);
        const data = parsed.data;
        const expectedNote = args[args.indexOf('--note-id') + 1];
        if (
          data?.note_id !== expectedNote ||
          data.transcript_format !== 'markdown' ||
          !Number.isSafeInteger(data.size_bytes) ||
          data.size_bytes < 1 ||
          data.size_bytes > MAX_TRANSCRIPT_BYTES
        )
          throw fail('UNIFIED_TRANSCRIPT_INVALID');
        const file = await lstat(path).catch(() => null);
        if (!file?.isFile() || file.size !== data.size_bytes) throw fail('UNIFIED_TRANSCRIPT_INVALID');
        data.content = await readFile(path, { encoding: 'utf8', signal });
      }
      return parsed;
    } finally {
      if (transcriptDir) await rm(transcriptDir, { recursive: true, force: true });
    }
  };
}
