'use strict';
/**
 * agent-approve.js — approval cards for agent turns (spec 2026-11-29-agents-chat §4.3, D11, D21, D28). A Claude agent turn
 * runs with --permission-prompt-tool mcp__plugin_agenticos_agenticos__approve, so every tool call outside its allowlist
 * reaches the approve MCP tool (sdk/lib/agent-tools.js), which calls requestApproval: it writes the request and a card row
 * in the agent's chat, and waits for the answer, which only decide writes (`aos agent decide`, the HUD's buttons). decide
 * is refused headless, and every agent turn runs headless, so no agent answers its own card.
 *
 * The card files live in approvalDir(id)/cards/, outside the vault (D21), mode 0600, each created exclusively (a complete
 * temp file hard-linked into place: never seen half written, never written through a symlink) and read without following
 * one:
 *
 *   <card>.request.json  { schema, card, run, toolName, input, toolUseId, body, rule, from, started, expiresAt }, written once
 *                        by requestApproval; `body` is the card's body as its row shows it (an Allow's --expect is its
 *                        SHA-256), `rule` the exact rule Always would keep, or null when none may be kept. An
 *                        instructions card's (requestInstructions) is { schema, card, type: 'instructions', run, target,
 *                        text, rule: null, from, started, expiresAt }, a routine card's (requestRoutine) { schema, card,
 *                        type: 'routine', run, slug, name, schedule, agent, prompt, rule: null, from, started, expiresAt }.
 *                        decide's only source of truth: a Codex agent can rewrite its own thread.jsonl, so a thread row is
 *                        never trusted.
 *   <card>.json          the answer { choice: allow|always|deny, by: user|expired|moved-on|stopped|ended, at }. Whoever
 *                        creates it first decides the card, so it is answered once; a waiting tool allows only `by: user`
 *                        allow/always.
 *
 *   requestApproval({ vault, id, run, toolName, input, toolUseId, from, started, env, now, pollMs, cfg, cardTtlMs })
 *     → Promise<{ behavior: 'allow', updatedInput } | { behavior: 'deny', message }>, Claude Code's prompt-tool answer.
 *     `from` is the turn's input (AOS_AGENT_FROM): a user-started turn's card lives 24 h, any other's (a routine's, a
 *     handoff's, or one that does not say) agents.cardTtlMin minutes (D28). `now` is the clock (a function, or ms),
 *     `started` the card's start (now by default); `cardTtlMs`, a test's, replaces agents.cardTtlMin's lifetime for a card
 *     that is not a user-started turn's (the approve tool never passes it). On expiry it answers the card itself and
 *     appends a decision row. The
 *     card's body is the whole call as shown (shown(): runs of spaces and tabs collapsed, each line break shown as ⏎,
 *     invisible characters dropped, invisible.js); a call whose shown body passes BODY_MAX is denied with no card, as
 *     too long to review. A Bash call's description (the model's words) goes in the row's `detail`, shown the same way
 *     and cut at DETAIL_MAX, never in the body. A call to approve itself is denied.
 *   decide(vault, id, card, choice, { env, now, cfg, rule, expect, dirs, routines })  →  { card, choice, rule, kept, why,
 *     warning }. `id` is the thread the card is in (its owner's), never a row's `from`. Throws T.Refusal headless
 *     (AOS_HEADLESS=1), for an unknown card, an answered one, an expired one, `always` on a card with no rule, and
 *     `always` whose `rule` (the one the card showed, `--rule`) is not the request's (the card stays open); T.UsageError
 *     for a bad card id or choice, and
 *     `rule` with another choice. `always` keeps the request's rule in allow.json when ruleRefusal still passes it; when it
 *     no longer does, the card resolves as a one-time allow and its decision row says the rule was not kept. An approval
 *     card's allow may name the body the card showed (`expect`, `--expect`: its SHA-256, which the HUD always sends) and is
 *     then refused unless that is the request's body (a request written before it kept one: the body summary() builds from
 *     its call), so a row rewritten to show another call never gets the real one allowed; a plain allow (a user at a
 *     terminal) is the one-time allow it always was; `expect` with another choice is T.UsageError. An
 *     instructions card takes allow or deny. Its allow names the text the card showed (`expect`, `--expect`: the
 *     lowercase hex SHA-256 of the row's body, as the HUD renders it) and is refused unless that is the request's text, as
 *     `--rule` is for always; `expect` with another choice or card is T.UsageError. It writes the request's text through
 *     applyInstructions (→ { card, choice, type, target, applied, why, hosts }). The card is answered only once that write
 *     can go ahead: refused before it (a running duty changed the file, duty-guard accept), the card stays open. A write
 *     that fails after puts back every file it wrote, withdraws the answer (the card stays open, no decision row) and
 *     throws with the reason; only an answer that cannot be withdrawn leaves the card answered, its row saying why.
 *     A routine card takes allow or deny too, and its allow names the SHA-256 of the body its row carries (`expect`), which
 *     decide checks against routineBody built from the request's fields; it then runs `aos routines new` with those
 *     fields (cli/routines.js newRoutine, `routines.cli`: the copy aos upgrade puts beside the runtime, never one above
 *     brain/scripts; `routines.installSchedules` reaches its sync) → { card, choice, type, slug, agent, created, synced,
 *     why, log }. Refused before the write (the slug taken meanwhile, the agent gone from agents.json, no such CLI),
 *     the card stays open; a write that fails after the answer withdraws it, as an instructions card's does.
 *   requestInstructions({ vault, caller, id, text, env, now, cfg, dirs })  →  { card, target, expiresAt } (agents-chat D18,
 *     D33; MCP agent_instructions): an `instructions` card in the caller's thread, which carries the whole text, and its
 *     request in the caller's cards/. `id` (default the caller) may name another agent only for the Chief of Staff (D22);
 *     the Chief of Staff's own instructions change through a proposal. Refused (T.Refusal, nothing written) with no
 *     caller, for an id that is no agent or has no file of its own, over INSTRUCTIONS_MAX characters, or with nothing left
 *     once invisible characters go (invisible.js; line breaks and tabs stay). It waits for nothing: the card lives as long
 *     as an approval card of the same turn (a session's as a user-started one's), and a new user message withdraws it
 *     (moveOn, D28).
 *   requestRoutine({ vault, caller, name, schedule, prompt, env, now, cfg })  →  { card, slug, cadence, expiresAt }
 *     (agents-chat D13, §4.5; MCP routine_propose): a `routine` card in the caller's thread, for a prompt routine that
 *     runs as the caller (`persona` for the Chief of Staff), and its request in the caller's cards/. The name (one line,
 *     at most ROUTINE_NAME_MAX), the schedule (white space folded) and the prompt (line breaks and tabs kept, at most
 *     ROUTINE_PROMPT_MAX) lose their invisible characters first (invisible.js); the slug is the name's
 *     (routines-store slugFor: the next free one). Refused (T.Refusal, nothing written) with no caller, for an empty
 *     name or prompt, a name with no slug, and whatever the routines store refuses (routines-store check: the cron, the
 *     caller not in agents.json). It waits for nothing, and lives and is withdrawn as an instructions card is.
 *   routineBody(req)  →  the card's body, built from the request's fields alone: name, schedule (and its cadence), the
 *     agent it runs as, its file, then the prompt.
 *   applyInstructions(vault, target, text, { env, cfg, dirs })  →  the files written ({ host, file }): each of the target's
 *     own agent files (never an aos agents sync mirror, which the next sync rewrites from its source) with its
 *     instructions replaced and every other key kept (agent-translate.js withInstructions), read, rebuilt and written
 *     under duty-guard's accept, all or none (a write that fails puts back the files written before it); then the
 *     target's sessions are cleared, so its next turn starts a new one with them (D33).
 *   expireCards(vault, id, { now, cfg, env })  →  the card ids it expired: every pending request past its expiresAt gets
 *     an answer `by: expired` (a waiting tool returns) and a decision row. startTurn and decide call it.
 *   moveOn(vault, id, { now, env })  →  the cards it denied, { card, group } each (`group`: the group whose thread holds the
 *     card, else null): D28, a new user message answers every open card `by: moved-on`, in whichever of the agent's
 *     threads it is (its decision row goes where the card is). startTurn calls it for a `user` input, and a group
 *     message's notes the cards it moved on from elsewhere (agent-groups.js movedOnNote).
 *   stopCards(vault, id, run, { now, env, kinds, by })  →  the card ids it denied: every open card of turn `run` answered
 *     `by: stopped`, with its decision row (agent-run stopAgent, for the turn the user stops, and again once its host has
 *     exited or the wait for it after SIGKILL ended). It answers through the same create-once answer file as decide, so
 *     a stop and a decide racing on one card resolve it once. `kinds` limits it to those card types (an approval card's
 *     request names none: `approval`); `by: ended` is the worker's, once a turn's host has exited however it ended: its
 *     open approval cards, whose call can no longer take an answer, each get a decision row whose `note` says the turn
 *     ended (an instructions or routine card is answered after its turn by design, and stays open).
 *   pruneCards(id, { now, env })  →  the card ids it removed: a card whose answer is recorded (an answer or expiry) and
 *     whose request is older than PRUNE_MS (its `started`, else the request file's mtime) loses both files, the request
 *     first. startTurn calls it.
 *   ruleFor(toolName, input, vault)  →  the exact rule Always keeps (D11, Claude's allow-rule syntax), or null when none
 *     fits: Bash → Bash(<the command>), the exact command with no :* (commandRefusal must pass it); a file tool
 *     (FILE_TOOLS) → <Tool>(<path>), vault-relative inside the vault, //<absolute> outside it, never for a path holding
 *     * ? or [; approve itself → null; any other tool (an MCP tool, say) → its exact name.
 *   ruleRefusal(rule, { vault, id, env })  →  why allow.json may not hold `rule`, or null. The Always writer keeps only a
 *     rule it passes, and agent-run.js's allow.json reader drops the rest: a bare Write/Edit/MultiEdit/NotebookEdit/Bash;
 *     approve itself or the whole agenticos server; a rule argument holding ( ) , quotes, a backslash, a bracket or a
 *     newline (it would split the --allowedTools list); a Bash rule commandRefusal refuses (a prefix rule's :* among
 *     them); and a file rule whose path is a glob (* ? [), a name with no folder (Claude reads it as gitignore does, so it
 *     matches at any depth), has a .., a ~ or a dot-segment, is, holds or sits in a guarded area (agent-run
 *     areaRefusal: write-areas refusal(), the guarded, executable and instruction areas; write-areas instructionKind;
 *     brain/memory/feedback), what feeds every session (agent-run feedRefusal: brain/_index/, brain/memory/, and a file
 *     named CLAUDE.md, AGENTS.md, AGENTICOS.md or MEMORY.md at any depth, as no working folder may hold them), another
 *     agent's folder (its chat folder or persona/<name>/), a group chat, a team's folder
 *     (persona/teams/, for every agent, one named teams included), its own thread.jsonl, or outside the vault: the
 *     agenticos config, the approval state, duty-guard's snapshots, either host's config folder, or a folder holding the
 *     vault. A bare MCP tool name is fine.
 *   commandRefusal(command)  →  why a Bash command may not become an exact rule, or null: longer than BASH_MAX; a shell
 *     operator, expansion or wildcard (; & | < > $ ` * ? or a newline: Claude reads * in a Bash rule as a pattern); the
 *     rule-syntax characters above; an invisible character or white space other than U+0020 (pathRefusal refuses those in
 *     a file rule's path too); a word naming a path (a script the agent may be able to rewrite); a -C, --git-dir or
 *     --work-tree word (it runs in another folder); a leading variable assignment; a first word that runs whatever follows
 *     it (RUNNERS: a shell, env, sudo; INTERPRETER: python3.12, nodejs, tsx, Rscript, java and the like), a task runner
 *     that runs the folder's own files (TASK_RUNNERS: npm, make, cargo, pytest, uv, go and the like), awk or sed with a
 *     script file (-f), or aos; a word naming agent.js; or what duty-guard's DROP_BASH drops (git log/diff/show write with
 *     --output). Every agent Bash call starts at the vault root (agent-run.js sets CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR),
 *     where no agent writes, so a bare name never resolves to a file the agent wrote.
 *
 * A card posted by an agent's turn in a group chat (AOS_AGENT_GROUP, which the worker sets: agent-groups.js turnGroup; spec
 * §4.6, G3) goes in the group's thread instead, `from: agent:<id>` with `agent: <id>`, and its request records the group,
 * so every decision row on it (the user's, an expiry, a move-on, a stop) follows it there; `aos agent decide <id> <card>`
 * answers it as any of <id>'s cards, and its files stay in <id>'s cards/. A turn that names a group that cannot be read
 * posts no card (approve denies, the others refuse).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const AT = require('./agent-threads.js');
const AR = require('./agent-run.js');
const T = require('./teams.js');
const WA = require('./write-areas.js');
const fsx = require('./fsx.js');
const I = require('./invisible.js');

const CHOICES = ['allow', 'always', 'deny'];
/** agent-run's newCardId: c_<base36 ms><4 hex>; the app surface's CARD (app/src/shared/surfaces.ts) takes the same. */
const CARD_RE = /^c_[0-9a-z]{6,32}$/;
const USER_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MIN = 30;
/** An answered card's files are pruned once the card is this old (pruneCards). */
const PRUNE_MS = 7 * 24 * 60 * 60 * 1000;
/** The longest call a card shows (shown()); a longer one is denied unreviewed. */
const BODY_MAX = 2000;
/** Where a card cuts the model's own description of a Bash call (`detail`). */
const DETAIL_MAX = 300;
/** The longest command an exact Bash rule keeps. */
const BASH_MAX = 200;
/** The tools that write one file, and the input field that names it. */
const FILE_TOOLS = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const TOOL_RE = /^[A-Za-z0-9_-]{1,200}$/;
const RULE_RE = /^([A-Za-z0-9_-]{1,200})(?:\((.*)\))?$/;
/** What no rule argument holds: it would end the rule or split the --allowedTools list, or it is a gitignore escape/set. */
const ARG_BAD = /[(),"'`\\[\]{}\0\r\n]/;
/** Shell operators, expansions and wildcards: a command holding one is never an exact rule (Claude reads * as a pattern). */
const SHELL_META = /[;&|<>$`\n\r*?]/;
/** Glob characters: a file path holding one is never an exact rule. */
const GLOB = /[*?[]/;
/** First words that run whatever command or code follows them, or load it by name: never the start of an exact rule. */
const RUNNERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'env', 'sudo', 'doas', 'su', 'xargs', 'eval', 'exec', 'command',
  'builtin', 'nohup', 'nice', 'time', 'timeout', 'watch', 'parallel', 'ssh', 'python', 'python3', 'node', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua',
  'osascript', 'pwsh', 'source', '.', 'npx', 'bunx', 'uvx', 'pipx', 'busybox']);
/** Interpreters, matched by name with any version suffix: they run whatever script or code they are given. */
const INTERPRETER = /^(python[\d.]*|pythonw|ipython[\d.]*|pypy[\d.]*|node[\d.]*|nodejs|tsx|ts-node|deno|bun|ruby[\d.]*|perl[\d.]*|php[\d.]*|lua[\d.]*|luajit|rscript|tclsh[\d.]*|wish[\d.]*|swift|osascript|java|dotnet)$/;
/** Task runners that run the folder's own files (package.json scripts, a Makefile, tests, a build). */
const TASK_RUNNERS = new Set(['npm', 'yarn', 'pnpm', 'make', 'gmake', 'cargo', 'pytest', 'uv', 'go', 'gradle', 'mvn', 'rake', 'just', 'task']);
/** Text tools that run a script file given with -f (or --file). */
const SCRIPT_FILE_TOOLS = new Set(['awk', 'gawk', 'mawk', 'nawk', 'sed', 'gsed']);
/** The approve tool as each host names it, and the server-wide rules that would hold it: never keepable, never approved. */
const SELF_TOOLS = ['mcp__plugin_agenticos_agenticos__approve', 'mcp__agenticos__approve'];
const SELF_SERVERS = ['mcp__plugin_agenticos_agenticos', 'mcp__agenticos'];
/** The longest instructions an instructions card carries. */
const INSTRUCTIONS_MAX = 8000;
/** The longest prompt and name a routine card carries. */
const ROUTINE_PROMPT_MAX = 8000;
const ROUTINE_NAME_MAX = 120;
/** persona/ folders that are no agent's working folder (write-areas instructionKind's own exceptions). */
const PERSONA_SHARED = ['journal', 'proposals', 'flag-closer'];
const READ_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

class Unreadable extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** The clock as ms: a function's value, a Date's, a number, else now. */
function clock(now) {
  const v = typeof now === 'function' ? now() : now;
  if (v instanceof Date) return v.getTime();
  return typeof v === 'number' && Number.isFinite(v) ? v : Date.now();
}
function toMs(v, fallback) {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}
const iso = (ms) => new Date(ms).toISOString();
const label = (id) => (id === AT.PERSONA_ID ? 'The Chief of Staff' : id);
function defaultConfig() { return require('./config.js').loadConfig(); }

function checkId(id) {
  if (typeof id !== 'string' || !T.AGENT_RE.test(id)) throw new T.UsageError(`bad agent id: ${id || '(none)'}`);
  return id;
}
function checkCard(card) {
  if (typeof card !== 'string' || !CARD_RE.test(card)) throw new T.UsageError(`bad card id: ${card || '(none)'}`);
  return card;
}

// ── the card files ──

/** approvalDir(id)/cards (made 0700 with `make`); throws when it is a symlink or not a folder. */
function cardsDir(id, env = process.env, { make = false } = {}) {
  const dir = path.join(AT.approvalDir(checkId(id), env), 'cards');
  if (make) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let st;
  try { st = fs.lstatSync(dir); } catch (e) { if (e && e.code === 'ENOENT') return dir; throw e; }
  if (!st.isDirectory()) throw new Error(`${dir} is a symlink or not a folder: card files are never written through one`);
  return dir;
}
const requestFile = (dir, card) => path.join(dir, `${card}.request.json`);
const answerFile = (dir, card) => path.join(dir, `${card}.json`);

/** The JSON object in `file`, never read through a symlink; null when nothing is there. Throws Unreadable when the path
 *  holds a link, something other than a regular file, or no JSON object. */
function readJson(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e && e.code === 'ENOENT') return null; throw new Unreadable(`${file}: ${e.message}`); }
  if (!st.isFile()) throw new Unreadable(`${file} is a symlink or not a regular file`);
  let fd;
  try { fd = fs.openSync(file, READ_NOFOLLOW); } catch (e) { throw new Unreadable(`${file}: ${e.message}`); }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Unreadable(`${file} is not a regular file`);
    const v = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!v || typeof v !== 'object') throw new Unreadable(`${file} holds no JSON object`);
    return v;
  } catch (e) {
    throw e instanceof Unreadable ? e : new Unreadable(`${file}: ${e.message}`);
  } finally { fs.closeSync(fd); }
}

/** Whether anything (a file, a link, a folder) is at `file`. */
function taken(file) {
  try { fs.lstatSync(file); return true; } catch (e) { return !(e && e.code === 'ENOENT'); }
}

/** Create `file` holding `data` (0600) only when nothing is at that path, a symlink included: a complete temp file is
 *  hard-linked into place, which fails when the name is taken. → false when it was. */
function createOnce(file, data) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  } finally { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
}

/** The ids of the cards with a request file in `dir` (each a CARD_RE id); [] when there is no such folder. */
function requested(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.map((n) => (/^(c_[0-9a-z]+)\.request\.json$/.exec(n) || [])[1]).filter((card) => card && CARD_RE.test(card));
}

/** The pending requests: a readable request with no answer yet, oldest first. */
function pending(id, env) {
  const dir = cardsDir(id, env);
  const out = [];
  for (const card of requested(dir)) {
    if (taken(answerFile(dir, card))) continue;
    let req = null;
    try { req = readJson(requestFile(dir, card)); } catch { /* not ours to read */ }
    if (req && req.card === card) out.push(req);
  }
  return out.sort((a, b) => toMs(a.started, 0) - toMs(b.started, 0));
}

/** Where a card of agent `id`'s turn goes (see the module comment): agent-run.js threadOf for the group of the turn (a
 *  turn's own env: an interactive session has none). Throws T.Refusal when the turn names a group that cannot be read. */
function cardThread(vault, id, env) {
  const g = require('./agent-groups.js').turnGroup(vault, env);
  return AR.threadOf(vault, id, g ? g.id : null);
}

/** Append a decision row where the card is (threadOf for the request's group, else agent `id`'s thread); a thread that
 *  cannot be written loses the row, never the answer (the answer file decides). */
function decisionRow(vault, id, row, req = null) {
  try {
    const at = AR.threadOf(vault, id, req && typeof req.group === 'string' ? req.group : null);
    return AT.appendRow(at.dir, { kind: 'decision', from: row.by === 'user' ? 'user' : 'aos', ...row, ...at.tag });
  } catch (e) { return { error: e.message }; }
}

/** Answer a pending card deny `by` (expired, moved-on, stopped, ended) unless an answer landed first; its decision row
 *  (with `note`, when given) when it did not. */
function closeCard(vault, id, dir, req, by, t, note = null) {
  if (!createOnce(answerFile(dir, req.card), `${JSON.stringify({ choice: 'deny', by, at: iso(t) })}\n`)) return false;
  decisionRow(vault, id, { card: req.card, choice: 'deny', by, run: req.run || null, tool: req.toolName || null, ...(req.type ? { type: req.type } : {}), ...(note ? { note } : {}) }, req);
  return true;
}

/** D28: how long a card lives. A user-started turn's 24 h; any other's agents.cardTtlMin minutes (1-1440, else 30), or
 *  `unattendedMs` when a test gives one (requestApproval's cardTtlMs: a card that expires in seconds, on its own clock). */
function cardTtlMs(from, cfg, unattendedMs) {
  if (from === 'user') return USER_TTL_MS;
  if (typeof unattendedMs === 'number' && Number.isFinite(unattendedMs) && unattendedMs > 0) return unattendedMs;
  const m = cfg && cfg.agents && cfg.agents.cardTtlMin;
  return (Number.isInteger(m) && m >= 1 && m <= 1440 ? m : DEFAULT_TTL_MIN) * 60 * 1000;
}
const spell = (ms) => (ms >= 2 * 3600000 ? `${Math.round(ms / 3600000)} h` : `${Math.round(ms / 60000)} min`);

// ── rules ──

/** The vault as configured and its realpath. */
function forms(dir) {
  const abs = path.resolve(dir);
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { /* not there */ }
  return real === abs ? [abs] : [abs, real];
}

/** Whether absolute `p` is `d` or inside it, segment by segment and folded (APFS is case- and normalization-blind). */
function under(p, d) {
  const ps = path.resolve(p).split('/');
  const ds = path.resolve(d).split('/').filter((s, i) => s || i === 0);
  if (ds.length === 1 && ds[0] === '') return true; // d is /
  return ps.length >= ds.length && ds.every((s, i) => WA.fold(s) === WA.fold(ps[i]));
}

/** `abs` relative to the vault (POSIX, '' for the vault itself), or null when it is outside. */
function vaultRelOf(abs, vault) {
  for (const v of forms(vault)) {
    if (under(abs, v)) return path.resolve(abs).split('/').slice(path.resolve(v).split('/').length).join('/');
  }
  return null;
}

/** Whether a rule's text holds what a card cannot show as it is: an invisible character (invisible.js), or white space
 *  other than U+0020 (a tab, a no-break space), which Claude would match as typed. */
const unseen = (text) => I.hasInvisible(text) || /[^\S ]/.test(text);
const UNSEEN = 'it holds an invisible character or white space other than a plain space';

/** See the module comment. */
function commandRefusal(command) {
  const raw = typeof command === 'string' ? command : '';
  const c = raw.trim();
  if (!c) return 'no command';
  if (c.length > BASH_MAX) return `longer than ${BASH_MAX} characters`;
  if (SHELL_META.test(c)) return 'it holds a shell operator, an expansion or a wildcard (; & | < > $ ` * ? or a newline)';
  if (ARG_BAD.test(c)) return 'it holds ( ) , a quote, a backslash or a bracket';
  if (unseen(raw)) return UNSEEN;
  const words = c.split(/\s+/);
  const first = words[0].toLowerCase(); // APFS finds BASH as bash
  if (words.some((w) => w.includes('/'))) return 'it names a path (a script or program the agent may be able to rewrite)';
  if (words.some((w) => w === '-C' || /^--(git-dir|work-tree)\b/.test(w))) return 'it runs in another folder (-C, --git-dir, --work-tree)';
  if (first.includes('=')) return 'it starts with a variable assignment';
  if (RUNNERS.has(first) || INTERPRETER.test(first)) return `${words[0]} runs whatever follows it`;
  if (TASK_RUNNERS.has(first)) return `${words[0]} runs the folder's own files (scripts, a Makefile, tests)`;
  if (SCRIPT_FILE_TOOLS.has(first) && words.slice(1).some((w) => /^-[A-Za-z]*f/.test(w) || w.startsWith('--file'))) return `${words[0]} -f runs a script file`;
  if (first === 'aos') return 'aos runs the runtime itself';
  if (words.some((w) => /agent\.js/i.test(w))) return 'it names agent.js, the runtime\'s agent runner';
  if (require('../persona/duty-guard.js').DROP_BASH.test(`Bash(${words.join(' ').toLowerCase()})`)) return 'git log, diff and show can write files (--output)';
  return null;
}

/** See the module comment. */
function ruleFor(toolName, input, vault) {
  const inp = input && typeof input === 'object' ? input : {};
  if (SELF_TOOLS.includes(toolName)) return null;
  if (toolName === 'Bash') {
    const c = typeof inp.command === 'string' ? inp.command.trim() : '';
    return commandRefusal(c) ? null : `Bash(${c})`;
  }
  if (own(FILE_TOOLS, toolName)) {
    const p = inp[FILE_TOOLS[toolName]];
    if (typeof p !== 'string' || !p.trim() || p.includes('\0') || p.startsWith('~') || GLOB.test(p)) return null;
    const abs = path.resolve(vault, p); // a relative path is the vault's: a Claude turn runs from it
    const rel = vaultRelOf(abs, vault);
    if (rel === '') return null;
    return `${toolName}(${rel === null ? `/${abs}` : rel})`;
  }
  return typeof toolName === 'string' && TOOL_RE.test(toolName) ? toolName : null;
}

/** Why a vault-relative file rule path is refused (see the module comment), or null. */
function relRefusal(raw, id) {
  const rel = String(raw).replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!rel || rel === '.') return 'the whole vault';
  const segs = rel.split('/');
  if (segs.some((s) => s.startsWith('.'))) return 'a dot-folder or dot-file (host settings live in them)';
  if (segs[0].startsWith('~')) return 'a ~ path (Claude reads it from a home folder)';
  if (segs.length === 1) return `${rel} is at the vault root, and a rule with no folder matches that name in every folder`;
  const f = segs.join('/');
  const guarded = AR.areaRefusal(f);
  if (guarded) return guarded;
  const kind = WA.instructionKind(f);
  if (kind) return `a guarded instruction file (${kind})`;
  const ff = WA.fold(f).split('/');
  if (['brain', 'memory', 'feedback'].every((s, i) => i >= ff.length || ff[i] === s)) return 'it holds the feedback rules';
  const feed = AR.feedRefusal(f, { names: true }); // brain/_index, brain/memory, a nested CLAUDE.md…: as a working folder is
  if (feed) return feed;
  if (ff[0] !== 'persona') return null;
  const me = WA.fold(id);
  if (ff[1] === 'groups') return 'a group chat, which only the runtime writes';
  if (ff[1] === 'teams') return 'a team\'s board, channels or dispatch markers, which only the runtime writes';
  if (ff[1] === 'agents') {
    if (ff.length === 2) return 'it holds every agent\'s chat';
    if (ff[2] !== me) return 'another agent\'s folder';
    if (ff.length === 3 || ff[3] === 'thread.jsonl') return 'the agent\'s thread, which only the runtime writes';
    return null;
  }
  if (!PERSONA_SHARED.includes(ff[1]) && !ff[1].includes('.') && ff[1] !== me) return 'another agent\'s folder';
  return null;
}

/** The places outside the vault no Always rule may reach: [absolute path, what lives there]. */
function protectedAbs(env) {
  const H = require('./host.js');
  const home = H.aosConfigHome(env);
  const out = [[path.join(home, 'agenticos.json'), 'the agenticos config'], [path.join(home, 'agenticos-agents'), 'the agents\' approval state'],
    [path.join(home, 'agenticos-duty-guard'), 'duty-guard\'s snapshots']];
  for (const [dir, what] of [[() => H.claudeConfigDir(env), 'Claude Code\'s config folder'], [() => H.codexHome(env), 'Codex\'s home']]) {
    try { out.push([dir(), what]); } catch { /* not resolvable here */ }
  }
  return out;
}

/** Why an absolute file rule path is refused, or null. */
function absRefusal(abs, vault, id, env) {
  const rel = vaultRelOf(abs, vault);
  if (rel !== null) return relRefusal(rel, id);
  const fixed = path.posix.normalize(abs);
  if (fixed === '/') return 'the whole disk';
  if (forms(vault).some((v) => under(v, fixed))) return 'it holds the vault';
  for (const [p, what] of protectedAbs(env)) {
    if (forms(p).some((x) => under(fixed, x) || under(x, fixed))) return `${what} is there`;
  }
  return null;
}

/** Why a file rule's path is refused, or null. Claude reads //p as absolute, ~/p from home, /p from its settings root and
 *  p from the turn's folder (the vault); a /p rule must pass both readings it could have. */
function pathRefusal(raw, vault, id, env) {
  const p = String(raw).trim();
  if (!p) return 'no path';
  if (unseen(String(raw))) return UNSEEN;
  if (p.startsWith('!')) return 'a negated pattern';
  if (GLOB.test(p)) return 'a glob (* ? [): an Always rule names one exact file (a working folder gives an agent a folder)';
  if (p.split('/').includes('..')) return 'a path with ..';
  if (p.startsWith('//')) return absRefusal(path.posix.normalize(p.slice(1)), vault, id, env);
  if (p === '~' || p.startsWith('~/')) return absRefusal(path.join(os.homedir(), p.slice(2)), vault, id, env);
  if (p.startsWith('/')) return absRefusal(path.posix.normalize(p), vault, id, env) || relRefusal(p.slice(1), id);
  return relRefusal(p, id);
}

/** See the module comment. */
function ruleRefusal(rule, { vault, id, env = process.env } = {}) {
  if (typeof rule !== 'string') return 'not a rule';
  const m = RULE_RE.exec(rule.trim());
  if (!m) return 'not a rule';
  const [, tool, arg] = m;
  if (SELF_TOOLS.includes(tool) || SELF_SERVERS.includes(tool)) return 'the approval tool itself is never allowed without a card';
  if (arg === undefined) return AR.WRITE_TOOLS.has(tool) ? `a bare ${tool} rule allows every ${tool} call` : null;
  if (ARG_BAD.test(arg)) return 'its argument holds ( ) , a quote, a backslash, a bracket or a newline';
  if (tool === 'Bash') return commandRefusal(arg);
  if (own(FILE_TOOLS, tool)) return pathRefusal(arg, vault, checkId(id), env);
  return null;
}

/** allow.json's strings (missing, unreadable or a symlink reads as none). */
function readAllow(file) {
  let v = null;
  try { v = readJson(file); } catch { /* unreadable: none */ }
  return Array.isArray(v) ? v.filter((r) => typeof r === 'string') : [];
}

/** Add `rule` to allow.json once, atomically, 0600, under its lock (0600, in a folder made 0700). */
function keepRule(id, rule, env) {
  const file = path.join(AT.approvalDir(id, env), 'allow.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  T.withLock(file, () => {
    const list = readAllow(file);
    if (!list.includes(rule)) list.push(rule);
    fsx.writeAtomic(file, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
  }, { mode: 0o600 });
}

// ── asking and answering ──

/** Text as a card shows it: every line break (\r\n, \r, \n, U+0085, U+2028, U+2029) is ⏎, so command breaks stay
 *  visible; each run of other whitespace is one space; invisible characters (invisible.js) are dropped, so nothing hides
 *  behind blank space or reordered text. Each line break counts, so a call padded with blank lines grows past BODY_MAX. */
function shown(text) {
  const flat = String(text)
    .replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n/g, ' ⏎ ');
  return I.strip(flat).replace(/ {2,}/g, ' ').trim();
}

/** The card's body: the whole call, shown. Bash: the command; a file tool: the path and how much new text it writes;
 *  any other tool: its input as JSON. The caller denies a body longer than BODY_MAX. */
function summary(toolName, input, vault) {
  const s = (v) => (typeof v === 'string' ? v : '');
  let text;
  if (toolName === 'Bash') text = s(input.command);
  else if (own(FILE_TOOLS, toolName)) {
    const p = s(input[FILE_TOOLS[toolName]]);
    const rel = p && !p.includes('\0') ? vaultRelOf(path.resolve(vault, p), vault) : null;
    const edits = Array.isArray(input.edits) ? input.edits : null;
    const size = edits ? edits.reduce((n, e) => n + s(e && e.new_string).length, 0) : (s(input.content) || s(input.new_string) || s(input.new_source)).length;
    text = `${rel || p} (${edits ? `${edits.length} edits, ` : ''}${size} characters of new text)`;
  } else {
    try { text = JSON.stringify(input); } catch { text = ''; }
  }
  return shown(text || toolName);
}

const deny = (message) => ({ behavior: 'deny', message });

/** The prompt-tool answer an answer file means. Only the user's allow or always lets the call through. */
function answerFor(a, req, input) {
  const tool = req.toolName;
  if (a.by === 'user' && (a.choice === 'allow' || a.choice === 'always')) return { behavior: 'allow', updatedInput: input };
  if (a.by === 'expired') {
    const ttl = toMs(req.expiresAt, 0) - toMs(req.started, 0);
    return deny(`The approval card for ${tool} expired after ${spell(ttl)} with no answer, so this call was denied. Do not retry it or work around it; say in your reply what you needed it for.`);
  }
  if (a.by === 'moved-on') return deny(`The user moved on: a new message arrived before they answered the card for ${tool}, so this call was denied. Wrap up briefly; their new message runs next.`);
  if (a.by === 'stopped') return deny(`The user stopped this turn before they answered the card for ${tool}, so this call was denied.`);
  if (a.by === 'ended') return deny(`The turn ended before the card for ${tool} was answered, so this call was denied.`);
  return deny(`The user denied this ${tool} call. Do not retry it or work around it; say in your reply what you needed it for.`);
}

/** See the module comment. Throws only on a bad agent id. */
async function requestApproval({ vault, id, run, toolName, input, toolUseId, from, started, env = process.env, now = Date.now, pollMs = 500, cfg, cardTtlMs: unattendedMs } = {}) {
  checkId(id);
  const tool = typeof toolName === 'string' ? toolName.trim() : '';
  if (!tool || tool.length > 200) return deny('approve needs the tool_name of the call to approve');
  if (SELF_TOOLS.includes(tool)) return deny('approve cannot approve a call to itself, so this call was denied');
  const inp = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const body = summary(tool, inp, vault);
  if (body.length > BODY_MAX) return deny(`This ${tool} call is too long to review in a card; split it into smaller steps.`);
  const said = tool === 'Bash' && typeof inp.description === 'string' ? shown(inp.description) : '';
  const detail = said ? (said.length > DETAIL_MAX ? `${said.slice(0, DETAIL_MAX - 1)}…` : said) : null;
  const turnFrom = typeof from === 'string' && AR.FROM_RE.test(from) ? from : null;
  const t0 = toMs(started, clock(now));
  const expiresAt = t0 + cardTtlMs(turnFrom, cfg || defaultConfig(), unattendedMs);
  const card = AR.newCardId();
  const made = ruleFor(tool, inp, vault);
  const rule = made && !ruleRefusal(made, { vault, id, env }) ? made : null; // the exact rule Always keeps, or none
  let where;
  try { where = cardThread(vault, id, env); } catch (e) { return deny(`The approval card for ${tool} has nowhere to go (${e.message}), so this call was denied.`); }
  const req = {
    schema: 1, card, run: typeof run === 'string' ? run : null, toolName: tool, input: inp,
    toolUseId: typeof toolUseId === 'string' && toolUseId.length <= 200 ? toolUseId : null, body, rule, from: turnFrom, started: iso(t0), expiresAt: iso(expiresAt),
    ...(where.group ? { group: where.group } : {}),
  };
  let dir;
  try {
    dir = cardsDir(id, env, { make: true });
    if (!createOnce(requestFile(dir, card), `${JSON.stringify(req, null, 2)}\n`)) return deny(`card ${card} already exists, so ${tool} was denied`);
  } catch (e) {
    return deny(`The approval card for ${tool} could not be saved (${e.message}), so this call was denied.`);
  }
  try {
    AT.appendRow(where.dir, {
      kind: 'card', type: 'approval', id: card, card, from: where.from, ...where.tag, run: req.run, title: `${label(id)} wants to use ${tool}`, body, detail,
      tool, rule, actions: rule ? CHOICES : ['allow', 'deny'], expiresAt: req.expiresAt,
    });
  } catch (e) {
    try { fs.unlinkSync(requestFile(dir, card)); } catch { /* decide finds no card either way */ }
    return deny(`The approval card for ${tool} could not be shown (${e.message}), so this call was denied.`);
  }
  for (;;) {
    let a;
    try { a = readJson(answerFile(dir, card)); } catch {
      return deny(`The answer to the approval card for ${tool} could not be read, so this call was denied.`);
    }
    if (a) return answerFor(a, req, inp);
    const t = clock(now);
    if (t >= expiresAt) { closeCard(vault, id, dir, req, 'expired', t); continue; } // the next read returns whichever answer won
    await sleep(pollMs);
  }
}

/** See the module comment. */
function expireCards(vault, id, { now, cfg, env = process.env } = {}) {
  checkId(id);
  const t = clock(now);
  const dir = cardsDir(id, env);
  const out = [];
  for (const req of pending(id, env)) {
    const exp = toMs(req.expiresAt, null) ?? toMs(req.started, 0) + cardTtlMs(req.from, cfg || defaultConfig());
    if (t >= exp && closeCard(vault, id, dir, req, 'expired', t)) out.push(req.card);
  }
  return out;
}

/** See the module comment. */
function moveOn(vault, id, { now, env = process.env } = {}) {
  checkId(id);
  const t = clock(now);
  const dir = cardsDir(id, env);
  return pending(id, env).filter((req) => closeCard(vault, id, dir, req, 'moved-on', t))
    .map((req) => ({ card: req.card, group: typeof req.group === 'string' && req.group ? req.group : null }));
}

/** The note on a decision row stopCards writes `by: ended`. */
const ENDED_NOTE = 'The turn ended before it was answered.';

/** See the module comment. */
function stopCards(vault, id, run, { now, env = process.env, kinds = null, by = 'stopped' } = {}) {
  checkId(id);
  if (typeof run !== 'string' || !run) return [];
  if (by !== 'stopped' && by !== 'ended') throw new Error(`stopCards closes a card stopped or ended, not ${by}`);
  const t = clock(now);
  const dir = cardsDir(id, env);
  const kindOf = (req) => (typeof req.type === 'string' && req.type ? req.type : 'approval');
  return pending(id, env)
    .filter((req) => req.run === run && (!kinds || kinds.includes(kindOf(req))) && closeCard(vault, id, dir, req, by, t, by === 'ended' ? ENDED_NOTE : null))
    .map((req) => req.card);
}

/** See the module comment. */
function pruneCards(id, { now, env = process.env } = {}) {
  const t = clock(now);
  const dir = cardsDir(checkId(id), env);
  const out = [];
  for (const card of requested(dir)) {
    if (!taken(answerFile(dir, card))) continue;
    const file = requestFile(dir, card);
    let req = null;
    try { req = readJson(file); } catch { /* a link or junk: its file's age decides */ }
    let at = req ? toMs(req.started, NaN) : NaN;
    if (!Number.isFinite(at)) { try { at = fs.lstatSync(file).mtimeMs; } catch { continue; } }
    if (t - at < PRUNE_MS) continue;
    // The request goes first: an answer left alone is never read as an open card, a request left alone would be.
    try { fs.unlinkSync(file); } catch { continue; }
    try { fs.unlinkSync(answerFile(dir, card)); } catch { /* gone already */ }
    out.push(card);
  }
  return out;
}

/** Why the card cannot be answered now: an answer is already there (expired or not). */
function answeredRefusal(dir, card) {
  let a = null;
  try { a = readJson(answerFile(dir, card)); } catch { /* a link or junk in the answer's place: it is taken */ }
  return new T.Refusal(a && a.by === 'expired' ? `card ${card} expired before it was answered` : `card ${card} is already answered`);
}

// ── instructions cards (agents-chat D18, D33) ──

/** See the module comment. */
function requestInstructions({ vault, caller, id, text, env = process.env, now, cfg, dirs } = {}) {
  if (!caller) throw new T.Refusal('agent_instructions works only in an agent\'s chat turn, or in a session while the Chief of Staff is on');
  const target = id === undefined || id === null || id === '' ? caller.id : id;
  if (typeof target !== 'string' || !T.AGENT_RE.test(target)) throw new T.Refusal(`agent_instructions needs an agent id (got ${JSON.stringify(String(target)).slice(0, 90)})`);
  if (target === AT.PERSONA_ID) throw new T.Refusal('the Chief of Staff\'s instructions (persona/IDENTITY.md) change through a proposal (/propose), never a card');
  if (target !== caller.id && caller.id !== AT.PERSONA_ID) throw new T.Refusal(`only the Chief of Staff drafts another agent's instructions; ${caller.id} cannot (D22): draft your own`);
  const raw = typeof text === 'string' ? text : '';
  if (raw.length > INSTRUCTIONS_MAX) throw new T.Refusal(`the instructions are ${raw.length} characters; agent_instructions takes at most ${INSTRUCTIONS_MAX}`);
  const body = I.strip(raw.replace(/\r\n|[\r\u0085\u2028\u2029]/g, '\n'), { keepTab: true }).trim();
  if (!body) throw new T.Refusal('agent_instructions needs the instructions text');
  const c = cfg || defaultConfig();
  const files = T.agentFiles(target, dirs || AR.dirsFor(env, c));
  if (!files.claude && !files.codex) throw new T.Refusal(`no agent named ${target} in either host's agents folder`);
  if (!AR.nativeHosts(files).length) throw new T.Refusal(`${target} has only aos agents sync copies, no agent file of its own: change its source`);
  const t0 = clock(now);
  // A session's card is the user's own doing, as a user-started turn's is (D28's 24 h).
  const from = caller.via === 'session' ? 'user' : typeof env.AOS_AGENT_FROM === 'string' && AR.FROM_RE.test(env.AOS_AGENT_FROM) ? env.AOS_AGENT_FROM : null;
  const expiresAt = iso(t0 + cardTtlMs(from, c));
  const run = caller.via === 'turn' && typeof env.AOS_AGENT_RUN === 'string' && env.AOS_AGENT_RUN.length <= 200 ? env.AOS_AGENT_RUN : null;
  const card = AR.newCardId();
  const where = cardThread(vault, caller.id, caller.via === 'turn' ? env : {});
  const req = { schema: 1, card, type: 'instructions', run, target, text: body, rule: null, from, started: iso(t0), expiresAt, ...(where.group ? { group: where.group } : {}) };
  const dir = cardsDir(caller.id, env, { make: true });
  if (!createOnce(requestFile(dir, card), `${JSON.stringify(req, null, 2)}\n`)) throw new Error(`card ${card} already exists`);
  try {
    AT.appendRow(where.dir, {
      kind: 'card', type: 'instructions', id: card, card, from: where.from, ...where.tag, run, target, body, actions: ['allow', 'deny'], expiresAt,
      title: target === caller.id ? `${label(caller.id)} drafted its instructions` : `${label(caller.id)} drafted instructions for ${target}`,
    });
  } catch (e) {
    try { fs.unlinkSync(requestFile(dir, card)); } catch { /* decide finds no card either way */ }
    throw e;
  }
  return { card, target, expiresAt };
}

/** See the module comment. `before`, when given, runs under duty-guard's lock once nothing refuses the write, just ahead
 *  of it (decide answers the card there); `undo`, when given, runs there too when a write fails, once every file this call
 *  wrote is put back (decide withdraws that answer). */
function applyInstructions(vault, target, text, { env = process.env, cfg, dirs, before, undo } = {}) {
  const A = require('./agent-translate.js');
  const G = require('../persona/duty-guard.js');
  const files = T.agentFiles(target, dirs || AR.dirsFor(env, cfg || defaultConfig()));
  // A file that is a link is written where it leads, so the link stays; accept holds both names.
  const mine = AR.nativeHosts(files).map((host) => ({ host, file: files[host], real: fs.realpathSync(files[host]) }));
  if (!mine.length) throw new Error(`${target} has no agent file of its own to write`);
  G.accept({ vault, home: G.configHome(env), paths: [...mine.map((f) => f.file), ...mine.map((f) => f.real)] }, () => {
    // Read and rewritten in memory under the lock, once accept found no running duty changed them, so the new text never
    // builds on a duty's change a check put back while accept waited. Every file first: one that cannot be read leaves
    // them all as they were.
    const next = mine.map((f) => {
      const was = fs.readFileSync(f.real);
      return { ...f, was, mode: fs.statSync(f.real).mode & 0o777, text: A.withInstructions(f.host, was.toString('utf8'), text) };
    });
    if (before) before();
    const done = [];
    try {
      for (const f of next) { fsx.writeAtomic(f.real, f.text, { mode: f.mode }); done.push(f); }
    } catch (e) {
      // A target never keeps half the new text: each file this call wrote goes back to the bytes read above.
      const also = [];
      for (const f of done) { try { fsx.writeAtomic(f.real, f.was, { mode: f.mode }); } catch (b) { also.push(`${f.file} could not be put back (${b.message})`); } }
      if (undo) { try { undo(); } catch (u) { also.push(u.message); } }
      throw also.length ? new Error([e.message, ...also].join('; ')) : e;
    }
  });
  const ctl = AT.approvalDir(target, env);
  if (fs.existsSync(ctl)) AT.updateState(ctl, (s) => { s.sessions = {}; });
  return mine.map(({ host, file }) => ({ host, file }));
}

/** The lowercase hex SHA-256 of a text's UTF-8 bytes: what an instructions or routine card's Allow names (`--expect`). */
const textHash = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');

// ── routine cards (agents-chat D13, §4.5) ──

/** See the module comment. */
function routineBody(r) {
  let cadence = '';
  try { cadence = require('./cron.js').describe(r.schedule); } catch { /* the store refused it before any card */ }
  return [`Name: ${r.name}`, `Schedule: ${r.schedule}${cadence ? ` (${cadence})` : ''}`, `Runs as: ${r.agent}`, `File: brain/routines/${r.slug}.md`, '', r.prompt].join('\n');
}

/** See the module comment. */
function requestRoutine({ vault, caller, name, schedule, prompt, env = process.env, now, cfg } = {}) {
  if (!caller) throw new T.Refusal('routine_propose works only in an agent\'s chat turn, or in a session while the Chief of Staff is on');
  const line = (v) => I.strip(String(typeof v === 'string' ? v : '').replace(/\s+/g, ' ')).replace(/ {2,}/g, ' ').trim();
  const title = line(name);
  if (!title) throw new T.Refusal('routine_propose needs a name');
  if (title.length > ROUTINE_NAME_MAX) throw new T.Refusal(`the name is ${title.length} characters; routine_propose takes at most ${ROUTINE_NAME_MAX}`);
  const raw = typeof prompt === 'string' ? prompt : '';
  if (raw.length > ROUTINE_PROMPT_MAX) throw new T.Refusal(`the prompt is ${raw.length} characters; routine_propose takes at most ${ROUTINE_PROMPT_MAX}`);
  const body = I.strip(raw.replace(/\r\n|[\r\u0085\u2028\u2029]/g, '\n'), { keepTab: true }).trim();
  if (!body) throw new T.Refusal('routine_propose needs the prompt each run is given');
  const S = require('./routines-store.js');
  const dir = path.join(vault, 'brain', 'routines');
  const slug = S.slugFor(title, { dir });
  if (!slug) throw new T.Refusal(`no file name fits the name "${title}": it needs two letters or digits`);
  const routine = { slug, schema: 1, name: title, kind: 'prompt', schedule: line(schedule), enabled: true, agent: caller.id, body };
  const errors = S.check(routine, { dir });
  if (errors.length) throw new T.Refusal(`the routine is not valid: ${errors.join('; ')}`);
  const c = cfg || defaultConfig();
  const t0 = clock(now);
  // A session's card is the user's own doing, as a user-started turn's is (D28's 24 h); as requestInstructions.
  const from = caller.via === 'session' ? 'user' : typeof env.AOS_AGENT_FROM === 'string' && AR.FROM_RE.test(env.AOS_AGENT_FROM) ? env.AOS_AGENT_FROM : null;
  const expiresAt = iso(t0 + cardTtlMs(from, c));
  const run = caller.via === 'turn' && typeof env.AOS_AGENT_RUN === 'string' && env.AOS_AGENT_RUN.length <= 200 ? env.AOS_AGENT_RUN : null;
  const card = AR.newCardId();
  const where = cardThread(vault, caller.id, caller.via === 'turn' ? env : {});
  const req = { schema: 1, card, type: 'routine', run, slug, name: title, schedule: routine.schedule, agent: caller.id, prompt: body, rule: null, from, started: iso(t0), expiresAt, ...(where.group ? { group: where.group } : {}) };
  const cdir = cardsDir(caller.id, env, { make: true });
  if (!createOnce(requestFile(cdir, card), `${JSON.stringify(req, null, 2)}\n`)) throw new Error(`card ${card} already exists`);
  try {
    AT.appendRow(where.dir, {
      kind: 'card', type: 'routine', id: card, card, from: where.from, run, slug, name: title, schedule: req.schedule, agent: caller.id,
      body: routineBody(req), actions: ['allow', 'deny'], expiresAt, title: `${label(caller.id)} proposed a routine: ${title}`,
      // in a group, whose card it is (G3, H8): the tab answers it with this id; the routine's own runs-as is the same id
      ...where.tag,
    });
  } catch (e) {
    try { fs.unlinkSync(requestFile(cdir, card)); } catch { /* decide finds no card either way */ }
    throw e;
  }
  return { card, slug, cadence: require('./cron.js').describe(req.schedule), expiresAt };
}

/** cli/routines.js beside the runtime (<vault>/brain/scripts/cli/, where aos upgrade vendors it), or null (a checkout).
 *  Never one above brain/scripts: that would be inside the vault, where the app's Files surface writes. */
function routinesCli(dir = __dirname) {
  const p = path.join(dir, '..', 'cli', 'routines.js');
  return fs.existsSync(p) ? require(p) : null;
}

/** decide for a routine card: allow (with the hash of the body shown) runs aos routines new with the request's fields,
 *  then its sync; deny writes nothing. Answered once, and only once nothing refuses the write. */
function decideRoutine(vault, id, dir, req, choice, { env, t, expect, routines = {} }) {
  if (choice === 'always') throw new T.Refusal(`card ${req.card} is a routine card: allow or deny it`);
  // The HUD hashes the body it shows; a Codex agent can rewrite its own thread, rows included, to show another routine.
  if (choice === 'allow' && expect !== textHash(routineBody(req))) {
    throw new T.Refusal(`the text shown is not the text requested: card ${req.card} would create another routine${expect === undefined || expect === null ? ' (allow takes --expect with the SHA-256 of the text the card shows)' : ''}. Reload the chat and read the card again`);
  }
  const claim = () => { if (!createOnce(answerFile(dir, req.card), `${JSON.stringify({ choice, by: 'user', at: iso(t) })}\n`)) throw answeredRefusal(dir, req.card); };
  let created = false;
  let synced = false;
  let why = null;
  const log = [];
  if (choice === 'deny') claim();
  else {
    const R = routines.cli || routinesCli();
    if (!R) throw new T.Refusal(`aos routines new is not beside the runtime (aos upgrade puts it in brain/scripts/cli/); card ${req.card} is still open`);
    const io = { log: (m) => log.push(String(m)), error: (m) => log.push(String(m)) };
    let claimed = false;
    try {
      const code = R.newRoutine(R.resolveCtx({ vault, env }), { slug: req.slug, name: req.name, schedule: req.schedule, agent: req.agent, prompt: req.prompt },
        { io, env, installSchedules: routines.installSchedules, before: () => { claim(); claimed = true; } });
      created = true;
      synced = code === 0;
      if (!synced) why = log.filter((l) => /^warning: /.test(l)).map((l) => l.slice(9)).join('; ') || 'aos routines sync did not finish';
    } catch (e) {
      if (!claimed) throw e instanceof R.Refused ? new T.Refusal(`${e.message}; card ${req.card} is still open`) : e;
      // The write failed after the answer: withdrawn, so the card is open again.
      let withdrawn = false;
      try { fs.unlinkSync(answerFile(dir, req.card)); withdrawn = true; } catch { /* it stays answered, its row says why */ }
      if (withdrawn) throw new Error(`routine ${req.slug} was not written (${e.message}); card ${req.card} is still open`);
      why = `the routine was not written: ${e.message}`;
    }
  }
  const row = decisionRow(vault, id, {
    card: req.card, choice, by: 'user', type: 'routine', slug: req.slug, agent: req.agent, run: req.run || null,
    ...(choice === 'allow' ? { created, synced, ...(why ? { note: created ? `The routine is written, but its schedule is not applied: ${why}` : why } : {}) } : {}),
  }, req);
  return { card: req.card, choice, type: 'routine', slug: req.slug, agent: req.agent, created, synced, why, log, ...(row.error ? { warning: `the decision row was not written: ${row.error}` } : {}) };
}

/** decide for an instructions card: allow (with the hash of the text shown) or deny, answered once; allow writes the
 *  request's text. */
function decideInstructions(vault, id, dir, req, choice, { env, t, cfg, dirs, expect }) {
  if (choice === 'always') throw new T.Refusal(`card ${req.card} is an instructions card: allow or deny it`);
  // The HUD hashes the body it shows; a Codex agent can rewrite its own thread, rows included, to show other text.
  if (choice === 'allow' && expect !== textHash(req.text)) {
    throw new T.Refusal(`the text shown is not the text requested: card ${req.card} would write other instructions${expect === undefined || expect === null ? ' (allow takes --expect with the SHA-256 of the text the card shows)' : ''}. Reload the chat and read the card again`);
  }
  const claim = () => { if (!createOnce(answerFile(dir, req.card), `${JSON.stringify({ choice, by: 'user', at: iso(t) })}\n`)) throw answeredRefusal(dir, req.card); };
  let applied = false;
  let why = null;
  let written = [];
  if (choice === 'deny') claim();
  else {
    let claimed = false;
    let withdrawn = false;
    const withdraw = () => { fs.unlinkSync(answerFile(dir, req.card)); withdrawn = true; };
    try {
      written = applyInstructions(vault, req.target, req.text, { env, cfg, dirs, before: () => { claim(); claimed = true; }, undo: withdraw });
      applied = true;
    } catch (e) {
      if (!claimed) throw e; // refused before the card was answered: it stays open
      // A write failed: what went in is put back and the answer withdrawn under the same lock, so the card is open again.
      if (withdrawn) throw new Error(`${req.target}'s instructions were not written (${e.message}); card ${req.card} is still open`);
      why = e.message;
    }
  }
  const row = decisionRow(vault, id, {
    card: req.card, choice, by: 'user', type: 'instructions', target: req.target, run: req.run || null,
    ...(choice === 'allow' ? { applied, ...(why ? { note: `The instructions were not written: ${why}` } : {}) } : {}),
  }, req);
  return { card: req.card, choice, type: 'instructions', target: req.target, applied, why, hosts: written.map((f) => f.host), ...(row.error ? { warning: `the decision row was not written: ${row.error}` } : {}) };
}

/** See the module comment. */
function decide(vault, id, card, choice, { env = process.env, now, cfg, rule: shown, expect, dirs, routines } = {}) {
  checkId(id);
  checkCard(card);
  if (!CHOICES.includes(choice)) throw new T.UsageError(`decide takes allow, always or deny, not ${choice || '(nothing)'}`);
  const given = shown !== undefined && shown !== null;
  if (given && choice !== 'always') throw new T.UsageError('--rule goes with always only');
  const expecting = expect !== undefined && expect !== null;
  if (expecting && choice !== 'allow') throw new T.UsageError('--expect goes with allow only');
  if (env.AOS_HEADLESS === '1') throw new T.Refusal('decide is refused headless: only the user answers a card (the Agents tab)');
  const t = clock(now);
  expireCards(vault, id, { now: t, cfg, env });
  const dir = cardsDir(id, env);
  let req = null;
  try { req = readJson(requestFile(dir, card)); } catch (e) { throw new T.Refusal(`card ${card} cannot be read safely (${e.message})`); }
  if (!req || req.card !== card) throw new T.Refusal(`unknown card: ${card} (${label(id)} has no such approval card)`);
  if (taken(answerFile(dir, card))) throw answeredRefusal(dir, card);
  const exp = toMs(req.expiresAt, null);
  if (exp === null || t >= exp) {
    closeCard(vault, id, dir, req, 'expired', t);
    throw answeredRefusal(dir, card);
  }
  if (req.type === 'instructions') return decideInstructions(vault, id, dir, req, choice, { env, t, cfg, dirs, expect });
  if (req.type === 'routine') return decideRoutine(vault, id, dir, req, choice, { env, t, expect, routines });
  // The HUD hashes the body it shows; a Codex Chief of Staff can rewrite any thread, rows included, to show another call.
  if (expecting) {
    const body = typeof req.body === 'string' ? req.body : summary(req.toolName, req.input && typeof req.input === 'object' ? req.input : {}, vault);
    if (expect !== textHash(body)) throw new T.Refusal(`the call shown is not the call requested: card ${card} would allow another ${req.toolName || 'call'}. Reload the chat and read the card again`);
  }
  const rule = typeof req.rule === 'string' ? req.rule : null;
  if (choice === 'always' && !rule) throw new T.Refusal(`card ${card} has no rule Always could keep: allow it once or deny it`);
  // The HUD sends the rule the card showed; a Codex agent can rewrite its own thread, rows included.
  if (choice === 'always' && shown !== rule) {
    throw new T.Refusal(`the rule shown is not the rule requested: card ${card} keeps ${rule}${given ? `, not ${shown}` : ' (always takes --rule with the rule the card shows)'}`);
  }
  if (!createOnce(answerFile(dir, card), `${JSON.stringify({ choice, by: 'user', at: iso(t) })}\n`)) throw answeredRefusal(dir, card);
  let kept = false;
  let why = null;
  if (choice === 'always') {
    why = ruleRefusal(rule, { vault, id, env });
    if (!why) {
      try { keepRule(id, rule, env); kept = true; } catch (e) { why = `allow.json could not be written (${e.message})`; }
    }
  }
  const row = decisionRow(vault, id, {
    card, choice, by: 'user', run: req.run || null, tool: req.toolName || null,
    ...(choice === 'always' ? { rule, kept, ...(why ? { note: `The rule was not kept: ${why}. This call was allowed once.` } : {}) } : {}),
  }, req);
  return { card, choice, rule, kept, why, ...(row.error ? { warning: `the decision row was not written: ${row.error}` } : {}) };
}

module.exports = {
  requestApproval, decide, expireCards, moveOn, stopCards, pruneCards, ruleFor, ruleRefusal, commandRefusal, readAllow, cardTtlMs, cardsDir, shown,
  requestInstructions, applyInstructions, requestRoutine, routineBody,
  CHOICES, CARD_RE, FILE_TOOLS, USER_TTL_MS, PRUNE_MS, BODY_MAX, DETAIL_MAX, SELF_TOOLS, INSTRUCTIONS_MAX, ROUTINE_PROMPT_MAX, ROUTINE_NAME_MAX,
};
