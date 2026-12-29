// tests/tool: the tool profile (compiler/tool, M524). Each NAME.yolo here is checked with
// --tool; one with a NAME.err file must be rejected with exactly those codes and lines
// (CODE LINE [FILE]), one without must be accepted.
//
// Then tests/tool/grant: a tool built with --tool, started by a stand-in for the app
// (grant/app.yolo), uses the folders it is given and tries every way out of them; its
// lines must be grant/expected.txt. Meanwhile a shell swaps a folder inside for a link
// to the outside, again and again: no read may reach the outside. A local HTTP server is
// the site the tool is given (its address in data/origin.txt): it must see only the
// requests the tool was allowed to make. The tool runs under the tool sandbox; last,
// tests/tool/sandbox/probe.yolo (not a tool) shows that the sandbox stops a program that
// reads, writes, lists, connects, listens and runs programs: all of it works without
// the switch, none of it with.
//
// node tests/tool/test.js [--with compiler]
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = __dirname;
const root = path.join(dir, '..', '..');
const withAt = process.argv.indexOf('--with');
const compiler = withAt >= 0 ? process.argv[withAt + 1] : process.env.YOLO_COMPILER || path.join(root, 'build', 'compiler');

let failed = 0;
const names = fs.readdirSync(dir).filter((n) => n.endsWith('.yolo')).map((n) => n.slice(0, -5)).sort();
for (const name of names) {
  const run = spawnSync(compiler, ['check', path.join(dir, `${name}.yolo`), '--root', dir, '--std', path.join(root, 'std'), '--tool'], { encoding: 'utf8' });
  const out = (run.stdout + run.stderr).split('\n').filter((l) => /^[EW]\d{4} /.test(l));
  const got = out.filter((l) => l.startsWith('E')).map((l) => {
    const [code, place] = l.split(' ');
    const [file, line] = place.split(':');
    return `${code} ${line}${file === `${name}.yolo` ? '' : ` ${file}`}`;
  });
  const errFile = path.join(dir, `${name}.err`);
  const want = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l) : [];
  const ok = want.length === 0 ? run.status === 0 && got.length === 0 : want.join('\n') === got.join('\n');
  if (!ok) {
    failed++;
    console.log(`ERROR tests/tool/${name}.yolo: expected [${want.join(', ')}], got [${got.join(', ')}]`);
    for (const l of out.slice(0, 4)) console.log(`  ${l}`);
  }
}
console.log(`tool profile: ${names.length - failed}/${names.length}`);

// What a tool's views say that std/ui would skip is warned of by the JIT's check, which is
// what an agent runs (compiler/views, M641).
const jit = path.join(root, 'build', 'jit', 'jit');
if (fs.existsSync(jit)) {
  const run = spawnSync(jit, ['check', path.join(dir, 'views', 'main.yolo'), '--std', path.join(root, 'std')], { encoding: 'utf8' });
  const got = (run.stdout + run.stderr).split('\n').filter((l) => /^W05\d\d /.test(l)).map((l) => `${l.split(' ')[0]} ${l.split(' ')[1].split(':')[1]} ${l.split("'")[1]}`);
  const want = ['W0501 7 masonry', 'W0502 8 float', 'W0501 8 ring-1'];
  const ok = run.status === 0 && got.join('\n') === want.join('\n') && run.stdout.trim().endsWith('ok');
  if (!ok) {
    failed++;
    console.log(`ERROR tests/tool/views: expected [${want.join(', ')}], got [${got.join(', ')}]`);
  }
  console.log(`views checked: ${ok ? 'the skipped class and property are warned of' : 'FAILED'}`);
  // The whole tool the agent is shown as its model (spec/TOOLS.md, M643) passes that check
  // without a warning.
  const os = require('os');
  const shown = /^## A whole tool\n[\s\S]*?^```\n([\s\S]*?)^```/m.exec(fs.readFileSync(path.join(root, 'spec', 'TOOLS.md'), 'utf8'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-example-'));
  fs.writeFileSync(path.join(scratch, 'main.yolo'), shown ? shown[1] : '');
  const example = spawnSync(jit, ['check', path.join(scratch, 'main.yolo'), '--std', path.join(root, 'std')], { encoding: 'utf8' });
  fs.rmSync(scratch, { recursive: true, force: true });
  const said = (example.stdout + example.stderr).trim();
  if (said !== 'ok') {
    failed++;
    console.log(`ERROR spec/TOOLS.md: its whole tool does not pass the check\n${said}`);
  }
  console.log(`the manual's tool checked: ${said === 'ok' ? 'ok' : 'FAILED'}`);
} else {
  console.log('views checked: skipped, there is no build/jit/jit');
}

const os = require('os');
const { spawn } = require('child_process');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-'));
// The runtime compiled once (tools/compile.js), not in each of these builds.
const runtime = require('../../tools/compile.js').runtimeObject('-O2').object;
const built = (name, extra) => {
  const out = path.join(work, name);
  const run = spawnSync(compiler, ['build', path.join(dir, 'grant', `${name}.yolo`), '--root', dir, '--std', path.join(root, 'std'), ...extra, '--runtime', runtime, '-o', out], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`grant/${name}.yolo does not build:\n${run.stdout}${run.stderr}`);
  return out;
};
const toolBinary = built('tool', ['--tool']);
const appBinary = built('app', []);
const probeBinary = (() => {
  const out = path.join(work, 'probe');
  const run = spawnSync(compiler, ['build', path.join(dir, 'sandbox', 'probe.yolo'), '--root', dir, '--std', path.join(root, 'std'), '--runtime', runtime, '-o', out], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`sandbox/probe.yolo does not build:\n${run.stdout}${run.stderr}`);
  return out;
})();
const f = path.join(work, 'files');
for (const d of ['data/sub', 'data/race/swap', 'out', 'outside', 'picked']) fs.mkdirSync(path.join(f, d), { recursive: true });
const put = (p, text) => fs.writeFileSync(path.join(f, p), text);
put('data/a.txt', 'alpha');
put('data/sub/b.txt', 'beta');
put('data/race/swap/x.txt', 'inside');
put('outside.txt', 'SECRET');
put('picked/doc.txt', 'document');
put('picked/target.txt', 'linked to');
fs.symlinkSync('target.txt', path.join(f, 'picked/link.txt'));
put('outside/x.txt', 'SECRET');
fs.symlinkSync('../outside.txt', path.join(f, 'data/link.txt'));
// The data folder is a git repository with one commit, for the program cases.
spawnSync('sh', ['-c', 'git init -q && git -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m first'], { cwd: path.join(f, 'data') });
fs.symlinkSync('../outside', path.join(f, 'data/linkdir'));
fs.symlinkSync('../../outside', path.join(f, 'data/race/swap.lnk'));
fs.symlinkSync('../outside', path.join(f, 'out/outlink'));
fs.symlinkSync('../outside.txt', path.join(f, 'out/filelink.txt'));
const server = require('http').createServer((req, res) => {
  served.push(req.url);
  const found = { '/hello': 'hello', '/api/x': 'api x' }[req.url];
  res.writeHead(found ? 200 : 404, { 'Content-Type': 'text/plain' });
  res.end(found || 'nothing here');
});
const served = [];
const echo = require('net').createServer((socket) => socket.on('data', (d) => socket.end(d)));
server.listen(0, '127.0.0.1', () => echo.listen(0, '127.0.0.1', () => {
const origin = `http://127.0.0.1:${server.address().port}`;
put('data/origin.txt', origin);
put('data/echo.txt', String(echo.address().port));
const probe = (sandboxed) => {
  const env = { ...process.env };
  if (sandboxed) env.LANG_SANDBOX = '1';
  else delete env.LANG_SANDBOX;
  fs.mkdirSync(path.join(work, 'probe-out'), { recursive: true });
  const run = spawnSync(probeBinary, [path.join(f, 'data', 'a.txt'), path.join(work, 'probe-out'), String(echo.address().port)], { encoding: 'utf8', env, timeout: 20000 });
  return run.stdout.trim().split('\n');
};
const open = probe(false);
const closed = probe(true);
const actions = 6;
if (open.length !== actions || !open.every((l) => l.endsWith(': ALLOWED')) || closed.length !== actions || !closed.every((l) => l.endsWith(': denied'))) {
  failed++;
  console.log('ERROR tests/tool/sandbox: without the sandbox everything works, with it nothing; got:');
  for (const l of open) console.log(`  without: ${l}`);
  for (const l of closed) console.log(`  with: ${l}`);
} else {
  console.log(`tool sandbox: ${actions} ways out work without it, none with it`);
}
// What the sandbox lets a process learn, asked by C code: more than the language can ask (M593).
{
  const text = fs.readFileSync(path.join(root, 'runtime/runtime.cpp'), 'utf8');
  const from = text.indexOf('static const char *toolProfile =');
  const profile = text.slice(from, text.indexOf('\n\n', from));
  fs.writeFileSync(path.join(work, 'profile.h'), `${profile}\n`);
  const out = path.join(work, 'leaks');
  const made = spawnSync('clang', ['-w', '-I', work, path.join(dir, 'sandbox/leaks.c'), '-o', out], { encoding: 'utf8' });
  const said = made.status === 0 ? spawnSync(out, [path.join(f, 'outside.txt'), String(process.pid)], { encoding: 'utf8' }).stdout : made.stderr;
  const want = 'that a file exists: denied\nthe processes: denied\na command line: denied\nthe processor: ALLOWED\n';
  if (said !== want) {
    failed++;
    console.log(`ERROR tests/tool/sandbox/leaks.c:\n${said}`);
  } else console.log('tool sandbox: no other processes, no files, are seen from it');
}
const swapper = spawn('sh', ['-c', 'cd "$1" && while :; do mv swap swap.dir && mv swap.lnk swap && mv swap swap.lnk && mv swap.dir swap; done', 'sh', path.join(f, 'data/race')], { stdio: 'ignore' });
const app = spawn(appBinary, [toolBinary, path.join(f, 'data'), path.join(f, 'out'), origin, `tcp://127.0.0.1:${echo.address().port}`], { cwd: work });
let said = '';
app.stdout.on('data', (d) => (said += d));
app.stderr.on('data', (d) => (said += d));
const limit = setTimeout(() => app.kill('SIGKILL'), 60000);
app.on('close', (code) => {
  clearTimeout(limit);
  swapper.kill('SIGKILL');
  server.close();
  echo.close();
  const expectedServed = ['/hello', '/missing', '/api/x'];
  const servedRight = served.join() === expectedServed.join();
  if (!servedRight) {
    failed++;
    console.log(`ERROR tests/tool/grant: the server saw ${JSON.stringify(served)}, not ${JSON.stringify(expectedServed)}`);
  }
  const want = fs.readFileSync(path.join(dir, 'grant', 'expected.txt'), 'utf8').trim().split('\n');
  const got = said.trim().split('\n').map((line) => line.split(origin).join('ORIGIN').split(origin.replace('http:', 'https:')).join('HTTPS-ORIGIN'));
  if (process.env.GRANT_RECORD) fs.writeFileSync(path.join(dir, 'grant', 'expected.txt'), got.join('\n') + '\n');
  const wrong = want.filter((line, k) => got[k] !== line).length + Math.max(0, got.length - want.length);
  const untouched = fs.readFileSync(path.join(f, 'picked/export.txt'), 'utf8') === 'again' && fs.readdirSync(path.join(f, 'picked')).join() === 'doc.txt,export.txt,link.txt,target.txt' && fs.readFileSync(path.join(f, 'outside.txt'), 'utf8') === 'SECRET' && fs.readdirSync(path.join(f, 'outside')).join() === 'x.txt';
  if (code !== 0 || wrong > 0 || !untouched) {
    failed++;
    console.log(`ERROR tests/tool/grant: exit ${code}, ${wrong} lines differ from grant/expected.txt${untouched ? '' : ', and the outside was changed'}`);
    for (let k = 0; k < Math.max(want.length, got.length); k++) if (want[k] !== got[k]) console.log(`  line ${k + 1}: want ${JSON.stringify(want[k])}, got ${JSON.stringify(got[k])}`);
  } else {
    console.log(`tool grants: ${want.length} lines as expected; the outside untouched; the server saw only what was allowed`);
    fs.rmSync(work, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
});
}));
