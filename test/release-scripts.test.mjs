import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const install = fileURLToPath(new URL('../deployment/install-release.sh', import.meta.url));
const rollback = fileURLToPath(new URL('../deployment/rollback-release.sh', import.meta.url));
const image = `repo/demo@sha256:${'0'.repeat(64)}`;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-release-'));
  const root = join(dir, 'root');
  const source = join(dir, 'source');
  mkdirSync(join(root, 'releases'), { recursive: true });
  mkdirSync(join(source, 'deployment'), { recursive: true });
  writeFileSync(join(source, 'deployment/compose.yaml'), 'services: {}\n');
  writeFileSync(join(source, 'package-lock.json'), '{}\n');
  writeFileSync(join(source, 'REVISION'), `${'0'.repeat(40)}\n`);
  writeFileSync(join(source, 'IMAGE'), `${image}\n`);
  return { dir, root, source };
}

test('安装与回退脚本保留不可变 release 并原子切换指针', () => {
  const value = fixture();
  try {
    for (const id of ['old', 'new']) {
      const result = spawnSync(install, [], {
        env: {
          ...process.env,
          NEXUS_RELEASE_ROOT: value.root,
          NEXUS_RELEASE_SOURCE: value.source,
          NEXUS_RELEASE_ID: id,
          NEXUS_DEMO_IMAGE: image,
        },
      });
      assert.equal(result.status, 0);
    }
    assert.equal(readlinkSync(join(value.root, 'current')), join(realpathSync(value.root), 'releases/new'));
    const result = spawnSync(rollback, [], {
      env: {
        ...process.env,
        NEXUS_RELEASE_ROOT: value.root,
        NEXUS_ROLLBACK_RELEASE_ID: 'old',
        NEXUS_ROLLBACK_IMAGE: image,
        NEXUS_ROLLBACK_APPROVAL: 'APPROVE_APPLICATION_ROLLBACK',
      },
    });
    assert.equal(result.status, 0);
    assert.equal(readlinkSync(join(value.root, 'current')), join(realpathSync(value.root), 'releases/old'));
    const denied = spawnSync(rollback, [], {
      env: {
        ...process.env,
        NEXUS_RELEASE_ROOT: value.root,
        NEXUS_ROLLBACK_RELEASE_ID: 'new',
        NEXUS_ROLLBACK_IMAGE: image,
        NEXUS_ROLLBACK_APPROVAL: 'DENY',
      },
    });
    assert.equal(denied.status, 2);
    assert.equal(readlinkSync(join(value.root, 'current')), join(realpathSync(value.root), 'releases/old'));
  } finally {
    rmSync(value.dir, { recursive: true, force: true });
  }
});

test('the release image contains the configured standalone meeting worker', () => {
  const config = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.equal(config.scripts['start:after-meeting'], 'node after-meeting/standalone-worker.mjs');
  assert.match(dockerfile, /^COPY after-meeting \.\/after-meeting$/mu);
});
