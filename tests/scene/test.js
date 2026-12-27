// tests/scene: the 3D helper (scene/main.yolo, M607) asked directly, without a window, by
// helper.yolo. What it refuses is tested on every machine, with a stand-in for the graphics
// card. Where Dawn is (node gpu/dawn.js), also with it: each size of everything, pixels of small
// scenes, the memory over 11,000 frames and over 50 starts and ends, and a helper that dies.
//
//   node tests/scene/test.js [--speed]      --speed: only how long a large scene takes
'use strict';
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { build, hasDawn } = require('../../gpu/build.js');
const { runtimeObject } = require('../../tools/compile.js');

const root = path.resolve(__dirname, '../..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-test-'));
const asker = path.join(work, 'helper');
const stub = path.join(work, 'stub');
const real = path.join(work, 'scene');
let failed = 0;

const ask = (what, scene, env = {}) => new Promise((done) => {
  execFile(asker, [scene, what], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 180000 }, (error, stdout, stderr) => {
    if (error) failed++;
    done(`${what}${env.LANG_GPU ? ', without a graphics card' : ''}\n${error ? stdout + stderr : what === 'speed' ? stdout : stdout.split('\n').filter((l) => !l.startsWith('ok   refused')).join('\n')}`);
  });
});

(async () => {
  const compile = () => new Promise((done, fail) => execFile(process.env.YOLO_COMPILER || path.join(root, 'build/compiler'),
    ['build', path.join(__dirname, 'helper.yolo'), '--root', root, '--runtime', runtimeObject('-O2').object, '-o', asker], { cwd: root }, (e, out, err) => (e ? fail(new Error(out + err)) : done())));
  await Promise.all([compile(), build(stub, { drawing: false }), ...(hasDawn() ? [build(real)] : [])]);
  // What the agent is told to read compiles as a tool: the spec's example and the game.
  const example = path.join(work, 'example', 'main.yolo');
  fs.mkdirSync(path.dirname(example));
  fs.writeFileSync(example, /```\n(import std\/grant[^]*?)```/.exec(fs.readFileSync(path.join(root, 'spec/SCENES.md'), 'utf8'))[1]);
  for (const tool of [example, path.join(root, 'examples/orchard/main.yolo')]) {
    const said = await new Promise((done) => execFile(process.env.YOLO_COMPILER || path.join(root, 'build/compiler'), ['check', tool, '--root', path.dirname(tool), '--tool'], { cwd: root }, (e, out, err) => done(e ? out + err : '')));
    if (said) failed++;
    console.log(`${said ? 'FAIL' : 'ok  '} ${path.relative(root, tool).startsWith('..') ? "the example of spec/SCENES.md" : path.relative(root, tool)} is a tool that compiles${said ? `\n${said}` : ''}`);
  }
  if (process.argv.includes('--speed')) {
    console.log(`${execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' }).trim()}, ${await ask('speed', real)}`);
  } else {
    const parts = [ask('rules', stub, { LANG_GPU: 'stub' }), ask('lost', stub, { LANG_GPU: 'stub' })];
    if (hasDawn()) parts.push(...['rules', 'sizes', 'pictures', 'steady', 'restarts', 'lost'].map((what) => ask(what, real)));
    else console.log('no Dawn here: nothing is drawn (node gpu/dawn.js makes it)');
    for (const part of parts) process.stdout.write(await part);
  }
  console.log(failed ? `tests/scene: ${failed} failed` : 'tests/scene: all passed');
})().catch((e) => { failed++; console.error(e.stderr || e.message); }).finally(() => {
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
});
