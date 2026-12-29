// Bootstrap: the compiler compiles itself. The only source of truth is
// compiler/*.yolo; the starting point is the last committed version in the form
// of LLVM IR text: seed/compiler.ll.
//
//   0. clang++ builds the seed                     -> build/compiler.stage0,
//   1. stage0 compiles the compiler source         -> build/compiler.stage1(.ll),
//   2. stage1 compiles the same source             -> build/compiler.stage2(.ll),
//   3. stage2 compiles the same source             -> build/compiler.stage3.ll,
//   4. stage2.ll and stage3.ll must be identical byte for byte,
//   5. stage2 (as build/compiler) passes all tests.
//
// Only what may have changed is done (M547): the stages when the compiler, what it imports,
// the runtime or the seed changed, and a check when something it reads did since it last
// passed (tools/changed.js); the unit tests and tests/run file by file. A new compiler that
// writes other code, or a new runtime, brings every check back.
// --all: everything, whatever passed before.
// --update-seed: after a green run, saves stage2.ll as the new seed. This is done
// for every change after which the old seed would not compile the source: first
//   the compiler learns it (the seed does not know it yet, the source does not use it),
//   then --update-seed, only then may the source use it.
//
// Requires clang++ (node tools/check-env.js). Intermediate stages are built with -O1,
// build/compiler with -O2.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const os = require('os');
const { emit, link, runtimeObject } = require('./compile');
const { keyOf, didPass, save, filesIn, sha } = require('./changed');

const root = path.join(__dirname, '..');
const build = path.join(root, 'build');
const seed = path.join(root, 'seed', 'compiler.ll');
const stage = (n) => path.join(build, `compiler.stage${n}`);
const compiler = path.join(build, 'compiler');
const updating = process.argv.includes('--update-seed');
const all = updating || process.argv.includes('--all');
// The machine stays usable: what a person does goes before the checks.
os.setPriority(5);

function step(label, run) {
  const start = Date.now();
  const result = run();
  const seconds = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`${label}: ${seconds} s`);
  return result;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function linked(label, ll, out, opt) {
  const result = step(label, () => link(ll, out, { opt }));
  if (!result.ok) fail(result.error);
}

// Compiler `with` compiles the compiler source; the result is LLVM IR text in file out.
function emitted(label, withCompiler, out) {
  const result = step(label, () => emit(root, 'compiler/main', { compiler: withCompiler }));
  if (!result.ok) fail(result.error || result.diagnostics.join('\n'));
  fs.writeFileSync(out, result.ll);
  console.log(`  ${path.relative(root, out)}: ${result.ll.length} bytes`);
  return result.ll;
}

function firstDifference(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

// Every compiler module as the entry module, compiled by both versions.
function compareModules() {
  const names = fs.readdirSync(path.join(root, 'compiler')).filter((n) => n.endsWith('.yolo')).sort();
  for (const name of names) {
    const entry = `compiler/${name.slice(0, -5)}`;
    const a = emit(root, entry, { compiler: stage(1) });
    const b = emit(root, entry, { compiler: stage(2) });
    const same = a.ok && b.ok && firstDifference(a.ll, b.ll) < 0;
    console.log(`  ${entry}: ${same ? 'same' : 'DIFFERENT'}`);
  }
}

fs.mkdirSync(build, { recursive: true });
// The compiler made from these sources, unless build/compiler is it: made from the same, and
// not another file since.
const madeFrom = keyOf(['compiler/main.yolo', 'runtime/runtime.cpp', 'seed/compiler.ll', 'tools/compile.js']);
const binary = () => (fs.existsSync(compiler) ? sha(fs.readFileSync(compiler)) : 'none');
if (all || !didPass('compiler', `${madeFrom} ${binary()}`)) {
  linked('clang++ builds seed (stage0)', seed, stage(0), '-O1');
  emitted('stage0 compiles compiler (stage1)', stage(0), `${stage(1)}.ll`);
  linked('clang++ builds stage1', `${stage(1)}.ll`, stage(1), '-O1');
  const a = emitted('stage1 compiles compiler (stage2)', stage(1), `${stage(2)}.ll`);
  linked('clang++ builds stage2', `${stage(2)}.ll`, stage(2), '-O2');
  const b = emitted('stage2 compiles compiler (stage3)', stage(2), `${stage(3)}.ll`);
  const at = firstDifference(a, b);
  if (at >= 0) {
    console.log(`ERROR: stage2.ll and stage3.ll differ from byte ${at}`);
    if (process.argv.includes('--modules')) compareModules();
    else console.log('  node tools/bootstrap.js --modules shows which modules give a different result');
    process.exit(1);
  }
  console.log('stage2.ll and stage3.ll are identical byte for byte');
  // A new file put in place, not the old one written over: macOS kills a program whose
  // file changed in place while something still ran it.
  fs.copyFileSync(stage(2), `${compiler}.new`);
  fs.renameSync(`${compiler}.new`, compiler);
  fs.copyFileSync(`${stage(2)}.ll`, `${compiler}.ll`);
  save('compiler', `${madeFrom} ${binary()}`);
} else {
  console.log('the compiler: nothing it is made from changed');
}

let failed = false;
const tool = (name) => path.join(root, 'tools', name);
const env = { ...process.env, YOLO_COMPILER: compiler };
const runtime = runtimeObject('-O2');
if (!runtime.ok) fail(runtime.error);
// What every check depends on: the code the compiler writes (its own text, written by itself)
// and the runtime.
const base = sha([fs.readFileSync(`${compiler}.ll`), fs.readFileSync(path.join(root, 'runtime', 'runtime.cpp')), process.env.YOLO_OPT || ''].map((x) => sha(x)).join(' '));

// A check: a program run to its end. Its output is kept and printed when it is its
// turn, so the log reads in the order below whatever finishes first.
function check(label, args, program = process.execPath) {
  return new Promise((done) => {
    const start = Date.now();
    const child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 3600000);
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ label, status, out, err, seconds: ((Date.now() - start) / 1000).toFixed(1) });
    });
  });
}

let skipped = 0;
function report(result) {
  if (result.skipped) {
    skipped++;
    return;
  }
  console.log(`${result.label}: ${result.seconds} s`);
  process.stdout.write(result.out.split('\n').filter((line) => line).map((line) => `  ${line}\n`).join(''));
  if (result.status !== 0) {
    failed = true;
    if (result.err) process.stdout.write(result.err.split('\n').filter((line) => line).slice(0, 10).map((line) => `  ${line}\n`).join(''));
  }
}

// One check of a list: skipped when it passed with all it reads as it is now. reads: files
// and directories; dirs: where its modules lie.
async function once({ label, args, program, reads, dirs }) {
  const key = keyOf(reads, dirs, `${base} ${args.join(' ')}`);
  if (!all && didPass(label, key)) return { label, status: 0, skipped: true };
  const result = await check(label, args, program);
  if (result.status === 0) save(label, key);
  return result;
}

// Tests in files, one key each: only the files that may have changed are run, together.
// command: the arguments for these files; failing: the files a failed run names, from its output.
async function byFile({ label, files, reads, dirs, command, program, failing }) {
  const keys = new Map(files.map((f) => [f, keyOf(reads(f), dirs, `${base} ${label}`)]));
  const due = files.filter((f) => all || !didPass(`${label}: ${f}`, keys.get(f)));
  if (due.length === 0) return { label, status: 0, skipped: true };
  const result = await check(due.length === files.length ? label : `${label}, ${due.length} of ${files.length} files`, command(due), program);
  const bad = result.status === 0 ? [] : failing(result.out);
  // A failed run that names no file says nothing about any.
  if (result.status === 0 || bad.length > 0) for (const f of due) if (!bad.includes(f)) save(`${label}: ${f}`, keys.get(f));
  return result;
}

// Runs the checks a few at a time (most of them use several cores themselves) and
// reports them in order.
async function checks(list, atOnce) {
  const results = new Array(list.length);
  let next = 0;
  let shown = 0;
  const show = () => {
    while (shown < list.length && results[shown]) report(results[shown++]);
  };
  const worker = async () => {
    while (next < list.length) {
      const at = next++;
      results[at] = await (list[at].files ? byFile(list[at]) : once(list[at]));
      show();
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, list.length) }, worker));
  show();
}

// The tools written in the language (M456), built by the compiler just made: the
// tests/run checks need them, so they come first.
const tools = path.join(build, 'tools');
const toolsBuilt = once({ label: 'tools: build/tools from tools/main.yolo', args: ['build', path.join(root, 'tools', 'main.yolo'), '--root', root, '--runtime', runtime.object, '-o', tools], program: compiler, reads: ['tools/main.yolo'] });

// The JIT, which YOLO's tests run tools with: built with a runtime that serves many programs.
const jit = path.join(build, 'jit', 'jit');
async function jitBuilt() {
  const object = path.join(build, 'runtime-many.o');
  fs.mkdirSync(path.dirname(jit), { recursive: true });
  const label = 'the JIT: build/jit/jit from jit/main.yolo';
  const key = keyOf(['jit/main.yolo'], [''], base);
  if (!all && fs.existsSync(jit) && didPass(label, key)) return { label, status: 0, skipped: true };
  const made = await check(label, ['-O2', '-std=c++17', '-DLANG_MANY', '-c', path.join(root, 'runtime', 'runtime.cpp'), '-o', object], 'clang++');
  if (made.status !== 0) return made;
  const result = await check(label, ['build', path.join(root, 'jit', 'main.yolo'), '--root', root, '--runtime', object, '-o', `${jit}.new`], compiler);
  if (result.status !== 0) return result;
  // Put in place, not written over: something may still run the old one.
  fs.renameSync(`${jit}.new`, jit);
  save(label, key);
  return { ...result, out: '' };
}

const langFiles = (dir) => filesIn(dir).filter((f) => f.endsWith('.yolo'));
// The unit tests: each file with what it imports, and the data some of them read.
const unit = (label, more) => ({
  label,
  files: langFiles('tests/unit').filter((f) => /^test "/m.test(fs.readFileSync(path.join(root, f), 'utf8'))),
  reads: (f) => [f, 'tests/fixtures'],
  dirs: ['tests/unit', ''],
  program: compiler,
  command: (files) => ['test', ...files.map((f) => path.join(root, f)), '--root', path.join(root, 'tests', 'unit'), '--std', path.join(root, 'std'), '-j', String(lanes), ...more],
  failing: (out) => [...out.matchAll(/^FAIL (.*)$/gm)].map((m) => path.relative(root, m[1])),
});
// The programs in tests/run, each with the files next to it that say how it runs.
const programs = filesIn('tests/run');
const run = (label, more) => ({
  label,
  files: programs.filter((f) => f.endsWith('.yolo')),
  reads: (f) => [...programs.filter((g) => g.startsWith(f.slice(0, -4))), 'tools/run.yolo'],
  dirs: ['tests/run', ''],
  program: tools,
  command: (files) => ['run', ...(files.length === programs.filter((f) => f.endsWith('.yolo')).length ? [] : files.map((f) => path.basename(f))), ...more],
  failing: (out) => [...out.matchAll(/^ERROR (\S+?): /gm)].map((m) => `tests/run/${m[1]}`),
});
const node = (label, script, reads, dirs = ['']) => ({ label, args: [path.join(root, script)], program: process.execPath, reads: [script, 'tools/compile.js', 'tools/front.js', ...reads], dirs });
// Two checks at a time, each on up to a third of the cores.
const lanes = Math.max(1, Math.floor(os.cpus().length / 3));

(async () => {
  report(await toolsBuilt);
  report(await jitBuilt());
  // The longest first, so that they do not start last.
  await checks([
    unit('tests/unit', []),
    // Looking for uses of freed memory needs no fast code.
    unit('tests/unit with poisoning freed memory', ['--check', '--opt', '-O0']),
    run('tests/run', []),
    run('tests/run with poisoning freed memory', ['--check']),
    node('tests/errors, tests/run and own source through the front end', 'tools/test-front.js', ['tests/errors', 'tests/run', 'compiler', 'std'], ['tests/errors', 'tests/run', '']),
    node('tests/tool: the tool profile', 'tests/tool/test.js', ['tests/tool', 'spec/TOOLS.md'], ['tests/tool', '']),
    node('tests/scene: the 3D helper', 'tests/scene/test.js', ['tests/scene', 'scene', 'gpu'], ['tests/scene', '']),
    node('workshop: tools made, run under the sandbox, grants remembered', 'workshop/test/test.js', ['workshop', 'build/jit/jit', 'spec/MANUAL.md']),
    node('lexer', 'tools/test-lexer.js', ['tests/syntax']),
    node('parser', 'tools/test-parser.js', ['tests/syntax']),
    node('own sources through the parser', 'tools/check-grammar.js', ['tests/run', 'std', 'compiler'], ['tests/run', '']),
    node('form rules: compiler and report count the same', 'tools/test-form.js', ['tools/complexity.js', 'std', 'compiler', 'tests/run', 'tests/unit'], ['tests/unit', 'tests/run', '']),
    node('example: image converter', 'examples/imgconv/test.js', ['examples/imgconv'], ['examples', '']),
    node('example: HTTP server', 'examples/httpd/test.js', ['examples/httpd'], ['examples', '']),
    node('example: search', 'examples/search/test.js', ['examples/search'], ['examples', '']),
    node('std/tls', 'tests/tls/test.js', ['tests/tls'], ['tests/tls', '']),
    node('language server', 'lsp/test.js', ['lsp', 'std']),
    { ...node('std/REFERENCE.md is up to date', 'tools/reference.js', ['std', 'compiler/types.yolo']), args: [tool('reference.js'), '--check'] },
    { ...node('spec/MANUAL.md is up to date', 'tools/manual.js', ['tools/reference.js', 'std', 'compiler/types.yolo', 'compiler/tool.yolo', 'spec/GUIDE.md', 'spec/TOOLS.md']), args: [tool('manual.js'), '--check'] },
    node('inlining: element reads cheap enough to inline, failures and rare ways out of line', 'tools/inlining.js', ['tests/fixtures/inline'], ['tests/fixtures/inline', '']),
  ], 2);
  if (skipped > 0) console.log(`${skipped} checks skipped: nothing they read changed since they passed (--all runs them)`);
  if (failed) {
    console.log('ERROR: not all tests pass');
    process.exit(1);
  }
  console.log('fixed point: all conditions met');
  if (updating) {
    fs.copyFileSync(`${stage(2)}.ll`, seed);
    console.log('saved seed/compiler.ll');
  }
})();
