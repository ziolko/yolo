#!/usr/bin/env node
// Writes std/audio/mp3tables.yolo: the constant tables of the MP3 decoder in
// std/audio/mp3.yolo, taken from minimp3 (https://github.com/lieff/minimp3, public
// domain under CC0), whose design the decoder follows: scale factor bands, Huffman
// codebooks in minimp3's packed form, the x^(4/3) table, and the windows and
// twiddles of the transforms. Tables are flattened; a row's length is said where it
// matters.
//   node tools/mp3-tables.js PATH/TO/minimp3.h
'use strict';
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(process.argv[2], 'utf8');

// [name in minimp3, name here, Int or Float]
const tables = [
  ['g_scf_long', 'scfLong', 'Int'], ['g_scf_short', 'scfShort', 'Int'], ['g_scf_mixed', 'scfMixed', 'Int'],
  ['g_scf_partitions', 'scfPartitions', 'Int'], ['g_scfc_decode', 'scfcDecode', 'Int'], ['g_mod', 'scfMod', 'Int'],
  ['g_preamp', 'preamp', 'Int'], ['g_expfrac', 'expFrac', 'Float'], ['g_pow43', 'pow43', 'Float'],
  ['tabs', 'huffTabs', 'Int'], ['tab32', 'huffTab32', 'Int'], ['tab33', 'huffTab33', 'Int'],
  ['tabindex', 'huffIndex', 'Int'], ['g_linbits', 'linbits', 'Int'], ['g_pan', 'pan', 'Float'],
  ['g_aa', 'antialias', 'Float'], ['g_twid9', 'twid9', 'Float'], ['g_twid3', 'twid3', 'Float'],
  ['g_mdct_window', 'mdctWindow', 'Float'], ['g_sec', 'dctSec', 'Float'], ['g_win', 'synthWindow', 'Float'],
];

// A table's numbers in order; the rows of a two-dimensional table padded with zeros to
// their declared length, as C pads them.
function numbersOf(name) {
  const decl = new RegExp(`\\b${name}\\s*((?:\\[[^\\]]*\\])+)\\s*=\\s*\\{`).exec(source);
  if (!decl) throw new Error(`no table ${name}`);
  const dims = [...decl[1].matchAll(/\[([^\]]*)\]/g)].map(m => m[1]);
  const open = source.indexOf('{', decl.index);
  const close = source.indexOf('};', open);
  const body = source.slice(open + 1, close);
  const split = (text) => text.split(',').map(s => s.trim()).filter(s => s !== '');
  if (dims.length < 2) return split(body.replace(/[{}]/g, ' '));
  const width = Number(dims[dims.length - 1]);
  return [...body.matchAll(/\{([^{}]*)\}/g)].flatMap(m => {
    const row = split(m[1]);
    while (row.length < width) row.push('0');
    return row;
  });
}

const asFloat = (s) => {
  const n = s.replace(/f$/, '');
  return /[.eE]/.test(n) ? n.replace(/^(-?)\./, '$10.') : `${n}.0`;
};

let out = `// The constant tables of std/audio/mp3.yolo, written by tools/mp3-tables.js from minimp3
// (https://github.com/lieff/minimp3, public domain under CC0). Do not edit by hand.
`;
for (const [from, to, type] of tables) {
  const values = numbersOf(from).map(v => (type === 'Float' ? asFloat(v) : String(parseInt(v, 10))));
  const lines = [];
  for (let i = 0; i < values.length; i += 16) lines.push('  ' + values.slice(i, i + 16).join(', '));
  out += `\npub let ${to}: Array<${type}> = [\n${lines.join(',\n')}\n]\n`;
  console.log(`${to}: ${values.length}`);
}
fs.writeFileSync(path.join(__dirname, '..', 'std', 'audio', 'mp3tables.yolo'), out);
