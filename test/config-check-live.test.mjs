import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const url = 'postgresql://user:leaky@db.example:5432/nexus?sslmode=require';

// config:check 是部署预检：backend=postgres 即按 live 口径预检（缺 URL → STORAGE_NOT_CONFIGURED，失败退出）。
function runConfigCheck(env) {
  return spawnSync(process.execPath, ['scripts/config-check.mjs'], {
    encoding: 'utf8',
    cwd: resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      NEXUS_STORAGE_BACKEND: '',
      POSTGRES_APP_URL: '',
      POSTGRES_APP_URL_FILE: '',
      POSTGRES_MIGRATION_URL: '',
      POSTGRES_MIGRATION_URL_FILE: '',
      ...env,
    },
  });
}

test('live 预检（backend=postgres）缺 URL：STORAGE_NOT_CONFIGURED 计入失败退出码', () => {
  const run = runConfigCheck({ NEXUS_STORAGE_BACKEND: 'postgres' });
  const report = JSON.parse(run.stdout);
  assert.equal(report.storage.error, 'STORAGE_NOT_CONFIGURED');
  assert.notEqual(run.status, 0);
});

test('live 预检（backend=memory 显式声明非持久）失败且不回退静默通过', () => {
  const run = runConfigCheck({ NEXUS_STORAGE_BACKEND: 'memory' });
  const report = JSON.parse(run.stdout);
  assert.equal(report.storage.error, 'STORAGE_NOT_CONFIGURED');
  assert.notEqual(run.status, 0);
});

test('postgres 提供 URL 时预检通过，且输出不含 URL 明文', () => {
  const run = runConfigCheck({ NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL: url });
  const report = JSON.parse(run.stdout);
  assert.equal(report.storage.error, null);
  assert.equal(report.storage.backend, 'postgres');
  assert.equal(report.storage.persistent, true);
  assert.deepEqual(report.storage.appUrl, { configured: true, source: 'env' });
  assert.equal(run.stdout.includes('db.example'), false);
  assert.equal(run.stdout.includes('leaky'), false);
  // .env 缺失时文件权限检查会另计失败；这里只断言 storage 预检本身通过。
  assert.equal(report.storage.error, null);
});

test('未设置 backend 且无 live 信号：保持 memory 默认，不因存储项失败', () => {
  const run = runConfigCheck({});
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.storage, {
    backend: 'memory',
    persistent: false,
    appUrl: { configured: false, source: null },
    migrationUrl: { configured: false, source: null },
    error: null,
  });
});
