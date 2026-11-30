import { createHash } from 'node:crypto';
import type { Source } from './types.ts';
export type MeetingObjectAnchor = {
  objectId: string;
  businessVersion: number | null;
  sourceId: string;
  sourceVersion: string;
  sourceHash: string;
  sourceUrl: string | null;
  quote: string;
  anchorHash: string;
};
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
export function explicitMeetingObjectAnchors(documents: Source[] = [], meetingId: string) {
  const out: MeetingObjectAnchor[] = [],
    seen = new Set<string>();
  for (const s of documents) {
    if (
      s.status !== 'ready' ||
      s.origin !== 'feishu_meeting_document' ||
      s.meetingInstanceId !== meetingId ||
      !s.documentVersion ||
      !s.contentDigest
    )
      continue;
    for (const match of String(s.text || '').matchAll(new RegExp('(' + uuid + ')(?:@(\\d+))?', 'giu'))) {
      const id = match[1].toLowerCase(),
        key = id + '|' + s.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const quote = String(s.text).slice(Math.max(0, match.index - 40), match.index + match[0].length + 40);
      out.push({
        objectId: id,
        businessVersion: match[2] ? Number(match[2]) : null,
        sourceId: s.id,
        sourceVersion: String(s.documentVersion),
        sourceHash: s.contentDigest,
        sourceUrl: (s.sourceUrls || [])[0] || null,
        quote,
        anchorHash: createHash('sha256')
          .update(JSON.stringify([s.id, s.documentVersion, s.contentDigest, quote]))
          .digest('hex'),
      });
      if (out.length >= 30) return out;
    }
  }
  return out;
}
