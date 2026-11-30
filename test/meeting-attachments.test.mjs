import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { MeetingDocumentReader } from '../packages/knowledge/src/meeting-documents.mjs';
import { MeetingMaterials } from '../packages/knowledge/src/meeting-materials.mjs';
import { buildStandingBrief } from '../packages/knowledge/src/standing-brief.mjs';

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const makeDocx = (value) =>
  zipSync({
    'word/document.xml': strToU8(
      '<w:document xmlns:w="' + ns + '"><w:body><w:p><w:r><w:t>' + value + '</w:t></w:r></w:p></w:body></w:document>',
    ),
  });
const ref = {
  kind: 'file',
  token: 'FixtureAttachment',
  title: '合成交付说明.docx',
  calendarId: 'fixture-calendar',
  eventId: 'fixture-event',
};

test('dedicated attachment reader downloads exact bytes, extracts Word text and checks content digests', async () => {
  let bytes = makeDocx('青岚接口周五冻结');
  const calls = [];
  const reader = new MeetingDocumentReader({
    run: async (args, signal, { cwd }) => {
      calls.push(args);
      await writeFile(join(cwd, args[args.indexOf('--output') + 1]), bytes);
      return { saved_path: 'material.docx', size_bytes: bytes.length };
    },
  });
  const source = await reader.read({ ...ref, size: bytes.length });
  assert.match(source.text, /青岚接口周五冻结/);
  assert.equal(source.objectId, ref.token);
  assert.equal(
    await reader.validate(
      { ...ref, size: bytes.length },
      { documentId: ref.token, contentDigest: source.contentDigest },
    ),
    true,
  );
  bytes = makeDocx('青岚接口周四冻结');
  assert.equal(
    await reader.validate(
      { ...ref, size: bytes.length },
      { documentId: ref.token, contentDigest: source.contentDigest },
    ),
    false,
  );
  assert.ok(
    calls.every(
      (args) =>
        args
          .join(' ')
          .includes('--profile nexus-meeting-reader api GET /open-apis/drive/v1/medias/FixtureAttachment/download') &&
        args.at(-1) === 'bot',
    ),
  );
});

test('attachment reader rejects unbound or unsupported files before downloading', async () => {
  const reader = new MeetingDocumentReader({ run: () => assert.fail('Unexpected attachment download') });
  for (const missing of [
    { ...ref, calendarId: '' },
    { ...ref, eventId: '' },
    { ...ref, title: 'legacy.doc' },
    { ...ref, size: 50 * 1024 * 1024 },
  ]) {
    await assert.rejects(reader.read({ size: 42, ...missing }), {
      code: missing.size ? 'MEETING_ATTACHMENT_SIZE' : 'MEETING_DOCUMENT_UNSUPPORTED',
    });
  }
});

import { extractAttachmentText } from '../packages/knowledge/src/meeting-attachment-text.mjs';

test('PowerPoint retains slide positions and never substitutes a filename for empty content', async () => {
  const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const slide = (value) =>
    strToU8('<slide xmlns:a="' + drawing + '"><a:p><a:r><a:t>' + value + '</a:t></a:r></a:p></slide>');
  const bytes = zipSync({ 'ppt/slides/slide10.xml': slide('最后一张'), 'ppt/slides/slide2.xml': slide('第二张') });
  const result = await extractAttachmentText(bytes, 'pptx');
  assert.match(result.text, /第 2 张幻灯片\n第二张[\s\S]+第 10 张幻灯片\n最后一张/);
  await assert.rejects(extractAttachmentText(zipSync({ 'ppt/slides/slide1.xml': slide('') }), 'pptx'));
});

test('PDF text extraction returns a page locator without interpreting an image as text', async () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Nexus synthetic evidence) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += i + 1 + ' 0 obj\n' + body + '\nendobj\n';
  }
  const xref = pdf.length;
  pdf +=
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' +
    xref +
    '\n%%EOF\n';
  const result = await extractAttachmentText(Buffer.from(pdf), 'pdf');
  assert.match(result.text, /第 1 页\nNexus synthetic evidence/);
  assert.equal(result.truncated, false);
});

test('first briefing reads an attached Excel workbook with sheet names, cells and cached value provenance', async () => {
  const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRelNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const parts = {
    'xl/workbook.xml': `<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><sheets>
      <sheet name="交付计划" sheetId="2" r:id="rId2"/>
      <sheet name="历史备份" sheetId="1" state="hidden" r:id="rId1"/>
      </sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRelNs}">
      <Relationship Id="rId1" Type="${relNs}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${relNs}/worksheet" Target="/xl/worksheets/sheet2.xml"/>
      </Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="${sheetNs}"><si><r><t>青岚</t></r><r><t>交付</t></r></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${sheetNs}"><sheetData><row r="1">
      <c r="A1" t="inlineStr"><is><t>旧资料</t></is></c></row></sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${sheetNs}"><sheetData><row r="1">
      <c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>周五交付</t></is></c>
      </row><row r="2"><c r="B2" s="1"><v>0.5</v></c><c r="C2"><f>1+2</f><v>3</v></c>
      <c r="D2"><f>1+3</f></c></row></sheetData></worksheet>`,
  };
  const bytes = zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)])));
  let attempts = 0;
  const reader = new MeetingDocumentReader({
    run: async (args, signal, { cwd }) => {
      const filename = args[args.indexOf('--output') + 1];
      assert.equal(filename, 'material.xlsx');
      if (++attempts === 1) throw Object.assign(Error('connection reset'), { code: 'ECONNRESET' });
      await writeFile(join(cwd, filename), bytes);
      return { identity: 'bot', ok: true };
    },
  });
  let read;
  const meetingId = '123456789012345678';
  const meetingNo = '123456789';
  const now = 100000;
  const materials = new MeetingMaterials({
    meetingId,
    meetingNo,
    allowed: () => true,
    clock: () => now,
    reader: { read: (...args) => (read = reader.read(...args)) },
  });
  materials.observe({
    meetingId,
    meetingNo,
    observedAt: now,
    meeting: { id: meetingId, meeting_no: meetingNo, status: 2 },
    calendar: {
      meetingId,
      status: 'matched',
      calendarId: 'fixture-calendar',
      eventId: 'fixture-event',
      attachments: [{ file_token: 'ExcelAttachment', file_size: bytes.length, name: '交付计划.xlsx' }],
    },
  });
  assert.equal(materials.readyForFirstBriefing(), false);
  await read;
  assert.equal(attempts, 2);
  assert.equal(materials.readyForFirstBriefing(), true);
  const [doc] = materials.briefingDocuments();
  assert.equal(doc.documentId, 'ExcelAttachment');
  assert.equal(doc.status, 'ready');
  assert.match(doc.text, /工作表：交付计划\nA1=青岚交付 \| C1=周五交付/);
  assert.match(doc.text, /B2=0\.5（未套用显示格式） \| C2=3（公式缓存值）/);
  assert.doesNotMatch(doc.text, /旧资料|历史备份|1\+3/);
  assert.equal(doc.truncated, true);
  const brief = await buildStandingBrief({
    world: { list: async () => [] },
    topic: '青岚交付',
    documents: materials.briefingDocuments(),
  });
  assert.match(brief.text, /交付计划\.xlsx[^\n]+A1=青岚交付 \| C1=周五交付/u);
  assert.equal(brief.documentBriefs[0].documentId, 'ExcelAttachment');
  assert.equal(brief.documentBriefs[0].contentDigest, doc.contentDigest);
});

test('a transient attachment download retries with a fresh output file', async () => {
  const bytes = makeDocx('唯一材料：青岚周五验收。');
  const transient = [
    Object.assign(Error('connection reset'), { code: 'ECONNRESET' }),
    Object.assign(Error('CLI failed'), {
      code: 4,
      stderr: JSON.stringify({
        ok: false,
        identity: 'bot',
        error: { type: 'network', subtype: 'transport', retryable: true },
      }),
    }),
  ];
  for (const failure of transient) {
    let attempts = 0;
    const reader = new MeetingDocumentReader({
      run: async (args, signal, { cwd }) => {
        const path = join(cwd, args[args.indexOf('--output') + 1]);
        if (++attempts === 1) {
          await writeFile(path, bytes.subarray(0, 8));
          throw failure;
        }
        await writeFile(path, bytes, { flag: 'wx' });
        return { ok: true, identity: 'bot' };
      },
    });
    const result = await reader.read({ ...ref, size: bytes.length });
    assert.match(result.text, /青岚周五验收/);
    assert.equal(attempts, 2);
  }
});

test('a definite authorization failure and a mismatched response size are not retried inline', async () => {
  const bytes = makeDocx('附件正文');
  for (const { deny, code } of [
    { deny: true, code: 'MEETING_DOCUMENT_UNAVAILABLE' },
    { deny: false, code: 'MEETING_ATTACHMENT_INTEGRITY' },
  ]) {
    let attempts = 0;
    const reader = new MeetingDocumentReader({
      run: async (args, signal, { cwd }) => {
        attempts++;
        if (deny) {
          const stderr = JSON.stringify({
            ok: false,
            identity: 'bot',
            error: { type: 'authorization', subtype: 'missing_scope' },
          });
          throw Object.assign(Error('CLI failed'), { code: 3, stderr });
        }
        await writeFile(join(cwd, args[args.indexOf('--output') + 1]), bytes.subarray(0, 8));
        return { ok: true, identity: 'bot' };
      },
    });
    await assert.rejects(reader.read({ ...ref, size: bytes.length }), { code });
    assert.equal(attempts, 1);
  }
});
