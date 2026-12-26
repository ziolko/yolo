// Builds a program: the compiler from compiler/main.yolo prints LLVM IR text, and clang++
// compiles it together with runtime/runtime.cpp into an executable.
//
//   node tools/compile.js <source directory> <entry module> <output file> [--with compiler] [--check]
//
// <output file>.ll is left next to the output file. The default compiler is
// build/compiler (the result of node tools/bootstrap.js); the YOLO_COMPILER
// variable also points to it, and --with takes precedence over it. --check (or
// YOLO_CHECK=1) builds a program that poisons freed memory: a use of a
// freed object then shows up in tests. YOLO_OPT selects an optimization level
// other than -O2. This is a thin wrapper over build/compiler build: it adds
// the runtime compiled once and the output directory.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const os = require('os');

const root = path.join(__dirname, '..');
const runtime = path.join(root, 'runtime', 'runtime.cpp');

function compilerPath(given) {
  if (given) return path.resolve(given);
  if (process.env.YOLO_COMPILER) return path.resolve(process.env.YOLO_COMPILER);
  return path.join(root, 'build', 'compiler');
}

// A compiler command (emit or build). Diagnostics arrive on the output, one per line;
// warnings (W codes) come with a program that was built all the same.
function run(options, args) {
  const check = options.check || process.env.YOLO_CHECK === '1';
  const flags = [...args, '--std', path.join(root, 'std'), ...(check ? ['--check'] : [])];
  const result = spawnSync(compilerPath(options.compiler), flags, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
  const lines = (result.stdout || '').toString('utf8').trim().split('\n').filter((line) => line !== '');
  const warnings = lines.filter((line) => /^W\d{4} /.test(line));
  const diagnostics = lines.filter((line) => !/^W\d{4} /.test(line));
  if (result.status === 0) return { ok: true, diagnostics: [], warnings, error: null };
  const errors = (result.stderr || '').toString().trim().split('\n').slice(0, 12).join('\n');
  if (result.status === 1 && diagnostics.length > 0 && !errors) return { ok: false, diagnostics, warnings, error: null };
  return { ok: false, diagnostics, warnings, error: `compiler failed: ${errors || result.error || `exit code ${result.status}`}` };
}

// The compiler alone: sources -> LLVM IR text. Returns { ok, ll, diagnostics: [lines], warnings: [lines], error }.
function emit(sourceRoot, entry, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yolo-'));
  const file = path.join(dir, 'out.ll');
  try {
    const result = run(options, ['emit', path.join(sourceRoot, `${entry}.yolo`), '--root', sourceRoot, '-o', file]);
    return { ...result, ll: result.ok ? fs.readFileSync(file) : null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// runtime.cpp compiled once per optimization level; rebuilt after the source changes.
function runtimeObject(opt) {
  const object = path.join(root, 'build', `runtime${opt}.o`);
  if (fs.existsSync(object) && fs.statSync(object).mtimeMs >= fs.statSync(runtime).mtimeMs) return { ok: true, object };
  fs.mkdirSync(path.dirname(object), { recursive: true });
  // Several processes may build at once: each writes its own file and swaps in the finished one.
  const fresh = `${object}.${process.pid}`;
  const made = spawnSync('clang++', [opt, '-std=c++17', '-c', '-o', fresh, runtime], { encoding: 'utf8' });
  if (made.status !== 0) return { ok: false, error: `clang++: ${(made.stderr || String(made.error)).split('\n').slice(0, 12).join('\n')}` };
  fs.renameSync(fresh, object);
  return { ok: true, object };
}

// The line between program parts in the .ll file (the same as in compiler/main.yolo).
const partMark = '; --- next program part ---\n';

// LLVM IR text -> executable. Returns { ok, error }. A large program has several
// parts in the file (separate LLVM modules): clang++ builds them at once, then links them.
function link(ll, out, options = {}) {
  const opt = options.opt || process.env.YOLO_OPT || '-O2';
  const support = runtimeObject(opt);
  if (!support.ok) return support;
  const failure = (made) => ({ ok: false, error: `clang++: ${(made.stderr || String(made.error)).split('\n').slice(0, 12).join('\n')}` });
  const parts = fs.readFileSync(ll, 'utf8').split(partMark);
  if (parts.length === 1) {
    const made = spawnSync('clang++', [opt, '-Wno-override-module', '-o', out, ll, support.object], { encoding: 'utf8' });
    return made.status !== 0 ? failure(made) : { ok: true, error: null };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yolo-'));
  try {
    const files = parts.map((text, index) => path.join(dir, `${index}.ll`));
    parts.forEach((text, index) => fs.writeFileSync(files[index], text));
    // xargs runs one clang++ per part, as many at once as there are cores.
    const each = spawnSync('xargs', ['-P', String(os.cpus().length), '-I', '{}', 'clang++', opt, '-Wno-override-module', '-c', '-o', '{}.o', '{}'], { input: files.join('\n'), encoding: 'utf8' });
    if (each.status !== 0) return failure(each);
    const made = spawnSync('clang++', [opt, '-o', out, ...files.map((file) => `${file}.o`), support.object], { encoding: 'utf8' });
    return made.status !== 0 ? failure(made) : { ok: true, error: null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Sources -> executable (the build command; the runtime is passed already compiled).
// Returns { ok, diagnostics, warnings, error }.
function build(sourceRoot, entry, out, options = {}) {
  const opt = options.opt || process.env.YOLO_OPT || '-O2';
  const support = runtimeObject(opt);
  if (!support.ok) return { ok: false, diagnostics: [], warnings: [], error: support.error };
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  return run(options, ['build', path.join(sourceRoot, `${entry}.yolo`), '--root', sourceRoot, '-o', out, '--runtime', support.object, '--opt', opt]);
}

module.exports = { emit, link, build, compilerPath, runtimeObject, partMark };

if (require.main === module) {
  const args = process.argv.slice(2);
  const withFlag = args.indexOf('--with');
  const compiler = withFlag >= 0 ? args.splice(withFlag, 2)[1] : null;
  const checkFlag = args.indexOf('--check');
  if (checkFlag >= 0) args.splice(checkFlag, 1);
  const [sourceRoot, entry, out] = args;
  if (!sourceRoot || !entry || !out) {
    console.error('usage: node tools/compile.js <source directory> <entry module> <output file> [--with compiler] [--check]');
    process.exit(2);
  }
  const result = build(path.resolve(sourceRoot), entry, out, { compiler, check: checkFlag >= 0 });
  if (result.error) console.error(result.error);
  for (const line of [...result.warnings || [], ...result.diagnostics]) console.error(line);
  process.exit(result.ok ? 0 : 1);
}
