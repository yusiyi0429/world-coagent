import WebSocket from 'ws';
import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
export const ttsRequestParams = ({ speaker, speechRate = 0, speechInstruction = '', sampleRate = 16000 }) => ({
  speaker,
  audio_params: { format: 'pcm', sample_rate: sampleRate, ...(speechRate ? { speech_rate: speechRate } : {}) },
  ...(speechInstruction ? { additions: JSON.stringify({ context_texts: [speechInstruction] }) } : {}),
});
export function ttsFrame(event, payload = {}, session) {
  const body = Buffer.from(JSON.stringify(payload));
  return Buffer.concat([
    Buffer.from([0x11, 0x14, 0x10, 0]),
    u32(event),
    ...(session ? [u32(Buffer.byteLength(session)), Buffer.from(session)] : []),
    u32(body.length),
    body,
  ]);
}
export function parseTts(data) {
  const b = Buffer.from(data);
  if (b.length < 12) throw Error('TTS 帧不完整');
  const kind = b[1] >> 4;
  let pos = (b[0] & 15) * 4;
  if (kind === 15) {
    const code = b.readUInt32BE(pos),
      error = Object.assign(Error('TTS 返回错误代码 ' + code), { code: 'TTS_PROVIDER_' + code });
    try {
      const detail = JSON.parse(b.subarray(pos + 8).toString());
      error.providerMessage = String(detail.message || detail.msg || '').slice(0, 300);
    } catch {}
    throw error;
  }
  if (!(b[1] & 4)) throw Error('TTS 缺少事件编号');
  const event = b.readUInt32BE(pos);
  pos += 4;
  let size = b.readUInt32BE(pos);
  pos += 4;
  if (pos + size !== b.length) {
    pos += size;
    if (pos + 4 > b.length) throw Error('TTS 帧长度错误');
    size = b.readUInt32BE(pos);
    pos += 4;
  }
  if (pos + size !== b.length) throw Error('TTS 帧长度错误');
  let body = b.subarray(pos);
  if ((b[2] & 15) === 1) body = gunzipSync(body, { maxOutputLength: 8 * 1024 * 1024 });
  if ([51, 153].includes(event)) throw Error('TTS 会话被服务端拒绝');
  return { kind, event, body };
}
export function asrFrame(kind, body, { last = false, json = false } = {}) {
  const packed = gzipSync(body);
  return Buffer.concat([
    Buffer.from([0x11, (kind << 4) | (last ? 2 : 0), (json ? 0x10 : 0) | 1, 0]),
    u32(packed.length),
    packed,
  ]);
}
export function parseAsr(data) {
  const b = Buffer.from(data);
  if (b.length < 8) throw Error('ASR 帧不完整');
  const kind = b[1] >> 4,
    flags = b[1] & 15;
  let pos = (b[0] & 15) * 4;
  if (kind === 15) throw Error('ASR 返回错误代码 ' + b.readUInt32BE(pos));
  if (flags & 1) pos += 4;
  if (pos + 4 > b.length) throw Error('ASR 帧长度错误');
  const size = b.readUInt32BE(pos);
  pos += 4;
  if (pos + size !== b.length) throw Error('ASR 帧长度错误');
  let body = b.subarray(pos);
  if ((b[2] & 15) === 1) body = gunzipSync(body, { maxOutputLength: 8 * 1024 * 1024 });
  return { flags, value: JSON.parse(body.toString() || '{}') };
}
function connect(url, headers, signal) {
  if (signal?.aborted) throw signal.reason || Error('已停止');
  const socket = new WebSocket(url, {
    headers,
    handshakeTimeout: 15000,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: false,
  });
  const abort = () => socket.terminate();
  signal?.addEventListener('abort', abort, { once: true });
  socket.once('close', () => signal?.removeEventListener('abort', abort));
  // Listener is installed before the handshake, so a very early provider frame is not lost.
  const pending = [],
    waiters = [];
  let ended = false,
    failure;
  socket.on('message', (data) => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(data);
    else pending.push(data);
  });
  const fail = () => {
    ended = true;
    for (const waiter of waiters.splice(0)) waiter.reject(failure || Error('语音连接已关闭'));
  };
  socket.on('error', () => {
    failure = Error('语音连接失败');
    fail();
  });
  socket.on('close', fail);
  const opened = new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', () => reject(Error('语音握手失败')));
    socket.once('close', () => reject(Error('语音握手已关闭')));
  });
  return {
    socket,
    opened,
    next: () => {
      if (pending.length) return Promise.resolve(pending.shift());
      if (ended) return Promise.reject(failure || Error('语音连接已关闭'));
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(Error('语音响应超时'));
          socket.terminate();
        }, 25000);
        waiters.push(waiter);
      });
    },
  };
}
export class SpeechClient {
  // asrHotwords may be the long list; asrHotwordsFallback is the short list known to work (16). If the recognizer
  // fails before giving any result with the long list, later streams use the short one and onHotwordFallback fires.
  constructor({
    key,
    ttsResource = 'seed-tts-2.0',
    asrResource = 'volc.seedasr.sauc.duration',
    speaker = 'zh_female_vv_uranus_bigtts',
    asrHotwords = [],
    asrHotwordsFallback = null,
    onHotwordFallback = () => {},
    speechRate = 0,
    speechInstruction = '',
    sampleRate = 16000,
  } = {}) {
    this.key = key;
    this.ttsResource = ttsResource;
    this.asrResource = asrResource;
    this.speaker = speaker;
    const valid = (list) =>
      Array.isArray(list) &&
      list.length <= 200 &&
      !list.some((word) => typeof word !== 'string' || !word.trim() || word.length > 30);
    if (
      !valid(asrHotwords) ||
      (asrHotwordsFallback && (!valid(asrHotwordsFallback) || asrHotwordsFallback.length > 16)) ||
      (!asrHotwordsFallback && asrHotwords.length > 16)
    )
      throw Error('语音热词配置无效');
    this.asrHotwords = asrHotwords;
    this.asrHotwordsFallback = asrHotwordsFallback;
    this.onHotwordFallback = onHotwordFallback;
    if (
      !Number.isInteger(speechRate) ||
      speechRate < -50 ||
      speechRate > 100 ||
      typeof speechInstruction !== 'string' ||
      speechInstruction.length > 500
    )
      throw Error('语音风格配置无效');
    if (![16000, 24000].includes(sampleRate)) throw Error('语音采样率配置无效');
    this.speechRate = speechRate;
    this.speechInstruction = speechInstruction;
    this.sampleRate = sampleRate;
  }
  get ready() {
    return Boolean(this.key);
  }
  async synthesize(text, { signal, onAudio = () => {} } = {}) {
    if (!this.key) throw Error('尚未配置语音凭证');
    const channel = connect(
      'wss://openspeech.bytedance.com/api/v3/tts/bidirection',
      { 'X-Api-Key': this.key, 'X-Api-Resource-Id': this.ttsResource, 'X-Api-Connect-Id': randomUUID() },
      signal,
    );
    const { socket } = channel;
    let audioBytes = 0,
      chunks = 0;
    const started = Date.now();
    let firstAudioMs;
    const wait = async (expected) => {
      for (let i = 0; i < 50; i++) {
        const result = parseTts(await channel.next());
        if (result.event === expected) return result;
      }
      throw Error('语音响应未按预期到达');
    };
    try {
      await channel.opened;
      socket.send(ttsFrame(1));
      await wait(50);
      const sid = randomUUID(),
        params = ttsRequestParams(this);
      socket.send(
        ttsFrame(
          100,
          { event: 100, namespace: 'BidirectionalTTS', user: { uid: 'meeting-coagent-demo' }, req_params: params },
          sid,
        ),
      );
      await wait(150);
      for (const fragment of text.match(/.{1,100}/gs) || []) {
        if (signal?.aborted) throw Error('已停止');
        socket.send(
          ttsFrame(200, { event: 200, namespace: 'BidirectionalTTS', req_params: { ...params, text: fragment } }, sid),
        );
      }
      socket.send(ttsFrame(102, {}, sid));
      for (;;) {
        const frame = parseTts(await channel.next());
        if (frame.kind === 11 && frame.event === 352) {
          if (signal?.aborted) throw Error('已停止');
          audioBytes += frame.body.length;
          chunks++;
          if (audioBytes > 32000 * 120) throw Error('播报超过两分钟限制');
          firstAudioMs ??= Date.now() - started;
          await onAudio(frame.body);
        }
        if (frame.event === 152) break;
      }
      if (!audioBytes || audioBytes % 2) throw Error('未生成有效音频');
      socket.send(ttsFrame(2));
      return { audioBytes, chunks, firstAudioMs, sampleRate: this.sampleRate };
    } finally {
      socket.close();
      setTimeout(() => socket.terminate(), 500).unref();
    }
  }
  openAsr({ onResult, onError = () => {}, signal } = {}) {
    if (!this.key) throw Error('尚未配置语音凭证');
    const channel = connect(
      'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async',
      {
        'X-Api-Key': this.key,
        'X-Api-Resource-Id': this.asrResource,
        'X-Api-Request-Id': randomUUID(),
        'X-Api-Connect-Id': randomUUID(),
      },
      signal,
    );
    let closed = false,
      pending = [],
      queued = 0;
    const ready = channel.opened.then(() => {
      channel.socket.send(
        asrFrame(
          1,
          Buffer.from(
            JSON.stringify({
              user: { uid: 'meeting-coagent-demo' },
              audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
              request: {
                model_name: 'bigmodel',
                enable_itn: true,
                enable_punc: true,
                enable_nonstream: true,
                show_utterances: true,
                enable_ddc: false,
                ...(this.asrHotwords.length
                  ? { corpus: { context: JSON.stringify({ hotwords: this.asrHotwords.map((word) => ({ word })) }) } }
                  : {}),
              },
            }),
          ),
          { json: true },
        ),
      );
      for (const frame of pending) channel.socket.send(frame);
      pending = [];
      queued = 0;
    });
    const long = Boolean(this.asrHotwordsFallback) && this.asrHotwords !== this.asrHotwordsFallback;
    let results = 0;
    const done = (async () => {
      try {
        await ready;
        for (;;) {
          const { flags, value } = parseAsr(await channel.next());
          if (![undefined, 0, 1000, 20000000].includes(value.code)) throw Error('语音识别返回错误');
          results++;
          await onResult?.(value.result || {}, Boolean(flags & 2));
          if (flags & 2) break;
        }
      } catch (error) {
        // The long hotword list failed before any result: fall back to the short list for the next streams.
        if (long && !results && !signal?.aborted && this.asrHotwords !== this.asrHotwordsFallback) {
          this.asrHotwords = this.asrHotwordsFallback;
          try {
            this.onHotwordFallback(error);
          } catch {}
        }
        if (!signal?.aborted) onError(error);
      } finally {
        closed = true;
        channel.socket.close();
      }
    })();
    return {
      done,
      push(pcm, { last = false } = {}) {
        if (closed) throw Error('识别通道已结束');
        const frame = asrFrame(2, pcm, { last });
        if (channel.socket.readyState === WebSocket.OPEN) {
          if (channel.socket.bufferedAmount > 32000 * 10) throw Error('语音输入积压');
          channel.socket.send(frame);
        } else {
          queued += pcm.length;
          if (queued > 32000 * 10) throw Error('语音握手积压');
          pending.push(frame);
        }
      },
      close() {
        closed = true;
        channel.socket.terminate();
      },
    };
  }
}

// Participant streams omit silence while muted. Map ASR sample offsets back to original meeting time.
export class ParticipantAsr extends EventEmitter {
  constructor(speech, { participantId, participantName, onTranscript, onGap = () => {} }) {
    super();
    this.speech = speech;
    this.participantId = String(participantId);
    this.participantName = participantName;
    this.onTranscript = onTranscript;
    this.onGap = onGap;
    this.fragments = new Map();
    this.timeline = [];
    this.samples = 0;
    this.ended = false;
    this.channel = speech.openAsr({
      onResult: (result, final) => this.result(result, final),
      onError: () => {
        this.ended = true;
        onGap('asr_disconnected');
      },
    });
  }
  push(pcm, absoluteMs) {
    if (!pcm.length) return;
    const start = this.samples;
    this.samples += pcm.length / 2;
    this.timeline.push({ start, end: this.samples, absoluteMs });
    if (this.timeline.length > 60000) throw Error('识别时间映射达到上限');
    this.channel.push(pcm);
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.finish(), 1500);
    this.idle.unref();
  }
  mapTime(ms, end = false) {
    const sample = ms * 16;
    const segment =
      this.timeline.find((x) => (end ? sample > x.start && sample <= x.end : sample >= x.start && sample < x.end)) ||
      this.timeline.at(-1);
    if (!segment) return Date.now();
    return segment.absoluteMs + Math.max(0, Math.min(segment.end - segment.start, sample - segment.start)) / 16;
  }
  result(result, final) {
    const utterances = result.utterances?.length
      ? result.utterances
      : result.text
        ? [{ text: result.text, start_time: 0, end_time: this.samples / 16, definite: final }]
        : [];
    for (const utterance of utterances) {
      if (!utterance.text?.trim()) continue;
      const key = String(utterance.start_time ?? 0),
        previous = this.fragments.get(key);
      const isFinal = Boolean(utterance.definite || final);
      if (previous?.text === utterance.text && previous.final === isFinal) continue;
      const entry = this.onTranscript({
        participantId: this.participantId,
        participantName: this.participantName,
        text: utterance.text,
        startMs: this.mapTime(utterance.start_time ?? 0),
        endMs: this.mapTime(utterance.end_time ?? this.samples / 16, true),
        final: isFinal,
        revisionOf: previous?.id || null,
      });
      this.fragments.set(key, { id: entry.id, text: utterance.text, final: isFinal });
    }
  }
  finish() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.idle);
    try {
      this.channel.push(Buffer.alloc(32000), { last: true });
    } catch {
      this.channel.close();
    }
  }
  close() {
    this.ended = true;
    clearTimeout(this.idle);
    this.channel.close();
  }
}
