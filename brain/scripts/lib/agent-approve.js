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
 *   <card>.request.json  { schema, card, run, toolName, input, toolUseId, rule, from, started, expiresAt }, written once by
 *                        requestApproval. decide's only source of truth: a Codex agent can rewrite its own thread.jsonl,
 *                        so a thread row is never trusted.
 *   <card>.json          the answer { choice: allow|always|deny, by: user|expired|moved-on, at }. Whoever creates it first
 *                        decides the card, so it is answered once; a waiting tool allows only `by: user` allow/always.
 *
 *   requestApproval({ vault, id, run, toolName, input, toolUseId, from, started, env, now, pollMs, cfg })
 *     → Promise<{ behavior: 'allow', updatedInput } | { behavior: 'deny', message }>, Claude Code's prompt-tool answer.
 *     `from` is the turn's input (AOS_AGENT_FROM): a user-started turn's card lives 24 h, any other's (a routine's, a
 *     handoff's, or one that does not say) agents.cardTtlMin minutes (D28). `now` is the clock (a function, or ms),
 *     `started` the card's start (now by default). On expiry it answers the card itself and appends a decision row.
 *   decide(vault, id, card, choice, { env, now, cfg })  →  { card, choice, rule, kept, why, warning }. Throws T.Refusal
 *     headless (AOS_HEADLESS=1), for an unknown card, an answered one and an expired one; T.UsageError for a bad card id or
 *     choice. `always` keeps the request's rule in allow.json when ruleRefusal passes it; when it does not, the card still
 *     resolves as a one-time allow and its decision row says the rule was not kept.
 *   expireCards(vault, id, { now, cfg, env })  →  the card ids it expired: every pending request past its expiresAt gets
 *     an answer `by: expired` (a waiting tool returns) and a decision row. startTurn and decide call it.
 *   moveOn(vault, id, { now, env })  →  the card ids it denied: D28, a new user message answers every open card `by:
 *     moved-on`. startTurn calls it for a `user` input.
 *   ruleFor(toolName, input, vault)  →  the rule Always keeps (Claude's allow-rule syntax), or null when none fits: Bash →
 *     Bash(<first word>[ <second word>]:*), the second word only when it is a plain word that does not start with -; a
 *     file tool (FILE_TOOLS) → <Tool>(<path>), vault-relative inside the vault, //<absolute> outside it; any other tool
 *     (an MCP tool, say) → its exact name.
 *   ruleRefusal(rule, { vault, id, env })  →  why allow.json may not hold `rule`, or null. The Always writer refuses such
 *     a rule and agent-run.js's allow.json reader drops it: a bare Write/Edit/MultiEdit/NotebookEdit/Bash; Bash with no
 *     command prefix (Bash(*), Bash(:*)) or a leading wildcard, one duty-guard's DROP_BASH drops (git log/diff/show write
 *     with --output), or a one-word prefix that runs anything after it (RUNNERS: a shell, env, sudo, an interpreter); a
 *     rule argument holding ( ) , quotes or a newline (it would split the --allowedTools list); and a file rule whose path
 *     is ** wide, a glob or name with no folder (Claude reads it as gitignore does, so it matches at any depth), has a ..
 *     or a dot-segment, is, holds or sits in a guarded area (agent-run workdirRefusal: write-areas GUARDED and LEDGER plus
 *     the runtime, routines and teams; write-areas instructionKind; brain/memory/feedback), another agent's folder (its
 *     chat folder or persona/<name>/), a group chat, its own thread.jsonl, or outside the vault: the agenticos config, the
 *     approval state, duty-guard's snapshots, either host's config folder, or a folder holding the vault. A bare MCP tool
 *     name is fine.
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

const CHOICES = ['allow', 'always', 'deny'];
/** agent-run's newCardId: c_<base36 ms><4 hex>. */
const CARD_RE = /^c_[0-9a-z]{5,40}$/;
const USER_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MIN = 30;
const BODY_MAX = 500;
/** The tools that write one file, and the input field that names it. */
const FILE_TOOLS = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const TOOL_RE = /^[A-Za-z0-9_-]{1,200}$/;
const RULE_RE = /^([A-Za-z0-9_-]{1,200})(?:\((.*)\))?$/;
/** A plain shell word, what a Bash rule's prefix is made of: no quotes, expansions, globs, operators or separators. */
const WORD_RE = /^[A-Za-z0-9._/@%+-]+$/;
/** What no rule argument holds: it would end the rule or split the --allowedTools list, or it is a gitignore escape/set. */
const ARG_BAD = /[(),"'`\\[\]{}\0\r\n]/;
/** First words that run whatever command or code follows them: as a one-word Bash prefix each is Bash(*) in effect. */
const RUNNERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'env', 'sudo', 'doas', 'su', 'xargs', 'eval', 'exec', 'command',
  'builtin', 'nohup', 'nice', 'time', 'timeout', 'watch', 'parallel', 'ssh', 'python', 'python3', 'node', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua',
  'osascript', 'pwsh']);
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
const cap = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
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

/** The pending requests: a readable request with no answer yet, oldest first. */
function pending(id, env) {
  const dir = cardsDir(id, env);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = /^(c_[0-9a-z]+)\.request\.json$/.exec(n);
    if (!m || !CARD_RE.test(m[1]) || taken(answerFile(dir, m[1]))) continue;
    let req = null;
    try { req = readJson(requestFile(dir, m[1])); } catch { /* not ours to read */ }
    if (req && req.card === m[1]) out.push(req);
  }
  return out.sort((a, b) => toMs(a.started, 0) - toMs(b.started, 0));
}

/** Append a decision row; a thread that cannot be written loses the row, never the answer (the answer file decides). */
function decisionRow(vault, id, row) {
  try { return AT.appendRow(AT.threadDir(vault, id), { kind: 'decision', from: row.by === 'user' ? 'user' : 'aos', ...row }); } catch (e) { return { error: e.message }; }
}

/** Answer a pending card deny `by` (expired, moved-on) unless an answer landed first; its decision row when it did not. */
function closeCard(vault, id, dir, req, by, t) {
  if (!createOnce(answerFile(dir, req.card), `${JSON.stringify({ choice: 'deny', by, at: iso(t) })}\n`)) return false;
  decisionRow(vault, id, { card: req.card, choice: 'deny', by, run: req.run || null, tool: req.toolName || null });
  return true;
}

/** D28: how long a card lives. A user-started turn's 24 h; any other's agents.cardTtlMin minutes (1-1440, else 30). */
function cardTtlMs(from, cfg) {
  if (from === 'user') return USER_TTL_MS;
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

/** See the module comment. */
function ruleFor(toolName, input, vault) {
  const inp = input && typeof input === 'object' ? input : {};
  if (toolName === 'Bash') {
    const [a, b] = typeof inp.command === 'string' ? inp.command.trim().split(/\s+/) : [];
    if (!a || !WORD_RE.test(a) || a.startsWith('-')) return null;
    return `Bash(${b && !b.startsWith('-') && WORD_RE.test(b) ? `${a} ${b}` : a}:*)`;
  }
  if (own(FILE_TOOLS, toolName)) {
    const p = inp[FILE_TOOLS[toolName]];
    if (typeof p !== 'string' || !p.trim() || p.includes('\0') || p.startsWith('~')) return null;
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
  const g = segs.findIndex((s) => /[*?]/.test(s));
  if (segs.length === 1) return g === -1 ? `${rel} is at the vault root, and a rule with no folder matches that name in every folder` : 'the whole vault';
  const fixed = g === -1 ? segs : segs.slice(0, g); // a glob reaches anything under the folder it starts in
  if (!fixed.length) return 'the whole vault';
  const f = fixed.join('/');
  const guarded = AR.workdirRefusal(f);
  if (guarded) return guarded;
  const kind = WA.instructionKind(f);
  if (kind) return `a guarded instruction file (${kind})`;
  const ff = WA.fold(f).split('/');
  if (['brain', 'memory', 'feedback'].every((s, i) => i >= ff.length || ff[i] === s)) return 'it holds the feedback rules';
  if (ff[0] !== 'persona') return null;
  const me = WA.fold(id);
  if (ff[1] === 'groups') return 'a group chat, which only the runtime writes';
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
  const segs = abs.split('/');
  const g = segs.findIndex((s) => /[*?]/.test(s));
  const fixed = (g === -1 ? segs : segs.slice(0, g)).join('/') || '/';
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
  if (p.startsWith('!')) return 'a negated pattern';
  if (p.includes('**')) return '** is too wide for an Always rule (a working folder gives an agent a folder)';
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
  if (arg === undefined) return AR.WRITE_TOOLS.has(tool) ? `a bare ${tool} rule allows every ${tool} call` : null;
  if (ARG_BAD.test(arg)) return 'its argument holds ( ) , a quote, a backslash, a bracket or a newline';
  if (tool === 'Bash') {
    const prefix = arg.replace(/:\*\s*$/, '').trim();
    if (!prefix.replace(/[\s*]/g, '')) return 'Bash with no command prefix allows every command';
    if (prefix.startsWith('*')) return 'a Bash rule that starts with a wildcard matches any command';
    if (require('../persona/duty-guard.js').DROP_BASH.test(`Bash(${arg.trim()})`)) return 'git log, diff and show can write files (--output)';
    const words = prefix.split(/\s+/).filter((w) => !/^\*+$/.test(w));
    if (words.length === 1 && RUNNERS.has(path.posix.basename(words[0]))) return `${words[0]} runs whatever follows it, so this rule would allow every command`;
    return null;
  }
  if (own(FILE_TOOLS, tool)) return pathRefusal(arg, vault, checkId(id), env);
  return null;
}

/** allow.json's strings (missing, unreadable or a symlink reads as none). */
function readAllow(file) {
  let v = null;
  try { v = readJson(file); } catch { /* unreadable: none */ }
  return Array.isArray(v) ? v.filter((r) => typeof r === 'string') : [];
}

/** Add `rule` to allow.json once, atomically, 0600, under its lock. */
function keepRule(id, rule, env) {
  const file = path.join(AT.approvalDir(id, env), 'allow.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  T.withLock(file, () => {
    const list = readAllow(file);
    if (!list.includes(rule)) list.push(rule);
    fsx.writeAtomic(file, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
  });
}

// ── asking and answering ──

/** The card's body: what the call does, in a few lines. */
function summary(toolName, input, vault) {
  const s = (v) => (typeof v === 'string' ? v : '');
  let text;
  if (toolName === 'Bash') text = [s(input.command), s(input.description)].filter(Boolean).join('\n');
  else if (own(FILE_TOOLS, toolName)) {
    const p = s(input[FILE_TOOLS[toolName]]);
    const rel = p && !p.includes('\0') ? vaultRelOf(path.resolve(vault, p), vault) : null;
    const edits = Array.isArray(input.edits) ? input.edits.map((e) => s(e && e.new_string)).join('\n') : '';
    text = [rel || p, s(input.content) || s(input.new_string) || s(input.new_source) || edits].filter(Boolean).join('\n');
  } else {
    try { text = JSON.stringify(input); } catch { text = ''; }
  }
  return cap(text || toolName, BODY_MAX);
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
  return deny(`The user denied this ${tool} call. Do not retry it or work around it; say in your reply what you needed it for.`);
}

/** See the module comment. Throws only on a bad agent id. */
async function requestApproval({ vault, id, run, toolName, input, toolUseId, from, started, env = process.env, now = Date.now, pollMs = 500, cfg } = {}) {
  checkId(id);
  const tool = typeof toolName === 'string' ? toolName.trim() : '';
  if (!tool || tool.length > 200) return deny('approve needs the tool_name of the call to approve');
  const inp = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const turnFrom = typeof from === 'string' && AR.FROM_RE.test(from) ? from : null;
  const t0 = toMs(started, clock(now));
  const expiresAt = t0 + cardTtlMs(turnFrom, cfg || defaultConfig());
  const card = AR.newCardId();
  const rule = ruleFor(tool, inp, vault);
  const keepable = rule && !ruleRefusal(rule, { vault, id, env }) ? rule : null;
  const req = {
    schema: 1, card, run: typeof run === 'string' ? run : null, toolName: tool, input: inp,
    toolUseId: typeof toolUseId === 'string' && toolUseId.length <= 200 ? toolUseId : null, rule, from: turnFrom, started: iso(t0), expiresAt: iso(expiresAt),
  };
  let dir;
  try {
    dir = cardsDir(id, env, { make: true });
    if (!createOnce(requestFile(dir, card), `${JSON.stringify(req, null, 2)}\n`)) return deny(`card ${card} already exists, so ${tool} was denied`);
  } catch (e) {
    return deny(`The approval card for ${tool} could not be saved (${e.message}), so this call was denied.`);
  }
  try {
    AT.appendRow(AT.threadDir(vault, id), {
      kind: 'card', type: 'approval', id: card, card, from: id, run: req.run, title: `${label(id)} wants to use ${tool}`, body: summary(tool, inp, vault),
      tool, rule: keepable, actions: keepable ? CHOICES : ['allow', 'deny'], expiresAt: req.expiresAt,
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
  return pending(id, env).filter((req) => closeCard(vault, id, dir, req, 'moved-on', t)).map((req) => req.card);
}

/** Why the card cannot be answered now: an answer is already there (expired or not). */
function answeredRefusal(dir, card) {
  let a = null;
  try { a = readJson(answerFile(dir, card)); } catch { /* a link or junk in the answer's place: it is taken */ }
  return new T.Refusal(a && a.by === 'expired' ? `card ${card} expired before it was answered` : `card ${card} is already answered`);
}

/** See the module comment. */
function decide(vault, id, card, choice, { env = process.env, now, cfg } = {}) {
  checkId(id);
  checkCard(card);
  if (!CHOICES.includes(choice)) throw new T.UsageError(`decide takes allow, always or deny, not ${choice || '(nothing)'}`);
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
  if (!createOnce(answerFile(dir, card), `${JSON.stringify({ choice, by: 'user', at: iso(t) })}\n`)) throw answeredRefusal(dir, card);
  const rule = typeof req.rule === 'string' ? req.rule : null;
  let kept = false;
  let why = null;
  if (choice === 'always') {
    why = rule ? ruleRefusal(rule, { vault, id, env }) : 'no rule fits this call';
    if (!why) {
      try { keepRule(id, rule, env); kept = true; } catch (e) { why = `allow.json could not be written (${e.message})`; }
    }
  }
  const row = decisionRow(vault, id, {
    card, choice, by: 'user', run: req.run || null, tool: req.toolName || null,
    ...(choice === 'always' ? { rule, kept, ...(why ? { note: `The rule was not kept: ${why}. This call was allowed once.` } : {}) } : {}),
  });
  return { card, choice, rule, kept, why, ...(row.error ? { warning: `the decision row was not written: ${row.error}` } : {}) };
}

module.exports = {
  requestApproval, decide, expireCards, moveOn, ruleFor, ruleRefusal, readAllow, cardTtlMs, cardsDir,
  CHOICES, CARD_RE, FILE_TOOLS, USER_TTL_MS,
};
