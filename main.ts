// png-squeeze-01: squeeze screenshots into the smallest lossless PNG.
// Own code: PNG decode, form analysis, per-row filter choice, optimal-parse
// deflate (hash-chain LZ77 + dynamic-programming parse + iterative Huffman
// via boundary package-merge), PNG writer. No clock reads, no network,
// deterministic: same input bytes give same output bytes every run.
// Runs as: node /bot/main.ts  (reads /input/<id>/image.png, writes
// /output/<id>/image.png) or with MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { deflateSync } from 'node:zlib';

const W = 1280, H = 720;

// ---- CRC-32 (PNG) and Adler-32 (zlib) ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- PNG decode: stored/RGBA input, any filter, any colour type ----
// Returns { rgba: Uint8Array(W*H*4), width, height }.
function decodePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not a PNG');
  let pos = 8, width = 0, height = 0, bitDepth = 8, colourType = 6;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bit depth not 8');
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1
    : colourType === 4 ? 2 : 4;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const s = new Uint8Array(stride);      // current row's unfiltered samples
  const up = new Uint8Array(stride);     // previous row's unfiltered samples
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const row = raw.subarray(rp, rp + stride); rp += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? s[x - bpp] : 0;
      const bb = up[x];
      const c = x >= bpp ? up[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + bb) & 0xff;
      else if (filter === 3) v = (v + ((a + bb) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + bb - c, pa = Math.abs(p - a), pb = Math.abs(p - bb), pc = Math.abs(p - c);
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? bb : c);
        v = (v + pr) & 0xff;
      }
      s[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 0) { rgba[o] = rgba[o + 1] = rgba[o + 2] = s[x]; rgba[o + 3] = 255; }
      else if (colourType === 2) { rgba[o] = s[x * 3]; rgba[o + 1] = s[x * 3 + 1]; rgba[o + 2] = s[x * 3 + 2]; rgba[o + 3] = 255; }
      else if (colourType === 3) { rgba[o] = rgba[o + 1] = rgba[o + 2] = s[x]; rgba[o + 3] = 255; }
      else if (colourType === 4) { rgba[o] = rgba[o + 1] = rgba[o + 2] = s[x * 2]; rgba[o + 3] = s[x * 2 + 1]; }
      else { rgba[o] = s[x * 4]; rgba[o + 1] = s[x * 4 + 1]; rgba[o + 2] = s[x * 4 + 2]; rgba[o + 3] = s[x * 4 + 3]; }
    }
    up.set(s);
  }
  return { rgba, width, height };
}

// ---- Analysis: opaque? grey? how many distinct colours? ----
// Returns { opaque, grey, nColors, palette (Uint8Array RGB, if <=256),
//   palIndex (Uint8Array per pixel, if palette), trnsKey (for RGB/grey+tRNS) }.
function analyse(rgba, width, height) {
  const npix = width * height;
  let opaque = true, grey = true;
  const seen = new Map(); // rgba32 -> palette index
  const pal = [];         // [r,g,b,a] per index
  // transparent colour key: the single (r,g,b) whose pixels are all alpha 0
  const transColors = new Map(); // rgb -> count of alpha-0 pixels
  let nTransPix = 0;
  for (let i = 0; i < npix; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (a === 0) {
      nTransPix++;
      const k = (r << 16) | (g << 8) | b;
      transColors.set(k, (transColors.get(k) || 0) + 1);
    }
    if (pal.length <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!seen.has(key)) {
        seen.set(key, pal.length);
        pal.push([r, g, b, a]);
      }
    }
  }
  const nColors = seen.size;
  let palette = null, palIndex = null;
  if (nColors <= 256) {
    palette = new Uint8Array(nColors * 3);
    palIndex = new Uint8Array(npix);
    for (let i = 0; i < nColors; i++) {
      palette[i * 3] = pal[i][0]; palette[i * 3 + 1] = pal[i][1]; palette[i * 3 + 2] = pal[i][2];
    }
    for (let i = 0; i < npix; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      palIndex[i] = seen.get(key);
    }
  }
  // tRNS key: usable when every non-opaque pixel is fully transparent AND
  // they all share one colour, so RGB/grey + tRNS replaces RGBA/grey+alpha.
  let trnsKey = null;
  if (!opaque && transColors.size === 1) {
    // also need: no partially-transparent pixels (alpha strictly 0 or 255)
    let partial = false;
    for (let i = 0; i < npix; i++) {
      const a = rgba[i * 4 + 3];
      if (a !== 0 && a !== 255) { partial = true; break; }
    }
    if (!partial) {
      const k = [...transColors.keys()][0];
      trnsKey = [(k >> 16) & 0xff, (k >> 8) & 0xff, k & 0xff];
    }
  }
  return { opaque, grey, nColors, palette, palIndex, trnsKey, palAlpha: pal };
}

// Build the sample rows for a chosen form: { colourType, bpp, samples, plte, trns }.
// samples is a flat Uint8Array (width*bpp per row, no filter bytes yet).
function buildForm(rgba, width, height, an) {
  // Grey images compress best as grey (the levels filter directly); palette
  // only wins for non-grey images with few colours.
  if (an.grey && an.opaque) {
    const s = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) s[i] = rgba[i * 4];
    return { colourType: 0, bpp: 1, samples: s, plte: null, trns: null };
  }
  if (an.grey && an.trnsKey) {
    const s = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) s[i] = rgba[i * 4];
    const g = an.trnsKey[0];
    return { colourType: 0, bpp: 1, samples: s, plte: null, trns: new Uint8Array([0, g]) };
  }
  if (an.grey) {
    const s = new Uint8Array(width * height * 2);
    for (let i = 0; i < width * height; i++) { s[i * 2] = rgba[i * 4]; s[i * 2 + 1] = rgba[i * 4 + 3]; }
    return { colourType: 4, bpp: 2, samples: s, plte: null, trns: null };
  }
  if (an.palette) {
    // Palette, index order = first-seen order.
    const trns = new Uint8Array(an.nColors);
    let needTrns = false;
    for (let i = 0; i < an.nColors; i++) {
      trns[i] = an.palAlpha[i][3];
      if (an.palAlpha[i][3] !== 255) needTrns = true;
    }
    return { colourType: 3, bpp: 1, samples: an.palIndex, plte: an.palette, trns: needTrns ? trns : null };
  }
  if (an.opaque) {
    const s = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) { s[i * 3] = rgba[i * 4]; s[i * 3 + 1] = rgba[i * 4 + 1]; s[i * 3 + 2] = rgba[i * 4 + 2]; }
    return { colourType: 2, bpp: 3, samples: s, plte: null, trns: null };
  }
  if (an.trnsKey) {
    const s = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) { s[i * 3] = rgba[i * 4]; s[i * 3 + 1] = rgba[i * 4 + 1]; s[i * 3 + 2] = rgba[i * 4 + 2]; }
    const [r, g, b] = an.trnsKey;
    return { colourType: 2, bpp: 3, samples: s, plte: null, trns: new Uint8Array([0, r, 0, g, 0, b]) };
  }
  return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
}

// ---- Filters: produce the filtered byte stream (filter byte + row) ----
// choice: 0..4 = one filter for all rows; 'minsum' = per-row smallest sum of
// |signed byte|; 'pairs' = per-row best of {0,1,2,4} by sum of |signed byte|
// of (byte, next-byte) pairs (cheap proxy for deflate cost).
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
}
function filterRow(out, at, row, prev, bpp, f) {
  out[at] = f;
  const n = row.length;
  if (f === 0) { out.set(row, at + 1); return; }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let v;
    if (f === 1) v = row[x] - a;
    else if (f === 2) v = row[x] - b;
    else if (f === 3) v = row[x] - ((a + b) >> 1);
    else v = row[x] - paeth(a, b, c);
    out[at + 1 + x] = v & 0xff;
  }
}
function rowCostAbs(row, prev, bpp, f) {
  // Sum of |signed byte| of the filtered row (filter cost proxy).
  let sum = 0;
  const n = row.length;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let v;
    if (f === 0) v = row[x];
    else if (f === 1) v = row[x] - a;
    else if (f === 2) v = row[x] - b;
    else if (f === 3) v = row[x] - ((a + b) >> 1);
    else v = row[x] - paeth(a, b, c);
    const sv = v & 0xff;
    sum += sv < 128 ? sv : 256 - sv;
  }
  return sum;
}
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const row = new Uint8Array(stride);
  let prev = null;
  if (choice === 'brute') {
    // Per-row true-cost filter: try all 5 filters, keep the one whose zlib
    // level-4 stream (with the preceding 32 KiB as dictionary) is smallest.
    const trial = [];
    for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
    for (let y = 0; y < height; y++) {
      const src = samples.subarray(y * stride, (y + 1) * stride);
      const at = y * (stride + 1);
      const before = out.subarray(Math.max(0, at - 32768), at);
      let bestT = 0, bestLen = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(trial[t], 0, src, prev, bpp, t);
        const z = before.length === 0
          ? deflateSync(trial[t], { level: 4, memLevel: 9 })
          : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before });
        if (z.length < bestLen) { bestLen = z.length; bestT = t; }
      }
      out.set(trial[bestT], at);
      prev = src;
    }
    return out;
  }
  for (let y = 0; y < height; y++) {
    const src = samples.subarray(y * stride, (y + 1) * stride);
    let f = choice;
    if (choice === 'minsum' || choice === 'pairs') {
      const cands = choice === 'minsum' ? [0, 1, 2, 3, 4] : [0, 1, 2, 4];
      let best = cands[0], bestC = Infinity;
      for (const c of cands) {
        const cc = rowCostAbs(src, prev, bpp, c);
        if (cc < bestC) { bestC = cc; best = c; }
      }
      f = best;
    }
    filterRow(out, y * (stride + 1), src, prev, bpp, f);
    prev = src;
  }
  return out;
}

// ---- Deflate: optimal-parse LZ77 + iterative Huffman (own code) ----
// Length / distance tables (RFC 1951).
// LEN_CODE/LEN_EXTRA/LEN_BASE are indexed by MATCH LENGTH (3..258);
// DIST_CODE is indexed by distance (1..32768); DIST_BASE/DIST_EXTRA by symbol.
const LEN_CODE = new Uint16Array(259);
const LEN_EXTRA = new Uint8Array(259);
const LEN_BASE = new Uint16Array(259);
{
  const bases = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const extras = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  for (let s = 0; s < 29; s++) {
    for (let l = bases[s]; l < (s === 28 ? 259 : bases[s + 1]); l++) {
      LEN_CODE[l] = 257 + s; LEN_EXTRA[l] = extras[s]; LEN_BASE[l] = bases[s];
    }
  }
  LEN_CODE[258] = 285; LEN_EXTRA[258] = 0; LEN_BASE[258] = 258;
}
const DIST_BASE = new Uint16Array(30);
const DIST_EXTRA = new Uint8Array(30);
{
  const bases = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const extras = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  for (let s = 0; s < 30; s++) { DIST_BASE[s] = bases[s]; DIST_EXTRA[s] = extras[s]; }
}
const DIST_CODE = new Uint8Array(32769);
{
  for (let s = 0; s < 30; s++) {
    for (let d = DIST_BASE[s]; d < (s === 29 ? 32769 : DIST_BASE[s + 1]); d++) DIST_CODE[d] = s;
  }
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  put(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  putRev(code, len) { // code stored MSB-first; emit LSB-first
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | ((code >> i) & 1);
    this.put(v, len);
  }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  finish() { this.align(); return new Uint8Array(this.bytes); }
}

// Length-limited Huffman code lengths via boundary package-merge
// (Katajainen/Moffat/Turpin). Optimal for the max length; Kraft sum == 1.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const leaves = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) leaves.push({ weight: freq[i], count: i, tail: null });
  const numsymbols = leaves.length;
  if (numsymbols === 0) return lens;
  if (numsymbols === 1) { lens[leaves[0].count] = 1; return lens; }
  if (numsymbols === 2) { lens[leaves[0].count] = 1; lens[leaves[1].count] = 1; return lens; }
  if ((1 << maxBits) < numsymbols) throw new Error('too many symbols for maxbits');
  leaves.sort((a, b) => (a.weight - b.weight) || (a.count - b.count));
  if (numsymbols - 1 < maxBits) maxBits = numsymbols - 1;
  const pool = [];
  const newNode = (weight, count, tail) => { const nd = { weight, count, tail }; pool.push(nd); return nd; };
  const lists = [];
  const node0 = newNode(leaves[0].weight, 1, null);
  const node1 = newNode(leaves[1].weight, 2, null);
  for (let i = 0; i < maxBits; i++) lists.push([node0, node1]);
  const boundaryPM = (index) => {
    const lastcount = lists[index][1].count;
    if (index === 0 && lastcount >= numsymbols) return;
    const newchain = newNode(0, 0, null);
    const oldchain = lists[index][1];
    lists[index][0] = oldchain;
    lists[index][1] = newchain;
    if (index === 0) {
      newchain.weight = leaves[lastcount].weight;
      newchain.count = lastcount + 1;
      newchain.tail = null;
    } else {
      const sum = lists[index - 1][0].weight + lists[index - 1][1].weight;
      if (lastcount < numsymbols && sum > leaves[lastcount].weight) {
        newchain.weight = leaves[lastcount].weight;
        newchain.count = lastcount + 1;
        newchain.tail = oldchain.tail;
      } else {
        newchain.weight = sum;
        newchain.count = lastcount;
        newchain.tail = lists[index - 1][1];
        boundaryPM(index - 1);
        boundaryPM(index - 1);
      }
    }
  };
  const boundaryPMFinal = (index) => {
    const lastcount = lists[index][1].count;
    const sum = lists[index - 1][0].weight + lists[index - 1][1].weight;
    if (lastcount < numsymbols && sum > leaves[lastcount].weight) {
      const newchain = newNode(0, 0, null);
      const oldchain = lists[index][1].tail;
      lists[index][1] = newchain;
      newchain.count = lastcount + 1;
      newchain.tail = oldchain;
    } else {
      lists[index][1].tail = lists[index - 1][1];
    }
  };
  const numRuns = 2 * numsymbols - 4;
  for (let i = 0; i < numRuns - 1; i++) boundaryPM(maxBits - 1);
  boundaryPMFinal(maxBits - 1);
  const chain = lists[maxBits - 1][1];
  const counts = new Array(16).fill(0);
  let end = 16;
  for (let node = chain; node; node = node.tail) counts[--end] = node.count;
  let ptr = 15, value = 1, val = counts[15];
  while (ptr >= end) {
    for (; val > counts[ptr - 1]; val--) lens[leaves[val - 1].count] = value;
    ptr--; value++;
  }
  return lens;
}
// Canonical Huffman codes from lengths (codes stored MSB-first).
function buildCodes(lens) {
  const maxBits = Math.max(...lens, 1);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (l) codes[i] = nextCode[l]++;
  }
  return codes;
}

// ---- LZ77 matcher (hash chain) + optimal-parse DP ----
// Cost of a match (len, dist) in bits under the current Huffman tables.
function matchCost(len, dist, litCost, distCost) {
  const lc = LEN_CODE[len];
  const dc = DIST_CODE[dist];
  return litCost[lc] + LEN_EXTRA[len] + distCost[dc] + DIST_EXTRA[dc];
}
// Find Pareto-optimal (len, dist) matches starting at position i.
// head/prev are the hash chain; bestLen/bestDist track the longest so far.
// seedLen/seedDist: the previous position's longest match shifted by one
// (a match of length L at dist d at i-1 is a match of length >= L-1 at
// dist d at i). Seeding it first makes the quick check selective, so the
// chain walk can be capped hard when the seed is already long.
function findMatches(data, i, head, prev, head8, maxChain, goodLen, litCost, distCost, seedLen, seedDist, rowLen) {
  const N = data.length;
  const maxLen = Math.min(258, N - i);
  if (maxLen < 3) return null;
  // 4-byte hash: chains group by 4-byte prefix, so far fewer false
  // candidates than a 3-byte hash on this repetitive data. A match of
  // exactly length 3 is missed by the chain, but the seed (previous
  // position's match) still covers length-3 continuations.
  const h = (Math.imul((((data[i] * 257 + data[i + 1]) * 257 + data[i + 2]) * 257 + (i + 3 < N ? data[i + 3] : 0)), 2654435761) >>> 16) & 65535;
  let cand = head[h];
  head[h] = i;
  prev[i] = cand;
  let bestLen = 0, bestDist = 0;
  let chain = maxChain;
  const pareto = [];
  // Pareto list: keep (len, dist) pairs not dominated by another pair.
  const addPareto = (len, dist) => {
    const c = matchCost(len, dist, litCost, distCost);
    for (let k = 0; k < pareto.length; k++) {
      const p = pareto[k];
      if (p.len >= len && p.cost <= c) return; // dominated
      if (p.len <= len && p.cost >= c) { pareto.splice(k, 1); k--; }
    }
    pareto.push({ len, dist, cost: c });
  };
  // Longest match found so far by the seed / long table / row candidates
  // (used to probe later candidates: a match shorter than bestKnown at no
  // cheaper distance cannot win, so it is not extended).
  let bestKnown = 0, dist8 = 0;
  if (seedLen >= 3) {
    // Extend the seeded match (word-wise, as in the chain walk below).
    let len = seedLen;
    const src = i - seedDist;
    const lim4 = maxLen - 3;
    while (len < lim4) {
      const a = data[src + len] | (data[src + len + 1] << 8) | (data[src + len + 2] << 16) | (data[src + len + 3] << 24);
      const b = data[i + len] | (data[i + len + 1] << 8) | (data[i + len + 2] << 16) | (data[i + len + 3] << 24);
      if (a !== b) break;
      len += 4;
    }
    while (len < maxLen && data[src + len] === data[i + len]) len++;
    if (len >= 3) {
      // NOTE: the seed feeds the pareto list and the chain cap, but does
      // NOT set bestLen: letting it set bestLen would make the quick check
      // prune shorter-but-cheaper near matches the walk has not seen yet.
      addPareto(len, seedDist);
      bestKnown = len;
      // A long seed means only the nearest few candidates can beat it.
      if (len >= goodLen) chain = Math.min(chain, 64);
      else if (len >= 32) chain = Math.min(chain, 128);
      else if (len >= 16) chain = Math.min(chain, 512);
    }
  }
  // Long-match table: the most recent position with the same 8 bytes.
  // Dense 3/4-byte chains bury the valuable long matches (e.g. the same
  // column one row up) hundreds of entries deep; this finds them in O(1).
  if (i + 7 < N) {
    const w0 = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    const w1 = data[i + 4] | (data[i + 5] << 8) | (data[i + 6] << 16) | (data[i + 7] << 24);
    const h8 = (Math.imul(w0 ^ w1, 2654435761) >>> 14) & 262143;
    const c8 = head8[h8];
    head8[h8] = i;
    if (c8 >= 0 && i - c8 <= 32768) {
      // Verify the 8 bytes, then extend word-wise.
      const a0 = data[c8] | (data[c8 + 1] << 8) | (data[c8 + 2] << 16) | (data[c8 + 3] << 24);
      const a1 = data[c8 + 4] | (data[c8 + 5] << 8) | (data[c8 + 6] << 16) | (data[c8 + 7] << 24);
      if (a0 === w0 && a1 === w1) {
        dist8 = i - c8;
        if (dist8 !== seedDist) {
          // Probe: can this match beat the longest already known? A match
          // shorter than bestKnown at no cheaper distance cannot win.
          let probeOk = true;
          if (bestKnown >= maxLen) probeOk = dist8 < seedDist;
          else if (bestKnown >= 8 && dist8 >= seedDist) {
            if (data[c8 + bestKnown] !== data[i + bestKnown]) probeOk = false;
            else if (bestKnown + 1 < maxLen && data[c8 + bestKnown + 1] !== data[i + bestKnown + 1]) probeOk = false;
          }
          if (probeOk) {
            let len = 8;
            const lim4 = maxLen - 3;
            while (len < lim4) {
              const a = data[c8 + len] | (data[c8 + len + 1] << 8) | (data[c8 + len + 2] << 16) | (data[c8 + len + 3] << 24);
              const b = data[i + len] | (data[i + len + 1] << 8) | (data[i + len + 2] << 16) | (data[i + len + 3] << 24);
              if (a !== b) break;
              len += 4;
            }
            while (len < maxLen && data[c8 + len] === data[i + len]) len++;
            if (len >= 8) {
              addPareto(len, dist8);
              if (len > bestKnown) bestKnown = len;
              if (len >= goodLen) chain = Math.min(chain, 64);
              else if (len >= 32) chain = Math.min(chain, 128);
              else if (len >= 16) chain = Math.min(chain, 512);
            }
          }
        }
      }
    }
  }
  // Explicit previous-row candidates: in image data the same column in
  // the rows above is the most valuable match source, and dense chains
  // bury it hundreds of entries deep. Try rowLen, 2*rowLen, 3*rowLen
  // directly (bypassing the chain cap).
  if (rowLen > 0 && i + 3 < N) {
    for (let mult = 1; mult <= 3; mult++) {
      const d = rowLen * mult;
      if (d > i || d > 32768) break;
      // Already extended as the seed / long table (same distance).
      if (d === seedDist || d === dist8) continue;
      const src = i - d;
      const a0 = data[src] | (data[src + 1] << 8) | (data[src + 2] << 16) | (data[src + 3] << 24);
      const b0 = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
      if (a0 !== b0) continue;
      // Probe: can this row match beat the longest already known?
      if (bestKnown >= maxLen) { if (d >= seedDist) continue; }
      else if (bestKnown >= 4 && d >= seedDist) {
        if (data[src + bestKnown] !== data[i + bestKnown]) continue;
        if (bestKnown + 1 < maxLen && data[src + bestKnown + 1] !== data[i + bestKnown + 1]) continue;
      }
      let len = 4;
      const lim4 = maxLen - 3;
      while (len < lim4) {
        const a = data[src + len] | (data[src + len + 1] << 8) | (data[src + len + 2] << 16) | (data[src + len + 3] << 24);
        const b = data[i + len] | (data[i + len + 1] << 8) | (data[i + len + 2] << 16) | (data[i + len + 3] << 24);
        if (a !== b) break;
        len += 4;
      }
      while (len < maxLen && data[src + len] === data[i + len]) len++;
      if (len >= 4) {
        addPareto(len, d);
        if (len > bestKnown) bestKnown = len;
        if (len >= goodLen) chain = Math.min(chain, 64);
        else if (len >= 32) chain = Math.min(chain, 128);
        else if (len >= 16) chain = Math.min(chain, 512);
      }
    }
  }
  if (cand < 0) return pareto.length ? pareto : null;
  while (cand >= 0 && chain-- > 0) {
    const dist = i - cand;
    if (dist > 32768) break;
    // Quick check: candidate must be able to beat bestLen.
    if (bestLen > 0) {
      if (cand + bestLen >= N || data[cand + bestLen] !== data[i + bestLen]) { cand = prev[cand]; continue; }
      if (bestLen + 1 < maxLen && cand + bestLen + 1 < N && data[cand + bestLen + 1] !== data[i + bestLen + 1]) { cand = prev[cand]; continue; }
    }
    // Full match length from 0 (verifies the 3-byte hash prefix).
    // Compare 4 bytes at a time via unaligned 32-bit loads; same result,
    // much less per-byte loop overhead on the long matches this data has.
    let len = 0;
    const lim = Math.min(maxLen, N - cand);
    const lim4 = lim - 3;
    while (len < lim4) {
      const a = data[cand + len] | (data[cand + len + 1] << 8) | (data[cand + len + 2] << 16) | (data[cand + len + 3] << 24);
      const b = data[i + len] | (data[i + len + 1] << 8) | (data[i + len + 2] << 16) | (data[i + len + 3] << 24);
      if (a !== b) break;
      len += 4;
    }
    while (len < lim && data[cand + len] === data[i + len]) len++;
    if (len >= 3 && len > bestLen) {
      bestLen = len; bestDist = dist;
      addPareto(len, dist);
      if (len >= 258) break;
      if (len >= goodLen) chain >>= 2;
    }
    cand = prev[cand];
  }
  return pareto.length ? pareto : null;
}
// Optimal parse of `data` under the given Huffman costs.
// Returns { symbols: [{lit}|{len,dist}], litFreq, distFreq, costBits, matches }.
// `cached` (match lists from a previous parse of the same data) reuses them
// and only re-runs the DP under the new costs: match finding is the slow
// part, and the candidate matches barely change between iterations.
function optimalParse(data, opts, litCost, distCost, cached) {
  const N = data.length;
  let matches;
  if (cached) {
    matches = cached;
  } else {
    const head = new Int32Array(65536).fill(-1);
    const prev = new Int32Array(N).fill(-1);
    const head8 = new Int32Array(262144).fill(-1); // long-match table (8 bytes)
    matches = new Array(N).fill(null);
    // Seed each position with the previous position's longest match (len - 1,
    // same dist): the last pareto entry is the longest (lengths increase).
    let seedLen = 0, seedDist = 0;
    for (let i = 0; i + 2 < N; i++) {
      const m = findMatches(data, i, head, prev, head8, opts.maxChain, opts.goodLen, litCost, distCost, seedLen, seedDist, opts.rowLen);
      matches[i] = m;
      if (m) { const last = m[m.length - 1]; seedLen = last.len - 1; seedDist = last.dist; }
      else { seedLen = 0; seedDist = 0; }
    }
  }
  // Precompute match costs under the current tables: the DP's inner loop
  // then needs two lookups instead of a matchCost() call per transition.
  const lcCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lcCost[l] = litCost[LEN_CODE[l]] + LEN_EXTRA[l];
  const dcCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) { const dc = DIST_CODE[d]; dcCost[d] = distCost[dc] + DIST_EXTRA[dc]; }
  const cost = new Float64Array(N + 1).fill(Infinity);
  const prevPos = new Int32Array(N + 1);
  const symLen = new Int32Array(N + 1);
  const symDist = new Int32Array(N + 1);
  cost[0] = 0;
  for (let i = 0; i < N; i++) {
    const c0 = cost[i];
    if (c0 === Infinity) continue;
    // Literal.
    const lc = litCost[data[i]];
    if (c0 + lc < cost[i + 1]) {
      cost[i + 1] = c0 + lc; prevPos[i + 1] = i; symLen[i + 1] = 1; symDist[i + 1] = 0;
    }
    // Matches. Costs come from the precomputed tables, so cached matches
    // (priced under older tables) are scored under the current ones.
    const list = matches[i];
    if (list) {
      for (let k = 0; k < list.length; k++) {
        const m = list[k];
        const j = i + m.len;
        const nc = c0 + lcCost[m.len] + dcCost[m.dist];
        if (nc < cost[j]) {
          cost[j] = nc; prevPos[j] = i; symLen[j] = m.len; symDist[j] = m.dist;
        }
      }
    }
  }
  // Backtrack to the symbol sequence.
  const symbols = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  let p = N;
  while (p > 0) {
    const q = prevPos[p], len = symLen[p], dist = symDist[p];
    if (dist === 0) {
      const b = data[q];
      symbols.push({ lit: b });
      litFreq[b]++;
    } else {
      symbols.push({ len, dist });
      litFreq[LEN_CODE[len]]++;
      distFreq[DIST_CODE[dist]]++;
    }
    p = q;
  }
  symbols.reverse();
  litFreq[256]++; // end-of-block
  return { symbols, litFreq, distFreq, costBits: cost[N], matches };
}
// Huffman costs (bit lengths) for a frequency table; fixed tables when no freq.
function huffmanCosts(freq, maxBits, fixedLit, fixedDist) {
  if (!freq) {
    const lit = new Float64Array(288), dist = new Float64Array(32);
    for (let i = 0; i < 288; i++) lit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
    for (let i = 0; i < 32; i++) dist[i] = 5;
    return { lit, dist };
  }
  const litLens = buildLengths(freq.lit, 15);
  const distLens = buildLengths(freq.dist, 15);
  const lit = new Float64Array(288), dist = new Float64Array(32);
  for (let i = 0; i < 288; i++) lit[i] = litLens[i] || 0;
  for (let i = 0; i < 32; i++) dist[i] = distLens[i] || 0;
  // Unused symbols get a large cost so the DP avoids them (except 256).
  for (let i = 0; i < 288; i++) if (freq.lit[i] === 0 && i !== 256) lit[i] = 15;
  for (let i = 0; i < 32; i++) if (freq.dist[i] === 0) dist[i] = 15;
  return { lit, dist };
}

// ---- Encode a symbol sequence as one deflate block (fixed or dynamic) ----
// Writes into the shared bit writer `w` (blocks are bit-packed back to
// back, NOT byte-aligned between blocks; only the final block aligns).
function encodeBlock(symbols, litFreq, distFreq, isFinal, w) {
  // Fixed-Huffman cost estimate.
  const fixedLit = new Float64Array(288), fixedDist = new Float64Array(32);
  for (let i = 0; i < 288; i++) fixedLit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  for (let i = 0; i < 32; i++) fixedDist[i] = 5;
  let fixedBits = 3;
  for (const s of symbols) {
    if (s.lit !== undefined) fixedBits += fixedLit[s.lit];
    else {
      const lc = LEN_CODE[s.len], dc = DIST_CODE[s.dist];
      fixedBits += fixedLit[lc] + LEN_EXTRA[s.len] + fixedDist[dc] + DIST_EXTRA[dc];
    }
  }
  fixedBits += 7; // end of block
  // Dynamic Huffman.
  const litLens = buildLengths(litFreq, 15);
  const distLens = buildLengths(distFreq, 15);
  // Trim trailing zero lengths. hlit/hdist end as the HLIT/HDIST values:
  // HLIT = (#lit codes) - 257, HDIST = (#dist codes) - 1.
  let hlit = 29, hdist = 29;
  while (hlit > 0 && litLens[256 + hlit] === 0) hlit--;
  while (hdist > 0 && distLens[hdist] === 0) hdist--;
  // Code-length alphabet: RLE-encode litLens+distLens with symbols 0..18.
  const seq = [];
  for (let i = 0; i < 257 + hlit; i++) seq.push(litLens[i]);
  for (let i = 0; i < hdist + 1; i++) seq.push(distLens[i]);
  // RLE into (symbol, count) runs using 16/17/18.
  const runs = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let j = i;
    while (j < seq.length && seq[j] === v) j++;
    let run = j - i;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); runs.push([18, take]); run -= take; }
      if (run >= 3) { runs.push([17, run]); run = 0; }
      while (run > 0) { runs.push([0, 1]); run--; }
    } else {
      runs.push([v, 1]); run--;
      while (run >= 3) { const take = Math.min(run, 6); runs.push([16, take]); run -= take; }
      while (run > 0) { runs.push([v, 1]); run--; }
    }
    i = j;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of runs) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  // Order the code-length code per the fixed permutation.
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Estimate dynamic header + body bits.
  let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const [s] of runs) dynBits += clLens[s];
  for (const [s, c] of runs) {
    if (s === 16) dynBits += 2; else if (s === 17) dynBits += 3; else if (s === 18) dynBits += 7;
  }
  const litCodes = buildCodes(litLens), distCodes = buildCodes(distLens);
  let bodyBits = 0;
  for (const s of symbols) {
    if (s.lit !== undefined) bodyBits += litLens[s.lit];
    else {
      const lc = LEN_CODE[s.len], dc = DIST_CODE[s.dist];
      bodyBits += litLens[lc] + LEN_EXTRA[s.len] + distLens[dc] + DIST_EXTRA[dc];
    }
  }
  bodyBits += litLens[256];
  dynBits += bodyBits;
  // Pick the smaller block.
  const useFixed = fixedBits <= dynBits;
  w.put(isFinal ? 1 : 0, 1); // BFINAL
  if (useFixed) {
    w.put(1, 2); // BTYPE = 01 fixed
    const fixedLitLens = new Uint8Array(288);
    for (let k = 0; k < 288; k++) fixedLitLens[k] = k < 144 ? 8 : k < 256 ? 9 : k < 280 ? 7 : 8;
    const fixedLitCodes = buildCodes(fixedLitLens);
    const fixedDistLens = new Uint8Array(32).fill(5);
    const fixedDistCodes = buildCodes(fixedDistLens);
    for (const s of symbols) {
      if (s.lit !== undefined) w.putRev(fixedLitCodes[s.lit], fixedLitLens[s.lit]);
      else {
        const lc = LEN_CODE[s.len], dc = DIST_CODE[s.dist];
        w.putRev(fixedLitCodes[lc], fixedLitLens[lc]);
        if (LEN_EXTRA[s.len]) w.put(s.len - LEN_BASE[s.len], LEN_EXTRA[s.len]);
        w.putRev(fixedDistCodes[dc], 5);
        if (DIST_EXTRA[dc]) w.put(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    w.putRev(fixedLitCodes[256], 7);
    return;
  }
  w.put(2, 2); // BTYPE = 10 dynamic
  w.put(hlit, 5); w.put(hdist, 5); w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLens[CL_ORDER[k]], 3);
  const clCodes = buildCodes(clLens);
  for (const [s, c] of runs) {
    w.putRev(clCodes[s], clLens[s]);
    if (s === 16) w.put(c - 3, 2);
    else if (s === 17) w.put(c - 3, 3);
    else if (s === 18) w.put(c - 11, 7);
  }
  for (const s of symbols) {
    if (s.lit !== undefined) w.putRev(litCodes[s.lit], litLens[s.lit]);
    else {
      const lc = LEN_CODE[s.len], dc = DIST_CODE[s.dist];
      w.putRev(litCodes[lc], litLens[lc]);
      if (LEN_EXTRA[s.len]) w.put(s.len - LEN_BASE[s.len], LEN_EXTRA[s.len]);
      w.putRev(distCodes[dc], distLens[dc]);
      if (DIST_EXTRA[dc]) w.put(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.putRev(litCodes[256], litLens[256]);
}

// Full zlib stream for `data`: iterate optimal parse + Huffman refinement,
// then split the symbol sequence into blocks (each with its own Huffman
// tables, which adapt to local statistics) and encode each block.
function deflateZlib(data, opts) {
  let costs = huffmanCosts(null);
  let best = null;
  let cached = null;
  for (let it = 0; it < opts.iterations; it++) {
    const r = optimalParse(data, opts, costs.lit, costs.dist, cached);
    costs = huffmanCosts({ lit: r.litFreq, dist: r.distFreq });
    best = r;
    cached = r.matches;
  }
  // Split at symbol boundaries once a block holds ~blockBytes of input.
  const blockBytes = opts.blockBytes || 0;
  const ranges = [];
  if (blockBytes > 0) {
    let start = 0, bytes = 0;
    for (let k = 0; k < best.symbols.length; k++) {
      const s = best.symbols[k];
      bytes += s.lit !== undefined ? 1 : s.len;
      if (bytes >= blockBytes && k + 1 < best.symbols.length) {
        ranges.push([start, k + 1]);
        start = k + 1; bytes = 0;
      }
    }
    if (start < best.symbols.length) ranges.push([start, best.symbols.length]);
  } else {
    ranges.push([0, best.symbols.length]);
  }
  // One shared bit writer: blocks are bit-packed back to back, NOT
  // byte-aligned between blocks (only the final block aligns).
  const w = new BitWriter();
  for (let b = 0; b < ranges.length; b++) {
    const [s0, s1] = ranges[b];
    const slice = best.symbols.slice(s0, s1);
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(32);
    for (const s of slice) {
      if (s.lit !== undefined) litFreq[s.lit]++;
      else { litFreq[LEN_CODE[s.len]]++; distFreq[DIST_CODE[s.dist]]++; }
    }
    litFreq[256]++; // end-of-block
    encodeBlock(slice, litFreq, distFreq, b === ranges.length - 1, w);
  }
  const blkBytes = w.finish();
  const out = new Uint8Array(2 + blkBytes.length + 4);
  out[0] = 0x78; out[1] = 0x9c; // zlib header (deflate, 32K window)
  out.set(blkBytes, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---- PNG writer ----
function pngOf(width, height, form, idat) {
  const chunks = [];
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = form.colourType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  chunks.push(['IHDR', ihdr]);
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// ---- Driver: one run answers every instance in /input ----
// Work budget (deterministic, by work not by clock): the deflater's cost is
// set per image from its form, so the whole set fits the 60 s wall on 1 CPU.
// Small forms (palette/grey, 1 byte/px) get a long chain, one pass;
// big forms (RGB/RGBA, 3-4 bytes/px) get a short chain, two passes.
function compressImage(rgba, width, height) {
  const an = analyse(rgba, width, height);
  const form = buildForm(rgba, width, height, an);
  // Screen filter choices with zlib level 6 (fast, C) and keep the best.
  // 'brute' (per-row true-cost) is the strongest for palette/grey images.
  // 'minsum'/'pairs' never won screening on any practice instance, so they
  // are dropped (saves ~2 s of screening time at zero quality cost).
  const cands = [0, 4, 'brute'];
  let bestData = null, bestBytes = Infinity;
  for (const c of cands) {
    const d = filtered(form.samples, width, height, form.bpp, c);
    const z = deflateSync(d, { level: 6 });
    if (z.length < bestBytes) { bestBytes = z.length; bestData = d; }
  }
  const opts = form.bpp <= 1
    ? { iterations: 3, maxChain: 1024, goodLen: 64, rowLen: width * form.bpp + 1, blockBytes: 262144 }
    : { iterations: 3, maxChain: 512, goodLen: 64, rowLen: width * form.bpp + 1, blockBytes: 262144 };
  const stream = deflateZlib(bestData, opts);
  return pngOf(width, height, form, stream);
}

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I).sort();
  for (const id of ids) {
    const buf = readFileSync(join(I, id, 'image.png'));
    const { rgba, width, height } = decodePng(buf);
    const png = compressImage(rgba, width, height);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), png);
  }
}
main();
