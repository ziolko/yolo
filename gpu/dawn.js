// Builds Dawn, the library the 3D helper draws with (M607), into build/gpu/dawn: one static
// library and its headers, for the oldest macOS YOLO starts on. Google's ready-made build is
// for the newest macOS only.
//
//   node gpu/dawn.js        (once; a few minutes, and nothing when it is there already)
//
// Needs git, python3 and clang++. CMake and Ninja are put under build/gpu, not in the system.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const commit = 'cb05afecc4626cabe204225664e3f01f70dbf125';   // release v20261222.150506
const oldest = '14.0';
const root = path.resolve(__dirname, '..');
const work = path.join(root, 'build/gpu');
const source = path.join(work, 'dawn-source');
const made = path.join(work, 'dawn-build');
const out = path.join(work, 'dawn');
const stamp = path.join(out, 'made-from');
const wanted = `${commit} macOS ${oldest}\n`;

const run = (program, args, cwd = work) => execFileSync(program, args, { cwd, stdio: 'inherit', env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: oldest } });

function build() {
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === wanted) return console.log('Dawn: build/gpu/dawn is up to date');
  fs.mkdirSync(source, { recursive: true });
  const tools = path.join(work, 'tools');
  if (!fs.existsSync(path.join(tools, 'bin/ninja'))) {
    run('python3', ['-m', 'venv', tools]);
    run(path.join(tools, 'bin/pip'), ['install', '--quiet', 'cmake==4.1.2', 'ninja==1.13.0']);
  }
  if (!fs.existsSync(path.join(source, '.git'))) {
    run('git', ['init', '-q'], source);
    run('git', ['remote', 'add', 'origin', 'https://dawn.googlesource.com/dawn'], source);
  }
  run('git', ['fetch', '-q', '--depth', '1', 'origin', commit], source);
  run('git', ['checkout', '-q', '--force', 'FETCH_HEAD'], source);
  run('python3', ['tools/fetch_dawn_dependencies.py'], source);
  const on = (name, yes) => `-D${name}=${yes ? 'ON' : 'OFF'}`;
  run(path.join(tools, 'bin/cmake'), ['-S', source, '-B', made, '-G', 'Ninja', `-DCMAKE_MAKE_PROGRAM=${path.join(tools, 'bin/ninja')}`,
    '-DCMAKE_BUILD_TYPE=Release', `-DCMAKE_OSX_DEPLOYMENT_TARGET=${oldest}`, '-DDAWN_BUILD_MONOLITHIC_LIBRARY=STATIC',
    on('DAWN_ENABLE_INSTALL', false), on('TINT_ENABLE_INSTALL', false), on('DAWN_BUILD_SAMPLES', false), on('DAWN_BUILD_TESTS', false), on('TINT_BUILD_TESTS', false),
    on('TINT_BUILD_CMD_TOOLS', false), on('DAWN_ENABLE_NULL', false), on('DAWN_ENABLE_DESKTOP_GL', false), on('DAWN_ENABLE_OPENGLES', false),
    on('DAWN_ENABLE_VULKAN', false), on('DAWN_USE_GLFW', false), on('DAWN_BUILD_PROTOBUF', false), on('DAWN_WERROR', false)]);
  // Not every core: the machine is in use.
  run(path.join(tools, 'bin/cmake'), ['--build', made, '--target', 'webgpu_dawn', '-j', String(Math.max(2, os.cpus().length - 4))]);
  fs.rmSync(out, { recursive: true, force: true });
  // Not CMake's own install: it wants the parts that are not built here.
  for (const from of [path.join(source, 'include'), path.join(made, 'gen/include')]) fs.cpSync(from, path.join(out, 'include'), { recursive: true });
  fs.copyFileSync(path.join(made, 'src/dawn/native/libwebgpu_dawn.a'), path.join(out, 'libwebgpu_dawn.a'));
  // Of what ends up in the library.
  fs.mkdirSync(path.join(out, 'licences'));
  for (const [name, from] of [['dawn', 'LICENSE'], ['abseil', 'third_party/abseil-cpp/LICENSE']]) fs.copyFileSync(path.join(source, from), path.join(out, `licences/${name}.txt`));
  fs.writeFileSync(stamp, wanted);
}

build();
