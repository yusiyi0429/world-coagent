import { randomUUID } from 'node:crypto';

export class BrowserPlayer {
  constructor({ broadcast, mode }) {
    this.broadcast = broadcast;
    this.mode = mode;
    this.rate = 24000;
    this.current = null;
    this.pending = null;
  }

  async write(pcm, onStart) {
    if (!this.current) {
      this.current = { id: randomUUID(), samples: 0, played: 0 };
      onStart?.();
    }
    this.current.samples += pcm.length / 2;
    if (this.mode === 'live')
      this.broadcast({ type: 'audio', id: this.current.id, pcm: pcm.toString('base64'), rate: this.rate });
    return true;
  }

  async end() {
    const item = this.current;
    if (!item) return 0;
    if (this.mode === 'live') {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => {
            this.pending = null;
            reject(
              Object.assign(new Error('Browser playback acknowledgement timed out'), {
                code: 'BROWSER_PLAYBACK_TIMEOUT',
              }),
            );
          },
          Math.max(10000, (item.samples / this.rate) * 1000 + 5000),
        );
        this.pending = { id: item.id, resolve, reject, timer };
        this.broadcast({ type: 'audio.end', id: item.id });
      });
    }
    if (this.current === item) this.current = null;
    return item.samples;
  }

  acknowledge(id) {
    if (this.pending?.id !== id) return;
    if (this.current?.id === id) this.current.played = this.current.samples;
    clearTimeout(this.pending.timer);
    this.pending.resolve();
    this.pending = null;
  }

  progress(id, samples) {
    if (this.current?.id !== id || !Number.isSafeInteger(samples) || samples < 0) return;
    this.current.played = Math.max(this.current.played, Math.min(samples, this.current.samples));
  }

  playedSamples() {
    return this.current?.played || 0;
  }
  diagnostics() {
    return { delivery: this.mode === 'mock' ? 'simulated' : 'browser', remoteMeetingAudibility: 'not_verified' };
  }
  async duck() {
    this.broadcast({ type: 'audio.gain', value: 0.5 });
  }
  async unduck() {
    this.broadcast({ type: 'audio.gain', value: 1 });
  }

  async abort() {
    const samples = this.playedSamples();
    this.current = null;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(Object.assign(new Error('Playback cancelled'), { name: 'AbortError' }));
      this.pending = null;
    }
    this.broadcast({ type: 'audio.stop' });
    return samples;
  }
}
