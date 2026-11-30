import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const execute = promisify(execFile);
// Both the registered application and its user authorization belong to Nexus.
// Its app-specific user ID is verified against the registered Nexus phone,
// then checked again when the user completes OAuth authorization.
export const nexusMeetingIdentity = Object.freeze({
  appId: 'cli_0000000000000001',
  openId: 'ou_00000000000000000000000000000001',
  profile: 'nexus-meeting',
  configDir: process.env.NEXUS_FEISHU_CONFIG_DIR || join(homedir(), '.local/share/nexus-meeting-feishu'),
});
const failure = (code) => Object.assign(Error(code), { code });
export function nexusMeetingEnvironment(env = process.env, configDir = nexusMeetingIdentity.configDir) {
  const isolated = Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !key.startsWith('LARKSUITE_CLI_') && !['OPENCLAW_HOME', 'HERMES_HOME', 'LARK_CHANNEL'].includes(key),
    ),
  );
  return {
    ...isolated,
    LARKSUITE_CLI_CONFIG_DIR: configDir,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
  };
}
function readCommand(args) {
  const key = args.slice(0, 3).join(' ');
  const allowed =
    key === 'vc meeting get' ||
    key === 'calendar events get' ||
    key === 'calendar event.attendees list' ||
    [
      'vc +meeting-list-active',
      'calendar +agenda',
      'calendar +meeting',
      'im +messages-search',
      'im +chat-list',
      'im +chat-messages-list',
    ].includes(args.slice(0, 2).join(' ')) ||
    key === 'api GET /open-apis/vc/v1/bots/events' ||
    /^api GET \/open-apis\/im\/v1\/messages\/om_[A-Za-z0-9_]{6,80}$/.test(key);
  const positions = args.flatMap((arg, index) => (arg === '--as' ? [index] : []));
  return (
    allowed &&
    positions.length === 1 &&
    args[positions[0] + 1] === 'user' &&
    !args.some((arg) => /^--(?:profile|as)=/.test(arg) || arg === '--profile')
  );
}
export function createNexusMeetingCli({
  run = execute,
  readConfig = () => readFile(join(nexusMeetingIdentity.configDir, 'config.json'), 'utf8'),
  readIdentity = () => readFile(join(nexusMeetingIdentity.configDir, 'identity.json'), 'utf8'),
  env = process.env,
  clock = Date.now,
} = {}) {
  const options = { timeout: 12000, maxBuffer: 2 * 1024 * 1024, env: nexusMeetingEnvironment(env) };
  let verifiedAt = null,
    verifiedOpenId = null,
    verifying;
  const binding = async () => {
    let config, pin;
    try {
      config = JSON.parse(await readConfig());
      pin = JSON.parse(await readIdentity());
    } catch {
      throw failure('NEXUS_FEISHU_AUTH_REQUIRED');
    }
    if (pin.appId !== nexusMeetingIdentity.appId || pin.openId !== nexusMeetingIdentity.openId)
      throw failure('NEXUS_FEISHU_IDENTITY_MISMATCH');
    const apps = config.apps || [],
      app = apps[0];
    if (apps.length !== 1 || app.appId !== nexusMeetingIdentity.appId || app.name !== nexusMeetingIdentity.profile)
      throw failure('NEXUS_FEISHU_IDENTITY_MISMATCH');
    if (!app.users?.length) throw failure('NEXUS_FEISHU_AUTH_REQUIRED');
    if (app.users.length !== 1 || app.users[0].userOpenId !== pin.openId)
      throw failure('NEXUS_FEISHU_IDENTITY_MISMATCH');
    return pin.openId;
  };
  const invoke = async (args) => {
    try {
      const result = await run('lark-cli', ['--profile', nexusMeetingIdentity.profile, ...args], options);
      return JSON.parse(result.stdout);
    } catch (error) {
      // Keep only permission diagnostics needed by the calendar collector.
      // Command output, tokens, and source contents never enter thrown errors.
      let details;
      try {
        details = JSON.parse(error.stderr)?.error;
      } catch {}
      throw Object.assign(failure('NEXUS_FEISHU_READ_FAILED'), {
        stderr: JSON.stringify({ error: { code: details?.code, missing_scopes: details?.missing_scopes } }),
      });
    }
  };
  const verify = async () => {
    const openId = await binding();
    if (verifiedAt !== null && verifiedOpenId === openId && clock() - verifiedAt < 30000) return;
    if (verifying) {
      await verifying;
      return verify();
    }
    verifying = (async () => {
      const status = await invoke(['auth', 'status', '--json', '--verify']),
        user = status.identities?.user;
      if (status.appId !== nexusMeetingIdentity.appId || user?.openId !== openId)
        throw failure('NEXUS_FEISHU_IDENTITY_MISMATCH');
      if (user.tokenStatus === 'expired') throw failure('NEXUS_FEISHU_AUTH_REQUIRED');
      if (
        status.identity !== 'user' ||
        status.verified !== true ||
        user.verified !== true ||
        user.tokenStatus !== 'valid'
      )
        throw failure('NEXUS_FEISHU_IDENTITY_MISMATCH');
      verifiedAt = clock();
      verifiedOpenId = openId;
    })();
    try {
      await verifying;
    } finally {
      verifying = null;
    }
  };
  const cli = async (args) => {
    if (!readCommand(args)) throw failure('NEXUS_FEISHU_READ_ONLY');
    await verify();
    const result = await invoke(args);
    if (result.ok !== true || result.identity !== 'user') throw failure('NEXUS_FEISHU_READ_FAILED');
    return result.data;
  };
  cli.verify = verify;
  return cli;
}
