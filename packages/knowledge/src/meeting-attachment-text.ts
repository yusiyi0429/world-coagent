import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';
import { type ExtractedUnits, readSpreadsheet, spreadsheetPart } from './meeting-attachment-spreadsheet.ts';

export type AttachmentText = { text: string; truncated: boolean };
type WorkerReply = { ok: true; result: AttachmentText } | { ok: false };

const MAX_TEXT = 14_000;
const MAX_XML_BYTES = 12 * 1024 * 1024;
const MAX_PAGES = 50;
const PARSE_TIMEOUT_MS = 8_000;

export const attachmentFormat = (name: string | null | undefined) =>
  /\.(docx|pptx|xlsx|pdf)$/iu.exec(name || '')?.[1].toLowerCase() || null;

export function extractAttachmentText(
  bytes: Uint8Array,
  format: string | null,
  { signal }: { signal?: AbortSignal | undefined } = {},
): Promise<AttachmentText> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: [],
      workerData: { bytes, format },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    const finish = (error: unknown, result?: AttachmentText) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result as AttachmentText);
    };
    const abort = () => finish(signal?.reason);
    const timer = setTimeout(() => finish(Error('Attachment parser timed out')), PARSE_TIMEOUT_MS);
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', (message: WorkerReply) =>
      message.ok ? finish(null, message.result) : finish(Error('Unsupported or unreadable attachment')),
    );
    worker.once('error', finish);
    worker.once('exit', () => finish(Error('Attachment parser exited')));
  });
}

function xmlParagraphs(bytes: Uint8Array, namespace: string) {
  const parser = new SaxesParser({ xmlns: true });
  let paragraph = '',
    inText = false;
  const paragraphs: string[] = [];
  parser.on('doctype', () => {
    throw Error('Unsupported XML doctype');
  });
  parser.on('opentag', (node) => {
    if (node.uri !== namespace) return;
    if (node.local === 't') inText = true;
    if (node.local === 'tab' || node.local === 'br') paragraph += ' ';
  });
  parser.on('text', (value) => {
    if (inText) paragraph += value;
  });
  parser.on('closetag', (node) => {
    if (node.uri !== namespace) return;
    if (node.local === 't') inText = false;
    if (node.local === 'p') {
      if (paragraph.trim()) paragraphs.push(paragraph.trim());
      paragraph = '';
    }
  });
  parser.write(new TextDecoder().decode(bytes)).close();
  return paragraphs.join('\n');
}

function readOffice(bytes: Uint8Array, format: string): ExtractedUnits {
  const word = format === 'docx';
  const eligible =
    format === 'xlsx'
      ? spreadsheetPart
      : (name: string) => (word ? name === 'word/document.xml' : /^ppt\/slides\/slide\d+\.xml$/u.test(name));
  let total = 0;
  const entries = unzipSync(bytes, {
    filter: (entry) => {
      if (!eligible(entry.name)) return false;
      total += entry.originalSize;
      if (total > MAX_XML_BYTES) throw Error('Attachment XML exceeds limit');
      return true;
    },
  });
  if (format === 'xlsx') return readSpreadsheet(entries, { maxSheets: MAX_PAGES, maxText: MAX_TEXT });
  const names = Object.keys(entries).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const namespace = word
    ? 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    : 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const units = names.slice(0, MAX_PAGES).map((name) => {
    const body = xmlParagraphs(entries[name], namespace);
    return body && (word ? body : '第 ' + name.match(/slide(\d+)/u)?.[1] + ' 张幻灯片\n' + body);
  });
  return { units, incomplete: names.length > MAX_PAGES || units.some((body) => !body) };
}

async function readPdf(bytes: Uint8Array): Promise<ExtractedUnits> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const packageRoot = import.meta.resolve('pdfjs-dist/package.json');
  const asset = (name: string) => fileURLToPath(new URL(name + '/', packageRoot));
  const loading = getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    useWorkerFetch: false,
    cMapUrl: asset('cmaps'),
    standardFontDataUrl: asset('standard_fonts'),
    wasmUrl: asset('wasm'),
  });
  try {
    const document = await loading.promise;
    const units: string[] = [];
    for (let number = 1; number <= Math.min(MAX_PAGES, document.numPages); number++) {
      const page = await document.getPage(number);
      const body = (await page.getTextContent()).items
        .map((item) => ('str' in item ? item.str || '' : ''))
        .join(' ')
        .trim();
      units.push(body && '第 ' + number + ' 页\n' + body);
      page.cleanup();
    }
    return { units, incomplete: document.numPages > MAX_PAGES || units.some((body) => !body) };
  } finally {
    await loading.destroy();
  }
}

async function parse(bytes: Uint8Array, format: string) {
  if (format === 'pdf' && !new TextDecoder().decode(bytes.subarray(0, 8)).startsWith('%PDF-'))
    throw Error('Invalid PDF header');
  const { units, incomplete } = format === 'pdf' ? await readPdf(bytes) : readOffice(bytes, format);
  const fullText = units.filter(Boolean).join('\n\n');
  if (!fullText) throw Error('No text layer');
  return { text: fullText.slice(0, MAX_TEXT), truncated: incomplete || fullText.length > MAX_TEXT };
}

if (!isMainThread) {
  try {
    const { bytes, format } = workerData as { bytes: Uint8Array; format: string };
    parentPort?.postMessage({ ok: true, result: await parse(bytes, format) } satisfies WorkerReply);
  } catch {
    parentPort?.postMessage({ ok: false } satisfies WorkerReply);
  }
}
