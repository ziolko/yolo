// Checks the environment: Node.js >= 22 (tools in tools/) and clang++, which
// accepts LLVM IR text from the compiler.
'use strict';

const { spawnSync } = require('child_process');

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error(`ERROR: Node.js ${process.versions.node}, 22 or newer required`);
  process.exit(1);
}

const clang = 'clang++';
const found = spawnSync(clang, ['--version'], { encoding: 'utf8' });
if (found.status !== 0) {
  console.error(`ERROR: ${clang} does not work: ${found.error ? found.error.message : (found.stderr || '').trim()}`);
  process.exit(1);
}

console.log(`ok: Node.js ${process.versions.node}, ${found.stdout.split('\n')[0]}`);
