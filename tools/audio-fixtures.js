#!/usr/bin/env node
// Writes the sound fixtures of tests/unit/library/audio.yolo into tests/fixtures/audio:
// short FLAC files made by ffmpeg from synthetic signals (a sweep, noise, silence), in
// the shapes a decoder must handle (16 and 24 bits, mono and stereo, every compression
// level: fixed and LPC predictors, the stereo decorrelations, constant and verbatim
// subframes), and the reference: ffmpeg's own decoding of each file, as the CRC-32 of
// its samples written as 32-bit little-endian numbers, channels interleaved.
// MP3 files are made by lame from a signal with sharp hits (short blocks) in each shape
// the decoder must handle (MPEG-1, 2 and 2.5, mono, joint and plain stereo, CBR with a
// CRC, VBR with a Xing header, ID3v2 tags), and their reference is minimp3's decoding
// (std/audio/mp3 is a port of it) as <name>.s16: 16-bit little-endian samples from the
// first frame with sound.
//   node tools/audio-fixtures.js [minimp3.h]
//   (needs ffmpeg, and for MP3 lame, clang and minimp3.h from
//   https://github.com/lieff/minimp3; prints the expectations for the test)
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const out = path.join(__dirname, '..', 'tests', 'fixtures', 'audio');
fs.mkdirSync(out, { recursive: true });

// A signal as ffmpeg's lavfi source: a rising tone with a second voice, then noise, then
// silence, so every kind of subframe appears.
const signal = (seconds, rate) =>
  `aevalsrc=exprs='if(lt(t,${seconds * 0.6}),0.5*sin(2*PI*(200+2000*t)*t)+0.2*sin(2*PI*330*t),if(lt(t,${seconds * 0.8}),0.4*(random(0)*2-1),0))|` +
  `if(lt(t,${seconds * 0.6}),0.45*sin(2*PI*(200+2000*t)*t+0.3)+0.2*sin(2*PI*440*t),if(lt(t,${seconds * 0.8}),0.4*(random(1)*2-1),0))':s=${rate}:d=${seconds}`;

const cases = [
  // name, rate, channels, bits, compression level
  ['s16-stereo-44k-l0', 44100, 2, 16, 0],
  ['s16-stereo-44k-l5', 44100, 2, 16, 5],
  ['s16-stereo-44k-l8', 44100, 2, 16, 8],
  ['s16-stereo-44k-l12', 44100, 2, 16, 12],
  ['s16-mono-8k-l5', 8000, 1, 16, 5],
  ['s24-stereo-48k-l5', 48000, 2, 24, 5],
  ['s24-mono-96k-l8', 96000, 1, 24, 8],
];

const ffmpeg = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

for (const [name, rate, channels, bits, level] of cases) {
  const file = path.join(out, `${name}.flac`);
  ffmpeg(['-f', 'lavfi', '-i', signal(0.4, rate), '-ac', String(channels), '-sample_fmt', bits === 16 ? 's16' : 's32',
    ...(bits === 24 ? ['-bits_per_raw_sample', '24'] : []), '-compression_level', String(level), file]);
  // ffmpeg decodes 24-bit FLAC into the top bits of 32: shift back to the file's values.
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', bits === 16 ? 's16le' : 's32le', '-']);
  const step = bits === 16 ? 2 : 4;
  const words = Buffer.alloc((raw.length / step) * 4);
  for (let i = 0; i < raw.length / step; i++) {
    const v = bits === 16 ? raw.readInt16LE(i * 2) : raw.readInt32LE(i * 4) >> 8;
    words.writeInt32LE(v, i * 4);
  }
  const frames = raw.length / step / channels;
  const crc = (zlib.crc32(words) >>> 0).toString(16).padStart(8, '0');
  console.log(`"${name}: ${rate} Hz, ${channels} ch, ${bits} bits, ${frames} frames, crc ${crc}",`);
}

// ffmpeg writes no seek table, so one file gets one here: its frames are found by their
// sync code and header checksum, and a SEEKTABLE with a point every 4 frames and one
// placeholder goes in front of the other metadata blocks.
const crc8 = (bytes) => {
  let c = 0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xFF : (c << 1) & 0xFF;
  }
  return c;
};

function withSeekTable(from, to) {
  const data = fs.readFileSync(from);
  // Metadata blocks after the marker; the first frame after the last one.
  let at = 4;
  const blocks = [];
  for (;;) {
    const length = data.readUIntBE(at + 1, 3);
    blocks.push(Buffer.from(data.subarray(at, at + 4 + length)));
    const last = data[at] & 0x80;
    at += 4 + length;
    if (last) break;
  }
  const audio = data.subarray(at);
  // Frames: sync 0xFFF8, a one-byte frame number (fewer than 128 frames), no extra
  // size or rate bytes (the header is 5 bytes, then CRC-8); checked with the CRC.
  const starts = [];
  for (let i = 0; i + 6 < audio.length; i++) {
    if (audio[i] === 0xFF && audio[i + 1] === 0xF8 && audio[i + 4] === starts.length && crc8(audio.subarray(i, i + 5)) === audio[i + 5]) starts.push(i);
  }
  const points = [];
  for (let n = 0; n < starts.length; n += 4) points.push([n * 1024, starts[n], 1024]);
  const table = Buffer.alloc(4 + 18 * (points.length + 1));
  table[0] = 3;
  table.writeUIntBE(18 * (points.length + 1), 1, 3);
  points.forEach(([sample, offset, count], i) => {
    table.writeBigUInt64BE(BigInt(sample), 4 + 18 * i);
    table.writeBigUInt64BE(BigInt(offset), 12 + 18 * i);
    table.writeUInt16BE(count, 20 + 18 * i);
  });
  table.fill(0xFF, 4 + 18 * points.length, 12 + 18 * points.length);
  for (const b of blocks) b[0] &= 0x7F;
  blocks[blocks.length - 1][0] |= 0x80;
  fs.writeFileSync(to, Buffer.concat([data.subarray(0, 4), blocks[0], table, ...blocks.slice(1), audio]));
  console.log(`// ${path.basename(to)}: ${starts.length} frames, ${points.length} seek points`);
}

withSeekTable(path.join(out, 's16-stereo-44k-l5.flac'), path.join(out, 's16-stereo-44k-seek.flac'));

// --- MP3 ---

const minimp3 = process.argv[2];
if (minimp3) {
  const os = require('os');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mp3-fixtures-'));
  // minimp3 frame by frame from a place in the file, as std/audio/mp3 walks it.
  fs.writeFileSync(path.join(work, 'ref.c'), `#define MINIMP3_IMPLEMENTATION
#define MINIMP3_NO_SIMD
#include "${path.resolve(minimp3)}"
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
  FILE *f = fopen(argv[1], "rb"); fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
  unsigned char *d = malloc(n); if (fread(d, 1, n, f) != (size_t)n) return 1;
  mp3dec_t dec; mp3dec_init(&dec); mp3dec_frame_info_t info; short pcm[MINIMP3_MAX_SAMPLES_PER_FRAME];
  for (long at = atol(argv[2]); at < n;) {
    int s = mp3dec_decode_frame(&dec, d + at, n - at, pcm, &info);
    if (!info.frame_bytes) break;
    fwrite(pcm, 2, s * info.channels, stdout);
    at += info.frame_bytes;
  }
  return 0;
}
`);
  execFileSync('clang', ['-O2', '-o', path.join(work, 'ref'), path.join(work, 'ref.c')]);
  const wav = path.join(work, 'hits.wav');
  ffmpeg(['-f', 'lavfi', '-i', "aevalsrc=exprs='if(lt(mod(t,0.15),0.008),0.9*(random(0)*2-1),0.3*sin(2*PI*440*t)*exp(-8*mod(t,0.15)))|" +
    "if(lt(mod(t+0.05,0.15),0.008),0.9*(random(1)*2-1),0.25*sin(2*PI*(300+900*t)*t))':s=44100:d=0.4", wav]);
  const mp3Cases = [
    // name, lame's options
    ['joint-44k-128-tags', ['-b', '128', '-m', 'j', '--id3v2-only', '--tt', 'A Title', '--ta', 'Somebody', '--tl', 'Some Album', '--tn', '3']],
    ['stereo-48k-vbr', ['-V', '4', '-m', 's', '--resample', '48']],
    ['stereo-32k-crc', ['-b', '96', '-m', 's', '-p', '--resample', '32', '-t']],
    ['mono-22k-mpeg2', ['-b', '32', '-m', 'm', '--resample', '22.05']],
    ['mono-8k-mpeg25', ['-b', '16', '-m', 'm', '--resample', '8']],
  ];
  // Where the first frame with sound is: after an ID3v2 tag and a Xing or Info frame.
  const firstSound = (data) => {
    let at = data.subarray(0, 3).toString('latin1') === 'ID3' ? 10 + ((data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9]) : 0;
    while (!(data[at] === 0xFF && (data[at + 1] & 0xE0) === 0xE0)) at++;
    const mpeg1 = (data[at + 1] & 8) !== 0;
    const mono = (data[at + 3] & 0xC0) === 0xC0;
    const side = mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    const tag = [0, 2].map((crc) => data.subarray(at + 4 + side + crc, at + 8 + side + crc).toString('latin1'));
    if (!tag.includes('Xing') && !tag.includes('Info')) return at;
    const kbps = [[0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]];
    const rates = [[11025, 12000, 8000], [22050, 24000, 16000], [44100, 48000, 32000]];
    const version = (data[at + 1] >> 3) & 3;
    const rate = rates[version === 3 ? 2 : version === 2 ? 1 : 0][(data[at + 2] >> 2) & 3];
    const samples = mpeg1 ? 1152 : 576;
    return at + Math.floor(samples / 8 * kbps[mpeg1 ? 1 : 0][data[at + 2] >> 4] * 1000 / rate) + ((data[at + 2] >> 1) & 1);
  };
  for (const [name, options] of mp3Cases) {
    const file = path.join(out, `${name}.mp3`);
    execFileSync('lame', ['--quiet', ...options, wav, file]);
    const data = fs.readFileSync(file);
    const start = firstSound(data);
    const pcm = execFileSync(path.join(work, 'ref'), [file, String(start)], { maxBuffer: 1 << 26 });
    fs.writeFileSync(path.join(out, `${name}.s16`), pcm);
    console.log(`// ${name}.mp3: ${data.length} bytes, sound from ${start}, ${pcm.length / 2} samples`);
  }
  fs.rmSync(work, { recursive: true });
}
