#!/usr/bin/env node
// A stand-in for Claude Code in YOLO's test (workshop/talks): the messages of `claude -p`
// with JSON lines both ways, in the shapes 2.1.355 sends them. It keeps conversations as
// files under CLAUDE_CONFIG_DIR, as Claude Code does, and logs how it was started and what
// it was told to FAKE_LOG.
//
//   YOLO_CLAUDE="node workshop/test/fake-claude.js" YOLO --script FILE
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const args = process.argv.slice(2);
const log = (text) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${text}\n---\n`); };
// Nobody is logged in while the file FAKE_LOGGED_OUT names is there.
const loggedOut = () => !!process.env.FAKE_LOGGED_OUT && fs.existsSync(process.env.FAKE_LOGGED_OUT);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: !loggedOut() }, null, 2)); process.exit(0); }
log(`started ${args.join(' ')}`);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const id = after('--resume') || after('--session-id');
const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
const file = path.join(folder, `${id}.jsonl`);
if (after('--resume') && !fs.existsSync(file)) { console.error(`No conversation found with session ID: ${id}`); process.exit(1); }
// Its auto mode: files are written without asking. FAKE_NO_AUTO: it has none for this person.
let mode = after('--permission-mode') === 'auto' && !process.env.FAKE_NO_AUTO ? 'auto' : 'default';
const kept = !args.includes('--no-session-persistence');

const send = (m) => process.stdout.write(`${JSON.stringify({ ...m, session_id: id })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = (m) => { if (kept) { fs.mkdirSync(folder, { recursive: true }); fs.appendFileSync(file, `${JSON.stringify({ isSidechain: false, ...m, sessionId: id })}\n`); } };
let number = 0;
let stopped = false;
const waiting = new Map();
const event = (e) => send({ type: 'stream_event', event: e, parent_tool_use_id: null });
const whole = (content) => { const m = { type: 'assistant', message: { role: 'assistant', content: [content] }, parent_tool_use_id: null }; send(m); save(m); };

async function say(text) {
  event({ type: 'message_start', message: { role: 'assistant', content: [] } });
  for (const p of text.match(/[\s\S]{1,16}/g)) { event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } }); await sleep(3); }
  whole({ type: 'text', text });
}
async function use(name, input, run) {
  const use = `toolu_${++number}`;
  event({ type: 'message_start', message: { role: 'assistant', content: [] } });
  whole({ type: 'tool_use', id: use, name, input });
  const answer = mode === 'auto' ? { response: { behavior: 'allow' } } : await new Promise((done) => {
    waiting.set(`ask-${number}`, done);
    send({ type: 'control_request', request_id: `ask-${number}`, request: { subtype: 'can_use_tool', tool_name: name, input, permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], tool_use_id: use } });
  });
  if (mode !== 'auto') log(`answer ${JSON.stringify(answer.response)}`);
  const allowed = answer.response.behavior === 'allow';
  if (allowed) run();
  const m = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: use, content: allowed ? `File created successfully at: ${input.file_path}` : answer.response.message, is_error: !allowed }] }, parent_tool_use_id: null };
  send(m); save(m);
  return allowed;
}
const end = (more) => send({ type: 'result', subtype: 'success', is_error: false, result: '', ...more });

async function turn(content) {
  const text = content.map((c) => (c.type === 'image' ? `[picture ${c.source.media_type}, ${Buffer.from(c.source.data, 'base64').length} bytes]` : c.text)).join('');
  log(text);
  save({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
  send({ type: 'system', subtype: 'init', cwd: process.cwd(), permissionMode: mode, tools: [] });
  send({ type: 'something_new', of: 'a later version' });
  if (loggedOut()) { whole({ type: 'text', text: 'Not logged in · Please run /login' }); return end({ is_error: true, result: 'Not logged in · Please run /login' }); }
  if (text.includes('[YOLO name]')) { await say('Beeping'); return end(); }
  if (text.includes('[YOLO audit]')) { await say('CLEAN'); return end(); }
  if (text.includes('[YOLO judge]')) { await say('ALLOW\nIt plays the tone the person asked for.'); return end(); }
  if (text.includes('Fall over')) { console.error('out of memory'); process.exit(3); }
  // As the real one when its input ends in the middle of an answer: it goes on.
  if (text.includes('Never end')) { fs.writeFileSync(path.join(process.cwd(), 'pid.txt'), String(process.pid)); await sleep(20000); }
  if (text.includes('Take your time')) {
    for (let i = 0; i < 100 && !stopped; i++) await sleep(50);
    if (stopped) { send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, parent_tool_use_id: null }); return end({ subtype: 'error_during_execution', is_error: true }); }
  }
  if (text.includes('Make a beep')) {
    const target = path.join(process.cwd(), 'main.yolo');
    const source = fs.readFileSync(path.join(__dirname, 'beeper.yolo'), 'utf8');
    const written = await use('Write', { file_path: target, content: source }, () => fs.writeFileSync(target, source));
    await say(written ? 'Done: **main.yolo** beeps.' : 'I did not write it.');
    return end();
  }
  await say(after('--resume') ? 'I remember.' : 'Hello.');
  return end();
}

let last = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_response') { const done = waiting.get(m.response.request_id); if (done) done(m.response); }
  else if (m.type === 'control_request' && m.request.subtype === 'set_permission_mode') {
    const refused = m.request.mode === 'auto' && process.env.FAKE_NO_AUTO;
    if (!refused) mode = m.request.mode;
    log(`mode ${m.request.mode}`);
    send({ type: 'control_response', response: refused ? { subtype: 'error', request_id: m.request_id, error: 'auto mode is not available' } : { subtype: 'success', request_id: m.request_id, response: { mode } } });
  } else if (m.type === 'control_request' && m.request.subtype === 'initialize') {
    // What it offers (M637): asked by YOLO in a process of its own.
    const levels = ['low', 'medium', 'high'];
    send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models: [
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 9 · For everything', supportsEffort: true, supportedEffortLevels: levels },
      { value: 'opus', displayName: 'Opus 9', description: 'For everything', supportsEffort: true, supportedEffortLevels: levels },
      { value: 'sonnet', displayName: 'Sonnet 9', description: 'For most things', supportsEffort: true, supportedEffortLevels: levels },
      { value: 'haiku', displayName: 'Haiku 9', description: 'For quick answers' }] } } });
  } else if (m.type === 'control_request') { stopped = m.request.subtype === 'interrupt'; send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }); }
  else if (m.type === 'user') last = last.then(() => { stopped = false; return turn(m.message.content); });
}).on('close', () => last.then(() => process.exit(0)));
