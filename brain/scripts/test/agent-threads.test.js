'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const T = require('../lib/agent-threads.js');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'aos-threads-')); }
const env = (cfgDir) => ({ ...process.env, AOS_CONFIG: path.join(cfgDir, 'agenticos.json') });

test('threadDir: agents and groups beside persona/teams', () => {
  const v = tmp();
  assert.equal(T.threadDir(v, 'assistant'), path.join(v, 'persona', 'agents', 'assistant'));
  assert.equal(T.threadDir(v, 'crew', { group: true }), path.join(v, 'persona', 'groups', 'crew'));
  assert.equal(T.PERSONA_ID, 'persona');
  assert.throws(() => T.threadDir(v, '../x'));
  assert.throws(() => T.threadDir(v, '..'));
  assert.throws(() => T.threadDir(v, '.'));
});

test('approvalDir is outside the vault, beside duty-guard', () => {
  const cfg = tmp();
  assert.equal(T.approvalDir('assistant', env(cfg)), path.join(path.resolve(cfg), 'agenticos-agents', 'assistant'));
  assert.throws(() => T.approvalDir('../x', env(cfg)));
});

test('appendRow stamps schema, id and ts and refuses an unknown kind', () => {
  const d = path.join(tmp(), 't');
  const a = T.appendRow(d, { kind: 'user', text: 'hi' });
  const b = T.appendRow(d, { kind: 'text', text: 'yo' });
  assert.equal(a.schema, 1);
  assert.match(a.id, /^r_[0-9a-z]+[0-9a-f]{4}$/);
  assert.ok(a.ts);
  assert.notEqual(a.id, b.id);
  assert.throws(() => T.appendRow(d, { kind: 'nope' }));
  assert.equal(T.readRows(d).rows.length, 2);
});

test('a torn tail: the next append starts a fresh line and readRows skips the torn one', () => {
  const d = path.join(tmp(), 't');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'thread.jsonl'), '{"kind":"text"');
  T.appendRow(d, { kind: 'user', text: 'after' });
  const r = T.readRows(d);
  assert.equal(r.rows.length, 1);
  assert.equal(r.torn, 1);
});

test('appendRow refuses a symlinked thread.jsonl and leaves its target alone; a non-file is refused too', () => {
  const root = tmp();
  const d = path.join(root, 't');
  fs.mkdirSync(d, { recursive: true });
  const target = path.join(root, 'elsewhere.txt');
  fs.writeFileSync(target, 'precious\n');
  fs.symlinkSync(target, path.join(d, 'thread.jsonl'));
  assert.throws(() => T.appendRow(d, { kind: 'text', text: 'x' }), /symlink/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'precious\n');
  // a dangling link is no way in either: nothing is created through it
  fs.unlinkSync(path.join(d, 'thread.jsonl'));
  fs.symlinkSync(path.join(root, 'new.txt'), path.join(d, 'thread.jsonl'));
  assert.throws(() => T.appendRow(d, { kind: 'text', text: 'x' }), /symlink/);
  assert.equal(fs.existsSync(path.join(root, 'new.txt')), false);
  fs.unlinkSync(path.join(d, 'thread.jsonl'));
  fs.mkdirSync(path.join(d, 'thread.jsonl'));
  assert.throws(() => T.appendRow(d, { kind: 'text', text: 'x' }));
});

test('appendRow refuses a hard-linked thread.jsonl: an agent never writes into another file through it (A6)', () => {
  const root = tmp();
  const d = path.join(root, 't');
  fs.mkdirSync(d, { recursive: true });
  const other = path.join(root, 'other-thread.jsonl');
  fs.writeFileSync(other, '{"schema":1,"id":"r_1","kind":"text","text":"theirs"}\n');
  fs.linkSync(other, path.join(d, 'thread.jsonl'));
  assert.throws(() => T.appendRow(d, { kind: 'text', text: 'x' }), /hard link/);
  assert.equal(fs.readFileSync(other, 'utf8'), '{"schema":1,"id":"r_1","kind":"text","text":"theirs"}\n', 'the other file is untouched');
  // once the link is gone the thread takes rows again
  fs.unlinkSync(other);
  assert.equal(T.appendRow(d, { kind: 'text', text: 'mine' }).text, 'mine');
});

test('readRows last: 200 of 50,000 rows without reading them all into JSON', () => {
  const d = path.join(tmp(), 't');
  fs.mkdirSync(d, { recursive: true });
  const lines = [];
  for (let n = 0; n < 50000; n++) lines.push(JSON.stringify({ schema: 1, id: `r_${n}`, kind: 'text', n }));
  fs.writeFileSync(path.join(d, 'thread.jsonl'), lines.join('\n') + '\n');
  const r = T.readRows(d, { last: 200 });
  assert.equal(r.rows.length, 200);
  assert.equal(r.rows[199].n, 49999);
  assert.equal(r.rows[0].n, 49800);
  assert.equal(r.torn, 0);
  assert.equal(T.readRows(path.join(d, 'none')).rows.length, 0);
});

test('state: default, update (mutate or return), corrupt reads as default', () => {
  const d = path.join(tmp(), 't');
  assert.deepEqual(T.readState(d), { schema: 1, sessions: {}, queue: [], held: null });
  T.updateState(d, (s) => { s.queue.push('a'); });
  const s2 = T.updateState(d, (s) => ({ ...s, held: { by: 'terminal' } }));
  assert.deepEqual(s2.queue, ['a']);
  assert.deepEqual(T.readState(d).held, { by: 'terminal' });
  fs.writeFileSync(path.join(d, 'state.json'), '{nope');
  assert.deepEqual(T.readState(d), { schema: 1, sessions: {}, queue: [], held: null });
});

test('readState coerces each field to its type, so the worker never meets a null queue or an array of sessions', () => {
  const d = path.join(tmp(), 't');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ sessions: [], queue: null, held: 'x', note: 'kept' }));
  assert.deepEqual(T.readState(d), { schema: 1, sessions: {}, queue: [], held: null, note: 'kept' });
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ sessions: 'no', queue: { a: 1 }, held: [1] }));
  assert.deepEqual(T.readState(d), { schema: 1, sessions: {}, queue: [], held: null });
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ sessions: { direct: { host: 'claude', id: 's' } }, queue: [{ row: 'r' }], held: { by: 'terminal' } }));
  assert.deepEqual(T.readState(d), { schema: 1, sessions: { direct: { host: 'claude', id: 's' } }, queue: [{ row: 'r' }], held: { by: 'terminal' } });
});

test('releaseLock with a run releases only that run\'s lock; without one it releases whatever is there', () => {
  const d = path.join(tmp(), 't');
  assert.equal(T.takeLock(d, { run: 'r1' }), true);
  assert.equal(T.releaseLock(d, { run: 'r2' }), false);
  assert.equal(T.lockInfo(d).run, 'r1');
  assert.equal(T.releaseLock(d, { run: 'r1' }), true);
  assert.equal(T.lockInfo(d), null);
  assert.equal(T.releaseLock(d, { run: 'r1' }), false, 'nothing to release');
  fs.writeFileSync(path.join(d, 'running.json'), JSON.stringify({ pid: 999999, start: 1, run: 'dead' }));
  assert.equal(T.releaseLock(d), true, 'the reaper releases unconditionally');
  assert.equal(T.lockInfo(d), null);
});

test('readAgentConfig keeps string workdirs only', () => {
  const d = tmp();
  assert.deepEqual(T.readAgentConfig(d), { workdirs: [] });
  fs.writeFileSync(path.join(d, 'agent.json'), JSON.stringify({ workdirs: ['a', 3, null, 'b'] }));
  assert.deepEqual(T.readAgentConfig(d).workdirs, ['a', 'b']);
  fs.writeFileSync(path.join(d, 'agent.json'), 'garbage');
  assert.deepEqual(T.readAgentConfig(d), { workdirs: [] });
});

test('the lock: one taker; a dead pid\'s lock is reported dead', () => {
  const d = path.join(tmp(), 't');
  assert.equal(T.lockInfo(d), null);
  assert.equal(T.takeLock(d, { run: 'r1' }), true);
  assert.equal(T.takeLock(d, { run: 'r2' }), false);
  const info = T.lockInfo(d);
  assert.equal(info.pid, process.pid);
  assert.equal(info.run, 'r1');
  assert.equal(info.alive, true);
  T.releaseLock(d);
  assert.equal(T.lockInfo(d), null);
  fs.writeFileSync(path.join(d, 'running.json'), JSON.stringify({ pid: 999999, start: 1, run: 'x' }));
  assert.equal(T.lockInfo(d).alive, false);
  assert.equal(T.takeLock(d, { run: 'r3' }), false);
  T.releaseLock(d);
  T.releaseLock(d);
});

test('an empty or unparsable lock is reported unreadable, with its mtime', () => {
  const d = path.join(tmp(), 't');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'running.json'), '');
  const i = T.lockInfo(d);
  assert.equal(i.alive, false);
  assert.equal(i.unreadable, true);
  assert.ok(i.mtimeMs > 0);
  assert.equal(T.takeLock(d, { run: 'x' }), false);
  T.releaseLock(d);
  assert.equal(T.takeLock(d, { run: 'x' }), true);
  assert.deepEqual(fs.readdirSync(d).filter((f) => f.endsWith('.tmp')), []);
  assert.equal(T.lockInfo(d).unreadable, undefined);
});

test("duty-guard's snapshot dir is unchanged", () => {
  const cfg = tmp();
  const G = require('../persona/duty-guard.js');
  assert.equal(G.guardDir('x', G.configHome(env(cfg))), path.join(path.resolve(cfg), 'agenticos-duty-guard', 'x'));
});

test('readRows last: a torn last line does not use up one of the rows asked for', () => {
  const d = path.join(tmp(), 't');
  fs.mkdirSync(d, { recursive: true });
  const good = [1, 2, 3, 4].map((n) => JSON.stringify({ schema: 1, id: `r_${n}`, kind: 'text', n }));
  fs.writeFileSync(path.join(d, 'thread.jsonl'), good.join('\n') + '\n{"kind":"text"');
  const one = T.readRows(d, { last: 1 });
  assert.deepEqual(one.rows.map((r) => r.n), [4]);
  assert.equal(one.torn, 1);
  assert.deepEqual(T.readRows(d, { last: 3 }).rows.map((r) => r.n), [2, 3, 4]);
});

// R6: what a turn can reach (its own thread, and state.json or agent.json should a link or a hand edit put one there) is
// read only as a regular file with one name and a size under its cap; anything else reads as absent, and one line says
// so on stderr, never stdout (a hook's stdout is read).
function quiet(fn) {
  const real = { out: process.stdout.write, err: process.stderr.write };
  const said = { out: [], err: [] };
  process.stdout.write = (s) => { said.out.push(String(s)); return true; };
  process.stderr.write = (s) => { said.err.push(String(s)); return true; };
  try { fn(); } finally { process.stdout.write = real.out; process.stderr.write = real.err; }
  return { out: said.out.join(''), err: said.err.join('') };
}

test('a symlink, a hard link and an oversized file each read as absent: the thread, state.json and agent.json, one stderr line each (R6)', () => {
  const root = tmp();
  const rows = [1, 2].map((n) => JSON.stringify({ schema: 1, id: `r_${n}`, kind: 'text', n })).join('\n') + '\n';
  const state = JSON.stringify({ schema: 1, sessions: { direct: { host: 'claude', id: 's' } }, queue: [{ row: 'r' }], held: null });
  const agent = JSON.stringify({ workdirs: ['notes'] });
  // each file as it reads when it is a plain one, so a refusal is told from a parse that fails anyway
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, 'thread.jsonl'), rows);
  fs.writeFileSync(path.join(plain, 'state.json'), state);
  fs.writeFileSync(path.join(plain, 'agent.json'), agent);
  assert.equal(T.readRows(plain).rows.length, 2);
  assert.equal(T.readState(plain).queue.length, 1);
  assert.deepEqual(T.readAgentConfig(plain).workdirs, ['notes']);
  for (const kind of ['symlink', 'hard-link', 'oversized']) {
    const d = path.join(root, kind);
    fs.mkdirSync(d);
    const put = (name, text, cap) => {
      const file = path.join(d, name);
      if (kind === 'symlink') { fs.writeFileSync(path.join(root, `${kind}.${name}`), text); fs.symlinkSync(path.join(root, `${kind}.${name}`), file); }
      else if (kind === 'hard-link') { fs.writeFileSync(file, text); fs.linkSync(file, path.join(root, `${kind}.${name}`)); }
      else if (name === 'thread.jsonl') { fs.writeFileSync(file, rows); fs.truncateSync(file, cap + 1); } // sparse past the cap
      else fs.writeFileSync(file, text + ' '.repeat(cap)); // still JSON, past the cap
    };
    put('thread.jsonl', rows, T.THREAD_MAX);
    put('state.json', state, T.STATE_MAX);
    put('agent.json', agent, T.AGENT_JSON_MAX);
    const said = quiet(() => {
      assert.deepEqual(T.readRows(d), { rows: [], torn: 0 }, `${kind}: the whole thread`);
      if (kind !== 'oversized') assert.deepEqual(T.readRows(d, { last: 5 }), { rows: [], torn: 0 }, `${kind}: its tail`);
      assert.deepEqual(T.readState(d), { schema: 1, sessions: {}, queue: [], held: null }, `${kind}: state.json`);
      assert.deepEqual(T.readAgentConfig(d), { workdirs: [] }, `${kind}: agent.json`);
    });
    assert.equal(said.out, '', `${kind}: nothing on stdout`);
    const lines = said.err.trim().split('\n');
    assert.equal(lines.length, 3, `${kind}: one line per refused file: ${said.err}`);
    for (const name of ['thread.jsonl', 'state.json', 'agent.json']) assert.ok(lines.some((l) => l.includes(path.join(d, name))), `${kind}: ${name} named`);
  }
});

// Fix round 1 (I1): a state.json refused for its size or type is never written over (its queued inputs and saved
// sessions would be lost): updateState refuses, naming the file, and leaves it as it was. Nor does it write a state past
// the cap, which every later read would refuse.
test('updateState never writes over a state.json it refused, nor writes one past STATE_MAX; the file is left as it was (I1)', () => {
  const root = tmp();
  // over the cap: byte for byte unchanged
  const big = path.join(root, 'big');
  fs.mkdirSync(big);
  const text = JSON.stringify({ schema: 1, sessions: { direct: { host: 'claude', id: 's' } }, queue: [{ row: 'r_1', text: 'x'.repeat(T.STATE_MAX) }], held: null });
  fs.writeFileSync(path.join(big, 'state.json'), text);
  let ran = false;
  quiet(() => assert.throws(() => T.updateState(big, () => { ran = true; }), (e) => e instanceof require('../lib/teams.js').Refusal && e.message.includes(path.join(big, 'state.json')) && /larger than/.test(e.message)));
  assert.equal(ran, false, 'nothing was changed');
  assert.equal(fs.readFileSync(path.join(big, 'state.json'), 'utf8'), text, 'byte for byte as it was');
  // a symlink: neither the link nor its target is written
  const linked = path.join(root, 'linked');
  fs.mkdirSync(linked);
  fs.writeFileSync(path.join(root, 'target.json'), '{"schema":1,"queue":[]}');
  fs.symlinkSync(path.join(root, 'target.json'), path.join(linked, 'state.json'));
  quiet(() => assert.throws(() => T.updateState(linked, () => {}), /is a symlink, so the runtime does not write over it/));
  assert.ok(fs.lstatSync(path.join(linked, 'state.json')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(root, 'target.json'), 'utf8'), '{"schema":1,"queue":[]}');
  // a change that would take it past the cap: refused, nothing written
  const full = path.join(root, 'full');
  T.updateState(full, (st) => { st.queue.push({ row: 'r_1', text: 'kept' }); });
  const before = fs.readFileSync(path.join(full, 'state.json'), 'utf8');
  assert.throws(() => T.updateState(full, (st) => { st.queue.push({ row: 'r_2', text: 'x'.repeat(T.STATE_MAX) }); }), /would pass \d+ bytes, so it was not written/);
  assert.equal(fs.readFileSync(path.join(full, 'state.json'), 'utf8'), before);
  // a corrupt one is still the default state, written over (as before)
  fs.writeFileSync(path.join(full, 'state.json'), '{nope');
  assert.deepEqual(T.updateState(full, (st) => { st.queue.push('a'); }).queue, ['a']);
});

// Fix round 1 (M4): a file replaced between the reader's lstat and its open (updateState's atomic rename, racing a
// lock-free reader) is opened again, not read as absent; one replaced on every try is refused.
test('a file replaced while it is opened is opened again; one replaced on every try is refused (M4)', () => {
  const d = tmp();
  const file = path.join(d, 'state.json');
  fs.writeFileSync(file, '{"v":1}');
  let n = 0;
  const swap = (times) => () => {
    if (n++ >= times) return;
    const next = path.join(d, `next-${n}.json`);
    fs.writeFileSync(next, `{"v":${n + 1}}`);
    fs.renameSync(next, file); // a new inode in the old name's place, as fsx.writeAtomic does
  };
  const once = quiet(() => assert.equal(T.readChecked(file, 1024, { beforeOpen: swap(1) }), '{"v":2}', 'the new file, read'));
  assert.equal(once.err, '', 'no refusal said');
  n = 0;
  const always = quiet(() => assert.equal(T.readChecked(file, 1024, { beforeOpen: swap(99) }), null));
  assert.match(always.err, /was replaced while it was opened, so it reads as absent/);
  assert.equal(n, 3, 'the first try and two more');
});
