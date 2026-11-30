export type Emit = (type: string, payload: Record<string, unknown>) => void;

export type AsrEntry = {
  participantId: string;
  participantName: string;
  text: string;
  startMs: number;
  endMs: number;
  final: boolean;
  revisionOf: string | null;
};

export type AsrStream = {
  push: (pcm: Buffer, at: number) => void;
  close: () => void;
  ended?: boolean;
  channel?: { done: Promise<unknown> };
};

export type CreateAsr = (
  speech: unknown,
  options: {
    participantId: string;
    participantName: string;
    onTranscript: (entry: AsrEntry) => { id: string | null };
    onGap?: (reason?: string) => void;
  },
) => AsrStream;

export type ModelTarget = { model: string; claude: boolean; endpoint: URL };

export type Transport = typeof fetch;

export type CodedError = Error & { code?: string };
