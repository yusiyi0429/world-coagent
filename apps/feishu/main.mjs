import { join } from 'node:path';
import { readConfig, validateLiveConfig } from '@nexus/config/env.mjs';
import { initialMeeting, writeControlFiles } from './bootstrap.mjs';

const config = readConfig();
validateLiveConfig(config);
if (process.platform !== 'linux')
  throw new Error('Feishu runtime requires Linux and PulseAudio. Use npm start for the local browser lab.');
initialMeeting(config);
await writeControlFiles(config);
Object.assign(process.env, config, { NEXUS_DATA_DIR: join(config.NEXUS_DATA_DIR, 'feishu') });
await import('@nexus/meeting/prepare-camera.mjs');
await import('@nexus/meeting/prepare-autojoin.mjs');
const { startFeishuRuntime } = await import('./runtime.mjs');
const runtime = await startFeishuRuntime({ env: readConfig(), directory: process.env.NEXUS_DATA_DIR || '/data' });
process.once('SIGTERM', () => runtime.shutdown().finally(() => process.exit()));
process.once('SIGINT', () => runtime.shutdown().finally(() => process.exit()));
