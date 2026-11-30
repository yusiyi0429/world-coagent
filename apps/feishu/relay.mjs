import { readConfig } from '@nexus/config/env.mjs';

const [kind, ...args] = process.argv.slice(2);
if (!['native', 'roster'].includes(kind)) throw new Error('Expected native or roster relay');
const config = readConfig();
Object.assign(process.env, config);
process.argv = [process.argv[0], process.argv[1], ...args];
if (kind === 'native') {
  const { runNativeRelay } = await import('@nexus/feishu/native-relay.mjs');
  await runNativeRelay(args);
} else await import('@nexus/feishu/roster-relay.mjs');
