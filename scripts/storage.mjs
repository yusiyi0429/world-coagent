#!/usr/bin/env node
// 存储 schema 迁移 CLI（方案 8.3 的 status|plan|migrate 子集；import-legacy/verify/cutover 属后续 ticket）。
// 执行器为注入式接口 {query(sql,params), withTransaction(fn)}，与真实 PostgreSQL 驱动解耦；
// 真实 pg 执行为 integration-pending，默认执行器未连接真实库时显式报 STORAGE_NOT_CONFIGURED，绝不静默。

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSecretSource } from '@nexus/config/env.mjs';
import { createMigrationExecutor } from '@nexus/session/postgres.mjs';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

/**
 * 加载迁移目录：文件名必须形如 NNN_名称.sql，版本号取前缀数字。
 * checksum 为文件内容 sha256；返回结果按版本号升序，版本号重复视为配置错误。
 */
export async function loadMigrations(dir = migrationsDir) {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const migrations = [];
  for (const name of names) {
    const match = /^(\d+)_/.exec(name);
    if (!match) {
      const error = new Error('迁移文件名缺少版本前缀: ' + name);
      error.code = 'INVALID_MIGRATION_NAME';
      throw error;
    }
    const sql = await readFile(join(dir, name), 'utf8');
    migrations.push({ version: Number(match[1]), name, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  migrations.sort((a, b) => a.version - b.version);
  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i].version === migrations[i - 1].version) {
      const error = new Error('迁移版本号重复: ' + migrations[i].version);
      error.code = 'DUPLICATE_MIGRATION_VERSION';
      throw error;
    }
  }
  return migrations;
}

// 迁移执行器只展开 migration role secret；禁止借用运行时 app role 执行 DDL。
export async function createConfiguredExecutor({
  config = process.env,
  readFile,
  createExecutor = createMigrationExecutor,
} = {}) {
  const migration = resolveSecretSource(
    config,
    'POSTGRES_MIGRATION_URL',
    readFile ? (path, encoding) => readFile(path, encoding) : undefined,
  );
  if (!migration.url) {
    throw Object.assign(new Error('未配置 PostgreSQL migration 连接'), { code: 'STORAGE_NOT_CONFIGURED' });
  }
  return createExecutor({ connectionString: migration.url });
}

// 默认执行器：无迁移身份时显式失败；错误信息脱敏，不包含连接串或凭据。
export function createDefaultExecutor() {
  const fail = () => {
    const error = new Error(
      '未配置 PostgreSQL 连接（STORAGE_NOT_CONFIGURED）：请通过注入式 executor 提供真实驱动；真实 pg 执行为 integration-pending',
    );
    error.code = 'STORAGE_NOT_CONFIGURED';
    return error;
  };
  return {
    query: async () => {
      throw fail();
    },
    withTransaction: async () => {
      throw fail();
    },
  };
}

/**
 * 存储服务状态机：
 * - status：读取 schema_migrations，返回 {initialized, applied, pending}；表不存在视为未初始化。
 * - plan：输出待执行版本清单（脱敏，无连接串）。
 * - migrate：按版本升序执行；已应用且 checksum 一致则跳过（幂等）；
 *   checksum 不一致报 SCHEMA_DRIFT 拒绝执行；每个迁移在独立事务内执行 DDL 并登记账本。
 */
export function createStorageService({ executor, migrations }) {
  async function readApplied() {
    let rows;
    try {
      rows = await executor.query('SELECT version, checksum FROM schema_migrations ORDER BY version');
    } catch (error) {
      // 42P01 = PostgreSQL undefined_table：schema 尚未初始化；其余异常（连接、权限）原样抛出。
      if (error?.code === '42P01') return new Map();
      throw error;
    }
    return new Map((rows ?? []).map((row) => [String(row.version), String(row.checksum)]));
  }

  return {
    async status() {
      const appliedMap = await readApplied();
      const applied = migrations.filter((m) => appliedMap.has(String(m.version))).map((m) => m.version);
      const pending = migrations.filter((m) => !appliedMap.has(String(m.version))).map((m) => m.version);
      return { initialized: applied.length > 0, applied, pending };
    },

    async verify() {
      const appliedMap = await readApplied();
      const known = new Map(migrations.map((migration) => [String(migration.version), migration]));
      for (const [version, checksum] of appliedMap) {
        const migration = known.get(version);
        if (!migration) throw Object.assign(new Error('数据库包含未知迁移版本'), { code: 'SCHEMA_UNKNOWN_VERSION' });
        if (migration.checksum !== checksum)
          throw Object.assign(new Error('迁移 checksum 不一致'), { code: 'SCHEMA_DRIFT' });
      }
      const missing = migrations.filter((migration) => !appliedMap.has(String(migration.version)));
      if (missing.length) throw Object.assign(new Error('schema 尚未应用全部迁移'), { code: 'SCHEMA_NOT_READY' });
      return { verified: true, versions: migrations.map((migration) => migration.version) };
    },

    async cutover({ approved, accountId, ownerId, leaseSeconds }) {
      if (approved !== true)
        throw Object.assign(new Error('cutover 需要显式人工批准'), { code: 'CUTOVER_APPROVAL_REQUIRED' });
      if (typeof executor.acquireOwner !== 'function')
        throw Object.assign(new Error('执行器不支持 authority cutover'), { code: 'CUTOVER_UNSUPPORTED' });
      await this.verify();
      return executor.acquireOwner({ accountId, ownerId, leaseSeconds });
    },

    async plan() {
      const { pending } = await this.status();
      const lines = pending.map((version) => {
        const migration = migrations.find((m) => m.version === version);
        return '待执行 ' + migration.name + '（版本 ' + version + '）';
      });
      return lines.length ? lines.join('\n') : '无待执行迁移';
    },

    async migrate() {
      const appliedMap = await readApplied();
      const applied = [];
      const skipped = [];
      for (const migration of migrations) {
        const key = String(migration.version);
        const knownChecksum = appliedMap.get(key);
        if (knownChecksum !== undefined) {
          if (knownChecksum !== migration.checksum) {
            const error = new Error(
              '迁移版本 ' + migration.version + ' 的 checksum 与已应用记录不一致，拒绝执行（SCHEMA_DRIFT）',
            );
            error.code = 'SCHEMA_DRIFT';
            throw error;
          }
          skipped.push(migration.version);
          continue;
        }
        // DDL 与账本登记同事务：登记失败则 DDL 一并回滚，不留半状态。
        await executor.withTransaction(async (tx) => {
          await tx.query(migration.sql);
          await tx.query(
            'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES ($1, $2, $3, now())',
            [migration.version, migration.name, migration.checksum],
          );
        });
        appliedMap.set(key, migration.checksum);
        applied.push(migration.version);
      }
      return { applied, skipped };
    },
  };
}

export async function runStorageCommand(argv, options = {}) {
  const command = argv[0];
  const config = options.config ?? process.env;
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;
  try {
    const service =
      options.service ??
      createStorageService({
        executor: options.executor ?? (await createConfiguredExecutor({ ...options, config })),
        migrations: options.migrations ?? (await loadMigrations()),
      });
    if (command === 'status') {
      const state = await service.status();
      log('initialized: ' + state.initialized);
      log('applied: ' + (state.applied.join(', ') || '无'));
      log('pending: ' + (state.pending.join(', ') || '无'));
      return 0;
    }
    if (command === 'plan') {
      log(await service.plan());
      return 0;
    }
    if (command === 'migrate') {
      const result = await service.migrate();
      log('已执行: ' + (result.applied.join(', ') || '无'));
      log('已跳过: ' + (result.skipped.join(', ') || '无'));
      return 0;
    }
    if (command === 'verify') {
      const result = await service.verify();
      log('schema verified: ' + result.versions.join(', '));
      return 0;
    }
    if (command === 'cutover') {
      const result = await service.cutover({
        approved: config.NEXUS_CUTOVER_APPROVAL === 'APPROVE_AUTHORITY_CUTOVER',
        accountId: config.NEXUS_ACCOUNT_ID ?? '',
        ownerId: config.NEXUS_OWNER_ID ?? '',
        leaseSeconds: Number(config.NEXUS_OWNER_LEASE_SECONDS),
      });
      log('owner epoch: ' + result.ownerEpoch);
      log('lease expires at: ' + result.leaseExpiresAt);
      return 0;
    }
  } catch (error) {
    errorLog('[' + (error.code || 'STORAGE_ERROR') + '] ' + error.message);
    return 1;
  }
  errorLog('用法: node scripts/storage.mjs status|plan|migrate|verify|cutover');
  return 2;
}

async function main(argv, options = {}) {
  return runStorageCommand(argv, options);
}

const isScript = process.argv[1] && join(process.argv[1]) === fileURLToPath(import.meta.url);
if (isScript) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
