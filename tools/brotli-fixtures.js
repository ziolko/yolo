#!/usr/bin/env node
// Writes the Brotli test inputs of tests/unit/library/brotli.yolo into
// tests/fixtures/compress/brotli:
//
// - text.bin: English text and code, lines in other scripts, pseudo-random bytes and a
//   wave of signed bytes; text-qQ-wW.br: it compressed by Node's zlib at quality Q
//   and window W (all qualities, several windows).
// - random-q5.br: pseudo-random bytes the encoder keeps as uncompressed meta-blocks;
//   numbers-q11.br: 32-bit numbers, read in the signed context mode and with
//   distance postfix bits (the test makes the same bytes).
// - crafted.br: a stream this script writes itself, with metadata, an uncompressed
//   meta-block and, in a compressed one, a dictionary word under each of the 121
//   transforms at every word length. Node decodes it into crafted.out, so the stream
//   is checked by the reference decoder.
// - *.compressed: small streams of the test data of github.com/google/brotli; the
//   test prints the size and CRC-32 of what they give.
//
//   node tools/brotli-fixtures.js            also fetch the google/brotli streams
//   node tools/brotli-fixtures.js --local    only the ones made here
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'tests', 'fixtures', 'compress', 'brotli');

// The pseudo-random bytes of the test: a linear congruential generator.
function randomBytes(count, seed) {
  const out = Buffer.alloc(count);
  let x = BigInt(seed);
  for (let i = 0; i < count; i++) {
    x = (x * 1103515245n + 12345n) % 2147483648n;
    out[i] = Number((x >> 16n) & 255n);
  }
  return out;
}

function sampleText() {
  // The fixtures kept in tests/fixtures were made from an earlier text.
  const spec = fs.readFileSync(path.join(root, 'spec', 'GUIDE.md')).subarray(0, 9000);
  const lines = [
    'Zażółć gęślą jaźń: pchnąć w tę łódź jeża lub ośm skrzyń fig.',
    'いろはにほへと ちりぬるを わかよたれそ つねならむ',
    'Съешь же ещё этих мягких французских булок, да выпей чаю.',
    'The quick brown fox jumps over the lazy dog. THE QUICK BROWN FOX!',
  ];
  const other = [];
  for (let i = 0; i < 24; i++) other.push(`${i}: ${lines[i % lines.length]}\n`);
  const wave = Buffer.alloc(2000);
  for (let i = 0; i < wave.length; i++) wave[i] = Math.round(100 * Math.sin(i / 7)) & 255;
  return Buffer.concat([spec, Buffer.from(other.join('')), randomBytes(1000, 7), wave, spec.subarray(0, 2000)]);
}

// 4000 numbers as 32-bit little-endian integers: the encoder reads them with the
// signed context mode and distance codes with postfix bits.
function numbers() {
  const out = Buffer.alloc(16000);
  for (let i = 0; i < 4000; i++) out.writeInt32LE(i * 37 + ((i * i) % 1009) - 500, i * 4);
  return out;
}

function brotli(data, quality, window) {
  const { constants } = zlib;
  return zlib.brotliCompressSync(data, {
    params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: window, [constants.BROTLI_PARAM_SIZE_HINT]: data.length },
  });
}

// --- A small encoder for crafted.br ---

class Bits {
  constructor() { this.bits = []; }
  write(value, count) { for (let i = 0; i < count; i++) this.bits.push(Math.floor(value / 2 ** i) % 2); }
  align() { while (this.bits.length % 8) this.bits.push(0); }
  bytes(data) { this.align(); for (const b of data) this.write(b, 8); }
  done() {
    this.align();
    const out = Buffer.alloc(this.bits.length / 8);
    for (let i = 0; i < this.bits.length; i++) out[i >> 3] |= this.bits[i] << (i & 7);
    return out;
  }
}

// Canonical codes for code lengths, first bit highest.
function canonical(lengths) {
  const order = lengths.map((n, s) => [n, s]).filter(([n]) => n > 0).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const codes = new Map();
  let code = 0;
  let length = order.length ? order[0][0] : 0;
  for (const [n, s] of order) {
    code <<= n - length;
    length = n;
    codes.set(s, [code, n]);
    code++;
  }
  return codes;
}

function writeSymbol(bits, codes, symbol) {
  const [code, n] = codes.get(symbol);
  for (let i = n - 1; i >= 0; i--) bits.write((code >> i) & 1, 1);
}

// A complete code over the symbols: the first ones one bit shorter than the rest. A
// single symbol gets length 1, which a decoder reads as a code of no bits.
function balanced(symbols, size) {
  const lengths = new Array(size).fill(0);
  if (symbols.length === 1) {
    lengths[symbols[0]] = 1;
    return lengths;
  }
  let k = 0;
  while (2 ** k < symbols.length) k++;
  const shorter = 2 ** k - symbols.length;
  symbols.forEach((s, i) => { lengths[s] = i < shorter ? k - 1 : k; });
  return lengths;
}

const lengthCodeOrder = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const lengthCodeWritten = [[0, 2], [7, 4], [3, 3], [2, 2], [1, 2], [15, 4]];

// Writes a prefix code for the symbols used; gives the codes to write them with.
function writeCode(bits, used, size) {
  const symbols = [...new Set(used)].sort((a, b) => a - b);
  let width = 0;
  while (2 ** width < size) width++;
  if (symbols.length <= 4) {
    bits.write(1, 2);
    bits.write(symbols.length - 1, 2);
    for (const s of symbols) bits.write(s, width);
    if (symbols.length === 4) bits.write(0, 1);
    const shape = [[0], [1, 1], [1, 2, 2], [2, 2, 2, 2]][symbols.length - 1];
    const lengths = new Array(size).fill(0);
    symbols.forEach((s, i) => { lengths[s] = shape[i]; });
    return symbols.length === 1 ? new Map([[symbols[0], [0, 0]]]) : canonical(lengths);
  }
  const lengths = balanced(symbols, size);
  const written = lengths.slice(0, symbols[symbols.length - 1] + 1);
  const values = [...new Set(written)].sort((a, b) => a - b);
  const valueLengths = balanced(values, 18);
  bits.write(0, 2);
  let space = 32;
  for (const s of lengthCodeOrder) {
    if (space <= 0) break;
    const n = valueLengths[s];
    bits.write(...lengthCodeWritten[n]);
    if (n) space -= 32 >> n;
  }
  const valueCodes = values.length === 1 ? new Map([[values[0], [0, 0]]]) : canonical(valueLengths);
  for (const n of written) writeSymbol(bits, valueCodes, n);
  return canonical(lengths);
}

const wordBits = [0, 0, 0, 0, 10, 10, 11, 11, 10, 10, 10, 10, 10, 9, 9, 8, 7, 7, 8, 7, 7, 6, 6, 5, 5];
const copyBase = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 18, 22, 30, 38, 54];
const copyExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4];
// For each transform: prefix length, kind (0 as it is, 1-9 omit last, 10-11 upper
// case, 12-20 omit first) and suffix length, as RFC 7932 Appendix B lists them.
const affixLengths = [1, 2, 8, 4, 2, 1, 5, 4, 1, 4, 2, 1, 2, 1, 5, 3, 6, 1, 6, 6, 4, 1, 6, 4, 4, 4, 4, 2, 1, 3, 2, 4, 3, 1, 2, 5, 7, 5, 3, 3, 4, 4, 5, 4, 4, 2, 4, 5, 2, 0];
const transforms = [
  490049, 490000, 0, 491249, 491000, 490047, 49, 40000, 490003, 491049, 490006, 491349, 490149,
  10000, 490001, 1000, 490007, 490009, 480000, 490008, 490005, 490010, 490011, 490349, 490013,
  490014, 491449, 490249, 490015, 490016, 1049, 490012, 50049, 1, 491549, 490018, 490017, 490019,
  490020, 491649, 491749, 470049, 490449, 490022, 491149, 490023, 490024, 490025, 490749, 490126,
  490027, 490028, 12, 490029, 492049, 491849, 490649, 490021, 491001, 490849, 490031, 490032,
  470003, 490549, 490949, 1001, 491008, 50021, 491100, 491010, 490030, 5, 350049, 470002, 491017,
  490036, 490033, 50000, 491021, 491005, 490037, 30, 490038, 1100, 490039, 1149, 490034, 491108,
  491012, 21, 490040, 1012, 490041, 490042, 491117, 490043, 1005, 491110, 34, 491033, 490044,
  491105, 450049, 33, 491030, 491130, 490046, 491101, 491034, 1033, 1130, 1101, 491133, 491121,
  491112, 1105, 491134, 1112, 1030, 1134, 1034,
];

function transformedLength(transform, length) {
  const packed = transforms[transform];
  const kind = Math.floor(packed / 100) % 100;
  const kept = kind <= 9 ? length - kind : kind >= 12 ? length - (kind - 11) : length;
  return affixLengths[Math.floor(packed / 10000)] + Math.max(0, kept) + affixLengths[packed % 100];
}

// Commands of one compressed meta-block: dictionary words only, starting at output
// position start, in a window of the given size.
function wordCommands(start, window) {
  const commands = [];
  let pos = start;
  for (let t = 0; t < 121; t++) {
    for (let length = 4; length <= 24; length++) {
      const index = (t * 37 + length * 101) % 2 ** wordBits[length];
      const distance = Math.min(pos, window) + 1 + index + t * 2 ** wordBits[length];
      let copy = 0;
      while (copyBase[copy + 1] <= length) copy++;
      const dist = distance + 3;
      const extraBits = Math.floor(Math.log2(dist)) - 1;
      const high = Math.floor(dist / 2 ** extraBits) % 2;
      commands.push({
        symbol: (copy < 8 ? 128 : 192) + (copy & 7), copyExtra: [length - copyBase[copy], copyExtra[copy]],
        distance: 16 + 2 * (extraBits - 1) + high, distanceExtra: [dist - (2 + high) * 2 ** extraBits, extraBits],
      });
      pos += transformedLength(t, length);
    }
  }
  return { commands, length: pos - start };
}

function metaLength(bits, length) {
  let nibbles = 4;
  while (2 ** (4 * nibbles) < length) nibbles++;
  bits.write(nibbles - 4, 2);
  bits.write(length - 1, 4 * nibbles);
}

function crafted() {
  const bits = new Bits();
  const windowBits = 22;
  bits.write(1, 1);
  bits.write(windowBits - 17, 3);
  // Metadata of 5 bytes.
  bits.write(0, 1);
  bits.write(3, 2);
  bits.write(0, 1);
  bits.write(1, 2);
  bits.write(4, 8);
  bits.bytes(Buffer.from('notes'));
  // An uncompressed meta-block.
  const plain = Buffer.from('Stored as it is. ');
  bits.write(0, 1);
  metaLength(bits, plain.length);
  bits.write(1, 1);
  bits.bytes(plain);
  // A compressed meta-block of dictionary words.
  const { commands, length } = wordCommands(plain.length, 2 ** windowBits - 16);
  bits.write(0, 1);
  metaLength(bits, length);
  bits.write(0, 1);
  bits.write(0, 3);                                   // one block type of each category
  bits.write(0, 6);                                   // NPOSTFIX, NDIRECT
  bits.write(2, 2);                                   // context mode
  bits.write(0, 2);                                   // one literal code, one distance code
  writeCode(bits, [97], 256);
  const inserts = writeCode(bits, commands.map(c => c.symbol), 704);
  const distances = writeCode(bits, commands.map(c => c.distance), 64);
  for (const c of commands) {
    writeSymbol(bits, inserts, c.symbol);
    bits.write(...c.copyExtra);
    writeSymbol(bits, distances, c.distance);
    bits.write(...c.distanceExtra);
  }
  bits.write(1, 1);                                   // the last meta-block, empty
  bits.write(1, 1);
  return bits.done();
}

async function fetchReference() {
  const names = ['empty', 'x', '10x10y', '64x', 'ukkonooa', 'quickfox', 'quickfox_repeated', 'zeros', 'backward65536'];
  for (const name of names) {
    const file = `${name}.compressed`;
    const response = await fetch(`https://raw.githubusercontent.com/google/brotli/master/tests/testdata/${file}`);
    if (!response.ok) throw new Error(`${file}: ${response.status}`);
    fs.writeFileSync(path.join(dir, file), Buffer.from(await response.arrayBuffer()));
  }
}

async function main() {
  fs.mkdirSync(dir, { recursive: true });
  const text = sampleText();
  fs.writeFileSync(path.join(dir, 'text.bin'), text);
  const settings = [];
  for (let q = 0; q <= 11; q++) settings.push([q, 22]);
  settings.push([5, 10], [11, 10], [11, 12], [9, 14]);
  for (const [q, w] of settings) fs.writeFileSync(path.join(dir, `text-q${q}-w${w}.br`), brotli(text, q, w));
  fs.writeFileSync(path.join(dir, 'random-q5.br'), brotli(randomBytes(6000, 1), 5, 16));
  fs.writeFileSync(path.join(dir, 'numbers-q11.br'), brotli(numbers(), 11, 22));
  const stream = crafted();
  fs.writeFileSync(path.join(dir, 'crafted.br'), stream);
  fs.writeFileSync(path.join(dir, 'crafted.out'), zlib.brotliDecompressSync(stream));
  if (!process.argv.includes('--local')) await fetchReference();
  for (const name of fs.readdirSync(dir).sort()) {
    const data = fs.readFileSync(path.join(dir, name));
    const plain = name.endsWith('.br') || name.endsWith('.compressed') ? zlib.brotliDecompressSync(data) : data;
    console.log(`${name}: ${data.length} bytes, gives ${plain.length} bytes, crc ${zlib.crc32(plain).toString(16).padStart(8, '0')}`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
