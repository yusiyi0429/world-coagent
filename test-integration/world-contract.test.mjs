import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createWorldClient } from '../packages/world/src/client.ts';
import {
  getCompanyContext,
  getObject,
  getObjectContext,
  getObjectEvents,
  listObjects,
} from '../packages/world/src/read.ts';
import {
  getImportResult,
  getSourceConnection,
  importPath,
  postImport,
  selectionOf,
} from '../packages/world/src/sources.ts';

const origin = (process.env.WORLD_CONTRACT_URL ?? '').trim();
const skip = origin ? false : 'WORLD_CONTRACT_URL is not set';
const tokenFrom = (name) => {
  const file = (process.env[name] ?? '').trim();
  assert.ok(file, name + ' must name a token file');
  return readFileSync(file, 'utf8').trim();
};

test('world read routes round trip against a live world', { skip }, async () => {
  const world = createWorldClient({ origin, token: tokenFrom('WORLD_CONTRACT_READ_TOKEN_FILE') });
  const page = await listObjects(world, { type: 'Task', limit: 100 });
  assert.ok(page.items.length > 0, 'the world has at least one Task');
  const header = page.items[0];
  assert.equal(header.object_type, 'Task');

  const object = await getObject(world, header.object_id);
  assert.equal(object.business?.object_id, header.object_id);
  assert.ok(Number.isInteger(object.business?.version));
  assert.match(object.protocol?.contract_version ?? '', /^(?:tkos\.)?world\/0\.[23]$/u);

  const events = await getObjectEvents(world, header.object_id);
  assert.ok(Array.isArray(events.events));

  const context = await getObjectContext(world, header.object_id, {
    question: '这项任务的进展如何？',
    budget: { max_chars: 12000, max_events_per_object: 3 },
    recent_days: 30,
  });
  assert.ok(context.markdown.trim());

  const company = await getCompanyContext(world, { question: '公司最近有哪些进展？', object_limit: 20 });
  assert.match(company.interface_version, /^(?:tkos\.)?world-company-context\/0\.1$/u);
  assert.ok(Array.isArray(company.context_pack.materials));
});

test('world source routes submit, read back and correct one import', { skip }, async () => {
  const source = createWorldClient({ origin, token: tokenFrom('WORLD_CONTRACT_SOURCE_TOKEN_FILE') });
  const connection = await getSourceConnection(source);
  assert.equal(connection.write_available, true);
  const choice = connection.selection?.choice ?? {};
  const taskId = choice.target_task_ids?.[0];
  assert.ok(taskId, 'the source selection names a target Task');
  const task = await getObject(source, taskId);
  const selection = selectionOf(connection.grant);
  const itemId = 'contract-' + Date.now();
  const at = new Date().toISOString();
  const request = (itemVersion, value) => ({
    selection_version: connection.grant.selection_version,
    increment: {
      format: 'world-source-increment/0.1',
      source_id: choice.source.source_id,
      origin_scope_id: connection.binding.scope_id,
      snapshot_version: choice.selected_snapshot,
      batch_id: itemId,
      source_ready_at: at,
      items: [
        {
          item_id: itemId,
          item_version: itemVersion,
          classification: 'fact',
          target_ref: taskId + '@' + task.business.version,
          field_key: 'state/current_state',
          value,
          quote: value,
          occurred_at: at,
          locator: 'contract-test:' + itemId,
        },
      ],
    },
  });

  const submitted = await postImport(source, {
    path: importPath(),
    body: request('v1', '契约测试：第一段完成'),
    selection,
  });
  assert.equal(submitted.imports.length, 1);
  const imported = submitted.imports[0];
  assert.equal(imported.source_item_id, itemId);

  const result = await getImportResult(source, imported.import_id);
  assert.equal(result.import.import_id, imported.import_id);
  assert.equal(result.import.binding?.scope_id, connection.binding.scope_id);

  const corrected = await postImport(source, {
    path: importPath(imported.import_id),
    body: {
      ...request('v2', '契约测试（更正）：第一段完成'),
      expected_version: result.import.version,
      correction_reference: 'contract-test:wording',
    },
    selection,
  });
  assert.equal(corrected.imports.length, 1);
  assert.equal(corrected.imports[0].source_item_id, itemId);
  assert.equal(corrected.imports[0].source_version, 'v2');
});
