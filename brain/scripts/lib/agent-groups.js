'use strict';
/**
 * agent-groups.js — group chats led by the Chief of Staff (spec 2026-11-29-agents-chat §4.1, §4.6, D14, D19, D21; the
 * controller's rulings G1-G8). A group lives in <vault>/persona/groups/<id>/ (agent-threads.js threadDir, group):
 *
 *   GROUP.md       `name` and `members` in frontmatter (`members: [a, b]`), written only by `aos agent group new|add|remove`
 *                  (the user's: refused headless) through duty-guard's accept, and one of duty-guard's guarded files, so a
 *                  duty or Codex turn that changes it has it put back (as a team's TEAM.md)
 *   thread.jsonl   the group's chat, appended by the runtime only
 *
 * The lead is always the Chief of Staff (`persona`): implicit, never in `members`, never added or removed. Members are
 * agents.json ids (`aos agents sync`'s cache). A group id follows the agent id rules (agent-manage.js newAgent: lowercase
 * letters, digits and hyphens, none of agent-run.js RESERVED_IDS) and is no agent's. Each member's turn in a group runs in
 * its own `group:<g>` session, queued behind its other turns, and writes its rows to the group's thread (agent-run.js).
 *
 *   readGroup(vault, g)  →  { id, name, members }; T.Refusal when there is no such group or its GROUP.md does not parse.
 *   routeGroup(text, group)  →  the ids a message goes to (G2): its @mentions of members (and of the lead, `@persona`), in
 *     the order named, each once; `@everyone` → the lead and every member; a mention of anyone else is ignored; none left
 *     → ['persona']. A mention is `@<id>` at the start or after a character that is not part of a word (any case; trailing
 *     dots, dashes and underscores fall away when the name is not a member's). Only a user's (or routine's) message is
 *     routed (sendGroup): an agent's post in the group never is, whatever it mentions.
 *   sendGroup(vault, g, { text, from, ref, only }, { env, spawn, cfg, dirs })  →  { row, targets, started, queued, held,
 *     noLead, failed } (G1): appends the input row to the group's thread and starts each target's turn in its group:<g>
 *     session (agent-run.js startTurn with `group` and the row's id), queued behind its running turn like any input. With
 *     no `only` (the composer's form) the input is the user's or a routine's and routeGroup picks the targets; a message
 *     routed to the lead while the Chief of Staff is off (D19, agent-run personaOff) gets a `run` row `status: no-lead`
 *     instead of a turn (G6), and a member that cannot take it (its agent file gone, a worker that would not start) a `run`
 *     row `status: failed` with the reason, and the send goes on to the next target (`failed` lists them). `only` (the
 *     per-member form, `send <member> --group`) hands that one member the message, from anyone FROM_RE takes, refused for a
 *     member not in the group, and throws when it cannot take it. Everything is checked before the row goes in, and the
 *     row and the queueing happen under the group's send lock (withSendLock).
 *   withSendLock(g, env, fn)  →  fn()'s result, holding group `g`'s send lock (<config home>/agenticos-groups/<g>/, beside
 *     the agents' control folders): one sender at a time appends its row and queues its targets, so every member's queue
 *     keeps the thread's order, as a direct thread's row and queue do under its agent's state lock. sendGroup and the
 *     lead's group handoff (agent-ask.js) take it; nothing holding an agent's state lock does.
 *   memberOf(vault, g, id)  →  the group, or T.Refusal when `id` is neither its lead nor one of its members.
 *   turnGroup(vault, env)  →  the group of the turn calling (AOS_AGENT_GROUP, which the worker sets on its host and a Codex
 *     registration forwards, agent-ask.js TURN_ENV), or null for a direct turn; T.Refusal when it names no group.
 *   groupContext(vault, group, { exclude })  →  the GROUP part of a group turn's <context> (G4, D33): a heading with the
 *     group's name and members, then its last CONTEXT_ROWS messages (user, text and ask rows, and an answer that did not
 *     end ok), oldest first, each `<speaker>: <text>` on one line (white space folded, invisible characters dropped, its
 *     <context> tags neutralised: headless.js neutralContext, cut at CONTEXT_LINE_MAX); `exclude` is the row the turn
 *     answers, which its prompt carries.
 *   movedOnNote(vault, g, id, moved)  →  the `moved-on` row, or null (D28 made visible, ruling N2): a user's message in
 *     group `g` moved agent `id` on from the open cards `moved` (agent-approve.js moveOn's); those in another of its chats
 *     (its own, another group) get one row here: "<agent> moved on from a card in <its chat | group <name>>". Each card's
 *     decision row is in the thread that holds it.
 *   groupNote(group, id)  →  the line a group turn's prompt opens with: where it is and, for the lead, whom it may ask.
 *   groupDenied(g)  →  a Claude group turn's extra --disallowedTools (G3): Edit and Write of the group's thread.jsonl and
 *     GROUP.md, so neither is ever a card to allow.
 *   aosRow(vault, g, { status, error, … })  →  a `run` row from `aos` with no run (`phase: end`, `run: null`), its words in
 *     `error`: a message no lead took (`no-lead`), a chain past agents.maxHops (`max-hops`, agent-ask.js), a member that
 *     could not take it (`failed`), a member this message moved on from a card in another chat (`moved-on`, agent-run.js
 *     startTurn, D28).
 *   newGroup(vault, g, { name, members, env, cfg, dirs }), addMember(vault, g, id, { env }), removeMember(vault, g, id,
 *     { env })  →  the group as written. All three are refused headless. new: a well-formed id (UsageError), not reserved,
 *     no agent's (an agent file on either host, an agents.json id, or a chat or control folder of one), no group's yet (a
 *     group exists once its GROUP.md does: the folder is made inside the guarded write, so a write refused or failed
 *     leaves nothing that holds the id); a name of 1 to NAME_MAX characters on one line; members comma-separated, none
 *     empty (UsageError), each an agents.json id and not the lead, each once. add: an agents.json id, not the lead nor
 *     `everyone` (which @everyone means), not in the group yet. remove: a member, never the lead.
 *   listGroups(vault, { env })  →  each group: { id, name, members, last: { id, kind, ts } | null, running, queued, stalled, stalledOn } (G8):
 *     `running` the lead and members whose live turn (its one-turn lock) serves this group, `queued` the inputs for this
 *     group waiting in their queues, `stalledOn` the lead and members whose inputs for it wait with no live or starting
 *     worker and no session held in Code, and `stalled` whether any do (final review F9); one whose GROUP.md does not parse says why in `error`. `aos agent list --json` reports
 *     them, so the HUD never reads a control folder.
 */
const fs = require('fs');
const path = require('path');
const AT = require('./agent-threads.js');
const T = require('./teams.js');
const fsx = require('./fsx.js');

const GROUP_FILE = 'GROUP.md';
/** How many messages a group turn's context carries (G4). */
const CONTEXT_ROWS = 30;
const CONTEXT_LINE_MAX = 2000;
/** How far back in the thread groupContext looks for its messages. */
const SCAN_ROWS = 500;
const EVERYONE = 'everyone';
const NAME_MAX = 60;
const CONTEXT_KINDS = ['user', 'text', 'ask', 'answer'];
/** @<name> at the start or after a character no id holds (nor @), so an @ inside a word (x@assistant) is no mention. */
const MENTION_RE = /(^|[^A-Za-z0-9._@-])@([A-Za-z0-9][A-Za-z0-9._-]{0,80})/g;
const ROUTED_FROM = /^(user|routine:[a-zA-Z0-9][a-zA-Z0-9._-]{0,80})$/;
const LEAD = AT.PERSONA_ID;

const AR = () => require('./agent-run.js');
const { neutralContext } = require('./headless.js');
const fold = (s) => String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim();
const label = (id) => (id === LEAD ? 'the Chief of Staff' : id);

/** A group id as agent-manage.js newAgent takes an agent's: teams.js AGENT_RE, lowercase letters, digits and hyphens. */
function checkGroupId(g) {
  if (typeof g !== 'string' || !T.AGENT_RE.test(g) || require('./skill-translate.js').codexName(g) !== g) {
    throw new T.UsageError(`bad group id: ${g || '(none)'} (lowercase letters, digits and hyphens, as an agent's)`);
  }
  return g;
}

/** persona/groups/<g>. Throws UsageError on a bad id. */
function groupDir(vault, g) { return AT.threadDir(vault, checkGroupId(g), { group: true }); }

/** The agent ids agents.json lists (routines-store.js agentIds). */
function agentIds(vault) {
  return require('./routines-store.js').agentIds(path.join(vault, 'brain', '_index', 'agents.json'));
}

function headless(env, what) {
  if (env && env.AOS_HEADLESS === '1') throw new T.Refusal(`${what} is refused headless: only the user changes a group (the Agents tab)`);
}

/** GROUP.md's text → { id, name, members }. Throws T.Refusal when it does not parse. */
function parseGroup(text, g) {
  let fm;
  try { fm = T.parseFrontmatter(text); } catch (e) { throw new T.Refusal(`group ${g}'s GROUP.md does not parse (${String(e.message).replace(/TEAM\.md/g, 'GROUP.md')})`); }
  // a name the runtime wrote is one line already; one written by hand (or a duty's) loses its invisible characters too
  const shown = fm.name === undefined || fm.name === null ? '' : fold(require('./invisible.js').strip(String(fm.name))).slice(0, NAME_MAX);
  const name = shown || g;
  const members = [];
  for (const m of Array.isArray(fm.members) ? fm.members : []) {
    const id = String(m);
    if (T.AGENT_RE.test(id) && id !== LEAD && !members.includes(id)) members.push(id);
  }
  return { id: g, name, members };
}

/** See the module comment. */
function readGroup(vault, g) {
  const file = path.join(groupDir(vault, g), GROUP_FILE);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') throw new T.Refusal(`no group ${g} (persona/groups/${g}/GROUP.md is missing; aos agent group new makes one)`);
    throw new T.Refusal(`group ${g}'s GROUP.md cannot be read (${e.message})`);
  }
  return parseGroup(text, g);
}

/** GROUP.md as the runtime writes it. */
function groupText(name, members) {
  return ['---', `name: ${T.formatScalar(name)}`, `members: [${members.join(', ')}]`, '---', '',
    'A group chat in the Agents tab, led by the Chief of Staff. `aos agent group add|remove` changes who is in it.', ''].join('\n');
}

/** fn(before) → GROUP.md's next text, written under its lock as the user's (duty-guard accept: a duty or Codex turn
 *  running meanwhile keeps it as the user's, and one that changed it refuses the write). */
function writeGroup(vault, g, env, fn) {
  const dir = groupDir(vault, g);
  const file = path.join(dir, GROUP_FILE);
  return require('../persona/duty-guard.js').accept({ vault, env, paths: [file] }, () => {
    fs.mkdirSync(dir, { recursive: true }); // only once nothing refused the write
    return fsx.updateSync(file, (before) => {
      const next = fn(before);
      parseGroup(next, g); // never a GROUP.md the reader would refuse
      return next;
    });
  });
}

/** A member id's shape (UsageError), and not the lead (T.Refusal). */
function checkMemberId(id) {
  if (typeof id !== 'string' || !T.AGENT_RE.test(id)) throw new T.UsageError(`bad member id: ${id || '(none)'}`);
  if (id === LEAD) throw new T.Refusal('the Chief of Staff leads every group: it is never a member to add or remove');
  return id;
}

/** One a group may take: an agents.json id that is not the lead, nor `everyone` (agent-run.js RESERVED_IDS: an agent made
 *  by hand with that name could never be mentioned alone). */
function checkJoiner(vault, id) {
  checkMemberId(id);
  if (id.toLowerCase() === EVERYONE) throw new T.Refusal('everyone is reserved: @everyone means the whole group, so no member has that name');
  if (!agentIds(vault).includes(id)) throw new T.Refusal(`${id} is not an agent in brain/_index/agents.json (aos agents sync refreshes it)`);
  return id;
}

function checkName(name) {
  const title = String(name === undefined || name === null ? '' : name).trim();
  if (!title || title.length > NAME_MAX || /[\0-\x1f\x7f-\x9f\u2028\u2029]/.test(String(name))) {
    throw new T.UsageError(`--name must be 1 to ${NAME_MAX} characters on one line, with no control character`);
  }
  return title;
}

/** --members: comma-separated agent ids, none empty (an empty value is none). */
function memberList(vault, raw) {
  if (raw === undefined || raw === null || String(raw) === '') return [];
  const parts = String(raw).split(',').map((s) => s.trim());
  if (parts.some((s) => !s)) throw new T.UsageError('--members takes agent ids separated by commas, none empty');
  for (const id of parts) checkMemberId(id);
  const out = [];
  for (const id of parts) if (!out.includes(checkJoiner(vault, id))) out.push(id);
  return out;
}

/** See the module comment. */
function newGroup(vault, g, { name, members, env = process.env, cfg, dirs } = {}) {
  headless(env, 'group new');
  checkGroupId(g);
  const title = checkName(name);
  if (AR().RESERVED_IDS.includes(g)) throw new T.Refusal(`${g} is reserved: the Chief of Staff's id, a name the vault reads as instructions, or a runtime folder under persona/`);
  const list = memberList(vault, members);
  const d = dirs || AR().dirsFor(env, cfg || AR().defaultConfig());
  const files = T.agentFiles(g, d);
  if (files.claude || files.codex || agentIds(vault).includes(g) || fs.existsSync(AT.threadDir(vault, g)) || fs.existsSync(AT.approvalDir(g, env))) {
    throw new T.Refusal(`${g} is an agent's id (or a removed agent's chat): a group needs a name no agent has`);
  }
  if (fs.existsSync(path.join(groupDir(vault, g), GROUP_FILE))) throw new T.Refusal(`a group named ${g} already exists (persona/groups/${g}/)`);
  writeGroup(vault, g, env, (before) => {
    if (before !== null) throw new T.Refusal(`a group named ${g} already exists (persona/groups/${g}/)`);
    return groupText(title, list);
  });
  return { id: g, name: title, members: list };
}

/** See the module comment. */
function addMember(vault, g, id, { env = process.env } = {}) {
  headless(env, 'group add');
  readGroup(vault, g);
  checkJoiner(vault, id);
  let out = null;
  writeGroup(vault, g, env, (before) => {
    const cur = parseGroup(before || '', g);
    if (cur.members.includes(id)) throw new T.Refusal(`${id} is already in ${g}`);
    out = { ...cur, members: [...cur.members, id] };
    return groupText(cur.name, out.members);
  });
  return out;
}

/** See the module comment. */
function removeMember(vault, g, id, { env = process.env } = {}) {
  headless(env, 'group remove');
  readGroup(vault, g);
  checkMemberId(id);
  let out = null;
  writeGroup(vault, g, env, (before) => {
    const cur = parseGroup(before || '', g);
    if (!cur.members.includes(id)) throw new T.Refusal(`${id} is not in ${g}`);
    out = { ...cur, members: cur.members.filter((m) => m !== id) };
    return groupText(cur.name, out.members);
  });
  return out;
}

/** See the module comment. */
function routeGroup(text, group) {
  const members = group && Array.isArray(group.members) ? group.members : [];
  const known = new Map([[LEAD, LEAD], ...members.map((m) => [m.toLowerCase(), m])]);
  const out = [];
  let everyone = false;
  for (const m of String(text || '').matchAll(MENTION_RE)) {
    let name = m[2].toLowerCase();
    while (name !== EVERYONE && !known.has(name) && /[._-]$/.test(name)) name = name.slice(0, -1);
    if (name === EVERYONE) { everyone = true; continue; }
    const id = known.get(name);
    if (id && !out.includes(id)) out.push(id);
  }
  if (everyone) return [LEAD, ...members];
  return out.length ? out : [LEAD];
}

/** See the module comment. */
function memberOf(vault, g, id) {
  const group = readGroup(vault, g);
  if (id !== LEAD && !group.members.includes(id)) {
    throw new T.Refusal(`${id} is not a member of the group ${g} (members: ${group.members.join(', ') || 'none yet'}; the Chief of Staff leads it)`);
  }
  return group;
}

/** See the module comment. */
function turnGroup(vault, env = process.env) {
  const g = env.AOS_AGENT_GROUP;
  if (g === undefined || g === null || g === '') return null;
  try { return readGroup(vault, g); } catch (e) { throw new T.Refusal(`this turn's group ${String(g).slice(0, 90)} cannot be read: ${e.message}`); }
}

/** A row's speaker in a group's context. */
function speaker(from) {
  if (from === 'user') return 'User';
  if (from === `agent:${LEAD}`) return 'Chief of Staff';
  if (typeof from === 'string' && from.startsWith('agent:')) return from.slice('agent:'.length);
  if (typeof from === 'string' && from.startsWith('routine:')) return `Routine ${from.slice('routine:'.length)}`;
  return null;
}

/** See the module comment. */
function groupContext(vault, group, { exclude } = {}) {
  const I = require('./invisible.js');
  const lines = [];
  for (const r of AT.readRows(groupDir(vault, group.id), { last: SCAN_ROWS }).rows) {
    if ((exclude && r.id === exclude) || !CONTEXT_KINDS.includes(r.kind)) continue;
    const who = speaker(r.from);
    if (!who) continue;
    let body = r.text;
    if (r.kind === 'ask') body = `(asks ${r.to}) ${r.task}`;
    else if (r.kind === 'answer') {
      if (!r.status || r.status === 'ok') continue; // its words are the member's own message, just above
      body = `(its answer ended ${r.status}) ${r.text}`;
    }
    const text = fold(neutralContext(I.strip(String(body === undefined || body === null ? '' : body))));
    if (text) lines.push(`${who}: ${text.length > CONTEXT_LINE_MAX ? `${text.slice(0, CONTEXT_LINE_MAX - 1)}…` : text}`);
  }
  const head = `"${neutralContext(group.name)}" (${group.id}): the Chief of Staff leads it; members: ${group.members.join(', ') || 'none yet'}. Its last messages, oldest first:`;
  return [head, ...lines.slice(-CONTEXT_ROWS)].join('\n');
}

/** See the module comment. */
function groupNote(group, id) {
  const where = `[The group chat "${group.name}": your reply is posted there for the group.`;
  if (id !== LEAD) return `${where}]`;
  return `${where} You lead it: hand a member work with agent_ask (its members: ${group.members.join(', ') || 'none yet'}).]`;
}

/** See the module comment. */
function groupDenied(g) {
  const rel = path.posix.join('persona', 'groups', checkGroupId(g));
  return ['thread.jsonl', GROUP_FILE].flatMap((f) => [`Edit(${rel}/${f})`, `Write(${rel}/${f})`]);
}

/** See the module comment. */
function aosRow(vault, g, fields) {
  return AT.appendRow(groupDir(vault, g), { kind: 'run', phase: 'end', run: null, from: 'aos', ...fields });
}

/** See the module comment. */
function movedOnNote(vault, g, id, moved) {
  const places = [];
  let n = 0;
  for (const m of moved || []) {
    if (!m || m.group === g) continue; // a card in this group: its own decision row is right here
    n++;
    let place = 'its chat';
    if (m.group) {
      let name = m.group;
      try { name = readGroup(vault, m.group).name; } catch { /* gone or broken: its id */ }
      place = `group ${name}`;
    }
    if (!places.includes(place)) places.push(place);
  }
  if (!n) return null;
  const who = label(id).charAt(0).toUpperCase() + label(id).slice(1);
  return aosRow(vault, g, { status: 'moved-on', agent: id, error: `${who} moved on from ${n === 1 ? 'a card' : `${n} cards`} in ${places.join(' and ')}` });
}

/** See the module comment. Throws UsageError (a bad id, sender, ref or nothing to send) or T.Refusal (no such group,
 *  `only` no member of it, unable to take a turn, or a message over 256 KB: agent-run.js messageCap, before its row). */
function sendGroup(vault, g, input = {}, opts = {}) {
  const R = AR();
  const group = readGroup(vault, g);
  const text = String(input.text === undefined || input.text === null ? '' : input.text);
  if (!text.trim()) throw new T.UsageError('nothing to send');
  R.messageCap(text); // refused before its row goes in: no member could take it
  const from = input.from || 'user';
  const ref = input.ref === undefined || input.ref === null || input.ref === '' ? null : String(input.ref);
  const only = input.only === undefined || input.only === null || input.only === '' ? null : R.checkId(String(input.only));
  if (only === null) {
    if (!ROUTED_FROM.test(from)) throw new T.UsageError(`a message to a group is from the user or a routine, not ${from}: an agent's post in a group wakes nobody`);
    if (ref !== null) throw new T.UsageError('--ref goes with send <member> --group only');
  } else {
    if (!R.FROM_RE.test(from)) throw new T.UsageError(`bad --from: ${from} (user, agent:<id> or routine:<slug>)`);
    if (ref !== null && !R.REF_RE.test(ref)) throw new T.UsageError(`bad --ref: ${ref}`);
    memberOf(vault, g, only);
    const why = R.missingAgent(vault, only, opts.dirs || R.dirsFor(opts.env || process.env, opts.cfg || R.defaultConfig()));
    if (why) throw new T.Refusal(why);
  }
  const targets = only ? [only] : routeGroup(text, group);
  return withSendLock(g, opts.env || process.env, () => {
    const row = AT.appendRow(groupDir(vault, g), { kind: 'user', from, text, ...(ref ? { ref } : {}) });
    const out = { row, targets, started: [], queued: [], held: [], noLead: null, failed: [] };
    for (const id of targets) {
      const off = id === LEAD && !only ? R.personaOff(vault) : null;
      if (off) {
        // D19, G6: the group has no lead until it is back; a member named with @ still gets its message
        aosRow(vault, g, { status: 'no-lead', error: `No lead took this message: ${off}. @-mention a member to reach it.` });
        out.noLead = off;
        continue;
      }
      try {
        const r = R.startTurn(vault, id, { kind: 'user', from, text, ref, group: g, row: row.id }, opts);
        (r.started ? out.started : r.held ? out.held : out.queued).push(id);
      } catch (e) {
        // A target that cannot take it (refused) or whose worker would not start: its row says why, and the next target
        // still gets the message, which is posted already.
        const why = e && e.message ? e.message : String(e);
        try { aosRow(vault, g, { status: 'failed', agent: id, error: `${label(id)} ${e instanceof T.Refusal ? 'did not get this message' : 'could not start on this message'}: ${why}` }); } catch { /* the thread is what broke: `failed` still says it */ }
        out.failed.push({ id, why });
        if (only) throw e;
      }
    }
    return out;
  });
}

/** See the module comment. */
function withSendLock(g, env, fn) {
  const dir = path.join(require('./host.js').aosConfigHome(env), 'agenticos-groups', checkGroupId(g));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return T.withLock(path.join(dir, 'send'), fn);
}

/** See the module comment. */
function listGroups(vault, { env = process.env } = {}) {
  const root = path.join(vault, 'persona', 'groups');
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; }
  const out = [];
  for (const id of names) {
    try { checkGroupId(id); } catch { continue; }
    if (!fs.existsSync(path.join(root, id, GROUP_FILE))) continue;
    let group;
    let error = null;
    try { group = readGroup(vault, id); } catch (e) { group = { id, name: id, members: [] }; error = e.message; }
    const last = AT.readRows(path.join(root, id), { last: 1 }).rows[0] || null;
    const running = [LEAD, ...group.members].filter((m) => {
      let lock = null;
      try { lock = AT.lockInfo(AT.approvalDir(m, env)); } catch { return false; }
      return !!(lock && lock.alive && lock.input && lock.input.group === id);
    });
    let queued = 0;
    const stalledOn = [];
    for (const m of [LEAD, ...group.members]) {
      try {
        const dir = AT.approvalDir(m, env);
        const st = AT.readState(dir);
        const mine = st.queue.filter((q) => q && q.group === id).length;
        queued += mine;
        // its inputs wait on a worker that is neither live nor starting, nor a session held in Code (final review F9)
        if (mine) { const lock = AT.lockInfo(dir); if (!(lock && lock.alive) && !AR().starting(st) && !AR().liveHold(st)) stalledOn.push(m); }
      } catch { /* no control folder yet */ }
    }
    out.push({ id, name: group.name, members: group.members, last: last ? { id: last.id, kind: last.kind, ts: last.ts } : null, running, queued, stalled: stalledOn.length > 0, stalledOn, ...(error ? { error } : {}) });
  }
  return out;
}

module.exports = {
  GROUP_FILE, CONTEXT_ROWS, CONTEXT_LINE_MAX, EVERYONE, NAME_MAX,
  checkGroupId, groupDir, readGroup, routeGroup, sendGroup, withSendLock, memberOf, movedOnNote, turnGroup, groupContext, groupNote, groupDenied, aosRow,
  newGroup, addMember, removeMember, listGroups,
};
