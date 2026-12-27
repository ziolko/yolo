// Language server tests: node lsp/test.js
// Builds the server, runs it and talks to it over input and output like an editor.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { build } = require('../tools/compile.js');

const root = path.join(__dirname, '..');
const program = path.join(root, 'build', 'lsp');
// A directory with a space and a Polish letter: file addresses must go through %XX encoding.
const work = path.join(root, 'build', 'lsp-test', 'mój projekt');

let failures = 0;
let checks = 0;
function expect(ok, label) {
  checks += 1;
  if (!ok) {
    failures += 1;
    console.log(`  ERROR: ${label}`);
  }
}

// Connection to the server: send sends a message, next waits for the next one from the server.
function connect() {
  const child = spawn(program, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = Buffer.alloc(0);
  const ready = [];
  const waiting = [];
  child.stdout.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
    for (;;) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) break;
      const found = /content-length: *(\d+)/i.exec(buffer.slice(0, end).toString());
      const size = Number(found[1]);
      if (buffer.length < end + 4 + size) break;
      const message = JSON.parse(buffer.slice(end + 4, end + 4 + size).toString());
      buffer = buffer.slice(end + 4 + size);
      if (waiting.length > 0) waiting.shift()(message);
      else ready.push(message);
    }
  });
  const frame = (message) => {
    const body = Buffer.from(JSON.stringify(message));
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  };
  return {
    child,
    frame,
    raw: (bytes) => child.stdin.write(bytes),
    send: (message) => child.stdin.write(frame(message)),
    next: () => new Promise((resolve, reject) => {
      if (ready.length > 0) return resolve(ready.shift());
      const timer = setTimeout(() => reject(new Error('the server did not answer within 10 s')), 10000);
      waiting.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    }),
    exit: () => new Promise((resolve) => child.on('exit', resolve)),
  };
}

const uri = (name) => pathToFileURL(path.join(work, name)).href;
const open = (name, text) => ({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: uri(name), languageId: 'yolo', version: 1, text } } });
const change = (name, text) => ({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri: uri(name), version: 2 }, contentChanges: [{ text }] } });

async function main() {
  const made = build(root, 'lsp/main', program);
  if (!made.ok) {
    console.log(`lsp does not build: ${made.error || made.diagnostics.join('\n')}`);
    process.exit(1);
  }
  fs.rmSync(path.dirname(work), { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'lib.yolo'), 'pub func one() -> Int { 1 }\n');
  fs.writeFileSync(path.join(work, 'broken.yolo'), 'pub func bad() -> Int { missing }\n');
  // Files that main.yolo does not import: the search for uses must find them in the directory.
  fs.mkdirSync(path.join(work, 'deep', 'er'), { recursive: true });
  fs.writeFileSync(path.join(work, 'deep', 'er', 'user.yolo'), 'import lib.{one}\npub func three() -> Int { one() + one() }\n');
  fs.writeFileSync(path.join(work, 'deep', 'wrong.yolo'), 'import lib.{one}\npub func bad() -> Int { one() + "x" }\n');
  fs.writeFileSync(path.join(work, 'deep', 'same.yolo'), 'func one() -> Int { 7 }\npub func mine() -> Int { one() }\n');
  fs.mkdirSync(path.join(work, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(work, '.hidden', 'user.yolo'), 'import lib.{one}\npub func four() -> Int { one() }\n');

  const server = connect();

  // Start: the server says what it can do.
  server.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: null, rootUri: pathToFileURL(work).href, capabilities: {} } });
  const hello = await server.next();
  expect(hello.id === 1 && hello.result && hello.result.capabilities, 'initialize gives capabilities');
  const sync = hello.result.capabilities.textDocumentSync;
  expect(sync && sync.openClose === true && sync.change === 1, 'the server wants the whole text on every change');
  expect(hello.result.capabilities.hoverProvider === true && hello.result.capabilities.definitionProvider === true && hello.result.capabilities.referencesProvider === true && hello.result.capabilities.completionProvider.triggerCharacters.join('') === '.', 'the server reports type under cursor, go to declaration and uses');
  server.send({ jsonrpc: '2.0', method: 'initialized', params: {} });

  // A file with an error: the diagnostic points at the name.
  server.send(open('main.yolo', 'pub func main() -> Unit {\n  print(unknown)\n}\n'));
  const first = await server.next();
  expect(first.method === 'textDocument/publishDiagnostics' && first.params.uri === uri('main.yolo'), 'diagnostics for the open file');
  const found = first.params.diagnostics[0] || {};
  expect(first.params.diagnostics.length === 1 && found.code === 'E0201', `one error E0201 (got: ${JSON.stringify(first.params.diagnostics)})`);
  expect(found.severity === 1 && found.source === 'yolo' && /unknown/.test(found.message || ''), 'the error has severity, source and message');
  expect(JSON.stringify(found.range) === JSON.stringify({ start: { line: 1, character: 8 }, end: { line: 1, character: 15 } }), `the range covers the name (got: ${JSON.stringify(found.range)})`);

  // Fixed text that is not on disk: the error disappears.
  server.send(change('main.yolo', 'pub func main() -> Unit {\n  print(1)\n}\n'));
  const fixed = await server.next();
  expect(fixed.params.uri === uri('main.yolo') && fixed.params.diagnostics.length === 0, 'no errors after the fix');

  // Columns are counted in UTF-16 units: a character outside the basic plane is two.
  server.send(change('main.yolo', 'pub func main() -> Unit {\n  let s = "ą😀" + nope\n}\n'));
  const wider = await server.next();
  const range = (wider.params.diagnostics[0] || {}).range;
  expect(JSON.stringify(range) === JSON.stringify({ start: { line: 1, character: 18 }, end: { line: 1, character: 22 } }), `column in UTF-16 units (got: ${JSON.stringify(wider.params.diagnostics)})`);

  // The open text of a module takes precedence over the disk.
  server.send(change('main.yolo', 'import lib.{one, two}\npub func main() -> Unit {\n  print(one() + two())\n}\n'));
  const missing = await server.next();
  expect(missing.params.diagnostics.length >= 1, 'two is not in lib.yolo on disk');
  server.send(open('lib.yolo', 'pub func one() -> Int { 1 }\npub func two() -> Int { 2 }\n'));
  const lib = await server.next();
  expect(lib.params.uri === uri('lib.yolo') && lib.params.diagnostics.length === 0, 'the open lib.yolo is valid');
  server.send(change('main.yolo', 'import lib.{one, two}\n\npub func main() -> Unit {\n  print(one() + two())\n}\n'));
  const joined = await server.next();
  expect(joined.params.uri === uri('main.yolo') && joined.params.diagnostics.length === 0, `main sees the open text of lib (got: ${JSON.stringify(joined.params.diagnostics)})`);

  // An error in an imported file goes under that file's address, and then disappears.
  server.send(change('main.yolo', 'import broken.{bad}\npub func main() -> Unit {\n  print(bad())\n}\n'));
  const messages = [await server.next(), await server.next()];
  const other = messages.find((one) => one.params.uri === uri('broken.yolo'));
  const mine = messages.find((one) => one.params.uri === uri('main.yolo'));
  expect(other && other.params.diagnostics.length === 1 && other.params.diagnostics[0].code === 'E0201', 'the error of the imported file is under its address');
  expect(mine && mine.params.diagnostics.length === 0, 'the importing file is clean');
  server.send(change('main.yolo', 'pub func main() -> Unit {\n  print(2)\n}\n'));
  const cleared = [await server.next(), await server.next()];
  const gone = cleared.find((one) => one.params.uri === uri('broken.yolo'));
  expect(gone && gone.params.diagnostics.length === 0, 'after removing the import the error of the imported file disappears');

  // Source directory: a file in a subdirectory may import relative to the editor's directory or its own.
  fs.mkdirSync(path.join(work, 'app'), { recursive: true });
  fs.writeFileSync(path.join(work, 'app', 'util.yolo'), 'pub func two() -> Int { 2 }\n');
  server.send(open('app/main.yolo', 'import app/util.{two}\npub func main() -> Unit {\n  print(two())\n}\n'));
  const fromTop = await server.next();
  expect(fromTop.params.uri === uri('app/main.yolo') && fromTop.params.diagnostics.length === 0, `import relative to the editor's directory (got: ${JSON.stringify(fromTop.params.diagnostics)})`);
  server.send(open('app/solo.yolo', 'import util.{two}\npub func main() -> Unit {\n  print(two())\n}\n'));
  const fromOwn = await server.next();
  expect(fromOwn.params.uri === uri('app/solo.yolo') && fromOwn.params.diagnostics.length === 0, `import relative to the file's directory (got: ${JSON.stringify(fromOwn.params.diagnostics)})`);
  server.send(open('app/lost.yolo', 'import nowhere.{two}\npub func main() -> Unit {\n  print(two())\n}\n'));
  const lost = await server.next();
  expect(lost.params.uri === uri('app/lost.yolo') && lost.params.diagnostics.length >= 1, 'an import that exists nowhere is an error in this file');

  // Type under the cursor and go to declaration.
  const code = [
    'import lib.{one}',
    'struct Point {',
    '  x: Int',
    '  y: Int',
    '}',
    'impl Point {',
    '  func sum() -> Int { self.x + self.y }',
    '}',
    'func twice(n: Int) -> Int { n * 2 }',
    'pub func main() -> Unit {',
    '  let p = Point(1, 2)',
    '  let total = twice(p.sum()) + one()',
    '  let names = ["a", "b"]',
    '  print("😀 ${total} ${names.concat(names).size()}")',
    '}',
    'struct Counter {',
    '  count: Int = 0',
    '}',
    'impl Counter {',
    '  func inc!() -> Unit { self.count += 1 }',
    '}',
    'func bump(start: Option<Counter>) -> Int {',
    '  let! c = Counter()',
    '  c.inc!()',
    '  match start {',
    '    Some(let given) => given.count + c.count',
    '    None => c.count',
    '  }',
    '}',
    '',
  ].join('\n');
  server.send(change('main.yolo', code));
  const typedFile = await server.next();
  expect(typedFile.params.diagnostics.length === 0, `the file for type queries is valid (got: ${JSON.stringify(typedFile.params.diagnostics)})`);
  let asked = 100;
  const ask2 = async (method, line, character) => {
    asked += 1;
    server.send({ jsonrpc: '2.0', id: asked, method, params: { textDocument: { uri: uri('main.yolo') }, position: { line, character } } });
    const answer = await server.next();
    expect(answer.id === asked, `answer to ${method}`);
    return answer.result;
  };
  const hover = async (line, character) => {
    const result = await ask2('textDocument/hover', line, character);
    return result ? result.contents.value : null;
  };
  const shows = (text, wanted) => text !== null && text.includes(wanted);
  let seen = await hover(11, 7);
  expect(shows(seen, 'total: Int'), `type of a let name at its declaration (got: ${seen})`);
  seen = await hover(11, 20);
  expect(shows(seen, 'p: Point'), `type of a name in an expression (got: ${seen})`);
  seen = await hover(12, 8);
  expect(shows(seen, 'names: Array<String>'), `type inferred from a literal (got: ${seen})`);
  seen = await hover(13, 14);
  expect(shows(seen, 'total: Int'), `cursor after a character outside the basic plane (got: ${seen})`);
  seen = await hover(11, 15);
  expect(shows(seen, 'func twice(n: Int) -> Int'), `function declaration under the cursor (got: ${seen})`);
  seen = await hover(11, 23);
  expect(shows(seen, 'func sum() -> Int'), `method declaration under the cursor (got: ${seen})`);
  seen = await hover(10, 11);
  expect(shows(seen, 'struct Point'), `type declaration under the cursor (got: ${seen})`);
  seen = await hover(12, 15);
  expect(seen === null, `text inside a string has no type (got: ${seen})`);
  seen = await hover(9, 1);
  expect(seen === null, `a keyword has no type (got: ${seen})`);
  seen = await hover(14, 0);
  expect(seen === null, `no answer outside a word (got: ${seen})`);

  const target = async (line, character, wide) => {
    const result = await ask2('textDocument/definition', line, character);
    return result ? `${path.basename(decodeURIComponent(result.uri))}:${result.range.start.line}${wide ? `:${result.range.start.character}-${result.range.end.character}` : ''}` : null;
  };
  seen = await target(11, 15);
  expect(seen === 'main.yolo:8', `function declaration (got: ${seen})`);
  seen = await target(11, 20);
  expect(seen === 'main.yolo:10', `let name declaration (got: ${seen})`);
  seen = await target(11, 23);
  expect(seen === 'main.yolo:6', `method declaration (got: ${seen})`);
  seen = await target(10, 10);
  expect(seen === 'main.yolo:1', `type declaration (got: ${seen})`);
  seen = await target(6, 27);
  expect(seen === 'main.yolo:2', `field declaration (got: ${seen})`);
  seen = await target(8, 28);
  expect(seen === 'main.yolo:8', `a parameter leads to its function (got: ${seen})`);
  seen = await target(11, 31);
  expect(seen === 'lib.yolo:0', `declaration in an imported module (got: ${seen})`);
  seen = await target(13, 30);
  expect(seen !== null && seen.startsWith('prelude.yolo:'), `a method of a built-in type is in std/prelude (got: ${seen})`);
  // The range points at the name, not the word let or func.
  seen = await target(11, 20, true);
  expect(seen === 'main.yolo:10:6-7', `range of a let name (got: ${seen})`);
  seen = await target(11, 15, true);
  expect(seen === 'main.yolo:8:5-10', `range of a function name (got: ${seen})`);
  // A name at its own declaration points to itself.
  seen = await target(11, 7, true);
  expect(seen === 'main.yolo:11:6-11', `let name at its declaration (got: ${seen})`);
  seen = await target(8, 6, true);
  expect(seen === 'main.yolo:8:5-10', `function name at its declaration (got: ${seen})`);
  seen = await target(8, 11, true);
  expect(seen === 'main.yolo:8:11-12', `parameter at its declaration (got: ${seen})`);
  seen = await target(2, 2, true);
  expect(seen === 'main.yolo:2:2-3', `field at its declaration (got: ${seen})`);
  seen = await target(1, 8, true);
  expect(seen === 'main.yolo:1:7-12', `type at its declaration (got: ${seen})`);
  seen = await target(9, 1);
  expect(seen === null, `a keyword has no declaration (got: ${seen})`);
  // Uses of a name: in this file and in what it imports; the declaration on request.
  const uses = async (line, character, includeDeclaration) => {
    asked += 1;
    server.send({ jsonrpc: '2.0', id: asked, method: 'textDocument/references', params: { textDocument: { uri: uri('main.yolo') }, position: { line, character }, context: { includeDeclaration } } });
    const answer = await server.next();
    const name = (one) => path.basename(decodeURIComponent(one.uri), '.yolo');
    return (answer.result || []).map((one) => `${name(one)}:${one.range.start.line}:${one.range.start.character}`).join(' ');
  };
  seen = await uses(11, 20, true);
  expect(seen === 'main:10:6 main:11:20', `uses of a let name (got: ${seen})`);
  seen = await uses(11, 20, false);
  expect(seen === 'main:11:20', `uses without the declaration (got: ${seen})`);
  seen = await uses(11, 7, true);
  expect(seen === 'main:11:6 main:13:14', `use inside a string, query from the declaration (got: ${seen})`);
  seen = await uses(8, 6, true);
  expect(seen === 'main:8:5 main:11:14', `uses of a function (got: ${seen})`);
  seen = await uses(8, 28, true);
  expect(seen === 'main:8:11 main:8:28', `uses of a parameter (got: ${seen})`);
  seen = await uses(2, 2, true);
  expect(seen === 'main:2:2 main:6:27', `uses of a field (got: ${seen})`);
  seen = await uses(1, 8, true);
  expect(seen === 'main:1:7 main:5:5 main:10:10', `uses of a type: impl and constructor (got: ${seen})`);
  seen = await uses(11, 31, true);
  // Also in files that main.yolo does not import (also in a file with a type
  // error); without the hidden directory and without another function with the same name.
  expect(seen === 'lib:0:9 main:11:31 wrong:1:24 user:1:26 user:1:34', `uses of a function in the whole directory (got: ${seen})`);
  seen = await uses(16, 3, true);
  expect(seen === 'main:16:2 main:19:29 main:25:29 main:25:39 main:26:14', `uses of a field including an assignment (got: ${seen})`);
  seen = await uses(23, 5, true);
  expect(seen === 'main:19:7 main:23:4', `uses of a method with ! (got: ${seen})`);
  seen = await uses(22, 7, true);
  expect(seen === 'main:22:7 main:23:2 main:25:37 main:26:12', `uses of a let! name (got: ${seen})`);
  seen = await uses(15, 8, true);
  expect(seen === 'main:15:7 main:18:5 main:21:24 main:22:11', `uses of a type in an annotation (got: ${seen})`);
  seen = await uses(9, 1, true);
  expect(seen === '', `a keyword has no uses (got: ${seen})`);

  // A file with a type error: queries get an empty answer, not an error.
  server.send(change('main.yolo', 'pub func main() -> Unit {\n  let n: Int = "text"\n  print(n)\n}\n'));
  expect((await server.next()).params.diagnostics.length === 1, 'type error');
  seen = await hover(2, 8);
  expect(shows(seen, 'n: Int'), `type of a name in a file with a type error (got: ${seen})`);

  // Errors do not turn off types and declarations in the rest of the file (M106): a broken
  // declaration, a type error and an unknown name next to valid code.
  const mixed = [
    'func broken() -> { 1 }',
    'func twice(n: Int) -> Int { n * 2 }',
    'struct Size {',
    '  w: Int',
    '  h: Unknown',
    '}',
    'pub func main() -> Unit {',
    '  let total = twice(2)',
    '  let bad: Int = "x"',
    '  let u = nope',
    '  let s = Size(1, 2)',
    '  print(total + s.w)',
    '  print(u)',
    '}',
    '',
  ].join('\n');
  server.send(change('main.yolo', mixed));
  const mixedDiags = (await server.next()).params.diagnostics.map((d) => `${d.code}:${d.range.start.line}`).join(' ');
  expect(mixedDiags === 'E0002:0', `with a syntax error only the syntax error (got: ${mixedDiags})`);
  seen = await hover(11, 9);
  expect(shows(seen, 'total: Int'), `type in a file with a syntax error (got: ${seen})`);
  seen = await hover(7, 16);
  expect(shows(seen, 'func twice(n: Int) -> Int'), `function declaration in a file with errors (got: ${seen})`);
  seen = await target(7, 16);
  expect(seen === 'main.yolo:1', `go to declaration in a file with errors (got: ${seen})`);
  seen = await target(11, 18);
  expect(seen === 'main.yolo:3', `field of a type with a bad declaration (got: ${seen})`);
  seen = await hover(12, 8);
  expect(shows(seen, 'let u = nope') && !seen.includes('u:'), `a name without a determined type shows its declaration, not a guessed type (got: ${seen})`);
  seen = await uses(7, 6, true);
  expect(seen === 'main:7:6 main:11:8', `uses in a file with errors (got: ${seen})`);
  // The same file without the syntax error: declaration, name and type errors together, types still there.
  server.send(change('main.yolo', mixed.replace('func broken() -> { 1 }', 'func broken() -> Int { 1 }')));
  const noSyntax = (await server.next()).params.diagnostics.map((d) => `${d.code}:${d.range.start.line}`).join(' ');
  expect(noSyntax === 'E0202:4 E0302:8 E0201:9', `without a syntax error: names and types together (got: ${noSyntax})`);
  seen = await hover(11, 9);
  expect(shows(seen, 'total: Int'), `type in a file with name and type errors (got: ${seen})`);

  // Closing a file clears its diagnostics.
  server.send(change('lib.yolo', 'pub func one() -> Int { nope }\n'));
  expect((await server.next()).params.diagnostics.length === 1, 'error in lib.yolo');
  server.send({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri: uri('lib.yolo') } } });
  const closed = await server.next();
  expect(closed.params.uri === uri('lib.yolo') && closed.params.diagnostics.length === 0, 'a closed file has no diagnostics');

  // Two messages in one write and one cut into pieces.
  const ask = (id) => ({ jsonrpc: '2.0', id, method: 'no/such/method', params: {} });
  server.raw(Buffer.concat([server.frame(ask(7)), server.frame(ask(8))]));
  const seven = await server.next();
  const eight = await server.next();
  expect(seven.id === 7 && seven.error && seven.error.code === -32601, 'an unknown request gets error -32601');
  expect(eight.id === 8 && eight.error && eight.error.code === -32601, 'the second message from the same write is handled too');
  const cut = server.frame({ jsonrpc: '2.0', id: 9, method: 'also/no/such', params: { text: 'zażółć gęślą jaźń' } });
  server.raw(cut.slice(0, 10));
  await new Promise((resolve) => setTimeout(resolve, 50));
  server.raw(cut.slice(10, 40));
  await new Promise((resolve) => setTimeout(resolve, 50));
  server.raw(cut.slice(40));
  expect((await server.next()).id === 9, 'a message cut into pieces is reassembled');

  // Notifications the server does not know are ignored; so is text that is not JSON.
  server.send({ jsonrpc: '2.0', method: '$/setTrace', params: { value: 'off' } });
  server.raw(Buffer.from('Content-Length: 3\r\n\r\n{{{'));
  server.send(ask(10));
  expect((await server.next()).id === 10, 'the server keeps running after an unknown notification and a bad message');

  // End of work.
  // A name error and a type error in one file come together.
  server.send(change('main.yolo', 'pub func main() -> Unit {\n  let a = nope\n  let n: Int = "text"\n  print(n)\n}\n'));
  const both = (await server.next()).params.diagnostics.map((d) => `${d.code}:${d.range.start.line}`).join(' ');
  expect(both === 'E0201:1 E0302:2', `a name error and a type error at once (got: ${both})`);

  // Checking runs in the background: a query sent right after a change of a big file gets
  // an answer before its check ends.
  const big = path.join(work, 'big.yolo');
  const bigUri = pathToFileURL(big).href;
  const bigParts = ['func f0(a: Int) -> Int { a }'];
  for (let i = 1; i < 6000; i++) bigParts.push(`func f${i}(a: Int) -> Int {\n  let b = a + ${i}\n  if b > 3 { b * 2 } else { f${i - 1}(b) }\n}`);
  const bigText = `${bigParts.join('\n')}\n`;
  const bigChange = (text) => ({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri: bigUri, version: 2 }, contentChanges: [{ text }] } });
  server.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: bigUri, languageId: 'yolo', version: 1, text: bigText } } });
  const bigFirst = await server.next();
  expect(bigFirst.params.uri === bigUri && bigFirst.params.diagnostics.length === 0, `the big file is valid (got: ${JSON.stringify(bigFirst.params.diagnostics.slice(0, 2))})`);
  server.send(bigChange(`${bigText}\n// change\n`));
  server.send({ jsonrpc: '2.0', id: 900, method: 'yolo/unknown' });
  const early = await server.next();
  expect(early.id === 900, `the answer to a query comes before the check result (got: ${early.method || early.id})`);
  const late = await server.next();
  expect(late.method === 'textDocument/publishDiagnostics' && late.params.uri === bigUri, 'the check result comes afterwards');

  // Several changes in a row: the server checks the newest text, and does not send the
  // result for text that has changed in the meantime.
  // Requires a second thread: on one, the check ends before the next message.
  if (require('os').cpus().length >= 2 && !process.env.LANG_THREADS) {
    server.send(bigChange(`${bigText}\nfunc first() -> Int { "a" }\n`));
    server.send(bigChange(`${bigText}\n\nfunc second() -> Int { "b" }\n`));
    server.send(bigChange(`${bigText}\n\n\nfunc third() -> Int { "c" }\n`));
    server.send({ jsonrpc: '2.0', id: 901, method: 'yolo/unknown' });
    expect((await server.next()).id === 901, 'a query after a series of changes gets an answer right away');
    const settled = await server.next();
    const bigLines = bigText.split('\n').length;
    const settledLines = (settled.params ? settled.params.diagnostics : []).map((d) => d.range.start.line).join(' ');
    expect(settled.method === 'textDocument/publishDiagnostics' && settledLines === `${bigLines + 2}`, `after a series of changes only the result of the last one comes (got: ${settledLines})`);
    server.send({ jsonrpc: '2.0', id: 902, method: 'yolo/unknown' });
    expect((await server.next()).id === 902, 'after the result of the last change there are no pending results');
    server.send({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri: bigUri } } });
    expect((await server.next()).params.diagnostics.length === 0, 'closing the big file clears diagnostics');
  } else {
    console.log('  skipped: series of changes (one thread)');
    server.send({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri: bigUri } } });
  }

  // Completion while typing (M107). A file being typed has a syntax error
  // (an unfinished point.), and completions still know the types.
  const typing = [
    'import lib.{one}',
    'import std/fs',
    'struct Point {',
    '  x: Int',
    '  y: Int',
    '}',
    'impl Point {',
    '  func sum() -> Int { self.x + self.y }',
    '  func moved!(dx: Int) -> Unit { self.x += dx }',
    '}',
    'func draft(point: Point) -> Unit {',
    '  print(point.)',
    '}',
    'pub func main() -> Unit {',
    '  let point = Point(1, 2)',
    '  let total = 3',
    '  let text = "abc"',
    '  print(point.s)',
    '  print(to)',
    '  print(text.st)',
    '  print(fs.l)',
    '  // point.',
    '  print(self.x)',
    '  print(one())',
    '  let later = 1',
    '  for Indexed(let index, let word) in ["a"].enumerate() {',
    '    print(wo)',
    '  }',
    '}',
    '',
  ].join('\n');
  server.send(change('main.yolo', typing));
  await server.next();
  const complete = async (line, character) => {
    const result = await ask2('textDocument/completion', line, character);
    const items = result ? (Array.isArray(result) ? result : result.items) : [];
    return items;
  };
  const labels = (items) => items.map((one) => one.label).sort().join(' ');
  let items = await complete(11, 14);
  expect(labels(items) === 'moved! sum x y', `members after a dot in an unfinished line (got: ${labels(items)})`);
  const x = items.find((one) => one.label === 'x');
  const sum = items.find((one) => one.label === 'sum');
  expect(x && x.kind === 5 && x.detail === 'x: Int', `a field has a kind and detail (got: ${JSON.stringify(x)})`);
  expect(sum && sum.kind === 2 && sum.detail === 'func sum() -> Int', `a method has a kind and detail (got: ${JSON.stringify(sum)})`);
  items = await complete(7, 27);
  expect(labels(items) === 'moved! sum x y', `members of self in a method (got: ${labels(items)})`);
  items = await complete(17, 15);
  expect(labels(items) === 'sum', `members starting with the typed text (got: ${labels(items)})`);
  items = await complete(18, 10);
  const total = items.find((one) => one.label === 'total');
  expect(total && total.kind === 6 && total.detail === 'total: Int' && items.every((one) => one.label.startsWith('to')), `names in scope (got: ${labels(items)})`);
  items = await complete(19, 15);
  expect(labels(items).split(' ').includes('startsWith') && items.every((one) => one.label.startsWith('st')), `string methods from the standard library (got: ${labels(items)})`);
  items = await complete(20, 12);
  const list = items.find((one) => one.label === 'list');
  expect(labels(items) === 'list' && list.kind === 3, `module names after a qualifier (got: ${labels(items)})`);
  items = await complete(21, 11);
  expect(items.length === 0, `no completions in a comment (got: ${labels(items)})`);
  items = await complete(22, 13);
  expect(items.length === 0, `self outside a method has no members (got: ${labels(items)})`);
  items = await complete(23, 2);
  const kinds = new Map(items.map((one) => [one.label, one.kind]));
  expect(kinds.get('point') === 6 && kinds.get('total') === 6 && kinds.get('Point') === 22 && kinds.get('one') === 3 && kinds.get('fs') === 9 && kinds.get('let') === 14 && kinds.get('print') === 3, `empty name: variables, types, functions, modules, keywords (got: ${labels(items).slice(0, 300)})`);
  expect(!kinds.has('later') && !kinds.has('dx') && !kinds.has('word'), 'without names declared later and names from other functions');
  items = await complete(26, 12);
  const word = items.find((one) => one.label === 'word');
  expect(word && word.kind === 6, `names a for pattern gives (got: ${labels(items)})`);

  // Several checks end before the next message arrives; after that every
  // message is handled exactly once.
  const quiet = ['q1', 'q2', 'q3', 'q4'];
  server.raw(Buffer.concat(quiet.map((name) => server.frame(open(`${name}.yolo`, 'pub func main() -> Unit {\n  print(1)\n}\n')))));
  const quietUris = [];
  for (const _ of quiet) quietUris.push((await server.next()).params.uri);
  expect(quiet.every((name) => quietUris.includes(uri(`${name}.yolo`))), 'four checks in a row without messages in between');
  server.send({ jsonrpc: '2.0', id: 950, method: 'yolo/unknown' });
  server.send({ jsonrpc: '2.0', id: 951, method: 'yolo/unknown' });
  const firstReply = await server.next();
  const secondReply = await server.next();
  expect(firstReply.id === 950 && secondReply.id === 951, `after them every message gets one answer, in order (got: ${firstReply.id} ${secondReply.id})`);
  for (const name of quiet) server.send({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri: uri(`${name}.yolo`) } } });

  // A standard library file (the editor opens it after go to declaration)
  // is the module std/..., so it gets no false errors.
  for (const name of ['fs', 'prelude']) {
    const file = path.join(root, 'std', `${name}.yolo`);
    server.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: pathToFileURL(file).href, languageId: 'yolo', version: 1, text: fs.readFileSync(file, 'utf8') } } });
    const shown = await server.next();
    expect(shown.params.diagnostics.length === 0, `std/${name}.yolo without diagnostics (got: ${JSON.stringify(shown.params.diagnostics.slice(0, 2))})`);
  }

  server.send({ jsonrpc: '2.0', id: 11, method: 'shutdown' });
  const bye = await server.next();
  expect(bye.id === 11 && bye.result === null && !bye.error, 'shutdown answers null');
  server.send({ jsonrpc: '2.0', method: 'exit' });
  expect((await server.exit()) === 0, 'after shutdown and exit the exit code is 0');

  // Input closed without shutdown: code 1.
  const second = connect();
  second.child.stdin.end();
  expect((await second.exit()) === 1, 'end of input without shutdown gives code 1');

  console.log(failures === 0 ? `  ok: ${checks} checks` : `  ${failures} of ${checks} checks fail`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.log(`  ERROR: ${error.message}`);
  process.exit(1);
});
