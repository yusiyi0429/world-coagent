import { readFileSync } from 'node:fs';

// Auricle v1 voice activity detector: a line-by-line JavaScript port of
// auricle crates/auricle-vad/src/auricle.rs (MIT, see vendor/auricle/).
// Same weights, no inference runtime: periodic-Hann 512-point power spectrum every
// 256 samples, 40 HTK mel bands, log, per-band normalisation, two causal
// Conv1d(k=5)+ReLU, a two-layer GRU of 64 units, one sigmoid logit.
// Ported instead of building the Rust crate to WASM: no Rust toolchain in the image,
// and per-hop parity with the PyTorch model is checked in test/barge-in.test.mjs.

export const FRAME_LEN = 512,
  HOP = 256,
  SAMPLE_RATE = 16000;
const WINDOW = 512,
  BINS = WINDOW / 2 + 1,
  N_MELS = 40,
  CH = 64,
  K = 5,
  HIDDEN = 64,
  LOG_FLOOR = 1e-6;
const defaultWeights = new URL('./vendor/auricle/auricle_v1_16k.f32', import.meta.url);

type Weights = {
  mean: Float32Array;
  std: Float32Array;
  conv1W: Float32Array;
  conv1B: Float32Array;
  conv2W: Float32Array;
  conv2B: Float32Array;
  wIh: Float32Array[];
  wHh: Float32Array[];
  bIh: Float32Array[];
  bHh: Float32Array[];
  outW: Float32Array;
  outB: number;
};

const hzToMel = (f: number) => 2595 * Math.log10(1 + f / 700),
  melToHz = (m: number) => 700 * (10 ** (m / 2595) - 1);
// Same construction as vadtrain.features.mel_filterbank, including its bin rounding and area normalisation.
function melFilterbank() {
  const lo = hzToMel(20),
    hi = hzToMel(8000);
  const bins = Array.from({ length: N_MELS + 2 }, (_, i) =>
    Math.floor(((WINDOW + 1) * melToHz(lo + ((hi - lo) * i) / (N_MELS + 1))) / SAMPLE_RATE),
  );
  const fb = new Float32Array(N_MELS * BINS);
  for (let m = 0; m < N_MELS; m++) {
    const l = bins[m];
    let c = bins[m + 1],
      h = bins[m + 2];
    h = Math.max(h, c + 1);
    c = Math.max(c, l + 1);
    const row = fb.subarray(m * BINS, (m + 1) * BINS);
    for (let k = l; k < c; k++) row[k] = (k - l) / (c - l);
    for (let k = c; k < h; k++) row[k] = (h - k) / (h - c);
    let sum = 0;
    for (const v of row) sum += v;
    const norm = Math.max(sum, 1e-6);
    for (let k = 0; k < BINS; k++) row[k] /= norm;
  }
  return fb;
}
// (cout, cin, k) -> (cout, k, cin) so each tap is one contiguous dot product.
function relayout(w: Float32Array, cout: number, cin: number) {
  const out = new Float32Array(cout * K * cin);
  for (let o = 0; o < cout; o++)
    for (let i = 0; i < cin; i++) for (let k = 0; k < K; k++) out[(o * K + k) * cin + i] = w[(o * cin + i) * K + k];
  return out;
}
const dot = (a: Float32Array, ao: number, b: Float32Array, n: number) => {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[ao + i] * b[i];
  return s;
};
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const cache = new Map<string, Weights>();
function loadWeights(path: string | URL): Weights {
  const key = String(path);
  if (cache.has(key)) return cache.get(key)!;
  const bytes = readFileSync(path);
  const all = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  let cursor = 0;
  const take = (n: number) => all.subarray(cursor, (cursor += n));
  // WEIGHT_LAYOUT (vendor/auricle/auricle_v1_layout.json): mean, std, conv1 w+b, conv2 w+b,
  // GRU weight_ih l0 l1, weight_hh l0 l1, bias_ih l0 l1, bias_hh l0 l1 (gates r, z, n), out w+b.
  const w = {
    mean: take(N_MELS),
    std: take(N_MELS),
    conv1W: relayout(take(CH * N_MELS * K), CH, N_MELS),
    conv1B: take(CH),
    conv2W: relayout(take(CH * CH * K), CH, CH),
    conv2B: take(CH),
    wIh: [take(3 * HIDDEN * CH), take(3 * HIDDEN * HIDDEN)],
    wHh: [take(3 * HIDDEN * HIDDEN), take(3 * HIDDEN * HIDDEN)],
    bIh: [take(3 * HIDDEN), take(3 * HIDDEN)],
    bHh: [take(3 * HIDDEN), take(3 * HIDDEN)],
    outW: take(HIDDEN),
    outB: take(1)[0],
  };
  if (cursor !== all.length) throw Error('Unexpected Auricle weight size');
  cache.set(key, w);
  return w;
}
const filterbank = melFilterbank();
const hann = Float32Array.from({ length: WINDOW }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / WINDOW));
const twRe = Float32Array.from({ length: WINDOW / 2 }, (_, k) => Math.cos((2 * Math.PI * k) / WINDOW));
const twIm = Float32Array.from({ length: WINDOW / 2 }, (_, k) => -Math.sin((2 * Math.PI * k) / WINDOW));
const bitrev = Uint16Array.from({ length: WINDOW }, (_, i) => {
  let r = 0;
  for (let b = 0; b < 9; b++) r |= ((i >> b) & 1) << (8 - b);
  return r;
});

export class AuricleVad {
  declare w: Weights;
  declare re: Float32Array;
  declare im: Float32Array;
  declare power: Float32Array;
  declare gi: Float32Array;
  declare gh: Float32Array;
  declare x: Float32Array;
  declare prev: Float32Array;
  declare primed: boolean;
  declare hist1: Float32Array[];
  declare hist2: Float32Array[];
  declare h: Float32Array[];
  constructor({ weightsPath = defaultWeights }: { weightsPath?: string | URL } = {}) {
    this.w = loadWeights(weightsPath);
    this.re = new Float32Array(WINDOW);
    this.im = new Float32Array(WINDOW);
    this.power = new Float32Array(BINS);
    this.gi = new Float32Array(3 * HIDDEN);
    this.gh = new Float32Array(3 * HIDDEN);
    this.x = new Float32Array(CH);
    this.reset();
  }
  reset() {
    this.prev = new Float32Array(HOP);
    this.primed = false;
    this.hist1 = Array.from({ length: K }, () => new Float32Array(N_MELS));
    this.hist2 = Array.from({ length: K }, () => new Float32Array(CH));
    this.h = [new Float32Array(HIDDEN), new Float32Array(HIDDEN)];
  }
  // Stages the first half-window without scoring it, so the first scored window is samples [0, 512).
  prime(samples: Float32Array) {
    this.prev.set(samples);
    this.primed = true;
  }
  fft() {
    const { re, im } = this;
    for (let len = 2; len <= WINDOW; len *= 2) {
      const step = WINDOW / len,
        half = len / 2;
      for (let start = 0; start < WINDOW; start += len)
        for (let k = 0; k < half; k++) {
          const wr = twRe[k * step],
            wi = twIm[k * step],
            a = start + k,
            b = a + half;
          const xr = re[b] * wr - im[b] * wi,
            xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
    }
  }
  // Scores the window [previous hop, `next`] and returns the speech probability.
  pushHop(next: Float32Array) {
    const { w, re, im, power, gi, gh } = this;
    for (let i = 0; i < WINDOW; i++) {
      const j = bitrev[i];
      re[j] = (i < HOP ? this.prev[i] : next[i - HOP]) * hann[i];
      im[j] = 0;
    }
    this.prev.set(next);
    this.fft();
    for (let k = 0; k < BINS; k++) power[k] = re[k] * re[k] + im[k] * im[k];
    const feat = this.hist1.shift()!;
    this.hist1.push(feat);
    for (let m = 0; m < N_MELS; m++)
      feat[m] = (Math.log(dot(filterbank, m * BINS, power, BINS) + LOG_FLOOR) - w.mean[m]) / w.std[m];
    const out1 = this.hist2.shift()!;
    this.hist2.push(out1);
    for (let o = 0; o < CH; o++) {
      let acc = w.conv1B[o];
      for (let k = 0; k < K; k++) acc += dot(w.conv1W, (o * K + k) * N_MELS, this.hist1[k], N_MELS);
      out1[o] = Math.max(acc, 0);
    }
    let x = this.x;
    for (let o = 0; o < CH; o++) {
      let acc = w.conv2B[o];
      for (let k = 0; k < K; k++) acc += dot(w.conv2W, (o * K + k) * CH, this.hist2[k], CH);
      x[o] = Math.max(acc, 0);
    }
    for (let l = 0; l < 2; l++) {
      const h = this.h[l];
      for (let j = 0; j < 3 * HIDDEN; j++) {
        gi[j] = dot(w.wIh[l], j * CH, x, CH) + w.bIh[l][j];
        gh[j] = dot(w.wHh[l], j * HIDDEN, h, HIDDEN) + w.bHh[l][j];
      }
      for (let n = 0; n < HIDDEN; n++) {
        const r = sigmoid(gi[n] + gh[n]),
          z = sigmoid(gi[HIDDEN + n] + gh[HIDDEN + n]),
          cand = Math.tanh(gi[2 * HIDDEN + n] + r * gh[2 * HIDDEN + n]);
        h[n] = (1 - z) * cand + z * h[n];
      }
      x = h;
    }
    return sigmoid(dot(w.outW, 0, x, HIDDEN) + w.outB);
  }
  // One 32 ms frame (512 float samples in [-1, 1]): speech if either 16 ms half is.
  process(frame: Float32Array) {
    const first = frame.subarray(0, HOP),
      second = frame.subarray(HOP, FRAME_LEN);
    if (!this.primed) {
      this.prime(first);
      return this.pushHop(second);
    }
    return Math.max(this.pushHop(first), this.pushHop(second));
  }
}
