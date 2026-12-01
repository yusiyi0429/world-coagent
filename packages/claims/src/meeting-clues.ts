export type ClueKind = 'decision' | 'commitment' | 'status_change' | 'correction';

export type Clue = {
  id: string;
  kind: ClueKind;
  meetingId: string;
  speakerId: string;
  speakerName: string;
  quote: string;
  startMs: number;
  endMs: number;
  origin: 'in_meeting';
  basis: string;
};

export type CaptionEntry = {
  participantId: string;
  participantName?: string;
  text: string;
  startMs: number;
  endMs: number;
  final?: boolean;
};

export function detectClue(_meetingId: string, _entry: CaptionEntry): Clue | null {
  return null;
}
