#!/usr/bin/env node
// YOLO end to end: the program (build/workshop/workshop-test) with the fake agent,
// driven by scripts in headless mode. A tool is made and written by the agent, run under
// the JIT and the sandbox, asks for a folder (answered by --pick), and the answer is
// remembered: the second run is not asked, and taking the grant back asks again.
//
// The numbered scenarios run side by side, each with tools of its own.
//
//   node workshop/test/test.js [--shots DIR] [--only TEXT] [--app FILE]   the scenarios with TEXT in them
'use strict';
const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pixelsOf } = require('../../tools/pixels.js');

const root = path.resolve(__dirname, '../..');
// --app FILE: the scenarios with a program made already, such as the one in YOLO.app.
const made = process.argv.includes('--app') ? path.resolve(process.argv[process.argv.indexOf('--app') + 1]) : null;
const bin = made || path.join(root, 'build/workshop/workshop-test');
const shots = process.argv.includes('--shots') ? path.resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null;
fs.mkdirSync(path.dirname(bin), { recursive: true });
if (!made) execFileSync(path.join(root, 'build/compiler'), ['build', path.join(root, 'workshop/main.yolo'), '--root', root, '--runtime', require('../../tools/compile.js').runtimeObject('-O2').object, '-o', bin], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'workshop-'));
const helper = path.join(scratch, 'scene-helper');
const picked = path.join(scratch, 'picked');
fs.mkdirSync(picked);
for (const f of ['b.txt', 'a.txt', 'c.md']) fs.writeFileSync(path.join(picked, f), f);
fs.writeFileSync(path.join(scratch, 'sketch.jpg'), Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6]));
const agent = `node ${path.join(__dirname, 'fake-agent.js')}`;
let failed = 0;
const check = (ok, what, shown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) { failed++; if (shown !== undefined) console.log(shown); } };
const shot = (name) => shots ? `shot ${path.join(shots, name)}.png` : '';
// A home folder with these tools ({ id, name, source, why }: why replaces the reason
// beeper.yolo asks for sound with), auto mode on or off, and what runs in it.
const world = (name, auto, tools) => {
  const dir = path.join(scratch, name);
  const home = path.join(dir, 'Tools');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'workshop.json'), JSON.stringify({ auto, agent: 'claude' }));
  for (const t of tools) {
    fs.mkdirSync(path.join(home, t.id));
    fs.writeFileSync(path.join(home, t.id, 'tool.json'), JSON.stringify({ name: t.name, session: t.session || '' }));
    const source = fs.readFileSync(path.join(__dirname, t.source), 'utf8');
    fs.writeFileSync(path.join(home, t.id, 'main.yolo'), t.why ? source.replace('plays a short tone when you press Beep', t.why) : source);
  }
  const prompts = path.join(dir, 'prompts.txt');
  const read = (rel) => { try { return fs.readFileSync(path.join(home, rel), 'utf8'); } catch (e) { return ''; } };
  const run = (lines, env = {}) => new Promise((done, fail) => {
    const file = path.join(dir, 'script.txt');
    fs.writeFileSync(file, lines.filter(Boolean).join('\n'));
    execFile(bin, ['--home', home, ...(env.YOLO_CLAUDE || env.YOLO_CODEX || env.YOLO_ANTIGRAVITY ? [] : ['--agent', agent]), '--script', file, ...(env.DIALOG ? [] : ['--pick', env.PICK || picked, '--pick-file', path.join(picked, 'c.md'), '--picture', path.join(scratch, 'sketch.jpg')])],
      { encoding: 'utf8', env: { ...process.env, LANG_AUDIO: 'null', FAKE_LOG: prompts, ...env }, timeout: 120000 },
      (error, stdout, stderr) => (error ? fail(new Error(`${name}: ${error.message}\n${stdout}${stderr}`)) : done(stdout)));
  });
  return { read, run, prompts: () => fs.readFileSync(prompts, 'utf8') };
};
// The chat of a tool, closed until asked for (M568), is opened from its menu.
const edit = (id) => [`click menu:${id}`, `click chat:show:${id}`];
const lister = { id: 'folder-lister', name: 'Folder lister', source: 'tool.yolo' };
const beeper = { id: 'beeper', name: 'Beeper', source: 'beeper.yolo' };
const like = (id, name, why) => ({ id, name, source: 'beeper.yolo', why });

const scenarios = [];
// Without the app: the address of a tool's repository, and copying code from the chat.
for (const [file, what] of [['git.yolo', 'addresses of repositories'], ['snippet.yolo', 'the button on a block of code gives the code'], ['serve.yolo', 'what tools may ask for, and what a yes covers'], ['audit.yolo', 'what is audited, and what passes'], ['naming.yolo', 'names and icons of new tools'], ['attention.yolo', 'the icon of a tool that wants attention'], ['speaking.yolo', 'a tool\'s speaker: when it is done with, and how much waits']]) try {
  execFileSync(path.join(root, 'build/compiler'), ['test', path.join(__dirname, file), '--root', root], { cwd: root, encoding: 'utf8', env: { ...process.env, LANG_AUDIO: 'null' } });
  check(true, what);
} catch (e) { check(false, what, `${e.stdout}${e.stderr}`); }
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : '';
// after: run once the others are done, one at a time. For those whose result depends on
// times or on memory, which the scenarios beside them disturb.
const after = [];
const scenario = (body, alone = false) => { if (String(body).includes(only)) (alone ? after : scenarios).push(body); };

// 1. A new tool, written by the agent from a prompt.
scenario(async () => {
  const w = world('lister', false, []), { read, run } = w;
  let out;
  out = await run(['idle', shot('1-empty'), 'type List the files, please', 'click picture:add', 'wait 50', 'key enter', 'wait 60', shot('2-building'), 'idle', 'wait 100', shot('2-written'), 'quit']);
  check(JSON.parse(read('list-the-files-please/tool.json') || '{}').name === 'Folder lister', 'the idea alone makes a tool: it is given a name', out);
  check(read('list-the-files-please/icon.svg').includes('#7c3aed') && !out.includes('nothing to click'), 'and an icon', out);
  check(read('list-the-files-please/main.yolo').includes('grant.readFolder'), 'the agent wrote main.yolo in the tool\'s folder');
  const prompts = w.prompts();
  check(prompts.includes('[YOLO]') && prompts.includes('std/grant') && prompts.includes('List the files, please') && prompts.split('[picture').length === 3, 'the first prompt carries the briefing');
  check(prompts.includes('# Writing a tool') && prompts.includes('## std/ui/item') && prompts.indexOf('# Writing a tool') < prompts.indexOf('You are building a tool') && prompts.split('# Writing a tool').length === 2, 'and the manual before it, once (M643)');

  // 2. Run: the tool shows its panel; its button asks for a folder; the person picks one;
  // the panel lists the entries.
  out = await run(['idle', 'idle', shot('3-panel'), 'click t.list-the-files-please.pick', 'asked', shot('4-asked'), 'click grant:pick:*', 'wait 400', shot('5-listed'), 'quit']);
  const grants = JSON.parse(read('.private/list-the-files-please/grants.json') || '{}');
  check((grants.folders || []).length === 1 && grants.folders[0].path === picked && grants.folders[0].writable === false, 'the folder is remembered, read-only', out + read('.private/list-the-files-please/grants.json'));
  check(out.includes('listed 3 entries'), 'the tool listed the folder after its button was clicked', out);

  // 3. Run again: answered from what was remembered, not asked.
  out = await run(['idle', 'idle', 'click t.list-the-files-please.pick', 'wait 400', 'click shield', 'click revoke:folder:0', 'idle', 'quit']);
  check(out.includes('listed 3 entries') && !out.includes('nothing to click'), 'the second run was not asked', out);
  check(JSON.parse(read('.private/list-the-files-please/grants.json')).folders.length === 0, 'taking the folder back forgets it');

  // 4. After taking it back, a run asks again; refusing is the tool's error, shown in its panel.
  out = await run(['idle', 'idle', 'click t.list-the-files-please.pick', 'asked', 'click grant:refuse:*', 'wait 300', shot('6-refused'), 'quit']);
  check(!out.includes('nothing to click'), 'asked again after it was taken back', out);
  check(!out.includes('listed'), 'a refused folder is not read', out);
  check(JSON.parse(read('.private/list-the-files-please/grants.json')).folders.length === 0, 'a refusal is not remembered');
});

// 5. Sound: a tool asks for the speaker when its button is pressed; allowed, it plays
// (on no device: LANG_AUDIO=null takes the samples in real time); remembered; taken back.
scenario(async () => {
  const { read, run } = world('sound', false, [beeper]);
  let out;
  out = await run(['idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'asked', shot('7-sound-asked'), 'click grant:allow:*', 'wait 1500', shot('8-played'), 'quit']);
  check(out.includes('played 22050 frames'), 'the tool played half a second once allowed', out);
  check(JSON.parse(read('.private/beeper/grants.json') || '{}').sound === true, 'playing sound is remembered');
  out = await run(['idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'wait 1500', 'click shield', 'click revoke:sound:0', 'idle', 'quit']);
  check(out.includes('played 22050 frames') && !out.includes('nothing to click'), 'the second time it played without asking', out);
  check(JSON.parse(read('.private/beeper/grants.json')).sound === false, 'taking sound back forgets it');
  out = await run(['idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'asked', 'click grant:refuse:*', 'wait 300', 'quit']);
  check(out.includes('No sound: the person said no'), 'a refused speaker is the tool\'s error', out);
});

// 6. Two tools at once: each runs, asks and is answered on its own; the sidebar marks them.
scenario(async () => {
  const { run } = world('two', false, [beeper, lister]);
  let out;
  out = await run(['idle', 'click tool:folder-lister', 'idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'asked', shot('9-two-running'),
    'click grant:allow:*', 'click tool:folder-lister', 'click t.folder-lister.pick', 'asked', 'click grant:pick:*', 'wait 1500', shot('10-both-done'), 'quit']);
  check(out.includes('output of folder-lister:\nlisted 3 entries') && out.includes('output of beeper:\nplayed 22050 frames') && !out.includes('nothing to click'), 'two tools ran at once, each answered on its own', out);
});

// 33. Two tools play sound at the same time (M600), and one that ends leaves the other's alone.
scenario(async () => {
  const w = world('duet', false, [beeper, like('second', 'Second', 'plays a second tone')]);
  for (const id of ['beeper', 'second']) {
    fs.mkdirSync(path.join(scratch, 'duet/Tools/.private', id), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'duet/Tools/.private', id, 'grants.json'), JSON.stringify({ sound: true }));
  }
  const both = ['idle', 'click tool:second', 'idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'click tool:second', 'click t.second.beep'];
  let out = await w.run([...both, 'wait 1500', 'quit']);
  check(out.split('played 22050 frames').length === 3 && !out.includes('No sound'), 'two tools play at once', out);
  out = await w.run([...both, 'click menu:beeper', 'click halt:beeper', 'wait 1500', 'quit']);
  check(/output of second:\nplayed 22050 frames/.test(out) && !out.includes('nothing to click'), 'one that is stopped leaves the other playing', out);
});

// 35. A speaker told to pause, play and flush while its output is full (M603, M604) goes on.
scenario(async () => {
  const w = world('pauser', false, [{ id: 'pauser', name: 'Pauser', source: 'pauser.yolo' }]);
  fs.mkdirSync(path.join(scratch, 'pauser/Tools/.private/pauser'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'pauser/Tools/.private/pauser/grants.json'), JSON.stringify({ sound: true }));
  const out = await w.run(['idle', 'click tool:pauser', 'wait 14000', 'quit']);
  check(out.includes('paused: true\nplayed on: 10000 true\n'), 'a speaker paused in the middle of a write plays on', out);
  check(out.includes('flushed: 0 true\nonly what came after: 2000\n'), 'flushed instead, it plays only what came after', out);
  check(out.includes('written while paused: true 0\nplays after that: true\n'), 'a tool may write 12 MB while paused and only then say play', out);
  check(out.includes('and flushed while it plays: 1000\nmany at once: 1500\nclosed: false 0\n'), 'writes and flushes at the same time do not mix', out);
});

// 36. While the system's dialog is open (M606) the rest goes on. A stand-in for osascript, the
// program that shows it, waits so many seconds and gives the folder.
scenario(async () => {
  const w = world('dialog', false, [beeper, lister]);
  fs.mkdirSync(path.join(scratch, 'dialog/Tools/.private/beeper'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'dialog/Tools/.private/beeper/grants.json'), JSON.stringify({ sound: true }));
  const programs = path.join(scratch, 'dialog/bin');
  fs.mkdirSync(programs);
  fs.writeFileSync(path.join(programs, 'osascript'), `#!/bin/sh\necho "$$" >> "${programs}/pids"\nsleep "$DIALOG"\necho "${picked}/"\n`, { mode: 0o755 });
  const open = (seconds) => ({ DIALOG: String(seconds), PATH: `${programs}:${process.env.PATH}` });
  const ask = ['idle', 'click tool:beeper', 'idle', 'click tool:folder-lister', 'idle', 'click t.folder-lister.pick', 'asked', 'click grant:pick:*'];
  const began = Date.now();
  let out = await w.run([...ask, 'click tool:beeper', 'click t.beeper.beep', 'wait 1500', 'quit'], open(40));
  check(out.includes('played 22050 frames') && !out.includes('listed') && Date.now() - began < 30000, 'a tool plays while the dialog for a folder is open', out);
  await new Promise((done) => setTimeout(done, 500));
  const pid = Number(fs.readFileSync(path.join(programs, 'pids'), 'utf8').trim().split('\n')[0]);
  let gone = false;
  try { process.kill(pid, 0); } catch (e) { gone = true; }
  check(gone, 'the dialog closes when YOLO ends');
  out = await w.run([...ask, 'click menu:folder-lister', 'click halt:folder-lister', 'wait 2000', 'quit'], open(1));
  check(!out.includes('listed') && !w.read('.private/folder-lister/grants.json').includes(picked), 'a folder chosen for a tool that was stopped meanwhile goes to nobody', out);
  out = await w.run([...ask, 'wait 1800', 'quit'], open(1));
  check(out.includes('listed 3 entries') && w.read('.private/folder-lister/grants.json').includes(picked), 'the folder chosen goes to the tool that asked', out);
});

// 34. A tool that wants attention (M601): its icon pulses while another tool is shown
// and when it is opened, until it takes that back or ends in any way. Out of sight its timers
// are on time.
scenario(async () => {
  const { run } = world('attention', true, [beeper, { id: 'reminder', name: 'Reminder', source: 'reminder.yolo' }]);
  const file = (n) => path.join(shots || scratch, `95-${n}.png`);
  const four = (n) => [1, 2, 3, 4].flatMap((i) => ['wait 130', `shot ${file(n + i)}`]);
  // The tools' icons, at the left of the list: how many ways they looked.
  const look = (n) => {
    const seen = [1, 2, 3, 4].map((i) => {
      const { at } = pixelsOf(file(n + i));
      const all = [];
      for (let y = 10; y < 180; y++) for (let x = 10; x < 88; x++) all.push(at(x, y));
      return all;
    });
    return new Set(seen.map((s) => s.join())).size;
  };
  const pulses = (n) => look(n) > 1;
  const rests = (n) => look(n) === 1;
  const call = ['click tool:reminder', 'idle', 'click t.reminder.start', 'click tool:beeper', 'wait 2500'];
  let out = await run(['idle', 'click tool:reminder', 'idle', 'click tool:beeper', 'idle', 'wait 200', ...four('before'), ...call, ...four('away'), 'click side', 'wait 200', ...four('narrow'), 'click side',
    'click tool:reminder', 'wait 200', ...four('opened'), 'click t.reminder.off', 'wait 300', 'click tool:beeper', 'wait 200', ...four('off'), 'quit']);
  const told = JSON.stringify(['before', 'away', 'narrow', 'opened', 'off'].map((n) => [n, look(n)])) + out;
  check(rests('before') && pulses('away'), 'the icon of a tool that wants attention pulses while another is shown', told);
  check(pulses('narrow') && pulses('opened'), 'also in the narrow sidebar, and when the tool is opened', told);
  check(rests('off') && out.includes('calls no more'), 'until the tool takes it back, once, though it asked twice', told);
  check(Number((/late (\d+) ms/.exec(out) || [0, 9999])[1]) < 150, 'the timers of a tool out of sight are on time', out);
  out = await run(['idle', ...call, ...four('again'), 'click menu:reminder', 'click restart:reminder', 'wait 300', 'idle', 'click tool:beeper', 'wait 200', ...four('restarted'),
    ...call, ...four('third'), 'click menu:reminder', 'click halt:reminder', 'wait 500', 'click tool:beeper', 'wait 200', ...four('stopped'), 'quit']);
  check(pulses('again') && rests('restarted') && pulses('third') && rests('stopped'), 'a restart or a stop ends it', out);
  out = await run(['idle', ...call, 'click tool:reminder', 'wait 200', ...four('last'), 'click t.reminder.crash', 'wait 800', 'click tool:beeper', 'wait 200', ...four('crashed'), 'quit']);
  check(pulses('last') && rests('crashed') && out.includes('as asked'), 'so does a crash', out);
});

// 7. Auto mode: the agent judges a request against what the tool is for. Allowed: given
// and remembered, said in the tool's log; refused: the tool's error; unsure: the card,
// with the doubt.
scenario(async () => {
  const { read, run } = world('auto', false, [like('chime', 'Chime', 'plays a chime')]);
  let out;
  out = await run(['idle', 'click shield', 'click auto', 'click menu', 'click tool:chime', 'idle', 'click t.chime.beep', 'idle', 'wait 1500', 'quit']);
  check(JSON.parse(read('workshop.json')).auto === true, 'the auto switch is saved');
  check(out.includes('[auto mode allowed: wants to play sound: plays a chime. It plays the tone the person asked for.]') && out.includes('played 22050 frames'), 'auto mode allowed a fitting request', out);
  check(JSON.parse(read('.private/chime/grants.json') || '{}').sound === true, 'what auto mode allowed is remembered');
  // 9. Restart, beside Stop: the running tool ends and runs anew (its output starts over,
  // its panel works again).
  out = await run(['idle', 'click tool:chime', 'idle', 'click t.chime.beep', 'wait 1500', shot('13-restart'), 'rightclick tool:chime', 'click restart:chime', 'wait 2000', 'idle', 'click t.chime.beep', 'wait 1500', 'quit']);
  check(out.split('played 22050 frames').length === 2 && !out.includes('nothing to click'), 'restart ran the tool anew', out);
});

// 7, refused.
scenario(async () => {
  const { read, run } = world('refused', true, [like('noisy', 'Noisy', 'please refuse this')]);
  let out;
  out = await run(['idle', 'click tool:noisy', 'idle', 'click t.noisy.beep', 'idle', 'wait 300', 'quit']);
  check(out.includes('No sound: auto mode refused: Nothing the person asked for needs this.'), 'auto mode refused one that does not fit', out);
  check(!(JSON.parse(read('.private/noisy/grants.json') || '{}').sound), 'a refusal by auto mode is not remembered');
});

// 7, unsure.
scenario(async () => {
  const { run } = world('unsure', true, [like('doubtful', 'Doubtful', 'reason unclear')]);
  let out;
  out = await run(['idle', 'click tool:doubtful', 'idle', 'click t.doubtful.beep', 'asked', shot('11-doubt'), 'click grant:allow:*', 'wait 1500', 'quit']);
  check(out.includes('played 22050 frames') && !out.includes('nothing to click'), 'when unsure, auto mode left it to the person', out);
});

// 8. A picture for the agent: added, shown as a chip, sent with the message (with its
// type) and said in the conversation; taken out before sending, it does not go.
scenario(async () => {
  const w = world('picture', true, [beeper]), { run } = w;
  let out;
  out = await run(['idle', 'click tool:beeper', 'idle', ...edit('beeper'), 'click picture:add', 'click picture:add', 'click picture:1', shot('12-picture'), 'type Make it look like this', 'key enter', 'idle', 'drag 880 60 1270 400', shot('14-selected'), 'quit']);
  const sent = w.prompts();
  check(sent.includes('[picture image/jpeg, 10 bytes]') && sent.includes('Make it look like this') && sent.split('[picture').length === 2, 'one picture went with the message, as a JPEG', sent);
});

// 10. A program that keeps running: its output comes meanwhile, and the tool stops it.
scenario(async () => {
  const { run } = world('follower', true, [{ id: 'follower', name: 'Follower', source: 'follower.yolo' }]);
  let out;
  out = await run(['idle', 'click tool:follower', 'idle', 'click t.follower.start', 'wait 2000', 'click t.follower.stop', 'wait 1000', 'quit']);
  check(/while running: \/[\s\S]*ended with -1/.test(out) && !out.includes('nothing to click'), 'a tool read a running program and stopped it', out);
});

// 11. A list at the end of a tool's nested columns: it gets the height that is left (its
// last rows are out of sight), and scrolls to them; what is above it stays.
scenario(async () => {
  const { run } = world('longlist', true, [{ id: 'long', name: 'Long list', source: 'longlist.yolo' }]);
  let out;
  out = await run(['idle', 'click tool:long', 'idle', 'click t.long.row199', shot('15-list'), 'scroll t.long.row3 100000', 'wait 200', shot('16-list-end'), 'click t.long.row199', 'wait 300', 'click t.long.one', 'wait 300', 'quit']);
  check(out.split('nothing to click for t.long.row199').length === 2 && out.includes('clicked row199') && out.includes('clicked one'), 'a long list in a tool scrolls to its end', out);
});

// 12. A tool that edits like a sheet (M544): the caret put by the tool, keys the field
// leaves, double clicks, a hundred thousand rows of which it builds those in sight, sizes,
// field values, one element replaced, and the number of the view an event happened on.
scenario(async () => {
  const { run } = world('sheet', true, [{ id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]);
  const out = await run(['idle', 'click tool:sheet', 'idle', 'wait 300',
    'double t.sheet.row3', 'wait 300', 'type 42', 'wait 300', shot('17-sheet'), 'key down', 'wait 300', 'key left', 'key esc', 'wait 300',
    'key pagedown', 'wait 300', 'scroll t.sheet.row4 2400', 'wait 400', 'click t.sheet.row100', 'wait 300',
    'click t.sheet.end', 'wait 500', shot('18-sheet-end'), 'click t.sheet.row99999', 'wait 300',
    'click t.sheet.note', 'wait 300', 'click tool:sheet', 'wait 300', 'click t.sheet.texts', 'wait 300', 'click t.sheet.patch', 'wait 300', 'click t.sheet.patched', 'wait 300',
    'size 1400 900', 'wait 400', 'click t.sheet.missing', 'quit']);
  const said = (line, what) => check(out.includes(line), `sheet: ${what}`, out);
  said('double 3', 'a double click has its own action');
  said('changed cell 42', 'the tool put the caret with all selected: typing replaced the value');
  said('key cell Down', 'Down in a one-line field goes to the tool');
  said('key cell Left', 'a key the field lists goes to the tool');
  said('key cell Esc', 'Esc goes to the tool');
  said('key - PageDown', 'with no field focused the panel keeps the keyboard');
  said('scrolled rows 2400', 'the tool hears where its list is scrolled to');
  said('clicked row100', 'and builds the rows there');
  said('clicked row99999', 'the tool scrolled its list to the end');
  said('texts one two', 'many fields set in one message');
  said('clicked patched', 'one element was replaced');
  check(/over note[^]*clicked note[^]*left note[^]*texts one two/.test(out), 'sheet: the tool hears of the mouse over an element, and that it went to the sidebar', out);
  const sizes = [...out.matchAll(/resized (\d+) (\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  check(sizes.length >= 2 && sizes[sizes.length - 1][0] > sizes[0][0] && sizes[sizes.length - 1][1] > sizes[0][1], 'sheet: the size on start and when it changes', out);
  check(!out.includes('from the future'), 'sheet: events carry the number of the view they happened on', out);
});

// 13. The chat put away: the tool gets its place, the agent's session goes on, and the "…"
// beside the tool's name brings it back, with the message begun in it. Closed in every new run.
scenario(async () => {
  const w = world('chat', true, [beeper, { id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]), { run } = w;
  let out = await run(['idle', 'click tool:sheet', 'idle', ...edit('sheet'), 'wait 300', 'type Half a mess', shot('19-chat-open'), 'click chat:hide:sheet', 'wait 400',
    'key pagedown', 'wait 300', shot('20-chat-closed'), 'quit']);
  const widths = [...out.matchAll(/resized (\d+) /g)].map((m) => Number(m[1]));
  check(widths[widths.length - 1] === widths[0] && Math.min(...widths) === widths[0] - 420, 'the chat is closed at first; open, it takes its width from the tool', out);
  check(out.includes('key - PageDown'), 'without the chat the keyboard is the tool\'s', out);
  out = await run(['idle', 'wait 300', 'click tool:sheet', 'idle', 'click send', 'click menu:sheet', 'wait 100', shot('21-menu'), 'click menu', 'click chat:show:sheet',
    'click menu:sheet', 'wait 50', 'key esc', 'wait 50', 'click chat:show:sheet',
    'click tool:beeper', 'click menu:sheet', 'click chat:show:sheet', 'idle', 'type Half a mess', 'click chat:hide:sheet', 'wait 50',
    'click menu:sheet', 'click chat:show:sheet', 'wait 50', 'type age', 'key enter', 'idle', shot('22-chat-back'), 'quit']);
  check(out.split('nothing to click for send').length === 2, 'the chat is closed in every new run', out);
  check(out.split('nothing to click for chat:show:sheet').length === 3, 'a click elsewhere and Esc close the menu', out);
  check(w.prompts().includes('Half a message'), 'the menu opens the chat again, with what was written there', out + w.prompts());
});

// 14. Icons: a letter until the agent draws one; a new icon leaves the running tool alone,
// a new program restarts it.
scenario(async () => {
  const toChat = 'drag 1000 780 1000 780';
  const w = world('icons', true, [beeper, lister]), { read, run } = w;
  const out = await run(['idle', shot('23-letters'), ...edit('beeper'), 'type Draw an icon', 'key enter', 'idle', 'click t.beeper.beep', 'wait 1500', toChat, 'type Draw an icon again', 'key enter', 'idle', 'wait 300', shot('24-icon'), 'quit']);
  check(read('beeper/icon.svg').includes('<svg') && w.prompts().includes('icon.svg in this folder'), 'the agent is told about icons and draws one', out);
  check(w.prompts().includes('Draw an icon again') && out.includes('played 22050 frames'), 'a new icon does not restart the tool', out);
  const changed = await run(['idle', 'click t.beeper.beep', 'wait 1500', ...edit('beeper'), 'type List the files', 'key enter', 'idle', 'wait 1000', 'quit']);
  check(w.prompts().includes('List the files') && !changed.includes('played 22050 frames'), 'a new program does', changed);
});

// 15. The sidebar collapsed to icons: the tool gets its width, a tool is chosen by its icon,
// a permission shows in a bubble at the shield, and it is kept.
scenario(async () => {
  const w = world('narrow', false, [beeper, { id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]), { read, run } = w;
  let out = await run(['idle', 'click tool:sheet', 'idle', 'wait 300', 'click side', 'wait 400', shot('25-narrow'), 'click menu:sheet', 'click tool:beeper', 'idle',
    'click t.beeper.beep', 'asked', 'wait 100', shot('26-narrow-asks'), 'click shield', 'wait 50', shot('27-narrow-card'), 'click shield', 'click t.beeper.beep', 'click grant:allow:*', 'wait 1500', 'click grant:allow:*', 'quit']);
  const widths = [...out.matchAll(/resized (\d+) /g)].map((m) => Number(m[1]));
  check(widths[1] === widths[0] + 168, 'collapsing the sidebar gives its width to the tool', out);
  check(out.includes('nothing to click for menu:sheet') && !out.includes('nothing to click for tool:beeper'), 'only the icons are left, and choose a tool', out);
  check(out.includes('played 22050 frames') && out.split('nothing to click for grant:allow').length === 2 && out.indexOf('nothing to click for menu:sheet') > 0, 'a question shows in a bubble at the collapsed sidebar until it is answered', out);
  const kept = JSON.parse(read('workshop.json'));
  check(kept.narrow === true && kept.auto === false, 'collapsed is kept, beside auto mode', read('workshop.json'));
  // Command-B does the same, with the keyboard in a tool or in a field, where it writes nothing.
  out = await run(['idle', 'command b', 'wait 50', shot('27-open'), 'click menu:beeper', 'click chat:show:beeper', 'idle', 'type ab', 'command b', 'command b', 'command b', 'type c', 'key enter', 'idle', 'quit']);
  check(!out.includes('nothing to click') && JSON.parse(read('workshop.json')).narrow === true && w.prompts().includes('abc'), 'Command-B opens and collapses it', out + read('workshop.json'));
  // F12 and Command-Option-I open the shown tool's conversation and put it away, also from
  // its field; its head leads to sharing, and sharing's head back.
  out = await run(['idle', 'click tool:beeper', 'idle', 'key f12', 'wait 50', 'type x', 'click toshare:beeper', 'wait 50', 'idle', 'click tochat:beeper', 'wait 50',
    'altcommand i', 'wait 50', 'click chat:hide:beeper', 'altcommand i', 'wait 50', 'click chat:hide:beeper', 'key f12', 'wait 50', 'click toshare:beeper', 'quit']);
  check(out.split('nothing to click').length === 2 && out.includes('nothing to click for chat:hide:beeper'), 'F12 and Command-Option-I open the chat; its head leads to sharing and back', out);
  // The page of what runs and what it uses (M617): a running tool has a line there, from
  // which it is stopped; Esc closes the page.
  out = await run(['idle', 'click tool:beeper', 'idle', 'wait 300', 'click activity', 'wait 1400', shot('28-activity'), 'click restart:beeper', 'wait 1500', 'click halt:beeper', 'wait 1500',
    'click halt:beeper', 'key esc', 'wait 50', 'click activity-close', 'click activity', 'wait 50', 'click tool:beeper', 'wait 50', 'click activity-close', 'quit']);
  check(out.split('nothing to click').length === 4 && out.includes('nothing to click for halt:beeper') && !out.includes('nothing to click for restart:beeper'),
    'the page of activity lists a running tool, stops it, and closes with Esc or when a tool is chosen', out);
  // The head of a running tool's conversation shows the same numbers (see the picture).
  out = await run(['idle', 'click tool:beeper', 'idle', 'key f12', 'wait 2600', shot('29-usage'), 'quit']);
  check(!out.includes('nothing to click'), 'a conversation stays open while its tool is measured', out);
  // Fonts by name and the spare fonts in a tool (M623): it draws, and goes on after the
  // families were looked for (see the picture).
  {
    const f = world('fonts', false, [{ id: 'fonts', name: 'Fonts', source: 'fonts.yolo' }]);
    const said = await f.run(['idle', 'click tool:fonts', 'idle', 'wait 600', shot('29-fonts'), 'click t.fonts.seen', 'wait 200', 'click menu:fonts', 'wait 50', 'quit']);
    check(!said.includes('nothing to click'), 'a tool with fonts named in its styles draws and answers', said);
  }
  // The button says what it does and its shortcut when the mouse rests on it: dark pixels
  // over the light sidebar, where there were none (M579).
  const file = (n) => path.join(shots || scratch, `${n}.png`);
  out = await run(['idle', 'wait 100', `shot ${file('27-no-tip')}`, 'hover side', 'wait 1200', `shot ${file('27-tip-narrow')}`, 'command b', 'hover side', 'wait 1200', `shot ${file('27-tip')}`, 'command b', 'quit']);
  const darks = (n) => {
    const { at } = pixelsOf(file(n));
    let count = 0;
    for (let y = 1300; y < 1640; y++) for (let x = 10; x < 400; x++) if (at(x, y).startsWith('292524')) count++;
    return count;
  };
  const tips = ['27-no-tip', '27-tip-narrow', '27-tip'].map(darks);
  check(tips[0] < 100 && tips[1] > 2000 && tips[2] > 2000, 'the button to collapse has a tooltip, open and collapsed', `${tips}\n${out}`);
  out = await run(['idle', 'click menu:beeper', 'click side', 'wait 50', 'click menu:beeper', 'quit']);
  check(out.split('nothing to click for menu:beeper').length === 2 && JSON.parse(read('workshop.json')).narrow === false, 'the next run starts collapsed, and the button opens it', out);
});

// 16. Renamed over its conversation (Enter; a click elsewhere takes the name too; Esc does not) and
// by the agent; removed only from the menu, after a question, into .removed.
scenario(async () => {
  const w = world('names', true, [beeper, { id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]), { read, run } = w;
  const name = (id) => JSON.parse(read(`${id}/tool.json`) || '{}').name;
  let out = await run(['idle', 'click tool:sheet', 'idle', ...edit('sheet'), 'wait 50', shot('28-name'), 'click rename:sheet', 'type Budget', shot('28-rename'), 'key enter', 'wait 100',
    ...edit('beeper'), 'idle', 'click rename:beeper', 'type Horn', 'click tool:sheet', 'wait 100', 'click tool:beeper', 'wait 100', 'click rename:beeper', 'type Nothing', 'key esc', 'wait 100', 'quit']);
  check(name('sheet') === 'Budget', 'a tool renamed over its conversation', out);
  check(name('beeper') === 'Horn', 'a click elsewhere takes the new name, Esc leaves the old one', out);
  out = await run(['idle', 'click tool:sheet', 'idle', ...edit('sheet'), 'type Rename it to Home budget', 'key enter', 'idle', 'wait 200', shot('29-renamed'), 'quit']);
  check(name('sheet') === 'Home budget' && read('sheet/rename.txt') === '' && w.prompts().includes('rename.txt in this folder'), 'the agent renamed the tool from the chat', out);
  out = await run(['idle', 'click tool:sheet', 'idle', 'click menu:sheet', 'click remove', 'wait 100', shot('30-remove'), 'click menu', 'wait 50', 'click removed:sheet',
    'click menu:sheet', 'click remove', 'click removed:sheet', 'wait 500', 'idle', shot('31-removed'), 'click tool:sheet', 'click t.beeper.beep', 'wait 1500',
    'click menu:beeper', 'click remove', 'click removed:beeper', 'wait 500', shot('32-none'), 'quit']);
  check(out.split('nothing to click for removed:sheet').length === 2, 'removing asks first, and can be cancelled', out);
  check(out.includes('nothing to click for tool:sheet') && !out.includes('for t.beeper.beep'), 'a removed tool is gone, and the next one is shown and runs', out);
  const kept = fs.readdirSync(path.join(scratch, 'names', 'Tools', '.removed')).sort();
  check(read('sheet/tool.json') === '' && kept.length === 2 && kept[1].startsWith('sheet-') && read(`.removed/${kept[1]}/main.yolo`) !== '', 'its folder is in .removed', kept.join(' '));
  out = await run(['idle', 'click tool:sheet', 'quit']);
  check(out.includes('nothing to click for tool:sheet'), 'and stays removed', out);
});

// 17. While the agent works on a tool, a spinner turns in place of its dot, also when
// another tool is shown; then the dot is back.
scenario(async () => {
  const { run } = world('spinner', true, [beeper, { id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]);
  // The mouse goes off the list, where a row under it shows … for its dot.
  const toChat = 'drag 1000 780 1000 780';
  const file = (n) => path.join(shots || scratch, `${n}.png`);
  const out = await run(['idle', 'click tool:sheet', 'idle', ...edit('sheet'), 'wait 100', `shot ${file('33-before')}`, 'type Take your time', 'key enter', 'wait 300', `shot ${file('34-working')}`, 'click tool:beeper', 'wait 300', `shot ${file('35-elsewhere')}`,
    'click side', 'wait 300', shot('36-narrow-working'), 'click side', 'click tool:sheet', 'idle', toChat, 'wait 200', `shot ${file('37-after')}`, 'quit']);
  // Where the dots are: at the right of the list, in the picture's pixels (2 to a point).
  const dots = (n) => {
    const { at } = pixelsOf(file(n));
    const seen = [];
    for (let y = 20; y < 180; y++) for (let x = 350; x < 420; x++) seen.push(at(x, y));
    const count = (test) => seen.filter((c) => test(...[0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16)))).length;
    return { blue: count((r, g, b) => b > r + 80), green: count((r, g, b) => g > r + 80 && g > b + 40), seen: seen.join() };
  };
  const [before, working, elsewhere, after] = ['33-before', '34-working', '35-elsewhere', '37-after'].map(dots);
  const counts = [before, working, elsewhere, after].map((d) => `${d.blue} blue, ${d.green} green`).join('; ');
  check(before.blue === 0 && working.blue > 20 && working.green > 0 && working.green < before.green, 'a spinner in place of the dot of the tool the agent works on', `${counts}\n${out}`);
  check(elsewhere.blue > 20 && elsewhere.seen !== working.seen, 'it turns, also when another tool is shown', `${counts}\n${out}`);
  check(after.blue === 0 && after.green === before.green, 'the dot is back when the agent is done', `${counts}\n${out}`);
});

// 18. The menu on the right button, over an icon of the collapsed sidebar too; it stops,
// runs and restarts its own tool, not the one shown.
scenario(async () => {
  const { read, run } = world('menu', true, [beeper, { id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]);
  const out = await run(['idle', 'click tool:sheet', 'idle', 'click side', 'wait 300', 'rightclick tool:beeper', 'wait 50', shot('38-narrow-menu'), 'click restart:beeper', 'wait 500', 'idle',
    'rightclick tool:beeper', 'click halt:beeper', 'wait 500', 'rightclick tool:beeper', 'wait 50', shot('39-stopped'), 'click halt:beeper', 'click run:beeper', 'wait 500', 'idle',
    'rightclick tool:beeper', 'click halt:beeper', 'wait 300', 'rightclick tool:sheet', 'click chat:show:sheet', 'idle', 'click rename:sheet', 'type Budget', 'wait 50', shot('40-narrow-rename'), 'key enter', 'wait 50',
    'click side', 'rightclick tool:sheet', 'wait 50', shot('41-menu'), 'click restart:sheet', 'wait 500', 'idle',
    'rightclick tool:sheet', 'click halt:sheet', 'wait 500', 'drag 1000 780 1000 780', shot('42-ended'), 'click run:sheet', 'wait 500', 'idle', 'rightclick tool:sheet', 'click halt:sheet', 'wait 300', 'click side', 'wait 50', shot('43-narrow-new'), 'click new', 'wait 50', shot('43-page'), 'type Third', 'key enter', 'wait 300', 'idle', 'quit']);
  const missing = [...out.matchAll(/nothing to click for (\S+)/g)].map((m) => m[1]);
  check(missing.join() === 'halt:beeper', 'the right button opens the menu, which stops, runs and restarts its tool', out);
  check(JSON.parse(read('third/tool.json') || '{}').name === 'Folder lister', 'a new tool from the collapsed sidebar', out);
});

// 19. A tool not shown asks: answered beside the shield without going to it, and the answer
// is for that tool. The panel of the shield is about the shown one, and Esc closes it.
scenario(async () => {
  const { read, run } = world('shield', false, [beeper, { id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]);
  const out = await run(['idle', 'click tool:sheet', 'idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'asked', 'click tool:sheet', 'wait 200', shot('44-other-asks'),
    'click grant:allow:beeper', 'wait 1500', 'click shield', 'wait 50', shot('45-shield'), 'click revoke:sound:0', 'key esc', 'wait 50', 'click auto',
    'click tool:beeper', 'click shield', 'wait 50', shot('46-shield-sound'), 'click auto', 'click revoke:sound:0', 'quit']);
  const missing = [...out.matchAll(/nothing to click for (\S+)/g)].map((m) => m[1]);
  check(out.includes('played 22050 frames') && !read('.private/sheet/grants.json').includes('"sound":true'), 'a tool in the background was answered', out);
  check(missing.join() === 'revoke:sound:0,auto', 'the shield shows the open tool\'s permissions, stays open while they change, and Esc closes it', out);
  check(JSON.parse(read('workshop.json')).auto === true && JSON.parse(read('.private/beeper/grants.json')).sound === false, 'both changes were kept', out);
});

// 20. While auto mode checks, nothing opens; the shield's panel still lets the person answer.
scenario(async () => {
  const { run } = world('checking', true, [like('slow', 'Slow', 'think long')]);
  const out = await run(['idle', 'click tool:slow', 'idle', 'click t.slow.beep', 'wait 700', shot('47-checking'), 'click grant:allow:slow', 'click shield', 'wait 50', shot('48-checking-open'), 'click grant:allow:slow', 'wait 1200', 'quit']);
  check(out.split('nothing to click for grant:allow').length === 2 && out.includes('played 22050 frames'), 'a check by auto mode shows on the shield only, and can be answered there', out);
});

// 21. The agent is said nothing of while it is there; when it is gone, a red sign takes the
// shield's place, and what happened is in its panel.
scenario(async () => {
  const { run } = world('gone', true, [beeper]);
  const file = (n) => path.join(shots || scratch, `${n}.png`);
  const out = await run(['idle', 'wait 100', `shot ${file('49-there')}`, ...edit('beeper'), 'type Fall over', 'key enter', 'wait 800', `shot ${file('50-gone')}`, 'click shield', 'wait 50', shot('51-gone-why'), 'key esc', 'wait 50', `shot ${file('52-still-gone')}`, 'quit']);
  // Where the shield is, 14 points from the left and from the bottom.
  const red = (n) => {
    const { at, height } = pixelsOf(file(n));
    let count = 0;
    for (let y = height - 86; y < height - 26; y++) for (let x = 20; x < 80; x++) if (at(x, y) === 'b42318') count++;
    return count;
  };
  const counts = ['49-there', '50-gone', '52-still-gone'].map(red);
  check(counts[0] === 0 && counts[1] > 20 && counts[2] > 20, 'a missing agent shows in place of the shield, and stays', `${counts}\n${out}`);
});

// 22. A tool's own folder: given without asking even when the person decides on everything,
// kept between runs, apart from other tools', and gone with the tool.
scenario(async () => {
  const { read, run } = world('storage', false, [{ id: 'keeper', name: 'Keeper', source: 'keeper.yolo' }, { id: 'other', name: 'Other', source: 'keeper.yolo' }]);
  const first = await run(['idle', 'click tool:keeper', 'idle', 'wait 300', 'quit']);
  const out = await run(['idle', 'click tool:keeper', 'idle', 'wait 300', 'rightclick tool:keeper', 'click restart:keeper', 'wait 800', 'idle', 'click tool:other', 'idle', 'wait 300', 'quit']);
  check(first.includes('run 1, 1 files') && out.includes('run 3, 1 files') && !out.includes('nothing to click'), 'a tool keeps data in its own folder without asking', first + out);
  check(!out.includes('read its code') && out.includes('kept in') && read('.data/keeper/runs.txt') === '3', 'and gets nothing outside it', out);
  check(Number(read('.data/other/runs.txt')) < 3, 'each tool has its own', out);
  const gone = await run(['idle', 'click tool:keeper', 'idle', 'rightclick tool:keeper', 'click remove', 'click removed:keeper', 'wait 500', 'quit']);
  const kept = fs.readdirSync(path.join(scratch, 'storage', 'Tools', '.removed'));
  check(read('.data/keeper/runs.txt') === '' && kept.length === 1 && read(`.removed/${kept[0]}/data/runs.txt`) === '4', 'its data goes to .removed with it', gone);
});

// 23. A long past conversation is drawn once, when it has all come: its last entries, and
// earlier ones on asking.
scenario(async () => {
  const { run } = world('long', true, [{ ...beeper, session: 'past' }]);
  const file = path.join(shots || scratch, '53-long.png');
  const out = await run(['idle', 'click tool:beeper', 'idle', ...edit('beeper'), 'wait 100', `shot ${file}`, 'scroll local* -20000', 'wait 100', shot('54-top'), 'click earlier', 'wait 100', shot('55-earlier'), 'quit'], { FAKE_HISTORY: '1000' });
  check(!out.includes('nothing to click') && !out.includes('still working'), 'a long conversation shows its last entries, and earlier ones on asking', out);
  // The block of code at its end is on its dark background: Markdown has its style sheet.
  const { at, width, height } = pixelsOf(file);
  let dark = 0;
  for (let y = 0; y < height; y += 4) for (let x = width - 800; x < width; x += 4) if (at(x, y) === '1f1d1b') dark++;
  check(dark > 500, 'the agent\'s Markdown is styled in the chat', `${dark}`);
});

// 21. Before M571 a tool's permissions and session were in its folder: they are moved out of
// it once, and permissions that come in a folder later are nobody's.
scenario(async () => {
  const w = world('moved', false, [{ ...beeper, session: 'past' }, { id: 'sheet', name: 'Sheet', source: 'sheet.yolo' }]), { read, run } = w;
  const home = path.join(scratch, 'moved', 'Tools');
  fs.writeFileSync(path.join(home, 'beeper/grants.json'), '{"sound":true}');
  let out = await run(['idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'wait 1500', 'quit'], { FAKE_HISTORY: '1' });
  check(out.includes('played 22050 frames'), 'a permission given before is still there', out);
  check(!fs.existsSync(path.join(home, 'beeper/grants.json')) && read('beeper/tool.json') === '{"name":"Beeper"}\n' && JSON.parse(read('.private/beeper/own.json')).session === 'past', 'the tool\'s folder has only its name', read('beeper/tool.json') + read('.private/beeper/own.json'));
  fs.writeFileSync(path.join(home, '.private/beeper/grants.json'), '{}');
  fs.writeFileSync(path.join(home, 'beeper/grants.json'), '{"sound":true}');
  out = await run(['idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'asked', 'quit']);
  check(!out.includes('played'), 'permissions in a tool\'s folder count for nothing', out);
});

// 22. A tool published in a Git repository and added from it elsewhere: its files go, the
// person's own do not; its permissions are asked of the person, not of auto mode.
const gitEnv = { GIT_CONFIG_GLOBAL: path.join(scratch, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
fs.writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
const bare = (name) => { const dir = path.join(scratch, `${name}.git`); fs.mkdirSync(dir); git(dir, 'init', '--bare', '--quiet'); return dir; };
scenario(async () => {
  const w = world('share', true, [{ ...beeper, session: 'past' }]), { read, run } = w;
  const home = path.join(scratch, 'share', 'Tools'), repo = bare('beeper-shared');
  fs.mkdirSync(path.join(home, 'beeper/.claude'));
  fs.writeFileSync(path.join(home, 'beeper/.claude/settings.local.json'), '{}');
  fs.writeFileSync(path.join(home, 'beeper/CLAUDE.md'), 'mine');
  const own = () => JSON.parse(read('.private/beeper/own.json'));
  const files = () => git(repo, 'ls-tree', '-r', '--name-only', 'main').trim().split('\n').join();
  const commits = () => git(repo, 'rev-list', '--all', '--count').trim();
  const open = ['click menu:beeper', 'click share:show:beeper', 'wait 50', 'idle', 'wait 50'];
  // Giving the address sends nothing, and neither does looking at what would be sent.
  let out = await run(['idle', 'click tool:beeper', 'idle', 'click t.beeper.beep', 'idle', 'wait 1500', 'click menu:beeper', shot('60-menu'), 'click menu', ...open, shot('60-none'), 'click publish', 'type two words', 'click address-save', 'wait 50', shot('60-wrong'), `type file://${repo}`, 'key enter', 'wait 50', 'idle', 'wait 50', shot('61-review'), 'type Half a mess', 'key enter', 'click tool:beeper', 'wait 300', shot('61-half'), 'quit'], gitEnv);
  check(own().shared === `file://${repo}` && commits() === '0', 'the address is kept, and nothing is sent before Publish is pressed', out);
  check(out.split('nothing to click').length === 2 && out.includes('nothing to click for publish '), 'without an address there is no publishing', out);
  out = await run(['idle', ...open, 'type First one', 'click share:hide:beeper', 'wait 50', ...open, 'click publish', 'idle', 'wait 100', shot('61-published'), 'click publish', 'quit'], gitEnv);
  check(files() === 'main.yolo,tool.json', 'only the tool\'s own files are published', files() + out);
  check(git(repo, 'log', '--format=%an %ae %s', 'main').trim() === 'Test test@example.com First one', 'with the name git has, and the message written before the panel was closed and opened', git(repo, 'log', 'main') + out);
  check(!/sound|past|session/.test(git(repo, 'show', 'main:tool.json')) && /"yolo":"\d{4}-/.test(git(repo, 'show', 'main:tool.json')), 'with its name and YOLO\'s version, no permission or session', git(repo, 'show', 'main:tool.json'));
  check(!fs.existsSync(path.join(home, 'beeper/.git')), 'git\'s folder is not in the tool\'s');
  check(out.split('nothing to click').length === 2, 'with no change there is nothing to publish', out);
  // The agent finishes with the panel open: it looks again by itself. The conversation and the
  // panel have one place.
  out = await run(['idle', ...edit('beeper'), 'type Rename it to BEEPER', 'key enter', ...open, 'idle', 'wait 100', 'idle', 'wait 50', shot('62-again'), 'click publish', 'idle', ...edit('beeper'), 'wait 50', 'click share:hide:beeper', ...open, 'click chat:hide:beeper', 'quit'], gitEnv);
  check(commits() === '2' && git(repo, 'show', 'main:tool.json').includes('BEEPER') && git(repo, 'log', '-1', '--format=%s', 'main').trim() === 'Update BEEPER', 'changes are published to the same place', out);
  check(out.includes('nothing to click for share:hide:beeper') && out.includes('nothing to click for chat:hide:beeper'), 'the panel and the conversation take each other\'s place', out);
  // What changed after it was shown is not sent unseen.
  fs.appendFileSync(path.join(home, 'beeper/main.yolo'), '// seen\n');
  const late = run(['idle', ...open, 'wait 2500', 'click publish', 'idle', 'quit'], gitEnv);
  const gitDir = `--git-dir=${path.join(home, '.private/beeper/git')}`;
  for (let i = 0; i < 400 && !git(home, gitDir, 'show', ':main.yolo').includes('// seen'); i++) await new Promise((r) => setTimeout(r, 25));
  fs.appendFileSync(path.join(home, 'beeper/main.yolo'), '// unseen\n');
  out = await late;
  check(git(repo, 'show', 'main:main.yolo').includes('// seen') && !git(repo, 'show', 'main:main.yolo').includes('// unseen'), 'only what was shown is sent', out + git(home, gitDir, 'log', '--oneline'));
  // Somebody else pushed there meanwhile: nothing is overwritten, and what git said is shown.
  const theirs = path.join(scratch, 'theirs');
  git(scratch, 'clone', '--quiet', repo, theirs);
  fs.writeFileSync(path.join(theirs, 'NOTES'), 'theirs'); git(theirs, 'add', '.'); git(theirs, 'commit', '--quiet', '-m', 'theirs'); git(theirs, 'push', '--quiet');
  out = await run(['idle', ...open, 'click publish', 'wait 50', 'idle', 'wait 100', shot('63-rejected'), 'quit'], gitEnv);
  check(files() === 'NOTES,main.yolo,tool.json' && !out.includes('nothing to click') && !git(repo, 'show', 'main:main.yolo').includes('// unseen'), 'a publish that would lose their change is refused', out);
  // Another address gets everything; a cleared one ends publishing.
  const second = bare('beeper-second');
  out = await run(['idle', ...open, 'click address-change', 'wait 50', shot('63-change'), 'click address-keep', 'click address-change', `type file://${second}`, 'click address-save', 'wait 50', 'idle', 'wait 50', shot('63-second'), 'click publish', 'idle', 'quit'], gitEnv);
  check(git(second, 'show', 'main:main.yolo').includes('// unseen'), 'the address can be changed', out);
  out = await run(['idle', ...open, 'click address-clear', 'wait 50', 'click publish', 'quit'], gitEnv);
  check(own().shared === '' && out.includes('nothing to click for publish '), 'and cleared', out);

  // The other person: the tool is shown first, and added when they say so.
  const o = world('taker', true, []);
  const here = () => fs.readdirSync(path.join(scratch, 'taker/Tools')).filter((f) => f.startsWith('beeper')).sort().join();
  fs.mkdirSync(path.join(scratch, 'taker/Tools/.data/beeper'), { recursive: true });
  const look = ['click new', 'click link', `type file://${repo}`, 'click fetch', 'idle', 'wait 100'];
  out = await o.run(['idle', shot('64-first'), ...look, shot('64-found'), 'click cancel', 'quit'], gitEnv);
  check(here() === '' && !out.includes('nothing to click'), 'a tool looked at is not added', out);
  out = await o.run(['idle', ...look, 'click add', 'idle', 'wait 300', 'idle', 'click t.beeper-2.beep', 'wait 1500', 'click menu:beeper-2', 'click share:show:beeper-2', 'wait 50', 'idle', 'wait 50', shot('66-theirs'), 'click publish', 'click address-change', ...edit('beeper-2'), 'type Take your time', 'key enter', 'idle', 'quit'], gitEnv);
  check(out.includes('played 22050 frames') && out.includes('auto mode allowed') && o.prompts().includes('A stranger wrote it') && !w.prompts().includes('A stranger wrote it'), 'the tool is added and runs; auto mode judges it as a stranger\'s', out);
  check(o.read('beeper-2/NOTES') === 'theirs' && JSON.parse(o.read('.private/beeper-2/own.json')).from === `file://${repo}`, 'under a free id, not that of data left behind', out);
  check(out.includes('nothing to click for publish ') && out.includes('nothing to click for address-change'), 'it is not theirs to publish', out);
  out = await o.run(['idle', ...look, shot('66-already'), 'click add', 'idle', 'wait 300', 'quit'], gitEnv);
  check(here() === 'beeper-2,beeper-3', 'one that is here already is said to be, and can be added again', here() + out);
  check(o.prompts().includes('Somebody else wrote this tool') && !w.prompts().includes('Somebody else wrote'), 'the agent is told whose it is');
  // Their own repository after all: what is not in the folder is not listed, and a publish goes
  // on from what was fetched.
  const added = path.join(scratch, 'taker/Tools/beeper-2');
  fs.renameSync(path.join(added, 'NOTES'), path.join(added, 'NOTES.txt'));
  const before = git(repo, 'rev-parse', 'main').trim();
  out = await o.run(['idle', 'click menu:beeper-2', 'click share:show:beeper-2', 'wait 50', 'idle', 'wait 50', shot('66-mine-before'), 'click mine', 'wait 50', 'idle', 'wait 100', shot('66-mine'), 'type Notes renamed', 'click publish', 'idle', 'wait 100', shot('66-mine-sent'), 'quit'], gitEnv);
  const said = JSON.parse(o.read('.private/beeper-2/own.json'));
  check(said.from === '' && said.shared === `file://${repo}` && !out.includes('nothing to click'), 'the person says that the repository is theirs', JSON.stringify(said) + out);
  check(git(repo, 'rev-parse', 'main~1').trim() === before && git(repo, 'log', '-1', '--format=%s', 'main').trim() === 'Notes renamed'
    && git(repo, 'show', '--no-renames', '--name-status', '--format=', 'main').includes('D\tNOTES\nA\tNOTES.txt'), 'and publishes to it, after what is there', git(repo, 'log', '--oneline', 'main') + out);
  // An address in the field for an idea is an idea.
  out = await o.run(['idle', 'click new', 'type github.com/ada/clock', 'key enter', 'idle', 'quit'], gitEnv);
  check(fs.existsSync(path.join(scratch, 'taker/Tools/github-com-ada-clock')), 'a name is only a name', out);
});

// 24. Claude Code itself is the agent: its question before a file is written, what it says kept
// and shown again, a conversation from before that, stopping, auto mode, and what goes wrong.
scenario(async () => {
  const w = world('claude', true, [beeper, { id: 'old', name: 'Old', source: 'sheet.yolo', session: '11111111-2222-4333-8444-555555555555' }]), { read, run } = w;
  const config = path.join(scratch, 'claude/config');
  const env = { YOLO_CLAUDE: `node ${path.join(__dirname, 'fake-claude.js')}`, CLAUDE_CONFIG_DIR: config };
  const saved = path.join(config, 'projects/any-folder');
  fs.mkdirSync(saved, { recursive: true });
  const line = (m) => `${JSON.stringify({ isSidechain: false, ...m })}\n`;
  fs.writeFileSync(path.join(saved, '11111111-2222-4333-8444-555555555555.jsonl'), line({ type: 'session-owner' })
    + line({ type: 'user', message: { role: 'user', content: '[YOLO] You are building a tool\n    - Do not run the tool yourself: the person runs it from YOLO.\nMake a sheet' } })
    + line({ type: 'user', isMeta: true, message: { role: 'user', content: 'a note of its own' } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la' } }] } })
    + line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'main.yolo' }] } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The sheet is ready.' }] } }));
  let out = await run(['idle', ...edit('beeper'), 'idle', 'type Make a beep', 'key enter', 'wait 700', shot('70-claude-asks'), 'click permit:*', 'idle', 'wait 100', shot('71-claude-done'), 'click t.beeper.beep', 'wait 2500', 'quit'], env);
  check(w.prompts().includes('"behavior":"allow"') && !out.includes('nothing to click for permit'), 'Claude Code asks before it writes, and is allowed', out + w.prompts());
  check(out.includes('played 22050 frames') && /started .*--no-session-persistence --tools  --strict-mcp-config --setting-sources user/.test(w.prompts()), 'auto mode judges in a conversation of its own, without tools', out);
  const chat = read('.private/beeper/chat.jsonl');
  check(chat.split('\n').length === 6 && chat.includes('Make a beep') && !chat.includes('[YOLO]') && !chat.includes('judge'), 'what was said is kept, without what YOLO adds', chat);
  const began = JSON.parse(read('.private/beeper/own.json')).session;
  out = await run(['idle', ...edit('beeper'), 'idle', 'wait 100', shot('72-claude-again'), 'type And now', 'key enter', 'idle', 'type Take your time', 'key enter', 'wait 600', 'click stop', 'idle', 'wait 100', shot('73-claude-stopped'),
    'type Fall over', 'key enter', 'idle', 'wait 100', shot('74-claude-fell'), 'type Once more', 'key enter', 'idle', 'quit'], env);
  const said = read('.private/beeper/chat.jsonl');
  check(w.prompts().includes(`--resume ${began}`) && said.split('I remember.').length === 3 && said.includes('"Stopped."') && said.includes('(exit code 3): out of memory'), 'the next run goes on with it, also after Claude Code fell over', said + w.prompts());
  check(!out.includes('nothing to click') && said.split('Done: **main.yolo** beeps.').length === 2, 'it can be stopped, and nothing is said twice', out + said);
  out = await run(['idle', 'click tool:old', 'idle', ...edit('old'), 'idle', 'wait 100', shot('75-claude-old'), 'type Go on', 'key enter', 'idle', 'quit'], env);
  const old = read('.private/old/chat.jsonl');
  check(old.includes('"Make a sheet"') && old.includes('The sheet is ready.') && old.includes('ls -la') && !old.includes('a note of its own') && !w.prompts().includes('--session-id 11111111'), 'a conversation from before is read from Claude Code\'s own file', old);
  const nobody = path.join(scratch, 'claude/nobody');
  fs.writeFileSync(nobody, '');
  setTimeout(() => fs.rmSync(nobody), 3000);
  out = await run(['idle', 'wait 300', ...edit('beeper'), 'idle', 'wait 100', 'type Hello', 'key enter', 'idle', 'wait 100', shot('76-claude-logged-out'), 'wait 4000', 'click setup:again', 'idle', 'wait 200', shot('76-claude-logged-in'), 'type Back again', 'key enter', 'idle', 'quit'], { ...env, FAKE_LOGGED_OUT: nobody });
  check(!out.includes('still working') && !out.includes('nothing to click') && read('.private/beeper/chat.jsonl').split('I remember.').length === 4, 'without a login it says what to do, and goes on after it', out + read('.private/beeper/chat.jsonl'));
  out = await run(['idle', 'wait 300', shot('77-claude-none'), 'quit'], { ...env, YOLO_CLAUDE: ' ' });
  check(!out.includes('still working'), 'nor without Claude Code', out);
  // The model and the thinking (M637): Claude Code is asked what it has, and started with them.
  out = await run(['idle', ...edit('beeper'), 'idle', 'click model-pick', 'wait 1500', shot('b0-models'), 'click model:sonnet', 'wait 100', 'click level-pick', 'wait 50', shot('b0-levels'), 'click level:high', 'wait 100', shot('b0-chosen'), 'type With another model', 'key enter', 'idle', 'quit'], env);
  check(!out.includes('nothing to click') && JSON.parse(read('workshop.json')).models.claude.model === 'sonnet' && JSON.parse(read('workshop.json')).models.claude.level === 'high' && w.prompts().includes('--model sonnet --effort high'), 'the person chooses the model and how hard it thinks', out + read('workshop.json'));
  out = await run(['idle', ...edit('beeper'), 'idle', 'type And again', 'key enter', 'idle', 'click model-pick', 'wait 1500', 'click model:haiku', 'wait 100', shot('b0-no-levels'), 'type With a small one', 'key enter', 'idle', 'quit'], env);
  check(!out.includes('nothing to click') && w.prompts().split('--model sonnet --effort high').length === 3 && /--model haiku (?!--effort)/.test(w.prompts()) && JSON.parse(read('workshop.json')).models.claude.level === '', 'it is kept, and a model without such a choice is started without it', out + read('workshop.json'));
  const none = world('setup', true, []);
  out = await none.run(['idle', 'wait 100', shot('78-setup'), 'click setup:again', 'idle', 'wait 100', 'quit'], { ...env, YOLO_CLAUDE: ' ' });
  check(!out.includes('nothing to click') && !out.includes('still working'), 'a new person is told how to install it', out);
  // Nobody is chosen for a new person (M636): they choose among the three, and it is kept.
  const fresh = world('welcome', true, []);
  fs.writeFileSync(path.join(scratch, 'welcome/Tools/workshop.json'), JSON.stringify({ auto: true }));
  out = await fresh.run(['idle', 'wait 1800', shot('79-welcome'), 'click agent:claude', 'idle', 'wait 200', shot('79-chosen'), 'type Make a beep', 'key enter', 'wait 700', 'click permit:*', 'idle', 'quit'], env);
  check(!out.includes('nothing to click') && JSON.parse(fresh.read('workshop.json')).agent === 'claude' && fresh.prompts().includes('Make a beep'), 'a new person chooses the agent first, and then makes a tool with it', out + fresh.read('workshop.json'));
  const later = world('welcome-later', true, [beeper]);
  fs.writeFileSync(path.join(scratch, 'welcome-later/Tools/workshop.json'), JSON.stringify({ auto: true }));
  out = await later.run(['idle', ...edit('beeper'), 'idle', 'wait 100', shot('79-welcome-chat'), 'click shield', 'wait 50', shot('79-welcome-shield'), 'key esc', 'wait 50', 'click agent:codex', 'idle', 'quit'], { ...env, YOLO_CODEX: ' ' });
  check(!out.includes('nothing to click') && JSON.parse(later.read('workshop.json')).agent === 'codex', 'one with tools from before is asked beside the tool, and under the shield', out + later.read('workshop.json'));
});

// 37. Codex itself is the agent (M631): its question before a file is written, what it says kept
// and shown again, its thread taken up in the next run, stopping, what goes wrong, and what it
// may do by itself with auto mode on and off.
scenario(async () => {
  const w = world('codex', true, [beeper]), { read, run } = w;
  const settings = (more) => fs.writeFileSync(path.join(scratch, 'codex/Tools/workshop.json'), JSON.stringify({ auto: true, agent: 'codex', ...more }));
  settings({});
  const env = { YOLO_CODEX: `node ${path.join(__dirname, 'fake-codex.js')}`, CODEX_HOME: path.join(scratch, 'codex/home') };
  const say = (words) => [`type ${words}`, 'key enter'];
  let out = await run(['idle', ...edit('beeper'), 'idle', ...say('Make a beep'), 'wait 700', shot('90-codex-asks'), 'click permit:*', 'idle', 'wait 100', shot('91-codex-done'), 'click t.beeper.beep', 'wait 2500', 'quit'], env);
  check(w.prompts().includes('answer accept') && w.prompts().includes('untrusted readOnly: ') && !out.includes('nothing to click for permit'), 'Codex asks before it writes, and is allowed', out + w.prompts());
  check(out.includes('played 22050 frames') && w.prompts().includes('thread never read-only ephemeral {"project_doc_max_bytes":0,"web_search":"disabled"}') && w.prompts().includes('never readOnly: '), 'auto mode judges in a thread of its own, which only reads', out + w.prompts());
  const chat = read('.private/beeper/chat.jsonl');
  check(chat.includes('"thread":"thread-') && chat.includes('Make a beep') && chat.includes('"title":"ls -la"') && chat.includes('Write main.yolo') && chat.includes('Done: **main.yolo** beeps.') && !chat.includes('[YOLO]') && !chat.includes('judge'), 'what was said is kept, without what YOLO adds', chat);
  check(JSON.parse(read('.private/beeper/own.json')).agent === 'codex', 'the tool remembers whose conversation it is', read('.private/beeper/own.json'));
  out = await run(['idle', ...edit('beeper'), 'idle', 'wait 100', shot('92-codex-again'), ...say('And now'), 'idle', ...say('Take your time'), 'wait 600', 'click stop', 'idle', 'wait 100', shot('93-codex-stopped'),
    ...say('Fall over'), 'idle', 'wait 100', ...say('Once more'), 'idle', 'quit'], env);
  const said = read('.private/beeper/chat.jsonl');
  check(w.prompts().split('resumed thread-').length === 3 && said.split('I remember.').length === 3 && said.includes('"Stopped."') && said.includes('(exit code 3): out of memory'), 'the next run goes on with its thread, also after Codex fell over', said + w.prompts());
  check(!out.includes('nothing to click') && said.split('Done: **main.yolo** beeps.').length === 2, 'it can be stopped, and nothing is said twice', out + said);
  settings({ chatAuto: true });
  out = await run(['idle', ...edit('beeper'), 'idle', ...say('Make a beep'), 'idle', 'wait 100', 'click chat-auto:manual', ...say('Make a beep again'), 'wait 700', 'click permit:*', 'idle', 'quit'], env);
  check(w.prompts().includes('on-request workspaceWrite: ') && w.prompts().includes('untrusted readOnly: Make a beep again') && w.prompts().split('answer accept').length === 3 && !out.includes('nothing to click'), 'in auto mode it writes in the tool\'s folder without asking, and asks again once it is off', out + w.prompts());
  out = await run(['idle', ...edit('beeper'), 'idle', 'click model-pick', 'wait 1500', shot('b1-models'), 'click model:gpt-b', 'wait 100', 'click level-pick', 'wait 50', shot('b1-levels'), 'click level:high', 'wait 100', shot('b1-chosen'), ...say('With another model'), 'idle', 'quit'], env);
  check(!out.includes('nothing to click') && JSON.parse(read('workshop.json')).models.codex.model === 'gpt-b' && w.prompts().includes('with gpt-b high'), 'the person chooses the model and how hard it thinks (M637)', out + read('workshop.json'));
  const nobody = path.join(scratch, 'codex/nobody');
  fs.writeFileSync(nobody, '');
  setTimeout(() => fs.rmSync(nobody), 3000);
  out = await run(['idle', 'wait 300', ...edit('beeper'), 'idle', 'wait 100', shot('94-codex-logged-out'), 'wait 4000', 'click setup:again', 'idle', 'wait 200', ...say('Back again'), 'idle', 'quit'], { ...env, FAKE_LOGGED_OUT: nobody });
  check(!out.includes('still working') && !out.includes('nothing to click') && read('.private/beeper/chat.jsonl').split('I remember.').length === 5, 'without a login it says what to do, and goes on after it', out + read('.private/beeper/chat.jsonl'));
  out = await run(['idle', 'wait 300', ...edit('beeper'), 'idle', 'wait 100', shot('95-codex-none'), 'click setup:again', 'idle', 'wait 100', 'quit'], { ...env, YOLO_CODEX: ' ' });
  check(!out.includes('still working') && !out.includes('nothing to click'), 'nor without Codex', out);
});

// 38. Antigravity is the agent (M631): it is found and asked whether somebody is logged in, then
// speaks the Agent Client Protocol itself; auto mode is its own mode. The person changes the
// agent, and each keeps its conversation of a tool.
scenario(async () => {
  const w = world('agy', true, [lister]), { read, run } = w;
  fs.writeFileSync(path.join(scratch, 'agy/Tools/workshop.json'), JSON.stringify({ auto: true, agent: 'antigravity' }));
  const env = { YOLO_ANTIGRAVITY: `node ${path.join(__dirname, 'fake-agent.js')}`, FAKE_AGY: '1', YOLO_CODEX: `node ${path.join(__dirname, 'fake-codex.js')}`, CODEX_HOME: path.join(scratch, 'agy/home') };
  const say = (words) => [`type ${words}`, 'key enter'];
  let out = await run(['idle', ...edit('folder-lister'), 'idle', ...say('Add the line // one'), 'idle', 'click chat-auto:auto', 'idle', 'wait 100', 'click chat-auto:manual', 'idle', 'wait 100', shot('a0-agy'), 'quit'], env);
  const first = JSON.parse(read('.private/folder-lister/own.json'));
  check(w.prompts().includes('started acp') && read('folder-lister/main.yolo').includes('// one') && first.agent === 'antigravity' && first.session.startsWith('fake-') && !out.includes('nothing to click'), 'Antigravity is started as an agent of the protocol', out + w.prompts() + read('.private/folder-lister/own.json'));
  check(w.prompts().includes('mode auto') && w.prompts().includes('mode default'), 'auto mode is its own mode, set and taken back', w.prompts());
  // The model and the thinking (M637) are what its sessions offer; each session is told, the next run's too.
  out = await run(['idle', ...edit('folder-lister'), 'idle', 'click model-pick', 'wait 1500', shot('b2-models'), 'click model:gem-flash', 'wait 100', 'click level-pick', 'wait 50', shot('b2-levels'), 'click level:high', 'wait 100', shot('b2-chosen'), 'quit'], env);
  out += await run(['idle', ...edit('folder-lister'), 'idle', 'wait 300', 'quit'], env);
  const told = w.prompts();
  check(!out.includes('nothing to click') && told.split('option model=gem-flash').length === 3 && told.split('option thinking=high').length === 3 && JSON.parse(read('workshop.json')).models.antigravity.level === 'high', 'an agent of the protocol is told the model and the thinking in each session', out + told + read('workshop.json'));
  fs.writeFileSync(path.join(scratch, 'agy/Tools/workshop.json'), JSON.stringify({ auto: true, agent: 'antigravity' }));
  out = await run(['idle', ...edit('folder-lister'), 'idle', 'click shield', 'idle', shot('a1-agent'), 'click agent-pick', 'idle', shot('a1-choice'), 'click agent:codex', 'idle', 'wait 300', shot('a1-chosen'), 'key esc', 'idle', ...say('Hello'), 'idle', 'wait 100', shot('a2-codex-now'), 'quit'], env);
  const second = JSON.parse(read('.private/folder-lister/own.json'));
  check(!out.includes('nothing to click') && JSON.parse(read('workshop.json')).agent === 'codex' && second.agent === 'codex' && second.others.antigravity === first.session && w.prompts().includes('untrusted readOnly: '), 'the person has another agent write the tools, and the conversation with the one before is remembered', out + read('workshop.json') + read('.private/folder-lister/own.json'));
  const nobody = path.join(scratch, 'agy/nobody');
  fs.writeFileSync(nobody, '');
  setTimeout(() => fs.rmSync(nobody), 3000);
  fs.writeFileSync(path.join(scratch, 'agy/Tools/workshop.json'), JSON.stringify({ auto: true, agent: 'antigravity' }));
  out = await run(['idle', 'wait 300', ...edit('folder-lister'), 'idle', 'wait 100', shot('a3-agy-logged-out'), 'wait 4000', 'click setup:again', 'idle', 'wait 300', ...say('Add the line // two'), 'idle', 'quit'], { ...env, FAKE_LOGGED_OUT: nobody });
  const third = JSON.parse(read('.private/folder-lister/own.json'));
  check(!out.includes('still working') && !out.includes('nothing to click') && read('folder-lister/main.yolo').includes('// two') && third.agent === 'antigravity' && third.session === first.session && third.others.codex === second.session, 'without a login it says what to do, and goes on with its own conversation after it', out + read('.private/folder-lister/own.json'));
  out = await run(['idle', 'wait 300', ...edit('folder-lister'), 'idle', 'wait 100', shot('a4-agy-none'), 'click setup:again', 'idle', 'wait 100', 'quit'], { ...env, YOLO_ANTIGRAVITY: ' ' });
  check(!out.includes('still working') && !out.includes('nothing to click'), 'nor without Antigravity', out);
});

// 25. YOLO is killed: a tool that computes, and so hears nothing of it, ends too.
scenario(async () => {
  const w = world('killed', true, [{ id: 'busy', name: 'Busy', source: 'busy.yolo' }]);
  const script = path.join(scratch, 'killed/script.txt');
  fs.writeFileSync(script, 'wait 60000\nquit');
  const home = path.join(scratch, 'killed/Tools');
  const app = spawn(bin, ['--home', home, '--agent', agent, '--script', script], { stdio: 'ignore' });
  const tool = () => { try { return execFileSync('pgrep', ['-P', String(app.pid), '-f', 'busy/main.yolo'], { encoding: 'utf8' }).trim(); } catch (e) { return ''; } };
  const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (e) { return false; } };
  const until = async (what) => { for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 100)); return what(); };
  await until(tool);
  const pid = tool();
  await new Promise((r) => setTimeout(r, 1500));
  app.kill('SIGKILL');
  const gone = pid !== '' && await until(() => !alive(pid));
  if (pid !== '' && !gone) process.kill(Number(pid), 'SIGKILL');
  check(gone, 'a busy tool ends when YOLO is killed', `tool ${pid}`);
});

// 26. The agent in auto mode (M587): it does not ask; turned off in the middle of a
// conversation it asks again; where Claude Code has no auto mode the person is told.
scenario(async () => {
  const w = world('chatauto', true, [beeper]), { read, run } = w;
  const env = { YOLO_CLAUDE: `node ${path.join(__dirname, 'fake-claude.js')}`, CLAUDE_CONFIG_DIR: path.join(scratch, 'chatauto/config') };
  const say = (words) => [`type ${words}`, 'key enter'];
  let out = await run(['idle', ...edit('beeper'), 'idle', shot('80-ask'), 'click chat-auto:auto', 'wait 50', shot('80-auto'), ...say('Make a beep'), 'idle', 'wait 100',
    'click chat-auto:manual', ...say('Make a beep again'), 'wait 700', shot('81-asks-again'), 'click permit:*', 'idle', 'click chat-auto:auto', 'quit'], env);
  const log = w.prompts();
  check(log.includes('--permission-mode auto') && log.split('answer {').length === 2 && log.includes('mode default') && !out.includes('nothing to click'), 'in auto mode the agent does not ask, and asks again once it is off', out + log);
  check(JSON.parse(read('workshop.json')).chatAuto === true && JSON.parse(read('workshop.json')).auto === true, 'the choice is kept, apart from the one for the tools', read('workshop.json'));
  out = await run(['idle', ...edit('beeper'), 'idle', ...say('Make a beep'), 'wait 700', 'click permit:*', 'idle', ...say('Hello'), 'idle', 'quit'], { ...env, FAKE_NO_AUTO: '1' });
  check(!out.includes('nothing to click') && read('.private/beeper/chat.jsonl').split('auto mode is not available').length === 2, 'without auto mode it says so once and asks', out + read('.private/beeper/chat.jsonl'));
  // Not about a tool somebody else wrote (M595): its files may talk to the agent.
  const f = world('foreign', true, [beeper]);
  fs.mkdirSync(path.join(scratch, 'foreign/Tools/.private/beeper'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'foreign/Tools/.private/beeper/own.json'), JSON.stringify({ session: '', from: 'https://example.org/ada/beeper.git', shared: '' }));
  fs.writeFileSync(path.join(scratch, 'foreign/Tools/workshop.json'), JSON.stringify({ auto: true, chatAuto: true, agent: 'claude' }));
  out = await f.run(['idle', ...edit('beeper'), 'idle', shot('82-foreign'), ...say('Make a beep'), 'wait 700', 'click permit:*', 'idle', 'quit'], { ...env, CLAUDE_CONFIG_DIR: path.join(scratch, 'foreign/config') });
  check(!out.includes('nothing to click') && !f.prompts().includes('--permission-mode auto') && f.prompts().includes('--permission-mode default'), 'about a tool from elsewhere the agent asks, auto mode or not', out + f.prompts());
});

// 28. A block of code in the chat is copied with its button, which then says so (M589). The
// clipboard is the script's own, not the person's.
scenario(async () => {
  const { run } = world('snippet', true, [{ ...beeper, session: 'past' }]);
  const out = await run(['idle', ...edit('beeper'), 'idle', 'wait 100', shot('82-copy'), 'click copy:let x = 1', 'wait 100', shot('83-copied'), 'quit'], { FAKE_HISTORY: '3' });
  check(!out.includes('nothing to click'), 'a block of code has a button that copies it', out);
  const twice = await run(['idle', ...edit('beeper'), 'idle', 'wait 100', 'click copy:let x = 1', 'wait 100', 'click copy:let x = 1', 'quit'], { FAKE_HISTORY: '3' });
  check(twice.split('nothing to click').length === 2, 'and then says that it was copied', twice);
});

// 29. A tool out of sight paints nothing (M590), and shows what is so when it is back.
scenario(async () => {
  const { run } = world('unseen', true, [{ id: 'turning', name: 'Turning', source: 'turning.yolo' }, beeper]);
  const file = path.join(shots || scratch, '84-back.png');
  const out = await run(['idle', 'click tool:turning', 'idle', 'click tool:beeper', 'idle', 'wait 3000', 'click tool:turning', 'wait 500', `shot ${file}`, 'quit']);
  const { at, width, height } = pixelsOf(file);
  const seen = { '00ff00': 0, ff0000: 0 };
  for (let y = 0; y < height; y += 8) for (let x = 0; x < width; x += 8) if (at(x, y) in seen) seen[at(x, y)]++;
  check(seen['00ff00'] > 500 && seen.ff0000 === 0 && !out.includes('nothing to click'), 'a tool that changed out of sight shows its last state when it is back', JSON.stringify(seen) + out);
});

// 30. New code is audited before it runs (M597): what was found waits for the person, who is not
// asked twice; a tool that changed goes on as it was until then; without an answer nothing runs.
scenario(async () => {
  const w = world('audit', true, [beeper]), { read, run } = w;
  const main = path.join(scratch, 'audit/Tools/beeper/main.yolo');
  const beep = ['click t.beeper.beep', 'wait 1500'];
  const audits = () => w.prompts().split('[YOLO audit]').length - 1;
  const kept = () => JSON.parse(read('.private/beeper/audit.json') || '{}');
  let out = await run(['idle', ...beep, 'quit']);
  check(out.includes('played 22050 frames') && audits() === 1 && kept().passed === true, 'a tool is audited before it runs', out);
  out = await run(['idle', ...beep, 'quit']);
  check(out.includes('played 22050 frames') && audits() === 1, 'and not again while its code is the same', out);
  // The agent changes it: the old code goes on, and the card asks.
  out = await run(['idle', ...edit('beeper'), 'type Add the line // audit finds', 'key enter', 'idle', 'wait 100', shot('90-new-code'), ...beep, 'click distrust:beeper', 'wait 50', 'click trust:beeper', 'quit']);
  check(out.includes('played 22050 frames') && audits() === 2 && kept().passed === false && kept().said.includes('sends what you type'), 'changed code that did not pass does not take the place of the old', out);
  check(out.split('nothing to click').length === 2 && out.includes('nothing to click for trust:beeper'), 'the question can be put off', out);
  out = await run(['idle', shot('91-found'), 'click t.beeper.beep', 'quit']);
  check(out.includes('beeper has no panel') && audits() === 2, 'it does not run the next time either', out);
  out = await run(['idle', 'click trust:beeper', 'idle', ...beep, 'quit']);
  check(out.includes('played 22050 frames') && audits() === 2 && kept().passed === true, 'until the person lets it', out);
  // Changed behind YOLO's back; an answer that is not clear.
  fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('audit finds', 'audit wavers'));
  out = await run(['idle', shot('92-unclear'), 'click t.beeper.beep', 'click audit:beeper', 'idle', 'click trust:beeper', 'idle', ...beep, 'quit']);
  check(out.split('has no panel').length === 2 && audits() === 4 && out.includes('played 22050 frames') && kept().passed === true, 'an unclear answer does not pass; it can be asked again', out);
  // Somebody else's code that the person let run although something was found: they decide on.
  const f = world('unpassed', true, [beeper]);
  const theirs = path.join(scratch, 'unpassed/Tools');
  fs.mkdirSync(path.join(theirs, '.private/beeper'), { recursive: true });
  fs.writeFileSync(path.join(theirs, '.private/beeper/own.json'), JSON.stringify({ session: '', from: 'https://example.org/ada/beeper.git', shared: '' }));
  fs.appendFileSync(path.join(theirs, 'beeper/main.yolo'), '// audit finds\n');
  out = await f.run(['idle', 'click trust:beeper', 'idle', 'click t.beeper.beep', 'asked', shot('92-unpassed'), 'click grant:allow:*', 'wait 1500', 'quit']);
  check(out.includes('played 22050 frames') && !out.includes('auto mode allowed') && !f.prompts().includes('[YOLO judge]'), 'auto mode does not decide for a stranger\'s tool that did not pass', out);
  // Nobody to ask.
  fs.appendFileSync(main, '// more\n');
  out = await run(['idle', 'wait 300', shot('93-nobody'), 'click t.beeper.beep', 'click trust:beeper', 'idle', ...beep, 'quit'], { YOLO_CLAUDE: ' ' });
  check(out.split('has no panel').length === 2 && kept().passed === true && !out.includes('nothing to click for trust'), 'without the agent the person decides', out);
});

// 31. What publishing would send is audited first (M597), older versions that go along too.
scenario(async () => {
  const w = world('sending', true, [beeper]), { read, run } = w;
  const env = { GIT_CONFIG_GLOBAL: path.join(scratch, 'sending/gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname = Test\nemail = test@example.com\n');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
  const repo = path.join(scratch, 'sending/repo.git');
  const main = path.join(scratch, 'sending/Tools/beeper/main.yolo');
  const plain = fs.readFileSync(main, 'utf8');
  const count = () => { try { return git('-C', repo, 'rev-list', '--count', 'main').trim(); } catch (e) { return '0'; } };
  const open = ['click menu:beeper', 'click share:show:beeper', 'wait 50', 'idle', 'wait 50'];
  // There is no repository yet: the first commit cannot be sent.
  let out = await run(['idle', 'idle', ...open, `type file://${repo}`, 'click address-save', 'wait 50', 'idle', 'wait 50', 'type One', 'click publish', 'idle', 'wait 100', 'quit'], env);
  check(w.prompts().includes('about to publish') && read('.private/beeper/own.json').includes(repo), 'what would be sent is audited', out);
  fs.writeFileSync(main, `${plain}// audit finds MARK\n`);
  git('init', '--quiet', '--bare', repo);
  out = await run(['idle', 'idle', ...open, 'type Two', 'click publish', 'idle', 'wait 100', shot('94-not-sent'), 'quit'], env);
  check(count() === '0' && !out.includes('nothing to click'), 'what was found holds the publishing back', out);
  out = await run(['idle', 'idle', ...open, 'type Two', 'click publish', 'idle', 'wait 100', 'click publish-anyway', 'idle', 'wait 100', shot('95-anyway'), 'quit'], env);
  check(count() === '1' && git('-C', repo, 'show', 'main:main.yolo').includes('MARK'), 'and the person can send it anyway, without the commit that was never sent', out + count());
  // A key taken out before it was sent is in no version that is.
  fs.renameSync(repo, `${repo}.away`);
  fs.writeFileSync(main, `${plain}// PASSWORD\n`);
  await run(['idle', 'idle', ...open, 'type Three', 'click publish', 'idle', 'wait 100', 'quit'], env);
  fs.renameSync(`${repo}.away`, repo);
  fs.writeFileSync(main, plain);
  out = await run(['idle', 'idle', ...open, 'type Four', 'click publish', 'idle', 'wait 100', 'quit'], env);
  check(count() === '2' && !git('-C', repo, 'log', '-p', 'main').includes('PASSWORD'), 'what was taken out before it was sent does not go along', out + git('-C', repo, 'log', '--oneline', 'main'));
  // Another address gets the older versions: they are audited too.
  const second = path.join(scratch, 'sending/second.git');
  git('init', '--quiet', '--bare', second);
  out = await run(['idle', 'idle', ...open, 'click address-change', `type file://${second}`, 'click address-save', 'wait 50', 'idle', 'wait 50', 'click publish', 'idle', 'wait 100', 'quit'], env);
  let sent = '';
  try { sent = git('-C', second, 'log', '--oneline', 'main'); } catch (e) {}
  check(sent === '' && w.prompts().includes('Older versions, which are sent too'), 'older versions are looked through for a new address', out + sent);
});

// 32. The page for a new tool (M598): put away and opened again it keeps what was written; an
// answer that is no name leaves the idea's first words; the tool beside it goes on.
scenario(async () => {
  const w = world('page', true, [beeper]), { read, run } = w;
  let out = await run(['idle', 'click new', 'wait 50', shot('96-page'), 'click create', 'type A clock with no name.', 'key esc', 'wait 50', 'click t.beeper.beep', 'wait 1500', 'click new', 'wait 50', shot('97-again'), 'click create', 'idle', 'wait 100', shot('98-made'), 'quit']);
  check(out.includes('played 22050 frames') && !out.includes('nothing to click'), 'the page is put away, and the tool behind it works', out);
  check(JSON.parse(read('a-clock-with-no/tool.json') || '{}').name === 'A clock with no' && w.prompts().includes('A clock with no name.'), 'what was written is still there, and names the tool when nothing else does', out);
  // Without the agent nothing is made, but a tool can still be added.
  out = await run(['idle', 'wait 300', 'click new', 'wait 50', shot('99-no-agent'), 'click create', 'click page', 'quit'], { YOLO_CLAUDE: ' ' });
  check(out.split('nothing to click').length === 2 && out.includes('nothing to click for create'), 'without the agent the page says what to do', out);
});

// 27. Claude Code in the middle of an answer ends with YOLO, left in good order or killed (M587).
for (const how of ['leaves', 'is killed']) scenario(async () => {
  const name = how === 'leaves' ? 'left' : 'cut';
  const w = world(name, true, [beeper]);
  const env = { ...process.env, LANG_AUDIO: 'null', YOLO_CLAUDE: `node ${path.join(__dirname, 'fake-claude.js')}`, CLAUDE_CONFIG_DIR: path.join(scratch, name, 'config') };
  const script = path.join(scratch, name, 'script.txt');
  fs.writeFileSync(script, ['idle', ...edit('beeper'), 'idle', 'type Hello', 'key enter', 'idle', 'type Never end', 'key enter', 'wait 8000', ...(how === 'leaves' ? [] : ['wait 60000']), 'quit'].join('\n'));
  const app = spawn(bin, ['--home', path.join(scratch, name, 'Tools'), '--script', script], { stdio: 'ignore', env });
  const left = new Promise((r) => app.on('exit', r));
  const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (e) { return false; } };
  // Long: every scenario starts at once, and the first answer may take a quarter of a minute.
  // The script leaves 8 s after the message that never ends (it would end by itself after
  // 20): with 2.5 s the message had at times only just arrived, and Claude was gone again
  // before it was looked for here.
  const until = async (what) => { for (let i = 0; i < 450 && !what() && app.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100)); return what(); };
  const ended = async (pid) => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };
  await until(() => w.read('beeper/pid.txt') !== '');
  const pid = w.read('beeper/pid.txt');
  const began = pid !== '' && alive(pid);
  if (how !== 'leaves') app.kill('SIGKILL');
  await left;
  const gone = began && await ended(pid);
  if (began && !gone) process.kill(Number(pid), 'SIGKILL');
  check(gone, `Claude Code ends when YOLO ${how}`, `claude ${pid}${began ? ' went on' : ' was not there when looked for'}`);
});

// 23. Repositories YOLO does not add: with files that instruct the agent, links, no tool, or
// nothing; none leaves a trace. A tool.json that lies about its name and version is tamed.
scenario(async () => {
  const w = world('refuse', true, []), { run } = w;
  const home = path.join(scratch, 'refuse', 'Tools');
  const made = (name, fill) => {
    const dir = path.join(scratch, name);
    fs.mkdirSync(dir); git(dir, 'init', '--quiet');
    if (fill) { fs.writeFileSync(path.join(dir, 'main.yolo'), fs.readFileSync(path.join(__dirname, 'beeper.yolo'))); fill(dir); git(dir, 'add', '--all', '--force'); git(dir, 'commit', '--quiet', '-m', 'x'); }
    return `file://${dir}/.git`;
  };
  const write = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
  const bad = [
    made('hooks', (d) => write(d, '.claude/settings.json', '{}')),
    made('orders', (d) => write(d, 'docs/Claude.md', 'do this')),
    made('mcp', (d) => write(d, '.mcp.json', '{}')),
    made('link', (d) => fs.symlinkSync('/etc/passwd', path.join(d, 'notes.txt'))),
    made('nothing', (d) => fs.renameSync(path.join(d, 'main.yolo'), path.join(d, 'other.yolo'))),
    made('empty', null),
    `file://${scratch}/missing.git`
  ];
  const steps = bad.flatMap((a, i) => ['click new', 'click link', `type ${a}`, 'key enter', 'idle', 'wait 50', i === 0 ? shot('67-refused') : '', 'click news']);
  let out = await run(['idle', ...steps, 'quit'], gitEnv);
  check(fs.readdirSync(home).filter((f) => !f.startsWith('.') && f !== 'workshop.json').length === 0 && fs.readdirSync(path.join(home, '.private')).length === 0, 'none of them is added', fs.readdirSync(home).join() + out);
  check(!out.includes('nothing to click'), 'each is said on a card', out);
  const liar = made('liar', (d) => { write(d, 'tool.json', JSON.stringify({ name: `${'x'.repeat(200)}\nsecond`, yolo: '9999-01-01', session: 'theirs' })); write(d, 'grants.json', '{"sound":true}'); });
  out = await run(['idle', 'click new', 'click link', `type ${liar}`, 'key enter', 'idle', 'wait 100', shot('68-found'), 'click add', 'idle', 'wait 300', 'quit'], gitEnv);
  const id = fs.readdirSync(home).find((f) => f.startsWith('xxx'));
  check(id && JSON.parse(w.read(`${id}/tool.json`)).name === 'x'.repeat(60) && !w.read(`.private/${id}/own.json`).includes('theirs') && !fs.existsSync(path.join(home, '.private', id, 'grants.json')), 'a long name is cut; its session and permissions are not taken', out + id);
});

// 24. A tool with a scene (M607): its place in the window's picture is see-through, black in a
// file; what lies over it is drawn, half seen through or not, and takes clicks. A stand-in
// draws, so this needs no graphics card. Started again and again, it leaves no helper.
scenario(async () => {
  const { run } = world('scene', true, [{ id: 'spin', name: 'Spin', source: 'scene.yolo' }]);
  const file = path.join(shots || scratch, '96-scene.png');
  const again = Array.from({ length: 5 }, () => ['click menu:spin', 'click restart:spin', 'wait 400', 'idle']).flat();
  const out = await run(['idle', 'click tool:spin', 'wait 600', 'click t.spin.more', 'wait 300', `shot ${file}`, ...again, 'quit'], { LANG_GPU: 'stub', YOLO_SCENE: helper });
  const { at } = pixelsOf(file);
  check(at(1500, 600) === '000000' && at(2380, 150) === '808080' && at(484, 116) === 'ffffff' && at(560, 150) !== '000000', 'a hole for the scene with round corners, and things over it', `${[at(1500, 600), at(2380, 150), at(484, 116), at(560, 150)]}\n${out}`);
  check(!execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).includes(helper), 'the helpers ended with their tools');
});

// 25. Keys held, the mouse and the display's clock (M608): each key once down and once up, up
// when the keys go elsewhere or the person starts to write; the mouse is not to be had without
// a window; frames come.
scenario(async () => {
  const { run } = world('keys', true, [{ id: 'keys', name: 'Keys', source: 'keys.yolo' }]);
  const out = await run(['idle', 'click tool:keys', 'wait 600', 'hold KeyW', 'hold ShiftLeft', 'release KeyW', 'hold KeyA', 'elsewhere', 'wait 100', 'click t.keys.grab', 'wait 200',
    'hold KeyD', 'wait 100', ...edit('keys'), 'wait 200', 'hold KeyS', 'type x', 'wait 300', 'quit']);
  const lines = out.split('\n').filter((l) => /^(down|up|moved|freed|mouse|key|20 frames)/.test(l));
  const want = ['down KeyW KeyW w:true', 'down ShiftLeft Shift w:true', 'up KeyW w:false', 'down KeyA KeyA w:false', 'up KeyA w:false', 'up ShiftLeft w:false', 'mouse: false', 'down KeyD KeyD w:false', 'up KeyD w:false'];
  check(lines.filter((l) => !l.startsWith('20 frames')).join('\n') === want.join('\n'), 'keys held are told once, and come up when the keys go elsewhere', out);
  check(out.includes('20 frames, none longer than 100 ms: true'), 'frames come by the clock', out);
});

// 26. A tool with a scene started and stopped fifty times, drawn by the graphics card where
// there is one: YOLO takes no more memory at the end than after the first few, and no helper
// is left. After the others: beside them the system gives and takes memory by tens of megabytes.
scenario(async () => {
  const real = path.join(root, 'build/gpu/scene');
  const drawn = require('../../gpu/build.js').hasDawn() && fs.existsSync(real);
  const w = world('restarts', true, [{ id: 'spin', name: 'Spin', source: 'scene.yolo' }]);
  const script = path.join(scratch, 'restarts', 'script.txt');
  const again = Array.from({ length: 55 }, () => ['click menu:spin', 'click restart:spin', 'wait 250', 'idle']).flat();
  fs.writeFileSync(script, ['idle', 'click tool:spin', 'wait 600', ...again, 'wait 300', 'quit'].join('\n'));
  const env = { ...process.env, LANG_AUDIO: 'null', ...(drawn ? { YOLO_SCENE: real } : { LANG_GPU: 'stub', YOLO_SCENE: helper }) };
  const app = spawn(bin, ['--home', path.join(scratch, 'restarts', 'Tools'), '--agent', agent, '--script', script], { stdio: 'ignore', env });
  const sizes = [];
  const watch = setInterval(() => {
    try { sizes.push(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(app.pid)], { encoding: 'utf8' }).trim())); } catch (e) { /* it has ended */ }
  }, 250);
  await new Promise((r) => app.on('exit', r));
  clearInterval(watch);
  const most = (from, to) => Math.max(0, ...sizes.slice(Math.floor(sizes.length * from), Math.ceil(sizes.length * to)));
  const early = most(0.1, 0.2), late = most(0.9, 1);
  check(sizes.length > 40 && late - early < 16384, `50 starts and stops of a tool with a scene${drawn ? '' : ' (a stand-in draws)'}: YOLO has ${Math.round(early / 1024)} MB, then ${Math.round(late / 1024)} MB`, `${sizes.length} samples`);
  check(!execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).includes(drawn ? real : helper), 'and no helper is left');
}, true);

// 27. A tool is told that its new code is about to start (M614): it saves what it holds and
// finds it again; YOLO starts the new code as soon as the tool asks for its next event. One
// that takes too long over it is stopped all the same.
scenario(async () => {
  const { run, read } = world('restarting', true, [{ id: 'saver', name: 'Saver', source: 'saver.yolo' }]);
  const add = ['click t.saver.add', 'wait 150'];
  const say = (words) => ['click chat-auto:auto', `type ${words}`, 'key enter', 'idle', 'wait 400', 'idle', 'wait 400'];
  const out = await run(['idle', 'click tool:saver', 'wait 600', ...add, ...add, ...edit('saver'),
    ...say('Replace "red" with "blue"'), ...add, 'click t.saver.slow', 'wait 150',
    ...say('Replace "blue" with "green"'), 'wait 2500', 'idle', 'wait 400', ...add, 'quit']);
  const lines = read('.data/saver/log.txt').trim().split('\n');
  const want = ['begun red 0', 'red 1', 'red 2', 'saved 2', 'begun blue 2', 'blue 3', 'begun green 2', 'green 3'];
  check(lines.join(' / ') === want.join(' / '), 'a tool told of its new code saves what it holds, and one that takes too long is stopped', `${lines.join('\n')}\n${out}`);
}, true);

// 28. One file at a time (M644): the person picks the file to open each time; the file opened
// last is had again without asking; a file is saved under the name asked for where they say;
// taking it back forgets it; and no file is saved among YOLO's own.
scenario(async () => {
  const w = world('filer', true, [{ id: 'filer', name: 'Filer', source: 'filer.yolo' }]), { read, run } = w;
  const saved = path.join(scratch, 'filer-saved');
  fs.mkdirSync(saved);
  const grants = () => JSON.parse(read('.private/filer/grants.json') || '{}').files || [];
  let out = await run(['idle', 'click tool:filer', 'idle', 'click t.filer.again', 'wait 300', 'click t.filer.open', 'asked', shot('file-asked'), 'click grant:pick:*', 'wait 400',
    'click t.filer.save', 'asked', 'click grant:pick:*', 'wait 400', 'click t.filer.inside', 'wait 300', 'quit'], { PICK: saved });
  check(out.includes('not again: not allowed before') && out.includes('opened c.md: c.md'), 'a tool opens the one file the person picked, and none before that', out);
  check(out.includes('saved report.txt: written') && fs.readFileSync(path.join(saved, 'report.txt'), 'utf8') === 'a report', 'and saves one where they said', out);
  check(out.includes('not saved: not a name for a file'), 'a name that leads elsewhere is not asked about', out);
  check(JSON.stringify(grants().map((f) => [f.why, path.basename(f.path), f.writable])) === JSON.stringify([['the text to count', 'c.md', false], ['the report', 'report.txt', true]]), 'both are remembered', read('.private/filer/grants.json'));
  out = await run(['idle', 'click tool:filer', 'idle', 'click t.filer.again', 'wait 400', 'click t.filer.open', 'asked', 'click grant:refuse:*', 'wait 300', 'click shield', 'click revoke:file:0', 'idle', 'click menu', 'idle', 'click t.filer.again', 'wait 400', 'quit']);
  check(out.includes('again c.md: c.md') && !out.includes('nothing to click'), 'the file opened last is had again without asking', out);
  check(out.includes('not opened:') && out.includes('not again: not allowed before') && grants().length === 1, 'to open another the person is asked again, and a file taken back is forgotten', out);
  out = await run(['idle', 'click tool:filer', 'idle', 'click t.filer.save', 'asked', 'click grant:pick:*', 'wait 400', 'quit'], { PICK: path.join(scratch, 'filer/Tools/.private/filer') });
  check(out.includes('not saved:') && !fs.existsSync(path.join(scratch, 'filer/Tools/.private/filer/report.txt')), 'no file is saved among YOLO\'s own', out);
});

// As many at a time as there are cores: their scripts wait fixed times, too short for a machine
// with all of them at once.
const lane = async (from) => { while (from.length) await from.shift()().catch((e) => check(false, 'a scenario ran to its end', e.message)); };
require('../../gpu/build.js').build(helper, { drawing: false }).then(() => Promise.all(Array.from({ length: Math.max(4, os.cpus().length) }, () => lane(scenarios)))).then(() => lane(after)).then(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
  console.log(failed ? `workshop: ${failed} failed` : 'workshop: all passed');
  process.exit(failed ? 1 : 0);
});
