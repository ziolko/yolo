#!/usr/bin/env node
// A stand-in for Codex in YOLO's test (workshop/talks, workshop/codex): the messages of
// `codex app-server`, JSON lines both ways, in the shapes 0.180 sends them. It keeps threads
// as files under CODEX_HOME, and logs how it was started and what it was told to FAKE_LOG.
//
//   YOLO_CODEX="node workshop/test/fake-codex.js" YOLO --script FILE
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const args = process.argv.slice(2);
const log = (text) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${text}\n---\n`); };
// Nobody is logged in while the file FAKE_LOGGED_OUT names is there.
const loggedOut = () => !!process.env.FAKE_LOGGED_OUT && fs.existsSync(process.env.FAKE_LOGGED_OUT);
if (args[0] === 'login') { console.log(loggedOut() ? 'Not logged in' : 'Logged in using ChatGPT'); process.exit(loggedOut() ? 1 : 0); }
if (args[0] !== 'app-server') { console.error(`unexpected arguments: ${args.join(' ')}`); process.exit(2); }
log(`started ${args.join(' ')}`);
const threads = path.join(process.env.CODEX_HOME, 'threads');
fs.mkdirSync(threads, { recursive: true });

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let greeted = false;
let thread = '';
let kept = true;
let resumed = false;
let number = 0;
let turn = null;      // { id, stopped }
const waiting = new Map();
const note = (method, params) => send({ method, params: { threadId: thread, turnId: turn ? turn.id : null, ...params } });

async function say(text) {
  const id = `msg-${++number}`;
  note('item/started', { item: { type: 'agentMessage', id, text: '' } });
  for (const p of text.match(/[\s\S]{1,16}/g)) { note('item/agentMessage/delta', { itemId: id, delta: p }); await sleep(3); }
  note('item/completed', { item: { type: 'agentMessage', id, text } });
}
const ask = (method, params) => new Promise((done) => {
  const id = ++number;
  waiting.set(id, done);
  send({ id, method, params: { threadId: thread, turnId: turn.id, ...params } });
});
// A file written: asked for unless this turn may write there.
async function write(file, content, policy) {
  const id = `call-${++number}`;
  const item = { type: 'fileChange', id, changes: [{ path: file, kind: { type: 'add' }, diff: content }], status: 'inProgress' };
  note('item/started', { item });
  const may = policy.sandboxPolicy.type === 'workspaceWrite' && policy.sandboxPolicy.writableRoots.some((r) => file.startsWith(`${fs.realpathSync(r)}/`));
  let decision = 'accept';
  if (!may) {
    decision = (await ask('item/fileChange/requestApproval', { itemId: id, startedAtMs: Date.now() })).decision;
    log(`answer ${decision}`);
    note('serverRequest/resolved', { requestId: number });
  }
  const done = decision === 'accept' || decision === 'acceptForSession';
  if (done) fs.writeFileSync(file, content);
  note('item/completed', { item: { ...item, status: done ? 'completed' : 'declined' } });
  return done;
}
async function run(command, output) {
  const id = `call-${++number}`;
  const item = { type: 'commandExecution', id, command: `/bin/zsh -lc '${command}'`, cwd: process.cwd(), commandActions: [], status: 'inProgress' };
  note('item/started', { item });
  await sleep(5);
  note('item/completed', { item: { ...item, status: 'completed', aggregatedOutput: output, exitCode: 0, durationMs: 5 } });
}
const end = (status, error) => { const t = turn; turn = null; send({ method: 'turn/completed', params: { threadId: thread, turn: { id: t.id, items: [], status, error: error || null } } }); };

async function answer(input, policy) {
  const text = input.map((c) => (c.type === 'image' ? `[picture ${c.url.slice(5, c.url.indexOf(';'))}, ${Buffer.from(c.url.slice(c.url.indexOf(',') + 1), 'base64').length} bytes]` : c.text)).join('');
  log(`${policy.approvalPolicy} ${policy.sandboxPolicy.type}: ${text}`);
  if (policy.model || policy.effort) log(`with ${policy.model || '-'} ${policy.effort || '-'}`);
  if (kept) fs.appendFileSync(path.join(threads, thread), `${text}\n`);
  note('something/new', { of: 'a later version' });
  if (loggedOut()) return end('failed', { message: 'unexpected status 401 Unauthorized', codexErrorInfo: 'unauthorized', additionalDetails: null });
  if (text.includes('[YOLO name]')) { await say('Beeping'); return end('completed'); }
  if (text.includes('[YOLO audit]')) { await say('CLEAN'); return end('completed'); }
  if (text.includes('[YOLO judge]')) { await say('ALLOW\nIt plays the tone the person asked for.'); return end('completed'); }
  if (text.includes('Fall over')) { console.error('out of memory'); process.exit(3); }
  if (text.includes('Take your time')) {
    for (let i = 0; i < 100 && !turn.stopped; i++) await sleep(50);
    if (turn.stopped) return end('interrupted');
  }
  if (text.includes('Make a beep')) {
    note('turn/plan/updated', { plan: [{ step: 'Write the tool', status: 'inProgress' }, { step: 'Check it', status: 'pending' }] });
    await say('I will write it.');
    await run('ls -la', 'main.yolo\n');
    const target = path.join(process.cwd(), 'main.yolo');
    const written = await write(target, fs.readFileSync(path.join(__dirname, 'beeper.yolo'), 'utf8'), policy);
    await say(written ? 'Done: **main.yolo** beeps.' : 'I did not write it.');
    return end('completed');
  }
  await say(resumed ? 'I remember.' : 'Hello.');
  return end('completed');
}

let last = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const p = m.params || {};
  if (m.jsonrpc !== undefined) { console.error('the jsonrpc member is not sent to Codex'); process.exit(4); }
  if (m.method === undefined) { const done = waiting.get(m.id); if (done) { waiting.delete(m.id); done(m.result || { decision: 'decline' }); } return; }
  if (m.method === 'initialize') { greeted = true; return send({ id: m.id, result: { userAgent: 'fake-codex', platformFamily: 'unix', platformOs: 'macos' } }); }
  if (m.method === 'initialized') return undefined;
  if (!greeted) return send({ id: m.id, error: { code: -32600, message: 'Not initialized' } });
  switch (m.method) {
    case 'thread/start':
      thread = `thread-${Date.now()}-${process.pid}`;
      kept = !p.ephemeral;
      log(`thread ${p.approvalPolicy} ${p.sandbox}${p.ephemeral ? ' ephemeral' : ''}${p.config ? ` ${JSON.stringify(p.config)}` : ''}`);
      send({ id: m.id, result: { thread: { id: thread } } });
      return send({ method: 'thread/started', params: { thread: { id: thread } } });
    case 'thread/resume':
      if (!fs.existsSync(path.join(threads, p.threadId))) return send({ id: m.id, error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` } });
      thread = p.threadId;
      resumed = true;
      log(`resumed ${thread}`);
      return send({ id: m.id, result: { thread: { id: thread } } });
    case 'turn/start':
      turn = { id: `turn-${++number}`, stopped: false };
      send({ id: m.id, result: { turn: { id: turn.id, items: [], status: 'inProgress' } } });
      note('turn/started', { turn: { id: turn.id, items: [], status: 'inProgress' } });
      last = last.then(() => answer(p.input, p));
      return undefined;
    // What it offers (M637).
    case 'model/list': {
      const efforts = (all) => all.map((e) => ({ reasoningEffort: e, description: `Thinks ${e}` }));
      const model = (id, name, isDefault, all) => ({ id, model: id, displayName: name, description: `${name} of the fake`, hidden: false, isDefault, defaultReasoningEffort: 'medium', supportedReasoningEfforts: efforts(all) });
      return send({ id: m.id, result: { data: [model('gpt-a', 'GPT-A', true, ['low', 'medium', 'high']), model('gpt-b', 'GPT-B', false, ['low', 'high']), { ...model('gpt-old', 'GPT-Old', false, []), hidden: true }], nextCursor: null } });
    }
    case 'turn/interrupt':
      if (turn && turn.id === p.turnId) turn.stopped = true;
      return send({ id: m.id, result: {} });
    default:
      return send({ id: m.id, error: { code: -32601, message: `no method ${m.method}` } });
  }
}).on('close', () => last.then(() => process.exit(0)));
