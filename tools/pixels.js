// The pixels of a PNG file std/image wrote, for the tests that look at pictures.
'use strict';
const fs = require('fs');
const zlib = require('zlib');

// A PNG file's pixels: 8-bit RGB or RGBA (its alpha left out) without interlacing,
// as std/image writes it.
function pixelsOf(file) {
  const data = fs.readFileSync(file);
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const parts = [];
  for (let at = 8; at < data.length;) {
    const size = data.readUInt32BE(at);
    if (data.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(data.subarray(at + 8, at + 8 + size));
    at += size + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const size = data[25] === 6 ? 4 : 3;
  const row = width * size;
  const out = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const to = y * row + i;
      const left = i >= size ? out[to - size] : 0;
      const up = y > 0 ? out[to - row] : 0;
      const corner = i >= size && y > 0 ? out[to - row - size] : 0;
      const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      out[to] = raw[y * (row + 1) + 1 + i] + (filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth);
    }
  }
  const at = (x, y) => out.readUIntBE(y * row + x * size, 3).toString(16).padStart(6, '0');
  return { width, height, at };
}

module.exports = { pixelsOf };
