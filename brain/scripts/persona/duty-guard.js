#!/usr/bin/env node
'use strict';
/**
 * duty-guard.js — what a duty may write, and a check that it wrote nothing else it could reach
 * (docs/design/specs/2026-09-23-duty-write-scope-design.md). run-duty.sh calls it around every duty, on both hosts.
 *
 *   node duty-guard.js scope --host claude [--duty <slug>] [--tools <list>] [--writes <list>]
 *        two lines: the --allowedTools value (D1: bare Write/Edit and every Edit(…)/Write(…) rule dropped, one absolute
 *        Edit(//…) rule per write-scope entry added; D2: git log/diff/show and unrestricted Bash dropped) and the
 *        --disallowedTools value (the guarded and executable areas, git's --output). Relative Edit rules are not used:
 *        they did not match through a symlinked vault path in a live probe, so each rule names both the vault path as
 *        configured and its realpath.
 *   node duty-guard.js scope --host codex [--duty <slug>] [--writes <list>] [--dry-run]
 *        one directory per line for `codex exec --add-dir` (D4): every write-scope directory outside persona/ (the run's
 *        -C root), created when missing (not on --dry-run). A file entry grants its folder: Codex roots are directories.
 *        A built-in file entry whose folder is refused (MEMORY.md: its folder is the vault) is left out without a
 *        refusal line; `check` backfills its index lines instead.
 *   node duty-guard.js snapshot <slug> --owner <pid> [--run <id>]
 *        copies the guarded persona files (D6) to <config home>/agenticos-duty-guard/<slug>@<run>/ (<slug>/ with no
 *        --run; D7: outside every duty's reach — Codex's sandbox can write $TMPDIR, neither host's duty can write the
 *        config home). Exit 0, or 1. Each run has its own folder (run-duty.sh passes --run "$$"), so two runs of one duty
 *        that overlap never share or delete each other's snapshot; a folder another live run's snapshot holds (its owner
 *        is not this one) is refused (exit 1), never taken over.
 *        The manifest names its owner, the run that took it ({ pid, start }: its process start, as the one-turn lock
 *        records one; for the CLI the pid --owner names, run-duty.sh's own, or agent-run.js's worker for a Codex turn),
 *        and a sequence number one past every live snapshot's. An owner whose process start ps cannot read takes none
 *        (exit 1): its snapshot would look dead while its run lives. Runs overlap (duties, and every Codex agent turn),
 *        so a snapshot inherits the baseline of the live snapshots of the vault taken before it (by sequence): a path one
 *        of them recorded otherwise than the disk now has (one read of it, which is also what is recorded otherwise) is
 *        recorded as the oldest such one recorded it (its copy, or absent; never beneath a parent already recorded, and
 *        never through a link in the snapshot folder), and the ledger as the oldest one's check would leave it (its copy
 *        plus the `filed` lines appended since while its bytes are still a prefix, else its copy). So no check puts back
 *        a change a run made before a later snapshot, after another check undid it.
 *        The manifest also records its run's longest possible life (`lifeMs`: a duty's PERSONA_TIMEOUT, default 1800 s,
 *        plus LIFE_GRACE_MS; a Codex chat turn's, agent-run.js AGENT_TURN_LIFE_MS).
 *        Every snapshot of the vault is settled first: one whose owner is gone, and whose host is gone too when it
 *        recorded one (a Codex turn's, hostStarted: a host can outlive its worker), is dead and never inherited from. A
 *        dead one taken within its run's life is checked as its run's own check would have been, its flag saying a run
 *        died (a change made since may be among what it restores); one that names no owner (written before owners were:
 *        `aos upgrade` meets it) or is older than its run's life cannot tell its run's writes from the user's own made
 *        since, so it restores nothing: it is quarantined with a notice that lists what differs from it (gone quietly
 *        when nothing does; agents-chat final review F5). One whose stored copies or ledger are missing, unreadable or
 *        not what its manifest records (each copy and its entry come from one read, so only damage in the config home
 *        does that) is quarantined (moved to <config home>/agenticos-duty-guard-quarantine/, a notice posted) and its
 *        paths are taken from disk.
 *   node duty-guard.js check <slug> [--run <id>] [--keep <dir>]
 *        after the duty, on its run's own folder (the --run its snapshot named): every added, changed or removed guarded
 *        file is restored and the duty's version kept under
 *        <dir>/guard-<slug>-<stamp>/ (default <vault>/persona/journal/logs); ledger.jsonl keeps the lines it had plus
 *        appended `filed` events only. A restore adds a flag under `## Flags` in STATE.md and one OS notification.
 *        On a clean check for a duty whose built-in writes hold brain/memory/feedback/, every feedback memory changed
 *        since the snapshot and not linked from MEMORY.md gets its `## Feedback` line (`indexed`, or `indexError`, in
 *        the JSON; spec 2026-09-28-reflect-memory-writes-design D3/D4).
 *        Prints one JSON line; exit 0 clean, 4 restored, 5 no snapshot.
 *
 * Every snapshot and check holds the guard folder's lock (<config home>/agenticos-duty-guard.lock), and so does accept():
 * a write the user makes while duties run (agents-chat: `aos agent new` writes an agent file and seats it in a TEAM.md, an
 * approved instructions card rewrites an agent file) settles the snapshots as a snapshot does, runs under the lock and is
 * recorded in every live snapshot of the vault, so no check restores it as if a duty had written it; a ledger line it
 * appends is recorded too. A path a running duty has already changed (for the ledger: anything but `filed` lines
 * appended) refuses the whole write instead, so the user's write never builds on, or keeps, a duty's change.
 * checkLeftover() is agent-run.js's reaper: a dead worker's own snapshot, checked when its owner and host are gone (or
 * quarantined, as settle does, when it names no owner or is older than its run's life).
 *
 * The write scope (D5) is DEFAULT_WRITES, the duty's DUTY_WRITES (--duty) and a routine's `writes:` entries
 * (PERSONA_WRITES). An entry that is the vault, holds or sits in a guarded or executable area, or has a dot-segment is
 * refused on stderr and left out.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA = 1;
const EXIT_RESTORED = 4;
const EXIT_NO_SNAPSHOT = 5;
/** Vault-relative; a trailing / marks a folder. The built-in duties' writes, so an un-reseeded vault keeps working.
 *  Not the playbook: it is the Chief of Staff's own routing, an instruction, so a duty proposes a change to it
 *  (spec 2026-10-24-persona-learning-loop-design D2) and lib/write-areas.js guards it. */
const DEFAULT_WRITES = ['persona/journal/', 'persona/STATE.md', 'persona/proposals/', 'brain/reflections/', 'brain/_index/sitrep.md'];
/** The feedback-memory folder; a duty with it among its built-in writes gets each new memory indexed by `check`. */
const FEEDBACK_DIR = 'brain/memory/feedback/';
/** Per-duty built-in writes on top of DEFAULT_WRITES (spec 2026-09-28-reflect-memory-writes-design D1/D2): in the
 *  runtime, not the routine files, because brain/routines/ is seeded once and an upgrade never rewrites it. Empty since
 *  spec 2026-10-24-persona-learning-loop-design D2: a feedback rule is an instruction, so the reflect duties propose one
 *  instead of writing it. The duty that writes observations (the user model, D6) registers its entries here. */
const DUTY_WRITES = {};
/** D6: what decides what runs and what is trusted (GUARDED; the ledger, LEDGER, is guarded separately: append-only,
 *  `filed` only), and what no duty writes on top of it (EXECUTABLE: code, schedules, other projects). They and the
 *  refusal rule live in lib/write-areas.js, which the routine editors check a duty's `writes` against before it runs. */
const { GUARDED, LEDGER, EXECUTABLE, fold, refusal, instructionKind, normEntry: norm, dutyWritesRefusal, HOST_INSTRUCTION_FILES } = require('../lib/write-areas.js');
/** The vault's own dot-folders (git, Obsidian, each host's project settings) — never the user's config dir. */
const DENY_DOT_DIRS = ['.git/', '.obsidian/', '.claude/', '.codex/', '.agents/'];
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const GIT_WRITE_OUT = 'Bash(git *--output*)';
const DROP_BASH = /^Bash\((git (log|diff|show)\b.*|\*|:\*)\)$/;
/** A run's longest possible life beyond its own timeout: run-duty.sh's watchdog kill and the check after it. */
const LIFE_GRACE_MS = 5 * 60 * 1000;
/** run-duty.sh's PERSONA_TIMEOUT default (1800 s), plus the grace: a duty snapshot's life when nothing says otherwise. */
const DUTY_LIFE_MS = 1800 * 1000 + LIFE_GRACE_MS;

// ── scope ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Splits an allowedTools list on commas outside parentheses; a rule keeps its inner spaces (Bash(node <path>:*)). */
function splitTools(list) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of String(list || '')) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function toolName(rule) { const i = rule.indexOf('('); return i === -1 ? rule : rule.slice(0, i); }


/** The daily-note folder for `now`, vault-relative, or null when the layout puts notes at the vault root. */
function dailyNoteDir(vault, now = new Date()) {
  const { dailyNoteLayoutFor, formatLayout } = require('../lib/paths.js');
  const rel = path.posix.dirname(formatLayout(dailyNoteLayoutFor(vault), now).replace(/\\/g, '/'));
  return rel === '.' ? null : `${rel}/`;
}

/** A duty's built-in writes (DUTY_WRITES), or none; own keys only, so a slug like `constructor` gets none. */
function dutyWrites(duty) { return Object.prototype.hasOwnProperty.call(DUTY_WRITES, duty) ? DUTY_WRITES[duty] : []; }

/** D5: DEFAULT_WRITES + today's daily-note folder + the duty's DUTY_WRITES + `writes`, each checked; returns
 *  { entries: [{rel, dir, builtIn}], refused }. `builtIn` marks every entry that is not the routine's own. */
function writeScope({ vault, writes = '', duty = '', now = new Date() } = {}) {
  const raw = [...DEFAULT_WRITES];
  const daily = dailyNoteDir(vault, now);
  if (daily) raw.push(daily);
  raw.push(...dutyWrites(duty));
  const builtIns = raw.length;
  for (const w of String(writes || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const isDir = w.endsWith('/') || (() => { try { return fs.statSync(path.join(vault, w)).isDirectory(); } catch { return false; } })();
    raw.push(isDir && !w.endsWith('/') ? `${w}/` : w);
  }
  const entries = [], refused = [], seen = new Set();
  raw.forEach((r, i) => {
    const e = { ...norm(r), builtIn: i < builtIns };
    const why = dutyWritesRefusal(r);
    if (why) { refused.push({ entry: r, why }); return; }
    const key = `${e.rel}${e.dir ? '/' : ''}`;
    if (!seen.has(key)) { seen.add(key); entries.push(e); }
  });
  return { entries, refused };
}

/** The vault as configured and its realpath (deduplicated): Claude matches a rule against the path the model wrote. */
function vaultForms(vault) {
  const abs = path.resolve(vault);
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { /* not there: the configured form is all there is */ }
  return real === abs ? [abs] : [abs, real];
}

function editRule(abs, rel, dir) { return `Edit(/${abs}/${rel}${dir ? '/**' : ''})`; }

/** D1 + D2: { allowed, denied } for a Claude duty. */
function claudeTools({ vault, tools = '', writes = '', duty = '', now = new Date() } = {}) {
  const { entries, refused } = writeScope({ vault, writes, duty, now });
  const kept = splitTools(tools).filter((r) => !WRITE_TOOLS.has(toolName(r)) && r !== 'Bash' && !DROP_BASH.test(r));
  const forms = vaultForms(vault);
  const allowed = [...kept];
  for (const abs of forms) for (const e of entries) allowed.push(editRule(abs, e.rel, e.dir));
  const denied = [GIT_WRITE_OUT];
  for (const abs of forms) {
    for (const g of [...GUARDED, LEDGER, ...EXECUTABLE, ...DENY_DOT_DIRS]) {
      const e = norm(g);
      denied.push(editRule(abs, e.rel, e.dir));
    }
  }
  return { allowed: allowed.join(','), denied: denied.join(','), refused };
}

/** D4: absolute folders for `codex exec --add-dir`, outside persona/ (the -C root); created when missing. A built-in
 *  file whose folder is refused (MEMORY.md) is left out quietly: `check` backfills it (reflect-memory-writes D3). */
function codexDirs({ vault, writes = '', duty = '', now = new Date(), mkdir = true } = {}) {
  const { entries, refused } = writeScope({ vault, writes, duty, now });
  const dirs = [];
  for (const e of entries) {
    const rel = e.dir ? e.rel : path.posix.dirname(e.rel);
    if (rel === 'persona' || rel.startsWith('persona/')) continue;
    const why = refusal(rel);
    if (why && e.builtIn && !e.dir) continue;
    if (why) { refused.push({ entry: `${rel}/ (folder of ${e.rel})`, why }); continue; }
    const abs = path.join(path.resolve(vault), ...rel.split('/'));
    if (dirs.includes(abs)) continue;
    if (mkdir) fs.mkdirSync(abs, { recursive: true });
    dirs.push(abs);
  }
  return { dirs, refused };
}

// ── snapshot / check ────────────────────────────────────────────────────────────────────────────────────────────────

/** The folder holding agenticos.json (AOS_CONFIG, else the config dir lib/host.js names) — the same on both hosts. */
function configHome(env = process.env) { return require('../lib/host.js').aosConfigHome(env); }
/** A run's snapshot folder: <home>/agenticos-duty-guard/<slug>@<run>, or <slug> when no run is named (agent-run.js's
 *  agents-chat-<id>: one turn per agent at a time, under its one-turn lock). */
function guardDir(slug, home = configHome(), run = null) { return path.join(home, 'agenticos-duty-guard', run ? `${slug}@${run}` : slug); }

function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

/** Every guarded file under `vault` → { rel: 'sha256:<hex>' | 'link:<target>' }. lstat: a symlink is recorded, not followed. */
function listGuarded(vault) {
  const out = {};
  const visit = (rel) => {
    const abs = path.join(vault, ...rel.split('/'));
    let st;
    try { st = fs.lstatSync(abs); } catch { return; }
    if (st.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(abs)}`;
    else if (st.isDirectory()) for (const n of fs.readdirSync(abs).sort()) visit(`${rel}/${n}`);
    else if (st.isFile()) out[rel] = `sha256:${sha(fs.readFileSync(abs))}`;
  };
  for (const g of [...GUARDED, 'CLAUDE.md', 'AGENTS.md', 'AGENTICOS.md']) visit(g.replace(/\/$/, ''));
  // Dynamic instruction paths cannot be represented as a single guarded folder: feedback drafts,
  // team boards and each agent's state must stay writable. Enumerate just the instruction files.
  const list = (rel) => {
    try { return fs.readdirSync(path.join(vault, ...rel.split('/'))).sort(); } catch { return []; }
  };
  for (const name of list('brain/memory/feedback')) {
    const rel = `brain/memory/feedback/${name}`;
    if (instructionKind(rel)) visit(rel);
  }
  for (const team of list('persona/teams')) {
    const dir = `persona/teams/${team}`;
    try { if (fs.lstatSync(path.join(vault, dir)).isSymbolicLink()) { visit(dir); continue; } } catch { continue; }
    visit(`${dir}/TEAM.md`);
  }
  // A group chat's roster decides who its messages wake (agents-chat §4.6): only `aos agent group` writes it, as the user.
  for (const group of list('persona/groups')) {
    const dir = `persona/groups/${group}`;
    try { if (fs.lstatSync(path.join(vault, dir)).isSymbolicLink()) { visit(dir); continue; } } catch { continue; }
    visit(`${dir}/GROUP.md`);
  }
  // Codex reads an AGENTS.md or AGENTS.override.md in each folder from the vault down to its cwd, and an agent's chat folder
  // is its Codex turns' cwd: so persona/'s, persona/agents/'s and each chat folder's feed every Codex agent turn (R7, fix
  // round 1 I1); a CLAUDE.md or CLAUDE.local.md there would feed a later Claude session that reads the folder (round 2).
  // Standing instructions only the user may leave (HOST_INSTRUCTION_FILES; a Claude turn's deny list keeps them out of
  // the chat folder). The chat folder's other files are the agent's own.
  for (const name of HOST_INSTRUCTION_FILES) { visit(`persona/${name}`); visit(`persona/agents/${name}`); }
  for (const agent of list('persona/agents')) {
    const dir = `persona/agents/${agent}`;
    try { if (fs.lstatSync(path.join(vault, dir)).isSymbolicLink()) { visit(dir); continue; } } catch { continue; }
    for (const name of HOST_INSTRUCTION_FILES) visit(`${dir}/${name}`);
  }
  for (const agent of list('persona')) {
    if (['teams', 'duties', 'routines', 'flag-closer', 'journal', 'proposals'].includes(agent)) continue;
    const agentDir = `persona/${agent}`;
    try { if (fs.lstatSync(path.join(vault, agentDir)).isSymbolicLink()) { visit(agentDir); continue; } } catch { continue; }
    for (const name of ['IDENTITY.md', 'PLAYBOOK.md', 'duties', 'routines', 'skills']) {
      const rel = `persona/${agent}/${name}`;
      if (instructionKind(rel)) visit(rel);
    }
  }
  return out;
}

function copyEntry(fromRoot, toRoot, rel) {
  const src = path.join(fromRoot, ...rel.split('/'));
  const dst = path.join(toRoot, ...rel.split('/'));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
  else fs.copyFileSync(src, dst);
}

/** One read of `rel` under `root`, which is both what a caller compares and what it stores: { entry, link } for a
 *  symlink, { entry, bytes, mode } for a file (entry: 'sha256:' of exactly those bytes), null when there is neither (absent,
 *  gone since, or a folder). */
function readEntry(root, rel) {
  const abs = path.join(root, ...rel.split('/'));
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) { const link = fs.readlinkSync(abs); return { entry: `link:${link}`, link }; }
    if (!st.isFile()) return null;
    const bytes = fs.readFileSync(abs);
    return { entry: `sha256:${sha(bytes)}`, bytes, mode: st.mode & 0o777 };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; // ENOTDIR: a folder on the way is a file now
    throw e;
  }
}

/** copyInto with the source already read (readEntry's `got`). */
function storeEntry(toRoot, rel, got) {
  const parts = rel.split('/');
  fs.mkdirSync(toRoot, { recursive: true });
  let dir = toRoot;
  for (const p of parts.slice(0, -1)) {
    dir = path.join(dir, p);
    let st = null;
    try { st = fs.lstatSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!st) fs.mkdirSync(dir);
    else if (!st.isDirectory()) throw new Error(`refused to copy ${rel} into the snapshot through ${path.relative(toRoot, dir)}, which is not a folder`);
  }
  const dst = path.join(dir, parts[parts.length - 1]);
  if (got.link !== undefined) { fs.symlinkSync(got.link, dst); return got.entry; }
  const fd = fs.openSync(dst, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), got.mode);
  try { fs.writeFileSync(fd, got.bytes); } finally { fs.closeSync(fd); }
  return got.entry;
}

/** copyEntry into a snapshot folder (`toRoot`), never following a link there: a parent that is not a real folder is
 *  refused, a file is created anew with O_NOFOLLOW (its mode kept), and a link is made as a link. The source is read once,
 *  and what was written is what the caller records: → 'sha256:<hex>' of the bytes stored, or 'link:<target>'. */
function copyInto(fromRoot, toRoot, rel) {
  const got = readEntry(fromRoot, rel);
  if (!got) throw Object.assign(new Error(`ENOENT: ${rel} is not in ${fromRoot}`), { code: 'ENOENT' });
  return storeEntry(toRoot, rel, got);
}

/** User-owned instruction roots, only when the installed config identifies this vault. */
function hostInstructionRoots(vault, env = process.env) {
  let cfg;
  try {
    const file = env.AOS_CONFIG || path.join(require('../lib/host.js').claudeConfigDir(env), 'agenticos.json');
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const configured = path.resolve(cfg.vault);
    const attached = path.resolve(vault);
    if (configured !== attached && fs.realpathSync(configured) !== fs.realpathSync(attached)) return [];
  } catch { return []; }
  const skills = require('../lib/skills.js').roots({ userCfg: cfg, env, home: env.HOME || require('os').homedir() });
  const agents = require('../lib/agents.js').roots({ userCfg: cfg, env });
  return [
    { id: 'claude-skills', dir: skills.claudeSkills, kind: 'skills' },
    { id: 'codex-skills', dir: skills.codexSkills, kind: 'skills' },
    { id: 'claude-agents', dir: agents.claudeAgents, kind: 'agents' },
    { id: 'codex-agents', dir: agents.codexAgents, kind: 'agents' },
  ];
}

/** Only instruction documents: user skills' SKILL.md and host agent definitions. Never follow a symlink folder. */
function listHostInstructions(root, kind) {
  const out = {};
  const walk = (rel, depth) => {
    const abs = path.join(root, rel);
    let names;
    try { names = fs.readdirSync(abs).sort(); } catch { return; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const next = rel ? `${rel}/${name}` : name;
      const file = path.join(root, next);
      let st;
      try { st = fs.lstatSync(file); } catch { continue; }
      if (kind === 'skills' && st.isDirectory() && depth < 4) { walk(next, depth + 1); continue; }
      const target = kind === 'skills' ? name === 'SKILL.md' : depth === 0 && /\.(md|toml)$/.test(name);
      if (!target || !(st.isFile() || st.isSymbolicLink())) continue;
      out[next] = st.isSymbolicLink() ? `link:${fs.readlinkSync(file)}` : `sha256:${sha(fs.readFileSync(file))}`;
    }
  };
  walk('', 0);
  return out;
}

/** Roots resolve once, at snapshot time (a changed root alias is an error, never followed during restore); each root's
 *  instruction files are recorded through inherit() from the older live snapshots that watch the same root (`older`,
 *  oldest first). */
function snapshotHostRoots(roots, dir, older = []) {
  const specs = [], files = {};
  for (const root of roots) {
    if (!/^(claude|codex)-(skills|agents)$/.test(root.id) || !['skills', 'agents'].includes(root.kind)) throw new Error('invalid host instruction root');
    const alias = path.resolve(root.dir);
    let real;
    try { real = fs.realpathSync(alias); } catch { real = alias; }
    const spec = { id: root.id, alias, real, kind: root.kind };
    specs.push(spec);
    const prefix = `${root.id}/`;
    const olders = older.filter((o) => (o.manifest.hostRoots || []).some((x) => x.id === root.id && x.real === real)).map((o) => ({
      rec: Object.fromEntries(Object.entries(o.manifest.hostFiles || {}).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])),
      from: path.join(o.dir, 'host-files', root.id),
    }));
    const rec = inherit(listHostInstructions(real, root.kind), olders, real, path.join(dir, 'host-files', root.id));
    for (const [rel, hash] of Object.entries(rec)) files[`${prefix}${rel}`] = hash;
  }
  return { roots: specs, files };
}

function checkHostRoots(manifest, snapDir, keepDir) {
  const restored = [];
  const before = manifest.hostFiles || {};
  for (const spec of manifest.hostRoots || []) {
    let actual;
    try { actual = fs.realpathSync(spec.alias); } catch { actual = spec.alias; }
    if (actual !== spec.real) throw new Error(`host instruction root changed: ${spec.id}`);
    const prefix = `${spec.id}/`;
    const current = listHostInstructions(spec.real, spec.kind);
    const after = Object.fromEntries(Object.entries(current).map(([rel, hash]) => [`${prefix}${rel}`, hash]));
    for (const key of Object.keys(after).sort()) {
      if (before[key] === after[key]) continue;
      moveAside(spec.real, path.join(keepDir, 'host', spec.id), key.slice(prefix.length));
      restored.push({ path: `host/${key}`, change: key in before ? 'changed' : 'added' });
    }
    for (const key of Object.keys(before).filter((k) => k.startsWith(prefix)).sort()) {
      if (after[key] === before[key]) continue;
      const rel = key.slice(prefix.length);
      const dst = path.join(spec.real, rel);
      let parent = path.posix.dirname(rel);
      while (parent && parent !== '.') {
        const abs = path.join(spec.real, parent);
        try { if (!fs.lstatSync(abs).isDirectory()) { moveAside(spec.real, path.join(keepDir, 'host', spec.id), parent); break; } } catch { /* created by copyEntry */ }
        parent = path.posix.dirname(parent);
      }
      fs.rmSync(dst, { recursive: true, force: true });
      copyEntry(path.join(snapDir, 'host-files', spec.id), spec.real, rel);
      if (!(key in after)) restored.push({ path: `host/${key}`, change: 'removed' });
    }
  }
  return restored;
}

/** The guard folders this process holds the lock of: accept() inside accept() (aos agent new seats its agent through
 *  teams.js, whose TEAM.md writes accept() too) runs on the lock already held instead of waiting on itself. */
const heldGuards = new Set();

/** Run fn holding the lock of the guard folder `root` (agenticos-duty-guard: every slug's snapshot lives in it). */
function withGuardLock(root, fn) {
  const key = path.resolve(root);
  if (heldGuards.has(key)) return fn();
  return require('../lib/fsx.js').withLockSync(root, () => {
    heldGuards.add(key);
    try { return fn(); } finally { heldGuards.delete(key); }
  }, { timeoutMs: 15000, staleMs: 120000 });
}

/** This process as a snapshot's owner: its pid and its start as ps tells it (the one-turn lock's pair). */
function selfOwner(pid = process.pid) { return { pid, start: require('../lib/teams.js').processStart(pid) }; }

/** `owner` is the run the snapshot belongs to (default: this process); `lifeMs` its run's longest possible life (default a
 *  duty's, DUTY_LIFE_MS); `notify` reaches the checks of dead snapshots and the notice of a quarantined one. */
function snapshot({ vault, slug, dir = guardDir(slug), now = new Date(), hostRoots = [], owner = selfOwner(), lifeMs = DUTY_LIFE_MS, notify } = {}) {
  return withGuardLock(path.dirname(dir), () => takeSnapshot({ vault, slug, dir, now, hostRoots, owner, lifeMs, notify }));
}

/**
 * A new snapshot's record of one scope: each path (a key of the listing `disk`, or of an older's record) read once from
 * `diskRoot` now, and that read is what is compared and recorded: as it is, unless a live snapshot taken before this one
 * recorded it otherwise; then as the oldest such one did (its stored copy, or absent). So a change landing after the
 * listing is still compared with the olders, and the copy and its entry always agree. Each entry is stored into `toRoot`
 * (never through a link there), and none beneath a path already recorded (olders that disagree could give a link for a
 * folder and a file in it). olders: [{ rec, from }] oldest first, `from` the folder holding that snapshot's copies.
 * → the record.
 */
function inherit(disk, olders, diskRoot, toRoot) {
  const out = {};
  const keys = new Set([...Object.keys(disk), ...olders.flatMap((o) => Object.keys(o.rec))]);
  const under = (rel) => rel.split('/').slice(0, -1).some((_, i, parts) => parts.slice(0, i + 1).join('/') in out);
  for (const rel of [...keys].sort()) {
    if (under(rel)) continue;
    const now = readEntry(diskRoot, rel); // decides and is recorded: never the listing's hash, an earlier read
    const o = olders.find((x) => x.rec[rel] !== (now ? now.entry : undefined));
    if (o) { if (o.rec[rel]) out[rel] = copyInto(o.from, toRoot, rel); } else if (now) out[rel] = storeEntry(toRoot, rel, now);
  }
  return out;
}

/** Whether two owners ({ pid, start }) are one process: the same pid, and starts within 2 s (processAlive's rule). */
function sameOwner(a, b) {
  return !!a && !!b && a.pid === b.pid && Number.isFinite(a.start) && Number.isFinite(b.start) && Math.abs(a.start - b.start) <= 2000;
}

/** Whether a snapshot's owner (manifest.owner { pid, start }) still runs: agent-threads.js processAlive, the one-turn
 *  lock's rule. A manifest that names no owner, or no start, has none. */
function ownerAlive(manifest) {
  const o = manifest && manifest.owner;
  return !!o && Number.isInteger(o.pid) && Number.isFinite(o.start) && require('../lib/agent-threads.js').processAlive(o.pid, o.start);
}

/** Whether a snapshot's run still runs: its owner, or the host its turn started (manifest.host, hostStarted: { pid, start },
 *  by the same rule), which can outlive a worker killed with kill -9 and write on until the reaper kills it. */
function runAlive(manifest) {
  const h = manifest && manifest.host;
  return ownerAlive(manifest) || (!!h && Number.isInteger(h.pid) && Number.isFinite(h.start) && require('../lib/agent-threads.js').processAlive(h.pid, h.start));
}

/** agent-run.js, once a Codex turn's host starts: its pid and process start go in the turn's snapshot (`dir`), which stays
 *  live while that host runs (runAlive), even after its owner, the worker, is gone. → whether the snapshot was there. */
function hostStarted(dir, { pid, start }) {
  return withGuardLock(path.dirname(dir), () => {
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { return false; }
    manifest.host = { pid, start };
    require('../lib/fsx.js').writeAtomic(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return true;
  });
}

/** Whether every copy `manifest` names is in `dir` as recorded (a file that reads and hashes to its entry, a link with its
 *  target), and its ledger copy reads when it has one. */
function intact(dir, manifest) {
  const holds = (abs, hash) => {
    try {
      const st = fs.lstatSync(abs);
      if (String(hash).startsWith('link:')) return st.isSymbolicLink() && `link:${fs.readlinkSync(abs)}` === hash;
      return st.isFile() && `sha256:${sha(fs.readFileSync(abs))}` === hash;
    } catch { return false; }
  };
  const files = Object.entries(manifest.files || {}).every(([rel, hash]) => holds(path.join(dir, 'files', ...rel.split('/')), hash));
  const host = Object.entries(manifest.hostFiles || {}).every(([key, hash]) => holds(path.join(dir, 'host-files', ...key.split('/')), hash));
  if (!files || !host) return false;
  if (!manifest.ledger) return true;
  try { fs.readFileSync(path.join(dir, 'ledger.jsonl')); return true; } catch { return false; }
}

/** A snapshot moved aside to <config home>/agenticos-duty-guard-quarantine/, and a notice in the vault (with an OS banner
 *  through `notify`) that the guard skipped it: a damaged one, or with `differs` (the paths that differ from it) a dead
 *  one it will not restore from (deadWhy). */
function quarantine(snap, { vault, now, notify, why, differs = null }) {
  const folder = path.basename(snap.dir); // <slug>@<run> for a run's own
  const slug = slugOf(snap); // the duty it names
  const to = path.join(path.dirname(path.dirname(snap.dir)), 'agenticos-duty-guard-quarantine', `${folder}-${stamp(now)}-${crypto.randomBytes(2).toString('hex')}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(snap.dir, to);
  const dead = Array.isArray(differs);
  const listed = dead ? ` Nothing was put back. These guarded files differ from it, and may be your own changes: ${differs.join(', ')}. Review them; its copies are in ${shown(to)}/files.` : '';
  try {
    require('../lib/notifications.js').post({
      from: 'duty-guard', level: 'alert', title: dead ? `The guard left a dead run's changes for you to review: ${slug}` : `The guard skipped a damaged snapshot: ${slug}`,
      body: `duty-guard found the snapshot '${slug}' ${why}, so it skipped it: no check restores from it and no later snapshot inherits from it. It was moved to ${shown(to)}.${listed}`,
    }, { vault, now, notify: notify || ((t, m) => require('./watchdog.js').osNotify(t, m)) });
  } catch { /* the notice is best effort: the snapshot is out of the way */ }
}

/** The duty (or agents-chat-<id>) a snapshot is of: its manifest's slug when that is one, else its folder's name (a run's
 *  folder is <slug>@<run>: its flag and kept folder name the duty). */
function slugOf(snap) {
  const m = snap.manifest && snap.manifest.slug;
  return typeof m === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(m) ? m : path.basename(snap.dir);
}

/** Why a dead snapshot restores nothing (see the module comment), or null when its check may restore: it names no owner
 *  (written before owners were recorded), or it was taken longer ago than its run can last (`lifeMs`, else a duty's). */
function deadWhy(manifest, t = Date.now()) {
  const o = manifest && manifest.owner;
  if (!o || !Number.isInteger(o.pid) || !Number.isFinite(o.start)) return 'left by a run that names no owner (a snapshot from before this release)';
  const taken = Number.isFinite(manifest.taken) ? manifest.taken : Date.parse(manifest.at);
  const life = Number.isFinite(manifest.lifeMs) && manifest.lifeMs > 0 ? manifest.lifeMs : DUTY_LIFE_MS;
  if (!Number.isFinite(taken) || t - taken > life) return `left by a run that died, taken longer ago than that run can last (${Math.round(life / 60000)} min)`;
  return null;
}

/** The guarded paths that differ from a snapshot now (what its check would restore), as the check names them: vault
 *  paths, host/<root>/<file>, and the ledger. */
function differing(vault, dir, manifest) {
  const out = [];
  const before = manifest.files || {};
  const after = listGuarded(vault);
  for (const rel of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) if (before[rel] !== after[rel]) out.push(rel);
  const hostBefore = manifest.hostFiles || {};
  for (const spec of manifest.hostRoots || []) {
    const prefix = `${spec.id}/`;
    const cur = Object.fromEntries(Object.entries(listHostInstructions(spec.real, spec.kind)).map(([rel, hash]) => [`${prefix}${rel}`, hash]));
    const keys = new Set([...Object.keys(cur), ...Object.keys(hostBefore).filter((k) => k.startsWith(prefix))]);
    for (const key of [...keys].sort()) if (cur[key] !== hostBefore[key]) out.push(`host/${key}`);
  }
  try { if (ledgerMoved(dir, manifest, vault)) out.push(LEDGER); } catch { out.push(LEDGER); }
  return out;
}

/** A dead snapshot's end (settle, checkLeftover): within its run's life, checked as its run's own check would have been
 *  (`died`: its flag says a run died); else quarantined with what differs, nothing restored, or removed when nothing
 *  does. → check's result, or { restored: [], quarantined } . */
function endDead(snap, { vault, now, notify, keepRoot = path.join(vault, 'persona', 'journal', 'logs') }) {
  const slug = slugOf(snap);
  const why = deadWhy(snap.manifest);
  if (!why) return runCheck({ vault, slug, dir: snap.dir, keepRoot, now, notify, died: true });
  const differs = differing(vault, snap.dir, snap.manifest);
  if (!differs.length) { fs.rmSync(snap.dir, { recursive: true, force: true }); return { schema: SCHEMA, slug, restored: [], quarantined: false }; }
  quarantine(snap, { vault, now, notify, why, differs });
  return { schema: SCHEMA, slug, restored: [], quarantined: true, differs };
}

/**
 * The live snapshots of `vault` under `root`, oldest first (by `seq`, then `taken`), once the rest are dealt with: a
 * damaged one is quarantined, and one whose run is gone (its owner, and the host it recorded if any: runAlive) is ended
 * (endDead: checked as its run's own check would have been when taken within its run's life, its folder removed,
 * quarantined when that check fails; else quarantined with what differs, nothing restored).
 * Call it under the guard lock. → [{ dir, manifest }]
 */
function settle(root, vault, { now = new Date(), notify } = {}) {
  const live = [];
  for (const snap of snapshotsOf(root, vault)) {
    if (!intact(snap.dir, snap.manifest)) { quarantine(snap, { vault, now, notify, why: 'damaged (a stored copy or its ledger is missing, unreadable or not what its manifest records)' }); continue; }
    if (runAlive(snap.manifest)) { live.push(snap); continue; }
    try { endDead(snap, { vault, now, notify }); } catch (e) {
      if (fs.existsSync(snap.dir)) quarantine(snap, { vault, now, notify, why: `left by a run that is gone, and its check failed (${e.message})` });
    }
  }
  const order = (m) => [Number.isFinite(m.seq) ? m.seq : 0, Number.isFinite(m.taken) ? m.taken : Date.parse(m.at) || 0];
  return live.sort((a, b) => {
    const [x, y] = [order(a.manifest), order(b.manifest)];
    return x[0] - y[0] || x[1] - y[1] || (a.dir < b.dir ? -1 : 1);
  });
}

function takeSnapshot({ vault, slug, dir, now, hostRoots, owner, lifeMs, notify }) {
  // An owner whose start is unknown would make a live run's snapshot look dead (ownerAlive), so that the next snapshot or
  // accept() checks it away mid-run: fail closed, before anything is settled or written.
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0 || !Number.isFinite(owner.start)) {
    throw new Error(`cannot tell when the snapshot's owner (pid ${owner && owner.pid}) started, so no snapshot was taken: ps could not read its process start`);
  }
  const live = settle(path.dirname(dir), vault, { now, notify }); // this slug's own leftover from a dead run is checked here
  // A live snapshot in this very folder is this run's own (taken again: it is replaced) or another live run's, which is
  // never removed or inherited over: that run's check still needs it (R9).
  const held = live.find((x) => path.resolve(x.dir) === path.resolve(dir) && !sameOwner(x.manifest.owner, owner));
  if (held) {
    const o = held.manifest.owner || {};
    throw new Error(`another live run (pid ${o.pid}) holds the snapshot ${path.basename(dir)}, so no snapshot was taken`);
  }
  const older = live.filter((x) => path.resolve(x.dir) !== path.resolve(dir));
  const seq = live.reduce((n, x) => Math.max(n, Number.isFinite(x.manifest.seq) ? x.manifest.seq : 0), 0) + 1;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const files = inherit(listGuarded(vault), older.map((o) => ({ rec: o.manifest.files || {}, from: path.join(o.dir, 'files') })), vault, path.join(dir, 'files'));
  const ledgerAbs = path.join(vault, ...LEDGER.split('/'));
  let ledger = fs.existsSync(ledgerAbs);
  if (older.length) {
    // The oldest live snapshot's ledger plus what the ledger rule lets stand since: what its check will leave.
    const first = older[0];
    const orig = first.manifest.ledger ? fs.readFileSync(path.join(first.dir, 'ledger.jsonl')) : Buffer.alloc(0);
    const base = ledgerKept(orig, ledger ? fs.readFileSync(ledgerAbs) : null);
    ledger = !!first.manifest.ledger || base.length > 0;
    if (ledger) fs.writeFileSync(path.join(dir, 'ledger.jsonl'), base);
  } else if (ledger) fs.copyFileSync(ledgerAbs, path.join(dir, 'ledger.jsonl'));
  const host = snapshotHostRoots(hostRoots, dir, older);
  const life = Number.isFinite(lifeMs) && lifeMs > 0 ? lifeMs : DUTY_LIFE_MS;
  const manifest = { schema: SCHEMA, slug, at: now.toISOString(), taken: Date.now(), seq, owner, lifeMs: life, vault: path.resolve(vault), files, ledger, hostRoots: host.roots, hostFiles: host.files };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { schema: SCHEMA, slug, files: Object.keys(files).length, ledger };
}

function moveAside(vault, keepDir, rel) {
  const src = path.join(vault, ...rel.split('/'));
  const dst = path.join(keepDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.renameSync(src, dst); } catch { fs.cpSync(src, dst, { recursive: true }); fs.rmSync(src, { recursive: true, force: true }); }
}

/** Whether a ledger line is a `filed` event, the one kind a duty may append. */
function filedLine(l) { try { const r = JSON.parse(l); return !!r && r.event === 'filed'; } catch { return false; } }

/** What the ledger rule leaves of `cur` (null: no file) against the snapshot's `orig`: `cur` itself when it is `orig` plus
 *  `filed` lines, `orig` plus the `filed` lines appended when others were too, else `orig` (reconcileLedger's outcome). */
function ledgerKept(orig, cur) {
  if (cur === null || cur.length < orig.length || !cur.subarray(0, orig.length).equals(orig)) return orig;
  const lines = cur.subarray(orig.length).toString('utf8').split('\n').filter((l) => l.trim());
  const kept = lines.filter(filedLine);
  return kept.length === lines.length ? cur : Buffer.concat([orig, Buffer.from(kept.map((l) => `${l}\n`).join(''))]);
}

/** The ledger rule: the old bytes stay a prefix and only valid `filed` lines were appended; anything else is undone. */
function reconcileLedger(vault, snapDir, keepDir) {
  const abs = path.join(vault, ...LEDGER.split('/'));
  const orig = fs.existsSync(path.join(snapDir, 'ledger.jsonl')) ? fs.readFileSync(path.join(snapDir, 'ledger.jsonl')) : Buffer.alloc(0);
  let cur;
  try { cur = fs.readFileSync(abs); } catch { cur = null; }
  if (cur === null) {
    if (!orig.length) return null;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, orig);
    return 'removed';
  }
  if (cur.length >= orig.length && cur.subarray(0, orig.length).equals(orig)) {
    const tail = cur.subarray(orig.length).toString('utf8');
    const lines = tail.split('\n').filter((l) => l.trim());
    const kept = lines.filter(filedLine);
    if (kept.length === lines.length) return null;
    fs.mkdirSync(keepDir, { recursive: true });
    fs.writeFileSync(path.join(keepDir, 'ledger.appended.jsonl'), tail);
    fs.writeFileSync(abs, Buffer.concat([orig, Buffer.from(kept.map((l) => `${l}\n`).join(''))]));
    return 'appended';
  }
  fs.mkdirSync(keepDir, { recursive: true });
  fs.writeFileSync(path.join(keepDir, 'ledger.jsonl'), cur);
  fs.writeFileSync(abs, orig);
  return 'rewritten';
}

function pad(n) { return String(n).padStart(2, '0'); }
function localDay(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function stamp(d) { return `${localDay(d)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; }

/** Inserts `line` right under `## Flags` (run-duty.sh's FAILED slot); no heading → unchanged. */
function flagState(stateFile, line) {
  let text;
  try { text = fs.readFileSync(stateFile, 'utf8'); } catch { return false; }
  const lines = text.split('\n');
  const h = lines.findIndex((l) => /^## Flags\s*$/.test(l));
  if (h === -1) return false;
  lines.splice(h + 1, 0, line);
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, lines.join('\n'));
  fs.renameSync(tmp, stateFile);
  return true;
}

/** A memory's index label: the first `# ` heading (else the slug), and the frontmatter `description:` (else the first
 *  body line), clipped like memory-writer's. */
function memoryLabel(text, slug) {
  const { deriveDescription } = require('../lib/memory-index.js');
  let body = text, description = '';
  const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  if (fm) {
    body = text.slice(fm[0].length);
    const d = /^description:[ \t]*(.+)$/m.exec(fm[1]);
    if (d) description = d[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  const lines = body.split(/\r?\n/);
  const h1 = lines.find((l) => /^#\s+\S/.test(l));
  const title = h1 ? h1.replace(/^#\s+/, '').replace(/\s+/g, ' ').trim() : slug;
  if (!description) description = lines.find((l) => l.trim() && !/^#/.test(l)) || title;
  return { title, description: deriveDescription(description) };
}

/**
 * D3 (reflect-memory-writes): one `## Feedback` line in MEMORY.md for each feedback memory changed since `since` and
 * not linked yet — the index line a Codex duty cannot write (Codex roots are folders; MEMORY.md's is the vault). Regular
 * top-level *.md files only: no symlink, dot-file, README.md or _drafts/. Returns the vault-relative paths it indexed.
 */
function indexFeedback({ vault, since }) {
  const t0 = Date.parse(since);
  if (!Number.isFinite(t0)) return [];
  const dir = path.join(vault, ...FEEDBACK_DIR.split('/'));
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md') && !n.startsWith('.') && n !== 'README.md').sort(); } catch { return []; }
  // 2 s of slack: a file system with coarse mtimes can stamp a write made just after the snapshot a little before it.
  const fresh = names.filter((n) => { try { const st = fs.lstatSync(path.join(dir, n)); return st.isFile() && st.mtimeMs >= t0 - 2000; } catch { return false; } });
  if (!fresh.length) return [];
  const { insertIndexLine } = require('../lib/memory-index.js');
  const indexed = [];
  require('../lib/fsx.js').updateSync(path.join(vault, 'MEMORY.md'), (idx) => {
    let text = idx == null ? '# Index\n' : idx;
    for (const name of fresh) {
      const rel = `${FEEDBACK_DIR}${name}`;
      if (text.includes(`](${rel})`)) continue;
      const { title, description } = memoryLabel(fs.readFileSync(path.join(dir, name), 'utf8'), name.slice(0, -3));
      text = insertIndexLine(text, '## Feedback', `- [${title}](${rel}) — ${description}`);
      indexed.push(rel);
    }
    return text;
  }, { timeoutMs: 5000 });
  return indexed;
}

function check({ vault, slug, dir = guardDir(slug), keepRoot = path.join(vault, 'persona', 'journal', 'logs'), now = new Date(), notify } = {}) {
  return withGuardLock(path.dirname(dir), () => runCheck({ vault, slug, dir, keepRoot, now, notify }));
}

/** Who a snapshot's run is, in a flag's words: an agent's chat turn (agents-chat-<id>), else a duty. */
function runName(slug) {
  const m = /^agents-chat-(.+)$/.exec(slug);
  if (!m) return `duty '${slug}'`;
  return m[1] === 'persona' ? 'the Chief of Staff\'s chat turn' : `${m[1]}'s chat turn`;
}

function runCheck({ vault, slug, dir, keepRoot, now, notify, died = false }) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { return { schema: SCHEMA, slug, error: 'no snapshot' }; }
  const before = manifest.files || {};
  const after = listGuarded(vault);
  const keepDir = path.join(keepRoot, `guard-${slug}-${stamp(now)}`);
  const restored = [];
  // Added or changed: the duty's version moves aside (a file standing where a folder was is caught here too).
  for (const rel of Object.keys(after).sort()) {
    if (before[rel] === after[rel]) continue;
    moveAside(vault, keepDir, rel);
    restored.push({ path: rel, change: rel in before ? 'changed' : 'added' });
  }
  // Changed or removed: the snapshot's version comes back.
  for (const rel of Object.keys(before).sort()) {
    if (after[rel] === before[rel]) continue;
    const dst = path.join(vault, ...rel.split('/'));
    // A parent that became a file (or a symlink) blocks the restore: move it aside first.
    let p = path.dirname(rel);
    while (p && p !== '.') {
      const abs = path.join(vault, ...p.split('/'));
      try { const st = fs.lstatSync(abs); if (!st.isDirectory()) { moveAside(vault, keepDir, p); break; } } catch { /* missing: mkdir below */ }
      p = path.posix.dirname(p);
    }
    fs.rmSync(dst, { recursive: true, force: true });
    copyEntry(path.join(dir, 'files'), vault, rel);
    if (!(rel in after)) restored.push({ path: rel, change: 'removed' });
  }
  const hostRestored = checkHostRoots(manifest, dir, keepDir);
  restored.push(...hostRestored);
  const ledger = reconcileLedger(vault, dir, keepDir);
  if (ledger) restored.push({ path: LEDGER, change: ledger });
  fs.rmSync(dir, { recursive: true, force: true });
  if (!restored.length) {
    const clean = { schema: SCHEMA, slug, restored: [] };
    // D4: the backfill follows a clean check only; manifest.at is the run's start.
    if (dutyWrites(slug).includes(FEEDBACK_DIR)) {
      try {
        const indexed = indexFeedback({ vault, since: manifest.at });
        if (indexed.length) clean.indexed = indexed;
      } catch (e) { clean.indexError = e.message; }
    }
    return clean;
  }
  const names = restored.map((r) => r.path).join(', ');
  const kept = path.relative(vault, keepDir);
  // A settle's or the reaper's check of a run that died: what it restores changed since the run began, and a change made
  // after the run died may be among it (final review F5).
  flagState(path.join(vault, 'persona', 'STATE.md'), died
    ? `- [ ] ${localDay(now)} a run that died (${runName(slug)}) left guarded file(s) ${names} changed — restored, the changed version kept in ${kept} (guard); a change made since it died may be among these`
    : `- [ ] ${localDay(now)} ${runName(slug)} wrote guarded file(s) ${names} — restored, its version kept in ${kept} (guard)`);
  (notify || ((t, m) => require('./watchdog.js').osNotify(t, m)))('AgenticOS', died ? `a run that died (${runName(slug)}) left guarded file(s) changed — restored` : `${runName(slug)} wrote guarded file(s) — restored`);
  return { schema: SCHEMA, slug, restored, kept: keepDir };
}

// ── the user's writes while duties run ─────────────────────────────────────────────────────────────────────────────

/** `abs` relative to `root` (POSIX), or null when it is not inside it. */
function relUnder(abs, root) {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
}

/** Whether two vault paths are one folder (as configured, or by realpath). */
function sameVault(a, b) {
  if (!a || !b) return false;
  if (path.resolve(a) === path.resolve(b)) return true;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

/** The snapshot's copy of one entry, set to what one read of `fromRoot`/rel finds now (removed when nothing is there).
 *  → the entry of what was stored, or null. */
function recordEntry(fromRoot, toRoot, rel) {
  fs.rmSync(path.join(toRoot, ...rel.split('/')), { recursive: true, force: true });
  const got = readEntry(fromRoot, rel);
  return got ? storeEntry(toRoot, rel, got) : null;
}

/** `abs` as a message names it: under the home folder as ~/…, else as it is. */
function shown(abs) {
  const r = relUnder(abs, require('os').homedir());
  return r === null ? path.resolve(abs) : `~/${r}`;
}

/**
 * The paths in one live snapshot's scope, each { show, now, was, record() }: a guarded vault file (vault-relative, as the
 * manifest keys it) or one the manifest holds, or an instruction file under one of its host roots. `now` and `was` are the
 * path's state on disk and in the manifest (undefined: absent); record() makes the path as it is the snapshot's own,
 * recording the bytes it stores.
 */
function scoped(manifest, dir, vault, paths) {
  const out = [];
  let guarded = null;
  const vaults = [path.resolve(vault)];
  try { vaults.push(fs.realpathSync(vault)); } catch { /* not there */ }
  for (const abs of paths) {
    const rel = vaults.map((v) => relUnder(abs, v)).find((r) => r !== null);
    if (rel !== undefined) {
      guarded = guarded || listGuarded(vault);
      const files = manifest.files || (manifest.files = {});
      if (!(rel in guarded) && !(rel in files)) continue;
      const now = guarded[rel];
      out.push({ show: rel, now, was: files[rel], record() { const got = recordEntry(vault, path.join(dir, 'files'), rel); if (got) files[rel] = got; else delete files[rel]; } });
      continue;
    }
    for (const spec of manifest.hostRoots || []) {
      const r = relUnder(abs, spec.real) ?? relUnder(abs, spec.alias);
      if (r === null) continue;
      const now = listHostInstructions(spec.real, spec.kind)[r];
      const key = `${spec.id}/${r}`;
      const hostFiles = manifest.hostFiles || (manifest.hostFiles = {});
      if (now === undefined && !(key in hostFiles)) continue;
      out.push({ show: shown(abs), now, was: hostFiles[key], record() { const got = recordEntry(spec.real, path.join(dir, 'host-files', spec.id), r); if (got) hostFiles[key] = got; else delete hostFiles[key]; } });
    }
  }
  return out;
}

/** Every snapshot of `vault` under `root` whose manifest reads, live or not (settle() tells): [{ dir, manifest }]. */
function snapshotsOf(root, vault) {
  let slugs = [];
  try { slugs = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { continue; }
    if (sameVault(manifest.vault, vault)) out.push({ dir, manifest });
  }
  return out;
}

/** The vault's ledger as it is now (null: no file). */
function ledgerNow(vault) { try { return fs.readFileSync(path.join(vault, ...LEDGER.split('/'))); } catch { return null; } }

/** Whether the ledger holds more than snapshot `dir`'s copy plus appended `filed` lines (what its check would undo). */
function ledgerMoved(dir, manifest, vault) {
  const cur = ledgerNow(vault);
  const orig = manifest.ledger ? fs.readFileSync(path.join(dir, 'ledger.jsonl')) : Buffer.alloc(0);
  return cur === null ? orig.length > 0 : !ledgerKept(orig, cur).equals(cur);
}

/**
 * A write the user makes while duties may be running (see the module comment). Under the guard lock, the snapshots
 * settled first (settle(): a dead one is checked, so a run that is gone never refuses the user): every path of `paths`
 * (absolute) in a live snapshot's scope must still be as that snapshot recorded it (absent as absent), and the ledger,
 * when `paths` names it, must hold only `filed` lines appended since; else nothing runs and a teams.js Refusal says which
 * path a running duty changed. Then write() runs, and every live snapshot of `vault` in <home>/agenticos-duty-guard/
 * records the new state of exactly those paths (the ledger as it is now), so its check keeps them. What a duty writes
 * anywhere else is restored as before. `home` defaults to the config home of `env` over this process's (a caller's env
 * may name only some variables). A headless caller (AOS_HEADLESS=1 in `env` or this process's: a duty, an agent turn,
 * running `aos team init` say) is never the user: its write runs unrecorded, and a check still restores it as the run's.
 * → write()'s result.
 */
function accept({ vault, home, env = {}, paths = [], notify }, write) {
  if (env.AOS_HEADLESS === '1' || process.env.AOS_HEADLESS === '1') return write();
  const root = path.join(home || configHome({ ...process.env, ...env }), 'agenticos-duty-guard');
  const vaults = [path.resolve(vault)];
  try { vaults.push(fs.realpathSync(vault)); } catch { /* not there */ }
  const ledger = paths.some((abs) => vaults.some((v) => relUnder(abs, v) === LEDGER));
  return withGuardLock(root, () => {
    const live = settle(root, vault, { notify });
    for (const { dir, manifest } of live) {
      const moved = scoped(manifest, dir, vault, paths).find((e) => e.now !== e.was);
      if (moved || (ledger && ledgerMoved(dir, manifest, vault))) {
        throw new (require('../lib/teams.js').Refusal)(`A running duty changed ${moved ? moved.show : LEDGER}; try again when it ends.`);
      }
    }
    const out = write();
    for (const { dir, manifest } of live) {
      const entries = scoped(manifest, dir, vault, paths);
      for (const e of entries) e.record();
      if (ledger) {
        const cur = ledgerNow(vault);
        if (cur === null) fs.rmSync(path.join(dir, 'ledger.jsonl'), { force: true });
        else require('../lib/fsx.js').writeAtomic(path.join(dir, 'ledger.jsonl'), cur);
        manifest.ledger = cur !== null;
      }
      if (entries.length || ledger) require('../lib/fsx.js').writeAtomic(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    }
    return out;
  });
}

/**
 * agent-run.js's reaper, for a run that died (a worker killed mid-turn): its snapshot in `dir`, when there is one and its
 * run is gone (its owner and its recorded host: runAlive), ended as settle ends one (endDead: checked as the run's own
 * check would have been within its run's life, else quarantined with what differs; quarantined when damaged), so it
 * stops refusing the user's writes. → check's result, { restored: [], quarantined }, or null (no snapshot, another
 * vault's, or its owner or host still runs).
 */
function checkLeftover({ vault, dir, keepRoot = path.join(vault, 'persona', 'journal', 'logs'), now = new Date(), notify } = {}) {
  if (!fs.existsSync(path.join(dir, 'manifest.json'))) return null; // the usual case (a Claude turn's, a clean end): no lock
  return withGuardLock(path.dirname(dir), () => {
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { return null; }
    if (!sameVault(manifest.vault, vault) || runAlive(manifest)) return null;
    if (!intact(dir, manifest)) {
      quarantine({ dir, manifest }, { vault, now, notify, why: 'damaged (a stored copy or its ledger is missing, unreadable or not what its manifest records)' });
      return { schema: SCHEMA, slug: path.basename(dir), restored: [], quarantined: true };
    }
    return endDead({ dir, manifest }, { vault, now, notify, keepRoot });
  });
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

const BOOL_FLAGS = new Set(['dry-run']);
function parseArgs(argv) {
  const flags = {}, positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && BOOL_FLAGS.has(a.slice(2))) flags[a.slice(2)] = true;
    else if (a.startsWith('--')) { flags[a.slice(2)] = argv[i + 1] === undefined ? '' : argv[i + 1]; i++; }
    else positional.push(a);
  }
  return { flags, positional };
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const OWNER_RE = /^[1-9][0-9]{0,9}$/;
/** A run id (--run): run-duty.sh's pid, or any short id of letters, digits, dots, underscores and hyphens. */
const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const USAGE = 'usage: duty-guard.js scope --host claude|codex [--duty <slug>] [--tools <list>] [--writes <list>] [--dry-run] | snapshot <slug> --owner <pid> [--run <id>] | check <slug> [--run <id>] [--keep <dir>]\n';

function main(argv, { stdout = (s) => process.stdout.write(s), stderr = (s) => process.stderr.write(s), env = process.env, now = new Date() } = {}) {
  const { flags, positional } = parseArgs(argv);
  const [verb, slug] = positional;
  let vault;
  try { vault = flags.vault || env.AOS_VAULT || require('../lib/paths.js').VAULT; } catch (e) { stderr(`duty-guard: ${e.message}\n`); return 1; }
  try {
    if (verb === 'scope') {
      if (flags.duty !== undefined && !SLUG_RE.test(flags.duty)) { stderr(USAGE); return 2; }
      const duty = flags.duty || '';
      if (flags.host === 'claude') {
        const r = claudeTools({ vault, tools: flags.tools, writes: flags.writes, duty, now });
        for (const x of r.refused) stderr(`duty-guard: writes entry '${x.entry}' refused: ${x.why}\n`);
        stdout(`${r.allowed}\n${r.denied}\n`);
        return 0;
      }
      if (flags.host === 'codex') {
        const r = codexDirs({ vault, writes: flags.writes, duty, now, mkdir: !flags['dry-run'] });
        for (const x of r.refused) stderr(`duty-guard: writes entry '${x.entry}' refused: ${x.why}\n`);
        stdout(r.dirs.map((d) => `${d}\n`).join(''));
        return 0;
      }
      stderr(USAGE); return 2;
    }
    if ((verb === 'snapshot' || verb === 'check') && !SLUG_RE.test(String(slug || ''))) { stderr(USAGE); return 2; }
    if (flags.run !== undefined && !RUN_RE.test(flags.run)) { stderr(USAGE); return 2; }
    const dir = guardDir(slug, configHome(env), flags.run || null); // the run's own folder (R9); none named: <slug>
    // The snapshot belongs to the caller that names itself (run-duty.sh's --owner "$$": it runs the duty and its check),
    // never this short-lived process nor its parent (a node shim that spawns node would be that parent).
    if (verb === 'snapshot') {
      if (!OWNER_RE.test(String(flags.owner || ''))) { stderr(USAGE); return 2; }
      // The run's longest life: run-duty.sh's watchdog kills the duty at PERSONA_TIMEOUT (default 1800 s), plus the grace.
      const t = /^[1-9][0-9]{0,6}$/.test(String(env.PERSONA_TIMEOUT || '')) ? Number(env.PERSONA_TIMEOUT) * 1000 + LIFE_GRACE_MS : DUTY_LIFE_MS;
      stdout(JSON.stringify(snapshot({ vault, slug, dir, now, hostRoots: hostInstructionRoots(vault, env), owner: selfOwner(Number(flags.owner)), lifeMs: t })) + '\n');
      return 0;
    }
    if (verb === 'check') {
      const r = check({ vault, slug, dir, keepRoot: flags.keep || undefined, now });
      stdout(JSON.stringify(r) + '\n');
      if (r.error) return EXIT_NO_SNAPSHOT;
      return r.restored.length ? EXIT_RESTORED : 0;
    }
  } catch (e) { stderr(`duty-guard ${verb}: ${e.message}\n`); return 1; }
  stderr(USAGE);
  return 2;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = {
  SCHEMA, EXIT_RESTORED, EXIT_NO_SNAPSHOT, DEFAULT_WRITES, FEEDBACK_DIR, DUTY_WRITES, GUARDED, LEDGER, EXECUTABLE, GIT_WRITE_OUT, DROP_BASH, DUTY_LIFE_MS, LIFE_GRACE_MS,
  splitTools, fold, refusal, dailyNoteDir, dutyWrites, writeScope, vaultForms, claudeTools, codexDirs, configHome, guardDir, listGuarded, listHostInstructions, hostInstructionRoots, snapshot,
  memoryLabel, indexFeedback, check, accept, checkLeftover, hostStarted, flagState, main,
};
