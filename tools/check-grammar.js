// Checks that the compiler's parser accepts every file in tests/run/, std/ and compiler/.
'use strict';

const fs = require('fs');
const path = require('path');
const { parseModule, LangError } = require('./tree');

const root = path.join(__dirname, '..');

let failures = 0;
const fail = (msg) => {
  failures++;
  console.log(`ERROR ${msg}`);
};

function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.yolo')) out.push(full);
  }
  return out;
}

let files = 0;
for (const dir of ['tests/run', 'std', 'compiler']) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) continue;
  for (const file of walk(abs)) {
    files++;
    try {
      parseModule(fs.readFileSync(file, 'utf8'), path.relative(root, file));
    } catch (e) {
      if (!(e instanceof LangError)) throw e;
      fail(e.format());
    }
  }
}

console.log(`.yolo files: ${files}`);
if (failures > 0) {
  console.log(`failures: ${failures}`);
  process.exit(1);
}
console.log('ok');
