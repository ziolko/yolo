// Tests of search: node examples/search/test.js
//
// Builds the program, makes a small directory tree in a temporary directory and checks
// output and exit codes. The --git cases make a git repository there (git init, git add:
// nothing leaves the computer) and are skipped when git is not installed.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { build } = require('../../tools/compile.js');

const root = path.join(__dirname, '..', '..');
const program = path.join(root, 'build', 'search');

let failures = 0;
let checks = 0;
function expect(ok, label) {
  checks += 1;
  if (!ok) {
    failures += 1;
    console.log(`  FAIL: ${label}`);
  }
}

// Runs search in directory dir. Returns { out, err, code }.
function search(dir, argv, input = '') {
  const result = spawnSync(program, argv, { cwd: dir, input, encoding: 'utf8' });
  return { out: result.stdout, err: result.stderr, code: result.status };
}

// Checks one run: output, exit code and (when given) standard error.
function check(dir, label, argv, want, { input = '', code = 0, err } = {}) {
  const got = search(dir, argv, input);
  expect(got.out === want, `${label}: output ${JSON.stringify(got.out)}, expected ${JSON.stringify(want)}`);
  expect(got.code === code, `${label}: exit code ${got.code}, expected ${code} (stderr ${JSON.stringify(got.err)})`);
  if (err !== undefined) expect(got.err === err, `${label}: stderr ${JSON.stringify(got.err)}, expected ${JSON.stringify(err)}`);
}

const made = build(path.join(root, 'examples'), 'search/main', program);
if (!made.ok) {
  console.log(`examples/search does not build: ${made.error || made.diagnostics.join('\n')}`);
  process.exit(1);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-'));
const write = (name, content) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
};
write('notes.txt', 'apples and pears\nPlums\nmore apples\r\nnothing here\n');
write('list.md', '- apple pie\n- cherry\n');
write('src/main.txt', 'zażółć apple\nno fruit\n');
write('src/deep/more.txt', 'apple\napple\napple\n');
write('src/.hidden.txt', 'apple\n');
write('.secret/inside.txt', 'apple\n');
write('image.bin', Buffer.from([0x61, 0x70, 0x70, 0x6c, 0x65, 0x00, 0xff]));

try {
  console.log('one file and standard input');
  check(dir, 'lines', ['apple', 'notes.txt'], 'apples and pears\nmore apples\n');
  check(dir, 'numbers', ['-n', 'apple', 'notes.txt'], '1:apples and pears\n3:more apples\n');
  check(dir, 'no match', ['banana', 'notes.txt'], '', { code: 1 });
  check(dir, 'ignore case', ['-i', 'PLUM', 'notes.txt'], 'Plums\n');
  check(dir, 'invert', ['-v', 'apple', 'notes.txt'], 'Plums\nnothing here\n');
  check(dir, 'count', ['-c', 'apple', 'notes.txt'], '2\n');
  check(dir, 'max count', ['-m', '1', 'apple', 'notes.txt'], 'apples and pears\n');
  check(dir, 'not ASCII', ['żółć', 'src/main.txt'], 'zażółć apple\n');
  check(dir, 'standard input', ['-n', 'b'], '2:b\n3:abc\n', { input: 'a\nb\r\nabc' });
  check(dir, 'dash is standard input', ['x', '-'], 'x\n', { input: 'x\ny\n' });
  check(dir, 'empty input', ['x'], '', { code: 1 });
  check(dir, 'input stops at the limit', ['-m', '2', 'y'], 'y\ny\n', { input: 'y\n'.repeat(100000) });

  console.log('several files and directories');
  check(dir, 'names before lines', ['apple', 'list.md', 'notes.txt'], 'list.md:- apple pie\nnotes.txt:apples and pears\nnotes.txt:more apples\n');
  check(dir, 'count per file', ['-c', 'apple', 'list.md', 'notes.txt'], 'list.md:1\nnotes.txt:2\n');
  check(dir, 'recursive, hidden names skipped', ['-rl', 'apple', 'src'], 'src/deep/more.txt\nsrc/main.txt\n');
  check(dir, 'recursive without paths', ['-rl', 'apple'], './list.md\n./notes.txt\n./src/deep/more.txt\n./src/main.txt\n');
  check(dir, 'limit per file', ['-r', '-m', '1', '-n', 'apple', 'src'], 'src/deep/more.txt:1:apple\nsrc/main.txt:1:zażółć apple\n');
  check(dir, 'binary named', ['apple', 'image.bin'], '', { code: 1, err: 'search: image.bin: binary file, skipped\n' });

  console.log('errors');
  check(dir, 'missing file, the rest searched', ['apple', 'nosuch.txt', 'list.md'], 'list.md:- apple pie\n', { code: 2, err: 'search: nosuch.txt: No such file or directory\n' });
  check(dir, 'directory without -r', ['apple', 'src'], '', { code: 2, err: 'search: src: is a directory\n' });
  check(dir, 'no pattern', [], '', { code: 2 });
  check(dir, 'bad number', ['-m', 'many', 'x'], '', { code: 2 });
  const help = search(dir, ['--help']);
  expect(help.code === 0 && help.out.includes('usage: search [options] <pattern> [paths...]'), `help: ${JSON.stringify(help.out)}`);

  console.log('files tracked by git');
  if (spawnSync('git', ['--version']).status !== 0) {
    console.log('  skipped: no git program');
  } else {
    const git = (...argv) => spawnSync('git', argv, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    git('add', 'notes.txt', 'src/main.txt');
    check(dir, 'only tracked files', ['-g', '-c', 'apple'], 'notes.txt:2\nsrc/main.txt:1\n');
    check(dir, 'tracked under a path', ['-g', 'apple', 'src'], 'src/main.txt:zażółć apple\n');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'search-'));
    try {
      const got = search(outside, ['-g', 'apple']);
      expect(got.code === 2 && got.err.startsWith('search: git: fatal: not a git repository'), `not a repository: ${JSON.stringify(got)}`);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `ok: ${checks} checks` : `FAILURES: ${failures} of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
