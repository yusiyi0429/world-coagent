import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));

export function readConfig({ directory = projectRoot, environment = process.env } = {}) {
  let file = {};
  try {
    file = parseEnv(readFileSync(resolve(directory, '.env'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const config = { ...file, ...environment };
  config.NEXUS_DATA_DIR = resolve(directory, config.NEXUS_DATA_DIR || '.runtime');
  return config;
}

// world 的地址只来自 MEETING_WORLD_URL。返回规范化的 origin，未配置时返回 null。
// 只接受 https；本机验收环境是 http，所以本机地址例外。
export function worldOrigin(config) {
  const raw = (config.MEETING_WORLD_URL ?? '').trim();
  if (!raw) return null;
  const invalid = () =>
    Object.assign(new Error('MEETING_WORLD_URL must be an https origin'), { code: 'WORLD_URL_INVALID' });
  if (isPlaceholderValue(raw)) throw invalid();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local))) throw invalid();
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw invalid();
  return url.origin;
}

const STORAGE_BACKENDS = ['postgres', 'memory'];
const POSTGRES_URL_SCHEMES = ['postgresql://', 'postgres://'];

// 判定占位值：与 validateLiveConfig 的缺失判定口径一致，部署模板常见占位符不算可用配置。
function isPlaceholderValue(value) {
  return /<|REDACTED|REPLACE_ME/i.test(value);
}

// 同一用途只允许一个来源：直值与 secret-file 并存属于部署拼装错误，必须显式失败而非任选其一。
export function resolveSecretSource(config, baseKey, readFile = readFileSync) {
  const inlineRaw = config[baseKey] ?? '';
  const fileRaw = config[baseKey + '_FILE'] ?? '';
  const inlineValue = inlineRaw.trim();
  const filePath = fileRaw.trim();
  if (inlineValue && filePath) {
    throw Object.assign(new Error('Storage config conflict between ' + baseKey + ' and ' + baseKey + '_FILE'), {
      code: 'STORAGE_CONFIG_CONFLICT',
    });
  }
  if (inlineValue) {
    if (isPlaceholderValue(inlineValue)) {
      throw Object.assign(new Error('Storage config placeholder value: ' + baseKey), { code: 'STORAGE_URL_INVALID' });
    }
    return { source: 'env', url: inlineValue };
  }
  if (filePath) {
    if (isPlaceholderValue(filePath)) {
      throw Object.assign(new Error('Storage config placeholder value: ' + baseKey + '_FILE'), {
        code: 'STORAGE_URL_INVALID',
      });
    }
    // secret-file 读取失败只报错误码与字段名：路径或内容可能本身携带敏感信息，不回显。
    let url;
    try {
      url = readFile(filePath, 'utf8').trim();
    } catch (error) {
      throw Object.assign(new Error('Storage secret file unreadable: ' + baseKey + '_FILE'), {
        code: 'STORAGE_SECRET_UNREADABLE',
      });
    }
    if (!url || isPlaceholderValue(url)) {
      throw Object.assign(new Error('Storage config empty or placeholder value: ' + baseKey + '_FILE'), {
        code: 'STORAGE_URL_INVALID',
      });
    }
    return { source: 'file', url };
  }
  return { source: null, url: '' };
}

// 仅校验 scheme 且不回显值：URL 中的 userinfo 含凭据，错误信息与输出对象都不得包含明文。
function assertPostgresScheme(url, keyName) {
  if (!POSTGRES_URL_SCHEMES.some((scheme) => url.startsWith(scheme))) {
    throw Object.assign(new Error('Storage url scheme invalid: ' + keyName), { code: 'STORAGE_URL_INVALID' });
  }
}

export function resolveStorageConfig(config, { live = false, readFile = readFileSync } = {}) {
  const backendRaw = (config.NEXUS_STORAGE_BACKEND ?? '').trim();
  // 缺省 memory 兼容现有离线 fixture：内存投影、非权威、重启即失。
  const backend = backendRaw || 'memory';
  if (backendRaw && !STORAGE_BACKENDS.includes(backendRaw)) {
    throw Object.assign(new Error('Storage backend invalid: ' + backendRaw), { code: 'STORAGE_BACKEND_INVALID' });
  }
  const app = resolveSecretSource(config, 'POSTGRES_APP_URL', readFile);
  const migration = resolveSecretSource(config, 'POSTGRES_MIGRATION_URL', readFile);
  if (app.url) assertPostgresScheme(app.url, 'POSTGRES_APP_URL');
  if (migration.url) assertPostgresScheme(migration.url, 'POSTGRES_MIGRATION_URL');
  // live/deployed 必须显式 postgres 权威存储；失败即失败，不静默回退 memory。
  if (live && backend !== 'postgres') {
    throw Object.assign(new Error('Live mode requires NEXUS_STORAGE_BACKEND=postgres'), {
      code: 'STORAGE_NOT_CONFIGURED',
    });
  }
  if (backend === 'postgres' && !app.url) {
    throw Object.assign(new Error('Postgres backend missing POSTGRES_APP_URL(_FILE)'), {
      code: 'STORAGE_NOT_CONFIGURED',
    });
  }
  if (live && backend === 'postgres') {
    const appUrl = new URL(app.url);
    if (appUrl.searchParams.get('sslmode') !== 'require') {
      throw Object.assign(new Error('Live PostgreSQL requires sslmode=require'), { code: 'STORAGE_TLS_REQUIRED' });
    }
  }
  // 输出只含来源类型标记：展开后的 URL 明文不得进入日志、检查结果或后续投影。
  return {
    backend,
    persistent: backend === 'postgres',
    appUrl: { configured: Boolean(app.url), source: app.source },
    migrationUrl: { configured: Boolean(migration.url), source: migration.source },
  };
}

export function validateLiveConfig(config, { voice = false } = {}) {
  const required = ['MEETING_MODEL_API_KEY', 'MEETING_MODEL_BASE_URL', 'VOLC_SPEECH_API_KEY'];
  if (voice && !config.VOLC_REALTIME_API_KEY && !(config.VOLC_REALTIME_APP_ID && config.VOLC_REALTIME_ACCESS_KEY)) {
    required.push('VOLC_REALTIME_API_KEY');
  }
  const missing = required.filter((key) => !config[key]?.trim() || /<|REDACTED|REPLACE_ME/i.test(config[key]));
  if (missing.length) {
    throw Object.assign(new Error('Missing configuration: ' + missing.join(', ')), { code: 'CONFIG_MISSING', missing });
  }
  const endpoint = new URL(config.MEETING_MODEL_BASE_URL);
  if (
    endpoint.protocol !== 'https:' &&
    !['localhost', '127.0.0.1', 'host.docker.internal'].includes(endpoint.hostname)
  ) {
    throw Object.assign(new Error('Invalid model endpoint'), { code: 'CONFIG_ENDPOINT_INVALID' });
  }
}
