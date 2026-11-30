import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { glossaryNote } from '@nexus/knowledge/glossary.ts';

// One Nexus, three ways of answering (user 10-26): the persona core (who it is, the company's stance, tone, hard
// rules) is shared; each mode adds only its own "how to answer". The files are read when a prompt is built, so an
// edited file (NEXUS_PERSONA_DIR, e.g. a mounted folder) takes effect without rebuilding the image.
const bundled = join(dirname(fileURLToPath(import.meta.url)), 'persona');
export type PersonaSection = { name: string; origin: string; text: string };

export const personaModes: Record<string, string[]> = {
  'search-query': ['search-query'],
  fast: ['core', 'fast'], // the voice: one judgement, then stop
  'slow-quick': ['core', 'slow-quick'], // the slow brain on every question
  'slow-deep': ['core', 'slow-deep'], // rewriting a TKOS Chat research result (asked for explicitly)
  'chat-research': ['chat-research'], // the message sent to TKOS Chat
};
const files = ['core', 'fast', 'slow-quick', 'slow-deep', 'boards', 'chat-research', 'search-query'];
export const personaDir = (env: NodeJS.ProcessEnv = process.env) => env.NEXUS_PERSONA_DIR || bundled;

const cache = new Map<string, { mtimeMs: number; size: number; text: string }>();
function read(dir: string, name: string) {
  const path = join(dir, name + '.md'),
    { mtimeMs, size } = statSync(path),
    hit = cache.get(path);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.text;
  const text = readFileSync(path, 'utf8').trim();
  cache.set(path, { mtimeMs, size, text });
  return text;
}
// A file missing from an override folder comes from the bundled copy.
function file(name: string) {
  const dir = personaDir();
  try {
    return read(dir, name);
  } catch (error) {
    if (dir !== bundled) return read(bundled, name);
    throw error;
  }
}

export function personaSections(mode: string, vars: Record<string, string> = {}): PersonaSection[] {
  const parts = personaModes[mode];
  if (!parts) throw Error('Unknown persona mode: ' + mode);
  const fill: Record<string, string> = { glossary: glossaryNote(), boards: file('boards'), ...vars };
  return parts.map((name) => ({
    name,
    origin: 'local_persona',
    text: file(name).replace(/\{\{(\w+)\}\}/g, (m, k) => fill[k] ?? m),
  }));
}
export function personaPrompt(mode: string, vars: Record<string, string> = {}) {
  return personaSections(mode, vars)
    .map((part) => part.text)
    .join('\n\n');
}
// Recorded with every answer, so a trace shows which wording produced it.
export function personaVersion() {
  const h = createHash('sha256');
  for (const name of files) h.update(name + '\0' + file(name) + '\0');
  return h.digest('hex').slice(0, 12);
}
