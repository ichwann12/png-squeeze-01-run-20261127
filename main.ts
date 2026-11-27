// png-squeeze-01: losslessly re-encode 1280x720 RGBA screenshots into the smallest PNG.
//
// Strategy, per instance:
//   1. Decode the stored PNG (colour type 6, unfiltered rows) to raw RGBA.
//   2. Analyse the pixels: palette (colour type 3 + PLTE + tRNS) when at most 256 unique
//      colours; grey (0) or grey+alpha (4) when R=G=B everywhere; RGB (2) when opaque;
//      RGBA (6) otherwise. A single fully-transparent value can be keyed with tRNS
//      instead of an alpha channel (types 0/2).
//   3. Filter choice per row: all five PNG filters are computed for every row, and
//      several whole-image strategies are built from them in one pass -- the four fixed
//      filters, the minimum-signed-sum adaptive choice, the fewest-distinct-pairs
//      adaptive choice, and a per-row brute-force choice (each trial row compressed by
//      zlib level 4 against the 32 KiB written before it). Every candidate is screened
//      by one zlib deflate at level 6; the winner is written at level 9, memLevel 9.
//   4. Only IHDR / PLTE / tRNS / IDAT / IEND chunks, bit depth 8, non-interlaced,
//      CRC-32 implemented here. One zlib stream per instance.
//
// Deterministic: no clock, no randomness, no environment reads as a source of
// variation. The work budgeted per instance is fixed, so two runs write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? process.env.MAKEFUN_BOT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG writing

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading

function decodeStoredPng(bytes: Uint8Array): Uint8Array {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat: Uint8Array[] = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error('unexpected IHDR');
      colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (width !== WIDTH || height !== HEIGHT || colourType !== 6) throw new Error('unexpected image');
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = WIDTH * 4;
  if (raw.length !== HEIGHT * (stride + 1)) throw new Error('unexpected IDAT length');
  // Unfilter in place, row by row.
  const rgba = new Uint8Array(HEIGHT * stride);
  for (let y = 0; y < HEIGHT; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  return rgba;
}

// ---------------------------------------------------------------- Filters

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- Analysis

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) ?? 0 };
  });
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS instead of an alpha channel. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): PaletteForm {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) ?? 0;
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- Filter search

const BRUTE_CONTEXT = 32768;
const FIXED_TYPES = [0, 1, 2, 4];

/**
 * Build every filter strategy's filtered data for one form in a single pass over
 * the rows, then screen each by one level-9 deflate and re-weigh the three best
 * at level 6 and at level 9 with Z_FILTERED -- zlib's level 9 does not dominate
 * level 6, and the filtered strategy can win big on photographic rows -- keeping
 * the smallest stream. `brute` adds the per-row brute-force choice (each trial
 * row deflated at level 4 against the 32 KiB written before it).
 */
function bestFiltered(samples: Uint8Array, bpp: number, brute: boolean): { data: Uint8Array; zlib: Uint8Array } {
  const stride = WIDTH * bpp;
  const rowLen = stride + 1;
  const size = HEIGHT * rowLen;
  const fixed: Uint8Array[] = FIXED_TYPES.map(() => new Uint8Array(size));
  const msd = new Uint8Array(size);
  const pairs = new Uint8Array(size);
  const bruteData = brute ? new Uint8Array(size) : null;
  const trial: Uint8Array[] = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trialRow = new Uint8Array(rowLen);
  const seen = new Uint32Array(65536);
  let stamp = 0;

  for (let y = 0; y < HEIGHT; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    let bestMsd = Infinity;
    let msdType = 0;
    let bestPairs = Infinity;
    let pairsType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < bestMsd) {
        bestMsd = s;
        msdType = t;
      }
      const p = pairsOf(trial[t], seen, ++stamp);
      if (p < bestPairs) {
        bestPairs = p;
        pairsType = t;
      }
    }
    for (let k = 0; k < FIXED_TYPES.length; k++) {
      const t = FIXED_TYPES[k];
      fixed[k][at] = t;
      fixed[k].set(trial[t], at + 1);
    }
    msd[at] = msdType;
    msd.set(trial[msdType], at + 1);
    pairs[at] = pairsType;
    pairs.set(trial[pairsType], at + 1);
    if (bruteData !== null) {
      let bestLen = Infinity;
      let bruteType = 0;
      const before = bruteData.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < 5; t++) {
        trialRow[0] = t;
        trialRow.set(trial[t], 1);
        const len = deflateSync(
          trialRow,
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before },
        ).length;
        if (len < bestLen) {
          bestLen = len;
          bruteType = t;
        }
      }
      bruteData[at] = bruteType;
      bruteData.set(trial[bruteType], at + 1);
    }
  }

  const candidates: Uint8Array[] = [...fixed, msd, pairs];
  if (bruteData !== null) candidates.push(bruteData);
  // Stage 1: rank every candidate at level 9, memLevel 9, the default strategy.
  const ranked: { data: Uint8Array; zlib: Uint8Array }[] = [];
  for (const data of candidates) {
    const zlib = deflateSync(data, { level: 9, memLevel: 9, chunkSize: 65536 });
    ranked.push({ data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length) });
  }
  ranked.sort((a, b) => a.zlib.length - b.zlib.length);
  // Stage 2: zlib's level 9 does not dominate level 6, and the filtered strategy
  // can win big on photographic rows, so re-weigh the three best candidates at
  // level 6 and at level 9 with Z_FILTERED, and keep the smallest stream overall.
  let best = ranked[0];
  for (let k = 0; k < Math.min(3, ranked.length); k++) {
    for (const opts of [
      { level: 6, memLevel: 8, chunkSize: 65536 },
      { level: 9, memLevel: 9, chunkSize: 65536, strategy: constants.Z_FILTERED },
    ]) {
      const zlib = deflateSync(ranked[k].data, opts);
      if (zlib.length < best.zlib.length) best = { data: ranked[k].data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length) };
    }
  }
  return best;
}

// ---------------------------------------------------------------- Per-instance encode

function encode(rgba: Uint8Array): Uint8Array {
  const { opaque, grey, colours } = analyse(rgba);
  let best: { file: Uint8Array; bytes: number } | null = null;

  const consider = (colourType: number, samples: Uint8Array, bpp: number, plte: Uint8Array | null, trns: Uint8Array | null, brute: boolean): void => {
    const { zlib } = bestFiltered(samples, bpp, brute);
    const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(WIDTH, HEIGHT, colourType)]];
    if (plte !== null) chunks.push(['PLTE', plte]);
    if (trns !== null) chunks.push(['tRNS', trns]);
    chunks.push(['IDAT', zlib]);
    chunks.push(['IEND', new Uint8Array(0)]);
    const file = pngOf(chunks);
    if (best === null || file.length < best.bytes) best = { file, bytes: file.length };
  };

  if (colours !== null) {
    // Palette by count: unfiltered + minimum-sum. Palette by luminance: also brute force.
    const byCount = paletteForm(rgba, colours, 'count');
    consider(3, byCount.indices, 1, byCount.plte, byCount.trns, false);
    const byLum = paletteForm(rgba, colours, 'luminance');
    consider(3, byLum.indices, 1, byLum.plte, byLum.trns, true);
    if (!grey) return (best as { file: Uint8Array }).file;
  }

  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  consider(ct, samplesOf(rgba, ct), bpp, null, trns, true);
  return (best as { file: Uint8Array }).file;
}

// ---------------------------------------------------------------- Main

for (const id of readdirSync(INPUT_DIR).sort()) {
  const rgba = decodeStoredPng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const file = encode(rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), file);
}
