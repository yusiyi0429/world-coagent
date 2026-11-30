type Frame = { pcm: Buffer; at: number };

export type AudioSink = { pushAudio: (pcm: Buffer) => void };

export type AudioCaptureSettings = { ringMs: number; prerollMs: number; voiceThreshold: number };

const packetBytes = 640;
const frameMs = 200;

const rms = (pcm: Buffer): number => {
  let sum = 0;
  const n = Math.floor(pcm.length / 2);
  for (let i = 0; i < n * 2; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return n ? Math.sqrt(sum / n) : 0;
};

export class AudioCapture {
  lastVoiceAt = -Infinity;
  #ring: Frame[] = [];
  #lastSentAt = -Infinity;
  #feedFrom = 0;
  #settings: AudioCaptureSettings;
  #clock: () => number;

  constructor(settings: AudioCaptureSettings, clock: () => number) {
    this.#settings = settings;
    this.#clock = clock;
  }

  get bufferedFrames(): number {
    return this.#ring.length;
  }

  push(pcm: Buffer, at: number): void {
    this.#ring.push({ pcm, at });
    const cutoff = at - this.#settings.ringMs;
    while (this.#ring.length && this.#ring[0].at < cutoff) this.#ring.shift();
    if (rms(pcm) >= this.#settings.voiceThreshold) this.lastVoiceAt = this.#clock();
  }

  startFeed(fromMs: number): void {
    this.#feedFrom = fromMs - this.#settings.prerollMs;
    this.#lastSentAt = -Infinity;
  }

  feed(sink: AudioSink, silentAfter: number | null): void {
    for (const frame of this.#ring) {
      if (frame.at <= this.#lastSentAt || frame.at + frameMs < this.#feedFrom) continue;
      // The model expects small packets; 640 bytes = 20 ms at 16 kHz.
      // After a push-to-talk release (plus tail) only silence goes in, so room talk never joins the question.
      const pcm = silentAfter != null && frame.at > silentAfter ? Buffer.alloc(frame.pcm.length) : frame.pcm;
      for (let i = 0; i < pcm.length; i += packetBytes) sink.pushAudio(pcm.subarray(i, i + packetBytes));
      this.#lastSentAt = frame.at;
    }
  }

  reset(): void {
    this.#ring = [];
    this.#lastSentAt = -Infinity;
    this.lastVoiceAt = -Infinity;
  }
}
