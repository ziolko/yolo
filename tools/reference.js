#!/usr/bin/env node
// Writes std/REFERENCE.md: every public function, type and method of the standard
// library on one line with its signature, so that a name can be searched for instead of
// guessed. Read from the sources (std/**/*.yolo) and, for the methods built into the
// compiler, from compiler/types.yolo (builtinImpls).
//
//   node tools/reference.js           write the file
//   node tools/reference.js --check   fail when the file is not up to date
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const outFile = path.join(root, 'std', 'REFERENCE.md');

function sources(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sources(full));
    else if (entry.name.endsWith('.yolo')) found.push(full);
  }
  return found;
}

// The signature on a line that declares a function: up to the { of the body.
function signatureOf(line) {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '(' || c === '[' || c === '<') depth++;
    else if (c === '>' && line[i - 1] !== '-' && line[i - 1] !== '=') depth--;
    else if (c === ')' || c === ']') depth--;
    else if (c === '{' && depth === 0) return line.slice(0, i).trim();
  }
  return line.trim();
}

// The comment lines right above line `at`, as one sentence or two.
function commentAbove(lines, at) {
  const parts = [];
  const most = commentAbove.most;
  for (let i = at - 1; i >= 0 && /^\s*\/\//.test(lines[i]); i--) parts.unshift(lines[i].replace(/^\s*\/\/\s?/, ''));
  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  return text.length > most ? text.slice(0, most - 3).replace(/\s+\S*$/, '') + '...' : text;
}
// How much of a comment an entry carries: tools/manual.js asks for more.
commentAbove.most = 160;

function entry(text, comment) { return comment ? `${text}  // ${comment}` : text; }

// The fields of a struct or the variants of an enum that starts on line `at`, on one line.
function bodyOf(lines, at) {
  const isStruct = /^pub (?:fast )?struct /.test(lines[at]);
  let head = lines[at].replace(/^pub\s+/, '').replace(/\s*\{.*$/, '');
  let parts = [];
  if (!lines[at].trimEnd().endsWith('{')) {
    const inside = /\{(.*)\}\s*(?:\/\/.*)?$/.exec(lines[at]);
    if (!inside) return lines[at].replace(/^pub\s+/, '').trim();
    // Fields on one line: a comma before a name and a colon starts the next one.
    parts = inside[1].trim() ? inside[1].trim().split(/,\s*(?=(?:pub\s+)?[a-z_]\w*\s*:)/) : [];
    if (!isStruct) return lines[at].replace(/^pub\s+/, '').trim();
  } else {
    for (let i = at + 1; i < lines.length && !/^\}/.test(lines[i]); i++) {
      const text = lines[i].replace(/\/\/.*$/, '').trim();
      if (text) parts.push(text);
    }
  }
  if (!isStruct) return `${head} { ${parts.join(', ')} }`;
  // A struct shows the fields other modules reach (M615); the rest are its module's own.
  const open = parts.filter((p) => /^pub\s/.test(p)).map((p) => p.replace(/^pub\s+/, ''));
  const shut = parts.length - open.length;
  if (shut === 0) return `${head} { ${open.join(', ')} }`;
  return open.length ? `${head} { ${open.join(', ')}, ... }` : `${head} { ... }`;
}

function moduleEntries(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const name = path.relative(root, file).replace(/\.yolo$/, '');
  const prelude = name === 'std/prelude';
  const shown = new Set();
  for (const line of lines) {
    const made = /^pub (?:struct|enum|trait) (\w+)/.exec(line);
    if (made) shown.add(made[1]);
  }
  const builtin = new Set(['Int', 'Float', 'Bool', 'Char', 'Byte', 'String', 'Bytes', 'Array', 'Map', 'Set', 'Option', 'Result', 'List', 'Future', 'Actor']);
  const out = [];
  let owner = null;   // the type whose impl or trait block we are in; '' for one that is not shown
  let inTrait = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\}/.test(line)) { owner = null; inTrait = false; continue; }
    const impl = /^impl(?:<[^{]*?>)?\s+(?:([\w<>, ]+?)\s+for\s+)?([\w<>, :]+?)\s*\{/.exec(line);
    if (impl) {
      const target = impl[2].trim();
      const base = /^\w+/.exec(target)[0];
      // The methods a trait declares are listed with the trait, not with each impl of it.
      owner = impl[1] ? '' : target;
      if (impl[1] && (shown.has(base) || prelude || builtin.has(base))) out.push(entry(`impl ${impl[1].trim()} for ${target}`, ''));
      continue;
    }
    const trait = /^pub trait (\w+[^{]*)\{/.exec(line);
    if (trait) {
      owner = trait[1].trim();
      inTrait = true;
      out.push(entry(`trait ${owner}`, commentAbove(lines, i)));
      continue;
    }
    // In an impl only the methods with pub are for other modules (M191); a trait's all are.
    const method = (inTrait ? /^  ((?:static |async )*func \w+!?.*)$/ : /^  pub ((?:static |async )*func \w+!?.*)$/).exec(line);
    if (method && owner) {
      const sig = signatureOf(method[1]);
      const isStatic = sig.startsWith('static ');
      const rest = sig.replace(/^(?:static |async )*func /, '');
      const asyncMark = /(^|\s)async /.test(sig) ? 'async ' : '';
      out.push(entry(`${isStatic ? 'static ' : ''}${asyncMark}${owner}.${rest}`, commentAbove(lines, i)));
      continue;
    }
    if (owner !== null) continue;
    const func = /^pub ((?:async )?func \w+!?.*)$/.exec(line);
    if (func) { out.push(entry(signatureOf(func[1]), commentAbove(lines, i))); continue; }
    if (/^pub (?:struct|enum) /.test(line)) { out.push(entry(bodyOf(lines, i), commentAbove(lines, i))); continue; }
    const constant = /^pub let (\w+)(?::\s*([^=]+?))?\s*=/.exec(line);
    if (constant) out.push(entry(`let ${constant[1]}${constant[2] ? ': ' + constant[2] : ''}`, commentAbove(lines, i)));
  }
  return { name, out };
}

// --- the methods the compiler has built in: compiler/types.yolo, builtinImpls ---

function fail(message) {
  console.error(`tools/reference.js: ${message}`);
  process.exit(1);
}

// Splits "a, f(b, c), d" at the commas outside brackets.
function parts(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(from, i).trim()); from = i + 1; }
  }
  const last = text.slice(from).trim();
  if (last) out.push(last);
  return out;
}

// The text between the bracket at `open` and the one that closes it.
function inside(text, open) {
  let depth = 0;
  let quoted = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') { depth--; if (depth === 0) return text.slice(open + 1, i); }
  }
  fail('unbalanced brackets in builtinImpls');
}

function builtinEntries() {
  const text = fs.readFileSync(path.join(root, 'compiler', 'types.yolo'), 'utf8');
  const start = text.indexOf('pub func builtinImpls()');
  if (start < 0) fail('compiler/types.yolo has no builtinImpls');
  const body = text.slice(start, text.indexOf('\n}\n', start)).replace(/\/\/.*$/gm, '');
  const names = {};
  for (const made of body.matchAll(/^\s*let (\w+) = (.+)$/gm)) names[made[1]] = made[2].trim();
  const typeOf = (source) => {
    const expr = source.trim();
    if (names[expr]) return typeOf(names[expr]);
    let made = /^builtin\("(\w+)"\)$/.exec(expr);
    if (made) return made[1];
    made = /^TyParam\("(\w+)"\)$/.exec(expr);
    if (made) return made[1];
    made = /^TyCon\("([^"]+)", \[(.*)\]\)$/.exec(expr);
    if (made) return `${made[1].replace(/^.*:/, '')}<${parts(made[2]).map(typeOf).join(', ')}>`;
    fail(`a type in builtinImpls this tool does not know: ${expr}`);
  };
  const methodOf = (source) => {
    if (!source.startsWith('method(')) fail(`not a method in builtinImpls: ${source}`);
    const [name, params, result] = parts(inside(source, source.indexOf('(')));
    const shown = parts(inside(params, params.indexOf('['))).map(one => {
      const [param, type] = parts(inside(one, one.indexOf('(')));
      return `${JSON.parse(param)}: ${typeOf(type)}`;
    });
    return `${JSON.parse(name)}(${shown.join(', ')}) -> ${typeOf(result)}`;
  };
  const out = [];
  const list = body.slice(body.indexOf('[', body.lastIndexOf('let ')));
  let at = list.indexOf('builtinImpl(');
  while (at >= 0) {
    const [target, , methods, statics] = parts(inside(list, list.indexOf('(', at)));
    const owner = typeOf(target);
    for (const one of parts(inside(methods, methods.indexOf('[')))) out.push(`${owner}.${methodOf(one)}`);
    for (const one of parts(inside(statics, statics.indexOf('[')))) out.push(`static ${owner}.${methodOf(one)}`);
    at = list.indexOf('builtinImpl(', at + 1);
  }
  if (out.length < 20) fail(`only ${out.length} built-in methods found in builtinImpls`);
  return out;
}

function reference() {
  const lines = [
    '# Standard library reference',
    '',
    'Generated by `node tools/reference.js` from `std/**/*.yolo` and the compiler\'s built-in methods; do not edit.',
    'One line for each `pub` function, type and method, with the start of its comment. `static` marks',
    'what is called on the type (`Array.filled(3, 0)`); a parameter with `!` is changed by the call.',
    '',
    '## built into the compiler',
    '',
    '```',
    ...builtinEntries(),
    '```'
  ];
  const files = sources(path.join(root, 'std'));
  files.sort((a, b) => (path.basename(b) === 'prelude.yolo') - (path.basename(a) === 'prelude.yolo') || a.localeCompare(b));
  for (const file of files) {
    const found = moduleEntries(file);
    if (found.out.length === 0) continue;
    lines.push('', `## ${found.name}`, '', '```', ...found.out, '```');
  }
  return lines.join('\n') + '\n';
}

// The entries of one module ("std/grant") or of the compiler's own methods, with comments
// up to `most` characters: for tools/manual.js.
function entriesOf(name, most) {
  commentAbove.most = most;
  const found = moduleEntries(path.join(root, `${name}.yolo`)).out;
  commentAbove.most = 160;
  return found;
}

module.exports = { entriesOf, builtinEntries, sources };
if (require.main !== module) return;

const text = reference();
if (process.argv.includes('--check')) {
  const have = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  if (have !== text) fail('std/REFERENCE.md is not up to date: run node tools/reference.js');
  console.log(`std/REFERENCE.md is up to date (${text.split('\n').length} lines)`);
} else {
  fs.writeFileSync(outFile, text);
  console.log(`std/REFERENCE.md: ${text.split('\n').length} lines`);
}
