// node jit/test.js [filter] [--verbose] [--jit FILE]: the programs of tests/run through
// build/jit/jit (M476), each three times: compiled; with code kept from other programs
// (--cache, M546); and loaded whole from what that run kept. Each prints what its NAME.out says and ends with the code of NAME.exit (0
// without it, 1 when .out ends with a panic); NAME.in is its input, NAME.env its
// variables, NAME.threads its thread count. Programs listed in jit/known-failing.txt
// may fail; any other that fails, fails the run.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'tests', 'run');
const args = process.argv.slice(2);
const named = args.indexOf('--jit');
const jit = path.resolve(named < 0 ? path.join(root, 'build', 'jit', 'jit') : args.splice(named, 2)[1]);
const verbose = args.includes('--verbose');
const filter = args.find(a => !a.startsWith('--')) || '';
const knownFile = path.join(__dirname, 'known-failing.txt');
const known = new Set(fs.existsSync(knownFile) ? fs.readFileSync(knownFile, 'utf8').split('\n').map(l => l.replace(/#.*/, '').trim()).filter(Boolean) : []);

const side = (name, ext) => {
  const file = path.join(dir, `${name}.${ext}`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
};

const names = fs.readdirSync(dir).filter(f => f.endsWith('.yolo')).map(f => f.slice(0, -5)).filter(n => n.includes(filter)).sort();
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'jit-cache-'));
const failed = new Set();
const started = Date.now();
let reused = 0;

const run = (args, env, input) => new Promise((done) => {
  const child = spawn(jit, args, { cwd: root, env, timeout: 60000 });
  const out = [], err = [];
  child.stdout.on('data', d => out.push(d));
  child.stderr.on('data', d => err.push(d));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  child.on('close', (status, signal) => done({ status, signal, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() }));
});

const one = async (name) => {
  const expected = side(name, 'out') ?? '';
  const exitText = side(name, 'exit');
  const lines = expected.trimEnd().split('\n');
  const code = exitText !== null ? Number(exitText.trim()) : (lines[lines.length - 1].startsWith('panic: ') ? 1 : 0);
  const env = { ...process.env, LANG_TRACE: '0', LANG_THREADS: (side(name, 'threads') ?? '1').trim() };
  if (side(name, 'heap') !== null) env.LANG_HEAP_MB = side(name, 'heap').trim();
  for (const line of (side(name, 'env') ?? '').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  const base = [path.join(dir, `${name}.yolo`), '--root', root];
  const kept = [...base, '--time', '--cache', cache];
  for (const [way, given] of [['compiled', base], ['with code of others', kept], ['from the cache', kept]]) {
    const r = await run(given, env, side(name, 'in') ?? '');
    reused += Number((/\((\d+) of \d+ functions from the cache/.exec(r.err) ?? [0, 0])[1]);
    const why = r.status !== code ? `exit ${r.status ?? r.signal} (wanted ${code})` : r.out !== expected ? 'output differs'
      : way === 'from the cache' && !r.err.includes('jit: from the cache') ? 'not loaded from the cache' : '';
    if (!why) continue;
    failed.add(name);
    if (verbose || !known.has(name)) {
      console.log(`${known.has(name) ? 'known' : 'FAIL'} ${name}, ${way}: ${why}`);
      if (verbose) console.log(r.err.split('\n').slice(0, 6).join('\n'), '\n---\n', r.out.slice(0, 400));
    }
  }
};

(async () => {
  // A few at once: each compiles on every core as it is.
  const waiting = [...names];
  await Promise.all([1, 2, 3].map(async () => { while (waiting.length) await one(waiting.shift()); }));
  fs.rmSync(cache, { recursive: true, force: true });
  const unexpected = [...failed].filter(n => !known.has(n));
  if (names.length > 1 && reused === 0) { unexpected.push('cache'); console.log('FAIL no function was taken from the cache'); }
  console.log(`jit: ${names.length - failed.size}/${names.length} tests/run programs pass three ways, ${reused} functions taken from the cache (${((Date.now() - started) / 1000).toFixed(1)} s)${unexpected.length ? `; ${unexpected.length} fail that are not known` : ''}`);
  process.exit(unexpected.length ? 1 : 0);
})();
