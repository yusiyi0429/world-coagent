import { readFile, writeFile, readdir, mkdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const evidence = resolve(root, 'docs/validation/session-debug-20261109');
await mkdir(evidence, { recursive: true });
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const names = [
  ...new Set(
    (git('diff', '--name-only', 'HEAD') + '\n' + git('ls-files', '--others', '--exclude-standard'))
      .split('\n')
      .filter((name) => name && !name.startsWith('docs/validation/')),
  ),
];
const changed = names.map((name) => resolve(repo, name)).sort();
const sourceChanges = new Set(changed.filter((path) => /\.(mjs|js)$/.test(path) && !path.includes('/test/')));
const dependencies = new Map();
async function graph(path) {
  if (dependencies.has(path)) return dependencies.get(path);
  const found = new Set([path]);
  dependencies.set(path, found);
  const text = await readFile(path, 'utf8');
  const specs = [...text.matchAll(/(?:from\s*|import\s*\()['"]([^'"\n]+)['"]/g)].map((match) => match[1]);
  for (const match of text.matchAll(/new URL\(\s*['"](\.\.?\/[^'"\n]+\.(?:mjs|js))['"]/g)) specs.push(match[1]);
  for (const spec of specs) {
    let child;
    try {
      child = spec.startsWith('.') ? resolve(dirname(path), spec) : createRequire(path).resolve(spec);
    } catch {
      continue;
    }
    if (!child.startsWith(root + '/') || child.includes('/node_modules/') || !/\.(mjs|js)$/.test(child)) continue;
    try {
      child = await realpath(child);
    } catch {
      continue;
    }
    for (const dependency of await graph(child)) found.add(dependency);
  }
  return found;
}
const selected = [];
const reused = [];
const allDependencies = new Set();
for (const entry of await readdir(resolve(root, 'test'))) {
  if (!entry.endsWith('.test.mjs')) continue;
  const path = resolve(root, 'test', entry);
  const modules = await graph(path);
  const affected = changed.includes(path) || [...modules].some((module) => sourceChanges.has(module));
  (affected ? selected : reused).push(path);
  if (affected) for (const module of modules) allDependencies.add(module);
}
selected.sort();
reused.sort();
const files = [...new Set([...changed, ...allDependencies])].sort();
const fingerprints = async () =>
  Object.fromEntries(
    await Promise.all(
      files.map(async (path) => [
        relative(repo, path),
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex'),
      ]),
    ),
  );
const before = await fingerprints();
const checks = [];
function run(name, command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const log = name + '.log';
  const output = (result.stdout || '') + (result.stderr || '') + (result.error ? '\n' + String(result.error) : '');
  checks.push({
    name,
    command,
    args,
    status: result.status,
    signal: result.signal,
    errorCode: result.error?.code ?? null,
    log,
  });
  return writeFile(resolve(evidence, log), output);
}
await run('affected-final', process.execPath, ['--test', '--test-timeout=20000', ...selected]);
await run('syntax-import-final', 'npm', ['run', 'check']);
await run('diff-check-final', 'git', ['diff', '--check']);
const after = await fingerprints();
const sourceStable = JSON.stringify(before) === JSON.stringify(after);
const evidenceHashes = {};
for (const name of await readdir(evidence)) {
  if (name === 'manifest.json') continue;
  const path = resolve(evidence, name);
  try {
    evidenceHashes[name] = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  } catch {}
}
const manifest = {
  createdAt: new Date().toISOString(),
  candidate: repo,
  branch: git('branch', '--show-current'),
  head: git('rev-parse', 'HEAD'),
  baseline: git('rev-parse', 'refs/tags/feishu-v17-baseline'),
  sourceStable,
  changedFiles: names.sort(),
  fingerprints: after,
  selectedTests: selected.map((path) => relative(root, path)),
  reusedUnchangedTests: reused.map((path) => relative(root, path)),
  reuseEvidence: 'full-regression-first.log (491/491; unchanged dependency graphs only)',
  checks,
  evidenceHashes,
  boundaries: { realModelCalls: 0, remotePlatformUploads: 0, realPostgres: false, deployed: false, committed: false },
  knownHistoricalFixtureFailures: {
    file: 'test/baseline/langsmith-trace.test.mjs',
    count: 2,
    unchangedBaselineControl: 'baseline-trace-control.json',
    outsideDefaultTestGlob: true,
  },
};
await writeFile(resolve(evidence, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  JSON.stringify({
    selectedTestFiles: selected.length,
    reusedTestFiles: reused.length,
    sourceStable,
    checks: checks.map((check) => ({ name: check.name, status: check.status })),
    manifest: resolve(evidence, 'manifest.json'),
  }),
);
if (!sourceStable || checks.some((check) => check.status !== 0)) process.exitCode = 1;
