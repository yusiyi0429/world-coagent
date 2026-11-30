import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createNexusMeetingCli,
  nexusMeetingEnvironment,
  nexusMeetingIdentity,
} from '../packages/meeting/src/meeting-identity.mjs';
const expected = nexusMeetingIdentity;
const readIdentity = async () => JSON.stringify({ appId: expected.appId, openId: expected.openId });
const read = ['vc', '+meeting-list-active', '--as', 'user'];
const config = () => ({
  apps: [{ name: expected.profile, appId: expected.appId, users: [{ userOpenId: expected.openId }] }],
});
const status = () => ({
  appId: expected.appId,
  identity: 'user',
  verified: true,
  identities: { user: { openId: expected.openId, verified: true, tokenStatus: 'valid' } },
});
function fixture() {
  let now = 1000,
    binding = config(),
    identity = status();
  const calls = [];
  const cli = createNexusMeetingCli({
    clock: () => now,
    readIdentity,
    readConfig: async () => JSON.stringify(binding),
    env: {
      HOME: '/same-home',
      LARKSUITE_CLI_USER_ACCESS_TOKEN: 'operator-token',
      LARKSUITE_CLI_APP_ID: 'operator-app',
      LARKSUITE_CLI_PROFILE: 'operator',
      OPENCLAW_HOME: '/operator-agent',
    },
    run: async (binary, args, options) => {
      calls.push({ binary, args, env: options.env });
      return {
        stdout: JSON.stringify(
          args.includes('status') ? identity : { ok: true, identity: 'user', data: { meetings: [] } },
        ),
      };
    },
  });
  return {
    cli,
    calls,
    binding: (value) => (binding = value),
    identity: (value) => (identity = value),
    at: (value) => (now = value),
  };
}
test('meeting reads pin Nexus, the registered app, and the isolated config without inheriting credentials', async () => {
  const s = fixture();
  assert.deepEqual(await s.cli(read), { meetings: [] });
  assert.equal(s.calls.length, 2);
  for (const call of s.calls) {
    assert.equal(call.binary, 'lark-cli');
    assert.deepEqual(call.args.slice(0, 2), ['--profile', expected.profile]);
    assert.equal(call.env.LARKSUITE_CLI_CONFIG_DIR, expected.configDir);
    assert.equal(call.env.HOME, '/same-home');
    assert.equal(call.env.LARKSUITE_CLI_USER_ACCESS_TOKEN, undefined);
    assert.equal(call.env.LARKSUITE_CLI_APP_ID, undefined);
    assert.equal(call.env.LARKSUITE_CLI_PROFILE, undefined);
    assert.equal(call.env.OPENCLAW_HOME, undefined);
  }
});
test('missing, mixed, or operator accounts fail before any meeting or calendar request', async () => {
  for (const users of [
    [],
    [{ userOpenId: 'operator' }],
    [{ userOpenId: expected.openId }, { userOpenId: 'operator' }],
  ]) {
    const s = fixture(),
      binding = config();
    binding.apps[0].users = users;
    s.binding(binding);
    await assert.rejects(s.cli(read), {
      code: users.length ? 'NEXUS_FEISHU_IDENTITY_MISMATCH' : 'NEXUS_FEISHU_AUTH_REQUIRED',
    });
    assert.equal(s.calls.length, 0);
  }
});
test('a missing identity pin or an authorization from the old application cannot activate reads', async () => {
  let calls = 0;
  const missing = createNexusMeetingCli({
    readConfig: async () => JSON.stringify(config()),
    readIdentity: async () => {
      throw Error('missing');
    },
    run: async () => {
      calls++;
    },
  });
  await assert.rejects(missing(read), { code: 'NEXUS_FEISHU_AUTH_REQUIRED' });
  const old = config();
  old.apps[0].appId = 'cli_0000000000000002';
  const wrong = createNexusMeetingCli({
    readConfig: async () => JSON.stringify(old),
    readIdentity,
    run: async () => {
      calls++;
    },
  });
  await assert.rejects(wrong(read), { code: 'NEXUS_FEISHU_IDENTITY_MISMATCH' });
  assert.equal(calls, 0);
});
test('wrong verified principal, wrong app, or bot identity cannot supply meeting data', async () => {
  for (const change of [
    (s) => (s.identities.user.openId = 'operator'),
    (s) => (s.appId = 'other-app'),
    (s) => (s.identity = 'bot'),
    (s) => (s.verified = false),
  ]) {
    const s = fixture(),
      identity = status();
    change(identity);
    s.identity(identity);
    await assert.rejects(s.cli(read), { code: 'NEXUS_FEISHU_IDENTITY_MISMATCH' });
    assert.equal(s.calls.length, 1);
  }
});
test('expired Nexus authorization is reported separately without using the bot identity', async () => {
  const s = fixture(),
    identity = status();
  identity.identity = 'bot';
  identity.identities.user.tokenStatus = 'expired';
  delete identity.identities.user.verified;
  s.identity(identity);
  await assert.rejects(s.cli(read), { code: 'NEXUS_FEISHU_AUTH_REQUIRED' });
  assert.equal(s.calls.length, 1);
  s.identity(status());
  assert.deepEqual(await s.cli(read), { meetings: [] });
});
test('identity rotation is rejected even while the previous verification is cached', async () => {
  const s = fixture();
  await s.cli(read);
  const binding = config();
  binding.apps[0].users = [{ userOpenId: 'operator' }];
  s.binding(binding);
  await assert.rejects(s.cli(read), { code: 'NEXUS_FEISHU_IDENTITY_MISMATCH' });
  assert.equal(s.calls.length, 2);
});
test('concurrent reads share identity verification and renew it after thirty seconds', async () => {
  const s = fixture();
  await Promise.all([s.cli(read), s.cli(['calendar', '+agenda', '--as', 'user'])]);
  assert.equal(s.calls.filter((c) => c.args.includes('status')).length, 1);
  s.at(32000);
  const identity = status();
  identity.identities.user.openId = 'operator';
  s.identity(identity);
  await assert.rejects(s.cli(read), { code: 'NEXUS_FEISHU_IDENTITY_MISMATCH' });
  assert.equal(s.calls.filter((c) => c.args.includes('status')).length, 2);
});
test('only the meeting and calendar read surface is allowed; identity overrides are rejected', async () => {
  const s = fixture();
  for (const args of [
    ['calendar', 'events', 'delete', '--as', 'user'],
    ['api', 'POST', '/open-apis/vc/v1/bots/events', '--as', 'user'],
    ['api', 'GET', '/open-apis/drive/v1/files', '--as', 'user'],
    [...read, '--profile', 'operator'],
    [...read, '--as=bot'],
    [...read, '--as', 'bot'],
    ['vc', '+meeting-list-active', '--as', 'bot'],
  ])
    await assert.rejects(s.cli(args), { code: 'NEXUS_FEISHU_READ_ONLY' });
  assert.equal(s.calls.length, 0);
});
test('API failures preserve only permission diagnostics and never command output or tokens', async () => {
  const cli = createNexusMeetingCli({
    readIdentity,
    readConfig: async () => JSON.stringify(config()),
    run: async (binary, args) => {
      if (args.includes('status')) return { stdout: JSON.stringify(status()) };
      throw Object.assign(Error('private-token'), {
        stdout: 'private-content',
        stderr: JSON.stringify({
          error: { code: 99991679, missing_scopes: ['calendar:calendar.event:read'], message: 'private-token' },
        }),
      });
    },
  });
  await assert.rejects(cli(read), (error) => {
    assert.equal(error.code, 'NEXUS_FEISHU_READ_FAILED');
    assert.deepEqual(JSON.parse(error.stderr).error, {
      code: 99991679,
      missing_scopes: ['calendar:calendar.event:read'],
    });
    assert.doesNotMatch(JSON.stringify(error) + error.message, /private/);
    return true;
  });
  assert.equal(
    nexusMeetingEnvironment({ LARKSUITE_CLI_TENANT_ACCESS_TOKEN: 'secret' }).LARKSUITE_CLI_TENANT_ACCESS_TOKEN,
    undefined,
  );
});
