import { rsEncode, rsDecode } from './rs.js';

// Acoustic modem: bytes <-> audio.
//
// Robust/Normal/Fast: 8 parallel 16-FSK channels (MFSK). Every symbol plays one
// tone per channel, each carrying 4 bits -> 4 bytes per symbol. Channels are
// interleaved across the band so tones inside one channel sit 375 Hz apart.
// The receiver only asks "which of my 16 tones is loudest?" per channel, so it
// needs no volume calibration.
//
// Turbo: multi-carrier DQPSK (OFDM-style). All 128 frequencies play at once, each
// carrying 2 bits as a phase change relative to the previous symbol -> 32 bytes
// per symbol, in the same 1-7 kHz band. Differential phase cancels the room's
// own phase response, so no channel estimation is needed. 8 packets share one
// chirp and one phase-reference symbol (a "frame").
//
// Tones are spaced exactly 1/window apart and the receiver uses a rectangular
// window, so all tones are orthogonal (like OFDM): no leakage between them.
// A short guard before each window absorbs echoes of the previous symbol.
//
// Every packet carries 22 Reed-Solomon parity bytes, so up to 11 wrong bytes per
// packet are repaired.
//
// Framing: every frame starts with a chirp. The receiver finds it with an FFT
// cross-correlation, which gives sample-accurate timing for the symbols after it.
// Each speed uses a different chirp shape, so the receiver detects speed too.

export const CFG = {
  tonesPerChannel: 16,
  baseFreq: 1000,
  spacing: 46.875, // Hz between adjacent tones (128 tones: 1000..6953 Hz)
  carriers: 128,
  chirpDur: 0.08,
  chirpF0: 1000,
  chirpF1: 6000,
  gapDur: 0.02,
  tailDur: 0.04,
  chirpAmp: 0.8,
  dataPeak: 0.85, // data section is normalized to this peak
  ofdmRms: 0.36, // Turbo is driven louder and soft-limited (its peaks are rare)
  threshold: 0.2, // normalized correlation needed to lock onto a chirp
};

// pre = guard before the analysis window (echo + ramp), win = analysis window
// (a whole number of 1/spacing periods), post = ramp-out after it.
// channels = FSK tones played at once (each carries 4 bits).
// ofdm = DQPSK on all carriers; frame = packets per chirp.
export const SPEEDS = [
  { id: 0, name: 'Robust', pre: 0.02, win: 4 / CFG.spacing, post: 0.005, channels: 8 },
  { id: 1, name: 'Normal', pre: 0.012, win: 2 / CFG.spacing, post: 0.004, channels: 8 },
  { id: 2, name: 'Fast', pre: 0.008, win: 1 / CFG.spacing, post: 0.003, channels: 8 },
  { id: 3, name: 'Turbo', pre: 0.01, win: 2 / CFG.spacing, post: 0.003, ofdm: true, frame: 8 },
];

// Packet: 8-byte header + 96-byte payload + CRC16 + 22 RS parity = 128 bytes
// = 32 FSK symbols, or 4 Turbo symbols.
export const MAGIC = 0xa5;
export const HDR = 8;
export const CHUNK = 96;
export const PARITY = 22;
export const DATA_LEN = HDR + CHUNK + 2;
export const PKT_LEN = DATA_LEN + PARITY;
export const bytesPerSym = (speedId) =>
  SPEEDS[speedId].ofdm ? (CFG.carriers * 2) / 8 : SPEEDS[speedId].channels / 2;
export const pktSyms = (speedId) => PKT_LEN / bytesPerSym(speedId);
export const bitRate = (speedId) => (bytesPerSym(speedId) * 8) / symDur(speedId);
// packets carried behind one chirp
export const framePackets = (speedId) => SPEEDS[speedId].frame || 1;
// symbol slots in a frame (Turbo adds one phase-reference symbol)
export const frameSlots = (speedId) => (SPEEDS[speedId].ofdm ? 1 : 0) + framePackets(speedId) * pktSyms(speedId);
export const carrierFreq = (s) => CFG.baseFreq + s * CFG.spacing;

export const MODES = [
  { id: 0, name: 'Color (RGB332, 256 colors)', bitsPerPixel: 8 },
  { id: 1, name: 'Grayscale (16 shades)', bitsPerPixel: 4 },
  { id: 2, name: 'Black & white (dithered)', bitsPerPixel: 1 },
  { id: 3, name: 'Photo (compressed, progressive)', bitsPerPixel: 0 }, // see codec.js
];

export function toneFreq(ch, v, nCh) {
  return CFG.baseFreq + (v * nCh + ch) * CFG.spacing;
}

export function symDur(speedId) {
  const s = SPEEDS[speedId];
  return s.pre + s.win + s.post;
}

// Offset (seconds from chirp start) of symbol k.
export function symOffset(speedId, k) {
  return CFG.chirpDur + CFG.gapDur + k * symDur(speedId);
}

export function frameDuration(speedId) {
  return symOffset(speedId, frameSlots(speedId)) + CFG.tailDur;
}

// ---------- checksums ----------
export function crc8(bytes, start, end) {
  let c = 0;
  for (let i = start; i < end; i++) {
    c ^= bytes[i];
    for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

export function crc16(bytes, start, end) {
  let c = 0xffff;
  for (let i = start; i < end; i++) {
    c ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}

// ---------- packets ----------
export function buildPacket({ session, chunkIdx, width, height, mode, payload }) {
  const p = new Uint8Array(DATA_LEN);
  p[0] = MAGIC;
  p[1] = session & 0xff;
  p[2] = (chunkIdx >> 8) & 0xff;
  p[3] = chunkIdx & 0xff;
  p[4] = width;
  p[5] = height;
  p[6] = mode;
  p[7] = crc8(p, 0, 7);
  p.set(payload.subarray(0, CHUNK), HDR);
  const c = crc16(p, 0, HDR + CHUNK);
  p[HDR + CHUNK] = c >> 8;
  p[HDR + CHUNK + 1] = c & 0xff;
  return rsEncode(p, PARITY);
}

export function parseHeader(b) {
  if (b[0] !== MAGIC || crc8(b, 0, 7) !== b[7]) return null;
  const h = { session: b[1], chunkIdx: (b[2] << 8) | b[3], width: b[4], height: b[5], mode: b[6] };
  if (!h.width || !h.height || h.mode >= MODES.length) return null;
  return h;
}

export function imageByteLength(w, h, mode) {
  return Math.ceil((w * h * MODES[mode].bitsPerPixel) / 8);
}

export function chunkCount(w, h, mode) {
  return Math.ceil(imageByteLength(w, h, mode) / CHUNK);
}

// ---------- audio synthesis ----------
const chirpCache = new Map();

// Speed 0 = up-chirp, 1 = down-chirp, 2 = up-then-down, 3 = down-then-up. Their cross-correlation
// is low, so the receiver can tell which speed is in use.
export function makeChirp(sr, speedId) {
  const key = sr + ':' + speedId;
  if (chirpCache.has(key)) return chirpCache.get(key);
  const n = Math.round(CFG.chirpDur * sr);
  const out = new Float32Array(n);
  const { chirpF0: f0, chirpF1: f1 } = CFG;
  const ramp = Math.round(0.005 * sr);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / n;
    let f;
    if (speedId === 0) f = f0 + (f1 - f0) * t;
    else if (speedId === 1) f = f1 - (f1 - f0) * t;
    else if (speedId === 2) f = t < 0.5 ? f0 + (f1 - f0) * 2 * t : f1 - (f1 - f0) * 2 * (t - 0.5);
    else f = t < 0.5 ? f1 - (f1 - f0) * 2 * t : f0 + (f1 - f0) * 2 * (t - 0.5);
    phase += (2 * Math.PI * f) / sr;
    let env = 1;
    if (i < ramp) env = 0.5 - 0.5 * Math.cos((Math.PI * i) / ramp);
    else if (i > n - ramp) env = 0.5 - 0.5 * Math.cos((Math.PI * (n - i)) / ramp);
    out[i] = Math.sin(phase) * env;
  }
  chirpCache.set(key, out);
  return out;
}

// byte j of a symbol -> channels 2j (high nibble) and 2j+1 (low nibble)
export function bytesToSymbols(bytes, bps) {
  const syms = [];
  for (let i = 0; i < bytes.length; i += bps) {
    const sym = [];
    for (let j = 0; j < bps; j++) {
      const b = bytes[i + j] ?? 0;
      sym.push(b >> 4, b & 15);
    }
    syms.push(sym);
  }
  return syms;
}

// Render one frame: 1 packet for FSK speeds, framePackets(speedId) for Turbo
// (missing packets are filled by repeating the given ones).
export function renderFrame(packets, sr, speedId) {
  if (!SPEEDS[speedId].ofdm) return renderPacket(packets[0], sr, speedId);
  const n = framePackets(speedId);
  const all = new Uint8Array(n * PKT_LEN);
  for (let p = 0; p < n; p++) all.set(packets[p % packets.length], p * PKT_LEN);
  return renderOfdm(all, sr, speedId);
}

// Gray-coded DQPSK: dibit -> phase step in quarter turns, and back
const DIBIT_TO_Q = [0, 1, 3, 2];
const Q_TO_DIBIT = [0, 1, 3, 2];
const refPhase = (s) => (Math.PI * s * s) / CFG.carriers; // low crest factor
// carrier for dibit j (0 = most significant) of byte b in a symbol. A byte's 4
// dibits sit 32 carriers (1.5 kHz) apart, and neighbouring carriers belong to
// different bytes, so a narrow frequency notch damages several bytes by a little,
// which Reed-Solomon then repairs.
const BYTES_PER_OFDM = (CFG.carriers * 2) / 8;
const carrierOf = (b, j) => b + BYTES_PER_OFDM * j;

function renderOfdm(bytes, sr, speedId) {
  const C = CFG.carriers;
  const nData = bytes.length / BYTES_PER_OFDM;
  const slots = nData + 1;
  const total = Math.round((symOffset(speedId, slots) + CFG.tailDur) * sr);
  const out = new Float32Array(total);
  const chirp = makeChirp(sr, speedId);
  for (let i = 0; i < chirp.length; i++) out[i] = chirp[i] * CFG.chirpAmp;

  const phase = new Float64Array(C);
  for (let s = 0; s < C; s++) phase[s] = refPhase(s);
  const Tsym = symDur(speedId);
  const ramp = 0.002;
  for (let k = 0; k < slots; k++) {
    if (k > 0) {
      const base = (k - 1) * BYTES_PER_OFDM;
      for (let b = 0; b < BYTES_PER_OFDM; b++)
        for (let j = 0; j < 4; j++) {
          const dibit = (bytes[base + b] >> (6 - 2 * j)) & 3;
          phase[carrierOf(b, j)] += (DIBIT_TO_Q[dibit] * Math.PI) / 2;
        }
    }
    // Time is measured from the exact (unrounded) symbol start, so the phase the
    // receiver measures doesn't depend on sample rounding.
    const T0 = symOffset(speedId, k);
    const i0 = Math.ceil(T0 * sr);
    const i1 = Math.min(total, Math.ceil((T0 + Tsym) * sr));
    for (let s = 0; s < C; s++) {
      const w = 2 * Math.PI * carrierFreq(s);
      // rotate a phasor sample by sample (cheaper than calling cos per sample)
      const d = w / sr;
      const cd = Math.cos(d), sd = Math.sin(d);
      const a0 = w * (i0 / sr - T0) + phase[s];
      let c = Math.cos(a0), si = Math.sin(a0);
      for (let i = i0; i < i1; i++) {
        const t = i / sr - T0;
        let env = 1;
        if (t < ramp) env = 0.5 - 0.5 * Math.cos((Math.PI * t) / ramp);
        else if (t > Tsym - ramp) env = 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, Tsym - t)) / ramp);
        out[i] += env * c;
        const nc = c * cd - si * sd;
        si = si * cd + c * sd;
        c = nc;
      }
    }
  }
  softLimit(out, chirp.length, CFG.ofdmRms);
  return out;
}

// Many-carrier signals have rare tall peaks. Scaling to the peak would make the
// whole signal quiet, so instead set the RMS level and round off the peaks.
function softLimit(out, from, rms) {
  let e = 0;
  for (let i = from; i < out.length; i++) e += out[i] * out[i];
  const g = rms / Math.sqrt(e / (out.length - from) || 1);
  const P = CFG.dataPeak;
  for (let i = from; i < out.length; i++) out[i] = P * Math.tanh((out[i] * g) / P);
}

function normalizeData(out, from) {
  let peak = 0;
  for (let i = from; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  const g = peak > 0 ? CFG.dataPeak / peak : 1;
  for (let i = from; i < out.length; i++) out[i] *= g;
}

export function renderPacket(bytes, sr, speedId) {
  const sp = SPEEDS[speedId];
  const nCh = sp.channels;
  const syms = bytesToSymbols(bytes, bytesPerSym(speedId));
  const total = Math.round((symOffset(speedId, syms.length) + CFG.tailDur) * sr);
  const out = new Float32Array(total);
  const chirp = makeChirp(sr, speedId);
  for (let i = 0; i < chirp.length; i++) out[i] = chirp[i] * CFG.chirpAmp;

  const toneLen = Math.round(symDur(speedId) * sr);
  const ramp = Math.round(0.002 * sr);
  const amp = 1 / nCh;
  syms.forEach((sym, k) => {
    const start = Math.round(symOffset(speedId, k) * sr);
    for (let ch = 0; ch < nCh; ch++) {
      const w = (2 * Math.PI * toneFreq(ch, sym[ch], nCh)) / sr;
      // spread start phases so the 8-tone sum doesn't peak
      const ph0 = (ch * ch * Math.PI) / nCh;
      for (let i = 0; i < toneLen; i++) {
        let env = 1;
        if (i < ramp) env = 0.5 - 0.5 * Math.cos((Math.PI * i) / ramp);
        else if (i > toneLen - ramp) env = 0.5 - 0.5 * Math.cos((Math.PI * (toneLen - i)) / ramp);
        out[start + i] += amp * env * Math.sin(w * i + ph0);
      }
    }
  });
  // normalize the data section so every speed plays equally loud
  normalizeData(out, chirp.length);
  return out;
}

// ---------- FFT (radix-2, in place) ----------
class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
  }
  forward(re, im) {
    const { n, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j;
          const b = a + half;
          const tr = re[b] * cos[k] + im[b] * sin[k];
          const ti = im[b] * cos[k] - re[b] * sin[k];
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }
  inverse(re, im) {
    const n = this.n;
    for (let i = 0; i < n; i++) im[i] = -im[i];
    this.forward(re, im);
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] = -im[i] / n;
    }
  }
}

// ---------- streaming receiver ----------
// Feed it microphone samples with push(). It calls back:
//   onLock(speedId, ncc)              chirp found, decoding a packet
//   onHeader(hdr)                     header passed its CRC
//   onBytes(hdr, offset, bytes)       payload bytes as they are decoded (live)
//   onPacket(hdr, payload, ok)        packet finished, ok = CRC16 passed
//   onDrop(reason)                    packet abandoned (bad header)
//   onSymbol(conf)                    per-symbol confidence 0..1
export class Receiver {
  constructor(sr, handlers = {}) {
    this.sr = sr;
    this.h = handlers;
    this.cap = Math.round(sr * 30);
    this.samples = new Float32Array(this.cap);
    this.base = 0;
    this.len = 0;

    this.chirpLen = Math.round(CFG.chirpDur * sr);
    this.HOP = 8192;
    let N = 1;
    while (N < this.HOP + this.chirpLen) N <<= 1;
    this.N = N;
    this.fft = new FFT(N);
    this.re = new Float64Array(N);
    this.im = new Float64Array(N);
    this.wr = new Float64Array(N);
    this.wi = new Float64Array(N);
    this.prefix = new Float64Array(this.HOP + this.chirpLen + 1);

    // template spectra (conjugate applied at multiply time)
    this.templates = SPEEDS.map((s) => {
      const c = makeChirp(sr, s.id);
      const tr = new Float64Array(N);
      const ti = new Float64Array(N);
      let e = 0;
      for (let i = 0; i < c.length; i++) {
        tr[i] = c[i];
        e += c[i] * c[i];
      }
      this.fft.forward(tr, ti);
      return { tr, ti, energy: e };
    });

    // Goertzel coefficients per FSK speed, laid out [ch * 16 + v]
    this.coeffs = SPEEDS.map((s) => {
      if (s.ofdm) return null;
      const c = [];
      for (let ch = 0; ch < s.channels; ch++)
        for (let v = 0; v < CFG.tonesPerChannel; v++)
          c.push(2 * Math.cos((2 * Math.PI * toneFreq(ch, v, s.channels)) / sr));
      return Float64Array.from(c);
    });

    // Turbo: DFT tables over the analysis window for every carrier
    const ofdm = SPEEDS.find((s) => s.ofdm);
    const W = (this.ofdmN = Math.round(ofdm.win * sr));
    this.ofdmCos = new Float32Array(CFG.carriers * W);
    this.ofdmSin = new Float32Array(CFG.carriers * W);
    for (let c = 0; c < CFG.carriers; c++) {
      const w = (2 * Math.PI * carrierFreq(c)) / sr;
      for (let n = 0; n < W; n++) {
        this.ofdmCos[c * W + n] = Math.cos(w * n);
        this.ofdmSin[c * W + n] = Math.sin(w * n);
      }
    }

    this.state = 'search';
    this.searchPos = 0;
  }

  get end() {
    return this.base + this.len;
  }

  reset() {
    this.state = 'search';
    this.searchPos = this.end;
  }

  push(x) {
    if (this.len + x.length > this.cap) {
      const keep = this.state === 'decode' ? this.packetStart : this.searchPos;
      let drop = Math.max(0, keep - this.base);
      if (this.len - drop + x.length > this.cap) {
        // fell too far behind: skip ahead
        drop = this.len;
        this.state = 'search';
        this.searchPos = this.end + x.length;
      }
      this.samples.copyWithin(0, drop, this.len);
      this.base += drop;
      this.len -= drop;
    }
    this.samples.set(x, this.len);
    this.len += x.length;
    let guard = 0;
    while (this.step() && guard++ < 1000);
  }

  step() {
    return this.state === 'search' ? this.search() : this.decode();
  }

  search() {
    const H = this.HOP;
    const L = this.chirpLen;
    if (this.searchPos < this.base) this.searchPos = this.base;
    if (this.end < this.searchPos + H + L) return false;
    const off = this.searchPos - this.base;
    const { re, im, wr, wi, prefix, N, samples } = this;
    re.fill(0);
    im.fill(0);
    prefix[0] = 0;
    for (let i = 0; i < H + L; i++) {
      const v = samples[off + i];
      re[i] = v;
      prefix[i + 1] = prefix[i] + v * v;
    }
    this.fft.forward(re, im);

    let best = 0;
    let bestK = -1;
    let bestS = -1;
    for (let s = 0; s < this.templates.length; s++) {
      const t = this.templates[s];
      for (let i = 0; i < N; i++) {
        wr[i] = re[i] * t.tr[i] + im[i] * t.ti[i];
        wi[i] = im[i] * t.tr[i] - re[i] * t.ti[i];
      }
      this.fft.inverse(wr, wi);
      for (let k = 0; k < H; k++) {
        const e = prefix[k + L] - prefix[k];
        if (e < L * 1e-8) continue;
        const ncc = Math.abs(wr[k]) / Math.sqrt(e * t.energy);
        if (ncc > best) {
          best = ncc;
          bestK = k;
          bestS = s;
        }
      }
    }
    this.lastNcc = best;

    if (best < CFG.threshold) {
      this.searchPos += H;
      return true;
    }
    if (bestK > H - 64) {
      // peak may continue into the next block; re-search centered on it
      this.searchPos += H - 256;
      return true;
    }
    this.packetStart = this.searchPos + bestK; // start of the frame's chirp
    this.speedId = bestS;
    this.slot = 0; // symbol slot within the frame
    this.pkt = 0; // packet within the frame
    this.prevZ = null;
    this.bytes = new Uint8Array(PKT_LEN);
    this.hdr = null;
    this.state = 'decode';
    this.h.onLock?.(bestS, best);
    return true;
  }

  // Rectangular analysis window, entirely inside the steady part of the tone.
  symbolRange(k) {
    const sp = SPEEDS[this.speedId];
    const st = this.packetStart + Math.round(symOffset(this.speedId, k) * this.sr);
    const a = st + Math.round(sp.pre * this.sr);
    const b = a + Math.round(sp.win * this.sr);
    return [a, b];
  }

  decodeSymbol(k) {
    const [a, b] = this.symbolRange(k);
    const n = b - a;
    const coeffs = this.coeffs[this.speedId];
    const nCh = SPEEDS[this.speedId].channels;
    const nT = coeffs.length;
    const s1 = new Float64Array(nT);
    const s2 = new Float64Array(nT);
    const off = a - this.base;
    const samples = this.samples;
    for (let i = 0; i < n; i++) {
      const x = samples[off + i];
      for (let t = 0; t < nT; t++) {
        const s0 = x + coeffs[t] * s1[t] - s2[t];
        s2[t] = s1[t];
        s1[t] = s0;
      }
    }
    const vals = [];
    let conf = 0;
    const T = CFG.tonesPerChannel;
    for (let ch = 0; ch < nCh; ch++) {
      let best = -1, bestV = 0, second = 0;
      for (let v = 0; v < T; v++) {
        // tone index layout: coeffs[ch*16 + v]
        const t = ch * T + v;
        const p = s1[t] * s1[t] + s2[t] * s2[t] - coeffs[t] * s1[t] * s2[t];
        if (p > best) { second = best; best = p; bestV = v; }
        else if (p > second) second = p;
      }
      vals.push(bestV);
      conf += best > 0 ? 1 - Math.max(0, second) / best : 0;
    }
    return { vals, conf: conf / nCh };
  }

  // Turbo: complex amplitude of every carrier over the analysis window of slot k,
  // with the phase referenced to the exact (unrounded) window start time.
  ofdmSpectrum(k) {
    const sp = SPEEDS[this.speedId];
    const tStart = (symOffset(this.speedId, k) + sp.pre) * this.sr; // in samples, fractional
    const a = this.packetStart + Math.round(tStart);
    const eps = a - this.packetStart - tStart; // rounding error, |eps| <= 0.5 sample
    const N = this.ofdmN, C = CFG.carriers;
    const off = a - this.base;
    const x = this.samples;
    const re = new Float64Array(C), im = new Float64Array(C);
    for (let c = 0; c < C; c++) {
      let sr_ = 0, si = 0;
      const o = c * N;
      for (let n = 0; n < N; n++) {
        const v = x[off + n];
        sr_ += v * this.ofdmCos[o + n];
        si -= v * this.ofdmSin[o + n];
      }
      // undo the rounding: rotate by -2*pi*f*eps/sr
      const th = (-2 * Math.PI * carrierFreq(c) * eps) / this.sr;
      const ct = Math.cos(th), st = Math.sin(th);
      re[c] = sr_ * ct - si * st;
      im[c] = sr_ * st + si * ct;
    }
    return { re, im };
  }

  // Differential decision between two spectra -> 32 bytes. A straight line
  // (common phase + slope from clock drift / timing) is fitted to the residual
  // phase errors and removed before the final decision.
  ofdmDecide(Z, P) {
    const C = CFG.carriers;
    const th = new Float64Array(C), wt = new Float64Array(C);
    for (let c = 0; c < C; c++) {
      const dr = Z.re[c] * P.re[c] + Z.im[c] * P.im[c];
      const di = Z.im[c] * P.re[c] - Z.re[c] * P.im[c];
      th[c] = Math.atan2(di, dr);
      wt[c] = Math.hypot(dr, di);
    }
    const Q = Math.PI / 2;
    const resid = (t) => t - Q * Math.round(t / Q); // in [-pi/4, pi/4]
    let a = 0, b = 0;
    for (let pass = 0; pass < 2; pass++) {
      // weighted least squares fit of resid(th - (a + b c)) to a line in c
      let S = 0, Sx = 0, Sy = 0, Sxx = 0, Sxy = 0;
      for (let c = 0; c < C; c++) {
        const y = resid(th[c] - a - b * c) + a + b * c;
        const w = wt[c];
        S += w; Sx += w * c; Sy += w * y; Sxx += w * c * c; Sxy += w * c * y;
      }
      const den = S * Sxx - Sx * Sx;
      if (S <= 0 || Math.abs(den) < 1e-12) break;
      b = (S * Sxy - Sx * Sy) / den;
      a = (Sy - b * Sx) / S;
    }
    const out = new Uint8Array(BYTES_PER_OFDM);
    let conf = 0;
    for (let byte = 0; byte < BYTES_PER_OFDM; byte++) {
      let v = 0;
      for (let j = 0; j < 4; j++) {
        const c = carrierOf(byte, j);
        const t = th[c] - a - b * c;
        const q = ((Math.round(t / Q) % 4) + 4) % 4;
        v = (v << 2) | Q_TO_DIBIT[q];
        conf += Math.max(0, 1 - Math.abs(resid(t)) / (Math.PI / 4));
      }
      out[byte] = v;
    }
    return { bytes: out, conf: conf / C };
  }

  decode() {
    const sid = this.speedId;
    const ofdm = !!SPEEDS[sid].ofdm;
    const [, need] = this.symbolRange(this.slot);
    if (this.end < need) return false;

    let symBytes, conf;
    if (ofdm) {
      const Z = this.ofdmSpectrum(this.slot);
      if (this.slot === 0) { // phase reference symbol
        this.prevZ = Z;
        this.slot++;
        return true;
      }
      ({ bytes: symBytes, conf } = this.ofdmDecide(Z, this.prevZ));
      this.prevZ = Z;
    } else {
      const r = this.decodeSymbol(this.slot);
      conf = r.conf;
      symBytes = new Uint8Array(r.vals.length / 2);
      for (let j = 0; j < symBytes.length; j++) symBytes[j] = (r.vals[2 * j] << 4) | r.vals[2 * j + 1];
    }
    this.h.onSymbol?.(conf);

    const bps = symBytes.length;
    const spp = pktSyms(sid);
    const d = this.slot - (ofdm ? 1 : 0); // data symbol index within the frame
    const symInPkt = d % spp;
    if (symInPkt === 0) {
      this.bytes = new Uint8Array(PKT_LEN);
      this.hdr = null;
      this.confSum = 0;
    }
    const i = symInPkt * bps;
    this.bytes.set(symBytes, i);
    this.confSum += conf;
    this.slot++;
    const got = i + bps;

    if (i < HDR && got >= HDR) {
      this.hdr = parseHeader(this.bytes);
      if (this.hdr) {
        this.h.onHeader?.(this.hdr);
      } else if (this.pkt === 0 && this.confSum / (symInPkt + 1) < 0.5) {
        // header garbled and signal unclear: probably a false lock on noise
        this.h.onDrop?.('no signal');
        this.state = 'search';
        this.searchPos = this.packetStart + (this.chirpLen >> 1);
        return true;
      }
      // otherwise keep going: Reed-Solomon may still repair the header
    }
    if (this.hdr) {
      const from = Math.max(i, HDR);
      const to = Math.min(got, HDR + CHUNK);
      if (from < to) this.h.onBytes?.(this.hdr, from - HDR, this.bytes.subarray(from, to));
    }

    if (symInPkt === spp - 1) {
      this.finishPacket();
      this.pkt++;
      if (this.pkt === framePackets(sid)) {
        this.state = 'search';
        this.searchPos = this.packetStart + Math.round(symOffset(sid, this.slot) * this.sr);
      }
    }
    return true;
  }

  finishPacket() {
    const fixed = rsDecode(this.bytes, PARITY);
    const data = fixed || this.bytes;
    const hdr = (fixed && parseHeader(fixed)) || this.hdr;
    if (!hdr) {
      this.h.onDrop?.('bad header');
      return;
    }
    const c = crc16(data, 0, HDR + CHUNK);
    const ok = !!fixed && !!parseHeader(fixed) && c === ((data[HDR + CHUNK] << 8) | data[HDR + CHUNK + 1]);
    if (ok && !this.hdr) this.h.onHeader?.(hdr);
    let nFixed = 0;
    if (fixed) for (let j = 0; j < PKT_LEN; j++) nFixed += fixed[j] !== this.bytes[j];
    this.h.onPacket?.(hdr, data.slice(HDR, HDR + CHUNK), ok, nFixed);
  }
}

// ---------- image codec ----------
// Encode RGBA pixels to the mode's byte stream (with Floyd-Steinberg dithering).
export function encodeImage(rgba, w, h, mode) {
  const n = w * h;
  const out = new Uint8Array(imageByteLength(w, h, mode));
  if (mode === 0) {
    const r = new Float32Array(n), g = new Float32Array(n), b = new Float32Array(n);
    for (let i = 0; i < n; i++) { r[i] = rgba[i * 4]; g[i] = rgba[i * 4 + 1]; b[i] = rgba[i * 4 + 2]; }
    const qr = dither(r, w, h, 7), qg = dither(g, w, h, 7), qb = dither(b, w, h, 3);
    for (let i = 0; i < n; i++) out[i] = (qr[i] << 5) | (qg[i] << 2) | qb[i];
  } else {
    const L = new Float32Array(n);
    for (let i = 0; i < n; i++) L[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
    if (mode === 1) {
      const q = dither(L, w, h, 15);
      for (let i = 0; i < n; i++) out[i >> 1] |= i & 1 ? q[i] : q[i] << 4;
    } else {
      const q = dither(L, w, h, 1);
      for (let i = 0; i < n; i++) if (q[i]) out[i >> 3] |= 0x80 >> (i & 7);
    }
  }
  return out;
}

function dither(ch, w, h, levels) {
  const q = new Uint8Array(w * h);
  const v = Float32Array.from(ch);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const old = Math.min(255, Math.max(0, v[i]));
      const lvl = Math.round((old / 255) * levels);
      q[i] = lvl;
      const err = old - (lvl * 255) / levels;
      if (x + 1 < w) v[i + 1] += (err * 7) / 16;
      if (y + 1 < h) {
        if (x > 0) v[i + w - 1] += (err * 3) / 16;
        v[i + w] += (err * 5) / 16;
        if (x + 1 < w) v[i + w + 1] += err / 16;
      }
    }
  }
  return q;
}

// Which pixel indices does byte `idx` cover?
export function bytePixels(idx, mode) {
  if (mode === 0) return [idx, idx + 1];
  if (mode === 1) return [idx * 2, idx * 2 + 2];
  return [idx * 8, idx * 8 + 8];
}

// Decode pixel `p` from the byte stream to [r,g,b].
export function pixelColor(bytes, p, mode) {
  if (mode === 0) {
    const v = bytes[p];
    return [((v >> 5) * 255) / 7, (((v >> 2) & 7) * 255) / 7, ((v & 3) * 255) / 3];
  }
  if (mode === 1) {
    const v = bytes[p >> 1];
    const g = ((p & 1 ? v & 15 : v >> 4) * 255) / 15;
    return [g, g, g];
  }
  const g = bytes[p >> 3] & (0x80 >> (p & 7)) ? 255 : 0;
  return [g, g, g];
}
