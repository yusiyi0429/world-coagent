import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { resolveStorageConfig } from '@nexus/config/env.mjs';

const sampleUrl = 'postgresql://user:secret@db.example:5432/nexus';

function configWith(overrides) {
  return { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL: sampleUrl, ...overrides };
}

test('app url inline value and secret file are mutually exclusive and only field names leak', () => {
  assert.throws(
    () => resolveStorageConfig(configWith({ POSTGRES_APP_URL_FILE: '/run/secrets/app-url' })),
    (error) => {
      assert.equal(error.code, 'STORAGE_CONFIG_CONFLICT');
      assert.equal(error.message.includes(sampleUrl), false);
      assert.ok(error.message.includes('POSTGRES_APP_URL_FILE'));
      return true;
    },
  );
});

test('migration url inline value and secret file are mutually exclusive', () => {
  assert.throws(
    () =>
      resolveStorageConfig(
        configWith({ POSTGRES_MIGRATION_URL: sampleUrl, POSTGRES_MIGRATION_URL_FILE: '/run/secrets/migration-url' }),
      ),
    (error) => {
      assert.equal(error.code, 'STORAGE_CONFIG_CONFLICT');
      return true;
    },
  );
});

test('placeholder or empty url values are rejected without echoing the value', () => {
  assert.throws(
    () => resolveStorageConfig(configWith({ POSTGRES_APP_URL: '<set-in-deployment>' })),
    (error) => {
      assert.equal(error.code, 'STORAGE_URL_INVALID');
      assert.equal(error.message.includes('POSTGRES_APP_URL'), true);
      assert.equal(error.message.includes('set-in-deployment'), false);
      return true;
    },
  );
  assert.throws(
    () => resolveStorageConfig(configWith({ POSTGRES_APP_URL: 'REPLACE_ME' })),
    (error) => error.code === 'STORAGE_URL_INVALID',
  );
  assert.throws(
    () => resolveStorageConfig(configWith({ POSTGRES_APP_URL: '' })),
    (error) => error.code === 'STORAGE_NOT_CONFIGURED',
  );
});

test('live PostgreSQL 强制 TLS 且配置输出不泄漏连接串', () => {
  assert.throws(
    () =>
      resolveStorageConfig(configWith({ POSTGRES_APP_URL: 'postgresql://app:secret@db.example/nexus' }), {
        live: true,
      }),
    { code: 'STORAGE_TLS_REQUIRED' },
  );
  assert.throws(
    () =>
      resolveStorageConfig(
        configWith({ POSTGRES_APP_URL: 'postgresql://app:secret@db.example/nexus?sslmode=disable' }),
        { live: true },
      ),
    { code: 'STORAGE_TLS_REQUIRED' },
  );
  const result = resolveStorageConfig(
    configWith({ POSTGRES_APP_URL: 'postgresql://app:secret@db.example/nexus?sslmode=require' }),
    { live: true },
  );
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('only postgresql or postgres schemes are accepted', () => {
  assert.throws(
    () => resolveStorageConfig(configWith({ POSTGRES_APP_URL: 'mysql://user@db/nexus' })),
    (error) => {
      assert.equal(error.code, 'STORAGE_URL_INVALID');
      assert.equal(error.message.includes('mysql://user@db/nexus'), false);
      return true;
    },
  );
  const https = resolveStorageConfig(configWith({ POSTGRES_APP_URL: 'postgres://user:secret@db.example:5432/nexus' }));
  assert.equal(https.appUrl.configured, true);
});

test('secret file source is reported without url plaintext and read failures use a dedicated code', () => {
  const fromFile = resolveStorageConfig(
    { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL_FILE: '/run/secrets/app-url' },
    { readFile: () => sampleUrl + '\n' },
  );
  assert.deepEqual(fromFile.appUrl, { configured: true, source: 'file' });
  assert.throws(
    () =>
      resolveStorageConfig(
        { NEXUS_STORAGE_BACKEND: 'postgres', POSTGRES_APP_URL_FILE: '/run/secrets/missing' },
        {
          readFile: () => {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          },
        },
      ),
    (error) => {
      assert.equal(error.code, 'STORAGE_SECRET_UNREADABLE');
      assert.equal(error.message.includes('/run/secrets/missing'), false);
      return true;
    },
  );
});

test('explicit memory backend is marked non-persistent and stays offline', () => {
  const memory = resolveStorageConfig({ NEXUS_STORAGE_BACKEND: 'memory' });
  assert.equal(memory.backend, 'memory');
  assert.equal(memory.persistent, false);
  assert.deepEqual(memory.appUrl, { configured: false, source: null });
  assert.throws(
    () => resolveStorageConfig({ NEXUS_STORAGE_BACKEND: 'memory' }, { live: true }),
    (error) => error.code === 'STORAGE_NOT_CONFIGURED',
  );
});

test('unconfigured backend defaults to fixture-compatible memory projection', () => {
  const fallback = resolveStorageConfig({});
  assert.equal(fallback.backend, 'memory');
  assert.equal(fallback.persistent, false);
});

test('postgres backend without app url fails as not configured, also in live mode', () => {
  assert.throws(
    () => resolveStorageConfig({ NEXUS_STORAGE_BACKEND: 'postgres' }),
    (error) => {
      assert.equal(error.code, 'STORAGE_NOT_CONFIGURED');
      return true;
    },
  );
  assert.throws(
    () => resolveStorageConfig({}, { live: true }),
    (error) => error.code === 'STORAGE_NOT_CONFIGURED',
  );
});

test('unknown backend value is rejected', () => {
  assert.throws(
    () => resolveStorageConfig({ NEXUS_STORAGE_BACKEND: 'sqlite' }),
    (error) => error.code === 'STORAGE_BACKEND_INVALID',
  );
});

test('resolved output never contains the expanded url plaintext', () => {
  const resolved = resolveStorageConfig(
    configWith({ POSTGRES_MIGRATION_URL: 'postgresql://mig:pw@db.example:5432/nexus' }),
  );
  const serialized = JSON.stringify(resolved);
  assert.equal(serialized.includes('db.example'), false);
  assert.equal(serialized.includes('secret'), false);
  assert.equal(resolved.persistent, true);
  assert.deepEqual(resolved.migrationUrl, { configured: true, source: 'env' });
});

test('config-check reports storage preflight outcome redacted and fails on conflict', () => {
  const run = spawnSync(process.execPath, ['scripts/config-check.mjs'], {
    encoding: 'utf8',
    cwd: resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      NEXUS_STORAGE_BACKEND: 'postgres',
      POSTGRES_APP_URL: 'postgresql://user:leaky@db.example:5432/nexus',
      POSTGRES_APP_URL_FILE: '/run/secrets/app-url',
    },
  });
  const report = JSON.parse(run.stdout);
  assert.equal(report.storage.error, 'STORAGE_CONFIG_CONFLICT');
  assert.equal(run.stdout.includes('db.example'), false);
  assert.equal(run.stdout.includes('leaky'), false);
  assert.notEqual(run.status, 0);
});

test('config-check reports non-persistent memory default without failing storage preflight', () => {
  const run = spawnSync(process.execPath, ['scripts/config-check.mjs'], {
    encoding: 'utf8',
    cwd: resolve(import.meta.dirname, '..'),
    env: { ...process.env, NEXUS_STORAGE_BACKEND: '' },
  });
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.storage, {
    backend: 'memory',
    persistent: false,
    appUrl: { configured: false, source: null },
    migrationUrl: { configured: false, source: null },
    error: null,
  });
});
