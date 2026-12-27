// Builds the 3D helper (scene/main.yolo, M607), build/gpu/scene: with Dawn when gpu/dawn.js
// has made it, or else one that says there is no 3D.
//
//   node gpu/build.js [--out FILE]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const { emit, runtimeObject, partMark } = require('../tools/compile.js');

const run = promisify(execFile);
const root = path.resolve(__dirname, '..');
const work = path.join(root, 'build/gpu');
const dawn = path.join(work, 'dawn');
const frameworks = ['Foundation', 'IOSurface', 'QuartzCore', 'Cocoa', 'IOKit', 'Metal'].flatMap((f) => ['-framework', f]);

const library = path.join(dawn, 'libwebgpu_dawn.a');
const hasDawn = () => fs.existsSync(library);
// The oldest macOS YOLO starts on (tools/package.js).
const oldest = '14.0';

const newer = (made, ...from) => fs.existsSync(made) && from.every((f) => fs.statSync(f).mtimeMs <= fs.statSync(made).mtimeMs);

// The drawing, compiled against Dawn; none without it.
async function device(env) {
  if (!hasDawn()) {
    console.log('scene: no Dawn (node gpu/dawn.js makes it), so this one has no 3D');
    return [];
  }
  const header = path.join(root, 'gpu/share.h');
  const objects = await Promise.all(['device', 'share_mac'].map(async (name) => {
    const object = path.join(work, `${name}.o`);
    const source = path.join(root, `gpu/${name}.cpp`);
    if (!newer(object, source, header, library)) await run('clang++', ['-O2', '-std=c++20', `-I${path.join(dawn, 'include')}`, '-c', source, '-o', object], { env });
    return object;
  }));
  return [...objects, library, ...frameworks];
}

// drawing: false makes one without Dawn, which LANG_GPU=stub lets answer all the same.
async function build(out, { runtime = '', drawing = true } = {}) {
  const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: oldest };
  fs.mkdirSync(work, { recursive: true });
  const program = emit(root, 'scene/main');
  if (!program.ok) throw new Error([...program.diagnostics, program.error].filter(Boolean).join('\n'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-'));
  try {
    const parts = program.ll.toString('utf8').split(partMark).map((text, k) => {
      const file = path.join(dir, `${k}.ll`);
      fs.writeFileSync(file, text);
      return file;
    });
    const [with3D] = await Promise.all([drawing ? device(env) : [], ...parts.map((f) => run('clang++', ['-O2', '-Wno-override-module', '-c', f, '-o', `${f}.o`], { env }))]);
    // The runtime finds the program's functions by name (lang_...); the rest of Dawn is left out.
    // Beside the old one, then in its place: a running helper keeps its own file.
    const fresh = `${out}.new`;
    await run('clang++', ['-o', fresh, ...parts.map((f) => `${f}.o`), runtime || runtimeObject('-O2').object, ...with3D, '-Wl,-dead_strip,-exported_symbol,_lang_*'], { env });
    execFileSync('strip', ['-x', fresh], { stdio: 'ignore' });
    execFileSync('codesign', ['--force', '--sign', '-', fresh], { stdio: 'ignore' });
    fs.renameSync(fresh, out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { build, hasDawn, dawn };
if (require.main === module) {
  const at = process.argv.indexOf('--out');
  build(at > 0 ? path.resolve(process.argv[at + 1]) : path.join(work, 'scene')).catch((e) => { console.error(e.stderr || e.message); process.exit(1); });
}
