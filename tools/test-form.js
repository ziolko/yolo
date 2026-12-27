// Checks that the compiler (compiler/form.yolo) and the report (tools/complexity.js)
// count form rules the same way: for several sets of limits both must report
// the same violations in std/, compiler/, tests/run/ and tests/unit/.
//
// node tools/test-form.js
'use strict';

const fs = require('fs');
const path = require('path');
const { parseModule, dump } = require('./tree');
const { measureModule } = require('./complexity');

const root = path.join(__dirname, '..');
const files = ['std', 'compiler', 'tests/run', 'tests/unit/language', 'tests/unit/library', 'tests/unit/lib'].flatMap((dir) =>
  fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.yolo')).map((f) => `${dir}/${f}`)).sort();
// The limits in force and two stricter sets that produce many violations.
const LIMITS = [[5, 6, 20], [3, 3, 9], [1, 1, 3]];

const short = (name) => name.slice(name.lastIndexOf('.') + 1);

function fromCompiler(source, limits) {
  const text = dump('formDump', source, limits);
  // Only the measures with thresholds: W0404 and W0405 (return, M440) have none.
  return text.split('\n').filter((l) => /^W040[123] /.test(l)).map((line) => {
    const [code] = line.split(' ');
    const count = / has (\d+) (statements|parameters)/.exec(line);
    const name = /function (\S+) /.exec(line);
    if (code === 'W0401') return `W0401 ${name[1]}`;
    if (code === 'W0402') return `W0402 ${name[1]} ${count[1]}`;
    if (code === 'W0403') return `W0403 ${count[1]}`;
    return line;
  });
}

function fromReport(file, source, [depth, params, block]) {
  const out = { functions: [], blocks: [], conditions: [] };
  measureModule(file, parseModule(source, file), out);
  return [
    ...out.functions.filter((f) => f.depth > depth).map((f) => `W0401 ${short(f.name)}`),
    ...out.functions.filter((f) => f.params > params).map((f) => `W0402 ${short(f.name)} ${f.params}`),
    ...out.blocks.filter((b) => b.value > block && b.inner <= block).map((b) => `W0403 ${b.value}`),
  ];
}

let failed = 0;
let compared = 0;
for (const limits of LIMITS) {
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const a = fromCompiler(source, limits).sort();
    const b = fromReport(file, source, limits).sort();
    compared += a.length;
    if (a.join('\n') === b.join('\n')) continue;
    failed++;
    console.log(`ERROR ${file} with limits ${limits.join('/')}`);
    for (const x of a.filter((y) => !b.includes(y))) console.log(`  compiler only: ${x}`);
    for (const x of b.filter((y) => !a.includes(y))) console.log(`  report only:   ${x}`);
  }
}
console.log(`form rules: ${files.length} files, ${LIMITS.length} limit sets, ${compared} matching violations, differences: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
