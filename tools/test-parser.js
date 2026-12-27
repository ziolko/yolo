// Tests of the compiler's parser on the cases in tests/syntax/parser.json.
// Each case is a source and the expected result: a syntax tree with line numbers
// or "error CODE line:column".
//
// node tools/test-parser.js [filter]
// node tools/test-parser.js --update    saves the current result as expected;
//                                    review the change in git diff
//
// New case: add { "source": "...", "want": "" } and run with --update.
'use strict';

const fs = require('fs');
const path = require('path');
const { dump } = require('./tree');

const file = path.join(__dirname, '..', 'tests', 'syntax', 'parser.json');
const cases = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const update = args.includes('--update');
const filter = args.find((a) => !a.startsWith('--'));

let passed = 0;
let total = 0;
let errors = 0;
for (const c of cases) {
  if (filter && !c.source.includes(filter)) continue;
  total++;
  const got = dump('parseDump', c.source);
  if (update) c.want = got;
  if (c.want.startsWith('error ')) errors++;
  if (c.want === got) {
    passed++;
    continue;
  }
  console.log(`ERROR ${JSON.stringify(c.source).slice(0, 70)}`);
  const w = c.want.split('\n');
  const g = got.split('\n');
  const at = w.findIndex((line, i) => line !== g[i]);
  const line = at < 0 ? w.length : at;
  console.log(`  line ${line + 1}: expected ${JSON.stringify((w[line] || '').slice(0, 160))}`);
  console.log(`  ${' '.repeat(String(line + 1).length)}       got      ${JSON.stringify((g[line] || '').slice(0, 160))}`);
}

if (update) fs.writeFileSync(file, `${JSON.stringify(cases, null, 1)}\n`);
console.log(`parser: ${passed}/${total} cases (of which ${errors} with an expected error)`);
process.exit(passed === total ? 0 : 1);
