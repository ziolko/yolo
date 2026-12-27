// Inlining of element reads (M252). An element read is small enough for LLVM to inline
// (cost under 225) only while its rare ways stay out of it: the failure's message
// (panicIndex) once made it 775, and every read in an interpreter's loop a call. The
// fixture tests/fixtures/inline has the shape of js/runtime/interp. Checked:
//   - no element read (box:get, box:look) is refused at LLVM's usual threshold;
//   - every function that builds a failure (panic*) is cold and never inlined (#3);
//   - the rare ways of a write (box:put, clone:, own:, change:) are never inlined (#1);
//   - a method that writes into its array field (Machine.set!) is cheap enough to inline
//     (M253): the rare way of the write is one call, not generated at the write.
// Reads at the cases of a wide dispatch, which LLVM takes for cold (threshold 45), may stay
// calls: inlining them everywhere made the JS engine 1.5% slower.
//
//   node tools/inlining.js       compile the fixture with build/compiler (or
//                                $YOLO_COMPILER) and check it
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const fixture = path.join(root, 'tests', 'fixtures', 'inline');
const work = path.join(root, 'build', 'inlining');
const compiler = process.env.YOLO_COMPILER || path.join(root, 'build', 'compiler');

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

fs.mkdirSync(work, { recursive: true });
const ll = path.join(work, 'main.ll');
const emitted = spawnSync(compiler, ['emit', path.join(fixture, 'main.yolo'), '--root', fixture, '-o', ll], { encoding: 'utf8' });
if (emitted.status !== 0) fail(`the fixture does not compile:\n${emitted.stdout}${emitted.stderr}`);

// Each function is preceded by a comment with its name in the program.
const text = fs.readFileSync(ll, 'utf8');
const functions = new Map();
let name = null;
for (const line of text.split('\n')) {
  if (line.startsWith('; ')) name = line.slice(2);
  const found = /^define [^@]*@f\.([a-z0-9]+)\(.*\) (#\d+)/.exec(line);
  if (found) functions.set(found[1], { name, attributes: found[2] });
}
const compiled = spawnSync('clang++', ['-O2', '-Wno-override-module', '-c', '-o', path.join(work, 'main.o'), ll, '-Rpass-missed=inline'], { encoding: 'utf8' });
if (compiled.status !== 0) fail(`clang++ failed:\n${compiled.stderr.slice(-2000)}`);

const wrong = [];
const want = (pattern, attributes, what) => {
  const found = [...functions.values()].filter((one) => pattern.test(one.name || ''));
  if (found.length === 0) wrong.push(`  no function ${pattern} in the fixture`);
  for (const one of found) if (one.attributes !== attributes) wrong.push(`  ${one.name}: ${one.attributes}, not ${attributes} (${what})`);
};
want(/^f:std\/prelude:panic/, '#3', 'a failure is cold and never inlined');
want(/^box:put:/, '#1', 'the rare way of a write is never inlined');
want(/^clone:/, '#1', 'the rare way of a write is never inlined');
want(/^own:/, '#1', 'the rare way of a write is never inlined');
want(/^change:/, '#1', 'the rare way of a write is never inlined');
for (const line of compiled.stderr.split('\n')) {
  // A read refused at a cold call (threshold 45) is fine; one that costs more than the
  // usual threshold is not inlined anywhere.
  const missed = /'([^']+)' not inlined into '[^']+' because too costly to inline \(cost=(\d+), threshold=\d+\)/.exec(line);
  if (!missed || Number(missed[2]) < 225) continue;
  const callee = functions.get(missed[1].replace(/^f\./, ''));
  if (callee && /^box:(get|look):|\.set!</.test(callee.name)) wrong.push(`  ${callee.name} costs ${missed[2]}, more than LLVM's usual threshold 225`);
}
if (wrong.length > 0) fail(`inlining in tests/fixtures/inline:\n${[...new Set(wrong)].join('\n')}`);
console.log('element reads are cheap enough to inline; failures and rare ways stay out of line');
