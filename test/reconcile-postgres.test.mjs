import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/reconcile-postgres.mjs', import.meta.url));

test('对账工具公开 SQL 覆盖逐会议水位、修订链、实例映射、checkpoint 与 unknown 状态', async () => {
  const source = await import('node:fs/promises').then(({ readFile }) => readFile(script, 'utf8'));
  for (const required of [
    'GROUP BY m.id',
    'revision_of',
    'meeting_instance_id',
    'relay_checkpoints',
    "status = 'unknown'",
    'meeting_details',
  ])
    assert.equal(source.includes(required), true, required);
});

test('对账工具缺配置时结构化失败且不输出堆栈', () => {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_MIGRATION_URL: '', POSTGRES_MIGRATION_URL_FILE: '', NEXUS_ACCOUNT_ID: '' },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr.trim()), { type: 'reconcile.failed', code: 'RECONCILE_NOT_CONFIGURED' });
});

test('对账工具拒绝未要求 TLS 的连接串', () => {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      POSTGRES_RECONCILE_URL: 'postgres://host/db',
      POSTGRES_RECONCILE_URL_FILE: '',
      POSTGRES_MIGRATION_URL: '',
      POSTGRES_MIGRATION_URL_FILE: '',
      NEXUS_ACCOUNT_ID: 'acct',
    },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr.trim()), { type: 'reconcile.failed', code: 'RECONCILE_NOT_CONFIGURED' });
  assert.equal(result.stderr.includes('postgres://'), false);
});

test('对账工具拒绝同时提供专用与迁移身份', () => {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      POSTGRES_RECONCILE_URL: 'postgres://readonly',
      POSTGRES_RECONCILE_URL_FILE: '',
      POSTGRES_MIGRATION_URL: 'postgres://migration',
      POSTGRES_MIGRATION_URL_FILE: '',
      NEXUS_ACCOUNT_ID: 'acct',
    },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr.trim()), { type: 'reconcile.failed', code: 'POSTGRES_CONFIG_CONFLICT' });
  assert.equal(result.stderr.includes('postgres://'), false);
});

test('对账工具拒绝连接配置冲突且不泄漏 secret 路径', () => {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      POSTGRES_MIGRATION_URL: 'postgres://hidden',
      POSTGRES_MIGRATION_URL_FILE: '/hidden/secret',
      NEXUS_ACCOUNT_ID: 'acct',
    },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr.trim()), { type: 'reconcile.failed', code: 'POSTGRES_CONFIG_CONFLICT' });
  assert.equal(result.stderr.includes('/hidden/secret'), false);
  assert.equal(result.stderr.includes('postgres://hidden'), false);
});
