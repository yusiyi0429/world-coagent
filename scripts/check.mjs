import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = [];
const modules = [];
async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['node_modules', '.runtime', '.archify'].includes(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await visit(path);
    else if (/\.(mjs|js)$/.test(entry.name)) files.push(path);
    if (/\.(mjs|js|ts)$/.test(entry.name)) modules.push(path);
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
function resolveStaticImport(file, specifier) {
  if (specifier.startsWith('.')) return resolve(dirname(file), specifier);
  const workspace = specifier.match(/^@nexus\/([^/]+)\/(.+)$/);
  if (!workspace) return undefined;
  const path = resolve(root, 'packages', workspace[1], 'src', workspace[2]);
  return existsSync(path) ? path : undefined;
}
const imports = new Map();
for (const file of modules) {
  const text = await readFile(file, 'utf8');
  const targets = [...text.matchAll(/(?:\bfrom\s*|\bimport\s+)['"]([^'"]+)['"]/g)]
    .map((match) => resolveStaticImport(file, match[1]))
    .filter(Boolean);
  imports.set(file, targets);
}
const visitState = new Map();
const cycles = [];
function findCycles(file, stack) {
  visitState.set(file, 'active');
  stack.push(file);
  for (const target of imports.get(file) || []) {
    if (visitState.get(target) === 'active') cycles.push(stack.slice(stack.indexOf(target)).concat(target));
    else if (!visitState.has(target)) findCycles(target, stack);
  }
  stack.pop();
  visitState.set(file, 'done');
}
for (const file of modules) if (!visitState.has(file)) findCycles(file, []);
for (const cycle of cycles) {
  failed = true;
  console.error('Import cycle: ' + cycle.map((path) => path.slice(root.length + 1)).join(' -> '));
}
const packageDependencies = {
  meeting: ['claims', 'dialogue', 'observability', 'session'],
  dialogue: ['knowledge', 'observability', 'session'],
  knowledge: ['world'],
  feishu: ['knowledge', 'session'],
  observability: [],
  session: ['world'],
  claims: ['world'],
  world: [],
  config: [],
};
const packageOf = (path) => path.slice(root.length + 1).match(/^packages\/([^/]+)\//)?.[1];
for (const name of await readdir(resolve(root, 'packages'))) {
  if (packageDependencies[name]) continue;
  failed = true;
  console.error('Package without allowed dependencies in scripts/check.mjs: packages/' + name);
}
const directionErrors = [];
for (const file of modules) {
  const from = packageOf(file);
  if (!from) continue;
  const text = await readFile(file, 'utf8');
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)) {
    const specifier = match[1];
    const workspace = specifier.match(/^@nexus\/([^/]+)/)?.[1];
    const target = specifier.startsWith('.') ? resolve(dirname(file), specifier) : undefined;
    if (!workspace && !target) continue;
    const to = workspace ?? packageOf(target);
    if (to === from) continue;
    if (to && packageDependencies[from]?.includes(to)) continue;
    directionErrors.push(file.slice(root.length + 1) + ' -> ' + specifier);
  }
}
for (const error of directionErrors) {
  failed = true;
  console.error('Import against the package direction: ' + error);
}
const typedPackages = ['knowledge', 'dialogue'];
const untypedFiles = files
  .map((file) => file.slice(root.length + 1))
  .filter((path) => typedPackages.some((name) => path.startsWith('packages/' + name + '/src/')));
for (const path of untypedFiles) {
  failed = true;
  console.error('JavaScript in a typed package, write it as .ts: ' + path);
}
console.log(
  JSON.stringify({
    syntaxChecked: files.length,
    importCycles: cycles.length,
    directionErrors: directionErrors.length,
    untypedFiles: untypedFiles.length,
    failed,
  }),
);
if (failed) process.exitCode = 1;
