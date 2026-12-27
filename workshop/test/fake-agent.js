#!/usr/bin/env node
// A fake ACP agent for YOLO's test: it speaks the protocol on stdio as
// claude-agent-acp does and answers a prompt by writing a tool into the session's folder
// (one that asks for a folder and lists it), as a real agent would.
//
//   YOLO --agent "node workshop/test/fake-agent.js" --script FILE
'use strict';
const readline = require('readline');
const fs = require('fs');
const path = require('path');

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const sessions = new Map();     // id -> folder
let nextId = 1000;
const waiting = new Map();

async function say(sessionId, text) {
  for (const p of text.match(/[\s\S]{1,24}/g) || []) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: p } });
    await sleep(5);
  }
}

// The tool the agent writes: a panel with a button that asks for a folder, its entries
// and a chart of their kinds.
const tool = fs.readFileSync(path.join(__dirname, 'tool.yolo'), 'utf8');
// As Antigravity (FAKE_AGY): `agy login --status` says whether somebody is logged in (nobody
// while the file FAKE_LOGGED_OUT names is there), and `agy acp` is the agent, with modes.
const agy = Boolean(process.env.FAKE_AGY);
const loggedOut = () => !!process.env.FAKE_LOGGED_OUT && fs.existsSync(process.env.FAKE_LOGGED_OUT);
if (agy && process.argv[2] === 'login') process.exit(loggedOut() ? 1 : 0);
if (agy && process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `started ${process.argv.slice(2).join(' ')}\n---\n`);
const mode = (id, name) => ({ id, name, description: '' });
// What a session of Antigravity's offers (M637): a model, and how hard it thinks; the second
// model thinks in fewer ways.
const set = new Map();
const options = (id) => {
  const now = set.get(id) || { model: 'gem-pro', thinking: 'low' };
  const value = (v, name) => ({ value: v, name });
  return [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: now.model, options: [{ group: 'new', name: 'New', options: [value('gem-pro', 'Gem Pro'), value('gem-flash', 'Gem Flash')] }] },
    { id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: now.thinking, options: [value('low', 'Low'), value('high', 'High')].concat(now.model === 'gem-pro' ? [value('deep', 'Deep')] : []) }];
};
const modes = () => ({ currentModeId: 'default', availableModes: [mode('default', 'Default'), mode('accept-edits', 'Accept edits')].concat(process.env.FAKE_NO_AUTO ? [] : [mode('auto', 'Auto')]).concat([mode('plan', 'Plan')]) });

async function prompt(sessionId, text) {
  const dir = sessions.get(sessionId);
  if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, text + '\n---\n');
  // YOLO's auto mode asks for a verdict: by a word in the tool's reason.
  if (text.includes('[YOLO judge]')) {
    if (text.includes('think long')) await sleep(10000);
    if (text.includes('please refuse')) await say(sessionId, 'REFUSE\nNothing the person asked for needs this.');
    else if (text.includes('reason unclear')) await say(sessionId, 'ASK\nIt is not clear what the sound is for.');
    else await say(sessionId, 'ALLOW\nIt plays the tone the person asked for.');
    return 'end_turn';
  }
  // A new tool's name and icon.
  if (text.includes('[YOLO name]')) {
    if (text.includes('no name')) { await say(sessionId, 'I would rather build it, if you tell me more about what you have in mind.'); return 'end_turn'; }
    await say(sessionId, 'Folder lister\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#7c3aed"/><path d="M5 8h5l2 2h7v8H5Z" fill="white"/></svg>');
    return 'end_turn';
  }
  // The audit before a tool runs or is published: by a word in what is audited.
  if (text.includes('[YOLO audit]')) {
    if (text.includes('audit finds')) await say(sessionId, 'FOUND\nmain.yolo: it sends what you type to a site it does not name.');
    else if (text.includes('audit wavers')) await say(sessionId, 'It looks fine to me.');
    else await say(sessionId, 'CLEAN');
    return 'end_turn';
  }
  const add = /Add the line (.*)/.exec(text);
  if (add) {
    fs.appendFileSync(path.join(dir, 'main.yolo'), `${add[1]}\n`);
    await say(sessionId, 'Added.');
    return 'end_turn';
  }
  const swap = /Replace (.*) with (.*)/.exec(text);
  if (swap) {
    const file = path.join(dir, 'main.yolo');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split(swap[1]).join(swap[2]));
    await say(sessionId, 'Replaced.');
    return 'end_turn';
  }
  if (text.includes('Draw an icon')) {
    fs.writeFileSync(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0f766e"/><path d="M9 17V6l9-2v11" fill="none" stroke="white" stroke-width="2"/><circle cx="7" cy="17" r="3" fill="white"/><circle cx="16" cy="15" r="3" fill="white"/></svg>');
    await say(sessionId, 'There is an icon now.');
    return 'end_turn';
  }
  if (text.includes('Fall over')) process.exit(3);
  if (text.includes('Take your time')) {
    await sleep(3000);
    await say(sessionId, 'Nothing to change.');
    return 'end_turn';
  }
  const rename = /Rename it to (.*)/.exec(text);
  if (rename) {
    fs.writeFileSync(path.join(dir, 'rename.txt'), `${rename[1]}\n`);
    await say(sessionId, 'Renamed.');
    return 'end_turn';
  }
  await say(sessionId, 'I will write a tool with a panel: a button asks for a folder, then it lists the entries and charts their kinds.');
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'Write main.yolo', kind: 'edit', status: 'in_progress', locations: [{ path: path.join(dir, 'main.yolo') }] });
  fs.writeFileSync(path.join(dir, 'main.yolo'), tool);
  await sleep(20);
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'completed', content: [{ type: 'diff', path: path.join(dir, 'main.yolo'), oldText: null, newText: tool }] });
  await say(sessionId, 'Done: **main.yolo** shows a panel. Press Run, then *Choose folder…*.');
  return 'end_turn';
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (msg.id !== undefined && !msg.method) {
    const resolve = waiting.get(msg.id);
    if (resolve) { waiting.delete(msg.id); resolve(msg.result); }
    return;
  }
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-agent', title: 'Fake Agent', version: '1.0' }, agentCapabilities: { loadSession: agy || Boolean(process.env.FAKE_HISTORY) }, authMethods: [] } });
      break;
    case 'session/new': {
      if (agy && loggedOut()) { send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } }); break; }
      const id = `fake-${nextId++}`;
      sessions.set(id, p.cwd);
      send({ id: msg.id, result: agy ? { sessionId: id, modes: modes(), configOptions: options(id) } : { sessionId: id } });
      break;
    }
    case 'session/set_config_option': {
      const now = { ...(set.get(p.sessionId) || { model: 'gem-pro', thinking: 'low' }), [p.configId]: p.value };
      set.set(p.sessionId, now);
      if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `option ${p.configId}=${p.value}\n---\n`);
      send({ id: msg.id, result: { configOptions: options(p.sessionId) } });
      break;
    }
    case 'session/set_mode':
      if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `mode ${p.modeId}\n---\n`);
      send({ id: msg.id, result: {} });
      break;
    // A past conversation of FAKE_HISTORY turns, played back as the real agent does.
    case 'session/load':
      if (agy && !p.sessionId.startsWith('fake-')) { send({ id: msg.id, error: { code: -32002, message: `Session not found: ${p.sessionId}` } }); break; }
      sessions.set(p.sessionId, p.cwd);
      for (let i = 0; i < Number(process.env.FAKE_HISTORY); i++) {
        update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `Change ${i}` } });
        update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: `h${i}`, title: `Edit part ${i}`, kind: 'edit', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'let x = 1\n'.repeat(200) } }] });
        update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Part **${i}** is changed.\n\n- first\n- second\n` } });
      }
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n## Summary\n\nWhat it does:\n\n1. reads `rates.json`\n2. draws a chart, with a longer line that goes on to the next one\n   - in colour\n\n> Prices are yesterday\'s.\n\n| Day | Rate |\n| --- | --- |\n| Mon | 4.01 |\n\n```\nlet x = 1\n```\n' } });
      send({ id: msg.id, result: agy ? { configOptions: options(p.sessionId) } : {} });
      break;
    case 'session/cancel':
      break;
    case 'session/prompt': {
      // A picture is logged as [picture TYPE, N bytes].
      const text = (p.prompt || []).map((c) => c.type === 'image' ? `[picture ${c.mimeType}, ${Buffer.from(c.data, 'base64').length} bytes]` : (c.text || '')).join('');
      const stop = await prompt(p.sessionId, text);
      send({ id: msg.id, result: { stopReason: stop } });
      break;
    }
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } });
  }
});
process.stdin.on('end', () => process.exit(0));
