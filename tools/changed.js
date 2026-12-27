// What a check depends on, and whether it passed with exactly that before (M547).
//
// A check's key is a hash of the files it reads. A .yolo file stands for all the modules it
// imports too, however deep, as the compiler finds them. The keys of the checks that passed
// are kept in build/passed.json; a check whose key is there would only pass again.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const store = path.join(root, 'build', 'passed.json');
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

const hashes = new Map();
const hashOf = (file) => {
  if (!hashes.has(file)) hashes.set(file, fs.existsSync(file) ? sha(fs.readFileSync(file)) : 'none');
  return hashes.get(file);
};

// Every file under a path (a path relative to the root; a file stands for itself).
const filesIn = (rel) => {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) return [rel];
  if (!fs.statSync(full).isDirectory()) return [rel];
  return fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => filesIn(path.join(rel, e.name)));
};

const imports = new Map();
const importsOf = (rel) => {
  if (!imports.has(rel)) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    imports.set(rel, [...text.matchAll(/^\s*import\s+([A-Za-z0-9_\/]+)/gm)].map((m) => m[1]));
  }
  return imports.get(rel);
};

// The files with all the modules they import; dirs: where modules other than std lie. A
// module found nowhere counts by its name (a test of a missing module, or text in a string).
const withImports = (files, dirs) => {
  const seen = new Set();
  const waiting = [...files, 'std/prelude.yolo'];
  while (waiting.length) {
    const file = waiting.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!file.endsWith('.yolo') || !fs.existsSync(path.join(root, file))) continue;
    for (const name of importsOf(file)) {
      const places = (name.startsWith('std/') ? [''] : dirs).map((d) => path.join(d, `${name}.yolo`));
      waiting.push(...places.filter((p) => fs.existsSync(path.join(root, p))));
      if (!places.some((p) => fs.existsSync(path.join(root, p)))) seen.add(places[0] ?? name);
    }
  }
  return [...seen].sort();
};

// paths: files and directories; dirs: roots of the modules; more: anything else it depends on.
const keyOf = (paths, dirs = [''], more = '') => sha([more, ...withImports(paths.flatMap(filesIn), dirs).map((f) => `${f} ${hashOf(path.join(root, f))}`)].join('\n'));

let passed = {};
try { passed = JSON.parse(fs.readFileSync(store, 'utf8')); } catch (e) { /* none yet */ }
const didPass = (name, key) => passed[name] === key;
const save = (name, key) => {
  passed[name] = key;
  fs.writeFileSync(`${store}.new`, JSON.stringify(passed, null, 1));
  fs.renameSync(`${store}.new`, store);
};

module.exports = { keyOf, didPass, save, filesIn, sha };
