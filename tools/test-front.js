// Tests of the compiler front end (build/compiler):
//   1. accepts every program in tests/run/,
//   2. rejects every one in tests/errors/ with the code and line from the NAME.err file,
//   3. accepts its own source (compiler/) and std/.
//
// NAME.err: lines "CODE LINE [file]"; file defaults to NAME.yolo.
// The first diagnostic of each listed kind counts: the front end must report
// exactly the (code, file, line) pairs listed in .err.
//
// node tools/test-front.js [run|errors|self] [filter] [--with compiler]
// --with selects another compiled compiler.
'use strict';

const fs = require('fs');
const path = require('path');
const front = require('./front');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const withFlag = args.indexOf('--with');
const compiler = withFlag >= 0 ? path.resolve(args.splice(withFlag, 2)[1]) : null;
const check = (dir, entry) => front.check(dir, entry, compiler);
const groups = ['run', 'errors', 'self'];
const group = groups.includes(args[0]) ? args.shift() : null;
const filter = args[0];

const names = (dir) =>
  fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.yolo') && (!filter || n.includes(filter)))
    .map((n) => n.slice(0, -5))
    .sort();
const show = (d) => `${d.code} ${d.file}:${d.line}:${d.column} ${d.message}`;

let failed = 0;
function report(label, passed, total) {
  console.log(`front, ${label}: ${passed}/${total}`);
  failed += total - passed;
}

if (!group || group === 'run') {
  const dir = path.join(root, 'tests', 'run');
  let passed = 0;
  const all = names(dir);
  for (const name of all) {
    const result = check(dir, name);
    if (result.ok) {
      passed++;
      continue;
    }
    console.log(`ERROR tests/run/${name}.yolo: front end rejects a valid program`);
    if (result.error) console.log(`  ${result.error.split('\n')[0]}`);
    for (const d of result.diagnostics.slice(0, 3)) console.log(`  ${show(d)}`);
  }
  report('tests/run accepted', passed, all.length);
}

if (!group || group === 'errors') {
  const dir = path.join(root, 'tests', 'errors');
  let passed = 0;
  const all = names(dir);
  for (const name of all) {
    const errFile = path.join(dir, `${name}.err`);
    if (!fs.existsSync(errFile)) {
      console.log(`ERROR tests/errors/${name}.yolo: missing .err file`);
      continue;
    }
    const want = fs
      .readFileSync(errFile, 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const [code, line, file] = l.trim().split(/\s+/);
        return `${code} ${file || `${name}.yolo`}:${line}`;
      });
    const result = check(dir, name);
    const got = result.diagnostics.map((d) => `${d.code} ${d.file}:${d.line}`);
    if (!result.error && want.join('\n') === got.join('\n')) {
      passed++;
      continue;
    }
    console.log(`ERROR tests/errors/${name}.yolo: expected [${want.join(', ')}]`);
    if (result.error) console.log(`  ${result.error.split('\n')[0]}`);
    else if (result.ok) console.log('  front end accepted the program');
    for (const d of result.diagnostics.slice(0, 3)) console.log(`  got: ${show(d)}`);
  }
  report('tests/errors rejected with the expected code and line', passed, all.length);
}

if (!group || group === 'self') {
  const entries = names(path.join(root, 'compiler')).map((n) => `compiler/${n}`);
  let passed = 0;
  for (const entry of entries) {
    const result = check(root, entry);
    if (result.ok) {
      passed++;
      continue;
    }
    console.log(`ERROR ${entry}.yolo`);
    if (result.error) console.log(`  ${result.error.split('\n')[0]}`);
    for (const d of result.diagnostics.slice(0, 5)) console.log(`  ${show(d)}`);
  }
  report('own source and std/ accepted', passed, entries.length);
}

process.exit(failed === 0 ? 0 : 1);
