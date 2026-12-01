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
