import { SaxesParser, type SaxesTagNS } from 'saxes';
import type { Unzipped } from 'fflate';

const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';

export const spreadsheetPart = (name: string) =>
  /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[\w.-]+\.xml)$/u.test(name);

export type ExtractedUnits = { units: string[]; incomplete: boolean };

export function readSpreadsheet(
  entries: Unzipped,
  { maxSheets, maxText }: { maxSheets: number; maxText: number },
): ExtractedUnits {
  const names: { name: string; id: string | undefined }[] = [];
  const paths = new Map<string | undefined, string>();
  const strings: string[] = [];
  readXml(entries['xl/workbook.xml'], SHEET_NS, {
    open(node) {
      if (node.local !== 'sheet' || !['', 'visible'].includes(attribute(node, 'state'))) return;
      const relationship = Object.values(node.attributes).find((item) => item.uri === REL_NS && item.local === 'id');
      names.push({ name: attribute(node, 'name'), id: relationship?.value });
    },
  });
  readXml(entries['xl/_rels/workbook.xml.rels'], PACKAGE_REL_NS, {
    open(node) {
      if (
        node.local !== 'Relationship' ||
        attribute(node, 'Type') !== REL_NS + '/worksheet' ||
        attribute(node, 'TargetMode') === 'External'
      )
        return;
      const target = attribute(node, 'Target').replace(/^\/xl\//u, '');
      if (/^worksheets\/[\w.-]+\.xml$/u.test(target)) paths.set(attribute(node, 'Id'), 'xl/' + target);
    },
  });
  if (entries['xl/sharedStrings.xml']) {
    let string = '';
    readXml(entries['xl/sharedStrings.xml'], SHEET_NS, {
      open(node) {
        if (node.local === 'si') string = '';
      },
      text(value, parent) {
        if (parent === 't') string += value;
      },
      close(node) {
        if (node.local === 'si') strings.push(string);
      },
    });
  }

  const units: string[] = [];
  let incomplete = names.length > maxSheets;
  let remaining = maxText;
  for (const sheet of names.slice(0, maxSheets)) {
    const path = paths.get(sheet.id);
    const bytes = path === undefined ? undefined : entries[path];
    if (!bytes) {
      incomplete = true;
      continue;
    }
    const label = '工作表：' + sheet.name + '\n';
    const result = readSheet(bytes, strings, remaining - label.length);
    incomplete ||= result.incomplete;
    if (!result.body) continue;
    units.push(label + result.body);
    remaining -= label.length + result.body.length + 2;
    if (remaining <= 0 && units.length < names.length) {
      incomplete = true;
      break;
    }
  }
  return { units, incomplete };
}

function attribute(node: SaxesTagNS, name: string) {
  return node.attributes[name]?.value || '';
}

type XmlHandlers = {
  open?: (node: SaxesTagNS) => void;
  text?: (value: string, parent: string) => void;
  close?: (node: SaxesTagNS) => void;
};

function readXml(bytes: Uint8Array | undefined, namespace: string, handlers: XmlHandlers) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: SaxesTagNS[] = [];
  parser.on('doctype', () => {
    throw Error('Unsupported XML doctype');
  });
  parser.on('opentag', (node) => {
    stack.push(node);
    if (node.uri === namespace) handlers.open?.(node);
  });
  const append = (value: string) => {
    const current = stack.at(-1);
    if (current?.uri === namespace && !stack.some((node) => node.local === 'rPh')) {
      handlers.text?.(value, current.local);
    }
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', (node) => {
    if (node.uri === namespace) handlers.close?.(node);
    stack.pop();
  });
  parser.write(new TextDecoder().decode(bytes)).close();
}

type Cell = { address: string; type: string; styled: boolean | string; raw: string; formula: boolean };

function readSheet(bytes: Uint8Array, strings: string[], budget: number) {
  let cell: Cell | null | undefined;
  let body = '';
  let separator = '';
  let incomplete = false;
  readXml(bytes, SHEET_NS, {
    open(node) {
      if (node.local === 'row') separator = body ? '\n' : '';
      if (node.local === 'c')
        cell = {
          address: attribute(node, 'r'),
          type: attribute(node, 't'),
          styled: attribute(node, 's') && attribute(node, 's') !== '0',
          raw: '',
          formula: false,
        };
      if (cell && node.local === 'f') cell.formula = true;
    },
    text(value, parent) {
      if (cell && (parent === 'v' || (cell.type === 'inlineStr' && parent === 't'))) cell.raw += value;
    },
    close(node) {
      if (!cell || node.local !== 'c') return;
      const value = displayCell(cell, strings);
      if (value === null) incomplete = true;
      if (value) {
        const next = separator + (cell.address ? cell.address + '=' : '') + value;
        if (body.length + next.length <= budget) {
          body += next;
          separator = ' | ';
        } else {
          incomplete = true;
        }
      }
      cell = null;
    },
  });
  return { body, incomplete };
}

function displayCell(cell: Cell, strings: string[]) {
  const { raw, type, styled, formula } = cell;
  if (!raw) return formula ? null : '';
  let value: string | undefined = raw;
  if (type === 's') value = /^\d+$/u.test(raw) ? strings[Number(raw)] : undefined;
  if (type === 'b') value = ({ 0: '否', 1: '是' } as Record<string, string>)[raw];
  if (type === 'e' || value === undefined) return null;
  if ((!type || type === 'n') && styled) value += '（未套用显示格式）';
  if (formula) value += '（公式缓存值）';
  return value.replace(/[\r\n\t]+/gu, ' ').trim();
}
