import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detectClue } from '@nexus/claims/meeting-clues.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const KINDS = ['decision', 'commitment', 'status_change', 'correction'];
const MEETING_EPOCH_MS = Date.parse('2026-11-30T02:00:00Z');

export async function readLabeledSet(split) {
  return JSON.parse(await readFile(resolve(root, 'test/fixtures/meeting-clues', split + '.json'), 'utf8'));
}

export function measureClues(set, detect = detectClue) {
  const rows = set.meetings.flatMap((meeting) =>
    meeting.utterances.map((utterance) => {
      const clue = detect(meeting.id, {
        participantId: utterance.speakerId,
        participantName: utterance.speakerName,
        text: utterance.text,
        startMs: MEETING_EPOCH_MS + utterance.startMs,
        endMs: MEETING_EPOCH_MS + utterance.endMs,
        final: true,
      });
      return { label: utterance.label, predicted: clue?.kind ?? 'none', text: utterance.text };
    }),
  );
  const score = (isLabeled, isPredicted) => {
    const labeled = rows.filter(isLabeled).length;
    const predicted = rows.filter(isPredicted).length;
    const correct = rows.filter((row) => isLabeled(row) && isPredicted(row)).length;
    return {
      labeled,
      predicted,
      correct,
      recall: labeled ? correct / labeled : null,
      precision: predicted ? correct / predicted : null,
    };
  };
  const kinds = Object.fromEntries(
    KINDS.map((kind) => [
      kind,
      score(
        (row) => row.label === kind,
        (row) => row.predicted === kind,
      ),
    ]),
  );
  const anyClue = score(
    (row) => row.label !== 'none',
    (row) => row.predicted !== 'none',
  );
  const misses = rows.filter((row) => row.label !== row.predicted);
  return { utterances: rows.length, kinds, anyClue, misses };
}

const percent = (value) => (value === null ? '-' : (value * 100).toFixed(0) + '%');

async function main() {
  for (const split of ['tuning', 'held-out']) {
    const result = measureClues(await readLabeledSet(split));
    console.log(split + ' (' + result.utterances + ' utterances)');
    for (const [kind, row] of [...Object.entries(result.kinds), ['any clue', result.anyClue]])
      console.log(
        '  ' +
          kind.padEnd(14) +
          ' labeled ' +
          String(row.labeled).padStart(3) +
          ' predicted ' +
          String(row.predicted).padStart(3) +
          ' recall ' +
          percent(row.recall).padStart(4) +
          ' precision ' +
          percent(row.precision).padStart(4),
      );
    if (process.argv.includes('--misses') && split === 'tuning')
      for (const miss of result.misses) console.log('    ' + miss.label + ' -> ' + miss.predicted + ': ' + miss.text);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
