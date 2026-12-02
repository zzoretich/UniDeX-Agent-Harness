'use strict';
/**
 * agent-ask.js — the Chief of Staff's handoffs and the agents' scoped writers (spec 2026-11-29-agents-chat §4.4, D8, D22,
 * D24, D25, D27, D31), behind four agenticos MCP tools (sdk/lib/agent-tools.js): agent_ask, agent_read, todo_add and
 * notify_post.
 *
 *   callerOf(env, { vault, cfg })  →  { id, via: 'turn' | 'session' } | null: who calls a tool. An agent turn is its
 *     AOS_AGENT_ID (set by the worker, agent-run.js, never by the model); any other headless job (a duty, a routine) is
 *     nobody; an interactive session is the Chief of Staff (`persona`, via session) while the persona is on, as it is
 *     injected there (D31; agent-run personaOff). Codex starts the server with only the variables its config names, so
 *     a Codex server knows its caller only when its registration forwards AGENT_ENV_VARS, which IDENTITY_MARKER=1 in
 *     its own env vouches for (cli/codex-host.js writes both together); without the marker there is no caller at all
 *     (identityGap says why), never a session's Chief of Staff.
 *   ask({ vault, caller, to, task, env, cfg, spawn, dirs, pollMs })  →  Promise<{ status: 'answered', text, ref, result } |
 *     { status: 'started', ref }>. Only the Chief of Staff (D22). Refused (T.Refusal), writing nothing: a `to` that is no
 *     agent id, itself, or no agent in either host's folder; a `to` already in the chain (D27: AOS_AGENT_CHAIN for a turn,
 *     the Chief of Staff alone for a session); a hop past agents.maxHops (the caller's AOS_AGENT_HOPS plus this one); an
 *     empty task or one over TASK_MAX. Then an `ask` row { to, task, ref, via } in the caller's thread, and the receiver's
 *     turn starts with an `asked` row as its input (agent-run startTurn: the chain, one more hop, via), run by a detached
 *     worker that writes the `answer` row to both threads when the turn ends, however it ends. ask polls the receiver's
 *     thread for that answer (a row from agent:<to> only: agent-run answerIn) up to agents.askTimeoutSec, reaping the
 *     receiver at each look (agent-run reapAgent), so a worker that died answers `killed` by the next look and a handoff
 *     queued behind it gets a worker; each look waits its poll, a reap or not; past it, under the caller's state lock (the
 *     one the worker checks the mark under), it looks once more in both threads and else marks the ref late in the
 *     caller's state.json (`asks: { <ref>: { to, late: true, at } }`, a week's marks kept), so the answer becomes a
 *     report-back turn (D25). `result` is the answer's status (ok, failed, killed, blocked).
 *     From the lead's own turn in a group chat (its AOS_AGENT_GROUP, agent-groups.js turnGroup; spec §4.6, G5) the
 *     handoff stays in the group: a `to` that is not a member is refused with the reason, a hop past agents.maxHops also
 *     puts a `run` row in the group's thread saying so (`status: max-hops`), the `ask` row (from agent:persona) goes in the
 *     group's thread and nowhere else (posted, with the member's input queued, under the group's send lock), the member's
 *     turn runs in its group:<g> session and posts there, and its `answer` row (from agent:<to>) is waited for there; a
 *     late one starts the lead's report-back turn in the group.
 *   awaitRow({ vault, id, find, deadline, env, deps, pollMs, dir })  →  Promise<row | null>: ask's wait, shared with
 *     run-routine (an agent routine waits for its turn's `routine` row, agent-run routineIn): find(<agent id's thread
 *     folder, or `dir`: a group's>) at each look the thread changed since the last, agent `id` reaped at every look
 *     (agent-run reapAgent with env and deps), each look waiting its poll; null once `deadline` (ms) has passed.
 *   readThread({ vault, caller, id, last })  →  the last min(last, READ_MAX) rows of an agent's thread, one line each:
 *     `<ts> <kind> <from>: <text>` (white space folded, cut at LINE_MAX; a torn line skipped). Only the Chief of Staff.
 *   addTodo({ vault, caller, text })  →  { line }: `- [ ] <text> #agent/<id>` as the last item under `## Open` in
 *     <vault>/TODO.md (after the last item and its indented lines), seeded with /todo's TODO_SEED when missing or empty;
 *     one line (each run of white space one space, invisible characters dropped: invisible.js), at most TODO_MAX
 *     characters, under the file's fsx lock, every other byte kept (line endings included). An #agent/ or #ws/ tag in the
 *     text that is not the caller's own #agent/<id> gets a full-width ＃ (U+FF03), so the To-Do tab never files the item
 *     under another agent or a workspace (a working folder is never in workspaces/, so no #ws/ tag is a caller's own).
 *     Only an agent turn.
 *   postNotice({ vault, caller, title, body, level, cfg, now, notify })  →  notifications.post's result, from the agent
 *     (its id, or that id as a sender slug when it is not one); title ≤ TITLE_MAX, body ≤ BODY_MAX, level (default info)
 *     and the rest checked by notifications.js. It writes as `aos notify post` does: an alert or breaking item raises the
 *     OS banner through `notify` (default watchdog.js osNotify, notify.js post's). Only an agent turn.
 *   identityGap(env)  →  why this server cannot know its caller (a Codex server without IDENTITY_MARKER), or null; the
 *     MCP tools refuse with it before anything else.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AT = require('./agent-threads.js');
const AR = require('./agent-run.js');
const T = require('./teams.js');
const fsx = require('./fsx.js');
const I = require('./invisible.js');

const TASK_MAX = 4000;
const READ_MAX = 50;
const READ_DEFAULT = 20;
const LINE_MAX = 4000;
const TODO_MAX = 500;
const TITLE_MAX = 120;
const BODY_MAX = 4000;
const POLL_MS = 500;
/** A late mark whose answer never came is dropped after a week. */
const LATE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The variables a worker sets on its turn's host (agent-run runTurn): the receiver's worker gets its own, never these. */
const TURN_ENV = ['AOS_AGENT_ID', 'AOS_AGENT_RUN', 'AOS_AGENT_CHAIN', 'AOS_AGENT_HOPS', 'AOS_AGENT_FROM', 'AOS_AGENT_HOST', 'AOS_AGENT_GROUP'];
/** What the agenticos server reads from its host's environment to know its caller: a worker's turn variables and the
 *  headless flag. A Codex registration forwards exactly these (`env_vars`, cli/codex-host.js, both install modes): all but
 *  AOS_AGENT_HOST, which only the approve tool reads, and approve is Claude Code's permission prompt, so a Codex server
 *  never needs it (without it, approve denies). */
const AGENT_ENV_VARS = ['AOS_HEADLESS', ...TURN_ENV.filter((v) => v !== 'AOS_AGENT_HOST')];
/** "1" in the server's own env when its Codex registration forwards AGENT_ENV_VARS (written with them, never alone). */
const IDENTITY_MARKER = 'AOS_MCP_IDENTITY';
/** Codex's tool_timeout_sec for the agenticos server: agent_ask may wait the schema's longest agents.askTimeoutSec
 *  (3600 s), plus a minute. */
const MCP_TOOL_TIMEOUT_SEC = 3660;
/** /todo's seed for a missing TODO.md (plugin/commands/todo.md; vault-template/TODO.md). */
const TODO_SEED = '# To-Do\n\nWritten by the Workbench To-Do tab and `/todo`. Tasks-plugin syntax: 📅 due date, ⏫ 🔼 🔽 priority, #tags.\n'
  + 'Ticking an item moves it to Done with its completion date (✅).\n\n## Open\n\n## Done\n';
const ITEM_RE = /^([-*]) \[([ xX])\] ?(.*)$/;
/** A tag that files a to-do under an agent or a workspace (as the To-Do tab reads a tag, hud/src/data/todos.ts TAG_RE:
 *  after the start or a space), in any case. */
const FILING_TAG = /(^| )#((?:agent|ws)\/[^\s#]*)/giu;
/** A tag's name as Obsidian reads it, folded: up to the first character a tag cannot hold (`#agent/x,` is agent/x). */
const tagName = (name) => /^[\p{L}\p{N}_/-]*/u.exec(name)[0].toLowerCase();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function defaultConfig() { return require('./config.js').loadConfig(); }

/** See the module comment. */
function identityGap(env = process.env) {
  if (env.AOS_HOST === 'codex' && env[IDENTITY_MARKER] !== '1') return 'Codex is not passing the agent\'s identity to the agenticos server yet; run `aos upgrade`.';
  return null;
}

/** See the module comment. */
function callerOf(env = process.env, { vault } = {}) {
  if (identityGap(env)) return null;
  const id = env.AOS_AGENT_ID;
  if (id) return T.AGENT_RE.test(id) ? { id, via: 'turn' } : null;
  if (env.AOS_HEADLESS === '1') return null;
  return vault && !AR.personaOff(vault) ? { id: AT.PERSONA_ID, via: 'session' } : null;
}

function chiefOnly(caller, what) {
  if (caller && caller.id === AT.PERSONA_ID) return;
  throw new T.Refusal(caller
    ? `only the Chief of Staff can ${what}; ${caller.id} cannot (D22): put what you need in your reply`
    : `only the Chief of Staff can ${what}, from its own chat turn or a session where it is on`);
}

function agentOnly(caller, what) {
  if (caller && caller.via === 'turn') return;
  throw new T.Refusal(`${what} works only in a background agent turn (aos agent); outside one, use /todo or aos notify`);
}

/** agents.askTimeoutSec, or its default. */
function askTimeoutSec(cfg) {
  const s = Number(((cfg && cfg.agents) || {}).askTimeoutSec);
  return Number.isFinite(s) && s > 0 ? s : 600;
}

/** The chain an ask comes from: a turn's AOS_AGENT_CHAIN (the worker ends it with the turn's own id), a session's
 *  Chief of Staff alone. */
function chainOf(caller, env) {
  const chain = caller.via === 'turn' ? String(env.AOS_AGENT_CHAIN || '').split(',').map((s) => s.trim()).filter((s) => T.AGENT_RE.test(s)) : [];
  if (!chain.includes(caller.id)) chain.push(caller.id);
  return chain;
}

/** h_<base36 ms><4 hex>, as card ids are c_… */
const newRef = () => `h_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;

/** What changes when a row is appended (or the file rewritten): a poll reads the rows only then. */
function threadStamp(dir) {
  try { const st = fs.statSync(path.join(dir, 'thread.jsonl')); return `${st.size}:${st.mtimeMs}`; } catch { return null; }
}

const answered = (row, ref) => ({ status: 'answered', text: String(row.text === undefined || row.text === null ? '' : row.text), ref, result: row.status || null });

/** See the module comment. */
async function awaitRow({ vault, id, find, deadline, env = process.env, deps = {}, pollMs = POLL_MS, dir: where } = {}) {
  const dir = where || AT.threadDir(vault, id);
  let seen = null;
  for (;;) {
    const stamp = threadStamp(dir);
    if (stamp !== seen) {
      seen = stamp;
      const row = find(dir);
      if (row) return row;
    }
    // An agent whose worker died writes nothing: reap it, so its `killed` row is in the next look (and what queued behind
    // it gets a worker). The sleep and the deadline hold all the same: a lock that cannot be removed reads as dead at
    // every look.
    try { AR.reapAgent(vault, id, { env, deps }); } catch { /* the next poll tries again */ }
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await sleep(Math.min(pollMs, left));
  }
}

/** See the module comment. */
async function ask({ vault, caller, to, task, env = process.env, cfg, spawn, dirs, pollMs = POLL_MS } = {}) {
  chiefOnly(caller, 'hand off work with agent_ask');
  const c = cfg || defaultConfig();
  const agents = (c && c.agents) || {};
  if (typeof to !== 'string' || !T.AGENT_RE.test(to)) throw new T.Refusal(`agent_ask needs an agent id to hand the task to (got ${JSON.stringify(String(to)).slice(0, 90)})`);
  if (to === caller.id) throw new T.Refusal('the Chief of Staff never hands work to itself: do it in this turn');
  const text = typeof task === 'string' ? task : '';
  if (!text.trim()) throw new T.Refusal('agent_ask needs a task');
  if (text.length > TASK_MAX) throw new T.Refusal(`the task is ${text.length} characters; agent_ask takes at most ${TASK_MAX}`);
  // The lead's turn in a group hands work to the group's members only, and the handoff stays in the group (G5).
  const GR = require('./agent-groups.js');
  const group = caller.via === 'turn' ? GR.turnGroup(vault, env) : null;
  if (group && !group.members.includes(to)) {
    throw new T.Refusal(`${to} is not a member of the group "${group.name}" (${group.id}): from a group, agent_ask hands work to its members only (${group.members.join(', ') || 'none yet'}); only the user adds one (aos agent group add)`);
  }
  const missing = AR.missingAgent(vault, to, dirs || AR.dirsFor(env, c));
  if (missing) throw new T.Refusal(missing);
  const chain = chainOf(caller, env);
  if (chain.includes(to)) throw new T.Refusal(`${to} is already in this handoff chain (${chain.join(' → ')}), so it is not asked again (D27): a receiver puts any question in its answer`);
  const hops = caller.via === 'turn' ? Math.max(0, Math.floor(Number(env.AOS_AGENT_HOPS) || 0)) : 0;
  const maxHops = Number.isInteger(agents.maxHops) && agents.maxHops > 0 ? agents.maxHops : 8;
  if (hops + 1 > maxHops) {
    const why = `this chain has taken ${hops} hop(s) and agents.maxHops is ${maxHops}, so ${to} is not asked`;
    if (group) GR.aosRow(vault, group.id, { status: 'max-hops', agent: to, error: `The chain stopped: ${why}.` });
    throw new T.Refusal(why);
  }

  const ref = newRef();
  const via = caller.via;
  // A group handoff's rows are all in the group's thread: the ask from agent:<lead>, the member's turn and its answer.
  const gdir = group ? AT.threadDir(vault, group.id, { group: true }) : null;
  const mine = gdir || AT.threadDir(vault, caller.id);
  const theirs = gdir || AT.threadDir(vault, to);
  const workerEnv = { ...env };
  for (const k of TURN_ENV) delete workerEnv[k];
  const post = () => {
    const asked = AT.appendRow(mine, { kind: 'ask', from: group ? `agent:${caller.id}` : caller.id, to, task: text, ref, via });
    try {
      AR.startTurn(vault, to, { kind: 'asked', from: `agent:${caller.id}`, ref, text, chain: chain.join(','), hops: hops + 1, via, ...(group ? { group: group.id, row: asked.id } : {}) }, { env: workerEnv, spawn, cfg: c, dirs });
    } catch (e) {
      AT.appendRow(mine, { kind: 'answer', from: `agent:${to}`, ref, text: `the handoff did not start: ${e.message}`, status: 'failed', via });
      throw e;
    }
  };
  // In a group, its row and the member's queue keep the group's order, as a message's do (agent-groups.js withSendLock).
  if (group) GR.withSendLock(group.id, env, post); else post();

  const deadline = Date.now() + askTimeoutSec(c) * 1000;
  const a = await awaitRow({ vault, id: to, dir: theirs, find: (dir) => AR.answerIn(dir, ref, to), deadline, env: workerEnv, deps: { workerSpawn: spawn, cfg: c, dirs }, pollMs });
  if (a) return answered(a, ref);
  let found = null;
  AT.updateState(AT.approvalDir(caller.id, env), (s) => {
    found = AR.answerIn(theirs, ref, to) || AR.answerIn(mine, ref, to);
    if (found) return;
    const now = Date.now();
    const asks = {};
    for (const [k, v] of Object.entries(plainObject(s.asks) ? s.asks : {})) {
      if (plainObject(v) && now - (Date.parse(v.at) || 0) < LATE_KEEP_MS) asks[k] = v;
    }
    asks[ref] = { to, late: true, at: new Date(now).toISOString() };
    s.asks = asks;
  });
  return found ? answered(found, ref) : { status: 'started', ref };
}

const fold = (v) => String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim();

/** A row's text for agent_read: its words, or for a row with none, what it records. */
function rowText(r) {
  switch (r.kind) {
    case 'ask': return `${r.to}: ${r.task}`;
    case 'answer': return `${r.status && r.status !== 'ok' ? `[${r.status}] ` : ''}${r.text}`;
    case 'card': return `${r.type || 'card'} card: ${r.title || ''}`;
    case 'decision': return `${r.choice} (${r.by}) on ${r.card}`;
    case 'run': return [r.phase, r.status, r.error].filter(Boolean).join(' ');
    case 'step': return r.summary || r.tool;
    default: return r.text;
  }
}

/** See the module comment. → the lines, oldest first ([] when there is no thread). */
function readThread({ vault, caller, id, last } = {}) {
  chiefOnly(caller, 'read an agent\'s thread with agent_read');
  if (typeof id !== 'string' || !T.AGENT_RE.test(id)) throw new T.Refusal(`agent_read needs an agent id (got ${JSON.stringify(String(id)).slice(0, 90)})`);
  const n = Math.min(Number.isInteger(last) && last > 0 ? last : READ_DEFAULT, READ_MAX);
  return AT.readRows(AT.threadDir(vault, id), { last: n }).rows.map((r) => {
    const text = fold(rowText(r));
    return `${fold(r.ts)} ${fold(r.kind)} ${fold(r.from)}: ${text.length > LINE_MAX ? `${text.slice(0, LINE_MAX)}…` : text}`;
  });
}

/** TODO.md's text with `line` as the last item under ## Open (the To-Do tab's addTodo, hud/src/data/todos.ts), keeping
 *  every other byte: a CRLF file gets a CRLF line, a file with no final newline gets none. */
function insertOpen(before, line) {
  const src = before && before.trim() ? before : TODO_SEED;
  const cr = src.includes('\r\n') ? '\r' : '';
  const lines = src.split('\n');
  const trailing = lines.length > 1 && lines[lines.length - 1] === '';
  if (trailing) lines.pop();
  const bare = (l) => l.replace(/\r$/, '');
  let at = lines.findIndex((l) => /^## Open\s*$/.test(l));
  if (at < 0) {
    while (lines.length && !bare(lines[lines.length - 1]).trim()) lines.pop();
    if (lines.length) lines.push(cr);
    lines.push(`## Open${cr}`);
    at = lines.length - 1;
  }
  let end = at + 1;
  for (let i = at + 1; i < lines.length && !/^## /.test(lines[i]); i++) {
    if (ITEM_RE.test(bare(lines[i])) || (/^[ \t]+\S/.test(lines[i]) && i === end)) end = i + 1;
  }
  lines.splice(end, 0, `${line}${cr}`);
  return lines.join('\n') + (trailing ? '\n' : '');
}

/** See the module comment. */
function addTodo({ vault, caller, text } = {}) {
  agentOnly(caller, 'todo_add');
  const raw = typeof text === 'string' ? text : '';
  if (raw.length > TODO_MAX) throw new T.Refusal(`the to-do is ${raw.length} characters; todo_add takes at most ${TODO_MAX}`);
  const own = `agent/${caller.id}`.toLowerCase();
  const body = I.strip(raw.replace(/\s+/g, ' ')).replace(/ {2,}/g, ' ').trim()
    .replace(FILING_TAG, (tag, before, name) => (tagName(name) === own ? tag : `${before}\uFF03${name}`));
  if (!body) throw new T.Refusal('todo_add needs text');
  const line = `- [ ] ${body} #agent/${caller.id}`;
  fsx.updateSync(path.join(vault, 'TODO.md'), (before) => insertOpen(before, line));
  return { line };
}

/** See the module comment. */
function postNotice({ vault, caller, title, body, level, cfg, now, notify = (t, m) => require('../persona/watchdog.js').osNotify(t, m) } = {}) {
  agentOnly(caller, 'notify_post');
  const NT = require('./notifications.js');
  const t = typeof title === 'string' ? title : '';
  if (t.length > TITLE_MAX) throw new T.Refusal(`the title is ${t.length} characters; notify_post takes at most ${TITLE_MAX}`);
  const b = body === undefined || body === null ? undefined : String(body);
  if (b !== undefined && b.length > BODY_MAX) throw new T.Refusal(`the body is ${b.length} characters; notify_post takes at most ${BODY_MAX}`);
  const from = NT.SENDER_RE.test(caller.id) ? caller.id : NT.slugify(caller.id, 40);
  try {
    return NT.post({ from, title: t, body: b, level: level === undefined || level === null ? 'info' : level }, { vault, cfg: cfg || defaultConfig(), now: now || new Date(), notify });
  } catch (e) {
    if (e && Array.isArray(e.errors)) throw new T.Refusal(e.message);
    throw e;
  }
}

module.exports = {
  callerOf, identityGap, ask, awaitRow, readThread, addTodo, postNotice, askTimeoutSec, insertOpen,
  TODO_SEED, TASK_MAX, READ_MAX, TODO_MAX, TITLE_MAX, BODY_MAX, TURN_ENV, AGENT_ENV_VARS, IDENTITY_MARKER, MCP_TOOL_TIMEOUT_SEC,
};
