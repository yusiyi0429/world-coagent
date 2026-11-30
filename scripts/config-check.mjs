import { statSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig, validateLiveConfig, resolveStorageConfig, projectRoot } from '@nexus/config/env.mjs';

const config = readConfig();
const names = [
  'MEETING_MODEL_API_KEY',
  'MEETING_MODEL_BASE_URL',
  'VOLC_SPEECH_API_KEY',
  'VOLC_ASR_RESOURCE_ID',
  'VOLC_TTS_RESOURCE_ID',
  'MEETING_WORLD_URL',
  'MEETING_WORLD_READ_TOKEN',
  'LANGSMITH_API_KEY',
  'NEXUS_CONTROL_TOKEN',
  'NEXUS_CAMERA_TOKEN',
  'BOCHA_API_KEY',
];
const fields = Object.fromEntries(names.map((name) => [name, Boolean(config[name]?.trim())]));
let mode = null;
try {
  mode = (statSync(join(projectRoot, '.env')).mode & 0o777).toString(8);
} catch {}
let error = null;
try {
  validateLiveConfig(config);
} catch (issue) {
  error = issue.code || 'CONFIG_INVALID';
}
// 存储预检只输出错误码与来源布尔：展开后的 URL 含凭据，不得进入检查结果。
// 部署预检按 live 口径：显式声明存储后端（postgres 或 memory）即要求 postgres 权威存储，
// live 且 backend != postgres 计入失败退出码（STORAGE_NOT_CONFIGURED），不回退静默通过。
// 未声明后端时保持 memory 默认的旧预检行为。
const declaredBackend = (config.NEXUS_STORAGE_BACKEND ?? '').trim() !== '';
let storage = null;
let storageError = null;
try {
  storage = resolveStorageConfig(config, { live: declaredBackend });
} catch (issue) {
  storageError = issue.code || 'STORAGE_CONFIG_INVALID';
}
console.log(
  JSON.stringify(
    {
      fields,
      fileMode: mode,
      textLiveReady: !error,
      error,
      realtimeCredentials: Boolean(
        config.VOLC_REALTIME_API_KEY || (config.VOLC_REALTIME_APP_ID && config.VOLC_REALTIME_ACCESS_KEY),
      ),
      realtimeSpeechKeyFallback: Boolean(config.VOLC_SPEECH_API_KEY),
      chatEnabled: config.NEXUS_DEEP_THINK === 'on',
      storage: { ...storage, error: storageError },
    },
    null,
    2,
  ),
);
if (error || storageError || mode !== '600') process.exitCode = 1;
