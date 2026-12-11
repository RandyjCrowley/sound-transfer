// Progressive DCT image codec, built for a lossy, slow channel.
//
// Like JPEG: YCbCr with 4:2:0 chroma, 8x8 DCT, quantization tables scaled by a
// quality setting. Unlike JPEG, coefficients are sent in layers (DC first, then
// ever finer detail) and every packet decodes on its own. Result: the whole picture
// appears as a coarse mosaic after a few packets and sharpens as more arrive, and a
// lost packet only blurs the blocks it carried.
//
// Packet payload (96 bytes):
//   [0-1] total packets  [2] layer  [3] quality  [4-5] first block  [6-7] block count
//   [8..] bitstream: per block, Exp-Golomb coded coefficients for that layer.

import { CHUNK } from './modem.js';

const P_HDR = 8;
const CAP_BITS = (CHUNK - P_HDR) * 8;

// zigzag index -> raster index
const ZZ = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21,
  28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61,
  54, 47, 55, 62, 63,
];
// zigzag ranges sent per layer
export const LAYERS = [[0, 1], [1, 6], [6, 15], [15, 28], [28, 64]];

const QY = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51,
  87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
];
const QC = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99,
];

function qtable(base, quality) {
  const q = Math.min(100, Math.max(1, quality));
  const s = q < 50 ? 5000 / q : 200 - 2 * q;
  return base.map((v) => Math.min(255, Math.max(1, Math.floor((v * s + 50) / 100))));
}

// C[x*8+u] = 0.5 * c(u) * cos((2x+1) u pi / 16): orthonormal 8-point DCT basis
const C = new Float64Array(64);
for (let x = 0; x < 8; x++)
  for (let u = 0; u < 8; u++) C[x * 8 + u] = 0.5 * (u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);

function dct(block) {
  const tmp = new Float64Array(64);
  const out = new Float64Array(64);
  for (let y = 0; y < 8; y++)
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += block[y * 8 + x] * C[x * 8 + u];
      tmp[y * 8 + u] = s;
    }
  for (let u = 0; u < 8; u++)
    for (let v = 0; v < 8; v++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * C[y * 8 + v];
      out[v * 8 + u] = s;
    }
  return out;
}

function idct(F) {
  const tmp = new Float64Array(64);
  const out = new Float64Array(64);
  for (let v = 0; v < 8; v++)
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += F[v * 8 + u] * C[x * 8 + u];
      tmp[v * 8 + x] = s;
    }
  for (let x = 0; x < 8; x++)
    for (let y = 0; y < 8; y++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += tmp[v * 8 + x] * C[y * 8 + v];
      out[y * 8 + x] = s;
    }
  return out;
}

// ---------- geometry ----------
export function geometry(w, h) {
  const cw = Math.ceil(w / 2), ch = Math.ceil(h / 2);
  const planes = [
    { w, h, bx: Math.ceil(w / 8), by: Math.ceil(h / 8) },
    { w: cw, h: ch, bx: Math.ceil(cw / 8), by: Math.ceil(ch / 8) },
    { w: cw, h: ch, bx: Math.ceil(cw / 8), by: Math.ceil(ch / 8) },
  ];
  const blocks = []; // global block index -> {p, bx, by}
  planes.forEach((pl, p) => {
    pl.first = blocks.length;
    for (let by = 0; by < pl.by; by++) for (let bx = 0; bx < pl.bx; bx++) blocks.push({ p, bx, by });
  });
  return { planes, blocks };
}

// ---------- bit I/O (MSB first) ----------
class BitWriter {
  constructor() { this.bits = []; }
  bit(b) { this.bits.push(b & 1); }
  ue(v) {
    const x = v + 1;
    const n = 32 - Math.clz32(x);
    for (let i = 0; i < n - 1; i++) this.bit(0);
    for (let i = n - 1; i >= 0; i--) this.bit((x >> i) & 1);
  }
  se(v) { this.ue(v > 0 ? 2 * v - 1 : -2 * v); }
}

class BitReader {
  constructor(bytes, start, nbits) { this.b = bytes; this.pos = start * 8; this.end = start * 8 + nbits; }
  bit() {
    if (this.pos >= this.end) throw new RangeError('eof');
    const v = (this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }
  ue() {
    let z = 0;
    while (this.bit() === 0) if (++z > 20) throw new RangeError('bad code');
    let x = 1;
    for (let i = 0; i < z; i++) x = (x << 1) | this.bit();
    return x - 1;
  }
  se() { const u = this.ue(); return u & 1 ? (u + 1) >> 1 : -(u >> 1); }
}

// coefficients of one block for one layer
function writeBlock(bw, coefs, base, layer, prevDC) {
  const [a, b] = LAYERS[layer];
  if (layer === 0) {
    bw.se(coefs[base] - prevDC);
    return;
  }
  const nz = [];
  for (let k = a; k < b; k++) if (coefs[base + k]) nz.push(k);
  bw.ue(nz.length);
  let last = a;
  for (const k of nz) {
    bw.ue(k - last);
    const v = coefs[base + k];
    bw.bit(v < 0 ? 1 : 0);
    bw.ue(Math.abs(v) - 1);
    last = k + 1;
  }
}

// ---------- encoder ----------
// Returns { packets: Uint8Array(CHUNK)[], bytes } ready to hand to buildPacket.
export function encodeProgressive(rgba, w, h, quality) {
  const { planes, blocks } = geometry(w, h);
  // color conversion
  const Y = new Float64Array(w * h), Cb = new Float64Array(w * h), Cr = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    Cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
    Cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
  }
  const sub = (src) => {
    const { w: cw, h: ch } = planes[1];
    const out = new Float64Array(cw * ch);
    for (let y = 0; y < ch; y++)
      for (let x = 0; x < cw; x++) {
        let s = 0, n = 0;
        for (let dy = 0; dy < 2; dy++)
          for (let dx = 0; dx < 2; dx++) {
            const sx = 2 * x + dx, sy = 2 * y + dy;
            if (sx < w && sy < h) { s += src[sy * w + sx]; n++; }
          }
        out[y * cw + x] = s / n;
      }
    return out;
  };
  const data = [Y, sub(Cb), sub(Cr)];
  const tables = [qtable(QY, quality), qtable(QC, quality), qtable(QC, quality)];

  // DCT + quantize every block (zigzag order)
  const coefs = new Int16Array(blocks.length * 64);
  const px = new Float64Array(64);
  blocks.forEach((bk, i) => {
    const pl = planes[bk.p], src = data[bk.p], Q = tables[bk.p];
    for (let y = 0; y < 8; y++)
      for (let x = 0; x < 8; x++) {
        const sx = Math.min(pl.w - 1, bk.bx * 8 + x), sy = Math.min(pl.h - 1, bk.by * 8 + y);
        px[y * 8 + x] = src[sy * pl.w + sx] - 128;
      }
    const F = dct(px);
    for (let k = 0; k < 64; k++) coefs[i * 64 + k] = Math.round(F[ZZ[k]] / Q[ZZ[k]]);
  });

  // pack layer by layer
  const packets = [];
  for (let layer = 0; layer < LAYERS.length; layer++) {
    const [a, b] = LAYERS[layer];
    let any = layer === 0;
    for (let i = 0; i < blocks.length && !any; i++)
      for (let k = a; k < b; k++) if (coefs[i * 64 + k]) { any = true; break; }
    if (!any) continue; // nothing in this layer at this quality

    let i = 0;
    while (i < blocks.length) {
      const bw = new BitWriter();
      const start = i;
      let prevDC = 0;
      while (i < blocks.length) {
        const trial = new BitWriter();
        writeBlock(trial, coefs, i * 64, layer, prevDC);
        if (bw.bits.length + trial.bits.length > CAP_BITS) {
          if (i === start) throw new Error('block too large for a packet');
          break;
        }
        bw.bits.push(...trial.bits);
        prevDC = coefs[i * 64];
        i++;
      }
      const p = new Uint8Array(CHUNK);
      p[2] = layer;
      p[3] = quality;
      p[4] = start >> 8; p[5] = start & 255;
      const n = i - start;
      p[6] = n >> 8; p[7] = n & 255;
      bw.bits.forEach((bit, j) => { if (bit) p[P_HDR + (j >> 3)] |= 0x80 >> (j & 7); });
      packets.push(p);
    }
  }
  packets.forEach((p) => { p[0] = packets.length >> 8; p[1] = packets.length & 255; });
  return { packets, bytes: packets.length * CHUNK };
}

export function packetTotal(payload) {
  return (payload[0] << 8) | payload[1];
}

// ---------- decoder ----------
export class ProgressiveImage {
  constructor(w, h) {
    this.w = w; this.h = h;
    const g = geometry(w, h);
    this.planes = g.planes;
    this.blocks = g.blocks;
    this.coefs = new Int16Array(this.blocks.length * 64);
    this.dcHave = new Uint8Array(this.blocks.length);
    this.quality = 0;
  }

  // Apply one payload. Returns false if it doesn't make sense for this image.
  apply(p) {
    const layer = p[2], quality = p[3];
    const start = (p[4] << 8) | p[5], n = (p[6] << 8) | p[7];
    if (layer >= LAYERS.length || !quality || start + n > this.blocks.length) return false;
    if (this.quality && quality !== this.quality) return false;
    this.quality = quality;
    const [a, b] = LAYERS[layer];
    const r = new BitReader(p, P_HDR, CAP_BITS);
    const vals = [];
    try {
      let prevDC = 0;
      for (let j = 0; j < n; j++) {
        const row = new Map();
        if (layer === 0) {
          prevDC += r.se();
          row.set(0, prevDC);
        } else {
          const nnz = r.ue();
          let k = a;
          for (let m = 0; m < nnz; m++) {
            k += r.ue();
            const neg = r.bit();
            const v = r.ue() + 1;
            if (k >= b) throw new RangeError('coef out of layer');
            row.set(k, neg ? -v : v);
            k++;
          }
        }
        vals.push(row);
      }
    } catch {
      return false;
    }
    // commit only after the whole packet parsed
    vals.forEach((row, j) => {
      const base = (start + j) * 64;
      for (let k = a; k < b; k++) this.coefs[base + k] = row.get(k) || 0;
      if (layer === 0) this.dcHave[start + j] = 1;
    });
    return true;
  }

  // Render into an ImageData of size w x h. Blocks with no DC yet stay transparent.
  render(img) {
    const { w, h, planes, blocks, coefs } = this;
    const q = this.quality || 50;
    const tables = [qtable(QY, q), qtable(QC, q), qtable(QC, q)];
    const out = planes.map((pl) => new Float64Array(pl.w * pl.h).fill(128));
    const F = new Float64Array(64);
    blocks.forEach((bk, i) => {
      const Q = tables[bk.p], pl = planes[bk.p], dst = out[bk.p];
      F.fill(0);
      for (let k = 0; k < 64; k++) F[ZZ[k]] = coefs[i * 64 + k] * Q[ZZ[k]];
      const s = idct(F);
      for (let y = 0; y < 8; y++)
        for (let x = 0; x < 8; x++) {
          const X = bk.bx * 8 + x, Yy = bk.by * 8 + y;
          if (X < pl.w && Yy < pl.h) dst[Yy * pl.w + X] = s[y * 8 + x] + 128;
        }
    });
    const lumBx = planes[0].bx;
    const d = img.data;
    const cw = planes[1].w;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (!this.dcHave[((y >> 3) * lumBx) + (x >> 3)]) { d[o + 3] = 0; continue; }
        const Yv = out[0][y * w + x];
        const cb = out[1][(y >> 1) * cw + (x >> 1)] - 128;
        const cr = out[2][(y >> 1) * cw + (x >> 1)] - 128;
        d[o] = Yv + 1.402 * cr;
        d[o + 1] = Yv - 0.344136 * cb - 0.714136 * cr;
        d[o + 2] = Yv + 1.772 * cb;
        d[o + 3] = 255;
      }
  }
}
