import { readConfig } from '@nexus/config/env.mjs';

const config = readConfig();
Object.assign(process.env, config);
const { createLocalApp } = await import('./app.mjs');
const mode = process.argv.includes('--live') ? 'live' : config.NEXUS_LOCAL_MODE || 'mock';
const port = Number(config.NEXUS_LOCAL_PORT || 4318);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local port');
const app = createLocalApp({ config, mode });
try {
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, '127.0.0.1', resolve);
  });
} catch (error) {
  console.error(JSON.stringify({ type: 'local.failed', code: error.code || 'LOCAL_START_FAILED' }));
  await app.close();
  process.exitCode = 1;
}
if (app.server.listening) console.log(JSON.stringify({ type: 'local.ready', url: 'http://127.0.0.1:' + port, mode }));
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await app.close();
}
process.once('SIGINT', () => shutdown());
process.once('SIGTERM', () => shutdown());
