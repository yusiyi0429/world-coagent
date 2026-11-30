// Copies the auto-join extension into the data volume with the camera reader token.
import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const directory = process.env.NEXUS_DATA_DIR || '/data',
  target = join(directory, 'autojoin-extension');
await mkdir(target, { recursive: true, mode: 0o700 });
const token = process.env.NEXUS_CAMERA_TOKEN;
if (!/^[a-f0-9]{64}$/.test(token || '')) throw Error('Invalid camera reader credential');
for (const name of ['manifest.json', 'background.js', 'join.js'])
  await copyFile(fileURLToPath(new URL('./autojoin/' + name, import.meta.url)), join(target, name));
await writeFile(join(target, 'config.js'), 'self.NEXUS_CAMERA_TOKEN = ' + JSON.stringify(token) + ';\n', {
  mode: 0o600,
});
console.log(JSON.stringify({ autojoinPrepared: true }));
