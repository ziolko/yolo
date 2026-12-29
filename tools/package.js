#!/usr/bin/env node
// Makes YOLO!.app (M584, named with its mark since M642): YOLO!, the JIT that checks and runs tools, the standard library, the
// guides the agent reads and the icon. Only this Mac's builder needs Node and clang (and Dawn, node gpu/dawn.js, for 3D); the app
// needs neither, nor a compiler.
//
//   node tools/package.js [--version 0.1.0] [--out DIR] [--sign IDENTITY [--timestamp]] [--dmg] [--notarize PROFILE]
//
// It makes YOLO!.app in build, or in DIR. Without --sign it is signed ad hoc, which is enough on
// this Mac. With a Developer ID it runs under the hardened runtime, which other Macs ask for; the
// JIT alone may make code while it runs (jit/jit.entitlements). Notarization also needs
// --timestamp, which asks Apple's server for one.
//
// --dmg also makes YOLO!-VERSION.dmg beside the app. --notarize UPLOADS the app and then the .dmg
// to Apple, with the login saved by `xcrun notarytool store-credentials PROFILE`, and attaches
// Apple's tickets to both, so that a Mac can check them without a network. It implies the two above.
'use strict';
const { execFileSync, execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');

const gpu = require('../gpu/build.js');

const root = path.resolve(__dirname, '..');
const work = path.join(root, 'build/app');
const fresh = path.join(work, 'YOLO!.app');
const given = (flag, other) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : other);
const done = path.join(path.resolve(given('--out', path.join(root, 'build'))), 'YOLO!.app');
const version = given('--version', '0.1.0');
const identity = given('--sign', '-');
const profile = given('--notarize', '');
const stamped = profile !== '' || process.argv.includes('--timestamp');
const image = path.join(path.dirname(done), `YOLO!-${version}.dmg`);
// The oldest macOS it may start on. The runtime's C++ needs 13.3; older than 14 is not patched by Apple.
const oldest = '14.0';
const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: oldest };
const run = promisify(execFile);
const own = (program, args) => execFileSync(program, args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Apple checks the file; the ticket is attached to `holder`, which is in it or is it.
function notarize(file, holder) {
  const login = ['--keychain-profile', profile, '--output-format', 'json'];
  const said = JSON.parse(own('xcrun', ['notarytool', 'submit', file, ...login, '--wait']));
  if (said.status !== 'Accepted') throw new Error(`Apple said ${said.status} to ${path.basename(file)}:\n${own('xcrun', ['notarytool', 'log', said.id, '--keychain-profile', profile])}`);
  own('xcrun', ['stapler', 'staple', holder]);
  console.log(`${path.basename(holder)}: accepted by Apple (${said.id})`);
}

// A window with YOLO and a link to Applications to drag it to.
function makeImage() {
  const folder = path.join(work, 'image');
  fs.mkdirSync(folder);
  own('ditto', [done, path.join(folder, 'YOLO!.app')]);
  fs.symlinkSync('/Applications', path.join(folder, 'Applications'));
  own('hdiutil', ['create', '-volname', 'YOLO!', '-srcfolder', folder, '-fs', 'HFS+', '-format', 'UDZO', '-ov', image]);
  if (identity !== '-') own('codesign', ['--sign', identity, stamped ? '--timestamp' : '--timestamp=none', image]);
}

async function main() {
  if (profile !== '' && identity === '-') throw new Error('--notarize needs --sign with a Developer ID');
  fs.rmSync(work, { recursive: true, force: true });
  const contents = path.join(fresh, 'Contents');
  const inside = path.join(contents, 'Resources');
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(inside, 'spec'), { recursive: true });

  const program = async (entry, defines, out) => {
    const object = path.join(work, `runtime-${out}.o`);
    await run('clang++', ['-O2', '-std=c++17', ...defines, '-c', 'runtime/runtime.cpp', '-o', object], { cwd: root, env });
    await run(path.join(root, 'build/compiler'), ['build', path.join(root, entry), '--root', root, '--runtime', object, '-o', path.join(work, out)], { cwd: root, env, maxBuffer: 1 << 26 });
    fs.copyFileSync(path.join(work, out), path.join(contents, 'MacOS', out));
  };
  await Promise.all([program('workshop/main.yolo', [], 'YOLO'), program('jit/main.yolo', ['-DLANG_MANY'], 'jit')]);
  // The 3D helper, and the licences of what is in it.
  await gpu.build(path.join(contents, 'MacOS/scene'), { runtime: path.join(work, 'runtime-YOLO.o') });
  if (gpu.hasDawn()) fs.cpSync(path.join(gpu.dawn, 'licences'), path.join(inside, 'licences'), { recursive: true });
  for (const one of ['YOLO', 'jit', 'scene']) {
    const lowest = /minos (\S+)/.exec(own('otool', ['-l', path.join(contents, 'MacOS', one)]))[1];
    if (lowest !== oldest) throw new Error(`${one} is for macOS ${lowest}, not ${oldest}`);
  }

  fs.cpSync(path.join(root, 'std'), path.join(inside, 'std'), { recursive: true, filter: (f) => path.basename(f) !== '.DS_Store' });
  for (const guide of ['spec/MANUAL.md', 'spec/SCENES.md', 'examples/orchard/main.yolo']) {
    fs.mkdirSync(path.dirname(path.join(inside, guide)), { recursive: true });
    fs.copyFileSync(path.join(root, guide), path.join(inside, guide));
  }
  fs.copyFileSync(path.join(root, 'workshop/icon.png'), path.join(inside, 'icon.png'));
  for (const file of ['LICENSE', 'THIRD_PARTY.md']) fs.copyFileSync(path.join(root, file), path.join(inside, file));
  fs.writeFileSync(path.join(inside, 'version.txt'), own('git', ['log', '-1', '--format=%cs']));

  const icons = path.join(work, 'icon.iconset');
  fs.mkdirSync(icons);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) own('sips', ['-s', 'format', 'png', '-Z', String(size * scale), 'workshop/icon.svg', '--out', path.join(icons, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)]);
  }
  own('iconutil', ['-c', 'icns', icons, '-o', path.join(inside, 'YOLO.icns')]);

  // An app opened from Finder does not get the shell's PATH: programs that tools may ask for
  // (yt-dlp, ffmpeg) are looked for where Homebrew puts them too.
  const text = {
    CFBundleName: 'YOLO!', CFBundleDisplayName: 'YOLO!', CFBundleIdentifier: 'com.ziolko.yolo', CFBundleExecutable: 'YOLO', CFBundlePackageType: 'APPL',
    CFBundleIconFile: 'YOLO', CFBundleShortVersionString: version, CFBundleVersion: version, LSMinimumSystemVersion: oldest,
    LSApplicationCategoryType: 'public.app-category.developer-tools',
    NSLocalNetworkUsageDescription: 'A tool you allowed to connect to a device on your network needs this.',
  };
  const lines = Object.entries(text).map(([k, v]) => `  <key>${k}</key><string>${v}</string>`);
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${lines.join('\n')}
  <key>NSHighResolutionCapable</key><true/>
  <key>LSEnvironment</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
</dict></plist>
`);
  own('plutil', ['-lint', path.join(contents, 'Info.plist')]);
  const how = ['--force', '--sign', identity, ...(identity === '-' ? [] : ['--options', 'runtime', stamped ? '--timestamp' : '--timestamp=none'])];
  own('codesign', [...how, '--identifier', 'com.ziolko.yolo.jit', '--entitlements', path.join(root, 'jit/jit.entitlements'), path.join(contents, 'MacOS/jit')]);
  own('codesign', [...how, '--identifier', 'com.ziolko.yolo.scene', path.join(contents, 'MacOS/scene')]);
  own('codesign', [...how, fresh]);
  own('codesign', ['--verify', '--strict', '--deep', fresh]);
  fs.mkdirSync(path.dirname(done), { recursive: true });
  // A running app is not written over: the new one takes its place whole.
  fs.rmSync(done, { recursive: true, force: true });
  fs.renameSync(fresh, done);
  console.log(`${path.relative(root, done)}: ${version}, macOS ${oldest} or later, ${own('du', ['-sh', done]).split('\t')[0].trim()}`);
  if (profile !== '') {
    const zip = path.join(work, 'YOLO.zip');
    own('ditto', ['-c', '-k', '--keepParent', done, zip]);
    notarize(zip, done);
  }
  if (profile !== '' || process.argv.includes('--dmg')) {
    makeImage();
    if (profile !== '') notarize(image, image);
    console.log(`${path.relative(root, image)}: ${own('du', ['-sh', image]).split('\t')[0].trim()}`);
  }
}

main().catch((e) => { console.error(e.stderr || "", e.stdout || "", e.message); process.exit(1); });
