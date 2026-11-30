import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readConfig, validateLiveConfig } from '@nexus/config/env.mjs';

test('root dotenv preserves quoted values and gives process variables precedence', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'nexus-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    join(directory, '.env'),
    'MEETING_MODEL_API_KEY="test#key"\nNEXUS_LOCAL_PORT=4318\nNEXUS_DATA_DIR=.runtime\n',
  );
  const config = readConfig({ directory, environment: { NEXUS_LOCAL_PORT: '9999' } });
  assert.equal(config.MEETING_MODEL_API_KEY, 'test#key');
  assert.equal(config.NEXUS_LOCAL_PORT, '9999');
  assert.equal(config.NEXUS_DATA_DIR, resolve(directory, '.runtime'));
});

test('missing credentials fail with field names and never disclose configured secrets', () => {
  const key = 'test-private-value';
  assert.throws(
    () => validateLiveConfig({ MEETING_MODEL_API_KEY: key }),
    (error) => {
      assert.equal(error.code, 'CONFIG_MISSING');
      assert.equal(error.message.includes(key), false);
      assert.ok(error.missing.includes('VOLC_SPEECH_API_KEY'));
      return true;
    },
  );
});
