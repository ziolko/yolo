// Syntax tree from the compiler's parser, for JS tools.
//
// The compiler (build/debug, module compiler/debug) prints the tree as
// S-expressions; this file turns them into objects { k, line, ... }.
//
//   parseModule(source)   -> { imports: [], items: [...] }
//   parseFragment(source) -> [declarations and statements]
//
// A syntax error is a LangError exception with fields code, line, column, message.
'use strict';

const fs = require('fs');
const path = require('path');
const { build, compilerPath } = require('./compile');
const { run } = require('./front');

const root = path.join(__dirname, '..');
const debugProgram = path.join(root, 'build', 'debug');

class LangError extends Error {
  constructor(code, line, column, message, file) {
    super(message);
    this.code = code;
    this.line = line;
    this.column = column;
    this.file = file;
  }

  format() {
    return `${this.code} ${this.file}:${this.line}:${this.column} ${this.message}`;
  }
}

// Module compiler/debug built with the current compiler on first use
// and after every change of the compiler.
let ready = false;
function debugModule() {
  if (ready) return debugProgram;
  const compiler = compilerPath();
  if (!fs.existsSync(compiler)) throw new Error(`missing ${path.relative(root, compiler)}: run node tools/bootstrap.js`);
  const stale = !fs.existsSync(debugProgram) || fs.statSync(debugProgram).mtimeMs < fs.statSync(compiler).mtimeMs;
  if (stale) {
    const built = build(root, 'compiler/debug', debugProgram);
    if (!built.ok) throw new Error(`compiler/debug does not build: ${built.error || built.diagnostics.join('\n')}`);
  }
  ready = true;
  return debugProgram;
}

// Raw result of an entry point in compiler/debug.yolo (lexDump, parseDump, fragmentDump).
function dump(entry, source, prefix = []) {
  const input = Buffer.concat([Buffer.from(prefix), Buffer.from(source, 'utf8')]);
  const result = run(debugModule(), [entry], input);
  if (result.status !== 0) throw new Error(`compiler/debug ${entry}: ${(result.stderr || '').toString().trim() || result.error}`);
  return result.stdout.toString('utf8');
}

// --- S-expressions ---

// A list is an array; an atom is a string. The first atom of a list carries the tag and line: "match@12".
function read(text) {
  const tokens = text.match(/[()]|[^\s()]+/g) || [];
  let i = 0;
  const one = () => {
    const t = tokens[i++];
    if (t !== '(') return t;
    const list = [];
    while (tokens[i] !== ')') list.push(one());
    i++;
    return list;
  };
  const out = [];
  while (i < tokens.length) out.push(one());
  return out;
}

function head(list) {
  const first = list[0];
  if (typeof first !== 'string') return { tag: '', line: 0 };
  const at = first.lastIndexOf('@');
  return at < 0 ? { tag: first, line: 0 } : { tag: first.slice(0, at), line: Number(first.slice(at + 1)) };
}

const optional = (x, convert) => (x === '-' ? null : convert(x));

function type(s) {
  if (s[0] === 'M') return { ...type(s[1]), mut: true };
  if (s[0] === 'TF') return { k: 'tfunc', params: s[1].map(type), ret: type(s[2]) };
  const dot = s[1].indexOf('.');
  return { k: 'tname', mod: dot < 0 ? null : s[1].slice(0, dot), name: dot < 0 ? s[1] : s[1].slice(dot + 1), args: s.slice(2).map(type) };
}

// The text of code points, in pieces: spreading all of a long string literal (such as
// the Brotli dictionary) as arguments overflows the stack.
function textOf(codes) {
  let out = '';
  for (let i = 0; i < codes.length; i += 8192) out += String.fromCodePoint(...codes.slice(i, i + 8192).map(Number));
  return out;
}

function pattern(s) {
  if (s === '_') return { k: 'wild' };
  const { tag, line } = head(s);
  switch (tag) {
    case 'bind': return { k: 'bind', name: s[1] };
    case 'pbool': return { k: 'plit', v: s[1] === 'true' };
    case 'pint': return { k: 'plit', v: BigInt(s[1]) };
    case 'pchar': return { k: 'plit', v: { t: 'char', v: Number(s[1]) } };
    case 'pstr': return { k: 'plit', v: textOf(s.slice(1)) };
    case 'pvariant': return { k: 'pvariant', mod: optional(s[1], (x) => x), name: s[2], args: s.slice(3).map(pattern), line };
    // [a, ..rest, z]: args are the elements and the rest in written order (M147, M148)
    case 'parray': return { k: 'parray', args: s.slice(1).map((x) => (Array.isArray(x) && head(x).tag === 'rest' ? pattern(x[1]) : pattern(x))), line };
    default: throw new Error(`unknown pattern ${tag}`);
  }
}

function block(s) {
  return { k: 'block', stmts: s.slice(1).map(stmt), line: head(s).line };
}

function expr(s) {
  const { tag, line } = head(s);
  switch (tag) {
    case 'int': case 'float': case 'char': case 'unit': case 'self': return { k: tag, line };
    case 'bool': return { k: 'bool', v: s[1] === 'true', line };
    case 'name': case 'upper': return { k: tag, name: s[1], line };
    case 'str': return { k: 'str', parts: s.slice(1).map((p) => (head(p).tag === 'text' ? textOf(p.slice(1)) : expr(p))), line };
    case 'array': return { k: 'array', items: s.slice(1).map(expr), line };
    case 'map': return { k: 'map', entries: s.slice(1).map((e) => ({ key: expr(e[0]), value: expr(e[1]) })), line };
    case 'block': return block(s);
    case 'match': {
      const rest = s.slice(1);
      const isArm = (x) => head(x).tag === 'arm';
      const arms = rest.filter(isArm).map((a) => {
        const alts = a.slice(1, -2).map((alt) => alt.slice(1).map(pattern));
        return { alts, guard: optional(a[a.length - 2], expr), body: expr(a[a.length - 1]), line: head(a).line };
      });
      return { k: 'match', scrutinees: rest.filter((x) => !isArm(x)).map(expr), arms, line };
    }
    case 'if': return { k: 'if', cond: expr(s[1]), then: block(s[2]), else: optional(s[3], expr), line };
    case 'lambda': return { k: 'lambda', params: s[1], body: expr(s[2]), line };
    case 'bin': return { k: 'bin', op: s[1], left: expr(s[2]), right: expr(s[3]), line };
    case 'un': return { k: 'un', op: s[1], expr: expr(s[2]), line };
    // a == P (M149): the value tested against a pattern
    case 'test': return { k: 'test', expr: expr(s[1]), pattern: pattern(s[2]), line };
    case 'call': return { k: 'call', callee: expr(s[1]), targs: s[2].map(type), args: s[3].map((a) => ({ name: optional(a[1], (x) => x), expr: expr(a[2]) })), line };
    case 'member': return { k: 'member', obj: expr(s[1]), name: s[2], line };
    // target->method: a message to an actor; for tools it is also a member access.
    case 'send': return { k: 'member', obj: expr(s[1]), name: s[2], line, send: true };
    case 'try': return { k: 'try', expr: expr(s[1]), line };
    case 'return': return { k: 'return', expr: expr(s[1]), line };
    case 'spawn': case 'await': case 'async': return { k: 'un', op: tag, expr: expr(s[1]), line };
    case 'copy': return { k: 'copy', callee: expr(s[1]), targs: s[2].map(type), expr: expr(s[3]), fields: s.slice(4).map((f) => ({ name: f[0], expr: expr(f[1]) })), line };
    default: throw new Error(`unknown expression ${tag}`);
  }
}

function stmt(s) {
  const { tag, line } = head(s);
  switch (tag) {
    case 'let': case 'let!': return { k: 'let', name: s[1], type: optional(s[2], type), expr: expr(s[3]), line };
    case 'set': return { k: 'assign', local: true, name: s[1], op: s[2], expr: expr(s[3]), line };
    case 'defer': return { k: 'defer', body: block(s[1]), line };
    case 'assign': return { k: 'assign', name: s[1], op: s[2], expr: expr(s[3]), line };
    case 'for': {
      const range = optional(s[4], (r) => ({ inclusive: r[1] === 'incl', to: optional(r[2], expr) }));
      // A name, _, or a pattern every element matches (M150).
      const pat = Array.isArray(s[1]) ? pattern(s[1]) : s[1] === '_' ? { k: 'wild' } : { k: 'bind', name: s[1] };
      return { k: 'for', pat, type: optional(s[2], type), from: expr(s[3]), range, cond: optional(s[5], expr), body: block(s[6]), line };
    }
    default: return expr(s);
  }
}

const typeParams = (s) => s.map((p) => ({ name: p[1], bound: optional(p[2], type) }));
const params = (s) => s.map((p) => ({ name: p[1], type: type(p[2]) }));

function func(s) {
  const { line } = head(s);
  return { k: 'func', static: s[1] === 'static', pub: s[1].split('+')[0] === 'pub', async: s[1].endsWith('+async'), name: s[2], tparams: typeParams(s[3]), params: params(s[4]), ret: optional(s[5], type), body: optional(s[6], block), line };
}

function item(s) {
  const { tag, line } = head(s);
  switch (tag) {
    case 'func': return func(s);
    case 'import': return { k: 'import', path: s[1], line };
    // "(const pub@3 name type expression)": the tag is two atoms.
    case 'const': {
      const at = head([s[1]]);
      return { k: 'const', pub: at.tag === 'pub', name: s[2], type: optional(s[3], type), expr: expr(s[4]), line: at.line };
    }
    case 'struct': return { k: 'struct', name: s[2], fields: s.slice(4).map((f) => { const at = f[1] === 'pub' ? 2 : 1; return { name: f[at], isPub: at === 2, type: type(f[at + 1]), default: optional(f[at + 2], expr) }; }), line };
    case 'enum': return { k: 'enum', name: s[2], line };
    case 'trait': return { k: 'trait', name: s[2], sigs: s.slice(4).map(func), line };
    case 'impl': {
      const members = s.slice(4).map((m) => (head(m).tag === 'init' ? { k: 'init', params: params(m[1]), body: block(m[2]), line: head(m).line } : func(m)));
      return { k: 'impl', tparams: typeParams(s[1]), trait: optional(s[2], type), type: type(s[3]), members, line };
    }
    default: return stmt(s);
  }
}

function parse(entry, source, file) {
  const text = dump(entry, source);
  const error = /^error (E\d{4}) (\d+):(\d+) ?(.*)$/.exec(text);
  if (error) throw new LangError(error[1], Number(error[2]), Number(error[3]), error[4], file);
  return read(text).map(item);
}

function parseModule(source, file) {
  const all = parse('parseDump', source, file);
  return { imports: all.filter((x) => x.k === 'import'), items: all.filter((x) => x.k !== 'import') };
}

const parseFragment = (source, file) => parse('fragmentDump', source, file);

module.exports = { parseModule, parseFragment, dump, LangError };
