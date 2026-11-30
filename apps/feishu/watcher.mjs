import { fileURLToPath } from 'node:url';
import { readConfig } from '@nexus/config/env.mjs';

const config = readConfig();
Object.assign(process.env, config);
process.argv[1] = fileURLToPath(new URL('./watcher-runtime.mjs', import.meta.url));
await import('./watcher-runtime.mjs');
