export type RecordRow = { id?: string; at: string; by: string; text: string };
export type ObjectRecord = RecordRow & { objectId?: string; title?: string; type?: string };

export type MissionRow = { id?: string; title?: string; owner?: string; status?: string; goal?: string };

export type Source = {
  id: string;
  origin?: string;
  classification?: string;
  title?: string;
  text?: string;
  stale?: boolean;
  conflict?: boolean;
  objectId?: string;
  version?: number | string | null;
  objectVersions?: { objectId: string; version?: number | string | null }[];
  records?: ObjectRecord[];
  missionRows?: MissionRow[];
  complete?: boolean;
  period?: string;
  asOf?: string;
  coverageNote?: string;
  meetingInstanceId?: string;
  contextEpoch?: number;
  documentId?: string;
  documentVersion?: string;
  contentDigest?: string;
  sourceUrls?: string[];
  truncated?: boolean;
  retrievedAt?: string;
  status?: string;
  reason?: string;
};

export type TranscriptLine = {
  text?: string;
  final?: boolean;
  self?: boolean;
  isAgent?: boolean;
  participantName?: string;
  participantId?: string;
  source?: string;
  startMs?: number;
  endMs?: number;
  calibration?: string;
  nativeText?: string;
  revisionOf?: string;
};
export type TranscriptEntry = TranscriptLine & {
  id?: string;
  type?: string;
  at?: number | string;
  speaker?: string;
  payload?: TranscriptLine;
};

export type BriefEntry = {
  objectId: string | undefined;
  type: string | undefined;
  title: string;
  version: number | undefined;
  domainId?: string | null | undefined;
  owner: string;
  status: string;
  goal: string;
  unit: string;
  unitKind?: string;
  outcome: string;
  progress: string;
  progressAt: string | null;
  snapshotId: string | null;
  snapshotVersion?: number | null;
  record?: RecordRow | null;
  goalStatus?: string;
  goalId?: string | null;
  goalVersion?: number | null;
};
