'use strict';
/**
 * agent-threads.js — the files behind the Agents chat (spec 2026-11-29-agents-chat-design, D21, D24). The chat lives in
 * <vault>/persona/agents/<id>/ (threadDir; persona/groups/<id>/ for a group), the folder the agent may write:
 *
 *   thread.jsonl   the chat, one row per line, append-only
 *
 * What decides how a turn runs lives outside the vault, in <config home>/agenticos-agents/<id>/ (approvalDir, made 0700),
 * so no turn can rewrite it (agent-run.js pathsFor):
 *
 *   state.json     sessions, queue, held
 *   running.json   the one-turn lock: the runner's pid, its start time, the run id and the input it serves (no text);
 *                  one with no start time (ps could not tell it) holds for STALE_LOCK_MS only
 *   agent.json     workdirs the agent may write (D24)
 *   allow.json, cards/   the approval state, so an agent cannot answer its own card
 *
 * Every function takes the folder it works on. Readers skip a line that does not parse: an unparsable last line is an
 * append that was cut short.
 *
 * thread.jsonl, state.json and agent.json are read through openChecked (readRows, readState, readAgentConfig,
 * readChecked for agent-manage.js setWorkdirs, and readBackwards for agent-run.js's runs.jsonl): only a regular file
 * with one name (lstat, then fstat on the open file: not a symlink, a hard link, a FIFO or a device), no larger than its
 * cap (STATE_MAX for state.json, AGENT_JSON_MAX for agent.json, THREAD_MAX for a whole thread; a tail read has none: it
 * reads only the end). A file replaced between the lstat and the open (an atomic rename) is opened again, up to REOPENS
 * times. A file refused reads as absent, and one line on stderr names it (once per file and reason in a process; never
 * stdout, which a hook's caller reads); updateState instead refuses to write over a state.json it would refuse to read.
 * A Codex turn can rewrite its own chat folder, and a link there would hand the runtime any file the user can read.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const fsx = require('./fsx.js');
const teams = require('./teams.js');
const host = require('./host.js');

const PERSONA_ID = 'persona';
const ROW_KINDS = ['user', 'text', 'step', 'ask', 'asked', 'answer', 'card', 'decision', 'routine', 'team', 'run'];
const THREAD = 'thread.jsonl';
const BLOCK = 64 * 1024;
/** The most readState reads and updateState writes (state.json: its queue holds each waiting input's text), the most
 *  readAgentConfig reads (agent.json), and the most a whole-thread read reads. */
const STATE_MAX = 4 * 1024 * 1024;
const AGENT_JSON_MAX = 256 * 1024;
const THREAD_MAX = 32 * 1024 * 1024;
/** How many times openChecked opens a file again that was replaced between its lstat and its open (an atomic rename,
 *  updateState's, racing a lock-free reader) before it refuses it. */
const REOPENS = 2;
/** How long a lock with no recorded process start counts as alive, and how long a spawn marker (agent-run.js) or an
 *  unreadable lock is given before it is called stale. */
const STALE_LOCK_MS = 10000;

function checkId(id) {
  if (typeof id !== 'string' || !teams.AGENT_RE.test(id) || id === '.' || id === '..') throw new Error(`bad agent id: ${id}`);
  return id;
}

/** <vault>/persona/agents/<id>, or persona/groups/<id> for a group. Throws on a bad id. */
function threadDir(vault, id, { group = false } = {}) {
  return path.join(vault, 'persona', group ? 'groups' : 'agents', checkId(id));
}

/** The agent's approval folder, outside the vault. */
function approvalDir(id, env = process.env) {
  return path.join(host.aosConfigHome(env), 'agenticos-agents', checkId(id));
}

function newRowId() { return `r_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`; }

/** 'a+' that never follows a symlink where the OS has O_NOFOLLOW (macOS, Linux); appendRow's lstat covers the rest. */
const APPEND_NOFOLLOW = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);
const notAFile = (file) => new Error(`${file} is a symlink or not a regular file: the runtime never appends through it`);
const linked = (file) => new Error(`${file} is a hard link (another name for the same file): the runtime never appends through it`);

/** Append one row to the thread; a torn last line (no newline) is ended first. Returns the stamped row. Throws when
 *  thread.jsonl is a symlink, a hard link (more than one name) or not a regular file: a Codex turn can rewrite its own
 *  chat folder, and a thread swapped for a link would send the runtime's appends into any file the user can write
 *  (another agent's thread among them). */
function appendRow(dir, row) {
  if (!row || !ROW_KINDS.includes(row.kind)) throw new Error(`bad row kind: ${row && row.kind}`);
  const stamped = { ...row, schema: 1, id: row.id || newRowId(), ts: row.ts || new Date().toISOString() };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, THREAD);
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  if (st && !st.isFile()) throw notAFile(file);
  if (st && st.nlink !== 1) throw linked(file);
  let fd;
  try { fd = fs.openSync(file, APPEND_NOFOLLOW, 0o666); } catch (e) { throw e && e.code === 'ELOOP' ? notAFile(file) : e; }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) throw notAFile(file); // a FIFO or device put there after the lstat (a link fails the open)
    if (opened.nlink !== 1) throw linked(file); // a hard link made after the lstat
    const size = opened.size;
    let prefix = '';
    if (size > 0) {
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      if (b[0] !== 0x0a) prefix = '\n';
    }
    fs.writeSync(fd, prefix + JSON.stringify(stamped) + '\n');
  } finally { fs.closeSync(fd); }
  return stamped;
}

const parseLine = (l) => {
  try { const r = JSON.parse(l); return r && typeof r === 'object' ? r : null; } catch { return null; }
};

/** Read-only, never through a symlink (O_NOFOLLOW where the OS has it), never blocking on a FIFO swapped in after the lstat. */
const READ_CHECKED = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
/** The refusals already said in this process: one stderr line per file and reason. */
const refusedSaid = new Set();

/** Why a file's stats refuse it, or null. */
function statRefusal(st, max) {
  if (st.isSymbolicLink()) return 'is a symlink';
  if (!st.isFile()) return 'is not a regular file';
  if (st.nlink !== 1) return 'is a hard link (another name for the same file)';
  if (st.size > max) return `is larger than ${max} bytes`;
  return null;
}

/** null, after one stderr line saying why `file` reads as absent (once per file and reason). */
function refused(file, why) {
  const key = `${file}\0${why}`;
  if (!refusedSaid.has(key)) {
    refusedSaid.add(key);
    try { process.stderr.write(`agenticos: ${file} ${why}, so it reads as absent\n`); } catch { /* stderr is gone */ }
  }
  return null;
}

const REPLACED = 'was replaced while it was opened';

/** One lstat, open and fstat of `file`: { fd, size }, { why } (refused), or null (absent). `beforeOpen` runs between the
 *  lstat and the open (a test's replace). */
function openOnce(file, max, beforeOpen) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? null : { why: `cannot be read (${e.code || e.message})` }; }
  const why = statRefusal(st, max);
  if (why) return { why };
  if (beforeOpen) beforeOpen();
  let fd;
  try { fd = fs.openSync(file, READ_CHECKED); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return { why: e && e.code === 'ELOOP' ? 'is a symlink' : `cannot be read (${e.code || e.message})` };
  }
  let opened;
  try { opened = fs.fstatSync(fd); } catch (e) { fs.closeSync(fd); return { why: `cannot be read (${e.code || e.message})` }; }
  const swapped = statRefusal(opened, max) || (opened.ino !== st.ino || opened.dev !== st.dev ? REPLACED : null);
  if (swapped) { fs.closeSync(fd); return { why: swapped }; }
  return { fd, size: opened.size };
}

/** openOnce, again (REOPENS times at most) while the file was replaced between its lstat and its open: an atomic rename
 *  is no reason to read it as absent, and a symlink or hard link put there fails the stat checks on the next try. */
function openTried(file, max, beforeOpen) {
  let o = openOnce(file, max, beforeOpen);
  for (let n = 0; n < REOPENS && o && o.why === REPLACED; n++) o = openOnce(file, max, beforeOpen);
  return o;
}

/** See the module comment. → { fd, size } (the caller closes fd), or null: absent, or refused. `beforeOpen`: a test's. */
function openChecked(file, { max = Infinity, beforeOpen } = {}) {
  const o = openTried(file, max, beforeOpen);
  return o && o.why ? refused(file, o.why) : o;
}

/** The whole of `file` through openTried, at most `max` bytes (one that grew past it since the check is refused too):
 *  { text }, { why } (refused), or null (absent). Says nothing. */
function checkedText(file, max, { beforeOpen } = {}) {
  const o = openTried(file, max, beforeOpen);
  if (!o || o.why) return o;
  try {
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(BLOCK);
    for (;;) {
      const n = fs.readSync(o.fd, buf, 0, Math.min(BLOCK, max + 1 - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
      if (total > max) return { why: `is larger than ${max} bytes` };
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  } catch (e) { return { why: `cannot be read (${e.code || e.message})` }; } finally { fs.closeSync(o.fd); }
}

/** The whole of `file` as text through openChecked, at most `max` bytes, or null (absent, or refused: one stderr line). */
function readChecked(file, max, opts = {}) {
  const got = checkedText(file, max, opts);
  if (!got) return null;
  return got.why ? refused(file, got.why) : got.text;
}

/**
 * The JSONL `file` read backwards from its end, BLOCK bytes at a time, through openChecked: `onBlock(rows)` gets each
 * block's parsable rows (its complete lines; torn and foreign lines skipped), newest first, and returns false to stop
 * there. A line that crosses a block's start is completed by the next block; the file's first line once its start is
 * reached; a stop leaves the partial one unread. `read` is fs.readSync's shape (a test counts the bytes read).
 */
function readBackwards(file, onBlock, { read = fs.readSync } = {}) {
  const o = openChecked(file);
  if (!o) return;
  try {
    let pos = o.size;
    let carry = Buffer.alloc(0); // the start of the line that crosses the last block read's start
    while (pos > 0) {
      const len = Math.min(BLOCK, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = read(o.fd, buf, got, len - got, pos + got);
        if (!(n > 0)) break;
        got += n;
      }
      if (got < len) return; // cut short since it was opened: what was read is all there is
      const data = carry.length ? Buffer.concat([buf, carry]) : buf;
      const rows = [];
      let end = data.length;
      for (let i = data.length - 1; i >= 0; i--) {
        if (data[i] !== 0x0a) continue;
        const r = parseLine(data.subarray(i + 1, end).toString('utf8'));
        if (r) rows.push(r);
        end = i;
      }
      carry = Buffer.from(data.subarray(0, end));
      if (pos === 0 && carry.length) { const r = parseLine(carry.toString('utf8')); if (r) rows.push(r); }
      if (onBlock(rows) === false) return;
    }
  } finally { fs.closeSync(o.fd); }
}

/** The thread's rows (the last `last` parsable rows when given; torn lines are skipped, not counted) and how many
 *  lines did not parse. A thread openChecked refuses reads as empty; a whole read stops at THREAD_MAX. */
function readRows(dir, { last } = {}) {
  const file = path.join(dir, THREAD);
  let lines;
  if (!last) {
    const text = readChecked(file, THREAD_MAX);
    if (text === null) return { rows: [], torn: 0 };
    lines = text.split('\n');
  } else {
    const o = openChecked(file);
    if (!o) return { rows: [], torn: 0 };
    try {
      // read blocks backwards until there are more than `last` parsable lines (the first piece may be partial)
      let pos = o.size;
      const chunks = [];
      let newlines = 0;
      while (pos > 0) {
        const len = Math.min(BLOCK, pos);
        pos -= len;
        const buf = Buffer.alloc(len);
        fs.readSync(o.fd, buf, 0, len, pos);
        for (let i = 0; i < len; i++) if (buf[i] === 0x0a) newlines++;
        chunks.unshift(buf);
        if (newlines <= last) continue;
        // enough lines to look at: stop once `last` of the complete ones parse
        const complete = Buffer.concat(chunks).toString('utf8').split('\n').slice(1).filter((l) => l.trim());
        let good = 0;
        for (let i = complete.length - 1; i >= 0 && good < last; i--) if (parseLine(complete[i])) good++;
        if (good >= last) break;
      }
      lines = Buffer.concat(chunks).toString('utf8').split('\n');
      if (pos > 0) lines.shift(); // starts mid-line
    } finally { fs.closeSync(o.fd); }
  }
  lines = lines.filter((l) => l.trim());
  let rows = [];
  let torn = 0;
  for (const l of lines) {
    const r = parseLine(l);
    if (r) rows.push(r); else torn++;
  }
  if (last) rows = rows.slice(-last);
  return { rows, torn };
}

const defaultState = () => ({ schema: 1, sessions: {}, queue: [], held: null });
const stateFile = (dir) => path.join(dir, 'state.json');
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** state.json, or the default state when it is missing, corrupt or refused (openChecked, STATE_MAX); each known field has
 *  its type (a hand edit or an older writer cannot hand the worker a null queue or an array of sessions). */
function readState(dir) {
  return stateOf(readChecked(stateFile(dir), STATE_MAX));
}

/** The state state.json's text holds (null: none), each known field typed, else the default. */
function stateOf(text) {
  let s = null;
  try { s = JSON.parse(text); } catch { /* missing or corrupt */ }
  if (!plainObject(s)) return defaultState();
  return {
    ...defaultState(), ...s,
    sessions: plainObject(s.sessions) ? s.sessions : {},
    queue: Array.isArray(s.queue) ? s.queue : [],
    held: plainObject(s.held) ? s.held : null,
  };
}

/** Read, change (fn mutates or returns a new state) and write state.json under its lock. Returns the written state. A
 *  state.json openChecked refuses (a link, not a regular file, over STATE_MAX) is never written over: teams.js Refusal,
 *  the file as it was. Nor is a state written that would pass STATE_MAX (a reader would refuse it): Refusal, nothing
 *  written. A corrupt one is the default state, as readState reads it. */
function updateState(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = stateFile(dir);
  return teams.withLock(file, () => {
    const got = checkedText(file, STATE_MAX);
    if (got && got.why) throw new teams.Refusal(`${file} ${got.why}, so the runtime does not write over it: move it aside (the agent's queue and sessions start afresh) or put it back as it was`);
    const cur = stateOf(got ? got.text : null);
    const out = fn(cur);
    const next = out === undefined ? cur : out;
    const text = JSON.stringify(next, null, 2) + '\n';
    if (Buffer.byteLength(text) > STATE_MAX) throw new teams.Refusal(`${file} would pass ${STATE_MAX} bytes, so it was not written: too much is queued for this agent`);
    fsx.writeAtomic(file, text);
    return next;
  });
}

/** agent.json's workdirs (strings only); missing, corrupt or refused (openChecked, AGENT_JSON_MAX) reads as none. */
function readAgentConfig(dir) {
  try {
    const c = JSON.parse(readChecked(path.join(dir, 'agent.json'), AGENT_JSON_MAX));
    const w = c && Array.isArray(c.workdirs) ? c.workdirs.filter((x) => typeof x === 'string') : [];
    return { workdirs: w };
  } catch { return { workdirs: [] }; }
}

const lockFile = (dir) => path.join(dir, 'running.json');

/** Take the one-turn lock: false when a lock file exists, alive or not (reaping a dead one is releaseLock's caller's job).
 *  The record is written to a temp file and linked into place, so running.json is never seen empty. */
function takeLock(dir, info = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rec = { ...info, pid: process.pid, start: teams.processStart(process.pid), startedAt: new Date().toISOString() };
  const tmp = path.join(dir, `running.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(rec), { flag: 'wx' });
    try { fs.linkSync(tmp, lockFile(dir)); } catch (e) { if (e && e.code === 'EEXIST') return false; throw e; }
    return true;
  } finally { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
}

function unreadable(dir) {
  let mtimeMs = null;
  try { mtimeMs = fs.statSync(lockFile(dir)).mtimeMs; } catch { /* gone since */ }
  return { alive: false, unreadable: true, mtimeMs };
}

/** Whether `pid` is still the process that recorded `start` (ms; null when it recorded none): alive, and, when both
 *  starts are known, ps gives the same one within 2 s (a reused pid is not). The one-turn lock and duty-guard's snapshot
 *  owners are judged by it. */
function processAlive(pid, start) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (!e || e.code !== 'EPERM') return false; }
  if (!Number.isFinite(start)) return true;
  const now = teams.processStart(pid);
  return now === null || Math.abs(now - start) <= 2000;
}

/** The lock record plus `alive`, or null when there is no lock. A record with a process start is alive while that pid
 *  is (and ps, when it can tell, gives the same start); one without is alive only while its pid is and for STALE_LOCK_MS
 *  after it was written (a forged or foreign lock naming a live pid would otherwise hold the queue forever). */
function lockInfo(dir) {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(lockFile(dir), 'utf8')); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return unreadable(dir); // present but empty or unparsable: not provably dead, so a reaper should allow a grace period
  }
  if (!rec || typeof rec !== 'object') return unreadable(dir);
  let alive = processAlive(rec.pid, Number.isFinite(rec.start) ? rec.start : null);
  if (alive && !Number.isFinite(rec.start)) {
    let age = -1;
    try { age = Date.now() - Math.floor(fs.statSync(lockFile(dir)).mtimeMs); } catch { /* gone since */ }
    alive = age >= 0 && age < STALE_LOCK_MS; // a time in the future (the clock went back) is stale too
  }
  return { ...rec, alive };
}

/** Release the lock. With `run`, only that run's (a worker never drops a lock another turn took since); without it,
 *  whatever is there (the reaper, which has just found it dead). → whether a lock file was removed. */
function releaseLock(dir, { run } = {}) {
  if (run !== undefined && run !== null) {
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(lockFile(dir), 'utf8')); } catch { return false; }
    if (!rec || rec.run !== run) return false;
  }
  try { fs.unlinkSync(lockFile(dir)); return true; } catch { return false; }
}

module.exports = {
  PERSONA_ID, ROW_KINDS, STALE_LOCK_MS, STATE_MAX, AGENT_JSON_MAX, THREAD_MAX, threadDir, approvalDir, appendRow, readRows,
  readBackwards, readState, updateState, readAgentConfig, takeLock, lockInfo, releaseLock, processAlive, openChecked, readChecked,
};
