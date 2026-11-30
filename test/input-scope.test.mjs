import test from 'node:test';
import assert from 'node:assert/strict';
import { validateMeetingInput } from '../packages/knowledge/src/input-scope.mjs';

const scope = { meetingId: 'session', instanceId: 'instance-1', contextId: 'context', audienceVersion: 0 };
const validate = (overrides) =>
  validateMeetingInput({
    scope,
    current: { ...scope },
    sources: [],
    companyAllowed: true,
    objectVersion: () => undefined,
    ...overrides,
  });

test('same room number with a different actual meeting instance cannot reuse history', () => {
  assert.equal(validate({ current: { ...scope, instanceId: 'instance-2' } }), false);
  assert.equal(validate({ current: { ...scope, instanceId: null } }), false);
});

test('missing current object version or failed authority read does not authorize old history', () => {
  const source = { id: 'object@7', objectId: 'object', version: 7, origin: 'world_context' };
  assert.equal(validate({ sources: [source] }), false);
  assert.equal(validate({ sources: [source], objectVersion: () => 7 }), true);
  assert.equal(validate({ sources: [source], objectVersion: () => 8 }), false);
  assert.equal(validate({ sources: [source], objectVersion: () => 7, worldAvailable: false }), false);
});

test('restored document content requires current instance and an independently available matching source', () => {
  const source = {
    id: 'doc@4',
    origin: 'feishu_meeting_document',
    meetingInstanceId: 'instance-1',
    documentVersion: '4',
  };
  assert.equal(validate({ sources: [source] }), false);
  assert.equal(validate({ sources: [source], documentCurrent: () => true }), true);
  assert.equal(
    validate({ sources: [{ ...source, meetingInstanceId: 'instance-2' }], documentCurrent: () => true }),
    false,
  );
});
