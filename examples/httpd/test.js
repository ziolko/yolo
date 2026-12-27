// Server tests: node examples/httpd/test.js
// Starts the server on a free port and talks to it over real sockets.
'use strict';

const http = require('http');
const net = require('net');
const zlib = require('zlib');
const path = require('path');
const { spawn } = require('child_process');
const { build } = require('../../tools/compile.js');

const root = path.join(__dirname, '..', '..');
const program = path.join(root, 'build', 'httpd');

// Builds the server and starts it. Returns { port, close() } once the server is listening. Port 0: the system picks a free port.
function start(port) {
  const made = build(path.join(root, 'examples'), 'httpd/main', program);
  if (!made.ok) throw new Error(`examples/httpd does not build: ${made.error || made.diagnostics.join('\n')}`);
  const child = spawn(program, [String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (data) => {
      text += data;
      const found = /127\.0\.0\.1:(\d+)/.exec(text);
      if (found) resolve({ port: Number(found[1]), close: () => child.kill() });
    });
    child.on('exit', (code) => reject(new Error(`server exited with code ${code}`)));
  });
}

const { convert } = require('../imgconv/convert.js');

let failures = 0;
let checks = 0;
function expect(ok, label) {
  checks += 1;
  if (!ok) {
    failures += 1;
    console.log(`  FAIL: ${label}`);
  }
}

function request(port, method, target, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: body ? { 'Content-Length': body.length } : {} }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// Raw bytes in several pieces with pauses: the request arrives bit by bit.
function raw(port, pieces) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const parts = [];
    socket.on('data', (d) => parts.push(d));
    socket.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    socket.on('error', reject);
    let i = 0;
    const send = () => {
      if (i < pieces.length) {
        socket.write(pieces[i++]);
        setTimeout(send, 20);
      }
    };
    socket.on('connect', send);
  });
}

function samplePng() {
  const width = 20, height = 10;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set([x * 12, y * 25, 77, x < 10 ? 255 : 128], y * (width * 4 + 1) + 1 + x * 4);
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let c = 0xffffffff;
    for (const b of body) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  const server = await start(0);
  const port = server.port;
  try {
    const home = await request(port, 'GET', '/');
    expect(home.status === 200 && /text\/html/.test(home.type) && home.body.toString().includes('<h1>Image converter</h1>'), 'GET / gives the page');
    expect(/<input type="file"/.test(home.body.toString()) && home.body.toString().includes("fetch('/convert?to=' + to"), 'the page has a form sending the file to /convert');

    const hello = await request(port, 'GET', '/hello?name=Za%C5%BC%C3%B3%C5%82%C4%87+g%C4%99%C5%9Bl%C4%85');
    expect(hello.status === 200 && hello.body.toString() === 'Hello, Zażółć gęślą!\n', 'GET /hello with a UTF-8 parameter');
    expect((await request(port, 'GET', '/hello')).body.toString() === 'Hello, world!\n', 'GET /hello without a parameter');

    const about = await request(port, 'GET', '/about?to=qoi&name=' + encodeURIComponent('<script>alert("x")</script> & Ola'));
    const aboutBody = about.body.toString();
    expect(about.status === 200 && /text\/html/.test(about.type), 'GET /about gives an HTML page');
    expect(aboutBody.includes('<h1>Hello, &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Ola!</h1>') && !aboutBody.includes('<script>'), 'text from the request is escaped');
    expect(aboutBody.includes('<li title="format qoi"><code>qoi</code> — image/qoi<b> (selected)</b></li>') && aboutBody.includes('<li title="format png"><code>png</code> — image/png</li>'), 'list of formats with the selected one marked');
    expect(aboutBody.includes('<p><a href="/">Back to the converter</a></p>') && aboutBody.startsWith('<!doctype html>'), 'link and document header');
    expect((await request(port, 'DELETE', '/about')).status === 405, 'wrong method on /about: 405');

    expect((await request(port, 'GET', '/missing')).status === 404, 'unknown path: 404');
    expect((await request(port, 'DELETE', '/hello')).status === 405, 'wrong method: 405');
    expect((await request(port, 'GET', '/hello?name=%ZZ')).status === 400, 'invalid percent encoding: 400');

    const png = samplePng();
    const info = await request(port, 'POST', '/info', png);
    expect(info.status === 200 && info.body.toString() === '{"format":"png","width":20,"height":10,"opaque":false}\n', 'POST /info describes the image');

    for (const format of ['qoi', 'bmp', 'ppm', 'png']) {
      const res = await request(port, 'POST', `/convert?to=${format}`, png);
      const name = { qoi: 'toQoi', bmp: 'toBmp', ppm: 'toPpm', png: 'toPng' }[format];
      expect(res.status === 200 && res.body.equals(convert(png, name)), `POST /convert?to=${format} gives the same as the converter`);
    }
    expect((await request(port, 'POST', '/convert?to=gif', png)).status === 400, 'unknown output format: 400');
    const broken = await request(port, 'POST', '/convert?to=qoi', Buffer.from('not an image'));
    expect(broken.status === 422 && broken.body.toString() === 'unknown file format\n', 'body that is not an image: 422');

    // A large request arrives in many packets; the server waits for all of it.
    const big = convert(png, 'toBmp');
    const pieces = [`POST /info HTTP/1.1\r\nHost: x\r\nContent-`, `Length: ${big.length}\r\n\r`, '\n', big.subarray(0, 300), big.subarray(300)];
    const answer = await raw(port, pieces);
    expect(/^HTTP\/1\.1 200 OK\r\n/.test(answer) && answer.endsWith('{"format":"bmp","width":20,"height":10,"opaque":false}\n'), 'request in pieces');

    expect(/^HTTP\/1\.1 400 /.test(await raw(port, ['this is not HTTP\r\n\r\n'])), 'garbage instead of a request: 400');
    expect(/^HTTP\/1\.1 400 /.test(await raw(port, ['POST /info HTTP/1.1\r\nContent-Length: abc\r\n\r\n'])), 'invalid Content-Length: 400');

    // A connection that started a request and went silent does not block the others.
    const idle = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => idle.on('connect', resolve));
    idle.write('GET /hello HTTP/1.1\r\n');
    expect((await request(port, 'GET', '/hello?name=beside')).body.toString() === 'Hello, beside!\n', 'request beside a silent connection');
    const late = new Promise((resolve) => idle.on('data', (d) => resolve(d.toString('utf8'))));
    idle.write('Host: x\r\n\r\n');
    expect((await late).endsWith('Hello, world!\n'), 'the silent connection finishes its request later');
    idle.destroy();

    // Several connections at once.
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => request(port, 'GET', `/hello?name=${i}`)));
    expect(many.every((r, i) => r.body.toString() === `Hello, ${i}!\n`), '20 connections at once');
  } finally {
    server.close();
  }
  console.log(failures === 0 ? `ok: ${checks} checks` : `FAILURES: ${failures} of ${checks}`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
