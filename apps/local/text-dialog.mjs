import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

export class TextDialog extends EventEmitter {
  constructor({ synthesize }) {
    super();
    this.synthesize = synthesize;
    this.ready = false;
    this.controller = null;
  }

  async open() {
    this.ready = true;
    return this;
  }

  ragText(items) {
    const item = items.find((row) => row.title === '【核对后允许的快速回答】');
    if (!item) return;
    const marker = '只逐字说出这段已核对的答案，不加新事实、不改写：';
    void this.speak(item.content.slice(marker.length));
  }

  textQuery(text) {
    const marker = '请逐字说出下面这段话，不加开场白、不加结尾、不改写：';
    void this.speak(text.startsWith(marker) ? text.slice(marker.length) : text);
  }

  async speak(text) {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const replyId = randomUUID();
    try {
      await this.synthesize(text, {
        signal: controller.signal,
        onAudio: async (pcm) => {
          if (controller.signal.aborted) return;
          if (!controller.started) {
            controller.started = true;
            this.emit('sentenceStart', { tts_type: 'external_rag', text, reply_id: replyId });
          }
          this.emit('audio', pcm);
        },
      });
      if (!controller.signal.aborted) this.emit('ttsEnded', { reply_id: replyId });
    } catch {
      if (!controller.signal.aborted) this.emit('dialogError', { status_code: 'LOCAL_TTS_FAILED' });
    }
  }

  pushAudio() {
    return false;
  }
  send() {}

  async close() {
    this.controller?.abort();
    this.ready = false;
  }
}
