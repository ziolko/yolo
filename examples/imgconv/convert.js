// Test helper: converts bytes with the program built from examples/imgconv.
// The program itself does not need JavaScript:
//   build/compiler build examples/imgconv/main.yolo --root examples -o build/imgconv
//   build/imgconv image.png image.qoi
// The program is built here on first use and after the sources or the compiler change.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { build, compilerPath } = require('../../tools/compile.js');

const root = path.join(__dirname, '..', '..');
const program = path.join(root, 'build', 'imgconv');
const extByName = { toPng: 'png', toQoi: 'qoi', toBmp: 'bmp', toPpm: 'ppm' };

let built = false;
function ensure() {
  if (built) return;
  built = true;
  const inputs = fs.readdirSync(__dirname).filter((f) => f.endsWith('.yolo')).map((f) => path.join(__dirname, f)).concat([compilerPath()]);
  const fresh = fs.existsSync(program) && inputs.every((f) => fs.statSync(f).mtimeMs <= fs.statSync(program).mtimeMs);
  if (fresh) return;
  const made = build(path.join(root, 'examples'), 'imgconv/main', program);
  if (!made.ok) throw new Error(`examples/imgconv does not build: ${made.error || made.diagnostics.join('\n')}`);
}

// Returns the bytes of the output file or throws an error with the program's message.
// name: toPng, toQoi, toBmp, toPpm or a bare extension (also an unknown one).
function convert(input, name) {
  ensure();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgconv-'));
  try {
    const from = path.join(dir, 'in');
    const to = path.join(dir, `out.${extByName[name] || name}`);
    fs.writeFileSync(from, input);
    const result = spawnSync(program, [from, to], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error((result.stdout || '').trim() || `exit code ${result.status}`);
    return fs.readFileSync(to);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { convert };
