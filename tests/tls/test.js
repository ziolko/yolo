// std/tls tests: node tests/tls/test.js
// Starts TLS servers on free local ports with certificates made on the spot by the
// openssl command (skipped without it) and runs the client from main.yolo against them.
// Nothing here leaves the machine.
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { spawnSync, spawn } = require('child_process');
const { build } = require('../../tools/compile.js');

const root = path.join(__dirname, '..', '..');
const program = path.join(root, 'build', 'tls-client');

let failures = 0;
let checks = 0;
function expect(ok, label) {
  checks += 1;
  if (!ok) {
    failures += 1;
    console.log(`  FAIL: ${label}`);
  }
}

function openssl(dir, args) {
  const made = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`openssl ${args.join(' ')}: ${made.stderr}`);
}

// A root certificate and a server certificate it signed, for the given name.
function certificates(dir, name, days) {
  openssl(dir, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}-ca.key`, '-out', `${name}-ca.pem`, '-days', '2', '-subj', '/CN=Test Root',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
  openssl(dir, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`]);
  fs.writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=DNS:${name}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`);
  openssl(dir, ['x509', '-req', '-in', `${name}.csr`, '-CA', `${name}-ca.pem`, '-CAkey', `${name}-ca.key`, '-CAcreateserial', '-out', `${name}.pem`,
    ...days, '-extfile', `${name}.ext`]);
  return { key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.pem`)), roots: path.join(dir, `${name}-ca.pem`) };
}

// A server that greets and then echoes; resolves with its port.
function serve(make) {
  return new Promise((resolve) => {
    const server = make((socket) => {
      socket.on('error', () => {});
      socket.write('hello\n');
      socket.pipe(socket);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function client(args) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { out += data; });
    const timer = setTimeout(() => child.kill(), 60000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

async function main() {
  if (spawnSync('openssl', ['version']).status !== 0) {
    console.log('  skipped: no openssl command to make certificates');
    return;
  }
  const made = build(path.join(root, 'tests', 'tls'), 'main', program);
  if (!made.ok) throw new Error(`tests/tls does not build: ${made.error || made.diagnostics.join('\n')}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lang-tls-'));
  try {
    const good = certificates(dir, 'localhost', ['-days', '2']);
    const other = certificates(dir, 'elsewhere.test', ['-days', '2']);
    const old = certificates(dir, 'old.localhost', ['-not_before', '20200101000000Z', '-not_after', '20200201000000Z']);
    const secure = await serve((handler) => tls.createServer({ key: good.key, cert: good.cert }, handler));
    const wrong = await serve((handler) => tls.createServer({ key: other.key, cert: other.cert }, handler));
    const plain = await serve((handler) => net.createServer(handler));
    const port = (server) => String(server.address().port);

    let got = await client(['localhost', port(secure), good.roots]);
    expect(got.code === 0 && got.out.includes('greeting: hello'), `a trusted extra root connects: ${got.out}`);
    expect(got.out.includes('write after close: false'), `a closed connection does not write: ${got.out}`);

    got = await client(['localhost', port(secure), good.roots, '3000000']);
    expect(got.out.includes('sent true, echoed 3000000 bytes, same: true'), `3 MB go there and back: ${got.out}`);

    got = await client(['localhost', port(secure)]);
    expect(got.out.trim() === 'error: Untrusted', `without the root the certificate is not trusted: ${got.out}`);

    got = await client(['localhost', port(secure), other.roots]);
    expect(got.out.trim() === 'error: Untrusted', `another root does not help: ${got.out}`);

    got = await client(['localhost', port(wrong), other.roots]);
    expect(got.out.trim() === 'error: WrongHost', `a certificate for another name: ${got.out}`);

    if (old) {
      const expired = await serve((handler) => tls.createServer({ key: old.key, cert: old.cert }, handler));
      got = await client(['old.localhost', port(expired), old.roots]);
      // old.localhost may not resolve everywhere; where it does, the certificate is expired.
      expect(['error: Expired', 'error: UnknownHost'].includes(got.out.trim()), `an expired certificate: ${got.out}`);
      expired.close();
    }

    got = await client(['localhost', port(plain), good.roots]);
    expect(got.out.trim() === 'error: Handshake' || got.out.trim() === 'error: Failed', `a server that does not speak TLS: ${got.out}`);

    const free = port(plain);
    plain.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    got = await client(['localhost', free, good.roots]);
    expect(got.out.trim() === 'error: Refused', `nobody listens: ${got.out}`);

    got = await client(['no-such-host.invalid', '443']);
    expect(got.out.trim() === 'error: UnknownHost', `an unknown name: ${got.out}`);

    secure.close();
    wrong.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().then(() => {
  if (failures > 0) {
    console.log(`  ${failures} of ${checks} checks failed`);
    process.exit(1);
  }
  console.log(`  ok: ${checks} checks`);
  process.exit(0);
}).catch((error) => {
  console.log(`  ERROR: ${error.message}`);
  process.exit(1);
});
