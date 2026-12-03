'use strict';
/**
 * agent-run.js — an agent's chat turns, run in the background (spec 2026-11-29-agents-chat §4.2, D9-D12, D21, D24). `aos
 * agent send` (agent.js) appends the input row, queues the input and starts one detached worker; the worker takes the
 * one-turn lock for each turn, runs the agent's host through headless.agentArgs, turns its stream into rows
 * (session-events.js) and drains the queue in arrival order, then exits.
 *
 * Where things live (D21): the vault's persona/agents/<id>/ holds what the agent may write, thread.jsonl, its optional
 * MEMORY.md and its own files. What decides how a turn runs lives out of the vault in approvalDir(id)
 * (<config home>/agenticos-agents/<id>/): state.json (sessions, queue, held, the spawn marker), running.json (the lock),
 * agent.json (workdirs), runs.jsonl, beside allow.json and cards/. pathsFor(vault, id, env) → { vault, thread, ctl, guard }
 * names both, and the duty-guard snapshot a Codex turn runs under.
 *
 *   resolveAgent(vault, id, { cfg, env, dirs, deps })  →  Promise<{ host, bin, model, effort, home, agent, persona, reason }>
 *     host: the seat's provider in a team (a TEAM.md member whose agent is <id>), else the agent's own host (the one host
 *     whose agent file is not an `aos agents sync` mirror), else resolveRunner's pick; `persona` (the Chief of Staff) is
 *     resolveChief's, with the duty cap left to agents.perDayUsd (when set). model: the seat's preset (when it is that
 *     host's), else the agent file's, else claude.model / codex.model. host null → `reason` says why, for the cap card.
 *   allowedFor(vault, id, host, { env, dirs })  →  the Claude turn's --allowedTools (D24): the agent file's tools minus
 *     every writing tool (no tools: line → Read, Glob, Grep, WebSearch, WebFetch, Skill), Edit/Write on its chat folder and
 *     its agent.json workdirs (relative rules: a Claude turn runs from the vault), the agenticos tools, and the rules
 *     allow.json holds. The Chief of Staff's write rules are the duties' scope (duty-guard.js claudeTools), which never
 *     names a guarded file: instruction-guard denies those headless anyway; it alone also gets agent_ask and agent_read
 *     (D22). allow.json's rules each pass agent-approve.js ruleRefusal first (a hand edit or an older writer never widens
 *     a turn). deniedFor(id, writableFor(vault, id)) is the --disallowedTools list: the chat folder's thread.jsonl, which
 *     only the runtime writes, every dot-path under each folder the turn may write (its chat folder and working folders;
 *     the Chief of Staff's, its chat folder and the duties' folders), so no turn plants a .git config, every host
 *     instruction file (INSTRUCTION_FILES) under its chat folder (the Chief of Staff's, the duties' folders too: R7), and
 *     for any other agent agent_ask and agent_read, denied outright rather than sent to a card.
 *   startTurn(vault, id, input, { env, spawn, cfg, dirs })  →  { row, queued, started, held }
 *     input { text, from = 'user' | 'agent:<id>' | 'routine:<slug>', ref, kind = 'user', via, status, chain, hops, model,
 *     budget }; model and budget only on a routine input (run-routine: the routine's own, for its turn: §4.5). A text
 *     over MESSAGE_MAX (256 KB) is refused (Refusal), and so, before anything is written, is an input the agent's
 *     state.json could not hold (AT.STATE_MAX: the queue carries each input's text). Under
 *     the state lock: reap a dead worker's lock, append the row, queue the input, and start a worker only when no live one
 *     holds the lock, none is starting (state.spawning, set here, cleared by the worker, by a spawn that failed or by a
 *     worker that broke before it took an input; ignored after STALE_LOCK_MS, or when stamped in the future) and the
 *     session is not held (D29). An input from an agent carries a chain and hops: `chain` and `hops` when given (an
 *     agent_ask, agent-ask.js, or a report-back), else the caller's AOS_AGENT_CHAIN and one more hop. `via` (turn |
 *     session, D31) and `status` (an answer's) go on the row. First, under the same lock, expired approval cards are
 *     answered (agent-approve.js expireCards), answered cards past a week are pruned (pruneCards), and a `user` input
 *     denies every open card (D28, moveOn: the user moved on), so its decision rows come before the new message; a
 *     group message also gets a `moved-on` row for the cards it moved the agent on from in another of its chats.
 *     A group input (`group`, with `row`: the id of the row its sender already put in the group's thread, agent-groups.js)
 *     appends nothing: it is queued with its group, refused for an agent that is neither the group's lead nor a member.
 *   runWorker(vault, id, { env, deps })  →  Promise<void>: one turn per queued input until the queue is empty or held.
 *     A worker told to stop (ctl.stopping: a signal) takes no more turns. When the user's `stop` marked its last turn's
 *     lock stopping, what is queued when it ends (a message sent while it ended its turn, after stop dropped the queue)
 *     gets one successor worker, started as a send starts one: the spawn marker, unless a send started one already
 *     (R4); after a signal no stop sent (a shutdown, a hang-up), what is queued waits for the next send. Each turn: the
 *     daily cap (agents.perDayUsd over agent:* rows, only when it is a number: none by default, D10; a routine input's,
 *     routines.perDayUsd over routine:* rows), the host (a disabled or missing one, or a saved session of the other
 *     host, is a `cap` card and no spawn; a routine input's model when it is one of that host's), a Claude turn's
 *     --max-budget-usd (a routine input's budget, else routines.perRunUsd, as a prompt routine's own run; any other
 *     turn's agents.perTurnUsd when it is a number, none by default), then the host with headlessEnv plus
 *     AOS_AGENT_ID, AOS_AGENT_RUN, AOS_AGENT_CHAIN, AOS_AGENT_HOPS, AOS_AGENT_FROM (the approve tool's card lifetime) and
 *     AOS_AGENT_HOST (the turn's host: approve answers only claude, agent-tools.js), and for Claude
 *     MCP_TOOL_TIMEOUT (MCP_WAIT_MS, so the approve call can wait out a user-started card's 24 h) and
 *     CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1 (every Bash call starts at the vault root, where no agent writes, so an
 *     exact Always rule never runs a file the agent wrote by its bare name, agent-approve.js). A row that cannot be
 *     written (a thread.jsonl swapped for a symlink) stops the host and fails the run; runs.jsonl, outside the vault,
 *     still records it. Rows: `run` start, `text`, `step` (a tool call or a Codex patch),
 *     one `codex-blocked` card when Codex's automatic review declined an action (D12), `run` end; the ledger row
 *     agent:<id> (a routine input's routine:<slug>) from the host's cost; a runs.jsonl row. Every Codex turn runs
 *     between duty-guard's snapshot and check, as a duty does (its own snapshot, agents-chat-<id>): its sandbox holds
 *     its working folders (the Chief of Staff's, all of persona/), and a persona/<name>/ one holds instruction files
 *     instruction-guard may not see a shell write, as its chat folder (its cwd) would an AGENTS.md or AGENTS.override.md
 *     Codex reads into its next turns (R7); a restored trust file fails the run with a `cap` card. The check
 *     runs however the turn ends (a finally), and the snapshot is the worker's: one a killed worker leaves is checked
 *     by the reaper. The host leads its own process group, and once it has closed, however the turn ended, the worker
 *     empties that group before the check and before it lets the lock go (SIGTERM, a wait of at most KILL_WAIT_MS,
 *     SIGKILL, the same wait), so a command the host left running cannot write after the check; one still there after
 *     that gets a `cap` card, and the check runs anyway. Once the host has exited, however the turn ended, the run's open
 *     approval cards are denied, since the call that asked is gone (agent-approve.js stopCards: `by: ended`, a decision row
 *     each whose note says the turn ended; `by: stopped` for the user's stop); its instructions and routine cards stay
 *     open, answered after the turn by design (R2). The snapshot records the host when it starts (duty-guard
 *     hostStarted), and a Codex turn whose snapshot cannot (the guard lock, a failed write, a start ps cannot read) has
 *     its host's group killed at once and fails with a `cap` card.
 *     A handoff (an input from agent:<asker> with a ref, not itself an answer) owes an answer (D8): when its turn ends,
 *     however it ends, an `answer` row { ref, from: agent:<id>, text: the turn's final text or why it failed, status, via }
 *     goes in this thread and the asker's. When agent_ask stopped waiting first (it marked the ref late in the asker's
 *     state.json `asks`, checked and cleared under the asker's state lock), the answer row instead becomes the input of a
 *     report-back turn for the asker (D25): startTurn with kind `answer`, the chain going on and one more hop, so the
 *     Chief of Staff tells the user; with the asker unable to take a turn (off), the row lands in its thread alone.
 *     deps.workerSpawn is that startTurn's spawn. A handoff is answered exactly once, whatever becomes of it: the lock
 *     records the input its run serves, so a reaped run answers `killed` ("The agent's turn ended before it answered.")
 *     unless its thread already has that answer, and so does a turn a signal the user did not send ended (a shutdown's
 *     SIGTERM, a SIGHUP, a host that crashed: the run row says `killed`, `ended by <signal>`). Only a turn the user's
 *     `stop` ends answers `stopped`, and so does every queued handoff `stop` drops ("The user stopped this agent before
 *     it answered."). A stop ends a turn only when its signal reached the host while the host ran: stop records when it
 *     signalled the host (the lock's hostSignalled), which the worker compares with its host's exit, or it signalled
 *     the worker before the host started; a stop that found the host gone, or a signal after the host exited, leaves
 *     the turn its own outcome (R3). The worker compares with the moment it saw the exit, so a stop that lands in the
 *     few milliseconds between the host's exit and that moment still counts as a stop. The receiver's row goes in under
 *     its state lock; the asker's, and any report-back, after it is released. A routine's input (from routine:<slug>,
 *     with a ref) owes its thread a `routine` row the same way (§4.5):
 *     { slug, ref, run, status, text: the turn's final text or why it failed }, once, however the turn ends (a reaped run's
 *     `killed`, a stopped or dropped one's `stopped`); a turn that ended ok with an approval card no one answered (expired,
 *     passed over by a new message, or left open when its host exited) failed, its text naming the call. run-routine
 *     waits for that row (routineIn).
 *     A failure the worker cannot put in a row (an answer it could not deliver, a crash at startup, an uncaught
 *     error: agent.js) is a `worker-error` row in runs.jsonl, its message clipped to WORKER_ERROR_MAX.
 *     A group turn (its input's `group`; spec §4.6, rulings G3-G5) runs in the agent's `group:<g>` session and writes
 *     every row it owes (run, text, step, card, a handoff's answer; a reaped or stopped one's too) to the group's thread,
 *     `from: agent:<id>` (threadOf), never the agent's own; its lock and runs.jsonl row name the group. Its <context> adds
 *     the group's last messages (agent-groups.js groupContext), its prompt opens with where it is (groupNote), a Claude
 *     turn's --disallowedTools add the group's thread.jsonl and GROUP.md (groupDenied), and AOS_AGENT_GROUP names the group
 *     to its tools (empty for a direct turn). A Codex turn still runs in the agent's own chat folder, never the group's.
 *     A turn queued for a group the agent has left, or whose folder was deleted since, takes no turn: a `cap` card says
 *     why (for a deleted group in the agent's own chat: no append ever makes a group's folder again).
 *     A group handoff's answer stays in the group's thread: deliverAnswer only starts the lead's report-back turn there
 *     when agent_ask stopped waiting.
 *   stopAgent(vault, id, { env, graceMs, deps })  →  Promise<{ stopped, run, reaped, dropped, finishing }>: drops the
 *     queue (each dropped handoff answered `stopped`), marks the lock stopping, denies the stopped turn's open cards
 *     (agent-approve.js stopCards: `by: stopped`, a decision row each), stops the running turn's host and everything it
 *     started, recording in the lock when it first signals a running host (hostSignalled, R3) (its process group, which
 *     the host leads: SIGTERM, then after graceMs SIGKILL and a wait of at most
 *     KILL_WAIT_MS for the group to empty; once the host ends, the worker empties what is left before its check; never the
 *     worker, whose finally still runs the turn's guard check and closes the run), and reaps the lock if the worker is
 *     gone. Once the host has exited, or that wait ended with it still there, it denies the turn's open cards again, so
 *     one the host posted before its SIGTERM landed is denied too; a card a host that never exits posts after that is
 *     left to expire. A worker already dead is reaped first (the reaper's wait for its host included), and its run's
 *     cards are denied after it. `finishing`: the run's lock is still held when stop is done (a worker slow to end its
 *     turn, or a dead worker's host the reaper could not kill yet).
 *   reapIfDead(pathsFor(…), { now, notify, killWaitMs, env })  →  the reaped lock record, or null. A lock whose pid is
 *     dead (or reused) goes now; one that cannot be read goes once it is STALE_LOCK_MS old. A host that outlived its worker
 *     gets SIGKILL, with its process group, and a wait of at most killWaitMs (KILL_WAIT_MS) for the group to empty, and
 *     then its run's open cards are denied (agent-approve.js stopCards, as a stop's are), whatever the turn served; one
 *     still there after the wait leaves the lock, its run and its snapshot as they are, for the next reap (null). Then its
 *     run gets a `run` end row `status: killed` unless it has one, and stray running.*.tmp files are swept. No process is
 *     ever signalled unless the lock recorded its start time and that time still matches. When the run served a handoff,
 *     its `killed` answer goes in the thread and the record's `owed` lists it, for deliverAnswers once the state lock is
 *     released; when the worker had written its answer (from agent:<id>; a row from anyone else is not it) but died
 *     before the asker had it, `owed` lists that row, so the asker still gets it (or its report-back turn). The run's
 *     guard snapshot, left when its worker died before the check (a Codex turn), is checked as that check would have been
 *     (duty-guard checkLeftover, `notify` its notifier): its tamper restored with the trust-files card, and its snapshot
 *     no longer refuses the user's writes.
 *   reapAgent(vault, id, { env, deps })  →  the reaped lock record, or null: reapIfDead under the agent's state lock, then
 *     deliverAnswers for what it owes. When the reap freed the lock and inputs are still queued (a handoff queued behind
 *     the dead run), it starts their worker as startTurn would (the spawn marker; deps.workerSpawn, else a real fork).
 *     agent_ask calls it for the receiver at each look (agent-ask.js), so a receiver whose worker died answers `killed`,
 *     and a handoff queued behind it runs, while the asker waits.
 *   answerIn(thread, ref, id)  →  agent `id`'s `answer` row to handoff `ref` in the thread's tail, or null (a row with
 *     the ref from anyone else is not it); agent_ask looks for its answer with it. routineIn(thread, ref, from) is the
 *     same for a routine's row (from routine:<slug>).
 *   noteRow(vault, id, { kind, slug, status, text })  →  a `routine` or `team` row that starts no turn (D22): a duty's
 *     journal line (run-duty.sh), a seat run's summary or a channel post (teams.js noteLead). Its text, a model's words,
 *     loses its invisible characters first (invisible.js; line breaks and tabs stay), as every row an agent writes for
 *     the user does.
 *   personaOff(vault) / missingAgent(vault, id, dirs)  →  why the Chief of Staff, or agent `id`, cannot take a turn, or null.
 *   listThreads(vault, { env, now })  →  each agent: { id, running, run, held, queued, queuedBy, starting, stalled, workdirs,
 *     sessionHost, last, weekUsd, weekRuns }, so the HUD never reads the config home. `starting`: a worker's spawn marker
 *     is fresh (starting()); `stalled`: inputs are queued with no live lock, no worker starting and no session held in
 *     Code, so nothing drains them until a send, stop or agent_ask reaps (final review F9); the read reaps nothing.
 *     `queued` counts every input waiting, `queuedBy`
 *     the same by the session each will run in (`direct`, `group:<g>`: a queue entry carries its group), so a member's own
 *     chat counts only its own. weekUsd and weekRuns are weekSpend's: its last 7 days of turns from runs.jsonl (the Agents
 *     panel's spend, which no turn can write).
 *   weekSpend(ctl, now, { read })  →  { usd, runs }: the end rows of a control folder's runs.jsonl from the last 7 days,
 *     counted, and their usd summed (rounded to 6 places); a missing file, a worker-error row, or a torn or foreign line
 *     counts nothing. The file is read backwards from its end (agent-threads.js readBackwards), and the block holding the
 *     first row older than the window is the last one read; a file openChecked refuses counts nothing.
 *   nativeHosts(files)  →  the hosts whose agent file is the agent's own, not an `aos agents sync` mirror.
 *   workerFailed(id, error, { env, since })  →  a worker that broke outside a turn (agent.js): its worker-error row, and
 *     the spawn marker cleared when it predates the worker.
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
const STALE_LOCK_MS = AT.STALE_LOCK_MS;
const STOP_GRACE_MS = 5000;
/** How long a host sent SIGKILL gets to exit (killHost): stop's wait after its grace period (never more than its graceMs),
 *  and the reaper's for a host that outlived its worker, which it waits out under the state lock. */
const KILL_WAIT_MS = 2000;
/** How often stop and killHost look again. */
const STOP_POLL_MS = 100;
const REAP_SCAN_ROWS = 500;
const ERR_TAIL = 4000;
/** The duty-guard snapshot a Codex chat turn runs under: agents-chat-<id>, one per agent (one turn each: the one-turn
 *  lock), so two agents' turns never share one. */
const GUARD_SLUG = 'agents-chat';
/** A Codex chat turn's longest life as its guard snapshot records it (duty-guard lifeMs). A turn has no limit of its own,
 *  so this stands in for one: a dead turn's snapshot older than this restores nothing (it cannot tell the turn's writes
 *  from the user's own made since); it is quarantined with a notice listing what differs (final review F5). */
const AGENT_TURN_LIFE_MS = 60 * 60 * 1000;
const HOST_NAMES = { claude: 'Claude Code', codex: 'Codex' };
/** Tools that write (Bash can write anywhere): never in an agent's allowlist, whatever its file or allow.json says. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash']);
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Skill'];
/** The agenticos tools every agent turn may call without a card (D24: to-dos and notifications go through these;
 *  agent_instructions and routine_propose post a card of their own). */
const AGENTICOS_TOOLS = ['todo_add', 'notify_post', 'agent_instructions', 'routine_propose', 'recall', 'memory_search', 'memory_read'].map((n) => `mcp__plugin_agenticos_agenticos__${n}`);
/** The Chief of Staff's handoff tools (D22): in its allowlist, in every other agent's deny list (deniedFor); agent-ask.js
 *  refuses anyone else anyway. */
const CHIEF_TOOLS = ['agent_ask', 'agent_read'].map((n) => `mcp__plugin_agenticos_agenticos__${n}`);
/** The instruction files a host reads on its own (R7; write-areas.js HOST_INSTRUCTION_FILES, the one list): Claude Code a
 *  CLAUDE.md or CLAUDE.local.md in any folder it reads (a Claude turn runs from the vault), Codex an AGENTS.md or
 *  AGENTS.override.md in each folder down to its cwd (a Codex turn's is the chat folder). One in an agent's chat folder
 *  would be standing instructions the user never approved (agent_instructions posts a card for every change), so
 *  deniedFor keeps a Claude turn from writing one there and duty-guard puts back what a Codex turn wrote there. */
const INSTRUCTION_FILES = require('./write-areas.js').HOST_INSTRUCTION_FILES;
/** persona/ folders that are no agent's working folder, though write-areas.js reads persona/<name>/ as one. */
const NOT_AGENT_FOLDERS = ['agents', 'groups', 'teams'];
/** What no working folder may be or sit in: the runtime's own. */
const RUNTIME_FOLDERS = {
  'persona/teams': 'the teams\' boards, channels and dispatch markers',
  'persona/agents': 'every agent\'s chat, its own included (an agent writes its chat folder without a working folder)',
  'persona/groups': 'the group chats',
};
/** What no working folder may be or sit in though a duty may write there: what feeds every session, in write-areas.js
 *  LOCAL_DENY's words (the session bootstrap and the runtime's caches, agents.json's commands among them; the memories).
 *  Kept apart from RUNTIME_FOLDERS, whose names are reserved agent ids. */
const SESSION_FEEDS = ['brain/_index', 'brain/memory'];
/** Agent and group ids `new` never makes (compared lowercased): the Chief of Staff's, the names write-areas.js
 *  instructionKind reads as instructions under persona/agents/, where the agent's chat folder would be, the runtime's
 *  folders under persona/ (RUNTIME_FOLDERS: teams, agents, groups), which no agent's own persona/<name>/ may be, and
 *  `everyone`, which a group's @everyone means (agent-groups.js routeGroup). */
const RESERVED_IDS = ['persona', 'duties', 'routines', 'skills', 'identity.md', 'playbook.md', ...Object.keys(RUNTIME_FOLDERS).map((f) => f.split('/')[1]), 'everyone'];
const NAME_MAX = 60;
const FROM_RE = /^(user|agent:[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}|routine:[a-zA-Z0-9][a-zA-Z0-9._-]{0,80})$/;
const REF_RE = /^[A-Za-z0-9._:-]{1,80}$/;
/** A thread row's id (agent-threads.js newRowId): the group row a group input answers. */
const ROW_RE = /^r_[0-9a-z]{1,40}$/;
/** A routine input's own model (run-routine's), a model id as both hosts spell one. */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const STATUS_RE = /^[a-z][a-z-]{0,30}$/;
const NOTE_KINDS = ['routine', 'team'];
const VIAS = ['turn', 'session'];
/** MCP_TOOL_TIMEOUT for a Claude turn: a user-started turn's approval card lives 24 h (D28), plus five minutes' slack. */
const MCP_WAIT_MS = 24 * 60 * 60 * 1000 + 5 * 60 * 1000;
/** The answer a handoff gets when its turn never finished: a signal the user did not send ended it (a shutdown's SIGTERM,
 *  a SIGHUP, a host or worker that crashed or was killed), or the user stopped the agent (`stop`). */
const ENDED = { status: 'killed', text: 'The agent\'s turn ended before it answered.' };
const STOPPED = { status: 'stopped', text: 'The user stopped this agent before it answered.' };
/** A worker-error row's message, at most (runs.jsonl). */
const WORKER_ERROR_MAX = 500;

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

/** { vault, thread, ctl, guard }: the chat folder in the vault, the control folder outside it (D21; see the module
 *  comment), and the duty-guard snapshot a Codex turn of `id` runs under (agents-chat-<id>, beside the control folder). */
function pathsFor(vault, id, env = process.env) {
  const G = require('../persona/duty-guard.js');
  return { vault, thread: AT.threadDir(vault, checkId(id)), ctl: AT.approvalDir(id, env), guard: G.guardDir(`${GUARD_SLUG}-${id}`, G.configHome(env)) };
}

/** The chat folder, vault-relative: what an agent's own Edit/Write rules and the thread deny rules name. */
const chatRel = (id) => path.posix.join('persona', 'agents', id);

/** Where agent `id`'s rows for group `g` go (null or '': no group): { dir, from, group, tag, gone }. A group's go to its
 *  thread from agent:<id>, `tag` { agent: <id> } for its card and decision rows (G3); any other's to the agent's own thread
 *  from <id>. A group whose folder is gone (deleted by hand) is never made again by an append: its rows go to the agent's
 *  own thread, and `gone` names it. A turn's input carries its group (threadOf(vault, id, input.group)), a turn's tools
 *  have it from AOS_AGENT_GROUP (agent-approve.js), a card's request records it. */
function threadOf(vault, id, g = null) {
  const own = { dir: AT.threadDir(vault, id), from: id, group: null, tag: {}, gone: null };
  if (typeof g !== 'string' || !g) return own;
  const dir = AT.threadDir(vault, g, { group: true });
  return fs.existsSync(dir) ? { dir, from: `agent:${id}`, group: g, tag: { agent: id }, gone: null } : { ...own, gone: g };
}
/** The group a turn's input (a queue entry, or the lock's record of one) is for, or null. */
const groupOf = (input) => (input && typeof input.group === 'string' && input.group ? input.group : null);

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

/** See the module comment. `files` is teams.js agentFiles'. */
function nativeHosts(files) {
  const A = require('./agent-translate.js');
  return H.HOSTS.filter((h) => files[h] && !A.readMarker(readText(files[h]) || '', h === 'claude' ? 'md' : 'toml'));
}

/** The one host whose agent file is the agent's own (not an `aos agents sync` mirror), or null. */
function ownHost(files) {
  const native = nativeHosts(files);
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
    // Chat turns are agent:persona rows under agents.perDayUsd when set (checked before this), never persona.perDayUsd.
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

/** Why a vault-relative path is in a guarded area, or null: write-areas.js refusal() (the vault itself, a dot-path, a
 *  guarded or executable area, an instruction area, or a folder holding one), but for persona/<name>/ itself, which
 *  refusal() names for the instructions it can hold and which is an agent's own working folder (D21). An Always file
 *  rule passes it first (agent-approve.js relRefusal). */
function areaRefusal(rel) {
  const WA = require('./write-areas.js');
  const why = WA.refusal(rel);
  const p = WA.fold(rel).split('/');
  const agentFolder = p.length === 2 && p[0] === 'persona' && !NOT_AGENT_FOLDERS.includes(p[1]) && WA.instructionKind(rel) === 'agent';
  return why && !agentFolder ? why : null;
}

/** Why a vault-relative folder may not be an agent's working folder (agent.json workdirs, D24), or null: one equal to or
 *  under a RUNTIME_FOLDERS or SESSION_FEEDS entry (compared folded), else areaRefusal. persona/<name>/ is allowed: the
 *  IDENTITY.md, PLAYBOOK.md, duties/, routines/ and skills/ in it stay refused as workdirs, instruction-guard denies a
 *  headless turn's writes to them, and duty-guard restores them after a Codex turn. */
function workdirRefusal(rel) {
  const WA = require('./write-areas.js');
  const f = WA.fold(rel);
  const area = Object.keys(RUNTIME_FOLDERS).find((g) => f === g || f.startsWith(`${g}/`));
  if (area) return `the runtime's (${area}/: ${RUNTIME_FOLDERS[area]})`;
  return feedRefusal(rel) || areaRefusal(rel);
}

/** Why a vault-relative path feeds every session, or null: one equal to or under a SESSION_FEEDS folder (compared folded),
 *  and with `names` a file write-areas.js LOCAL_DENY names (AGENTICOS.md, MEMORY.md and every HOST_INSTRUCTION_FILES name:
 *  CLAUDE.md, CLAUDE.local.md, AGENTS.md, AGENTS.override.md) at any depth.
 *  workdirRefusal asks for the folders; an Always file rule for both (agent-approve.js relRefusal, final review F2). */
function feedRefusal(rel, { names = false } = {}) {
  const WA = require('./write-areas.js');
  const f = WA.fold(rel);
  const feed = SESSION_FEEDS.find((g) => f === g || f.startsWith(`${g}/`));
  if (feed) return `it feeds every session (${feed}/: ${WA.LOCAL_DENY.find((d) => d.label === `${feed}/`).why})`;
  if (!names) return null;
  const base = f.split('/').pop();
  const named = WA.LOCAL_DENY.find((d) => !d.dir && WA.fold(d.label) === base);
  return named ? `it feeds every session (a file named ${named.label})` : null;
}

/** The agent's working folders from its agent.json (in the control folder, never the vault), vault-relative, each
 *  checked (Task 7's `set` writes them). */
function workdirsOf(vault, id, { env = process.env } = {}) {
  const WA = require('./write-areas.js');
  const out = [];
  for (const w of AT.readAgentConfig(pathsFor(vault, id, env).ctl).workdirs) {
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

/** allow.json's rules (an array of strings; Always on a card adds one): only those agent-approve.js ruleRefusal passes,
 *  so no bare writing tool, unbounded Bash, wide or guarded path, or another agent's folder is ever honoured. */
function allowRules(vault, id, env) {
  const AA = require('./agent-approve.js');
  return AA.readAllow(path.join(AT.approvalDir(id, env), 'allow.json')).map((r) => r.trim()).filter((r) => r && !AA.ruleRefusal(r, { vault, id, env }));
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
    own(chatRel(id));
    for (const t of CHIEF_TOOLS) add(t);
  } else {
    for (const t of agentTools(id, dirs || dirsFor(env))) add(t);
    own(chatRel(id));
    for (const rel of workdirsOf(vault, id, { env })) own(rel);
  }
  for (const t of AGENTICOS_TOOLS) add(t);
  for (const r of allowRules(vault, id, env)) add(r);
  return host === 'codex' ? [] : out;
}

/** The folders a Claude turn of `id` may write, vault-relative: its chat folder and its working folders; the Chief of
 *  Staff's chat folder and the folders of the duties' scope (duty-guard writeScope). */
function writableFor(vault, id, { env = process.env } = {}) {
  checkId(id);
  const out = [chatRel(id)];
  const more = id === AT.PERSONA_ID
    ? require('../persona/duty-guard.js').writeScope({ vault }).entries.filter((e) => e.dir).map((e) => e.rel)
    : workdirsOf(vault, id, { env });
  for (const rel of more) if (!out.includes(rel)) out.push(rel);
  return out;
}

/** A Claude turn's --disallowedTools: its thread, which only the runtime writes (the chat folder is otherwise its own);
 *  every dot-path under its chat folder and each of `folders` (writableFor: .git/** and any .* file or folder, Claude's
 *  gitignore-style rules, so no turn plants a git config whose command a read-only `git status` would run, final review
 *  F3); every INSTRUCTION_FILES name at any depth under its chat folder, the Chief of Staff's under each of `folders` too
 *  (the duties' folders; R7: an agent's working folders may hold a project's own instructions, which it may edit); each
 *  relative and, with `vault`, absolute through each form of its path (duty-guard vaultForms: a relative rule did not
 *  match through a symlinked vault in duty-guard's live probe, and a deny must match); and for any agent but the Chief of
 *  Staff its handoff tools (D22), so a call is denied outright, never a card. */
function deniedFor(id, folders = [], { vault } = {}) {
  const chat = chatRel(checkId(id));
  const thread = `${chat}/thread.jsonl`;
  const forms = vault ? require('../persona/duty-guard.js').vaultForms(vault) : [];
  const atForms = (rel) => [rel, ...forms.map((v) => `/${v}/${rel}`)];
  const add = (list, r) => { if (!list.includes(r)) list.push(r); };
  const dots = [];
  for (const rel of [chat, ...folders]) {
    for (const at of atForms(rel)) for (const t of ['Edit', 'Write']) for (const p of ['**/.*', '**/.*/**']) add(dots, `${t}(${at}/${p})`);
  }
  const instructions = [];
  for (const rel of id === AT.PERSONA_ID ? [chat, ...folders] : [chat]) {
    for (const at of atForms(rel)) for (const t of ['Edit', 'Write']) for (const n of INSTRUCTION_FILES) add(instructions, `${t}(${at}/**/${n})`);
  }
  return [`Edit(${thread})`, `Write(${thread})`, ...dots, ...instructions, ...(id === AT.PERSONA_ID ? [] : CHIEF_TOOLS)];
}

/** A Codex turn's --add-dir folders (absolute, made when missing): the workdirs; for the Chief of Staff the duties' scope
 *  (persona/, under duty-guard's snapshot and check, plus duty-guard's folders outside it). */
function codexDirsFor(vault, id, env) {
  const abs = (rel) => path.join(path.resolve(vault), ...rel.split('/'));
  const dirs = id === AT.PERSONA_ID
    ? [abs('persona'), ...require('../persona/duty-guard.js').codexDirs({ vault }).dirs]
    : workdirsOf(vault, id, { env }).map(abs);
  for (const d of dirs) { try { fs.mkdirSync(d, { recursive: true }); } catch { /* codex says so */ } }
  return [...new Set(dirs)];
}

// ── the lock (all in the control folder) ──

/** Remove running.*.tmp files a hard kill left mid-takeLock (never the one a live taker is writing: they are seconds old). */
function sweepTmp(ctl, now) {
  let names = [];
  try { names = fs.readdirSync(ctl); } catch { return; }
  for (const n of names) {
    if (!/^running\..+\.tmp$/.test(n)) continue;
    const p = path.join(ctl, n);
    try { if (now - fs.statSync(p).mtimeMs > STALE_LOCK_MS) fs.unlinkSync(p); } catch { /* gone */ }
  }
}

/** Whether `pid` is still the process the lock recorded: alive, with a recorded start time that matches. No start, no
 *  match: a pid read from a file is never signalled on faith (a reused or forged pid could be anyone's). */
function sameProcess(pid, start) {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(start)) return false;
  try { process.kill(pid, 0); } catch (e) { if (!e || e.code !== 'EPERM') return false; }
  const now = T.processStart(pid);
  return now !== null && Math.abs(now - start) <= 2000;
}

function signal(pid, sig) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, sig); } catch { /* gone */ }
}

/** Whether host `pid` still runs anything: its process group (a host leads its own: runHost spawns it detached), so a
 *  child it started counts until it exits too; a host from before that, by its pid and recorded start. Only for a host
 *  stop or the reaper first matched by its start (sameProcess): a group is found through its leader, never on faith. */
function hostRuns(pid, start) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try { process.kill(-pid, 0); return true; } catch (e) { if (e && e.code === 'EPERM') return true; }
  return sameProcess(pid, start);
}

/** `sig` to host `pid`'s process group, so what it started gets it too (to the pid alone for a host that leads none). The
 *  worker leads a group of its own, which is never signalled. */
function signalHost(pid, sig) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(-pid, sig); } catch { signal(pid, sig); }
}

/** SIGKILL the host `pid` and its process group while the host is still the process the lock recorded (`start`; `known`:
 *  the caller matched it already), and wait at most `ms` for the group to empty, blocking (the reaper waits under the
 *  state lock). stop calls it after its grace period, the reaper for a host that outlived its worker. → whether it is
 *  gone (true too for none). */
function killHost(pid, start, ms = KILL_WAIT_MS, { known = false } = {}) {
  if (!known && !sameProcess(pid, start)) return true;
  if (!hostRuns(pid, start)) return true;
  signalHost(pid, 'SIGKILL');
  return waitHost(pid, start, ms);
}

/** Wait at most `ms`, blocking, while host `pid` still runs anything (hostRuns). → whether it is gone. */
function waitHost(pid, start, ms) {
  const until = Date.now() + ms;
  while (hostRuns(pid, start)) {
    if (Date.now() >= until) return false;
    fsx.sleepSync(STOP_POLL_MS);
  }
  return true;
}

/** The worker, once its host has closed, however the turn ended (its own end, a stop, an error), and before the turn's
 *  guard check (K4): what is left of the host's process group (a command it backgrounded, one that ignores SIGTERM) gets
 *  SIGTERM, a wait of at most KILL_WAIT_MS, then SIGKILL and the same wait. The worker spawned the host, so the group is
 *  the host's: its id stays reserved while any member is left. → whether the group is empty. */
function emptyHostGroup(pid, start) {
  if (!hostRuns(pid, start)) return true;
  signalHost(pid, 'SIGTERM');
  if (waitHost(pid, start, KILL_WAIT_MS)) return true;
  signalHost(pid, 'SIGKILL');
  return waitHost(pid, start, KILL_WAIT_MS);
}

/** The worker's own stop of the host it runs (`ctl.child`): on a signal to the worker, a row it cannot write, a crash
 *  (agent.js), `sig` goes to the host's whole process group. */
function stopHost(ctl, sig = 'SIGTERM') {
  if (ctl && ctl.child && ctl.child.pid) signalHost(ctl.child.pid, sig);
}

/** Whether a worker is starting (state.spawning, set by whoever started it, cleared by the worker, or by its spawner when
 *  the spawn fails; stale after STALE_LOCK_MS, and at once when it is stamped in the future: the clock went back). */
function starting(s) {
  const age = s.spawning && Number.isFinite(s.spawning.at) ? Date.now() - s.spawning.at : -1;
  return age >= 0 && age < STALE_LOCK_MS;
}

/** Whether state.held is a live Open in Code terminal: attachAgent's process, by its pid and the start time it recorded
 *  (by its pid alone when ps could not tell the start). A hold whose process is gone (a killed terminal) is dropped from
 *  `s`, so its agent's turns run again. Call it under the state lock when `s` is written back; listThreads calls it on an
 *  unlocked read copy, which is fine because nothing is written back. */
function liveHold(s) {
  const h = s.held;
  if (!h) return false;
  let live = false;
  if (Number.isFinite(h.start)) live = sameProcess(h.pid, h.start);
  else if (Number.isInteger(h.pid) && h.pid > 0) { try { process.kill(h.pid, 0); live = true; } catch (e) { live = !!e && e.code === 'EPERM'; } }
  if (!live) s.held = null;
  return live;
}

/** The `run` start and end rows of `run` in the thread's tail: { start, end } (null each when absent). */
function runRows(thread, run) {
  const { rows } = AT.readRows(thread, { last: REAP_SCAN_ROWS });
  const find = (phase) => rows.find((r) => r.kind === 'run' && r.phase === phase && r.run === run) || null;
  return { start: find('start'), end: find('end') };
}

/** A runs.jsonl row and a `run` end row for a turn nobody closed, unless the thread's tail already has its end. The
 *  runs.jsonl row goes first: it is outside the vault, so a thread that cannot be written (appendRow throws) still has
 *  its run recorded. `where` is the turn's threadOf (a group turn's run is in its group's thread); none: the agent's. */
function closeRun(P, run, { status, error }, where = null) {
  const dir = where ? where.dir : P.thread;
  let start = null;
  let end = null;
  try { ({ start, end } = runRows(dir, run)); } catch { /* an unreadable thread: close the run anyway */ }
  if (end) return false;
  const s = start || {};
  const agent = path.basename(P.thread);
  const ts = new Date().toISOString();
  const host = s.host || null;
  const model = s.model || null;
  const session = s.session || null;
  const group = where && where.group ? { group: where.group } : {};
  T.appendJsonl(path.join(P.ctl, 'runs.jsonl'), { schema: 1, ts, run, agent, host, model, session, usd: null, status, error, ms: null, ...group });
  AT.appendRow(dir, { kind: 'run', phase: 'end', ts, from: s.from || (where ? where.from : agent), run, host, model, session, usd: null, status, error });
  return true;
}

/** The trust-files card a Codex turn's guard check posts when it restored something (`restored`, `kept`: check's). */
function guardCard(vault, id, g, what) {
  const names = g.restored.map((r) => r.path).join(', ');
  const title = id === AT.PERSONA_ID ? 'The Chief of Staff\'s trust files were restored' : `The trust files ${id} changed were restored`;
  return { kind: 'card', type: 'cap', title, body: `${what} changed ${names}, which no turn may write. duty-guard put them back and kept the turn's version in ${path.relative(vault, g.kept)}.` };
}

/** A dead run's guard snapshot (its Codex turn's, when the worker died before its check), checked now as that check would
 *  have been: duty-guard.js checkLeftover. A restore gets the turn's trust-files card, where its rows went (`where`). */
function guardLeftover(P, notify, where = null) {
  let g = null;
  try { g = require('../persona/duty-guard.js').checkLeftover({ vault: P.vault, dir: P.guard, notify }); } catch (e) {
    workerError(P.ctl, path.basename(P.thread), `the dead turn's guard check did not complete: ${e.message}`);
    return;
  }
  if (!g || !g.restored || !g.restored.length) return;
  const id = path.basename(P.thread);
  const c = newCardId();
  const at = where || { dir: P.thread, from: id, group: null };
  try { AT.appendRow(at.dir, { ...guardCard(P.vault, id, g, 'The turn that ended before it finished'), id: c, card: c, from: at.from, ...(at.tag || {}) }); } catch { /* STATE.md has the guard's flag */ }
}

/** See the module comment. Call it under the state lock, so two senders never both close one run. `notify` is the guard
 *  check's notifier (tests'); `killWaitMs` how long a host that outlived its worker gets to exit; `env` the one pathsFor
 *  had (its run's cards). */
function reapIfDead(P, { now = Date.now(), notify, killWaitMs = KILL_WAIT_MS, env = process.env } = {}) {
  sweepTmp(P.ctl, now);
  const info = AT.lockInfo(P.ctl);
  if (!info || info.alive) return null;
  if (info.unreadable && !(Number.isFinite(info.mtimeMs) && now - info.mtimeMs > STALE_LOCK_MS)) return null;
  // A host that outlived its worker is killed and gone before its run is closed and its guard snapshot checked: one still
  // running could write after the check. One that does not exit in time keeps the lock and the snapshot for the next reap.
  // Either way, the cards it posted until then are denied, whatever its turn served, as a stop's are (K2).
  if (sameProcess(info.child, info.childStart)) {
    const gone = killHost(info.child, info.childStart, killWaitMs, { known: true });
    if (P.vault && info.run) {
      try { require('./agent-approve.js').stopCards(P.vault, path.basename(P.thread), info.run, { env }); } catch { /* they expire */ }
    }
    if (!gone) return null;
  }
  // The run's rows went where its input says: a group turn's to its group's thread (the lock records the input it served).
  const input = info.input && typeof info.input === 'object' ? info.input : null;
  const id = path.basename(P.thread);
  let where = null;
  try { where = P.vault ? threadOf(P.vault, id, groupOf(input)) : null; } catch { /* a group id that is not one: the agent's own */ }
  const dir = where ? where.dir : P.thread;
  if (info.run) {
    try { closeRun(P, info.run, { status: 'killed', error: 'the worker stopped before the turn ended' }, where); } catch { /* the thread cannot be written: runs.jsonl has it */ }
  }
  if (P.vault && P.guard) guardLeftover(P, notify, where); // its trust files come back, and its snapshot stops refusing user writes
  // The handoff this run served is answered once: here, unless the worker wrote its answer before it died; and one it
  // wrote but died before delivering is delivered from here.
  if (owesAnswer(input)) {
    try {
      const have = answerIn(dir, input.ref, id);
      if (!have) info.owed = [{ input, row: AT.appendRow(dir, answerRow(id, input, ENDED)) }];
      else if (P.vault && !delivered(P.vault, id, input)) info.owed = [{ input, row: have }];
    } catch { /* the thread cannot take the row: agent_ask times out */ }
  } else if (owesRoutine(input)) {
    // So is a routine's row, which its run-routine waits for.
    try { if (!routineIn(dir, input.ref, input.from)) AT.appendRow(dir, routineRow(input, ENDED, info.run)); } catch { /* run-routine times out */ }
  }
  AT.releaseLock(P.ctl);
  return info;
}

/** See the module comment. */
function reapAgent(vault, id, { env = process.env, deps = {} } = {}) {
  const P = pathsFor(vault, id, env);
  const info = AT.lockInfo(P.ctl);
  if (!info || info.alive) return null; // the cheap look first: the state lock only for a lock that may be dead
  let reaped = null;
  let started = false;
  const marker = Date.now();
  AT.updateState(P.ctl, (s) => {
    reaped = reapIfDead(P, { notify: deps.guardNotify, env });
    // What queued behind the dead run (a handoff, say) gets a worker, as a send would start one.
    started = !!reaped && !liveHold(s) && s.queue.length > 0 && !starting(s) && !AT.lockInfo(P.ctl);
    if (started) s.spawning = { at: marker };
  });
  if (reaped && reaped.owed) deliverAnswers(vault, id, reaped.owed, { env, deps });
  if (started) {
    try { spawnWorker(vault, id, { env, spawn: deps.workerSpawn || nodeSpawn, marker }); } catch { AT.updateState(P.ctl, (s) => { delete s.spawning; }); }
  }
  return reaped;
}

/** The lock's record while it is `run`'s, else null. */
function lockOf(ctl, run) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(ctl, 'running.json'), 'utf8'));
    return rec && rec.run === run ? rec : null;
  } catch { return null; }
}

/** Hold the thread's state lock (updateState's) without rewriting state.json: every lock patch and a worker's release go
 *  under it, so a patch never recreates a lock just released, and two patches never drop each other's field. */
function underStateLock(ctl, fn) { return T.withLock(path.join(ctl, 'state.json'), fn); }

/** Merge `patch` into the lock while it is `run`'s: the host's pid (so `stop` and a reaper can reach it), a stop request.
 *  Call it under the state lock. */
function patchLock(ctl, run, patch) {
  const rec = lockOf(ctl, run);
  if (!rec) return; // the lock is gone: the turn is being stopped or reaped
  try { fsx.writeAtomic(path.join(ctl, 'running.json'), JSON.stringify({ ...rec, ...patch })); } catch { /* best effort */ }
}

/** stop, just before it signals the running host of `run`: the time, in the lock (hostSignalled, the first one kept), which
 *  the worker compares with its host's exit (R3: only a signal sent while the host ran makes the turn the user's stop). */
function markSignalled(ctl, run) {
  underStateLock(ctl, () => {
    const rec = lockOf(ctl, run);
    if (rec && !Number.isFinite(rec.hostSignalled)) patchLock(ctl, run, { hostSignalled: Date.now() });
  });
}

// ── send ──

/** Start the detached worker: `node agent.js --worker <id>`, outliving the caller (the app, a terminal, an MCP server).
 *  `marker` is the spawn marker's `at` its caller set: a spawn that fails after this returns (no node) clears it, so the
 *  next send starts one at once, and leaves a worker-error row; the input stays queued. */
function spawnWorker(vault, id, { env = process.env, spawn = nodeSpawn, marker } = {}) {
  const child = spawn(process.execPath, [AGENT_JS, '--worker', id], { detached: true, stdio: 'ignore', env: { ...env, AOS_VAULT: vault } });
  if (child && typeof child.on === 'function') {
    child.on('error', (e) => {
      const ctl = AT.approvalDir(id, env);
      workerError(ctl, id, `the worker could not start: ${e.message}`);
      try { AT.updateState(ctl, (s) => { if (s.spawning && s.spawning.at === marker) delete s.spawning; }); } catch { /* the next send's marker check */ }
    });
  }
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

/** The most one message to an agent may be (its text, UTF-8): every queued input carries its text in state.json. */
const MESSAGE_MAX = 256 * 1024;

/** Refusal for a message over MESSAGE_MAX (startTurn; agent-groups.js sendGroup before it posts the row). */
function messageCap(text) {
  const n = Buffer.byteLength(String(text));
  if (n > MESSAGE_MAX) throw new T.Refusal(`a message over 256 KB is refused (this one is ${Math.ceil(n / 1024)} KB): send a shorter one, or put the text in a file in the vault and send its path`);
}

/** See the module comment. Throws UsageError (a bad id, --from or --ref) or Refusal (no such agent, a message over
 *  MESSAGE_MAX, a queue its state.json could not hold). */
function startTurn(vault, id, input = {}, { env = process.env, spawn = nodeSpawn, cfg, dirs, guardNotify } = {}) {
  checkId(id);
  const text = String(input.text === undefined || input.text === null ? '' : input.text);
  if (!text.trim()) throw new T.UsageError('nothing to send');
  messageCap(text);
  const from = input.from || 'user';
  if (!FROM_RE.test(from)) throw new T.UsageError(`bad --from: ${from} (user, agent:<id> or routine:<slug>)`);
  const ref = input.ref === undefined || input.ref === null || input.ref === '' ? null : String(input.ref);
  if (ref !== null && !REF_RE.test(ref)) throw new T.UsageError(`bad --ref: ${ref}`);
  const kind = input.kind || 'user';
  if (!AT.ROW_KINDS.includes(kind)) throw new T.UsageError(`bad row kind: ${kind}`);
  const given = (v) => v !== undefined && v !== null;
  if (given(input.via) && !VIAS.includes(input.via)) throw new T.UsageError(`bad via: ${input.via} (turn or session)`);
  if (given(input.status) && !STATUS_RE.test(String(input.status))) throw new T.UsageError(`bad status: ${input.status}`);
  // A handoff keeps the caller's chain and adds a hop (D27, agents.maxHops); anything else starts a fresh chain.
  const relay = from.startsWith('agent:');
  const chain = relay ? String(given(input.chain) ? input.chain : env.AOS_AGENT_CHAIN || '') : '';
  if (chain && !chain.split(',').every((c) => T.AGENT_RE.test(c))) throw new T.UsageError(`bad chain: ${chain}`);
  if (given(input.hops) && !(Number.isInteger(input.hops) && input.hops >= 0)) throw new T.UsageError(`bad hops: ${input.hops}`);
  const hops = relay ? (given(input.hops) ? input.hops : (Number(env.AOS_AGENT_HOPS) || 0) + 1) : 0;
  const extra = { ...(given(input.via) ? { via: input.via } : {}), ...(given(input.status) ? { status: String(input.status) } : {}) };
  // A routine's own model and budget (run-routine: the routine file's) ride in the queue to its turn, never on the row.
  const routine = from.startsWith('routine:');
  if (given(input.model) && !(routine && typeof input.model === 'string' && MODEL_RE.test(input.model))) throw new T.UsageError(`bad model: ${input.model} (only a routine input carries one)`);
  if (given(input.budget) && !(routine && money(input.budget, null) !== null)) throw new T.UsageError(`bad budget: ${input.budget} (only a routine input carries one)`);
  const own = { ...(given(input.model) ? { model: input.model } : {}), ...(given(input.budget) ? { budget: input.budget } : {}) };
  // A group input: its row is already in the group's thread (agent-groups.js sendGroup, agent-ask.js ask), and only the
  // group's lead or a member takes it (G1).
  const group = given(input.group) && input.group !== '' ? String(input.group) : null;
  if (group !== null) {
    require('./agent-groups.js').memberOf(vault, group, id);
    if (typeof input.row !== 'string' || !ROW_RE.test(input.row)) throw new T.UsageError('a group input names the row its sender put in the group\'s thread');
  }
  const why = missingAgent(vault, id, dirs || dirsFor(env, cfg || defaultConfig()));
  if (why) throw new T.Refusal(why);
  const P = pathsFor(vault, id, env);
  let row = null;
  let held = false;
  let started = false;
  let reaped = null;
  const marker = Date.now();
  // One critical section with the worker's pop: either this input is queued before the worker looks, or the worker has
  // released the lock and this starts the next one. The row goes in under it too, so rows and queue keep one order. A
  // worker that is still starting (a fork takes a moment to take the lock) is the spawn marker: no second one starts.
  const entry = (r) => ({ row: r.id, kind, from, text, ref, chain, hops, ...extra, ...own, ts: r.ts, ...(group ? { group } : {}) });
  AT.updateState(P.ctl, (s) => {
    // First, before anything is written: a queue state.json could not hold (updateState writes none past AT.STATE_MAX)
    // is refused here, so no row lands that no turn takes.
    s.queue.push(entry({ id: `r_${'0'.repeat(16)}`, ts: new Date().toISOString() }));
    const fits = Buffer.byteLength(`${JSON.stringify(s, null, 2)}\n`) <= AT.STATE_MAX;
    s.queue.pop();
    if (!fits) throw new T.Refusal(`${id}'s queue is full (its state would pass ${AT.STATE_MAX} bytes): let the queued messages run, or stop it, then send again`);
    reaped = reapIfDead(P, { notify: guardNotify, env });
    const AA = require('./agent-approve.js');
    AA.expireCards(vault, id, { env, cfg });
    AA.pruneCards(id, { env });
    if (from === 'user') {
      const moved = AA.moveOn(vault, id, { env }); // D28: the user moved on, so the open card is denied and this runs next
      // in a group, whichever chat the card was in: shown there by its decision row, and here by a note (ruling N2)
      if (group) require('./agent-groups.js').movedOnNote(vault, group, id, moved);
    }
    row = group ? { id: input.row, ts: new Date().toISOString() } : AT.appendRow(P.thread, { kind, from, text, ...(ref ? { ref } : {}), ...extra });
    s.queue.push(entry(row));
    held = liveHold(s);
    started = !held && !starting(s) && !AT.lockInfo(P.ctl);
    if (started) s.spawning = { at: marker };
  });
  if (reaped && reaped.owed) deliverAnswers(vault, id, reaped.owed, { env, deps: { workerSpawn: spawn, cfg, dirs } });
  if (started) {
    try { spawnWorker(vault, id, { env, spawn, marker }); } catch (e) { AT.updateState(P.ctl, (s) => { delete s.spawning; }); throw e; }
  }
  return { row, queued: !started, started, held };
}

// ── the worker ──

/** The prompt a turn gets: the user's text as typed; a handoff or routine input says who sent it. A handoff (`asked`)
 *  says the reply goes back as the answer (D27: a question goes in it); a late answer (`answer`, D25) asks the Chief of
 *  Staff to tell the user. A group turn's (`group`, readGroup's, and `id`, the agent taking it) says where it is
 *  (agent-groups.js groupNote), and its report-back asks the lead to tell the group. */
function promptFor(input, group = null, id = null) {
  const text = String(input.text || '');
  const note = group ? `${require('./agent-groups.js').groupNote(group, id)}\n\n` : '';
  const there = group ? ` in the group chat "${group.name}"` : '';
  const audience = group ? 'the group' : 'the user';
  if (!input.from || input.from === 'user') return `${note}${text}`;
  const ref = input.ref ? ` (ref ${input.ref})` : '';
  if (input.kind === 'answer' && input.from.startsWith('agent:')) {
    const who = input.from.slice('agent:'.length);
    const ok = !input.status || input.status === 'ok';
    return ok
      ? `${who} answered your handoff${ref}${there} after agent_ask stopped waiting. Tell ${audience} the result in a short reply.\n\n${text}`
      : `${who}'s turn on your handoff${ref}${there} ended ${input.status} after agent_ask stopped waiting. Tell ${audience} what happened in a short reply.\n\n${text}`;
  }
  if (input.kind === 'asked') {
    return group
      ? `From ${input.from}${ref},${there}: your last message in this turn is posted there as your answer, so put any question you have in it.\n\n${text}`
      : `From ${input.from}${ref}. Your last message in this turn goes back as your answer, so put any question you have in it.\n\n${text}`;
  }
  return `${note}From ${input.from}${ref}:\n\n${text}`;
}

/** Whether a turn's input (a queue entry, or the lock's record of one) is a handoff that owes its asker an answer: from
 *  an agent, with a ref, and not itself an answer (a report-back answers nobody). */
function owesAnswer(input) {
  return !!input && !!input.ref && typeof input.from === 'string' && input.from.startsWith('agent:') && input.kind !== 'answer';
}

/** The answer to `ref` from agent `id` in the thread's tail, or null (a row with the ref from anyone else is not it). */
function answerIn(thread, ref, id) {
  return AT.readRows(thread, { last: REAP_SCAN_ROWS }).rows.find((r) => r.kind === 'answer' && r.ref === ref && r.from === `agent:${id}`) || null;
}

/** Whether the asker of handoff `input` already has agent `id`'s answer (deliverAnswer's row, or the report-back input
 *  it became): true when there is no other agent to deliver to. A group handoff's answer is in the group's thread, which
 *  the asker reads: false, so deliverAnswer looks once for a late mark (it clears the one it acts on). */
function delivered(vault, id, input) {
  const asker = String(input.from).slice('agent:'.length);
  if (asker === id || !T.AGENT_RE.test(asker)) return true;
  if (input.group) return false;
  return !!answerIn(AT.threadDir(vault, asker), input.ref, id);
}

/** The `answer` row agent `id` owes `input`, from an outcome { status, text }. */
function answerRow(id, input, outcome) {
  const text = String(outcome.text || '').trim() ? String(outcome.text) : '(the turn ended with no reply)';
  return { kind: 'answer', from: `agent:${id}`, ref: input.ref, text, status: outcome.status, ...(input.via ? { via: input.via } : {}) };
}

/** Whether a turn's input is a routine's run that owes its thread a `routine` row (spec §4.5): from routine:<slug>, with
 *  the ref run-routine waits on. */
function owesRoutine(input) {
  return !!input && !!input.ref && typeof input.from === 'string' && input.from.startsWith('routine:');
}

/** The approval cards of turn `run` that closed with no answer from the user (expired, passed over by a new message, D28,
 *  or still open when its host exited, R2), from the decision rows in the thread's tail: [{ tool, by }]. */
function unanswered(thread, run) {
  try {
    return AT.readRows(thread, { last: REAP_SCAN_ROWS }).rows
      .filter((r) => r.kind === 'decision' && r.run === run && (r.by === 'expired' || r.by === 'moved-on' || r.by === 'ended'))
      .map((r) => ({ tool: r.tool || 'a call', by: r.by }));
  } catch { return []; }
}

/** The `routine` row a routine's turn owes (its result: { slug, ref, run, status, text }), from an outcome { status, text }.
 *  A turn that ended ok with a card no one answered (`missed`, unanswered's) failed: the call it needed was denied, which
 *  its text says before the agent's reply. */
function routineRow(input, outcome, run, missed = []) {
  let status = outcome.status;
  let text = String(outcome.text || '').trim() ? String(outcome.text) : '(the turn ended with no reply)';
  if (status === 'ok' && missed.length) {
    status = 'failed';
    const how = { expired: 'expired with no answer', 'moved-on': 'was passed over by a new message', ended: 'was still open when the turn ended' };
    const why = missed.map((m) => `${m.tool} was denied: its approval card ${how[m.by] || how['moved-on']}.`);
    text = `${why.join(' ')} ${text}`;
  }
  return { kind: 'routine', from: input.from, slug: input.from.slice('routine:'.length), ref: input.ref, run: run || null, status, text };
}

/** The `routine` row to ref `ref` from `from` (routine:<slug>) in the thread's tail, or null: what run-routine waits for. */
function routineIn(thread, ref, from) {
  return AT.readRows(thread, { last: REAP_SCAN_ROWS }).rows.find((r) => r.kind === 'routine' && r.ref === ref && r.from === from) || null;
}

/** A `worker-error` row in the control folder's runs.jsonl: a failure no thread row records (the thread may be what
 *  failed). The message is clipped to WORKER_ERROR_MAX. Never throws. */
function workerError(ctl, id, message, run = null) {
  try {
    T.appendJsonl(path.join(ctl, 'runs.jsonl'), { schema: 1, ts: new Date().toISOString(), kind: 'worker-error', agent: id, run, error: String(message).slice(0, WORKER_ERROR_MAX) });
  } catch { /* the disk is gone */ }
}

/** A worker that broke outside a turn (agent.js: a throw before it took an input, an uncaught error): a worker-error
 *  row, and the spawn marker cleared when it was set before this worker started (`since`, ms), so the next send starts
 *  another at once. Never throws. */
function workerFailed(id, error, { env = process.env, since = Date.now() } = {}) {
  let ctl;
  try { ctl = AT.approvalDir(id, env); } catch { return; }
  workerError(ctl, id, `the worker failed: ${error && error.message ? error.message : String(error)}`);
  try { AT.updateState(ctl, (s) => { if (s.spawning && !(s.spawning.at > since)) delete s.spawning; }); } catch { /* state.json is what broke */ }
}

/** See the module comment (D8, D25). `outcome` is runTurn's { status, text }. */
function answerHandoff(vault, id, input, outcome, { env, deps }) {
  const row = AT.appendRow(threadOf(vault, id, groupOf(input)).dir, answerRow(id, input, outcome));
  deliverAnswer(vault, id, input, row, { env, deps });
}

/** Each owed answer ({ input, row }, already in the receiver's thread) delivered to its asker; one that cannot be is
 *  skipped (its ask times out). Called with no state lock held. */
function deliverAnswers(vault, id, owed, opts) {
  for (const o of owed || []) {
    try { deliverAnswer(vault, id, o.input, o.row, opts); } catch (e) {
      // the asker's thread or state cannot take it: its ask times out, and runs.jsonl says why
      workerError(AT.approvalDir(id, opts.env), id, `the answer to ${o.input.ref} was not delivered: ${e.message}`);
    }
  }
}

/** The asker's half of an answer: its thread, or the report-back turn when agent_ask stopped waiting (D25). */
function deliverAnswer(vault, id, input, stamped, { env, deps = {} }) {
  const asker = input.from.slice('agent:'.length);
  if (asker === id || !T.AGENT_RE.test(asker)) return;
  const { schema: _s, id: _i, ts: _t, ...row } = stamped; // the asker's copy gets its own row id
  const A = pathsFor(vault, asker, env);
  let late = false;
  // Under the asker's state lock: agent_ask marks a ref late under it only when no answer is in either thread yet.
  AT.updateState(A.ctl, (s) => {
    const asks = s.asks && typeof s.asks === 'object' && !Array.isArray(s.asks) ? s.asks : null;
    late = !!(asks && asks[input.ref] && asks[input.ref].late);
    if (late) delete asks[input.ref];
    else if (!input.group) AT.appendRow(A.thread, row); // a group handoff's answer is in the group's thread already
  });
  if (!late) return;
  const chain = [...String(input.chain || '').split(',').filter(Boolean), id].join(',');
  if (input.group) {
    // The lead tells the group, in its group session; its input is the answer row there. With the lead unable to take a
    // turn (off), the answer is in the group's thread all the same.
    try {
      startTurn(vault, asker, { ...row, chain, hops: (Number(input.hops) || 0) + 1, group: input.group, row: stamped.id }, { env, spawn: deps.workerSpawn || nodeSpawn, cfg: deps.cfg, dirs: deps.dirs });
    } catch (e) { if (!(e instanceof T.Refusal || e instanceof T.UsageError)) throw e; }
    return;
  }
  try {
    startTurn(vault, asker, { ...row, chain, hops: (Number(input.hops) || 0) + 1 }, { env, spawn: deps.workerSpawn || nodeSpawn, cfg: deps.cfg, dirs: deps.dirs });
  } catch (e) {
    // Refused before its row went in (the Chief of Staff is off): the answer still lands. Any later failure has the row.
    if (e instanceof T.Refusal || e instanceof T.UsageError) AT.appendRow(A.thread, row);
    else throw e;
  }
}

/** Run the host; resolve when it exits. → { status, signal, error, stderr, exitedAt, stopping }: `exitedAt` when the worker
 *  saw it exit (ms), `stopping` whether the worker had been told to stop (ctl.stopping) by then. */
function runHost(bin, argv, { cwd, env, stdin, spawn = nodeSpawn, onStdout, onSpawn, ctl = {} }) {
  return new Promise((resolve) => {
    const res = { status: null, signal: null, error: null, stderr: '', exitedAt: null, stopping: false };
    let settled = false;
    const exited = () => { if (res.exitedAt === null) { res.exitedAt = Date.now(); res.stopping = !!ctl.stopping; } };
    const finish = () => { if (!settled) { settled = true; exited(); ctl.child = null; resolve(res); } };
    if (ctl.stopping) { res.signal = 'SIGTERM'; finish(); return; } // stopped before the host started: it never runs
    let child;
    // Both hosts read the turn's prompt from stdin, written and closed at once (R1: never argv, which Linux caps at 128 KB
    // an argument; `claude -p` with no prompt on its command line reads stdin to its end); stdin null: none ('ignore'). The
    // host leads its own process group (detached), so stop and the reaper reach what it starts too (its shell commands),
    // never the worker.
    try { child = spawn(bin, argv, { cwd, env, detached: true, stdio: [stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] }); } catch (e) { res.error = e; finish(); return; }
    ctl.child = child;
    if (child.pid && onSpawn) onSpawn(child.pid);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onStdout);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s) => { res.stderr = (res.stderr + s).slice(-ERR_TAIL); });
    child.on('error', (e) => { res.error = e; if (child.pid === undefined) finish(); });
    child.on('exit', exited); // before 'close', which waits for its pipes: what a stop's time is compared with (R3)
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
function routineSpent(deps) {
  try { return Number((deps.routineSpendToday || require('../sdk/lib/spend-ledger.js').routineSpendToday)()) || 0; } catch { return 0; }
}

/** A routine input's own model (run-routine: the routine file's) when it is a model of the turn's host (a Codex model on
 *  Codex, any other on Claude Code: resolveAgent's rule for a seat's), else the agent's. */
function withOwnModel(who, input) {
  const m = input.model;
  if (!who.host || typeof m !== 'string' || !m || (who.host === 'codex') !== require('./settings-schema.js').CODEX_MODELS.includes(m)) return who;
  return { ...who, model: m };
}

/** duty-guard around agent `id`'s Codex turn, as run-duty.sh does around a duty: snapshot() → { check() → result,
 *  host(pid, start) }. The snapshot is this worker's (its owner), so if the worker dies before check(), the reaper checks
 *  it (guardLeftover), or the next snapshot or accept() does, once the host host() recorded is gone too. host() throws
 *  when it cannot record the host (K6: the caller then stops the turn). */
function guardTurn(vault, env, notify, id) {
  const G = require('../persona/duty-guard.js');
  const slug = `${GUARD_SLUG}-${id}`;
  const dir = G.guardDir(slug, G.configHome(env));
  G.snapshot({ vault, slug, dir, hostRoots: G.hostInstructionRoots(vault, env), lifeMs: AGENT_TURN_LIFE_MS, notify });
  let result = null;
  return {
    check() {
      if (!result) {
        try { result = G.check({ vault, slug, dir, notify }); } catch (e) { result = { error: e.message }; }
      }
      return result;
    },
    host(pid, start) {
      // K1: the snapshot stays live while the host runs, so no other run's settle checks it away should the worker die
      if (!Number.isFinite(start)) throw new Error('ps could not read its process start');
      if (!G.hostStarted(dir, { pid, start })) throw new Error('its snapshot was not there');
    },
  };
}

/** One turn under the lock `run` (takeTurn), with its guard snapshot always checked: however the turn ends, a throw
 *  included, a Codex turn's trust files come back (A1). */
async function runTurn(vault, id, P, run, input, opts) {
  const held = { guard: null };
  try { return await takeTurn(vault, id, P, run, input, opts, held); } finally { if (held.guard) held.guard.check(); }
}

/** One turn under the lock `run`. Writes every row it owes; throws only on a broken vault. `held.guard` is its guard,
 *  once taken. → { status, text }: how it ended, and its final text (or why it failed), for a handoff's answer. */
async function takeTurn(vault, id, P, run, input, { env, deps }, held) {
  const cfg = deps.cfg || defaultConfig();
  const dirs = deps.dirs || dirsFor(env, cfg);
  const ctl = deps.ctl || {};
  const agents = (cfg && cfg.agents) || {};
  // A group turn's rows go to its group's thread from agent:<id>, its cards carrying the agent's id (G3).
  const where = threadOf(vault, id, groupOf(input));
  const say = (row) => AT.appendRow(where.dir, { from: where.from, ...row });
  const card = (type, title, body, extra = {}) => { const c = newCardId(); return say({ kind: 'card', type, id: c, card: c, title, body, ...where.tag, ...extra }); };
  const label = id === AT.PERSONA_ID ? 'The Chief of Staff' : id;
  /** A turn that does not run: a cap card saying why, and the same words as its outcome. */
  const capped = (title, body) => { card('cap', title, body); return { status: 'failed', text: `${title}: ${body}` }; };
  // queued for a group whose folder was deleted since: no turn, and its card goes to the agent's own chat (threadOf)
  if (where.gone) return capped(`${label} cannot run`, `The group ${where.gone} is gone (persona/groups/${where.gone}/ was deleted), so ${id} did not take its message there.`);
  const GR = where.group ? require('./agent-groups.js') : null;
  let group = null;
  if (GR) {
    try { group = GR.readGroup(vault, where.group); } catch (e) {
      if (e instanceof T.Refusal) return capped(`${label} cannot run`, e.message);
      throw e;
    }
    // removed from the group while this waited in its queue: it no longer speaks there
    if (id !== AT.PERSONA_ID && !group.members.includes(id)) return capped(`${label} cannot run`, `${id} left the group ${group.id} before this turn started.`);
  }
  const key = where.group ? `group:${where.group}` : DIRECT;

  // A routine's turn is the routine's spend (§4.2): routine:<slug> rows under routines.perDayUsd, which run-routine checked
  // before it sent it, checked again for one that waited in the queue. Any other turn: agent:<id> rows, under
  // agents.perDayUsd only when it is a number (D10: no cap by default; 0 means no spend).
  const routine = String(input.from || '').startsWith('routine:');
  const feature = routine ? input.from : `agent:${id}`;
  if (routine) {
    const perDay = money(((cfg && cfg.routines) || {}).perDayUsd, 6);
    const spent = routineSpent(deps);
    if (spent >= perDay) {
      return capped('Today\'s routine budget is spent', `Prompt routines have spent $${spent.toFixed(2)} of $${perDay} today (routines.perDayUsd), so ${label} did not run ${input.from}. Raise the cap or let it run tomorrow.`);
    }
  } else {
    const perDay = money(agents.perDayUsd, null);
    const spent = perDay === null ? 0 : spentToday(deps);
    if (perDay !== null && spent >= perDay) {
      return capped('Today\'s agent budget is spent', `Agent turns have spent $${spent.toFixed(2)} of $${perDay} today (agents.perDayUsd), so ${label} did not take this message. Raise the cap or send it again tomorrow.`);
    }
  }
  const who = withOwnModel(await resolveAgent(vault, id, { cfg, env, dirs, deps }), input);
  if (!who.host) return capped(`${label} cannot run`, who.reason);
  const saved = AT.readState(P.ctl).sessions[key];
  const savedHost = saved && H.HOSTS.includes(saved.host) ? saved.host : null;
  if (savedHost && savedHost !== who.host) {
    // Review focus 4: a host's session never resumes on the other host.
    return capped(`${label}'s conversation is on ${HOST_NAMES[savedHost]}`, `This conversation is a ${HOST_NAMES[savedHost]} session, and ${label} would run on ${HOST_NAMES[who.host]} now (${who.reason}); a ${HOST_NAMES[savedHost]} session never resumes on ${HOST_NAMES[who.host]}. Turn ${HOST_NAMES[savedHost]} back on (or sign in) to go on.`);
  }

  const claude = who.host === 'claude';
  // A Claude turn's --max-budget-usd (D10, §4.5): a routine input's own budget, else routines.perRunUsd, as for a prompt
  // routine's own run; any other turn agents.perTurnUsd, and none while that is not a number (the default).
  const budget = routine ? money(input.budget, money(((cfg && cfg.routines) || {}).perRunUsd, 2)) : money(agents.perTurnUsd, null);
  const session = savedHost && typeof saved.id === 'string' && saved.id ? saved.id : null;
  const newSession = !session && claude ? crypto.randomUUID() : undefined;
  let built;
  try {
    // G4: a group turn's context adds the group's last messages (not the one it answers, which its prompt carries)
    const groupCtx = group ? GR.groupContext(vault, group, { exclude: input.row }) : '';
    const context = who.persona
      ? H.contextBlock({ state: readText(path.join(vault, 'persona', 'STATE.md')), group: groupCtx })
      : H.contextBlock({ memory: readText(path.join(P.thread, 'MEMORY.md')), group: groupCtx });
    let system = '';
    if (who.persona) system = readText(path.join(vault, 'persona', 'IDENTITY.md')) || '';
    else if (!claude && !session) system = require('./team-run.js').agentBody(id, dirs, 'codex'); // codex exec has no agent flag
    built = H.agentArgs(who.host, {
      agent: who.agent, persona: who.persona, system, prompt: promptFor(input, group, id), context, session, newSession, model: who.model, effort: who.effort,
      budget: claude ? budget : undefined, allowed: claude ? allowedFor(vault, id, 'claude', { env, dirs }) : [],
      disallowed: claude ? [...deniedFor(id, writableFor(vault, id, { env }), { vault }), ...(group ? GR.groupDenied(group.id) : [])] : [], cwd: claude ? vault : P.thread, addDirs: claude ? [] : codexDirsFor(vault, id, env),
    });
  } catch (e) {
    if (e instanceof T.Refusal) return capped(`${label} cannot run`, e.message);
    throw e;
  }
  // A Codex sandbox holds the agent's working folders (the Chief of Staff's, all of persona/), and instruction-guard reads
  // its shell commands only by heuristics: the duties' guard keeps the trust files of every Codex turn (spec D24).
  let guard = null;
  if (!claude) {
    fs.mkdirSync(P.thread, { recursive: true }); // its cwd: a member whose every row went to a group has no chat folder yet
    try { guard = held.guard = guardTurn(vault, env, deps.guardNotify, id); } catch (e) {
      return capped(`${label} cannot run`, `duty-guard could not snapshot the trust files (${e.message}), so the Codex turn did not start.`);
    }
  }

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  say({ kind: 'run', phase: 'start', run, host: who.host, model: who.model, session: session || newSession || null, input: input.row || null, ...(input.ref ? { ref: input.ref } : {}) });
  const chain = [...String(input.chain || '').split(',').map((s) => s.trim()).filter(Boolean), id].join(',');
  const childEnv = {
    ...H.headlessEnv(env, { codexHome: who.home }),
    AOS_AGENT_ID: id, AOS_AGENT_RUN: run, AOS_AGENT_CHAIN: chain, AOS_AGENT_HOPS: String(Number(input.hops) || 0), AOS_AGENT_FROM: input.from || 'user', AOS_AGENT_HOST: who.host,
    AOS_AGENT_GROUP: where.group || '', // never inherited: a direct turn names no group
    ...(claude ? { MCP_TOOL_TIMEOUT: String(MCP_WAIT_MS), CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' } : {}),
  };
  const { createParser } = require('./session-events.js');
  const parser = createParser(who.host, { model: who.model });
  const seen = { tools: {}, declined: [], errors: [], usage: null, done: null, session, text: null };
  const handle = (events) => {
    for (const e of events) {
      if (e.kind === 'session' && e.id && e.id !== seen.session) {
        seen.session = e.id;
        AT.updateState(P.ctl, (s) => { s.sessions[key] = { host: who.host, id: e.id }; });
      } else if (e.kind === 'text') { seen.text = e.text; say({ kind: 'text', text: e.text }); }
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
  // A row that cannot be written (appendRow throws: a thread.jsonl swapped for a symlink) must not escape the stream
  // handler, which would end the worker outside its finally: it stops the host and fails the turn below.
  let broken = null;
  const onStdout = (chunk) => {
    if (broken) return;
    try { handle(parser.push(chunk)); } catch (e) {
      broken = e;
      stopHost(ctl);
    }
  };
  let host = null; // { pid, start }, once the host started
  let unrecorded = null; // K6: why the turn's snapshot could not record its host
  const res = await runHost(who.bin, built.argv, {
    cwd: claude ? vault : P.thread, env: childEnv, stdin: built.stdin, spawn: deps.spawn, ctl, onStdout,
    onSpawn: (pid) => {
      const childStart = T.processStart(pid);
      host = { pid, start: childStart };
      underStateLock(P.ctl, () => patchLock(P.ctl, run, { child: pid, childStart }));
      // K6: a host its snapshot does not know could write on after another run's settle checked that snapshot away
      if (guard) { try { guard.host(pid, childStart); } catch (e) { unrecorded = e.message; signalHost(pid, 'SIGKILL'); } }
    },
  });
  // K4: nothing the host started outlives it into the check, however the turn ended: its process group is emptied first.
  const emptied = !host || emptyHostGroup(host.pid, host.start);
  if (guard) guard.check(); // now, before any row: a row that cannot be written must not skip the restore (check() keeps its result)
  // R3: `stop` marks the lock before it signals anything, and records when it signalled the host (hostSignalled). The turn
  // is the user's stop only when a signal reached the host while it ran: stop's, sent before the host exited, or the
  // worker's own (ctl.stopping, set when stop signalled the worker of a host not yet started). A stop that found the host
  // gone leaves the turn its own outcome, as does a signal to the worker after its host exited.
  const rec = lockOf(P.ctl, run) || {};
  const signalled = Number.isFinite(rec.hostSignalled) && Number.isFinite(res.exitedAt) && rec.hostSignalled <= res.exitedAt;
  const userStop = !!rec.stopping && (signalled || res.stopping);
  const stopped = !unrecorded && !!(res.signal || res.stopping || userStop); // a host may exit cleanly on SIGTERM
  // R2: the host is gone, so no approval card of this run can take an answer any more: each still open is denied (by:
  // stopped for the user's stop, as stop's own denial; else by: ended). Instructions and routine cards stay open.
  try { require('./agent-approve.js').stopCards(vault, id, run, { env, kinds: ['approval'], by: userStop ? 'stopped' : 'ended' }); } catch { /* they expire */ }
  if (broken) throw broken; // runTurn's finally has the guard's result
  handle(parser.end());

  const ms = Date.now() - t0;
  const done = seen.done || {};
  const usage = seen.usage || {};
  const usd = typeof done.usd === 'number' ? done.usd : typeof usage.usd === 'number' ? usage.usd : null;
  const unfinished = 'the turn ended before the host finished it';
  const lastLine = (s) => String(s || '').trim().split('\n').filter(Boolean).pop() || null;
  let status = 'ok';
  let error = null;
  if (stopped) { status = 'killed'; error = userStop ? `stopped (${res.signal || 'SIGTERM'})` : `ended by ${ctl.signal || res.signal || 'a signal'}`; }
  else if (seen.declined.length) status = 'blocked';
  else if (res.error) { status = 'failed'; error = res.error.message; }
  else if (!done.ok) {
    status = 'failed';
    error = seen.errors.filter((m) => m !== unfinished).pop() || lastLine(res.stderr) || (res.status ? `exit ${res.status}` : unfinished);
  }
  if (unrecorded) { status = 'failed'; error = `duty-guard could not record the turn's host (${unrecorded}), so it was stopped`; }
  if (guard) {
    const g = guard.check();
    if (g.error) {
      if (status !== 'killed') status = 'failed';
      error = `the guard check did not complete: ${g.error}`;
    } else if (g.restored.length) {
      if (status !== 'killed') status = 'failed';
      error = `wrote guarded file(s) ${g.restored.map((r) => r.path).join(', ')}; restored`;
      const c = guardCard(vault, id, g, 'This Codex turn');
      card('cap', c.title, c.body);
    }
  }
  if (unrecorded) {
    card('cap', `${label}'s turn was stopped`, `duty-guard could not record this Codex turn's host in its trust-files snapshot (${unrecorded}), so the host was stopped at once: a snapshot that does not know its host could be checked away while the host still writes.`);
  }
  if (!emptied) {
    if (status !== 'killed') status = 'failed';
    error = `${error ? `${error}; ` : ''}a command the turn started could not be stopped`;
    card('cap', `A command ${label} started could not be stopped`, `What this turn's host started was still running after SIGTERM and SIGKILL.${guard ? ' The trust files were checked anyway: a change it makes after that check is not restored.' : ''}`);
  }
  if (seen.declined.length) {
    // D12: Codex cannot route an approval out, so a refusal ends the turn and the user continues it in Code.
    const sid = seen.session;
    card('codex-blocked', 'Codex stopped at an action that needs you', `Codex's automatic review declined: ${seen.declined.join('; ')}. Continue in Code${sid ? ` (codex resume ${sid})` : ''} to run it with your approval.`, sid ? { session: sid } : {});
  }
  if (usd !== null) {
    recordSpend({ feature, provider: who.host, model: who.model || null, usd, inputTokens: usage.in === undefined ? null : usage.in, outputTokens: usage.out === undefined ? null : usage.out, ms }, deps);
  }
  say({ kind: 'run', phase: 'end', run, host: who.host, model: who.model, session: seen.session, usd, status, error, ms });
  T.appendJsonl(path.join(P.ctl, 'runs.jsonl'), {
    schema: 1, ts: new Date().toISOString(), run, agent: id, host: who.host, model: who.model, session: seen.session, usd, status, error, ms,
    startedAt, from: input.from || 'user', input: input.row || null, ...(where.group ? { group: where.group } : {}),
  });
  if (userStop) return STOPPED; // the user's `stop` ended it: a handoff hears it was stopped
  if (stopped) return ENDED; // a signal the user did not send (a shutdown, a hang-up, a crash)
  const declined = seen.declined.length ? `Codex's automatic review declined: ${seen.declined.join('; ')}` : null;
  return { status, text: status === 'ok' ? seen.text : error || declined || seen.text || status };
}

/** See the module comment. deps: { cfg, dirs, spawn (the host's), workerSpawn (a report-back's worker), loggedIn, lookup,
 *  candidates, recordSpend, spentToday, guardNotify, ctl }. ctl.stopping (set by agent.js on SIGTERM) stops the current
 *  host and ends the worker after that turn. */
async function runWorker(vault, id, { env = process.env, deps = {} } = {}) {
  const P = pathsFor(vault, id, env);
  const ctl = deps.ctl || {};
  let userStopped = false; // the lock of this worker's last turn was marked stopping: the user's `stop`, never a signal
  for (let lap = 0; ; lap++) {
    const run = newRunId();
    let input = null;
    let reaped = null;
    let next = false;
    const marker = Date.now();
    AT.updateState(P.ctl, (s) => {
      // After the first lap a fresh marker is a successor's: a send that found this worker's lock released started it.
      const successor = lap > 0 && starting(s);
      if (!(ctl.stopping && successor)) delete s.spawning; // this worker is up: it takes the lock or ends, and either way a send may start the next one
      reaped = reapIfDead(P, { notify: deps.guardNotify, env });
      if (ctl.stopping) {
        // Told to stop (a signal): this worker takes no more turns. When it was the user's `stop` (it marked the last
        // turn's lock stopping), what was queued meanwhile (a message sent after stop dropped the queue, while this one
        // ended its turn) gets one successor, as a send would start it (R4). A signal no stop sent (a shutdown, a
        // hang-up, a kill) starts nothing: what is queued waits for the next send's worker.
        next = userStopped && !successor && s.queue.length > 0 && !liveHold(s) && !AT.lockInfo(P.ctl);
        if (next) s.spawning = { at: marker };
        return;
      }
      if (liveHold(s) || !s.queue.length) return; // nothing to do, or the session is open in Code (D29): its close drains
      // The lock records which input this run serves (never its text), so a reaper can answer a handoff it ends.
      const q = s.queue[0];
      const served = { row: q.row || null, kind: q.kind, from: q.from, ref: q.ref || null, via: q.via || null, chain: q.chain || '', hops: Number(q.hops) || 0, group: q.group || null };
      if (!AT.takeLock(P.ctl, { run, agent: id, input: served })) return; // another worker has it and drains the queue
      input = s.queue.shift();
    });
    if (reaped && reaped.owed) deliverAnswers(vault, id, reaped.owed, { env, deps });
    if (next) {
      try { spawnWorker(vault, id, { env, spawn: deps.workerSpawn || nodeSpawn, marker }); } catch {
        AT.updateState(P.ctl, (s) => { if (s.spawning && s.spawning.at === marker) delete s.spawning; }); // the next send starts one
      }
    }
    if (!input) return;
    try {
      let outcome;
      try {
        outcome = await runTurn(vault, id, P, run, input, { env, deps: { ...deps, ctl } });
      } catch (e) {
        // The worker broke inside a turn (the disk, a bug, a thread it may not write): close it so it never reads as
        // working, or say it never started. runs.jsonl records the failure even when the thread cannot take a row.
        const error = `the worker failed: ${e.message}`;
        outcome = { status: 'failed', text: error };
        const where = threadOf(vault, id, groupOf(input));
        let started = false;
        try { started = !!runRows(where.dir, run).start; } catch { /* unreadable: record it below */ }
        try {
          if (started) closeRun(P, run, { status: 'failed', error }, where);
          else { const c = newCardId(); AT.appendRow(where.dir, { kind: 'card', type: 'cap', id: c, card: c, from: where.from, ...where.tag, title: `${id} could not start this turn`, body: e.message }); }
        } catch {
          if (!started) {
            try { T.appendJsonl(path.join(P.ctl, 'runs.jsonl'), { schema: 1, ts: new Date().toISOString(), run, agent: id, host: null, model: null, session: null, usd: null, status: 'failed', error, ms: null }); } catch { /* the disk is gone */ }
          }
        }
      }
      // Under the lock still, so the answer (or a routine's row) follows this turn's end row (D8, D25, §4.5).
      if (owesAnswer(input)) {
        try { answerHandoff(vault, id, input, outcome || { status: 'failed', text: null }, { env, deps }); } catch (e) {
          workerError(P.ctl, id, `the answer to ${input.ref} was not delivered: ${e.message}`, run); // agent_ask times out
        }
      } else if (owesRoutine(input)) {
        const dir = threadOf(vault, id, groupOf(input)).dir;
        try { AT.appendRow(dir, routineRow(input, outcome || { status: 'failed', text: null }, run, unanswered(dir, run))); } catch (e) {
          workerError(P.ctl, id, `the result of ${input.from} was not written: ${e.message}`, run); // run-routine times out
        }
      }
    } finally {
      underStateLock(P.ctl, () => {
        userStopped = !!(lockOf(P.ctl, run) || {}).stopping; // stop marks it under this same lock
        AT.releaseLock(P.ctl, { run });
      });
    }
  }
}

// ── stop, note, list ──

/** See the module comment. */
async function stopAgent(vault, id, { env = process.env, graceMs = STOP_GRACE_MS, pollMs = STOP_POLL_MS, deps = {} } = {}) {
  const P = pathsFor(vault, id, env);
  if (!fs.existsSync(P.ctl)) return { stopped: false, run: null, reaped: false, dropped: 0 };
  const killWaitMs = Math.min(graceMs, KILL_WAIT_MS);
  let dropped = 0;
  let reaped = null;
  let info = null;
  const owed = [];
  // One critical section: answer and drop the queue, reap a dead lock, or mark a live one stopping before anything is
  // signalled. A dropped handoff never runs, so its `stopped` answer is its only one.
  AT.updateState(P.ctl, (s) => {
    dropped = s.queue.length;
    for (const q of s.queue) {
      let dir = P.thread; // a group input's answer goes to its group's thread
      try { dir = threadOf(vault, id, groupOf(q)).dir; } catch { /* a group id that is not one: the agent's own */ }
      if (owesRoutine(q)) { try { AT.appendRow(dir, routineRow(q, STOPPED, null)); } catch { /* run-routine times out */ } }
      if (!owesAnswer(q)) continue;
      try { owed.push({ input: q, row: AT.appendRow(dir, answerRow(id, q, STOPPED)) }); } catch { /* the thread cannot take it */ }
    }
    s.queue = [];
    reaped = reapIfDead(P, { notify: deps.guardNotify, killWaitMs, env });
    if (reaped && reaped.owed) owed.push(...reaped.owed);
    info = reaped ? null : AT.lockInfo(P.ctl);
    if (info && info.alive && info.run) patchLock(P.ctl, info.run, { stopping: true });
    // The stopped turn's open cards are denied before its host is signalled, so a waiting call hears it was stopped. A dead
    // worker's are denied after the reap waited for its orphaned host (gone, or still there past the wait: its lock is
    // left, run and all), so one that host posted before then is denied too.
    const run = reaped ? reaped.run : info && info.run ? info.run : null;
    try { require('./agent-approve.js').stopCards(vault, id, run, { env }); } catch { /* a cards folder that is not one: they expire */ }
  });
  deliverAnswers(vault, id, owed, { env, deps });
  if (reaped) return { stopped: true, run: reaped.run || null, reaped: true, dropped };
  // A dead worker's lock the reaper left (its host outlived the wait) is a turn still finishing.
  if (!info || !info.alive) return { stopped: false, run: info && info.run ? info.run : null, reaped: false, dropped, finishing: !!(info && info.run) };
  const run = info.run;
  // The host's whole process group (runHost), so what it started is told to stop too; never the worker's.
  const host = sameProcess(info.child, info.childStart) ? { pid: info.child, start: info.childStart } : null;
  if (host) { markSignalled(P.ctl, run); signalHost(host.pid, 'SIGTERM'); }
  else if (sameProcess(info.pid, info.start)) signal(info.pid, 'SIGTERM'); // no host yet: the worker stops it when it comes
  const gone = () => { const i = AT.lockInfo(P.ctl); return !i || i.run !== run; };
  const wait = async (ms) => { const until = Date.now() + ms; while (!gone() && Date.now() < until) await sleep(pollMs); return gone(); };
  // A card the host posted after the denial above and before its SIGTERM landed is denied too, once the host is gone.
  const lateCards = () => { try { require('./agent-approve.js').stopCards(vault, id, run, { env }); } catch { /* they expire */ } };
  // The worker waited for its host, and emptied the host's process group before its check (K4), holding the lock.
  if (await wait(graceMs)) { lateCards(); return { stopped: true, run, reaped: false, dropped }; }
  // Only the host's group is killed, never the worker: its finally still runs the turn's guard check and closes the run (A1).
  const i = AT.lockInfo(P.ctl);
  if (i && i.run === run && i.alive) {
    if (sameProcess(i.child, i.childStart)) markSignalled(P.ctl, run); // a host that started since: this is the signal that reaches it
    killHost(i.child, i.childStart, killWaitMs, { known: !!host && i.child === host.pid });
  }
  await wait(killWaitMs);
  AT.updateState(P.ctl, () => { reaped = reapIfDead(P, { notify: deps.guardNotify, killWaitMs, env }); });
  if (reaped && reaped.owed) deliverAnswers(vault, id, reaped.owed, { env, deps });
  // Whether the host exited or is still there after the wait: what it posted until now is denied; a card a host that
  // never exits posts later is left to expire.
  lateCards();
  return { stopped: gone(), run, reaped: !!reaped, dropped, finishing: !gone() };
}

/** See the module comment. */
function noteRow(vault, id, { kind, slug, status, text } = {}) {
  checkId(id);
  if (!NOTE_KINDS.includes(kind)) throw new T.UsageError('note takes --kind routine or team');
  if (slug !== undefined && slug !== null && !SLUG_RE.test(slug)) throw new T.UsageError(`bad --slug: ${slug}`);
  if (status !== undefined && status !== null && !STATUS_RE.test(status)) throw new T.UsageError(`bad --status: ${status}`);
  const clean = require('./invisible.js').strip(String(text || ''), { keepTab: true }).trim();
  if (!clean) throw new T.UsageError('note needs -- <text>');
  return AT.appendRow(AT.threadDir(vault, id), { kind, from: slug ? `${kind}:${slug}` : kind, ...(slug ? { slug } : {}), ...(status ? { status } : {}), text: clean });
}

/** See the module comment: every agent with a chat folder or a control folder. */
/** The window weekSpend sums over. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** See the module comment. `read` is fs.readSync's shape (a test counts the bytes read). */
function weekSpend(ctl, now = Date.now(), { read } = {}) {
  const usds = [];
  let runs = 0;
  // From the end, a block at a time (agent-threads.js readBackwards): rows go in in time order, so the block that holds a
  // row older than the window is the last one read (its rows inside the window still count: two appenders' rows can
  // land a moment out of order).
  AT.readBackwards(path.join(ctl, 'runs.jsonl'), (rows) => {
    let past = false;
    for (const r of rows) {
      const at = Date.parse(r.ts);
      if (Number.isFinite(at) && at < now - WEEK_MS) { past = true; continue; }
      if (r.kind !== undefined || typeof r.status !== 'string') continue; // a worker-error row, or not a turn's end
      if (!Number.isFinite(at) || at > now + 60 * 1000) continue;
      runs++;
      if (typeof r.usd === 'number' && Number.isFinite(r.usd)) usds.push(r.usd);
    }
    return !past;
  }, read ? { read } : {});
  let usd = 0;
  for (let i = usds.length - 1; i >= 0; i--) usd += usds[i]; // in the file's order, as a front-to-back read sums them
  return { usd: Math.round(usd * 1e6) / 1e6, runs };
}

/** See the module comment. A control folder with no chat folder (`ctlOnly`) is listed while its agent still exists (an agent
 *  file in either host's folder: its working folders are set there) or something is in flight (running, starting, held or
 *  queued); a gone agent's leftover folder is left out. `cfg` and `dirs` are as resolveAgent's. */
function listThreads(vault, { env = process.env, now = Date.now(), cfg, dirs } = {}) {
  const ids = new Set();
  const ctlOnly = new Set();
  const scan = (root, into) => {
    try { for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && T.AGENT_RE.test(e.name)) into.add(e.name); } catch { /* none yet */ }
  };
  scan(path.join(vault, 'persona', 'agents'), ids);
  // An id found only in the config home (a gone agent's control folder) is listed while it has something in flight.
  scan(path.dirname(AT.approvalDir(AT.PERSONA_ID, env)), ctlOnly);
  for (const id of ids) ctlOnly.delete(id);
  const all = new Set([...ids, ...ctlOnly]);
  // whether an agent file is there, looked for only when a control folder needs it; where it cannot be told, it is there
  let files = null;
  const agentThere = (id) => {
    if (files === null) {
      try { const d = dirs || dirsFor(env, cfg || defaultConfig()); files = (x) => { const f = T.agentFiles(x, d); return !!(f.claude || f.codex); }; } catch { files = () => true; } // cannot tell: a dim row beats a hidden agent
    }
    return files(id);
  };
  return [...all].sort().map((id) => {
    const P = pathsFor(vault, id, env);
    const st = AT.readState(P.ctl);
    const lock = AT.lockInfo(P.ctl);
    const last = AT.readRows(P.thread, { last: 1 }).rows[0] || null;
    const live = !!(lock && lock.alive);
    const saved = st.sessions[DIRECT];
    const week = weekSpend(P.ctl, now);
    const queuedBy = {};
    for (const q of st.queue) { const k = groupOf(q) ? `group:${groupOf(q)}` : DIRECT; queuedBy[k] = (queuedBy[k] || 0) + 1; }
    const held = liveHold(st);
    const start = starting(st);
    if (ctlOnly.has(id) && id !== AT.PERSONA_ID && !(live || start || held || st.queue.length > 0) && !agentThere(id)) return null;
    return {
      id, running: live, run: live ? lock.run || null : null, held, queued: st.queue.length, queuedBy, workdirs: workdirsOf(vault, id, { env }),
      // final review F9: queued inputs with no live or starting worker (and no session held in Code) wait for a send
      starting: start, stalled: st.queue.length > 0 && !live && !start && !held,
      sessionHost: saved && H.HOSTS.includes(saved.host) ? saved.host : null, last: last ? { id: last.id, kind: last.kind, ts: last.ts } : null,
      weekUsd: week.usd, weekRuns: week.runs,
    };
  }).filter(Boolean);
}

module.exports = {
  resolveAgent, allowedFor, deniedFor, writableFor, workdirsOf, workdirRefusal, feedRefusal, areaRefusal, startTurn, runWorker, stopAgent, stopHost, reapIfDead, reapAgent, answerIn, routineIn, noteRow, listThreads, weekSpend,
  nativeHosts, workerFailed,
  pathsFor, spawnWorker, promptFor, dirsFor, newCardId, personaOff, missingAgent, AGENT_JS, DIRECT, STALE_LOCK_MS, GUARD_SLUG, AGENT_TURN_LIFE_MS, AGENTICOS_TOOLS, CHIEF_TOOLS,
  READ_TOOLS, WRITE_TOOLS, FROM_RE, REF_RE, NOTE_KINDS, MCP_WAIT_MS, RESERVED_IDS, threadOf,
  // what agent-manage.js reads
  checkId, defaultConfig, chatRel, liveHold, starting, deliverAnswers, NAME_MAX, HOST_NAMES,
  // what agent-groups.js reads
  messageCap, MESSAGE_MAX,
};
