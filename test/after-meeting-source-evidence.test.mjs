import test from 'node:test';
import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNexusPublicationCli } from '../after-meeting/nexus-publication-cli.mjs';
import { nexusMeetingIdentity } from '../packages/meeting/src/meeting-identity.mjs';
import { createFeishuSourceAdapter } from '../after-meeting/feishu-source-adapter.mjs';

const meeting = {
  id: '1234567890123456',
  note_id: 'synthetic-note',
  status: 3,
  topic: '真实工作进展',
  start_time: '1793491200',
  end_time: '1793494800',
  participants: [{ id: 'ou_synthetic_1', first_join_time: '1793491200', in_meeting_duration: 60, is_external: false }],
};
const note = { note_id: 'synthetic-note', note_display_type: 'normal', verbatim_doc_token: 'doc-one' };
const document = {
  document_id: 'doc-one',
  revision_id: 'v1',
  content:
    '<cite user-id="ou_synthetic_1" user-name="Synthetic participant"></cite> 00:00:03\n接口联调任务已经通过联调。',
  reference_map: {},
};
const cli = async (args) => ({ ok: true, identity: 'user', data: args[0] === 'note' ? { note } : { document } });

test('the default real source adapter does not invent a recording clock or business scope', async () => {
  const result = await createFeishuSourceAdapter({ cli }).artifacts(meeting);
  assert.equal(result.source.turns[0].at, null);
  assert.equal(result.source.turns[0].scope, 'unknown');
  assert.equal(result.source.turns[0].speakerVerified, true);
});

test('maintainer evidence is bound to exact meeting and source id/version/hash before the original parser uses it', async () => {
  const plain = await createFeishuSourceAdapter({ cli }).artifacts(meeting),
    id = plain.source.turns[0].id;
  let requested;
  const result = await createFeishuSourceAdapter({
    cli,
    sourceEvidence: async (current) => {
      requested = current;
      return {
        ...current,
        reference: 'recording-proof:synthetic-recording-zero',
        anchor: { verified: true, kind: 'recording_zero', at: '2026-11-01T00:00:00Z' },
        classifications: { [id]: { verified: true, sourceVersion: 'v1', scope: 'production' } },
        readyAtVerified: true,
        readyAt: '2026-11-01T02:00:00Z',
      };
    },
  }).artifacts(meeting);
  assert.equal(requested.meetingId, meeting.id);
  assert.equal(requested.sourceId, document.document_id);
  assert.equal(requested.sourceVersion, 'v1');
  assert.equal(requested.sourceHash, plain.source.hash);
  assert.equal(result.source.turns[0].id, id);
  assert.equal(result.source.turns[0].at, '2026-11-01T00:00:03.000Z');
  assert.equal(result.source.turns[0].scope, 'production');
  assert.equal(result.source.readyAt, '2026-11-01T02:00:00Z');
  assert.equal(result.source.provenance.statementEvidenceReference, 'recording-proof:synthetic-recording-zero');
});

test('stale or credential-bearing evidence leaves the source unknown without breaking the minutes read path', async () => {
  const plain = await createFeishuSourceAdapter({ cli }).artifacts(meeting),
    id = plain.source.turns[0].id;
  for (const change of [
    { sourceVersion: 'old-version' },
    { sourceHash: 'different-body' },
    { meetingId: '9999999999999999' },
    { reference: 'https://example.invalid/proof?access_token=must-not-enter-the-source' },
  ]) {
    const result = await createFeishuSourceAdapter({
      cli,
      sourceEvidence: async (current) => ({
        ...current,
        reference: 'recording-proof:synthetic',
        anchor: { verified: true, kind: 'recording_zero', at: '2026-11-01T00:00:00Z' },
        classifications: { [id]: { verified: true, sourceVersion: 'v1', scope: 'production' } },
        ...change,
      }),
    }).artifacts(meeting);
    assert.equal(result.status, 'ready');
    assert.equal(result.source.turns[0].at, null);
    assert.equal(result.source.turns[0].scope, 'unknown');
    assert.equal(result.audit.sourceEvidenceStatus, 'binding_mismatch');
    assert.equal(result.source.provenance.statementEvidenceReference, null);
  }
});

test('an unavailable evidence configuration leaves normal minutes readable instead of failing the whole source adapter', async () => {
  const result = await createFeishuSourceAdapter({
    cli,
    sourceEvidence: async () => {
      throw Error('Synthetic metadata unavailable');
    },
  }).artifacts(meeting);
  assert.equal(result.status, 'ready');
  assert.equal(result.audit.sourceEvidenceStatus, 'unavailable');
  assert.equal(result.source.turns[0].at, null);
  assert.equal(result.source.turns[0].scope, 'unknown');
});

test('an embedded Feishu transcript stays bound to its exact note and content version', async () => {
  const noteId = '123456789012345789';
  const unifiedMeeting = { ...meeting, note_id: noteId };
  let content = document.content;
  const calls = [];
  const read = async (args) => {
    calls.push(args);
    const data = args.includes('+detail')
      ? { note: { note_id: noteId, note_display_type: 'unified' } }
      : { note_id: noteId, transcript_format: 'markdown', content };
    return { ok: true, identity: 'user', data };
  };
  const adapter = createFeishuSourceAdapter({ cli: read });
  const first = await adapter.artifacts(unifiedMeeting);
  assert.equal(first.status, 'ready');
  assert.equal(first.source.id, 'note:' + noteId);
  assert.equal(first.source.turns[0].speakerId, 'ou_synthetic_1');
  assert.equal(first.source.turns[0].timeVerified, false);
  assert.equal(first.source.turns[0].scope, 'unknown');
  assert.deepEqual(calls[1], [
    'note',
    '+transcript',
    '--note-id',
    noteId,
    '--output',
    'transcript.md',
    '--as',
    'user',
    '--format',
    'json',
  ]);
  content = content.replace('已经', '尚未');
  const revised = await adapter.artifacts(unifiedMeeting);
  assert.notEqual(revised.revision, first.revision);
  assert.notEqual(revised.source.turns[0].id, first.source.turns[0].id);
});

test('embedded transcript CLI reads only the approved note into temporary storage', async () => {
  const { appId, openId, profile } = nexusMeetingIdentity;
  const noteId = '123456789012345789';
  let lastDirectory,
    calls = 0,
    receiptNote = noteId;
  const cli = createNexusPublicationCli({
    readIdentity: async () => JSON.stringify({ appId, openId }),
    readConfig: async () => JSON.stringify({ apps: [{ appId, name: profile, users: [{ userOpenId: openId }] }] }),
    run: async (_file, args, options) => {
      if (args.includes('status'))
        return {
          stdout: JSON.stringify({
            appId,
            identity: 'user',
            verified: true,
            identities: { user: { openId, tokenStatus: 'valid', verified: true } },
          }),
        };
      calls++;
      lastDirectory = options.cwd;
      await writeFile(join(lastDirectory, 'transcript.md'), document.content);
      return {
        stdout: JSON.stringify({
          ok: true,
          identity: 'user',
          data: {
            note_id: receiptNote,
            transcript_format: 'markdown',
            size_bytes: Buffer.byteLength(document.content),
          },
        }),
      };
    },
  });
  const args = [
    'note',
    '+transcript',
    '--note-id',
    noteId,
    '--output',
    'transcript.md',
    '--as',
    'user',
    '--format',
    'json',
  ];
  assert.equal((await cli(args)).data.content, document.content);
  await assert.rejects(stat(lastDirectory), { code: 'ENOENT' });
  await assert.rejects(cli(args.map((arg) => (arg === 'transcript.md' ? '../unauthorized.md' : arg))), {
    code: 'PUBLICATION_COMMAND_REJECTED',
  });
  assert.equal(calls, 1);
  receiptNote = '123456789012345788';
  await assert.rejects(cli(args), { code: 'UNIFIED_TRANSCRIPT_INVALID' });
  await assert.rejects(stat(lastDirectory), { code: 'ENOENT' });
});
