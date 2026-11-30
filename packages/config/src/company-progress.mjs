import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { projectRoot } from './env.mjs';

export function readCompanyProgress(directory = projectRoot) {
  const text = readFileSync(resolve(directory, 'config/company-progress.md'), 'utf8').trim();
  const [title, asOf] = text.split('\n');
  if (!title || !asOf?.startsWith('截至')) throw new Error('Company progress requires a title and reporting date');
  const contentDigest = createHash('sha256').update(text).digest('hex');
  return {
    id: 'company-progress:' + contentDigest,
    origin: 'curated_company_progress',
    classification: 'provided_background',
    title,
    asOf: asOf.slice(2),
    contentDigest,
    text,
  };
}
