'use strict';
/**
 * agent-manage.js — making an agent, setting its working folders and opening its session in Code: the user's own
 * actions, all refused headless (spec 2026-11-29-agents-chat-design §4.8, D18, D24, D29, D30). Split out of agent-run.js,
 * which runs the turns; this file only reads what that one exports.
 *
 *   newAgent(vault, id, { name, host, env, cfg, dirs })  →  { id, host, file, copy, copyNote, team, member, seat, indexed, indexNote } (§4.8, D18, D30): refused
 *     headless, for a malformed id (both hosts load an agent by its name: lowercase letters, digits and hyphens), a
 *     RESERVED_IDS one, a host's built-in agent's, a name either host's agents folder has, one with a chat or control
 *     folder left over, or a group chat's (agent-groups.js). The host is the one given, else the configured default (lib/host.js resolveHost on the config:
 *     the one enabled host, else Claude Code); one that is off or has no CLI is refused with the reason. Writes that host's
 *     agent file (agent-translate.js agentFile) with a stub that asks the user for its job and drafts its instructions with
 *     agent_instructions, and seats it in the Chief of Staff's team (teams.js chiefTeam, addMember) when there is one
 *     (`seat` says why not otherwise), its seat named `name`, and runs the step `aos agents sync` would for it (agents.js
 *     syncOne): with the other host on, that host's copy, an aos agents sync mirror, is written too (`copy`, else null;
 *     `copyNote` says why one the plan has could not be). All of it is one write through duty-guard's accept. Then
 *     brain/_index/agents.json gets its row (agents.js refreshRow; `indexed`, else `indexNote` says why not), so
 *     `group new`, `routines new` and the Agents tab see it at once, synced.
 *   setWorkdirs(vault, id, list, { env, cfg, dirs })  →  the workdirs written to agent.json (D24): `list` is comma-separated
 *     and vault-relative, each through write-areas vaultRel and workdirRefusal, normalized, each once; an empty list
 *     clears them. The agent.json it rewrites is read through agent-threads.js readChecked (a link or an oversized one
 *     reads as absent, its keys not kept). Refused headless, for the Chief of Staff (it writes the duties' scope), for
 *     an agent that does not exist, and wholly for one bad path.
 *   attachAgent(vault, id, { env, cfg, dirs, spawn, deps })  →  Promise<{ host, session, status, signal, error, copied, note }>
 *     (D29, Open in Code): refused headless, for an agent with no saved session, a session whose host is off or has no CLI,
 *     a session whose transcript cannot be read (before the hold: nothing could tell its new turns from the chat's), a
 *     session held already, and an agent with a turn running or starting. Holds the session (state.held: this process's
 *     pid and start), runs the host in this terminal (headless.js attachArgs; stdio inherited, the agent's id in
 *     AOS_AGENT_ID, `persona` for the Chief of Staff: its tools know whose session it is, and auto-wrap and the Stop
 *     hook's summary skip it), and when it exits copies the turns it added to the transcript (code-mirror.js mirrorOnce,
 *     the turns past the last one before it started) in as `user`, `text` and `step` rows marked `via: code`, then
 *     releaseHold. A hold whose process is gone is let go by the next startTurn, runWorker or attach (liveHold).
 */

const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');
const AT = require('./agent-threads.js');
const T = require('./teams.js');
const H = require('./headless.js');
const fsx = require('./fsx.js');
const {
  checkId, defaultConfig, dirsFor, pathsFor, missingAgent, workdirRefusal, chatRel, reapIfDead, liveHold, starting,
  deliverAnswers, spawnWorker, NAME_MAX, RESERVED_IDS, HOST_NAMES, DIRECT,
} = require('./agent-run.js');

// ── new, set, attach (the user's: refused headless) ──

/** The stub a new agent starts with (§4.8): it asks for its job, then drafts its instructions as a card (D18). */
function stubBody(name) {
  return [
    `You are ${name}, a new agent. Your job is not set yet.`,
    '',
    'In your first reply, greet the user and ask what they want you to do: the work, how often, what to read, where to keep '
      + 'your notes, and anything to stay away from. Ask only what you need.',
    '',
    `When you know enough, write your instructions in the second person ("You are ${name}. You ..."), complete, and call the `
      + 'agenticos tool agent_instructions with them. The user reads them on a card in this chat and approves or denies them; '
      + 'once approved, your next turn starts with them. If the user asks for changes, call it again with the new text.',
  ].join('\n');
}

/** See the module comment. */
function newAgent(vault, id, { name, host: wanted, env = process.env, cfg, dirs, deps = {} } = {}) {
  if (env.AOS_HEADLESS === '1') throw new T.Refusal('new is refused headless: only the user makes an agent (the Agents tab)');
  checkId(id);
  const title = String(name === undefined || name === null ? '' : name).trim();
  if (!title || title.length > NAME_MAX || /[\0-\x1f\x7f-\x9f\u2028\u2029]/.test(String(name))) {
    throw new T.UsageError(`--name must be 1 to ${NAME_MAX} characters on one line, with no control character`);
  }
  if (RESERVED_IDS.includes(id.toLowerCase())) throw new T.Refusal(`${id} is reserved: the Chief of Staff's id, a name the vault reads as instructions under persona/agents/, or a runtime folder under persona/`);
  if (require('./skill-translate.js').codexName(id) !== id) throw new T.UsageError(`an agent id is lowercase letters, digits and hyphens (both hosts load an agent by its name): ${id}`);
  const A = require('./agent-translate.js');
  for (const h of H.HOSTS) if (A.RESERVED[h].includes(id)) throw new T.Refusal(`${id} is ${HOST_NAMES[h]}'s built-in agent: pick another name`);
  if (wanted !== undefined && wanted !== null && !H.HOSTS.includes(wanted)) throw new T.UsageError(`--host is claude or codex, not ${wanted}`);
  const c = cfg || defaultConfig();
  const d = dirs || dirsFor(env, c);
  const files = T.agentFiles(id, d);
  if (files.claude || files.codex) throw new T.Refusal(`an agent named ${id} already exists (${files.claude || files.codex})`);
  const P = pathsFor(vault, id, env);
  if (fs.existsSync(P.thread) || fs.existsSync(P.ctl)) throw new T.Refusal(`${id} already has a chat (${chatRel(id)}/ or its control folder), which a removed agent leaves: pick another name`);
  // a group is there once its GROUP.md is (agent-groups.js): a leftover folder holds no id
  if (fs.existsSync(path.join(AT.threadDir(vault, id, { group: true }), 'GROUP.md'))) throw new T.Refusal(`${id} is a group's id (persona/groups/${id}/): an agent needs a name no group has`);
  // The configured default, never the host of a session this runs in: the Agents tab names a host whenever both are on.
  const host = wanted || require('./host.js').resolveHost({ env: {}, userConfig: c }).host;
  const r = H.resolveRunner({ cfg: c, env, kind: 'agents', host, lookup: deps.lookup, candidates: deps.candidates });
  if (!r.host) throw new T.Refusal(`${id} cannot be made on ${HOST_NAMES[host]}: ${r.reason}`);
  const agentPath = (h) => path.join(h === 'claude' ? d.claudeDir : d.codexDir, 'agents', `${id}.${h === 'claude' ? 'md' : 'toml'}`);
  const file = agentPath(host);
  const copyFile = agentPath(host === 'claude' ? 'codex' : 'claude'); // where aos agents sync puts the other host's copy
  const text = A.agentFile(host, { name: id, description: `${title}, an agent you chat with in the Agents tab`, body: stubBody(title) });
  const team = T.chiefTeam(T.teamsRoot(vault));
  const AG = require('./agents.js');
  const roots = {
    claudeAgents: path.join(d.claudeDir, 'agents'), claudePlugins: path.join(d.claudeDir, 'plugins', 'installed_plugins.json'),
    claudeSettings: path.join(d.claudeDir, 'settings.json'), codexAgents: path.join(d.codexDir, 'agents'), codexConfig: path.join(d.codexDir, 'config.toml'),
  };
  const G = require('../persona/duty-guard.js');
  const made = G.accept({ vault, home: G.configHome(env), paths: [file, copyFile, ...(team ? [path.join(team.dir, 'TEAM.md')] : [])] }, () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { flag: 'wx' }); // never over a file made since the check above
    // seated before its copy is written: addMember reads the seat's provider from which host has a file
    let seated = { team: null, member: null, seat: 'no team is led by the Chief of Staff' };
    if (team) {
      try { seated = { team: team.id, member: T.addMember(team, { agent: id, name: title, env, ...d }).member, seat: null }; } catch (e) { seated = { team: team.id, member: null, seat: e.message }; }
    }
    // R13: the step aos agents sync would take for it, so its row reads synced at once: the other host's copy when that
    // host is on (nothing when it is off), in this same guarded write
    let copy = null;
    let copyNote = null;
    try {
      const synced = AG.syncOne({ vault, userCfg: c, env, roots, id, files: [copyFile] });
      if (synced.written.includes(id)) copy = copyFile;
      if (synced.errors.length) copyNote = synced.errors.map((x) => x.message).join('; ');
    } catch (e) { copyNote = e.message; }
    return { id, host, file, copy, copyNote, ...seated };
  });
  // agents.json lists it at once (final review F7): `group new`, `routines new` and the tab read that list
  let indexNote = null;
  try {
    if (!AG.refreshRow({ vault, userCfg: c, env, roots, id })) indexNote = 'its file was not found again';
  } catch (e) { indexNote = e.message; }
  return { ...made, indexed: !indexNote, indexNote };
}

/** See the module comment. */
function setWorkdirs(vault, id, list, { env = process.env, cfg, dirs } = {}) {
  if (env.AOS_HEADLESS === '1') throw new T.Refusal('set is refused headless: only the user sets an agent\'s working folders (the Agents tab)');
  checkId(id);
  if (id === AT.PERSONA_ID) throw new T.Refusal('the Chief of Staff writes the duties\' scope; it has no working folders of its own');
  const why = missingAgent(vault, id, dirs || dirsFor(env, cfg || defaultConfig()));
  if (why) throw new T.Refusal(why);
  const WA = require('./write-areas.js');
  const out = [];
  for (const raw of String(list === undefined || list === null ? '' : list).split(',')) {
    const seg = raw.trim(); // no folder led or ended by white space
    if (!seg) continue;
    const v = WA.vaultRel(seg);
    const bad = v.why || workdirRefusal(v.rel);
    if (bad) throw new T.Refusal(`${seg}: ${bad}`);
    if (!out.includes(v.rel)) out.push(v.rel);
  }
  const file = path.join(pathsFor(vault, id, env).ctl, 'agent.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); // the control folder, allow.json's too
  T.withLock(file, () => {
    let cur = {};
    // through the checked reader (a link, a hard link or one over its cap reads as absent): what is kept is never another
    // file's keys; the atomic write below replaces a link rather than writing through it
    try { const v = JSON.parse(AT.readChecked(file, AT.AGENT_JSON_MAX)); if (v && typeof v === 'object' && !Array.isArray(v)) cur = v; } catch { /* missing or corrupt */ }
    fsx.writeAtomic(file, `${JSON.stringify({ ...cur, schema: 1, workdirs: out }, null, 2)}\n`);
  });
  return out;
}

/** A mirror cache's events (code-mirror.js mirrorOnce), [] when it cannot be read. */
function cacheEvents(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { const e = JSON.parse(l); if (e && typeof e === 'object') out.push(e); } catch { /* a torn line */ }
  }
  return out;
}

/** The last turn a mirror holds (0 when it holds none). */
const lastTurn = (m) => (m && m.ok ? cacheEvents(m.cache).reduce((n, e) => Math.max(n, Number(e.turn) || 0), 0) : 0);

/** The transcript events of turns past `after` as rows in the thread, marked via: code; → how many. */
function copyTurns(thread, id, cache, after) {
  let n = 0;
  for (const e of cacheEvents(cache)) {
    if (!(Number(e.turn) > after)) continue;
    let row = null;
    if (e.kind === 'prompt') row = { kind: 'user', from: 'user', text: String(e.text || '') };
    else if (e.kind === 'text') row = { kind: 'text', from: id, text: String(e.text || '') };
    else if (e.kind === 'tool') row = { kind: 'step', from: id, tool: e.name, toolKind: e.toolKind, summary: e.summary, filePath: e.filePath || null };
    else if (e.kind === 'patch') row = { kind: 'step', from: id, tool: 'apply_patch', toolKind: 'edit', summary: (e.files || []).map((f) => f.path).join(', '), files: e.files };
    if (!row || (typeof row.text === 'string' && !row.text.trim())) continue;
    AT.appendRow(thread, { ...row, via: 'code' });
    n++;
  }
  return n;
}

/** Run the host in this terminal (stdio inherited) until it exits. This process outlives a Ctrl-C, a hang-up or a stop
 *  sent to the terminal's process group meanwhile, so the hold is always let go. → { status, signal, error } */
function runInteractive(bin, argv, { cwd, env, spawn = nodeSpawn }) {
  return new Promise((resolve) => {
    const keep = () => {};
    const sigs = ['SIGINT', 'SIGHUP', 'SIGTERM', 'SIGQUIT'];
    for (const sig of sigs) process.on(sig, keep);
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      for (const sig of sigs) process.removeListener(sig, keep);
      resolve(r);
    };
    let child;
    try { child = spawn(bin, argv, { cwd, env, stdio: 'inherit' }); } catch (e) { done({ status: null, signal: null, error: e }); return; }
    child.on('error', (e) => done({ status: null, signal: null, error: e }));
    child.on('close', (status, sig) => done({ status, signal: sig, error: null }));
  });
}

/** Let go of this process's hold on the session (attachAgent's) and start a worker for what queued meanwhile (D29).
 *  → whether one started. */
function releaseHold(vault, id, { env = process.env, spawn = nodeSpawn, deps = {} } = {}) {
  const P = pathsFor(vault, id, env);
  let started = false;
  let reaped = null;
  const marker = Date.now();
  AT.updateState(P.ctl, (s) => {
    if (s.held && s.held.pid === process.pid) s.held = null;
    reaped = reapIfDead(P, { notify: deps.guardNotify, env });
    started = !liveHold(s) && s.queue.length > 0 && !starting(s) && !AT.lockInfo(P.ctl);
    if (started) s.spawning = { at: marker };
  });
  if (reaped && reaped.owed) deliverAnswers(vault, id, reaped.owed, { env, deps: { ...deps, workerSpawn: spawn } });
  if (started) {
    try { spawnWorker(vault, id, { env, spawn, marker }); } catch { AT.updateState(P.ctl, (s) => { delete s.spawning; }); started = false; }
  }
  return started;
}

/** See the module comment. `spawn` starts the queue's worker afterwards (startTurn's); deps.hostSpawn runs the host. */
async function attachAgent(vault, id, { env = process.env, cfg, dirs, spawn = nodeSpawn, deps = {} } = {}) {
  if (env.AOS_HEADLESS === '1') throw new T.Refusal('attach is refused headless: Open in Code is the user\'s');
  checkId(id);
  const c = cfg || defaultConfig();
  const d = dirs || dirsFor(env, c);
  const missing = missingAgent(vault, id, d);
  if (missing) throw new T.Refusal(missing);
  const persona = id === AT.PERSONA_ID;
  const label = persona ? 'The Chief of Staff' : id;
  const P = pathsFor(vault, id, env);
  const CM = require('./code-mirror.js');
  const saved = AT.readState(P.ctl).sessions[DIRECT];
  if (!saved || !H.HOSTS.includes(saved.host) || !CM.validId(saved.id)) throw new T.Refusal(`${label} has no session yet: send it a message first, then Open in Code`);
  const host = saved.host;
  const r = H.resolveRunner({ cfg: c, env, kind: 'agents', host, lookup: deps.lookup, candidates: deps.candidates });
  if (!r.host) throw new T.Refusal(`${label}'s conversation is a ${HOST_NAMES[host]} session, and ${r.reason}`);
  if (host === 'claude' && !persona && !T.agentFiles(id, d).claude) throw new T.Refusal(`${id} has no Claude Code agent file, which claude --agent needs`);
  // The turns the Code session adds are the ones past the transcript's last turn now. A transcript that cannot be read
  // refuses before the hold, so a mirror that reads it later never copies the whole conversation in again.
  const hostDirs = require('./host.js').hostDirs(host, { env, userConfig: c });
  const base = CM.mirrorOnce({ host, id: saved.id, vault, dirs: hostDirs });
  if (!base.ok) throw new T.Refusal(`the session's transcript could not be read (${base.reason}), so ${label}'s new turns could not be told from the ones in the chat`);
  const before = lastTurn(base);
  let refusal = null;
  let reaped = null;
  AT.updateState(P.ctl, (s) => {
    reaped = reapIfDead(P, { notify: deps.guardNotify, env });
    if (liveHold(s)) refusal = `${label}'s session is open in Code already`;
    else if (starting(s) || AT.lockInfo(P.ctl)) refusal = `${label} is working on a turn: Open in Code once it ends, or stop it first`;
    else s.held = { at: new Date().toISOString(), pid: process.pid, start: T.processStart(process.pid), host, session: saved.id };
  });
  if (reaped && reaped.owed) deliverAnswers(vault, id, reaped.owed, { env, deps: { ...deps, workerSpawn: spawn, cfg: c, dirs: d } });
  if (refusal) throw new T.Refusal(refusal);
  let res = { status: null, signal: null, error: null };
  let copied = 0;
  let note = null;
  try { // everything after the hold is set is in here, so the hold is always let go
    // AOS_AGENT_ID, the Chief of Staff's included: its tools know whose session it is, and the hooks that feed the user's
    // brain (auto-wrap, the Stop hook's summary) skip it (hook-entry agentSession, final review F4).
    const childEnv = { ...env, ...(r.home && !env.CODEX_HOME ? { CODEX_HOME: r.home } : {}), AOS_AGENT_ID: id };
    const cwd = host === 'claude' ? vault : P.thread;
    fs.mkdirSync(cwd, { recursive: true });
    res = await runInteractive(r.bin, H.attachArgs(host, { session: saved.id, agent: persona ? null : id }), { cwd, env: childEnv, spawn: deps.hostSpawn });
  } finally {
    // D29: the terminal's turns go in before anything that queued meanwhile runs
    try {
      const m = CM.mirrorOnce({ host, id: saved.id, vault, dirs: hostDirs });
      if (m.ok) copied = copyTurns(P.thread, id, m.cache, before);
      else note = m.reason;
    } catch (e) { note = e.message; }
    releaseHold(vault, id, { env, spawn, deps: { ...deps, cfg: c, dirs: d } });
  }
  return { host, session: saved.id, status: res.status, signal: res.signal, error: res.error ? res.error.message : null, copied, note };
}

module.exports = { newAgent, setWorkdirs, attachAgent };
