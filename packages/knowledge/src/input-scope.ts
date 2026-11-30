import { fromWorld } from './briefing.ts';
import type { Source } from './types.ts';

type MeetingScope = { instanceId?: string; meetingId?: string; contextId?: string; audienceVersion?: number | string };
type ObjectVersion = number | string | null | undefined;

export function validateMeetingInput({
  scope,
  current,
  sources,
  companyAllowed,
  readFailures = [],
  objectVersion,
  documentCurrent = () => false,
  progressCurrent = () => false,
  worldAvailable = true,
}: {
  scope: MeetingScope | null | undefined;
  current: MeetingScope;
  sources: Source[];
  companyAllowed: boolean;
  readFailures?: string[];
  objectVersion: (objectId: string) => ObjectVersion;
  documentCurrent?: (source: Source) => boolean;
  progressCurrent?: (source: Source) => boolean;
  worldAvailable?: boolean;
}) {
  if (
    !scope ||
    !current.instanceId ||
    scope.instanceId !== current.instanceId ||
    scope.meetingId !== current.meetingId ||
    scope.contextId !== current.contextId ||
    scope.audienceVersion !== current.audienceVersion
  )
    return false;
  return sources.every((source) => {
    const isWorld = fromWorld(source);
    const isMeeting = String(source.origin).startsWith('feishu_meeting_');
    const isProgress = source.origin === 'curated_company_progress';
    if ((isWorld || isMeeting || isProgress) && !companyAllowed) return false;
    if (source.stale || (source.objectId && readFailures.includes(source.objectId))) return false;
    if (isWorld && !worldAvailable) return false;
    if (isMeeting && (source.meetingInstanceId !== current.instanceId || !documentCurrent(source))) return false;
    if (isProgress && !progressCurrent(source)) return false;
    const expected = source.version ?? String(source.id || '').match(/@(\d+)(?:#|$)/u)?.[1];
    if (source.objectId && expected != null) {
      const latest = objectVersion(source.objectId);
      if (latest == null || String(expected) !== String(latest)) return false;
    }
    return (source.objectVersions || []).every((item) => {
      const version = objectVersion(item.objectId);
      return item.version != null && version != null && String(item.version) === String(version);
    });
  });
}
