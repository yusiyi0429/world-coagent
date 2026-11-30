class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = [];
    this.phase = 0;
  }
  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    const ratio = sampleRate / 16000;
    for (let i = 0; i < input.length; i++) {
      if (this.phase <= 0) {
        this.samples.push(Math.round(Math.max(-1, Math.min(1, input[i])) * 32767));
        this.phase += ratio;
      }
      this.phase--;
    }
    if (this.samples.length >= 3200) {
      const pcm = new Int16Array(this.samples.splice(0, 3200));
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    for (const channel of outputs[0] || []) channel.fill(0);
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);
