import { readdir, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = [];
async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['node_modules', '.runtime', '.archify'].includes(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await visit(path);
    else if (/\.(mjs|js)$/.test(entry.name)) files.push(path);
  }
}
await visit(root);
let failed = false;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed = true;
    console.error(result.stderr);
  }
  const text = await readFile(file, 'utf8');
  for (const match of text.matchAll(/(?:from\s*|import\s*\()['"](\.[^'"]+)['"]/g)) {
    try {
      await readFile(resolve(dirname(file), match[1]));
    } catch {
      failed = true;
      console.error('Missing relative import in ' + file.slice(root.length + 1) + ': ' + match[1]);
    }
  }
}
console.log(JSON.stringify({ syntaxChecked: files.length, failed }));
if (failed) process.exitCode = 1;
