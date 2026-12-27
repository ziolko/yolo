// Where a program spends its time, with the program's own names (M241).
//
//   node tools/profile.js [--top N] [--ll FILE] PROGRAM ARGS...
//
// Runs PROGRAM under macOS `sample` (one sample a millisecond) until it ends, then names
// its functions from the table of labels the compiler puts in every program
// (@lang_func_names, in PROGRAM.ll or --ll) and prints, by function, the time spent in it
// (self) and under it (total), and the self time by module. Functions of the runtime and
// the system keep their symbol names.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const args = process.argv.slice(2);
let top = 40;
let llFile = null;
while (args.length && args[0].startsWith('--')) {
  const flag = args.shift();
  if (flag === '--top') top = Number(args.shift());
  else if (flag === '--ll') llFile = args.shift();
  else { console.error(`unknown flag ${flag}`); process.exit(2); }
}
if (!args.length) { console.error('node tools/profile.js [--top N] [--ll FILE] PROGRAM ARGS...'); process.exit(2); }
const program = args[0];
llFile = llFile || `${program}.ll`;

// label -> name as the compiler keeps it.
function labels() {
  const found = new Map();
  if (!fs.existsSync(llFile)) { console.error(`no ${llFile}: functions stay unnamed (give --ll)`); return found; }
  const text = fs.readFileSync(llFile, 'latin1');
  const at = text.indexOf('@lang_func_names = constant');
  if (at < 0) return found;
  const start = text.indexOf('c"', at) + 2;
  const end = text.indexOf('\\00"', start);
  const raw = text.slice(start, end).replace(/\\([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const table = Buffer.from(raw, 'latin1').toString('utf8');
  for (const line of table.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) found.set(line.slice(0, tab), line.slice(tab + 1));
  }
  return found;
}

const names = labels();

// The name for people, as the runtime's shownName gives it.
function shown(name, depth = 0) {
  if (name.startsWith('in:') && depth < 4) {
    const end = name.indexOf(':', 3);
    const outer = names.get(end < 0 ? name.slice(3) : name.slice(3, end));
    return `a closure in ${outer ? shown(outer, depth + 1) : name}`;
  }
  const method = name.indexOf('::m:');
  if (method >= 0) {
    const owner = name.slice(0, method);
    const dot = name.indexOf('.', method);
    const rest = (dot < 0 ? '' : name.slice(dot + 1)).split('<')[0];
    const module = owner.slice(0, owner.indexOf(':'));
    let type = owner.slice(owner.indexOf(':') + 1).split('<')[0];
    type = type.slice(type.lastIndexOf(':') + 1);
    return `${type}.${rest} (${module})`;
  }
  if (name.startsWith('f:')) {
    const rest = name.slice(2).split('<')[0];
    const colon = rest.lastIndexOf(':');
    return colon < 0 ? rest : `${rest.slice(colon + 1)} (${rest.slice(0, colon)})`;
  }
  return name;
}

// A symbol from `sample` -> the name shown and the module it is counted under.
function frame(symbol) {
  const mark = symbol.match(/(?:^|_)f\.([A-Za-z0-9_.$]+)/);
  if (mark) {
    const name = names.get(mark[1]);
    if (name) {
      const text = shown(name);
      const module = text.match(/\(([^)]*)\)$/);
      return { text, module: module ? module[1] : text.startsWith('a closure in ') ? (text.match(/\(([^)]*)\)$/) || [, 'closures'])[1] : 'program' };
    }
  }
  return { text: symbol, module: /^(lang_|rt_|drop_|release_|new\.|host_|allocate)/.test(symbol) ? 'runtime' : 'system' };
}

const out = path.join(require('os').tmpdir(), `profile-${process.pid}.txt`);
const child = spawn(program, args.slice(1), { stdio: ['ignore', 'ignore', 'inherit'] });
const sampler = spawn('sample', [String(child.pid), '3600', '1', '-mayDie', '-f', out], { stdio: 'ignore' });
child.on('exit', () => {
  sampler.on('exit', () => report(fs.readFileSync(out, 'utf8')));
  setTimeout(() => sampler.kill('SIGINT'), 200);
});

// Threads waiting (for input, a timer, work, a lock): not time the program spends.
const idle = /^(poll|kevent\w*|__workq_kernreturn|__psynch_\w+|semaphore_\w+|mach_msg\w*|__select|__semwait\w*|nanosleep|__sigsuspend|read|__read_nocancel|__wait4\w*)$/;

function report(text) {
  const graph = text.slice(text.indexOf('Call graph:'), text.indexOf('Total number in stack'));
  const self = new Map();
  const total = new Map();
  const modules = new Map();
  let all = 0;
  // A line: the column of its count is its depth.
  const stack = [];
  const lines = graph.split('\n').map(line => line.match(/^([\s+!:|]*)(\d+) (.+?)(?:  \(in [^)]*\))?(?: \+ \d+)?(?:,.*)?  \[.*$/) || line.match(/^([\s+!:|]*)(\d+) (\S.*)$/)).filter(Boolean);
  const nodes = lines.map(m => ({ depth: m[1].length, count: Number(m[2]), symbol: m[3].trim() }));
  // A node's own samples: its count less its children's, in one pass with a stack of parents.
  const parents = [];
  for (const node of nodes) {
    node.own = node.count;
    while (parents.length && parents[parents.length - 1].depth >= node.depth) parents.pop();
    if (parents.length) parents[parents.length - 1].own -= node.count;
    parents.push(node);
  }
  const onStack = new Map();     // name -> how many frames of the stack have it
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    while (stack.length && stack[stack.length - 1].depth >= node.depth) {
      const gone = stack.pop();
      onStack.set(gone.text, onStack.get(gone.text) - 1);
    }
    const f = frame(node.symbol);
    const own = node.own;
    // Samples that end in a wait are taken off this node and all above it.
    const waiting = idle.test(node.symbol) ? own : 0;
    if (waiting > 0) for (const above of stack) above.idle += waiting;
    node.idle = waiting;
    if (own > 0 && waiting === 0) {
      self.set(f.text, (self.get(f.text) || 0) + own);
      modules.set(f.module, (modules.get(f.module) || 0) + own);
    }
    stack.push({ depth: node.depth, text: f.text, node, counted: !onStack.get(f.text) });
    onStack.set(f.text, (onStack.get(f.text) || 0) + 1);
    node.entry = stack[stack.length - 1];
    node.entry.idle = 0;
  }
  // Total time: a node's samples less those that end in a wait below it.
  for (const node of nodes) {
    const busy = node.count - (node.entry.idle || 0) - (node.idle || 0);
    if (node.entry.counted && busy > 0) total.set(node.entry.text, (total.get(node.entry.text) || 0) + busy);
  }
  all = [...self.values()].reduce((sum, n) => sum + n, 0);
  const pct = n => `${(100 * n / all).toFixed(1).padStart(5)}%`;
  const list = (title, map) => {
    console.log(`\n${title}`);
    for (const [name, n] of [...map].sort((a, b) => b[1] - a[1]).slice(0, top)) console.log(`${pct(n)} ${String(n).padStart(7)}  ${name}`);
  };
  console.log(`${all} busy samples (1 ms each, all threads; samples of threads waiting are left out)`);
  list('self time by module', modules);
  list('self time by function', self);
  list('total time (in it and under it) by function', total);
  fs.unlinkSync(out);
}
