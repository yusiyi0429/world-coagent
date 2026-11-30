import { resolveStorageConfig, resolveSecretSource } from '@nexus/config/env.mjs';
import { createPersistenceEngine } from '@nexus/session/persistence.mjs';

// 飞书运行时的持久化装配接缝（方案 8.1）：
// 只有 NEXUS_STORAGE_BACKEND=postgres 才创建持久化引擎；driver 由部署方显式注入
// （driverModule 指向部署侧模块，导出 createDriver() 或默认导出），本模块不内置任何真实 pg 驱动。
// backend=postgres 而没有可用 driver 时明确失败：结构化错误码 STORAGE_DRIVER_MISSING/STORAGE_DRIVER_INVALID，
// 不静默降级为内存模式；backend 未设置/为 memory 时完全保持现有行为（engine 为 null）。
export async function createRuntimePersistence({
  config = process.env,
  driver = null,
  driverModule = null,
  importModule = (specifier) => import(specifier),
  readFile,
} = {}) {
  // backend=postgres 即部署模式：按 live 口径要求 app URL；未显式选择 postgres 时保持旧行为。
  const live = (config.NEXUS_STORAGE_BACKEND ?? '').trim() === 'postgres';
  let storage;
  try {
    storage = resolveStorageConfig(config, readFile ? { live, readFile } : { live });
  } catch (error) {
    // 配置错误只回传稳定错误码：URL、凭据与驱动原始信息不进入日志或响应。
    return { engine: null, accepted: false, code: error.code || 'STORAGE_CONFIG_INVALID' };
  }
  if (!storage.persistent) return { engine: null, accepted: false, code: null };
  const ownerId = (config.NEXUS_OWNER_ID ?? '').trim();
  const ownerEpoch = Number(config.NEXUS_OWNER_EPOCH);
  let resolved = driver;
  const specifier = driverModule ?? config.NEXUS_STORAGE_DRIVER_MODULE ?? '';
  if (!resolved && !specifier) return { engine: null, accepted: false, code: 'STORAGE_DRIVER_MISSING' };
  if (!resolved && (!ownerId || !Number.isSafeInteger(ownerEpoch) || ownerEpoch < 1)) {
    return { engine: null, accepted: false, code: 'STORAGE_OWNER_INVALID' };
  }
  const targetDatabase = (config.NEXUS_POSTGRES_DATABASE ?? '').trim();
  const targetSchema = (config.NEXUS_POSTGRES_SCHEMA ?? '').trim();
  const requiresTarget = !resolved && Boolean(config.NEXUS_STORAGE_DRIVER_MODULE);
  if (requiresTarget && (!targetDatabase || !targetSchema))
    return { engine: null, accepted: false, code: 'STORAGE_TARGET_INVALID' };
  if (!resolved && specifier) {
    try {
      const loaded = await importModule(specifier);
      const factory = loaded?.createDriver ?? loaded?.default;
      if (typeof factory !== 'function') return { engine: null, accepted: false, code: 'STORAGE_DRIVER_INVALID' };
      // 展开后的 app URL 只在驱动装配瞬间存在；不得进入预检结果、日志、响应或投影。
      const app = resolveSecretSource(config, 'POSTGRES_APP_URL', readFile);
      resolved = await factory({
        connectionString: app.url,
        accountId: config.NEXUS_ACCOUNT_ID ?? '',
        ownerId,
        ownerEpoch,
      });
    } catch {
      // 加载失败只保留错误码：模块路径、栈与驱动原文不进日志。
      return { engine: null, accepted: false, code: 'STORAGE_DRIVER_INVALID' };
    }
  }
  if (!resolved) return { engine: null, accepted: false, code: 'STORAGE_DRIVER_MISSING' };
  if (!driver) {
    if (typeof resolved.preflight !== 'function')
      return { engine: null, accepted: false, code: 'STORAGE_PREFLIGHT_FAILED' };
    try {
      await resolved.preflight({ database: targetDatabase, schema: targetSchema });
    } catch {
      await resolved.close?.();
      return { engine: null, accepted: false, code: 'STORAGE_PREFLIGHT_FAILED' };
    }
  }
  const engine = createPersistenceEngine({ driver: resolved });
  return { engine, accepted: true, code: null };
}

// 运行时入口的统一装配：成功返回引擎（未配置时 null），失败写结构化日志并退出，
// 保证部署不会在“以为在持久化、实际是内存”的状态下继续服务。
export async function startRuntimePersistence({
  config = process.env,
  driver = null,
  driverModule = null,
  importModule,
  readFile,
  log = console.log,
  exit = (code) => process.exit(code),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const assembly = await createRuntimePersistence({ config, driver, driverModule, importModule, readFile });
  if (assembly.code) {
    log(JSON.stringify({ type: 'storage.failed', code: assembly.code }));
    exit(1);
    return null;
  }
  const engine = assembly.engine;
  const live = (config.NEXUS_STORAGE_BACKEND ?? '').trim() === 'postgres';
  const leaseSeconds = Number(config.NEXUS_OWNER_LEASE_SECONDS ?? 30);
  if (live && engine && (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 3 || leaseSeconds > 300)) {
    await engine.close();
    log(JSON.stringify({ type: 'storage.failed', code: 'STORAGE_OWNER_LEASE_INVALID' }));
    exit(1);
    return null;
  }
  if (live && engine) {
    const resolvedDriver = engine.driver ?? driver;
    if (typeof resolvedDriver?.renewOwner === 'function') {
      // 首次接纳前先以数据库时间续约，消除容器重启恰逢旧 lease 到期时的写入窗口。
      // 失败时不能把可接纳 engine 暴露给运行时，否则首个提交会关闭 meeting lane。
      try {
        await resolvedDriver.renewOwner({ leaseSeconds });
      } catch {
        await engine.close();
        await resolvedDriver.close?.();
        log(JSON.stringify({ type: 'storage.failed', code: 'OWNER_FENCE_LOST' }));
        exit(1);
        return null;
      }
      let failed = false;
      const timer = setIntervalFn(
        async () => {
          if (failed) return;
          try {
            await resolvedDriver.renewOwner({ leaseSeconds });
          } catch {
            failed = true;
            clearIntervalFn(timer);
            await engine.close();
            log(JSON.stringify({ type: 'storage.failed', code: 'OWNER_FENCE_LOST' }));
            exit(1);
          }
        },
        Math.max(1000, Math.floor((leaseSeconds * 1000) / 3)),
      );
      const close = engine.close.bind(engine);
      engine.close = async (options) => {
        clearIntervalFn(timer);
        const result = await close(options);
        await resolvedDriver.close?.();
        return result;
      };
    }
  }
  return engine;
}

export function appendBackgroundDiagnostic({ session, type, payload, log = console.log }) {
  try {
    session.append(type, payload);
  } catch (error) {
    log(JSON.stringify({ type, code: payload.code, storageCode: error?.code || 'STORAGE_DIAGNOSTIC_FAILED' }));
  }
}
