// Measurements of code shape (form rules, step 1: report only, no enforcement).
// Counts on the syntax tree from the compiler's parser (tools/tree.js), in std/ and compiler/.
//
// node tools/complexity.js
//
// Output: build/complexity-report.md and build/complexity.json.
'use strict';

const fs = require('fs');
const path = require('path');
const { parseModule } = require('./tree');

const root = path.join(__dirname, '..');
const DIRS = ['compiler', 'std'];
const WORST = 20;
const HINTS = 10;
// The block stands as a statement inside another block: its result is not used.
const UNUSED = 'unused';

// --- helpers: types and node children ---

function showType(t) {
  if (!t) return null;
  if (t.k === 'tfunc') return `(${t.params.map(showType).join(', ')}) -> ${showType(t.ret)}`;
  const args = t.args && t.args.length > 0 ? `<${t.args.map(showType).join(', ')}>` : '';
  return `${t.mod ? `${t.mod}.` : ''}${t.name}${args}`;
}

// Type of a let without annotation: a literal or a constructor with a full type.
function letType(stmt) {
  if (stmt.type) return showType(stmt.type);
  const e = stmt.expr;
  switch (e.k) {
    case 'int': return 'Int';
    case 'float': return 'Float';
    case 'str': return 'String';
    case 'bool': return 'Bool';
    case 'char': return 'Char';
    case 'call':
      if (e.callee.k === 'upper') {
        const targs = e.targs && e.targs.length > 0 ? `<${e.targs.map(showType).join(', ')}>` : '';
        return `${e.callee.name}${targs}`;
      }
      return null;
    default: return null;
  }
}

// Child expressions of a node that does not open its own block.
function children(node) {
  switch (node.k) {
    case 'str': return node.parts.filter((p) => typeof p !== 'string');
    case 'array': return node.items;
    case 'map': return node.entries.flatMap((e) => [e.key, e.value]);
    case 'bin': return [node.left, node.right];
    case 'un': case 'try': case 'return': case 'test': return [node.expr];
    case 'call': return [node.callee, ...node.args.map((a) => a.expr)];
    case 'copy': return [node.callee, node.expr, ...node.fields.map((f) => f.expr)];
    case 'member': return [node.obj];
    default: return [];
  }
}

function patternNames(p, out) {
  if (p.k === 'bind') out.push(p.name);
  if (p.k === 'pvariant' || p.k === 'parray') (p.args || []).forEach((a) => patternNames(a, out));
  return out;
}

// Number of && and || in a condition; does not enter closures or blocks.
function logicOps(e) {
  if (!e || ['lambda', 'block', 'match', 'if'].includes(e.k)) return 0;
  const own = e.k === 'bin' && (e.op === '&&' || e.op === '||') ? 1 : 0;
  return own + children(e).reduce((n, c) => n + logicOps(c), 0);
}

function lastLine(node) {
  let max = 0;
  const seen = (n) => {
    if (n === null || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(seen); return; }
    if (typeof n.line === 'number' && n.line > max) max = n.line;
    for (const key of Object.keys(n)) if (key !== 'src' && key !== 'cached') seen(n[key]);
  };
  seen(node);
  return max;
}

// --- measuring one function ---

// env: name -> { type: string or null, from: where the name comes from }
function measureFunction(file, name, params, ret, bodyNode, typeParams, out) {
  const fn = { file, line: bodyNode.line, name, depth: 0, statements: 0, params: params.length };
  const deeper = (depth) => { if (depth > fn.depth) fn.depth = depth; return depth; };
  const stack = [];
  const condition = (e, kind, line) => out.conditions.push({ file, line, name, kind, value: logicOps(e) });

  // An inner block or a function body. Returns the statement count including nested ones.
  const body = (node, depth, env, expect, kind) => {
    const stmts = node.k === 'block' ? node.stmts : [node];
    const scope = new Map(env);
    let count = 0;
    const frame = { inner: 0 };
    if (kind) stack.push(frame);
    stmts.forEach((stmt, i) => {
      const isLast = i === stmts.length - 1;
      count += 1 + walk(stmt, depth, scope, isLast ? expect : UNUSED);
      if (stmt.k === 'let') scope.set(stmt.name, { type: letType(stmt), from: 'let' });
    });
    // To the enclosing block: a match arm does not count at all (it is a separate
    // block), and a block with one statement is an expression, not a sequence of steps.
    const passed = kind === 'match arm' || count === 1 ? 0 : count;
    if (kind) {
      stack.pop();
      for (const outer of stack) if (count > outer.inner) outer.inner = count;
      out.blocks.push({
        file, line: node.line, endLine: Math.max(lastLine(node), node.line), name, kind, value: count, inner: frame.inner,
        hint: { node, env, expect, typeParams },
      });
    }
    return kind ? passed : count;
  };

  const ifChain = (node, depth, env, expect) => {
    condition(node.cond, 'if', node.line);
    let n = walk(node.cond, depth - 1, env, null);
    n += body(node.then, depth, env, expect, 'if branch');
    if (node.else) {
      // else if is the same level, not the next one.
      n += node.else.k === 'if' ? ifChain(node.else, depth, env, expect) : body(node.else, depth, env, expect, 'else branch');
    }
    return n;
  };

  // Returns the statement count in blocks nested in the node.
  const walk = (node, depth, env, expect) => {
    switch (node.k) {
      case 'let': return walk(node.expr, depth, env, node.type ? showType(node.type) : null);
      case 'assign': return walk(node.expr, depth, env, null);
      case 'block': return body(node, depth, env, expect, null);
      case 'defer': return body(node.body, deeper(depth + 1), env, 'Unit', null);
      case 'for': {
        let n = walk(node.from, depth, env, null);
        if (node.range && node.range.to) n += walk(node.range.to, depth, env, null);
        const inner = new Map(env);
        if (node.pat.k === 'bind') inner.set(node.pat.name, { type: showType(node.type), from: 'for' });
        else for (const bound of patternNames(node.pat, [])) inner.set(bound, { type: null, from: 'pattern' });
        if (node.cond) {
          condition(node.cond, 'while', node.line);
          n += walk(node.cond, depth, inner, null);
        }
        return n + body(node.body, deeper(depth + 1), inner, 'Unit', 'for body');
      }
      case 'match': {
        let n = node.scrutinees.reduce((sum, s) => sum + walk(s, depth, env, null), 0);
        const d = deeper(depth + 1);
        for (const arm of node.arms) {
          const inner = new Map(env);
          for (const p of arm.alts[0]) for (const bound of patternNames(p, [])) inner.set(bound, { type: null, from: 'pattern' });
          if (arm.guard) {
            condition(arm.guard, 'guard', arm.line);
            n += walk(arm.guard, depth, inner, null);
          }
          n += body(arm.body, d, inner, expect, 'match arm');
        }
        return n;
      }
      case 'if': return ifChain(node, deeper(depth + 1), env, expect);
      case 'lambda': {
        const inner = new Map(env);
        for (const p of node.params) if (p !== '_') inner.set(p, { type: null, from: 'closure parameter' });
        if (node.body.k === 'block') return body(node.body, deeper(depth + 1), inner, null, 'closure body');
        return walk(node.body, depth, inner, null);
      }
      default: return children(node).reduce((sum, c) => sum + walk(c, depth, env, null), 0);
    }
  };

  const env = new Map(params.map((p) => [p.name, { type: showType(p.type), from: 'parameter' }]));
  fn.statements = body(bodyNode, 0, env, ret ? showType(ret) : 'Unit', null);
  out.functions.push(fn);
}

function measureModule(file, ast, out) {
  for (const item of ast.items) {
    if (item.k === 'func' && item.body) {
      measureFunction(file, item.name, item.params, item.ret, item.body, item.tparams.map((p) => p.name), out);
    }
    if (item.k === 'impl') {
      const owner = item.type.name;
      const outer = item.tparams.map((p) => p.name);
      for (const m of item.members) {
        if (m.k === 'init') measureFunction(file, `${owner}.init`, m.params, null, m.body, outer, out);
        if (m.k === 'func' && m.body) {
          measureFunction(file, `${owner}.${m.name}`, m.params, m.ret, m.body, [...outer, ...m.tparams.map((p) => p.name)], out);
        }
      }
    }
  }
}

// --- hint: what is needed to extract a block ---

function hintFor(block) {
  const { node, env, expect, typeParams } = block.hint;
  const used = [];
  let usesSelf = false;
  let hasTry = false;
  let hasDefer = false;
  const scan = (n, bound, inLambda) => {
    switch (n.k) {
      case 'name':
        if (!bound.has(n.name) && env.has(n.name) && !used.includes(n.name)) used.push(n.name);
        return;
      case 'self': usesSelf = true; return;
      case 'assign': usesSelf = true; scan(n.expr, bound, inLambda); return;
      case 'try': case 'return': if (!inLambda) hasTry = true; scan(n.expr, bound, inLambda); return;
      case 'let': scan(n.expr, bound, inLambda); return;
      case 'defer': if (!inLambda) hasDefer = true; scanBody(n.body, bound, inLambda); return;
      case 'block': scanBody(n, bound, inLambda); return;
      case 'for': {
        scan(n.from, bound, inLambda);
        if (n.range && n.range.to) scan(n.range.to, bound, inLambda);
        const inner = new Set(bound);
        for (const bound of patternNames(n.pat, [])) inner.add(bound);
        if (n.cond) scan(n.cond, inner, inLambda);
        scanBody(n.body, inner, inLambda);
        return;
      }
      case 'match':
        n.scrutinees.forEach((s) => scan(s, bound, inLambda));
        for (const arm of n.arms) {
          const inner = new Set(bound);
          for (const p of arm.alts[0]) patternNames(p, []).forEach((x) => inner.add(x));
          if (arm.guard) scan(arm.guard, inner, inLambda);
          scanBody(arm.body, inner, inLambda);
        }
        return;
      case 'if':
        scan(n.cond, bound, inLambda);
        scanBody(n.then, bound, inLambda);
        if (n.else) scanBody(n.else, bound, inLambda);
        return;
      case 'lambda': {
        const inner = new Set(bound);
        n.params.forEach((p) => inner.add(p));
        scanBody(n.body, inner, true);
        return;
      }
      default: children(n).forEach((c) => scan(c, bound, inLambda));
    }
  };
  const scanBody = (n, bound, inLambda) => {
    if (n.k !== 'block') { scan(n, bound, inLambda); return; }
    const inner = new Set(bound);
    for (const stmt of n.stmts) {
      scan(stmt, inner, inLambda);
      if (stmt.k === 'let') inner.add(stmt.name);
    }
  };
  scanBody(node, new Set(), false);

  const variables = used.map((name) => ({ name, type: env.get(name).type, from: env.get(name).from }));
  const result = expect === null ? null : expect;
  const paramText = variables.map((v) => `${v.name}: ${v.type === null ? '?' : v.type}`).join(', ');
  const resultText = result === null ? ' -> ?' : result === 'Unit' || result === UNUSED ? '' : ` -> ${result}`;
  const usedTypeParams = typeParams.filter((t) => new RegExp(`\\b${t}\\b`).test(`${paramText}${resultText}`));
  const generics = usedTypeParams.length > 0 ? `<${usedTypeParams.join(', ')}>` : '';
  return {
    file: block.file, line: block.line, endLine: block.endLine, function: block.name, kind: block.kind, statements: block.value,
    variables, usesSelf, result, hasTry, hasDefer,
    unknownTypes: variables.filter((v) => v.type === null).map((v) => v.name),
    signature: `func <name>${generics}(${paramText})${resultText}`,
  };
}

// --- statistics ---

const byWorst = (a, b) => b.value - a.value || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.name < b.name ? -1 : 1));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

function stats(items) {
  const values = items.map((x) => x.value).sort((a, b) => a - b);
  const distribution = {};
  for (const v of values) distribution[v] = (distribution[v] || 0) + 1;
  return {
    count: values.length,
    distribution,
    percentiles: { p50: percentile(values, 50), p90: percentile(values, 90), p95: percentile(values, 95), p99: percentile(values, 99) },
    max: values.length > 0 ? values[values.length - 1] : 0,
  };
}

// Candidate limits: the percentile value; a violation is a value greater than the limit.
function thresholds(items, st) {
  const over = (limit) => items.filter((x) => x.value > limit).length;
  const row = (label, p, limit) => ({ label, percentile: p, limit, over: over(limit), percent: Number(((100 * over(limit)) / Math.max(1, items.length)).toFixed(2)) });
  const mild = st.percentiles.p99;
  const sharp = st.percentiles.p90;
  // With small values percentiles 95 and 90 give the same bound; the medium
  // limit is then an intermediate value.
  const middle = st.percentiles.p95 === sharp && mild - sharp >= 2 ? sharp + 1 : st.percentiles.p95;
  return [row('mild', 99, mild), row('medium', 95, middle), row('sharp', 90, sharp)];
}

// --- report ---

function distributionTable(st, what) {
  const keys = Object.keys(st.distribution).map(Number).sort((a, b) => a - b);
  return [`| Value | ${what} |`, '| ---: | ---: |', ...keys.map((k) => `| ${k} | ${st.distribution[k]} |`)].join('\n');
}

function worstTable(list, withKind) {
  const head = withKind ? '| File | Line | Function | Block kind | Value |\n| --- | ---: | --- | --- | ---: |' : '| File | Line | Function | Value |\n| --- | ---: | --- | ---: |';
  return [head, ...list.map((x) => (withKind ? `| ${x.file} | ${x.line} | ${x.name} | ${x.kind} | ${x.value} |` : `| ${x.file} | ${x.line} | ${x.name} | ${x.value} |`))].join('\n');
}

function measureSection(title, what, items, st, th, withKind) {
  const p = st.percentiles;
  return [
    `## ${title}`, '',
    `Measured: ${st.count}. Percentiles: p50 = ${p.p50}, p90 = ${p.p90}, p95 = ${p.p95}, p99 = ${p.p99}, maximum = ${st.max}.`, '',
    '### Candidate limits', '',
    'A violation is a value greater than the limit. When percentiles 95 and 90 give the same bound, the medium limit is an intermediate value.', '',
    '| Limit | Percentile | Bound | Exceeded | Percent |', '| --- | ---: | ---: | ---: | ---: |',
    ...th.map((t) => `| ${t.label} | ${t.percentile} | ${t.limit} | ${t.over} | ${t.percent}% |`), '',
    '### Distribution', '', distributionTable(st, what), '',
    `### ${WORST} worst cases`, '', worstTable(items.slice().sort(byWorst).slice(0, WORST), withKind), '',
  ].join('\n');
}

function hintText(h, i) {
  const lines = [`### ${i + 1}. ${h.file}:${h.line}–${h.endLine}, ${h.kind} in \`${h.function}\` (statements: ${h.statements})`, ''];
  lines.push(`- Block to extract: ${h.file}, lines ${h.line}–${h.endLine}, ${h.kind}.`);
  if (h.variables.length === 0) lines.push('- Variables from the enclosing scope: none.');
  else {
    lines.push('- Variables from the enclosing scope:');
    for (const v of h.variables) {
      lines.push(v.type === null ? `  - \`${v.name}\`: type unknown without type checking (${v.from})` : `  - \`${v.name}: ${v.type}\` (${v.from})`);
    }
  }
  lines.push(h.usesSelf ? '- The block uses `self`: the extracted function must be a method.' : '- The block does not use `self`: it can be a free function.');
  if (h.result === null) lines.push('- Result type: unknown without type checking.');
  else if (h.result === UNUSED) lines.push('- Result type: the block stands as a statement, its result is not used; the extracted function returns no value.');
  else lines.push(`- Result type: \`${h.result}\`.`);
  if (h.hasTry) lines.push('- Note: the block contains `?`; the extracted function must return `Result` with the same error type.');
  if (h.hasDefer) lines.push('- Note: the block contains `defer`; it will run when the new function ends, not the current one.');
  lines.push(`- Proposed signature: \`${h.signature}\`${h.usesSelf ? ' as a method' : ''}.`);
  return lines.join('\n');
}

function main() {
  const files = DIRS.flatMap((dir) => fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.yolo')).map((f) => `${dir}/${f}`)).sort();
  const out = { functions: [], blocks: [], conditions: [] };
  for (const file of files) measureModule(file, parseModule(fs.readFileSync(path.join(root, file), 'utf8'), file), out);

  const depth = out.functions.map((f) => ({ file: f.file, line: f.line, name: f.name, value: f.depth }));
  const length = out.functions.map((f) => ({ file: f.file, line: f.line, name: f.name, value: f.statements }));
  const params = out.functions.map((f) => ({ file: f.file, line: f.line, name: f.name, value: f.params }));
  const blocks = out.blocks.map((b) => ({ file: b.file, line: b.line, name: b.name, kind: b.kind, value: b.value }));
  const sDepth = stats(depth);
  const sLength = stats(length);
  const sBlocks = stats(blocks);
  const sBig = stats(blocks.filter((b) => b.value > 1));
  const sParams = stats(params);
  const sCond = stats(out.conditions);
  const tDepth = thresholds(depth, sDepth);
  const tLength = thresholds(length, sLength);
  const tBlocks = thresholds(blocks, sBlocks);
  const hints = out.blocks.slice().sort(byWorst).slice(0, HINTS).map(hintFor);
  const worst = (list) => list.slice().sort(byWorst).slice(0, WORST);

  const json = {
    files,
    depth: { ...sDepth, thresholds: tDepth, worst: worst(depth) },
    functionLength: { ...sLength, thresholds: tLength, worst: worst(length) },
    blockLength: { ...sBlocks, thresholds: tBlocks, worst: worst(blocks), withoutSingleStatement: { count: sBig.count, percentiles: sBig.percentiles } },
    params: { count: sParams.count, distribution: sParams.distribution, max: sParams.max },
    conditionOperators: { count: sCond.count, distribution: sCond.distribution, max: sCond.max },
    hints,
  };

  const big = sBig.percentiles;
  const md = [
    '# Code complexity report', '',
    `Scope: ${files.length} files from \`compiler/\` and \`std/\`, ${out.functions.length} functions and methods, ${out.blocks.length} inner blocks.`,
    'Counted on the syntax tree from the compiler\'s parser. The report enforces nothing.', '',
    measureSection('Measure 1: function nesting depth', 'Functions', depth, sDepth, tDepth, false),
    measureSection('Measure 2: function length (statements)', 'Functions', length, sLength, tLength, false),
    measureSection('Measure 3: inner block length', 'Blocks', blocks, sBlocks, tBlocks, true),
    `Without single-statement blocks (${sBig.count} remain): p50 = ${big.p50}, p90 = ${big.p90}, p95 = ${big.p95}, p99 = ${big.p99}.`, '',
    '## Measure 4: function parameter count', '', `Maximum: ${sParams.max}.`, '', distributionTable(sParams, 'Functions'), '',
    '## Measure 5: number of `&&` and `||` in one condition', '',
    `Conditions: \`if\`, \`while\` in \`for\`, \`match\` arm guard. Measured: ${sCond.count}. Maximum: ${sCond.max}.`, '',
    distributionTable(sCond, 'Conditions'), '',
    `## Sample hints: ${HINTS} longest inner blocks`, '',
    hints.map(hintText).join('\n\n'), '',
  ].join('\n');

  fs.mkdirSync(path.join(root, 'build'), { recursive: true });
  fs.writeFileSync(path.join(root, 'build', 'complexity-report.md'), md);
  fs.writeFileSync(path.join(root, 'build', 'complexity.json'), `${JSON.stringify(json, null, 2)}\n`);
  console.log(`functions: ${out.functions.length}, inner blocks: ${out.blocks.length}, conditions: ${out.conditions.length}`);
  console.log('saved build/complexity-report.md and build/complexity.json');
}

// node tools/complexity.js --list depth=5 block=20 params=6
// prints violations at the given limits: only the innermost block,
function list(limits) {
  const files = DIRS.flatMap((dir) => fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.yolo')).map((f) => `${dir}/${f}`)).sort();
  const out = { functions: [], blocks: [], conditions: [] };
  for (const file of files) measureModule(file, parseModule(fs.readFileSync(path.join(root, file), 'utf8'), file), out);
  const show = (label, items) => {
    console.log(`${label}: ${items.length}`);
    for (const x of items.sort(byWorst)) console.log(`  ${x.file}:${x.line} ${x.name}${x.kind ? ` (${x.kind})` : ''} = ${x.value}`);
  };
  if (limits.depth !== undefined) show(`depth > ${limits.depth}`, out.functions.filter((f) => f.depth > limits.depth).map((f) => ({ ...f, value: f.depth })));
  if (limits.func !== undefined) show(`function length > ${limits.func}`, out.functions.filter((f) => f.statements > limits.func).map((f) => ({ ...f, value: f.statements })));
  if (limits.params !== undefined) show(`parameter count > ${limits.params}`, out.functions.filter((f) => f.params > limits.params).map((f) => ({ ...f, value: f.params })));
  if (limits.block !== undefined) show(`block length > ${limits.block}`, out.blocks.filter((b) => b.value > limits.block && b.inner <= limits.block));
}

module.exports = { measureModule };

if (require.main !== module) {
  // used as a library (tools/test-form.js)
} else if (process.argv.includes('--list')) {
  list(Object.fromEntries(process.argv.slice(3).map((a) => a.split('=')).map(([k, v]) => [k, Number(v)])));
} else {
  main();
}
