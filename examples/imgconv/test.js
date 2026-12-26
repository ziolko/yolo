// Converter tests: node examples/imgconv/test.js
//
// The test images are created here. The reference is independent JS implementations
// (PNG through Node's zlib, QOI written separately) and, when available,
// the system program sips (macOS).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { convert } = require('./convert.js');

let failures = 0;
let checks = 0;
function expect(ok, label) {
  checks += 1;
  if (!ok) {
    failures += 1;
    console.log(`  FAIL: ${label}`);
  }
}

// --- test images: { width, height, data: Buffer RGBA } ---

function make(width, height, fn) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(fn(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

function random(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return (s >> 16) & 0xff;
  };
}

function images() {
  const noise = random(42);
  const few = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [20, 20, 20, 255]];
  const pick = random(7);
  return {
    'one pixel': make(1, 1, () => [12, 200, 99, 255]),
    'gradient 17x5': make(17, 5, (x, y) => [x * 15, y * 60, (x + y) * 11, 255]),
    'gradient with alpha': make(64, 48, (x, y) => [x * 4, y * 5, (x ^ y) * 4, (x * y) & 255]),
    'noise': make(50, 31, () => [noise(), noise(), noise(), 255]),
    'noise with alpha': make(33, 20, () => [noise(), noise(), noise(), noise()]),
    'solid': make(120, 70, () => [10, 20, 30, 255]),
    'few colors': make(40, 40, () => few[pick() & 3]),
    'stripes': make(200, 3, (x) => (x % 70 < 66 ? [1, 2, 3, 255] : [250, 251, 252, 255])),
  };
}

// --- PNG in JS ---

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// rows: array of Buffers (raw row bytes). filters: function y -> filter type.
function pngFromRows(width, height, depth, color, rows, step, filters, extra = [], options = {}) {
  const stride = rows[0].length;
  const raw = Buffer.alloc((stride + 1) * height);
  let above = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = filters(y);
    raw[y * (stride + 1)] = f;
    for (let i = 0; i < stride; i++) {
      const a = i >= step ? rows[y][i - step] : 0, b = above[i], c = i >= step ? above[i - step] : 0;
      const predicted = [0, a, b, (a + b) >> 1, paeth(a, b, c)][f];
      raw[y * (stride + 1) + 1 + i] = (rows[y][i] - predicted) & 0xff;
    }
    above = rows[y];
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = depth;
  head[9] = color;
  head[12] = options.interlace || 0;
  const packed = zlib.deflateSync(raw, options.zlib || {});
  // Data in several IDAT chunks, as in real files.
  const cut = Math.floor(packed.length / 3);
  const idat = cut > 0 ? [packed.subarray(0, cut), packed.subarray(cut)] : [packed];
  return Buffer.concat([SIGNATURE, chunk('IHDR', head), chunk('tEXt', Buffer.from('Comment\0test')), ...extra, ...idat.map((d) => chunk('IDAT', d)), chunk('IEND', Buffer.alloc(0))]);
}

// PNG variants of the same image together with the pixels we expect after reading.
function pngVariants(image) {
  const { width, height, data } = image;
  const px = (x, y) => data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4);
  const rowsOf = (bytesPerPixel, fn) => Array.from({ length: height }, (_, y) => {
    const row = Buffer.alloc(width * bytesPerPixel);
    for (let x = 0; x < width; x++) row.set(fn(px(x, y)), x * bytesPerPixel);
    return row;
  });
  const expectOf = (fn) => {
    const out = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) out.set(fn(data.subarray(i * 4, i * 4 + 4)), i * 4);
    return out;
  };
  const gray = (p) => (p[0] * 2 + p[1] * 5 + p[2]) >> 3;
  const out = [];
  const rotating = (y) => y % 5;
  for (const [name, filters] of [['alternating filters', rotating], ['no filter', () => 0], ['Paeth', () => 4]]) {
    out.push({ name: `RGBA 8, ${name}`, png: pngFromRows(width, height, 8, 6, rowsOf(4, (p) => p), 4, filters), pixels: data });
  }
  out.push({ name: 'RGB 8', png: pngFromRows(width, height, 8, 2, rowsOf(3, (p) => p.subarray(0, 3)), 3, rotating), pixels: expectOf((p) => [p[0], p[1], p[2], 255]) });
  out.push({ name: 'RGBA 16', png: pngFromRows(width, height, 16, 6, rowsOf(8, (p) => [p[0], 7, p[1], 9, p[2], 11, p[3], 13]), 8, rotating), pixels: data });
  out.push({ name: 'RGB 16', png: pngFromRows(width, height, 16, 2, rowsOf(6, (p) => [p[0], 1, p[1], 2, p[2], 3]), 6, rotating), pixels: expectOf((p) => [p[0], p[1], p[2], 255]) });
  out.push({ name: 'gray 8', png: pngFromRows(width, height, 8, 0, rowsOf(1, (p) => [gray(p)]), 1, rotating), pixels: expectOf((p) => [gray(p), gray(p), gray(p), 255]) });
  out.push({ name: 'gray 16', png: pngFromRows(width, height, 16, 0, rowsOf(2, (p) => [gray(p), 200]), 2, rotating), pixels: expectOf((p) => [gray(p), gray(p), gray(p), 255]) });
  out.push({ name: 'gray with alpha 8', png: pngFromRows(width, height, 8, 4, rowsOf(2, (p) => [gray(p), p[3]]), 2, rotating), pixels: expectOf((p) => [gray(p), gray(p), gray(p), p[3]]) });
  out.push({ name: 'RGBA 8, zlib level 0', png: pngFromRows(width, height, 8, 6, rowsOf(4, (p) => p), 4, rotating, [], { zlib: { level: 0 } }), pixels: data });
  out.push({ name: 'RGBA 8, fixed codes', png: pngFromRows(width, height, 8, 6, rowsOf(4, (p) => p), 4, rotating, [], { zlib: { strategy: zlib.constants.Z_FIXED } }), pixels: data });
  // Depths 1, 2, 4: gray and palette; samples packed from the most significant bit.
  for (const depth of [1, 2, 4, 8]) {
    const levels = 1 << depth;
    const packRow = (values) => {
      const row = Buffer.alloc(Math.ceil((width * depth) / 8));
      values.forEach((v, x) => {
        row[(x * depth) >> 3] |= v << (8 - depth - ((x * depth) & 7));
      });
      return row;
    };
    const index = (p) => (p[0] + p[1] * 3 + p[2] * 5 + p[3] * 7) % levels;
    const rows = Array.from({ length: height }, (_, y) => packRow(Array.from({ length: width }, (_, x) => index(px(x, y)))));
    if (depth < 8) {
      const scale = (v) => Math.floor((v * 255) / (levels - 1));
      out.push({ name: `gray ${depth}`, png: pngFromRows(width, height, depth, 0, rows, 1, rotating), pixels: expectOf((p) => [scale(index(p)), scale(index(p)), scale(index(p)), 255]) });
    }
    const colors = Array.from({ length: levels }, (_, i) => [(i * 37) & 255, (i * 91) & 255, (i * 53) & 255]);
    const alphas = Array.from({ length: Math.ceil(levels / 2) }, (_, i) => (i * 67) & 255);
    const extra = [chunk('PLTE', Buffer.from(colors.flat())), chunk('tRNS', Buffer.from(alphas))];
    out.push({ name: `palette ${depth} with tRNS`, png: pngFromRows(width, height, depth, 3, rows, 1, rotating, extra), pixels: expectOf((p) => [...colors[index(p)], index(p) < alphas.length ? alphas[index(p)] : 255]) });
  }
  return out;
}

// PNG reading in JS (only 8-bit RGB and RGBA: that is what the converter writes).
function readPng(buf) {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  let at = 8, head = null;
  const idat = [];
  while (at < buf.length) {
    const length = buf.readUInt32BE(at);
    const type = buf.subarray(at + 4, at + 8).toString('latin1');
    const body = buf.subarray(at + 8, at + 8 + length);
    if (crc32(buf.subarray(at + 4, at + 8 + length)) !== buf.readUInt32BE(at + 8 + length)) throw new Error(`bad CRC of chunk ${type}`);
    if (type === 'IHDR') head = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], color: body[9] };
    if (type === 'IDAT') idat.push(body);
    at += 12 + length;
  }
  if (head.depth !== 8 || (head.color !== 2 && head.color !== 6)) throw new Error(`unexpected PNG kind ${head.color}/${head.depth}`);
  const n = head.color === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = head.width * n;
  const data = Buffer.alloc(head.width * head.height * 4);
  let above = Buffer.alloc(stride);
  for (let y = 0; y < head.height; y++) {
    const f = raw[y * (stride + 1)];
    const row = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= n ? row[i - n] : 0, b = above[i], c = i >= n ? above[i - n] : 0;
      row[i] = (raw[y * (stride + 1) + 1 + i] + [0, a, b, (a + b) >> 1, paeth(a, b, c)][f]) & 0xff;
    }
    for (let x = 0; x < head.width; x++) {
      data.set([row[x * n], row[x * n + 1], row[x * n + 2], n === 4 ? row[x * n + 3] : 255], (y * head.width + x) * 4);
    }
    above = row;
  }
  return { width: head.width, height: head.height, data };
}

// --- QOI in JS, written separately from the version in the language ---

function qoiDecode(buf) {
  const width = buf.readUInt32BE(4), height = buf.readUInt32BE(8);
  const data = Buffer.alloc(width * height * 4);
  const seen = new Uint32Array(64);
  let r = 0, g = 0, b = 0, a = 255, at = 14, run = 0;
  for (let i = 0; i < width * height; i++) {
    if (run > 0) {
      run -= 1;
    } else {
      const tag = buf[at++];
      if (tag === 0xfe) { r = buf[at++]; g = buf[at++]; b = buf[at++]; }
      else if (tag === 0xff) { r = buf[at++]; g = buf[at++]; b = buf[at++]; a = buf[at++]; }
      else if (tag >> 6 === 0) { const v = seen[tag]; r = v >>> 24; g = (v >>> 16) & 255; b = (v >>> 8) & 255; a = v & 255; }
      else if (tag >> 6 === 1) { r = (r + ((tag >> 4) & 3) - 2) & 255; g = (g + ((tag >> 2) & 3) - 2) & 255; b = (b + (tag & 3) - 2) & 255; }
      else if (tag >> 6 === 2) { const s = buf[at++], dg = (tag & 63) - 32; r = (r + dg + (s >> 4) - 8) & 255; g = (g + dg) & 255; b = (b + dg + (s & 15) - 8) & 255; }
      else { run = tag & 63; }
      seen[(r * 3 + g * 5 + b * 7 + a * 11) % 64] = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    }
    data.set([r, g, b, a], i * 4);
  }
  const tail = buf.subarray(buf.length - 8);
  return { width, height, data, cleanEnd: at === buf.length - 8 && tail.equals(Buffer.from([0, 0, 0, 0, 0, 0, 0, 1])) };
}

// Encoder using only full pixels and runs: valid QOI, different from the converter's output.
function qoiEncodePlain(image) {
  const out = [...Buffer.from('qoif'), 0, 0, 0, 0, 0, 0, 0, 0, 4, 0];
  Buffer.from(out).writeUInt32BE(image.width, 4);
  const head = Buffer.from(out);
  head.writeUInt32BE(image.width, 4);
  head.writeUInt32BE(image.height, 8);
  const body = [];
  let prev = [0, 0, 0, 255], run = 0;
  for (let i = 0; i < image.width * image.height; i++) {
    const p = [...image.data.subarray(i * 4, i * 4 + 4)];
    if (p.every((v, k) => v === prev[k])) {
      run += 1;
      if (run === 62) { body.push(0xc0 | 61); run = 0; }
    } else {
      if (run > 0) { body.push(0xc0 | (run - 1)); run = 0; }
      body.push(0xff, ...p);
      prev = p;
    }
  }
  if (run > 0) body.push(0xc0 | (run - 1));
  return Buffer.concat([head, Buffer.from(body), Buffer.from([0, 0, 0, 0, 0, 0, 0, 1])]);
}

// --- helpers ---

function basePng(image) {
  const rows = Array.from({ length: image.height }, (_, y) => Buffer.from(image.data.subarray(y * image.width * 4, (y + 1) * image.width * 4)));
  return pngFromRows(image.width, image.height, 8, 6, rows, 4, (y) => y % 5);
}
const pixelsOf = (buf) => readPng(convert(buf, 'toPng'));
const same = (got, image) => got.width === image.width && got.height === image.height && got.data.equals(image.data);
const opaque = (image) => ({ ...image, data: Buffer.from(image.data.map((v, i) => (i % 4 === 3 ? 255 : v))) });
function fails(buf, name, pattern) {
  try {
    convert(buf, name);
    return false;
  } catch (e) {
    return pattern.test(e.message);
  }
}

// --- tests ---

const all = images();

console.log('PNG: reading variants written by zlib');
for (const [title, image] of Object.entries(all)) {
  for (const v of pngVariants(image)) {
    const got = pixelsOf(v.png);
    expect(same(got, { ...image, data: v.pixels }), `${title}, ${v.name}`);
  }
}

console.log('every format there and back');
for (const [title, image] of Object.entries(all)) {
  const png = basePng(image);
  for (const [name, lossless] of [['toPng', true], ['toQoi', true], ['toBmp', true], ['toPpm', false]]) {
    const other = convert(png, name);
    const want = lossless ? image : opaque(image);
    expect(same(pixelsOf(other), want), `${title}: PNG -> ${name} -> PNG`);
    // And on through the other formats: the result must not change anymore.
    for (const next of ['toQoi', 'toBmp', 'toPng']) {
      expect(same(pixelsOf(convert(other, next)), want), `${title}: PNG -> ${name} -> ${next} -> PNG`);
    }
  }
}

console.log('QOI: agreement with a separate implementation');
for (const [title, image] of Object.entries(all)) {
  const ours = convert(basePng(image), 'toQoi');
  const decoded = qoiDecode(ours);
  expect(same(decoded, image), `${title}: our QOI read in JS`);
  expect(decoded.cleanEnd, `${title}: QOI ends with the end marker`);
  expect(same(pixelsOf(qoiEncodePlain(image)), image), `${title}: QOI from JS read by us`);
  expect(convert(ours, 'toQoi').equals(ours), `${title}: QOI -> QOI gives the same bytes`);
}

console.log('PPM and BMP: known bytes');
{
  const ppm = Buffer.concat([Buffer.from('P6\n# comment\n3 2\n255\n'), Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30, 40, 50, 60, 70, 80, 90])]);
  const plain = Buffer.concat([Buffer.from('P6\n3 2\n255\n'), ppm.subarray(ppm.length - 18)]);
  expect(convert(ppm, 'toPpm').equals(plain), 'PPM with comment -> PPM');
  const bmp = convert(ppm, 'toBmp');
  expect(bmp.length === 54 + 2 * 12 && bmp.readUInt32LE(2) === bmp.length && bmp.readUInt16LE(28) === 24, 'BMP 24 bits: header and size');
  expect(bmp.subarray(54, 57).equals(Buffer.from([30, 20, 10])), 'BMP: the first data byte is the bottom-left pixel as BGR');
  expect(convert(bmp, 'toPpm').equals(plain), 'BMP -> PPM');
  const pgm = Buffer.concat([Buffer.from('P5 2 1 255\n'), Buffer.from([7, 200])]);
  expect(convert(pgm, 'toPpm').equals(Buffer.concat([Buffer.from('P6\n2 1\n255\n'), Buffer.from([7, 7, 7, 200, 200, 200])])), 'PGM -> PPM');
  // BMP 32 bits without masks and flipped vertically (negative height), 8 bits with a palette.
  const top = Buffer.alloc(54 + 8);
  top.write('BM');
  top.writeUInt32LE(54, 10);
  top.writeUInt32LE(40, 14);
  top.writeInt32LE(1, 18);
  top.writeInt32LE(-2, 22);
  top.writeUInt16LE(1, 26);
  top.writeUInt16LE(32, 28);
  top.set([3, 2, 1, 0, 6, 5, 4, 0], 54);
  expect(convert(top, 'toPpm').equals(Buffer.concat([Buffer.from('P6\n1 2\n255\n'), Buffer.from([1, 2, 3, 4, 5, 6])])), 'BMP 32 bits top-down -> PPM');
  const pal = Buffer.alloc(54 + 8 + 4);
  pal.write('BM');
  pal.writeUInt32LE(62, 10);
  pal.writeUInt32LE(40, 14);
  pal.writeInt32LE(2, 18);
  pal.writeInt32LE(1, 22);
  pal.writeUInt16LE(1, 26);
  pal.writeUInt16LE(8, 28);
  pal.writeUInt32LE(2, 46);
  pal.set([30, 20, 10, 0, 60, 50, 40, 0], 54);
  pal.set([1, 0, 0, 0], 62);
  expect(convert(pal, 'toPpm').equals(Buffer.concat([Buffer.from('P6\n2 1\n255\n'), Buffer.from([40, 50, 60, 10, 20, 30])])), 'BMP with palette -> PPM');
}

console.log('invalid files give a message, not a failure');
{
  const png = basePng(all['gradient with alpha']);
  expect(fails(Buffer.from('this is not an image'), 'toPng', /unknown file format/), 'unknown format');
  expect(fails(png.subarray(0, png.length - 30), 'toPng', /end of data|truncated/), 'truncated PNG');
  const flipped = Buffer.from(png);
  flipped[60] ^= 0x40;
  expect(fails(flipped, 'toPng', /checksum/), 'PNG with a changed byte');
  const rows = [Buffer.alloc(4)];
  expect(convert(pngFromRows(1, 1, 8, 6, rows, 4, () => 0, [], { interlace: 1 }), 'toPpm').equals(Buffer.concat([Buffer.from('P6\n1 1\n255\n'), Buffer.from([0, 0, 0])])), 'interlaced PNG is read (std/image)');
  const qoi = convert(png, 'toQoi');
  expect(fails(qoi.subarray(0, 40), 'toPng', /end of data/), 'truncated QOI');
  const bmp = convert(png, 'toBmp');
  expect(fails(bmp.subarray(0, 200), 'toPng', /not enough pixel data/), 'truncated BMP');
  expect(fails(Buffer.from('P6\n1000 1000\n255\n'), 'toPng', /not enough pixel data/), 'truncated PPM');
  const huge = Buffer.from(qoi);
  huge.writeUInt32BE(0x7fffffff, 4);
  expect(fails(huge, 'toPng', /too large/), 'QOI with a huge size in the header');
}

console.log('sips (macOS): files from and for an external program');
{
  let hasSips = true;
  try {
    execFileSync('sips', ['--version'], { stdio: 'ignore' });
  } catch (e) {
    hasSips = false;
    console.log('  skipped: no sips program');
  }
  if (hasSips) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgconv-'));
    const sips = (format, from, to) => execFileSync('sips', ['-s', 'format', format, from, '--out', to], { stdio: 'ignore' });
    for (const title of ['gradient 17x5', 'noise', 'few colors', 'gradient with alpha']) {
      const image = all[title];
      const stem = path.join(dir, title.replace(/ /g, '_'));
      // sips reads our PNG and writes it its own way; we read the result back.
      fs.writeFileSync(`${stem}.png`, convert(basePng(image), 'toPng'));
      sips('png', `${stem}.png`, `${stem}.sips.png`);
      expect(same(pixelsOf(fs.readFileSync(`${stem}.sips.png`)), image), `${title}: our PNG -> sips -> PNG`);
      if (image.data.every((v, i) => i % 4 !== 3 || v === 255)) {
        sips('bmp', `${stem}.png`, `${stem}.sips.bmp`);
        expect(same(pixelsOf(fs.readFileSync(`${stem}.sips.bmp`)), image), `${title}: our PNG -> sips -> BMP`);
        fs.writeFileSync(`${stem}.bmp`, convert(basePng(image), 'toBmp'));
        sips('png', `${stem}.bmp`, `${stem}.frombmp.png`);
        expect(same(pixelsOf(fs.readFileSync(`${stem}.frombmp.png`)), image), `${title}: our BMP -> sips -> PNG`);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? `ok: ${checks} checks` : `FAILURES: ${failures} of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
