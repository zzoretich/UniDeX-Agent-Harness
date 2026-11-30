'use strict';
/**
 * agent-run.js — an agent's chat turns, run in the background (spec 2026-11-29-agents-chat §4.2, D9-D12, D24). `aos agent
 * send` (agent.js) appends the input row, queues the input in state.json and starts one detached worker; the worker takes
 * the thread's one-turn lock (running.json) for each turn, runs the agent's host through headless.agentArgs, turns its
 * stream into rows (session-events.js) and drains the queue in arrival order, then exits.
 *
 *   resolveAgent(vault, id, { cfg, env, dirs, deps })  →  Promise<{ host, bin, model, effort, home, agent, persona, reason }>
 *     host: the seat's provider in a team (a TEAM.md member whose agent is <id>), else the agent's own host (the one host
 *     whose agent file is not an `aos agents sync` mirror), else resolveRunner's pick; `persona` (the Chief of Staff) is
 *     resolveChief's, with the duty cap left to agents.perDayUsd. model: the seat's preset (when it is that host's), else
 *     the agent file's, else claude.model / codex.model. host null → `reason` says why, for the cap card.
 *   allowedFor(vault, id, host, { env, dirs })  →  the Claude turn's --allowedTools (D24): the agent file's tools minus
 *     every writing tool (no tools: line → Read, Glob, Grep, WebSearch, WebFetch, Skill), Edit/Write on its chat folder and
 *     its agent.json workdirs (relative rules: a Claude turn runs from the vault), the agenticos tools, and the rules
 *     allow.json (outside the vault, approvalDir) holds. The Chief of Staff's write rules are the duties' scope
 *     (duty-guard.js claudeTools), which never names a guarded file: instruction-guard denies those headless anyway.
 *   startTurn(vault, id, input, { env, spawn, cfg, dirs })  →  { row, queued, started, held }
 *     input { text, from = 'user' | 'agent:<id>' | 'routine:<slug>', ref, kind = 'user' }. Under the state lock: reap a
 *     dead worker's lock, append the row, queue the input, and start a worker only when no live one holds the lock and
 *     the session is not held (D29). An input from an agent carries the caller's AOS_AGENT_CHAIN and one more hop.
 *   runWorker(vault, id, { env, deps })  →  Promise<void>: one turn per queued input until the queue is empty or held.
 *     Each turn: the daily cap (agents.perDayUsd over agent:* rows), the host (a disabled or missing one, or a saved
 *     session of the other host, is a `cap` card and no spawn), then the host with headlessEnv plus AOS_AGENT_ID,
 *     AOS_AGENT_RUN, AOS_AGENT_CHAIN and AOS_AGENT_HOPS. Rows: `run` start, `text`, `step` (a tool call or a Codex patch),
 *     one `codex-blocked` card when Codex's automatic review declined an action (D12), `run` end; the ledger row
 *     agent:<id> from the host's cost; a runs.jsonl row.
 *   stopAgent(vault, id, { env, graceMs })  →  Promise<{ stopped, run, reaped, dropped }>: drops the queue, stops the
 *     running turn's host (SIGTERM, SIGKILL after graceMs), and reaps the lock if the worker is gone.
 *   reapIfDead(dir, { now })  →  the reaped lock record, or null. A lock whose pid is dead (or reused) goes now; one that
 *     cannot be read goes once it is STALE_LOCK_MS old. Its run gets a `run` end row `status: killed` unless it has one,
 *     a host that outlived its worker is stopped, and stray running.*.tmp files are swept.
 *   noteRow(vault, id, { kind, slug, status, text })  →  a `routine` or `team` row that starts no turn (D22).
 *   listThreads(vault)  →  each agent thread: running, queued, held, sessions, last row.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn: nodeSpawn } = require('child_process');
const AT = require('./agent-threads.js');
const T = require('./teams.js');
const H = require('./headless.js');
const fsx = require('./fsx.js');

const AGENT_JS = path.join(__dirname, '..', 'agent.js');
const DIRECT = 'direct';
const STALE_LOCK_MS = 10000;
const STOP_GRACE_MS = 5000;
const REAP_SCAN_ROWS = 500;
const ERR_TAIL = 4000;
const HOST_NAMES = { claude: 'Claude Code', codex: 'Codex' };
/** Tools that write (Bash can write anywhere): never in an agent's allowlist, whatever its file or allow.json says. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash']);
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Skill'];
/** The agenticos tools every agent turn may call without a card (D24: to-dos and notifications go through these). */
const AGENTICOS_TOOLS = ['todo_add', 'notify_post', 'recall', 'memory_search', 'memory_read'].map((n) => `mcp__plugin_agenticos_agenticos__${n}`);
/** Where no agent workdir may be: what decides what runs, and the runtime (write-areas.js's guarded and executable areas). */
const WORKDIR_DENY = ['brain/scripts/', 'brain/routines/', 'persona/teams/'];
const FROM_RE = /^(user|agent:[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}|routine:[a-zA-Z0-9][a-zA-Z0-9._-]{0,80})$/;
const REF_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const STATUS_RE = /^[a-z][a-z-]{0,30}$/;
const NOTE_KINDS = ['routine', 'team'];

const stamp = () => `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
const newRunId = () => `run_${stamp()}`;
const newCardId = () => `c_${stamp()}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }
/** An explicit finite, non-negative number (0 included), else the default (headless.js money). */
function money(v, d) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d; }
function defaultConfig() { return require('./config.js').loadConfig(); }

/** Each host's agents folder parent: { claudeDir, codexDir } (agents.js roots). */
function dirsFor(env = process.env, cfg = null) {
  const host = require('./host.js');
  return { claudeDir: path.resolve((cfg && cfg.claudeConfigDir) || host.claudeConfigDir(env)), codexDir: host.codexHome(env, cfg) };
}

function checkId(id) {
  if (typeof id !== 'string' || !T.AGENT_RE.test(id)) throw new T.UsageError(`bad agent id: ${id || '(none)'}`);
  return id;
}

/** Why the Chief of Staff cannot chat now, or null (D19). */
function personaOff(vault) {
  if (!fs.existsSync(path.join(vault, 'persona', 'IDENTITY.md'))) return 'the Chief of Staff is not set up (aos persona sets it up)';
  if (fs.existsSync(path.join(vault, 'persona', 'DISABLED'))) return 'the Chief of Staff is off (aos persona on turns it back on)';
  return null;
}

/** Why `id` has no agent to run, or null. */
function missingAgent(vault, id, dirs) {
  if (id === AT.PERSONA_ID) return personaOff(vault);
  const f = T.agentFiles(id, dirs);
  return f.claude || f.codex ? null : `no agent named ${id} in either host's agents folder`;
}

// ── who runs a turn ──

/** The first team seat (TEAM.md member) whose agent is `id` and whose provider is a host, or null. */
function seatOf(vault, id) {
  const root = T.teamsRoot(vault);
  for (const tid of T.listTeams(root)) {
    let t;
    try { t = T.readTeam(root, tid); } catch { continue; }
    const m = t.members.find((x) => x.agent === id && H.HOSTS.includes(x.provider));
    if (m) return { team: t, member: m };
  }
  return null;
}

/** The one host whose agent file is the agent's own (not an `aos agents sync` mirror), or null. */
function ownHost(files) {
  const A = require('./agent-translate.js');
  const native = H.HOSTS.filter((h) => files[h] && !A.readMarker(readText(files[h]) || '', h === 'claude' ? 'md' : 'toml'));
  return native.length === 1 ? native[0] : null;
}

/** The parsed agent file of `host`, or null. */
function readAgentFile(files, host) {
  const A = require('./agent-translate.js');
  const text = files[host] ? readText(files[host]) : null;
  if (!text) return null;
  const r = host === 'claude' ? A.readClaude(text) : A.readCodex(text);
  return r.ok ? r : null;
}

/** See the module comment. */
async function resolveAgent(vault, id, { cfg, env = process.env, dirs, deps = {} } = {}) {
  const c = cfg || defaultConfig();
  const d = dirs || dirsFor(env, c);
  const none = (reason, persona = false) => ({ host: null, bin: null, model: null, effort: null, home: null, agent: null, persona, reason });
  if (id === AT.PERSONA_ID) {
    const off = personaOff(vault);
    if (off) return none(off, true);
    // Chat turns are agent:persona rows under agents.perDayUsd (checked before this), not duties under persona.perDayUsd.
    const r = await H.resolveChief(c, { env, vault, spentToday: () => 0, loggedIn: deps.loggedIn, lookup: deps.lookup, candidates: deps.candidates });
    if (!r.host) return none(`the Chief of Staff has no host to run on (${(r.skipped || []).map((s) => `${s.host || 'any host'}: ${s.why}`).join('; ') || r.reason})`, true);
    return { host: r.host, bin: r.bin, model: r.model || null, effort: r.effort || null, home: r.home || null, agent: null, persona: true, reason: r.reason };
  }
  const files = T.agentFiles(id, d);
  if (!files.claude && !files.codex) return none(`no agent named ${id} in either host's agents folder`);
  const seat = seatOf(vault, id);
  const pinned = seat ? seat.member.provider : ownHost(files);
  const r = H.resolveRunner({ cfg: c, env, kind: 'agents', host: pinned || undefined, lookup: deps.lookup, candidates: deps.candidates });
  if (!r.host) {
    return none(pinned ? `${id} runs on ${pinned}${seat ? ` (its seat on the ${seat.team.id} team)` : ''}, and ${r.reason}` : `no host can run ${id}: ${r.reason}`);
  }
  if (r.host === 'claude' && !files.claude) return none(`${id} has no Claude Code agent file, which claude --agent needs (aos agents sync mirrors the Codex one)`);
  const S = require('./settings-schema.js');
  const hostsModel = (m) => typeof m === 'string' && m && m !== 'inherit' && (r.host === 'codex') === S.CODEX_MODELS.includes(m);
  const file = readAgentFile(files, r.host);
  const fileModel = file && file.model && file.model !== 'inherit' ? file.model : null;
  const str = (v) => (typeof v === 'string' && v ? v : null);
  const model = (seat && hostsModel(seat.member.model) ? seat.member.model : null) || fileModel
    || (r.host === 'codex' ? r.model : str(c.claude && c.claude.model));
  const efforts = r.host === 'codex' ? H.CODEX_EFFORTS : H.CROSS_CLAUDE_EFFORTS;
  const effort = seat && efforts.includes(seat.member.effort) ? seat.member.effort : null;
  return { host: r.host, bin: r.bin, model: model || null, effort, home: r.home || null, agent: id, persona: false, reason: seat ? `seat on ${seat.team.id}` : pinned ? 'its own host' : r.reason };
}

// ── what a turn may do (D24) ──

/** Why an agent.json workdir is left out, or null: a vault-relative folder that holds nothing guarded or executable. */
function workdirRefusal(rel) {
  const WA = require('./write-areas.js');
  const f = WA.fold(rel);
  for (const g of [...WA.GUARDED, WA.LEDGER, ...WORKDIR_DENY]) {
    const gr = WA.fold(g.replace(/\/$/, ''));
    if (f === gr || f.startsWith(`${gr}/`) || gr.startsWith(`${f}/`)) return `guarded (${g})`;
  }
  return null;
}

/** The agent's working folders from agent.json, vault-relative, each checked (Task 7's `set` writes them). */
function workdirsOf(vault, id) {
  const WA = require('./write-areas.js');
  const out = [];
  for (const w of AT.readAgentConfig(AT.threadDir(vault, id)).workdirs) {
    const v = WA.vaultRel(w);
    if (v.why || !v.rel || workdirRefusal(v.rel) || out.includes(v.rel)) continue;
    out.push(v.rel);
  }
  return out;
}

/** The agent file's tools, minus every writing tool (and its rule forms); no tools: line → READ_TOOLS. */
function agentTools(id, dirs) {
  const file = readAgentFile(T.agentFiles(id, dirs), 'claude');
  const tools = file && Array.isArray(file.tools) ? file.tools : READ_TOOLS;
  return tools.map((t) => String(t).trim()).filter((t) => t && !WRITE_TOOLS.has(t.split('(')[0].trim()));
}

/** allow.json's rules (an array of strings; Always on a card adds one, Task 5); a bare writing tool is never honoured. */
function allowRules(id, env) {
  let list;
  try { list = JSON.parse(fs.readFileSync(path.join(AT.approvalDir(id, env), 'allow.json'), 'utf8')); } catch { return []; }
  return Array.isArray(list) ? list.filter((r) => typeof r === 'string').map((r) => r.trim()).filter((r) => r && !WRITE_TOOLS.has(r)) : [];
}

/** See the module comment. `host` is the turn's: only a Claude turn takes an allowlist (Codex's sandbox is its guard). */
function allowedFor(vault, id, host = 'claude', { env = process.env, dirs } = {}) {
  checkId(id);
  const out = [];
  const add = (r) => { if (r && !out.includes(r)) out.push(r); };
  const own = (rel) => { add(`Edit(${rel}/**)`); add(`Write(${rel}/**)`); };
  if (id === AT.PERSONA_ID) {
    const G = require('../persona/duty-guard.js');
    for (const r of G.splitTools(G.claudeTools({ vault, tools: READ_TOOLS.join(',') }).allowed)) {
      add(r);
      if (r.startsWith('Edit(')) add(`Write(${r.slice(5)}`);
    }
    own(path.posix.join('persona', 'agents', id));
  } else {
    for (const t of agentTools(id, dirs || dirsFor(env))) add(t);
    own(path.posix.join('persona', 'agents', id));
    for (const rel of workdirsOf(vault, id)) own(rel);
  }
  for (const t of AGENTICOS_TOOLS) add(t);
  for (const r of allowRules(id, env)) add(r);
  return host === 'codex' ? [] : out;
}

/** A Codex turn's --add-dir folders (absolute, made when missing): the workdirs; for the Chief of Staff the duties' scope
 *  (persona/, whose guarded files instruction-guard protects, plus duty-guard's folders outside it). */
function codexDirsFor(vault, id) {
  const abs = (rel) => path.join(path.resolve(vault), ...rel.split('/'));
  const dirs = id === AT.PERSONA_ID
    ? [abs('persona'), ...require('../persona/duty-guard.js').codexDirs({ vault }).dirs]
    : workdirsOf(vault, id).map(abs);
  for (const d of dirs) { try { fs.mkdirSync(d, { recursive: true }); } catch { /* codex says so */ } }
  return [...new Set(dirs)];
}

// ── the lock ──

/** Remove running.*.tmp files a hard kill left mid-takeLock (never the one a live taker is writing: they are seconds old). */
function sweepTmp(dir, now) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!/^running\..+\.tmp$/.test(n)) continue;
    const p = path.join(dir, n);
    try { if (now - fs.statSync(p).mtimeMs > STALE_LOCK_MS) fs.unlinkSync(p); } catch { /* gone */ }
  }
}

function sameProcess(pid, start) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (!e || e.code !== 'EPERM') return false; }
  if (!Number.isFinite(start)) return true;
  const now = T.processStart(pid);
  return now === null || Math.abs(now - start) <= 2000;
}

function signal(pid, sig) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, sig); } catch { /* gone */ }
}

/** The `run` start and end rows of `run` in the thread's tail: { start, end } (null each when absent). */
function runRows(dir, run) {
  const { rows } = AT.readRows(dir, { last: REAP_SCAN_ROWS });
  const find = (phase) => rows.find((r) => r.kind === 'run' && r.phase === phase && r.run === run) || null;
  return { start: find('start'), end: find('end') };
}

/** A `run` end row and a runs.jsonl row for a turn nobody closed, unless the thread's tail already has its end. */
function closeRun(dir, run, { status, error }) {
  const { start, end } = runRows(dir, run);
  if (end) return false;
  const s = start || {};
  const row = AT.appendRow(dir, {
    kind: 'run', phase: 'end', from: s.from || path.basename(dir), run, host: s.host || null, model: s.model || null,
    session: s.session || null, usd: null, status, error,
  });
  T.appendJsonl(path.join(dir, 'runs.jsonl'), { schema: 1, ts: row.ts, run, agent: path.basename(dir), host: row.host, model: row.model, session: row.session, usd: null, status, error, ms: null });
  return true;
}

/** See the module comment. Call it under the state lock, so two senders never both close one run. */
function reapIfDead(dir, { now = Date.now() } = {}) {
  sweepTmp(dir, now);
  const info = AT.lockInfo(dir);
  if (!info || info.alive) return null;
  if (info.unreadable && !(Number.isFinite(info.mtimeMs) && now - info.mtimeMs > STALE_LOCK_MS)) return null;
  if (info.child && sameProcess(info.child, info.childStart)) signal(info.child, 'SIGTERM'); // a host that outlived its worker
  if (info.run) closeRun(dir, info.run, { status: 'killed', error: 'the worker stopped before the turn ended' });
  AT.releaseLock(dir);
  return info;
}

/** The lock's record while it is `run`'s, else null. */
function lockOf(dir, run) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'running.json'), 'utf8'));
    return rec && rec.run === run ? rec : null;
  } catch { return null; }
}

/** Hold the thread's state lock (updateState's) without rewriting state.json: every lock patch and a worker's release go
 *  under it, so a patch never recreates a lock just released, and two patches never drop each other's field. */
function underStateLock(dir, fn) { return T.withLock(path.join(dir, 'state.json'), fn); }

/** Merge `patch` into the lock while it is `run`'s: the host's pid (so `stop` and a reaper can reach it), a stop request.
 *  Call it under the state lock. */
function patchLock(dir, run, patch) {
  const rec = lockOf(dir, run);
  if (!rec) return; // the lock is gone: the turn is being stopped or reaped
  try { fsx.writeAtomic(path.join(dir, 'running.json'), JSON.stringify({ ...rec, ...patch })); } catch { /* best effort */ }
}

// ── send ──

/** Start the detached worker: `node agent.js --worker <id>`, outliving the caller (the app, a terminal, an MCP server). */
function spawnWorker(vault, id, { env = process.env, spawn = nodeSpawn } = {}) {
  const child = spawn(process.execPath, [AGENT_JS, '--worker', id], { detached: true, stdio: 'ignore', env: { ...env, AOS_VAULT: vault } });
  if (child && typeof child.on === 'function') child.on('error', () => { /* the input stays queued; the next send starts one */ });
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

/** See the module comment. Throws UsageError (a bad id, --from or --ref) or Refusal (no such agent). */
function startTurn(vault, id, input = {}, { env = process.env, spawn = nodeSpawn, cfg, dirs } = {}) {
  checkId(id);
  const text = String(input.text === undefined || input.text === null ? '' : input.text);
  if (!text.trim()) throw new T.UsageError('nothing to send');
  const from = input.from || 'user';
  if (!FROM_RE.test(from)) throw new T.UsageError(`bad --from: ${from} (user, agent:<id> or routine:<slug>)`);
  const ref = input.ref === undefined || input.ref === null || input.ref === '' ? null : String(input.ref);
  if (ref !== null && !REF_RE.test(ref)) throw new T.UsageError(`bad --ref: ${ref}`);
  const kind = input.kind || 'user';
  if (!AT.ROW_KINDS.includes(kind)) throw new T.UsageError(`bad row kind: ${kind}`);
  const why = missingAgent(vault, id, dirs || dirsFor(env, cfg || defaultConfig()));
  if (why) throw new T.Refusal(why);
  // A handoff keeps the caller's chain and adds a hop (D27, agents.maxHops); anything else starts a fresh chain.
  const relay = from.startsWith('agent:');
  const chain = relay ? String(env.AOS_AGENT_CHAIN || '') : '';
  const hops = relay ? (Number(env.AOS_AGENT_HOPS) || 0) + 1 : 0;
  const dir = AT.threadDir(vault, id);
  let row = null;
  let held = false;
  let started = false;
  // One critical section with the worker's pop: either this input is queued before the worker looks, or the worker has
  // released the lock and this starts the next one. The row goes in under it too, so rows and queue keep one order.
  AT.updateState(dir, (s) => {
    reapIfDead(dir);
    row = AT.appendRow(dir, { kind, from, text, ...(ref ? { ref } : {}) });
    s.queue.push({ row: row.id, kind, from, text, ref, chain, hops, ts: row.ts });
    held = !!s.held;
    started = !held && !AT.lockInfo(dir);
  });
  if (started) spawnWorker(vault, id, { env, spawn });
  return { row, queued: !started, started, held };
}

// ── the worker ──

/** The prompt a turn gets: the user's text as typed; a handoff or routine input says who sent it. */
function promptFor(input) {
  const text = String(input.text || '');
  if (!input.from || input.from === 'user') return text;
  return `From ${input.from}${input.ref ? ` (ref ${input.ref})` : ''}:\n\n${text}`;
}

/** Run the host; resolve when it exits. → { status, signal, error, stderr } */
function runHost(bin, argv, { cwd, env, stdin, spawn = nodeSpawn, onStdout, onSpawn, ctl = {} }) {
  return new Promise((resolve) => {
    const res = { status: null, signal: null, error: null, stderr: '' };
    let settled = false;
    const finish = () => { if (!settled) { settled = true; ctl.child = null; resolve(res); } };
    if (ctl.stopping) { res.signal = 'SIGTERM'; finish(); return; } // stopped before the host started: it never runs
    let child;
    // Claude gets no stdin: `claude -p` waits 3 s for data on a pipe. Codex reads its prompt from stdin.
    try { child = spawn(bin, argv, { cwd, env, stdio: [stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] }); } catch (e) { res.error = e; finish(); return; }
    ctl.child = child;
    if (child.pid && onSpawn) onSpawn(child.pid);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onStdout);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s) => { res.stderr = (res.stderr + s).slice(-ERR_TAIL); });
    child.on('error', (e) => { res.error = e; if (child.pid === undefined) finish(); });
    child.on('close', (code, sig) => { res.status = code; res.signal = sig; finish(); });
    if (stdin !== null) {
      child.stdin.on('error', () => { /* the host exited before it read its prompt */ });
      child.stdin.end(stdin);
    }
  });
}

function recordSpend(row, deps) {
  try { return (deps.recordSpend || require('../sdk/lib/spend-ledger.js').recordSpend)(row); } catch { return null; }
}
function spentToday(deps) {
  try { return Number((deps.spentToday || require('../sdk/lib/spend-ledger.js').agentSpendToday)()) || 0; } catch { return 0; }
}

/** One turn under the lock `run`. Writes every row it owes; throws only on a broken vault. */
async function runTurn(vault, id, dir, run, input, { env, deps }) {
  const cfg = deps.cfg || defaultConfig();
  const dirs = deps.dirs || dirsFor(env, cfg);
  const ctl = deps.ctl || {};
  const agents = (cfg && cfg.agents) || {};
  const say = (row) => AT.appendRow(dir, { from: id, ...row });
  const card = (type, title, body, extra = {}) => { const c = newCardId(); return say({ kind: 'card', type, id: c, card: c, title, body, ...extra }); };
  const label = id === AT.PERSONA_ID ? 'The Chief of Staff' : id;

  const perDay = money(agents.perDayUsd, 10);
  const spent = spentToday(deps);
  if (spent >= perDay) {
    return card('cap', 'Today\'s agent budget is spent', `Agent turns have spent $${spent.toFixed(2)} of $${perDay} today (agents.perDayUsd), so ${label} did not take this message. Raise the cap or send it again tomorrow.`);
  }
  const who = await resolveAgent(vault, id, { cfg, env, dirs, deps });
  if (!who.host) return card('cap', `${label} cannot run`, who.reason);
  const saved = AT.readState(dir).sessions[DIRECT];
  const savedHost = saved && H.HOSTS.includes(saved.host) ? saved.host : null;
  if (savedHost && savedHost !== who.host) {
    // Review focus 4: a host's session never resumes on the other host.
    return card('cap', `${label}'s conversation is on ${HOST_NAMES[savedHost]}`, `This conversation is a ${HOST_NAMES[savedHost]} session, and ${label} would run on ${HOST_NAMES[who.host]} now (${who.reason}); a ${HOST_NAMES[savedHost]} session never resumes on ${HOST_NAMES[who.host]}. Turn ${HOST_NAMES[savedHost]} back on (or sign in) to go on.`);
  }

  const session = savedHost && typeof saved.id === 'string' && saved.id ? saved.id : null;
  const newSession = !session && who.host === 'claude' ? crypto.randomUUID() : undefined;
  let built;
  try {
    const context = who.persona
      ? H.contextBlock({ state: readText(path.join(vault, 'persona', 'STATE.md')) })
      : H.contextBlock({ memory: readText(path.join(dir, 'MEMORY.md')) });
    let system = '';
    if (who.persona) system = readText(path.join(vault, 'persona', 'IDENTITY.md')) || '';
    else if (who.host === 'codex' && !session) system = require('./team-run.js').agentBody(id, dirs, 'codex'); // codex exec has no agent flag
    built = H.agentArgs(who.host, {
      agent: who.agent, persona: who.persona, system, prompt: promptFor(input), context, session, newSession, model: who.model, effort: who.effort,
      budget: who.host === 'claude' ? money(agents.perTurnUsd, 1) : undefined, allowed: who.host === 'claude' ? allowedFor(vault, id, 'claude', { env, dirs }) : [],
      cwd: who.host === 'claude' ? vault : dir, addDirs: who.host === 'codex' ? codexDirsFor(vault, id) : [],
    });
  } catch (e) {
    if (e instanceof T.Refusal) return card('cap', `${label} cannot run`, e.message);
    throw e;
  }

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  say({ kind: 'run', phase: 'start', run, host: who.host, model: who.model, session: session || newSession || null, input: input.row || null, ...(input.ref ? { ref: input.ref } : {}) });
  const chain = [...String(input.chain || '').split(',').map((s) => s.trim()).filter(Boolean), id].join(',');
  const childEnv = {
    ...H.headlessEnv(env, { codexHome: who.home }),
    AOS_AGENT_ID: id, AOS_AGENT_RUN: run, AOS_AGENT_CHAIN: chain, AOS_AGENT_HOPS: String(Number(input.hops) || 0),
  };
  const { createParser } = require('./session-events.js');
  const parser = createParser(who.host, { model: who.model });
  const seen = { tools: {}, declined: [], errors: [], usage: null, done: null, session };
  const handle = (events) => {
    for (const e of events) {
      if (e.kind === 'session' && e.id && e.id !== seen.session) {
        seen.session = e.id;
        AT.updateState(dir, (s) => { s.sessions[DIRECT] = { host: who.host, id: e.id }; });
      } else if (e.kind === 'text') say({ kind: 'text', text: e.text });
      else if (e.kind === 'tool') {
        if (e.id) seen.tools[e.id] = e.summary;
        say({ kind: 'step', tool: e.name, toolKind: e.toolKind, summary: e.summary, filePath: e.filePath || null });
      } else if (e.kind === 'patch') say({ kind: 'step', tool: 'apply_patch', toolKind: 'edit', summary: e.files.map((f) => f.path).join(', '), files: e.files });
      else if (e.kind === 'tool_result' && e.declined) {
        const what = (e.id && seen.tools[e.id]) || e.summary;
        if (what && !seen.declined.includes(what)) seen.declined.push(what);
        else if (!what && !seen.declined.length) seen.declined.push('an action');
      } else if (e.kind === 'usage') seen.usage = e;
      else if (e.kind === 'error') seen.errors.push(e.message);
      else if (e.kind === 'done') seen.done = e;
    }
  };
  const res = await runHost(who.bin, built.argv, {
    cwd: who.host === 'claude' ? vault : dir, env: childEnv, stdin: who.host === 'codex' ? built.stdin : null, spawn: deps.spawn, ctl,
    onStdout: (chunk) => handle(parser.push(chunk)),
    onSpawn: (pid) => { const childStart = T.processStart(pid); underStateLock(dir, () => patchLock(dir, run, { child: pid, childStart })); },
  });
  const stopped = res.signal || ctl.stopping || (lockOf(dir, run) || {}).stopping; // a host may exit cleanly on SIGTERM
  handle(parser.end());

  const ms = Date.now() - t0;
  const done = seen.done || {};
  const usage = seen.usage || {};
  const usd = typeof done.usd === 'number' ? done.usd : typeof usage.usd === 'number' ? usage.usd : null;
  const unfinished = 'the turn ended before the host finished it';
  const lastLine = (s) => String(s || '').trim().split('\n').filter(Boolean).pop() || null;
  let status = 'ok';
  let error = null;
  if (stopped) { status = 'killed'; error = `stopped (${res.signal || 'SIGTERM'})`; }
  else if (seen.declined.length) status = 'blocked';
  else if (res.error) { status = 'failed'; error = res.error.message; }
  else if (!done.ok) {
    status = 'failed';
    error = seen.errors.filter((m) => m !== unfinished).pop() || lastLine(res.stderr) || (res.status ? `exit ${res.status}` : unfinished);
  }
  if (seen.declined.length) {
    // D12: Codex cannot route an approval out, so a refusal ends the turn and the user continues it in Code.
    const sid = seen.session;
    card('codex-blocked', 'Codex stopped at an action that needs you', `Codex's automatic review declined: ${seen.declined.join('; ')}. Continue in Code${sid ? ` (codex resume ${sid})` : ''} to run it with your approval.`, sid ? { session: sid } : {});
  }
  if (usd !== null) {
    recordSpend({ feature: `agent:${id}`, provider: who.host, model: who.model || null, usd, inputTokens: usage.in === undefined ? null : usage.in, outputTokens: usage.out === undefined ? null : usage.out, ms }, deps);
  }
  say({ kind: 'run', phase: 'end', run, host: who.host, model: who.model, session: seen.session, usd, status, error, ms });
  T.appendJsonl(path.join(dir, 'runs.jsonl'), {
    schema: 1, ts: new Date().toISOString(), run, agent: id, host: who.host, model: who.model, session: seen.session, usd, status, error, ms,
    startedAt, from: input.from || 'user', input: input.row || null,
  });
  return null;
}

/** See the module comment. deps: { cfg, dirs, spawn (the host's), loggedIn, lookup, candidates, recordSpend, spentToday, ctl }.
 *  ctl.stopping (set by agent.js on SIGTERM) stops the current host and ends the worker after that turn. */
async function runWorker(vault, id, { env = process.env, deps = {} } = {}) {
  checkId(id);
  const dir = AT.threadDir(vault, id);
  const ctl = deps.ctl || {};
  for (;;) {
    if (ctl.stopping) return;
    const run = newRunId();
    let input = null;
    AT.updateState(dir, (s) => {
      reapIfDead(dir);
      if (s.held || !s.queue.length) return; // nothing to do, or the session is open in Code (D29): its close drains
      if (!AT.takeLock(dir, { run, agent: id })) return; // another worker has it and drains the queue
      input = s.queue.shift();
    });
    if (!input) return;
    try {
      await runTurn(vault, id, dir, run, input, { env, deps: { ...deps, ctl } });
    } catch (e) {
      // The worker broke inside a turn (the disk, a bug): close it so it never reads as working, or say it never started.
      try {
        if (runRows(dir, run).start) closeRun(dir, run, { status: 'failed', error: `the worker failed: ${e.message}` });
        else { const c = newCardId(); AT.appendRow(dir, { kind: 'card', type: 'cap', id: c, card: c, from: id, title: `${id} could not start this turn`, body: e.message }); }
      } catch { /* the disk is gone: a later reaper closes the run */ }
    } finally {
      underStateLock(dir, () => AT.releaseLock(dir, { run }));
    }
  }
}

// ── stop, note, list ──

/** See the module comment. */
async function stopAgent(vault, id, { graceMs = STOP_GRACE_MS, pollMs = 100 } = {}) {
  checkId(id);
  const dir = AT.threadDir(vault, id);
  if (!fs.existsSync(dir)) return { stopped: false, run: null, reaped: false, dropped: 0 };
  let dropped = 0;
  let reaped = null;
  let info = null;
  // One critical section: drop the queue, reap a dead lock, or mark a live one stopping before anything is signalled.
  AT.updateState(dir, (s) => {
    dropped = s.queue.length;
    s.queue = [];
    reaped = reapIfDead(dir);
    info = reaped ? null : AT.lockInfo(dir);
    if (info && info.alive && info.run) patchLock(dir, info.run, { stopping: true });
  });
  if (reaped) return { stopped: true, run: reaped.run || null, reaped: true, dropped };
  if (!info || !info.alive) return { stopped: false, run: null, reaped: false, dropped };
  const run = info.run;
  const childLive = info.child && sameProcess(info.child, info.childStart);
  if (childLive) signal(info.child, 'SIGTERM'); else signal(info.pid, 'SIGTERM');
  const gone = () => { const i = AT.lockInfo(dir); return !i || i.run !== run; };
  const wait = async (ms) => { const until = Date.now() + ms; while (!gone() && Date.now() < until) await sleep(pollMs); return gone(); };
  if (await wait(graceMs)) return { stopped: true, run, reaped: false, dropped };
  const i = AT.lockInfo(dir) || {};
  signal(i.child, 'SIGKILL');
  signal(i.pid, 'SIGKILL');
  await wait(Math.min(graceMs, 2000));
  AT.updateState(dir, () => { reaped = reapIfDead(dir); });
  return { stopped: gone(), run, reaped: !!reaped, dropped };
}

/** See the module comment. */
function noteRow(vault, id, { kind, slug, status, text } = {}) {
  checkId(id);
  if (!NOTE_KINDS.includes(kind)) throw new T.UsageError('note takes --kind routine or team');
  if (slug !== undefined && slug !== null && !SLUG_RE.test(slug)) throw new T.UsageError(`bad --slug: ${slug}`);
  if (status !== undefined && status !== null && !STATUS_RE.test(status)) throw new T.UsageError(`bad --status: ${status}`);
  if (!String(text || '').trim()) throw new T.UsageError('note needs -- <text>');
  return AT.appendRow(AT.threadDir(vault, id), { kind, from: slug ? `${kind}:${slug}` : kind, ...(slug ? { slug } : {}), ...(status ? { status } : {}), text: String(text) });
}

/** See the module comment. */
function listThreads(vault) {
  const root = path.join(vault, 'persona', 'agents');
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* none yet */ }
  return names.filter((n) => T.AGENT_RE.test(n)).sort().map((id) => {
    const dir = path.join(root, id);
    const st = AT.readState(dir);
    const lock = AT.lockInfo(dir);
    const last = AT.readRows(dir, { last: 1 }).rows[0] || null;
    const live = !!(lock && lock.alive);
    return { id, running: live, run: live ? lock.run || null : null, queued: st.queue.length, held: !!st.held, sessions: st.sessions, last: last ? { id: last.id, kind: last.kind, ts: last.ts } : null };
  });
}

module.exports = {
  resolveAgent, allowedFor, workdirsOf, workdirRefusal, startTurn, runWorker, stopAgent, reapIfDead, noteRow, listThreads,
  spawnWorker, promptFor, dirsFor, AGENT_JS, DIRECT, STALE_LOCK_MS, AGENTICOS_TOOLS, READ_TOOLS, WRITE_TOOLS, FROM_RE, NOTE_KINDS,
};
