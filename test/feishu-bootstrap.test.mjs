import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as bootstrap from '../apps/feishu/bootstrap.mjs';

test('an unbound deployment starts waiting for an invitation without inventing a meeting number', () => {
  assert.deepEqual(bootstrap.initialMeeting({}), { no: '', id: '', title: 'Nexus 等待入会' });
  assert.throws(() => bootstrap.initialMeeting({ NEXUS_MEETING_ID: '1234567890123456789' }));
  assert.throws(() => bootstrap.initialMeeting({ NEXUS_MEETING_NO: 'invalid' }));
  assert.equal(bootstrap.initialMeeting({ NEXUS_MEETING_NO: '123456789' }).no, '123456789');
});

test('dedicated control files derive from root configuration and remain private for the demo relay', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nexus-control-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const control = 'a'.repeat(64);
  const camera = 'b'.repeat(64);
  await bootstrap.writeControlFiles({
    NEXUS_DATA_DIR: directory,
    NEXUS_CONTROL_TOKEN: control,
    NEXUS_CAMERA_TOKEN: camera,
  });
  assert.equal(await readFile(join(directory, 'control-token'), 'utf8'), control);
  assert.equal((await stat(join(directory, 'control-token'))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(directory, 'camera-token'), 'utf8'), camera);
});
