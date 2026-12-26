#!/usr/bin/env node
// Writes std/compress/dictionary.yolo: the static dictionary of Brotli (RFC 7932,
// Appendix A) as one string constant of hexadecimal digits, two a byte, so that it
// lies in the program's data and nothing is built when a program starts.
//
//   node tools/brotli-dictionary.js            fetch dictionary.bin from google/brotli
//   node tools/brotli-dictionary.js FILE       or read it from a file
//
// The bytes are checked against the size and SHA-256 that RFC 7932 gives.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const source = 'https://raw.githubusercontent.com/google/brotli/master/c/common/dictionary.bin';
const size = 122784;
const sha256 = '20e42eb1b511c21806d4d227d07e5dd06877d8ce7b3a817f378f313653f35c70';
const outFile = path.join(__dirname, '..', 'std', 'compress', 'dictionary.yolo');

async function load() {
  if (process.argv[2]) return fs.readFileSync(process.argv[2]);
  const response = await fetch(source);
  if (!response.ok) throw new Error(`${source}: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function main() {
  const bytes = await load();
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== size || digest !== sha256) {
    throw new Error(`not the Brotli dictionary: ${bytes.length} bytes, SHA-256 ${digest}`);
  }
  const text = [
    '// The static dictionary of Brotli (RFC 7932, Appendix A): 122,784 bytes of words,',
    '// grouped by length, as hexadecimal digits, two a byte, in one string, so that it is',
    '// a constant in the program\'s data. SHA-256 of the bytes:',
    `// ${sha256}.`,
    '// Written by tools/brotli-dictionary.js from c/common/dictionary.bin of',
    '// github.com/google/brotli. Do not edit by hand.',
    '',
    `pub let dictionaryHex: String = "${bytes.toString('hex')}"`,
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, text);
  console.log(`wrote ${path.relative(process.cwd(), outFile)} (${bytes.length} bytes of dictionary)`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
