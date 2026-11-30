import { abortable } from '@nexus/session/abortable.mjs';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
const exec = promisify(execFile);

export class PulseMicrophone {
  constructor({ speech, source = 'NexusMicrophone', sink = 'NexusMic' } = {}) {
    this.speech = speech;
    this.source = source;
    this.sink = sink;
    this.current = null;
  }
  async mute() {
    await exec('pactl', ['set-source-mute', this.source, '1'], { timeout: 5000 });
  }
  async play({ text, signal, onStart = () => {}, prepared }) {
    signal?.throwIfAborted();
    if (this.current) throw Error('Microphone output already active');
    const controller = new AbortController();
    signal = AbortSignal.any([controller.signal, AbortSignal.timeout(130000), ...(signal ? [signal] : [])]);
    const child = spawn(
      'pacat',
      [
        '--playback',
        '--device=' + this.sink,
        '--raw',
        '--format=s16le',
        '--rate=16000',
        '--channels=1',
        '--latency-msec=50',
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    const active = { child, controller };
    this.current = active;
    child.stdin.on('error', () => {});
    child.stderr.resume();
    let childError,
      closed = false;
    child.on('error', (error) => {
      childError = error;
    });
    const stopped = new Promise((resolve) =>
      child.once('close', (code) => {
        closed = true;
        resolve(code);
      }),
    );
    const abort = () => {
      child.kill('SIGTERM');
      void this.mute().catch(() => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    let samples = 0,
      opened = false;
    try {
      await this.mute();
      signal.throwIfAborted();
      const onAudio = async (pcm) => {
        signal.throwIfAborted();
        if (childError) throw childError;
        if (closed || child.stdin.destroyed) throw Error('Virtual microphone closed early');
        if (!opened) {
          await exec('pactl', ['set-source-mute', this.source, '0'], { timeout: 5000 });
          opened = true;
          signal.throwIfAborted();
          onStart();
        }
        samples += pcm.length / 2;
        if (!child.stdin.write(pcm)) await once(child.stdin, 'drain', { signal });
      };
      if (prepared) {
        for await (const pcm of prepared.audio()) await onAudio(pcm);
        await abortable(() => prepared.done, signal);
      } else await abortable(() => this.speech.synthesize(text, { signal, onAudio }), signal);
      signal.throwIfAborted();
      child.stdin.end();
      const code = await abortable(() => stopped, signal);
      signal.throwIfAborted();
      if (code !== 0 || childError || !samples) throw Error('Virtual microphone playback failed');
      return { kind: 'receiver_ack', samples, device: this.source, listenerAudibility: 'not_verified' };
    } finally {
      prepared?.cancel();
      signal.removeEventListener('abort', abort);
      child.kill('SIGTERM');
      try {
        await this.mute();
      } finally {
        if (this.current === active) this.current = null;
      }
    }
  }
  async close() {
    this.current?.controller.abort();
    this.current?.child.kill('SIGTERM');
    await this.mute();
  }
}

// onChunk sees every raw chunk as it arrives (barge-in detection); onAudio gets 200 ms frames.
export function receiveMeetingAudio(onAudio, onError, { latencyMs = 100, onChunk = null } = {}) {
  const child = spawn(
    'parec',
    [
      '--device=MeetingAudio.monitor',
      '--raw',
      '--format=s16le',
      '--rate=16000',
      '--channels=1',
      '--latency-msec=' + latencyMs,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let pending = Buffer.alloc(0),
    closed = false;
  child.stderr.resume();
  child.stdout.on('data', (data) => {
    if (onChunk)
      try {
        onChunk(data);
      } catch {}
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 6400) {
      const frame = pending.subarray(0, 6400);
      pending = pending.subarray(6400);
      onAudio(frame, Date.now() - 200);
    }
  });
  child.on('error', () => {
    if (!closed) onError(Error('Meeting receive bus unavailable'));
  });
  child.on('close', () => {
    if (!closed) onError(Error('Meeting receive bus disconnected'));
  });
  return {
    close() {
      closed = true;
      child.kill('SIGTERM');
    },
  };
}
