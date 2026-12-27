// Runs the front end of the compiled compiler on one module
// (the check command; the compiler reads the files itself).
//
// node tools/front.js <source directory> <entry module>
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');

// Runs a built program with arguments and bytes on standard input.
// Input comes from a file, not a pipe: the program reads until end of data, and the end
// of a pipe from Node sometimes did not reach it, so the program waited forever.
function run(program, args, input) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yolo-'));
  const file = path.join(dir, 'input');
  fs.writeFileSync(file, input);
  const fd = fs.openSync(file, 'r');
  try {
    return spawnSync(program, args, { stdio: [fd, 'pipe', 'pipe'], timeout: 3600000, maxBuffer: 1 << 30 });
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Returns { ok, diagnostics: [{ code, file, line, column, message }], error }.
// compiler: the built compiler; by default YOLO_COMPILER or build/compiler.
function check(sourceRoot, entry, compiler) {
  const program = compiler || process.env.YOLO_COMPILER || path.join(root, 'build', 'compiler');
  const result = spawnSync(program, ['check', path.join(sourceRoot, `${entry}.yolo`), '--root', sourceRoot, '--std', path.join(root, 'std')], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
  if (result.status !== 0 && result.status !== 1) {
    return { ok: false, diagnostics: [], error: `front end failed: ${(result.stderr || '').toString().trim() || result.error || `exit code ${result.status}`}` };
  }
  const text = result.stdout.toString('utf8').trim();
  if (result.status === 0) return { ok: true, diagnostics: [], error: null };
  const diagnostics = text.split('\n').map((line) => {
    const m = /^(E\d{4}) (.*?):(\d+):(\d+) (.*)$/.exec(line);
    return m ? { code: m[1], file: m[2], line: Number(m[3]), column: Number(m[4]), message: m[5] } : { code: '?', file: '?', line: 0, column: 0, message: line };
  });
  return { ok: false, diagnostics, error: null };
}

module.exports = { check, run };

if (require.main === module) {
  const [sourceRoot, entry] = process.argv.slice(2);
  if (!sourceRoot || !entry) {
    console.error('usage: node tools/front.js <source directory> <entry module>');
    process.exit(2);
  }
  const result = check(path.resolve(sourceRoot), entry);
  if (result.error) console.log(result.error);
  for (const d of result.diagnostics) console.log(`${d.code} ${d.file}:${d.line}:${d.column} ${d.message}`);
  if (result.ok) console.log('ok');
  process.exit(result.ok ? 0 : 1);
}
