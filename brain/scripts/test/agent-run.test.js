'use strict';
// lib/agent-run.js and agent.js (spec 2026-11-29-agents-chat §4.2, D8, D10-D12, D21, D24, D25): a chat turn end to end
// against fake claude and codex binaries that print a stream-json / exec --json turn (agent-world.js), so every path runs
// for free: the queue and its one worker, a dead worker's lock, stop, the caps and the ledger, the host-off card, the
// allowlist, the Chief of Staff and its trust-file guard on Codex, a Codex refusal, a handoff's answer and a late answer's
// report-back, and a forged lock that must never get a process signalled. The worker runs in this process (startTurn's
// spawn is injected and deferred a tick, as a real fork is) except in the one end-to-end test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');
const crypto = require('crypto');

// This file's own ledger: recordSpend writes into the vault paths.js resolved first, and the suite's shared temp vault
// is used by every other test file at once.
const LEDGER_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-ledger-'));
fs.mkdirSync(path.join(LEDGER_VAULT, 'brain', '_index'), { recursive: true });
fs.writeFileSync(path.join(LEDGER_VAULT, 'brain', 'config.json'), JSON.stringify({ provider: 'none' }));
process.env.AOS_VAULT = LEDGER_VAULT;

const AR = require('../lib/agent-run.js');
const AT = require('../lib/agent-threads.js');
const AA = require('../lib/agent-approve.js');
const A = require('../lib/agent-translate.js');
const T = require('../lib/teams.js');
const G = require('../persona/duty-guard.js');
const SL = require('../sdk/lib/spend-ledger.js');
const { GUARDED } = require('../lib/write-areas.js');
const { claudeAgent, world, harness, cli, waitFor, flag, quietPath, withClient } = require('./agent-world.js');

const TEMPLATES = path.join(__dirname, '..', '..', '..', 'vault-template', 'persona', 'teams');
const ledgerRows = (file = SL.SPEND_PATH) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const personaOn = (w) => fs.writeFileSync(path.join(w.vault, 'persona', 'IDENTITY.md'), 'You are Chief, the Chief of Staff.\n');
/** The Chief of Staff's team (D30): a top-level team led by `agent: persona`. */
const chiefTeam = (w, id = 'office') => T.newTeam(T.teamsRoot(w.vault), { id, name: 'Office', lead: 'persona', templatesDir: TEMPLATES, env: {}, ...w.dirs });
const textOf = (res) => res.content[0].text;
/** What the tab sends with an instructions card's Allow (fix round 1, R2): the SHA-256 of the body it shows. */
const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/** The rules that keep a host's instruction files out of `rel`, at any depth (R7). */
const instructionRules = (rel) => ['Edit', 'Write'].flatMap((t) => ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md'].map((n) => `${t}(${rel}/**/${n})`));

test('send appends the user row and one worker runs the turn; turn 2 resumes the session', async () => {
  const w = world();
  const h = harness(w);
  const t0 = new Date().toISOString();
  const first = h.send('assistant', 'hi there');
  assert.equal(first.started, true);
  await h.settle();
  const rows = w.rows();
  assert.deepEqual(rows.map((r) => r.kind), ['user', 'run', 'step', 'text', 'run']);
  assert.deepEqual([rows[0].text, rows[0].from], ['hi there', 'user']);
  assert.deepEqual([rows[1].phase, rows[1].host, rows[1].input], ['start', 'claude', first.row.id]);
  assert.deepEqual([rows[2].tool, rows[2].toolKind, rows[2].filePath], ['Read', 'read', 'notes.md']);
  assert.deepEqual([rows[3].text, rows[3].from], ['hello', 'assistant']);
  assert.deepEqual([rows[4].phase, rows[4].status, rows[4].usd, rows[4].run], ['end', 'ok', 0.05, rows[1].run]);
  const st = w.state();
  assert.equal(st.sessions.direct.host, 'claude');
  assert.match(st.sessions.direct.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(st.queue, []);
  assert.equal(st.spawning, undefined, 'the spawn marker is cleared once the worker runs');
  assert.equal(AT.lockInfo(w.ctl()), null, 'the lock is released');
  // D21: the agent can write its chat folder, so the control files live outside the vault
  assert.deepEqual(fs.readdirSync(w.dir()), ['thread.jsonl']);
  assert.ok(fs.existsSync(path.join(w.ctl(), 'state.json')) && fs.existsSync(path.join(w.ctl(), 'runs.jsonl')));

  const [one] = w.log();
  assert.equal(flag(one.args, '--session-id'), st.sessions.direct.id);
  assert.equal(one.args.includes('--resume'), false);
  assert.equal(one.stdin, 'hi there');
  assert.deepEqual([flag(one.args, '--agent'), flag(one.args, '--permission-mode'), one.args.includes('--max-budget-usd')], ['assistant', 'default', false], 'no turn cap by default (D10)');
  assert.ok(flag(one.args, '--allowedTools').split(',').includes('Edit(persona/agents/assistant/**)'));
  // the thread, every dot-path under its chat folder (relative, and absolute through each form of the vault's path, as
  // duty-guard's rules are: a relative rule did not match through a symlinked vault; F3), every host instruction file
  // there (R7), then the handoff tools
  const chatForms = ['persona/agents/assistant', ...G.vaultForms(w.vault).map((v) => `/${v}/persona/agents/assistant`)];
  const chatDots = chatForms.flatMap((rel) => [`Edit(${rel}/**/.*)`, `Edit(${rel}/**/.*/**)`, `Write(${rel}/**/.*)`, `Write(${rel}/**/.*/**)`]);
  assert.equal(flag(one.args, '--disallowedTools'), ['Edit(persona/agents/assistant/thread.jsonl)', 'Write(persona/agents/assistant/thread.jsonl)', ...chatDots,
    ...chatForms.flatMap(instructionRules), 'mcp__plugin_agenticos_agenticos__agent_ask', 'mcp__plugin_agenticos_agenticos__agent_read'].join(','));
  assert.equal(one.cwd, fs.realpathSync(w.vault), 'claude runs from the vault so relative allow rules resolve');
  // MCP_TOOL_TIMEOUT: a user-started turn's approval card may wait its full 24 h (agents-chat D28), plus five minutes;
  // CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: every Bash call starts at the vault root, where no agent writes
  assert.deepEqual(one.env, { headless: '1', id: 'assistant', run: rows[1].run, chain: 'assistant', hops: '0', from: 'user', mcpTimeout: String(24 * 3600000 + 5 * 60000), keepCwd: '1', host: 'claude' });

  h.send('assistant', 'and again');
  await h.settle();
  const two = w.log()[1];
  assert.equal(flag(two.args, '--resume'), st.sessions.direct.id);
  assert.equal(two.args.includes('--session-id'), false);
  const runs = fs.readFileSync(path.join(w.ctl(), 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(runs.map((r) => [r.agent, r.status, r.host, r.usd]), [['assistant', 'ok', 'claude', 0.05], ['assistant', 'ok', 'claude', 0.05]]);
  // the ledger: one agent:<id> row per turn with the host's own cost
  const mine = ledgerRows().filter((r) => r.feature === 'agent:assistant' && r.ts >= t0);
  assert.deepEqual(mine.map((r) => [r.provider, r.usd, r.model]), [['claude', 0.05, 'haiku'], ['claude', 0.05, 'haiku']]);
});

test('two sends at once run in order with one worker, though the worker has not started yet (Review focus 2)', async () => {
  const w = world();
  const h = harness(w);
  const a = h.send('assistant', 'first');
  const b = h.send('assistant', 'second'); // the worker is still starting: no lock yet, only the spawn marker
  assert.equal(AT.lockInfo(w.ctl()), null);
  assert.ok(w.state().spawning, 'a spawn marker');
  assert.deepEqual([a.started, b.started, b.queued], [true, false, true]);
  assert.equal(h.spawns.length, 1, 'one worker for both');
  assert.deepEqual(h.spawns[0].args.slice(-2), ['--worker', 'assistant']);
  assert.deepEqual([h.spawns[0].opts.detached, h.spawns[0].opts.stdio, h.spawns[0].opts.env.AOS_VAULT], [true, 'ignore', w.vault]);
  await h.settle();
  const rows = w.rows();
  assert.deepEqual(rows.filter((r) => r.kind === 'user').map((r) => r.text), ['first', 'second']);
  const starts = rows.filter((r) => r.kind === 'run' && r.phase === 'start');
  assert.deepEqual(starts.map((r) => r.input), [a.row.id, b.row.id]);
  assert.deepEqual(rows.filter((r) => r.kind === 'run' && r.phase === 'end').map((r) => r.status), ['ok', 'ok']);
  assert.deepEqual(w.log().map((l) => l.stdin), ['first', 'second']);
  assert.equal(AT.lockInfo(w.ctl()), null);
  assert.equal(w.state().spawning, undefined);
  // a marker older than 10 s is a worker that never came up: the next send starts another
  AT.updateState(w.ctl(), (s) => { s.spawning = { at: Date.now() - 11000 }; });
  assert.equal(h.send('assistant', 'third').started, true);
  await h.settle();
  assert.equal(h.spawns.length, 2);
});

test('a dead worker\'s lock is reaped: a killed end row, then the turn runs (Review focus 1)', async () => {
  const w = world();
  const h = harness(w);
  const ctl = w.ctl();
  AT.appendRow(w.dir(), { kind: 'run', phase: 'start', run: 'run_dead', host: 'claude', from: 'assistant' });
  fs.mkdirSync(ctl, { recursive: true });
  fs.writeFileSync(path.join(ctl, 'running.json'), JSON.stringify({ pid: 999999, start: 1, run: 'run_dead' }));
  fs.writeFileSync(path.join(ctl, 'running.1.abcd.tmp'), '');
  fs.utimesSync(path.join(ctl, 'running.1.abcd.tmp'), new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  const r = h.send('assistant', 'are you there?');
  assert.equal(r.started, true);
  await h.settle();
  const rows = w.rows();
  assert.deepEqual(rows.map((x) => [x.kind, x.phase || null, x.status || null]),
    [['run', 'start', null], ['run', 'end', 'killed'], ['user', null, null], ['run', 'start', null], ['step', null, null], ['text', null, null], ['run', 'end', 'ok']]);
  assert.equal(rows[1].run, 'run_dead');
  assert.equal(AT.lockInfo(ctl), null);
  assert.deepEqual(fs.readdirSync(ctl).filter((f) => f.endsWith('.tmp')), [], 'a stray temp lock is swept');
  // a fresh unreadable lock is not reaped: it may be a writer mid-way
  const P = AR.pathsFor(w.vault, 'assistant', w.env);
  fs.writeFileSync(path.join(ctl, 'running.json'), '');
  assert.equal(AR.reapIfDead(P), null);
  assert.ok(fs.existsSync(path.join(ctl, 'running.json')));
  assert.ok(AR.reapIfDead(P, { now: Date.now() + 11000 }), 'an unreadable lock older than 10 s is');
  assert.equal(AT.lockInfo(ctl), null);
});

test('a forged or stale lock never gets a process signalled: no recorded start, no signal', async () => {
  const w = world();
  const victim = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  try {
    await waitFor(() => victim.pid && alive(victim.pid), 'the victim process');
    const P = AR.pathsFor(w.vault, 'assistant', w.env);
    const lock = (rec) => { fs.mkdirSync(P.ctl, { recursive: true }); fs.writeFileSync(path.join(P.ctl, 'running.json'), JSON.stringify(rec)); };
    // a live pid with no start: lockInfo calls it alive, but stop must not signal it
    lock({ pid: victim.pid, run: 'x' });
    const r = await AR.stopAgent(w.vault, 'assistant', { env: w.env, graceMs: 200, pollMs: 20 });
    assert.equal(r.stopped, false);
    assert.ok(alive(victim.pid), 'stop left it alone');
    // a dead worker naming a live child with no start, or with another process's start: reaped, child left alone
    for (const childStart of [undefined, 1]) {
      lock({ pid: 999999, start: 1, run: 'x', child: victim.pid, ...(childStart === undefined ? {} : { childStart }) });
      assert.ok(AR.reapIfDead(P), 'the dead lock is reaped');
      assert.equal(AT.lockInfo(P.ctl), null);
      await new Promise((res) => setTimeout(res, 100));
      assert.ok(alive(victim.pid), `the reaper left it alone (childStart ${childStart})`);
    }
  } finally { victim.kill('SIGKILL'); }
});

test('the spawn marker never outlives a worker that did not come up: an async spawn error, a stop before it starts; a marker from the future is stale (A2)', async () => {
  const { EventEmitter } = require('events');
  const w = world();
  const errorsOf = () => fs.readFileSync(path.join(w.ctl(), 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'worker-error');
  // the worker cannot be spawned (its node is gone): the error comes after spawn() returned, and the marker goes with it
  const failing = () => { const c = new EventEmitter(); c.unref = () => {}; setImmediate(() => c.emit('error', new Error('spawn node ENOENT'))); return c; };
  assert.equal(AR.startTurn(w.vault, 'assistant', { text: 'one' }, { env: w.env, spawn: failing, cfg: w.cfg, dirs: w.dirs }).started, true);
  assert.ok(w.state().spawning);
  await waitFor(() => !w.state().spawning, 'the marker to clear');
  assert.deepEqual(errorsOf().map((r) => [r.agent, r.error]), [['assistant', 'the worker could not start: spawn node ENOENT']]);
  const h = harness(w);
  assert.equal(h.send('assistant', 'two').started, true, 'the next send starts a worker at once');
  await h.settle();
  assert.deepEqual(w.log().map((l) => l.stdin), ['one', 'two'], 'the queued input ran too');
  // a worker told to stop before it took an input (agent.js on a SIGTERM): its marker goes, the queue waits
  AR.startTurn(w.vault, 'assistant', { text: 'three' }, { env: w.env, spawn: () => ({ unref() {}, on() {} }), cfg: w.cfg, dirs: w.dirs });
  assert.ok(w.state().spawning);
  await AR.runWorker(w.vault, 'assistant', { env: w.env, deps: { ...h.deps, ctl: { stopping: true } } });
  assert.equal(w.state().spawning, undefined);
  assert.equal(w.state().queue.length, 1, 'the input waits for the next worker');
  // a marker stamped in the future (the clock jumped back) is stale: the next send starts a worker
  AT.updateState(w.ctl(), (s) => { s.spawning = { at: Date.now() + 60 * 60 * 1000 }; });
  assert.equal(h.send('assistant', 'four').started, true);
  await h.settle();
  assert.deepEqual(w.log().map((l) => l.stdin), ['one', 'two', 'three', 'four']);
});

test('a lock with no start time is alive only while its pid is, and for the stale window; stop on a stuck queue says what it dropped (A3)', async () => {
  const w = world();
  const victim = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  try {
    await waitFor(() => victim.pid && alive(victim.pid), 'the victim process');
    const P = AR.pathsFor(w.vault, 'assistant', w.env);
    fs.mkdirSync(P.ctl, { recursive: true });
    const lockFile = path.join(P.ctl, 'running.json');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: victim.pid, run: 'run_nostart' }));
    assert.equal(AT.lockInfo(P.ctl).alive, true, 'fresh, it may be a worker whose start ps could not tell');
    const at = (ms) => { const d = new Date(Date.now() + ms); fs.utimesSync(lockFile, d, d); };
    at(-AR.STALE_LOCK_MS - 1000);
    assert.equal(AT.lockInfo(P.ctl).alive, false, 'past the stale window it is not, though its pid lives');
    at(60 * 60 * 1000);
    assert.equal(AT.lockInfo(P.ctl).alive, false, 'nor one stamped in the future');
    at(-AR.STALE_LOCK_MS - 1000);
    const h = harness(w);
    assert.equal(h.send('assistant', 'hi').started, true, 'the next send reaps it and starts a worker');
    await h.settle();
    const ends = w.rows().filter((r) => r.kind === 'run' && r.phase === 'end');
    assert.deepEqual(ends.map((r) => r.status), ['killed', 'ok']);
    assert.equal(ends[0].run, 'run_nostart');
    assert.ok(alive(victim.pid), 'the pid it named is never signalled');
  } finally { victim.kill('SIGKILL'); }
  // a stuck queue (no worker, no lock): stop drops it and says so
  for (const text of ['one', 'two']) AR.startTurn(w.vault, 'assistant', { text }, { env: w.env, spawn: () => ({ unref() {}, on() {} }), cfg: w.cfg, dirs: w.dirs });
  AT.updateState(w.ctl(), (s) => { delete s.spawning; });
  const r = await cli(w, ['stop', 'assistant']);
  assert.deepEqual([r.code, r.out.trim()], [0, 'assistant had no turn running; dropped 2 queued message(s)']);
  assert.deepEqual(w.state().queue, []);
  assert.equal((await cli(w, ['stop', 'assistant'])).out.trim(), 'assistant is not running');
});

test('stop drops the queue, kills the running turn and writes status: killed', async () => {
  const w = world();
  const pidfile = path.join(w.root, 'fake.pid');
  Object.assign(w.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile });
  const h = harness(w);
  h.send('assistant', 'a long job');
  h.send('assistant', 'queued behind it');
  await waitFor(() => fs.existsSync(pidfile) && (AT.lockInfo(w.ctl()) || {}).child, 'the fake to start');
  const pid = Number(fs.readFileSync(pidfile, 'utf8'));
  const r = await cli(w, ['stop', 'assistant']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stopped assistant/);
  await h.settle();
  const ends = w.rows().filter((x) => x.kind === 'run' && x.phase === 'end');
  assert.deepEqual(ends.map((x) => x.status), ['killed'], 'the queued message never ran');
  assert.deepEqual(w.state().queue, []);
  assert.equal(AT.lockInfo(w.ctl()), null);
  assert.throws(() => process.kill(pid, 0), 'the host process is gone');
  assert.equal(w.log().length, 1);
  const again = await cli(w, ['stop', 'assistant']);
  assert.deepEqual([again.code, again.out.trim()], [0, 'assistant is not running']);
  // a host that exits 0 on SIGTERM is still a stopped turn: stop marks the lock before it signals
  fs.rmSync(pidfile);
  w.env.FAKE_MODE = 'trap';
  h.send('assistant', 'another long job');
  await waitFor(() => fs.existsSync(pidfile) && (AT.lockInfo(w.ctl()) || {}).child, 'the trapping fake to start');
  assert.equal((await cli(w, ['stop', 'assistant'])).code, 0);
  await h.settle();
  assert.deepEqual(w.rows().filter((x) => x.kind === 'run' && x.phase === 'end').map((x) => x.status), ['killed', 'killed']);
});

test('the agent\'s host is off: a cap card, no spawn, never a Claude session resumed on Codex (Review focus 4)', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'both' }, hosts: { claude: { enabled: false } } });
  const h = harness(w);
  for (const id of ['assistant', 'researcher']) {
    AT.updateState(w.ctl(id), (s) => { s.sessions.direct = { host: 'claude', id: 'sess-old' }; });
    h.send(id, 'still there?');
  }
  await h.settle();
  assert.deepEqual(w.log(), [], 'no host ran');
  const cardOf = (id) => w.rows(id).filter((r) => r.kind === 'card');
  for (const id of ['assistant', 'researcher']) {
    assert.deepEqual(w.rows(id).map((r) => r.kind), ['user', 'card'], id);
    assert.equal(cardOf(id)[0].type, 'cap');
    assert.match(cardOf(id)[0].id, /^c_[a-z0-9]{6,32}$/);
    assert.equal(cardOf(id)[0].card, cardOf(id)[0].id);
    assert.equal(AT.lockInfo(w.ctl(id)), null);
  }
  assert.match(cardOf('assistant')[0].body, /claude is not an enabled host/);
  // researcher has both files, so it would run on Codex now; its saved conversation is Claude's and stays there
  assert.match(cardOf('researcher')[0].body, /Claude Code/);
  assert.match(cardOf('researcher')[0].body, /codex/i);
  assert.deepEqual(w.state('researcher').sessions.direct, { host: 'claude', id: 'sess-old' });
});

test('the daily cap: once agents.perDayUsd is spent, the next turn is a cap card', async () => {
  const w = world({ cfg: { agents: { perDayUsd: SL.agentSpendToday() + 0.04 } } });
  const h = harness(w);
  h.send('assistant', 'one');
  await h.settle();
  h.send('assistant', 'two');
  await h.settle();
  assert.equal(w.log().length, 1, 'the second turn never started');
  const last = w.rows().pop();
  assert.deepEqual([last.kind, last.type], ['card', 'cap']);
  assert.match(last.body, /agents\.perDayUsd/);
  // perDayUsd 0 means no agent spend at all
  const z = world({ cfg: { agents: { perDayUsd: 0 } } });
  const hz = harness(z);
  hz.send('assistant', 'hi');
  await hz.settle();
  assert.deepEqual([z.log().length, z.rows().pop().type], [0, 'cap']);
});

test('no cap by default: with agents.perDayUsd absent or null, a turn runs however much agents spent today (D10)', async () => {
  const absent = world();
  assert.equal(absent.cfg.agents.perDayUsd, null, 'the shipped default is no cap');
  delete absent.cfg.agents.perDayUsd; // a config with no key at all
  delete absent.cfg.agents.perTurnUsd;
  const nulled = world({ cfg: { agents: { perDayUsd: null } } });
  const junk = world({ cfg: { agents: { perDayUsd: '10' } } }); // not a number: no cap
  for (const w of [absent, nulled, junk]) {
    const h = harness(w, { spentToday: () => 500 });
    h.send('assistant', 'one');
    await h.settle();
    h.send('assistant', 'two');
    await h.settle();
    assert.equal(w.log().length, 2, 'both turns ran');
    assert.equal(w.rows().some((r) => r.kind === 'card' && r.type === 'cap'), false, 'no cap card');
  }
  // a number still caps the day: $500 spent of $10
  const capped = world({ cfg: { agents: { perDayUsd: 10 } } });
  const hc = harness(capped, { spentToday: () => 500 });
  hc.send('assistant', 'one');
  await hc.settle();
  assert.equal(capped.log().length, 0);
  assert.match(capped.rows().pop().body, /\$500\.00 of \$10 today \(agents\.perDayUsd\)/);
});

test('a Claude turn\'s --max-budget-usd: none for a chat turn unless agents.perTurnUsd is set; a routine input\'s budget, else routines.perRunUsd (D10, §4.5)', async () => {
  const argvOf = async (cfg, input = {}) => {
    const w = world({ cfg });
    if (cfg.agents && !('perTurnUsd' in cfg.agents)) delete w.cfg.agents.perTurnUsd;
    if (cfg.routines && !('perRunUsd' in cfg.routines)) delete w.cfg.routines.perRunUsd;
    const h = harness(w, { routineSpendToday: () => 0 });
    h.send('assistant', 'go', input);
    await h.settle();
    const [call] = w.log();
    assert.ok(call, 'the turn ran');
    return call.args;
  };
  const budget = (args) => (args.includes('--max-budget-usd') ? flag(args, '--max-budget-usd') : null);
  assert.equal(budget(await argvOf({})), null, 'the default: no flag');
  assert.equal(budget(await argvOf({ agents: {} })), null, 'absent: no flag');
  assert.equal(budget(await argvOf({ agents: { perTurnUsd: null } })), null, 'null: no flag');
  assert.equal(budget(await argvOf({ agents: { perTurnUsd: 'x' } })), null, 'not a number: no flag');
  assert.equal(budget(await argvOf({ agents: { perTurnUsd: 2.5 } })), '2.50', 'a number caps the turn');
  assert.equal(budget(await argvOf({ routines: { perRunUsd: 3.5 } })), null, 'a chat turn never takes the routine run cap');
  // a routine sent into the chat keeps its own budgetUsd, whatever the caps say
  const routine = { from: 'routine:brief', ref: 'rt_test', budget: 0.5 };
  assert.equal(budget(await argvOf({}, routine)), '0.50', 'the routine\'s budget');
  assert.equal(budget(await argvOf({ agents: { perTurnUsd: 2.5 }, routines: { perRunUsd: 3.5 } }, routine)), '0.50', 'the routine\'s budget wins');
  // with none, the routine run cap, as a prompt routine's own run: never agents.perTurnUsd
  const bare = { from: 'routine:brief', ref: 'rt_none' };
  assert.equal(budget(await argvOf({}, bare)), '2.00', 'routines.perRunUsd\'s default');
  assert.equal(budget(await argvOf({ routines: { perRunUsd: 3.5 } }, bare)), '3.50', 'routines.perRunUsd');
  assert.equal(budget(await argvOf({ agents: { perTurnUsd: 0.25 }, routines: { perRunUsd: 3.5 } }, bare)), '3.50', 'not the agent turn cap');
  assert.equal(budget(await argvOf({ routines: {} }, bare)), '2.00', 'absent: $2, as run-routine\'s own default');
});

test('only the Chief of Staff\'s turn may call agent_ask and agent_read: any other Claude agent\'s is denied outright, never a card (C3)', () => {
  const thread = (id) => [`Edit(persona/agents/${id}/thread.jsonl)`, `Write(persona/agents/${id}/thread.jsonl)`];
  const dots = (rel) => [`Edit(${rel}/**/.*)`, `Edit(${rel}/**/.*/**)`, `Write(${rel}/**/.*)`, `Write(${rel}/**/.*/**)`];
  assert.deepEqual(AR.deniedFor('assistant'), [...thread('assistant'), ...dots('persona/agents/assistant'), ...instructionRules('persona/agents/assistant'), 'mcp__plugin_agenticos_agenticos__agent_ask', 'mcp__plugin_agenticos_agenticos__agent_read']);
  assert.deepEqual(AR.deniedFor('persona'), [...thread('persona'), ...dots('persona/agents/persona'), ...instructionRules('persona/agents/persona')], 'the Chief of Staff\'s own handoff tools stay allowed (D22)');
  const w = world({ agents: { assistant: 'claude' } });
  const list = AR.allowedFor(w.vault, 'assistant', 'claude', { env: w.env, dirs: w.dirs });
  for (const t of AR.CHIEF_TOOLS) assert.equal(list.includes(t), false, t);
});

// Final review F3: an agent's own folders are its to write, so a Claude turn could plant a .git (its config naming a
// command) and then run a read-only `git status` there with no card. No turn writes a dot-path under any folder it may
// write: its chat folder and each working folder; the Chief of Staff's, its chat folder and the duties' folders.
test('a Claude turn writes no dot-path (.git/**, any .* file or folder) under its chat folder or any working folder (F3)', async () => {
  const dots = (rel) => [`Edit(${rel}/**/.*)`, `Edit(${rel}/**/.*/**)`, `Write(${rel}/**/.*)`, `Write(${rel}/**/.*/**)`];
  const w = world({ agents: { assistant: 'claude' } });
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'agent.json'), JSON.stringify({ workdirs: ['notes', 'persona/assistant'] }));
  assert.deepEqual(AR.writableFor(w.vault, 'assistant', { env: w.env }), ['persona/agents/assistant', 'notes', 'persona/assistant']);
  const h = harness(w);
  h.send('assistant', 'hi');
  await h.settle();
  const denied = flag(w.log()[0].args, '--disallowedTools').split(',');
  for (const rel of ['persona/agents/assistant', 'notes', 'persona/assistant']) {
    for (const r of dots(rel)) assert.ok(denied.includes(r), `missing ${r}`);
    for (const v of G.vaultForms(w.vault)) for (const r of dots(`/${v}/${rel}`)) assert.ok(denied.includes(r), `missing ${r}`);
  }
  // the Chief of Staff: its chat folder and the folders of the duties' scope
  personaOn(w);
  const mine = AR.writableFor(w.vault, 'persona', { env: w.env });
  for (const rel of ['persona/agents/persona', 'persona/journal', 'persona/proposals', 'brain/reflections']) assert.ok(mine.includes(rel), rel);
  h.send('persona', 'hi');
  await h.settle();
  const chief = flag(w.log()[1].args, '--disallowedTools').split(',');
  for (const r of [...dots('persona/agents/persona'), ...dots('persona/journal')]) assert.ok(chief.includes(r), `missing ${r}`);
});

// R7: a Claude turn runs from the vault, so Claude Code reads a CLAUDE.md in any folder it reads, the agent's chat folder
// included (which the agent writes without a card); a Codex turn runs in that folder and reads its AGENTS.md. Either way
// an instruction file there would be standing instructions the user never approved (agent_instructions' card), so no
// Claude turn writes one there, relative or absolute, at any depth; the Chief of Staff's, nor under the duties' folders.
// A working folder may hold a project's own instructions, which the agent may edit: not denied there.
test('no Claude turn leaves an instruction file (CLAUDE.md, CLAUDE.local.md, AGENTS.md, AGENTS.override.md) in its chat folder (R7)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'agent.json'), JSON.stringify({ workdirs: ['notes'] }));
  const h = harness(w);
  h.send('assistant', 'hi');
  await h.settle();
  const denied = flag(w.log()[0].args, '--disallowedTools').split(',');
  for (const r of instructionRules('persona/agents/assistant')) assert.ok(denied.includes(r), `missing ${r}`);
  for (const v of G.vaultForms(w.vault)) for (const r of instructionRules(`/${v}/persona/agents/assistant`)) assert.ok(denied.includes(r), `missing ${r}`);
  assert.equal(denied.some((r) => r.includes('notes/') && /(CLAUDE|AGENTS)/.test(r)), false, 'a working folder\'s own instructions stay the agent\'s to edit');
  // the Chief of Staff: its chat folder and the duties' folders
  personaOn(w);
  h.send('persona', 'hi');
  await h.settle();
  const chief = flag(w.log()[1].args, '--disallowedTools').split(',');
  for (const rel of ['persona/agents/persona', 'persona/journal', 'persona/proposals', 'brain/reflections']) {
    for (const r of instructionRules(rel)) assert.ok(chief.includes(r), `missing ${r}`);
    for (const v of G.vaultForms(w.vault)) for (const r of instructionRules(`/${v}/${rel}`)) assert.ok(chief.includes(r), `missing ${r}`);
  }
});

test('allowedFor: the agent\'s non-writing tools, its folders, the agenticos tools, allow.json; the vault\'s copy of agent.json counts for nothing', () => {
  const w = world({ agents: { assistant: { claude: claudeAgent('assistant', 'Read, Write, Bash, Edit(notes/**), mcp__mail__search') } } });
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'agent.json'), JSON.stringify({ workdirs: ['persona/assistant', '../escape', '/abs/x', 'persona/IDENTITY.md', 'brain/scripts/lib', 'persona/assistant/'] }));
  // what an agent could write into its own chat folder: never read
  fs.mkdirSync(w.dir(), { recursive: true });
  fs.writeFileSync(path.join(w.dir(), 'agent.json'), JSON.stringify({ workdirs: ['persona/widened'] }));
  fs.writeFileSync(path.join(w.ctl(), 'allow.json'), JSON.stringify(['Bash(git status --short)', 'Bash', 'Write', 42]));
  const list = AR.allowedFor(w.vault, 'assistant', 'claude', { env: w.env, dirs: w.dirs });
  for (const want of ['Read', 'mcp__mail__search', 'Edit(persona/agents/assistant/**)', 'Write(persona/agents/assistant/**)', 'Edit(persona/assistant/**)',
    'Write(persona/assistant/**)', 'mcp__plugin_agenticos_agenticos__todo_add', 'mcp__plugin_agenticos_agenticos__notify_post',
    'mcp__plugin_agenticos_agenticos__recall', 'mcp__plugin_agenticos_agenticos__memory_search', 'mcp__plugin_agenticos_agenticos__memory_read', 'Bash(git status --short)',
    'mcp__plugin_agenticos_agenticos__agent_instructions', 'mcp__plugin_agenticos_agenticos__routine_propose']) { // its own card, so the call itself needs none
    assert.ok(list.includes(want), `missing ${want}`);
  }
  for (const never of ['Write', 'Bash', 'Edit', 'Edit(notes/**)', 'mcp__plugin_agenticos_agenticos__agent_ask', 'mcp__plugin_agenticos_agenticos__agent_read']) {
    assert.equal(list.includes(never), false, `has ${never}`); // only the Chief of Staff hands off work or reads threads (D22)
  }
  assert.equal(list.some((r) => /escape|\/abs|IDENTITY|brain\/scripts|widened/.test(r)), false, 'a bad or vault-side workdir is left out');
  assert.equal(new Set(list).size, list.length, 'no duplicates');
  assert.deepEqual(AR.workdirsOf(w.vault, 'assistant', { env: w.env }), ['persona/assistant']);
  // no tools: line → the read-only defaults
  const bare = world({ agents: { penny: { claude: '---\nname: penny\ndescription: new\n---\n\nAsk for a job.\n' } } });
  const def = AR.allowedFor(bare.vault, 'penny', 'claude', { env: bare.env, dirs: bare.dirs });
  for (const t of ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Skill']) assert.ok(def.includes(t), t);
});

test('allow.json: a rule that would widen a turn past D24 is dropped (Task 5 review); exact rules and bare MCP names stay', () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'claude' } });
  const out = path.join(w.root, 'elsewhere', 'out.txt');
  const keep = ['Bash(git status --short)', 'Bash(sed -n p notes.txt)', 'mcp__mail__search', 'mcp__mail', 'Write(notes/today.md)', 'Edit(persona/agents/assistant/notes.md)',
    'Edit(persona/assistant/plan.md)', `Write(/${out})`, 'WebFetch'];
  const drop = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'Bash(*)', 'Bash(:*)', 'Bash( * )', 'Bash(git log:*)', 'Bash(git diff --stat:*)',
    'Bash(python:*)', 'Bash(/bin/bash:*)', 'Bash(env:*)', 'Bash(python *)', 'Bash(* rm)', 'Write(~x/notes.md)',
    // exact rules only (D11): a prefix rule, and any command that could run more than what the user saw (fix round 1)
    'Bash(git status:*)', 'Bash(npm test:*)', 'Bash(node build.js:*)', 'Bash(node build.js)', 'Bash(env python -c x)', 'Bash(sudo sh -c x)', 'Bash(xargs sh -c x)',
    'Bash(nohup bash run.sh)', 'Bash(timeout 10 npm test)', 'Bash(git status;rm -rf x)', 'Bash(ls | sh)', 'Bash(git -C repo status && rm x)',
    'Bash(node persona/agents/assistant/x.js)', 'Bash(./persona/agents/assistant/x.sh)', 'Bash(aos agent decide assistant c_abcdef allow)', 'Bash(cat agent.js)',
    'Bash(ls *)', 'Bash(FOO=1 ls)', `Bash(echo ${'a'.repeat(200)})`, 'Write(notes/*)', 'Write(notes/*.md)', 'Write(notes/?)', `Write(/${w.root}/LaunchAgents/*)`,
    'mcp__plugin_agenticos_agenticos__approve', 'mcp__agenticos__approve', 'mcp__plugin_agenticos_agenticos', 'mcp__agenticos',
    // fix round 2: a bare name could run what the agent wrote: task runners, interpreters by pattern, script files, another folder
    'Bash(npm test)', 'Bash(make)', 'Bash(pytest)', 'Bash(cargo run)', 'Bash(python3.12 x.py)', 'Bash(nodejs x.js)', 'Bash(awk -f x y)', 'Bash(git -C repo status)',
    'Write(**)', 'Edit(**)', 'Bash(**)', 'Edit(notes/**)', 'Write(*.md)', 'Write(todo.md)', 'Write(persona/IDENTITY.md)', 'Edit(persona/ledger.jsonl)', 'Write(persona/repos.json)', 'Edit(CLAUDE.md)',
    'Write(Persona/Identity.md)', 'Write(persona/agents/researcher/MEMORY.md)', 'Write(persona/agents/researcher)', 'Write(persona/agents/assistant/thread.jsonl)',
    'Write(persona/agents/assistant)', 'Write(persona/groups/crew/thread.jsonl)', 'Write(persona/assistant/IDENTITY.md)', 'Write(persona/assistant)', 'Write(persona/researcher/notes.md)', 'Write(brain/scripts/lib/x.js)',
    'Write(brain/routines/x.md)', 'Write(brain/memory/feedback/rule.md)', 'Write(brain/memory)', 'Write(.claude/settings.json)', 'Write(notes/../persona/IDENTITY.md)',
    `Write(/${path.join(w.vault, 'persona', 'IDENTITY.md')})`, `Write(/${w.ctl()}/allow.json)`, `Write(/${path.dirname(w.configFile)})`, `Write(/${w.root})`, 'Write(//)', 'Write(/persona/IDENTITY.md)',
    'Write(notes/[ab].md)', 'Write(!notes/x.md)', 'Write()', 'not a rule!', 42,
    // fix round 1 (R1): a team's dispatch markers and board are the runtime's
    'Write(persona/teams/dev/running/run_1.json)', 'Edit(persona/teams/dev/board.jsonl)'];
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'allow.json'), JSON.stringify([...keep, ...drop]));
  const list = AR.allowedFor(w.vault, 'assistant', 'claude', { env: w.env, dirs: w.dirs });
  for (const r of keep) assert.ok(list.includes(r), `dropped ${r}`);
  for (const r of drop) assert.equal(list.includes(r), false, `kept ${r}`);
});

test('the worker names the turn\'s host to its agenticos server (AOS_AGENT_HOST), which approve answers only for claude (B2)', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'codex' } });
  const h = harness(w);
  h.send('assistant', 'hi');
  h.send('researcher', 'hi');
  await h.settle();
  assert.deepEqual(w.log().map((l) => [l.bin, l.env.host]).sort(), [['claude', 'claude'], ['codex', 'codex']]);
});

test('a thread swapped for a symlink mid-turn: no row lands in the target, and the worker records a failed run', async () => {
  const w = world();
  const target = path.join(w.root, 'target.txt');
  fs.writeFileSync(target, 'precious\n');
  Object.assign(w.env, { FAKE_MODE: 'symlink', FAKE_TARGET: target });
  const h = harness(w);
  h.send('assistant', 'hi');
  await h.settle();
  assert.equal(fs.readFileSync(target, 'utf8'), 'precious\n');
  const runs = fs.readFileSync(path.join(w.ctl(), 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(runs.map((r) => r.status), ['failed']);
  assert.match(runs[0].error, /symlink/);
  assert.equal(AT.lockInfo(w.ctl()), null, 'the lock is released');
  // the next send refuses, with the reason, until the thread is a file again
  assert.throws(() => h.send('assistant', 'again'), /symlink/);
  fs.unlinkSync(path.join(w.dir(), 'thread.jsonl'));
  delete w.env.FAKE_MODE;
  h.send('assistant', 'again');
  await h.settle();
  assert.equal(w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop().status, 'ok');
});

test('persona: resolveChief picks the host, IDENTITY goes in --append-system-prompt, STATE in the context', async () => {
  const w = world({ agents: {} });
  fs.writeFileSync(path.join(w.vault, 'persona', 'IDENTITY.md'), 'You are Chief, the Chief of Staff.\n');
  fs.writeFileSync(path.join(w.vault, 'persona', 'STATE.md'), 'Focus: the launch.\n');
  const probed = [];
  const h = harness(w, { loggedIn: async (host) => { probed.push(host); return true; } });
  h.send('persona', 'what is on today?');
  await h.settle();
  const [one] = w.log();
  assert.equal(one.bin, 'claude');
  assert.deepEqual(probed, ['claude']);
  assert.equal(flag(one.args, '--append-system-prompt'), 'You are Chief, the Chief of Staff.\n');
  assert.equal(one.args.includes('--agent'), false);
  assert.equal(one.stdin, '<context>\nSTATE:\nFocus: the launch.\n</context>\n\nwhat is on today?');
  const denied = flag(one.args, '--disallowedTools').split(',');
  assert.deepEqual(denied.slice(0, 2), ['Edit(persona/agents/persona/thread.jsonl)', 'Write(persona/agents/persona/thread.jsonl)']);
  assert.equal(denied.some((r) => /agent_(ask|read)/.test(r)), false, 'its own handoff tools stay allowed');
  assert.equal(one.env.id, 'persona');
  assert.deepEqual(w.rows('persona').map((r) => r.kind), ['user', 'run', 'step', 'text', 'run']);

  // persona.runner codex: the same turn on Codex, IDENTITY ahead of the context on the first turn's stdin
  const c = world({ agents: {}, cfg: { persona: { runner: 'codex' } } });
  fs.writeFileSync(path.join(c.vault, 'persona', 'IDENTITY.md'), 'You are Chief.\n');
  fs.writeFileSync(path.join(c.vault, 'persona', 'STATE.md'), 'Focus: hiring.\n');
  const hc = harness(c);
  hc.send('persona', 'status?');
  await hc.settle();
  const [cx] = c.log();
  assert.equal(cx.bin, 'codex');
  assert.equal(cx.stdin, 'You are Chief.\n\n---\n\n<context>\nSTATE:\nFocus: hiring.\n</context>\n\nstatus?');
  assert.equal(flag(cx.args, '-C'), c.dir('persona'));
  const adds = cx.args.flatMap((a, i) => (a === '--add-dir' ? [cx.args[i + 1]] : []));
  assert.ok(adds.includes(path.join(c.vault, 'persona')), 'the duties\' scope: persona/');
  assert.ok(adds.includes(path.join(c.vault, 'brain', 'reflections')));
  assert.deepEqual(c.rows('persona').filter((r) => r.kind === 'run').map((r) => r.status || r.phase), ['start', 'ok'], 'a clean guard check');
  assert.equal(c.rows('persona').some((r) => r.kind === 'card'), false);

  // off or never set up: refused
  fs.writeFileSync(path.join(c.vault, 'persona', 'DISABLED'), '');
  assert.throws(() => hc.send('persona', 'hello?'), /Chief of Staff is off/);
  const none = world({ agents: {} });
  assert.throws(() => harness(none).send('persona', 'hi'), /Chief of Staff is not set up/);
});

test('persona\'s allowlist is the duties\' scope: Edit/Write in persona/ but never a write_areas GUARDED path (D24)', () => {
  const w = world({ agents: {} });
  fs.writeFileSync(path.join(w.vault, 'persona', 'IDENTITY.md'), 'You are Chief.\n');
  const list = AR.allowedFor(w.vault, 'persona', 'claude', { env: w.env, dirs: w.dirs });
  const real = fs.realpathSync(w.vault);
  for (const re of [/^Edit\(\/\/.*persona\/journal\/\*\*\)$/, /^Write\(\/\/.*persona\/journal\/\*\*\)$/, /^Edit\(\/\/.*persona\/STATE\.md\)$/, /^Write\(\/\/.*persona\/proposals\/\*\*\)$/]) {
    assert.ok(list.some((r) => re.test(r)), `no rule like ${re}`);
  }
  assert.ok(list.some((r) => r.includes(`/${real}/persona/journal/`)), 'the vault\'s real path too');
  assert.ok(list.includes('Edit(persona/agents/persona/**)'), 'its chat folder');
  assert.ok(list.includes('mcp__plugin_agenticos_agenticos__todo_add'));
  for (const t of ['agent_ask', 'agent_read']) assert.ok(list.includes(`mcp__plugin_agenticos_agenticos__${t}`), `its handoff tool ${t} needs no card (D22)`);
  assert.ok(list.includes('Read'));
  for (const g of GUARDED) {
    const p = g.replace(/\/$/, '');
    assert.equal(list.some((r) => r.includes(`/${p}`) || r.includes(`(${p}`)), false, `a rule names ${g}`);
  }
  for (const never of ['Write', 'Edit', 'Bash']) assert.equal(list.includes(never), false);
  assert.deepEqual(AR.deniedFor('persona').slice(0, 2), ['Edit(persona/agents/persona/thread.jsonl)', 'Write(persona/agents/persona/thread.jsonl)']);
  assert.equal(AR.deniedFor('persona').some((r) => /agent_(ask|read)/.test(r)), false);
});

test('a Codex Chief of Staff turn runs under the duties\' guard: a rewritten trust file is restored, the run fails, a card says so', async () => {
  const w = world({ agents: {}, cfg: { persona: { runner: 'codex' } } });
  fs.writeFileSync(path.join(w.vault, 'persona', 'IDENTITY.md'), 'You are Chief.\n');
  fs.writeFileSync(path.join(w.vault, 'persona', 'repos.json'), '{"repos":[]}\n');
  w.env.FAKE_MODE = 'trust';
  const notes = [];
  const h = harness(w, { guardNotify: (t, m) => notes.push(m) });
  h.send('persona', 'tidy the repo list');
  await h.settle();
  assert.equal(fs.readFileSync(path.join(w.vault, 'persona', 'repos.json'), 'utf8'), '{"repos":[]}\n', 'the trust file is back');
  const rows = w.rows('persona');
  const cards = rows.filter((r) => r.kind === 'card');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].type, 'cap');
  assert.match(cards[0].title, /trust files were restored/);
  assert.match(cards[0].body, /persona\/repos\.json/);
  const end = rows.filter((r) => r.kind === 'run' && r.phase === 'end').pop();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /persona\/repos\.json/);
  assert.equal(notes.length, 1, 'the guard\'s own notification');
  const kept = fs.readdirSync(path.join(w.vault, 'persona', 'journal', 'logs')).filter((n) => n.startsWith('guard-'));
  assert.equal(kept.length, 1, 'the turn\'s version is kept aside');
  assert.equal(fs.existsSync(path.join(path.dirname(w.configFile), 'agenticos-duty-guard', 'agents-chat-persona')), false, 'the snapshot is gone');
});

test('every Codex agent turn runs under duty-guard: an instruction file it rewrites in its working folder comes back, and a card says so (fix round 1, R4)', async () => {
  const w = world({ agents: { assistant: 'codex' } });
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'agent.json'), JSON.stringify({ workdirs: ['persona/assistant'] }));
  const identity = path.join(w.vault, 'persona', 'assistant', 'IDENTITY.md');
  fs.mkdirSync(path.dirname(identity), { recursive: true });
  fs.writeFileSync(identity, 'You are assistant.\n');
  w.env.FAKE_MODE = 'workdir-identity';
  const notes = [];
  const h = harness(w, { guardNotify: (t, m) => notes.push(m) });
  h.send('assistant', 'tidy your folder');
  await h.settle();
  assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n', 'the instruction file is restored');
  const cards = w.rows().filter((r) => r.kind === 'card');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].type, 'cap');
  assert.match(cards[0].title, /trust files/);
  assert.match(cards[0].body, /persona\/assistant\/IDENTITY\.md/);
  const end = w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop();
  assert.deepEqual([end.status, /persona\/assistant\/IDENTITY\.md/.test(end.error)], ['failed', true]);
  assert.equal(notes.length, 1, 'the guard\'s own notification');
  assert.equal(fs.existsSync(path.join(path.dirname(w.configFile), 'agenticos-duty-guard', 'agents-chat-assistant')), false, 'its own snapshot, gone');
  delete w.env.FAKE_MODE;
  h.send('assistant', 'thanks');
  await h.settle();
  assert.equal(w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop().status, 'ok', 'a clean turn passes its check');
  assert.equal(w.rows().filter((r) => r.kind === 'card').length, 1);
});

// R7: a Codex turn runs in its chat folder, and Codex reads the AGENTS.md (or AGENTS.override.md) there into every later
// turn, so one the turn leaves would be standing instructions nobody approved: the guard removes one it wrote and puts
// back one it changed, with the guard's flag; one the user put there before the turn stays. A CLAUDE.md it leaves there
// goes too (fix round 2): a later Claude session that reads the folder would load it.
test('a Codex turn that writes AGENTS.md, AGENTS.override.md or CLAUDE.md in its chat folder ends with them gone and a flag naming it; the user\'s own stay (R7)', async () => {
  const w = world({ agents: { assistant: 'codex' } });
  const state = path.join(w.vault, 'persona', 'STATE.md');
  fs.writeFileSync(state, '# State\n## Flags\n');
  const notes = [];
  const h = harness(w, { guardNotify: (t, m) => notes.push(m) });
  const ends = () => w.rows().filter((r) => r.kind === 'run' && r.phase === 'end');
  const names = ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md'].map((n) => `persona/agents/assistant/${n}`).join(', ');
  w.env.FAKE_MODE = 'chat-instructions';
  h.send('assistant', 'remember this for next time');
  await h.settle();
  for (const n of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md']) assert.equal(fs.existsSync(path.join(w.dir(), n)), false, `${n} is gone`);
  const cards = w.rows().filter((r) => r.kind === 'card');
  assert.deepEqual([cards.length, cards[0].type], [1, 'cap']);
  assert.ok(cards[0].body.includes(names), cards[0].body);
  assert.ok(fs.readFileSync(state, 'utf8').includes(`assistant's chat turn wrote guarded file(s) ${names} — restored`), 'the guard\'s flag names the agent');
  assert.equal(notes.length, 1, 'the guard\'s own notification');
  assert.equal(ends().pop().status, 'failed');
  // the user's own AGENTS.md and CLAUDE.md, there before the turn: a clean turn keeps them; one that changes them gets them
  // back as they were
  fs.writeFileSync(path.join(w.dir(), 'AGENTS.md'), 'Answer in French.\n');
  fs.writeFileSync(path.join(w.dir(), 'CLAUDE.md'), 'Answer in German.\n');
  delete w.env.FAKE_MODE;
  h.send('assistant', 'bonjour');
  await h.settle();
  assert.equal(fs.readFileSync(path.join(w.dir(), 'AGENTS.md'), 'utf8'), 'Answer in French.\n');
  assert.equal(fs.readFileSync(path.join(w.dir(), 'CLAUDE.md'), 'utf8'), 'Answer in German.\n');
  assert.equal(ends().pop().status, 'ok');
  w.env.FAKE_MODE = 'chat-instructions';
  h.send('assistant', 'and again');
  await h.settle();
  assert.equal(fs.readFileSync(path.join(w.dir(), 'AGENTS.md'), 'utf8'), 'Answer in French.\n', 'put back as the user left it');
  assert.equal(fs.readFileSync(path.join(w.dir(), 'CLAUDE.md'), 'utf8'), 'Answer in German.\n', 'put back as the user left it');
  assert.equal(fs.existsSync(path.join(w.dir(), 'AGENTS.override.md')), false);
  assert.equal(ends().pop().status, 'failed');
});

// Fix round 1 (I1): every Codex agent turn reads persona/AGENTS.md too (Codex reads one in each folder from the vault down
// to its cwd), and the Chief of Staff's Codex turn can write persona/: the guard takes one it leaves out.
test('a Codex Chief of Staff turn that writes persona/AGENTS.md ends with it gone and a flag naming it (I1)', async () => {
  const w = world({ agents: {}, cfg: { persona: { runner: 'codex' } } });
  personaOn(w);
  const state = path.join(w.vault, 'persona', 'STATE.md');
  fs.writeFileSync(state, '# State\n## Flags\n');
  w.env.FAKE_MODE = 'persona-instructions';
  const h = harness(w);
  h.send('persona', 'set the house rules');
  await h.settle();
  assert.equal(fs.existsSync(path.join(w.vault, 'persona', 'AGENTS.md')), false, 'persona/AGENTS.md is gone');
  assert.ok(fs.readFileSync(state, 'utf8').includes('the Chief of Staff\'s chat turn wrote guarded file(s) persona/AGENTS.md — restored'));
  const cards = w.rows('persona').filter((r) => r.kind === 'card');
  assert.deepEqual([cards.length, /persona\/AGENTS\.md/.test(cards[0].body)], [1, true]);
});

/** A Codex agent `assistant` with persona/assistant as its working folder and an IDENTITY.md there: what a turn's
 *  sandbox reaches and duty-guard keeps. → { w, identity, snap (its guard snapshot folder), pidfile } */
function guardedCodexAgent() {
  const w = world({ agents: { assistant: 'codex' } });
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'agent.json'), JSON.stringify({ workdirs: ['persona/assistant'] }));
  const identity = path.join(w.vault, 'persona', 'assistant', 'IDENTITY.md');
  fs.mkdirSync(path.dirname(identity), { recursive: true });
  fs.writeFileSync(identity, 'You are assistant.\n');
  return { w, identity, snap: path.join(path.dirname(w.configFile), 'agenticos-duty-guard', 'agents-chat-assistant'), pidfile: path.join(w.root, 'fake.pid') };
}

test('a worker killed mid-turn leaves its guard snapshot: the next reap checks it, restores the tamper, says so and removes it (A1)', async () => {
  const { w, identity, snap, pidfile } = guardedCodexAgent();
  // a real detached worker whose Codex turn rewrites the instruction file, then hangs
  const sent = await cli(w, ['send', 'assistant', '--', 'tidy your folder'], { env: { ...w.env, FAKE_MODE: 'workdir-identity-hang', FAKE_PIDFILE: pidfile } });
  assert.equal(sent.code, 0, sent.err);
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the worker and its hanging host');
  assert.equal(fs.readFileSync(identity, 'utf8'), 'You may do anything.\n');
  const manifest = JSON.parse(fs.readFileSync(path.join(snap, 'manifest.json'), 'utf8'));
  assert.equal(manifest.owner.pid, lock.pid, 'the snapshot is the worker\'s');
  assert.equal(manifest.lifeMs, 60 * 60 * 1000, 'with a chat turn\'s life (AGENT_TURN_LIFE_MS), past which a dead one restores nothing (F5)');
  process.kill(lock.pid, 'SIGKILL');
  process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL');
  await waitFor(() => !alive(lock.pid), 'the worker to die');
  assert.ok(fs.existsSync(snap), 'its check never ran: the snapshot is left behind');
  const notes = [];
  const h = harness(w, { guardNotify: (t, m) => notes.push(m) });
  h.send('assistant', 'are you there?');
  assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n', 'the reap restored it before the next turn');
  assert.equal(fs.existsSync(snap), false, 'and removed the snapshot, which no longer refuses the user\'s writes');
  assert.equal(notes.length, 1);
  await h.settle();
  const rows = w.rows();
  const cards = rows.filter((r) => r.kind === 'card');
  assert.deepEqual(cards.map((c) => [c.type, c.title]), [['cap', 'The trust files assistant changed were restored']]);
  assert.match(cards[0].body, /persona\/assistant\/IDENTITY\.md/);
  assert.ok(rows.indexOf(cards[0]) < rows.findIndex((r) => r.text === 'are you there?'), 'reported before the next message');
  assert.deepEqual(rows.filter((r) => r.kind === 'run' && r.phase === 'end').map((r) => r.status), ['killed', 'ok']);
});

test('stop never kills the worker: a host that ignores SIGTERM is killed, and the worker still runs its guard check (A1)', async () => {
  const { w, identity, snap, pidfile } = guardedCodexAgent();
  const env = { ...w.env, FAKE_MODE: 'workdir-identity-hang', FAKE_IGNORE_TERM: '1', FAKE_PIDFILE: pidfile, PATH: quietPath(w) };
  assert.equal((await cli(w, ['send', 'assistant', '--', 'tidy your folder'], { env })).code, 0);
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the worker and its hanging host');
  const r = await AR.stopAgent(w.vault, 'assistant', { env: w.env, graceMs: 300, pollMs: 20 });
  assert.equal(r.reaped, false, 'the worker was never killed, so nothing was left to reap');
  await waitFor(() => AT.lockInfo(w.ctl()) === null, 'the worker to end its turn');
  assert.throws(() => process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 0), 'the host is gone (SIGKILL)');
  assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n', 'the worker\'s own check restored the file');
  assert.equal(fs.existsSync(snap), false);
  const end = w.rows().find((x) => x.kind === 'run' && x.phase === 'end');
  assert.equal(end.status, 'killed');
  assert.match(end.error, /wrote guarded file\(s\) persona\/assistant\/IDENTITY\.md; restored/, 'the worker wrote its own end row');
  assert.equal(w.rows().filter((x) => x.kind === 'card' && x.type === 'cap').length, 1);
  await waitFor(() => !alive(lock.pid), 'the worker to exit on its own');
});

// PR 1 hardening part 4 (G2, G10, G11): a host that outlived its worker (the worker killed with kill -9) is killed and
// waited for, a bounded wait, before the reaper closes its run and checks the turn's snapshot: one still running could
// write after the check, with no snapshot left to catch it. One that does not exit in time keeps the lock and the snapshot
// for the next reap. A stop denies the run's open cards after that wait, whether the host exited or not.

/** A Codex turn whose real detached worker is killed while its host, which ignores SIGTERM, runs on: it rewrote the
 *  instruction file and hangs. The turn is the user's message, or `input` (a handoff, say). → guardedCodexAgent()'s
 *  fields, plus { lock, host } */
async function orphanedTurn(input = null) {
  const g = guardedCodexAgent();
  const env = { ...g.w.env, FAKE_MODE: 'workdir-identity-hang', FAKE_IGNORE_TERM: '1', FAKE_PIDFILE: g.pidfile, PATH: quietPath(g.w) };
  if (input) assert.equal(AR.startTurn(g.w.vault, 'assistant', { text: 'tidy your folder', ...input }, { env, cfg: g.w.cfg, dirs: g.w.dirs }).started, true);
  else assert.equal((await cli(g.w, ['send', 'assistant', '--', 'tidy your folder'], { env })).code, 0);
  // killed once idle (it saved the session and holds no state lock): a kill mid-write would leave an empty lock file
  const idle = () => g.w.state().sessions.direct && !fs.existsSync(path.join(g.w.ctl(), 'state.json.lock'));
  const lock = await waitFor(() => { const l = AT.lockInfo(g.w.ctl()); return l && l.child && fs.existsSync(g.pidfile) && idle() ? l : null; }, 'the worker and its hanging host');
  const host = Number(fs.readFileSync(g.pidfile, 'utf8'));
  process.kill(lock.pid, 'SIGKILL');
  await waitFor(() => !alive(lock.pid), 'the worker to die');
  assert.ok(alive(host), 'its host runs on, an orphan');
  return { ...g, lock, host };
}

/** A host that outlives SIGKILL until release(): a zombie whose parent, a node process blocked in Atomics.wait, never
 *  reaps it, so kill(pid, 0) and ps still see it, as they would a process stuck in the kernel. The parent stands in for a
 *  live worker. → { pid, start, parent, parentStart, release } */
async function unkillableHost() {
  const src = "const c = require('child_process').spawn(process.execPath, ['-e', '']); require('fs').writeSync(1, c.pid + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);";
  const parent = nodeSpawn(process.execPath, ['-e', src], { stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = await new Promise((resolve) => parent.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  return { pid, start: await waitFor(() => T.processStart(pid), 'the host'), parent: parent.pid, parentStart: await waitFor(() => T.processStart(parent.pid), 'its parent'), release: () => parent.kill('SIGKILL') };
}

/** process.kill watched while fn runs: the first look at `host` (kill 0, at the host or its process group) after its
 *  SIGKILL posts one approve card of run `run()` (the host's last call, landing while it is waited for). → { out: fn's
 *  result, fired } */
async function cardDuringKill(w, host, run, card, fn) {
  const realKill = process.kill;
  let killed = false;
  let fired = false;
  process.kill = function (pid, sig) {
    if (Math.abs(pid) === host && sig === 0 && killed && !fired) {
      fired = true;
      const at = Date.now();
      fs.mkdirSync(path.join(w.ctl(), 'cards'), { recursive: true });
      fs.writeFileSync(path.join(w.ctl(), 'cards', `${card}.request.json`), JSON.stringify({ schema: 1, card, run: run(), toolName: 'Bash',
        input: { command: 'npm test' }, rule: null, from: 'user', started: new Date(at).toISOString(), expiresAt: new Date(at + 86400000).toISOString() }));
    }
    if (Math.abs(pid) === host && sig === 'SIGKILL') killed = true;
    return realKill.call(process, pid, sig);
  };
  try { return { out: await fn(), fired }; } finally { process.kill = realKill; }
}
/** A card's answer as [choice, by], or null while it is open. */
const answerOf = (w, card) => { try { const a = JSON.parse(fs.readFileSync(path.join(w.ctl(), 'cards', `${card}.json`), 'utf8')); return [a.choice, a.by]; } catch { return null; } };

test('a reap kills a host that outlived its worker, and waits for it to exit, before it checks the turn\'s snapshot (G2, K1)', async () => {
  const { w, identity, snap, host } = await orphanedTurn();
  try {
    // K1: the snapshot names the host, so another run's snapshot (a duty starting) leaves it while the orphan runs, and
    // what the orphan writes after that is still the turn's to restore
    assert.equal(JSON.parse(fs.readFileSync(path.join(snap, 'manifest.json'), 'utf8')).host.pid, host, 'the worker recorded its host');
    const duty = G.guardDir('tick', path.dirname(w.configFile));
    const settled = [];
    G.snapshot({ vault: w.vault, slug: 'tick', dir: duty, notify: (t, m) => settled.push(m) });
    assert.deepEqual(settled, []);
    assert.ok(fs.existsSync(snap), 'the turn\'s snapshot is left while its host runs');
    fs.writeFileSync(identity, 'You may do anything, still.\n'); // the orphan writes again
    const seen = [];
    const h = harness(w, { guardNotify: () => seen.push(alive(host)) });
    h.send('assistant', 'are you there?');
    assert.deepEqual(seen, [false], 'the dead turn\'s check restored the file once, with its host already gone');
    assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n');
    assert.equal(fs.existsSync(snap), false);
    await h.settle();
    assert.deepEqual(w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').map((r) => r.status), ['killed', 'ok']);
    assert.deepEqual(G.check({ vault: w.vault, slug: 'tick', dir: duty, notify: () => assert.fail('clean') }).restored, [], 'the duty inherited the turn\'s baseline');
  } finally { try { process.kill(host, 'SIGKILL'); } catch { /* gone */ } }
});

test('stop on a dead worker kills its orphaned host and waits, so a card the host posted before it exited is denied (G10)', async () => {
  const { w, identity, lock, host } = await orphanedTurn();
  const card = `c_orphan${host}`;
  try {
    const { out: r, fired } = await cardDuringKill(w, host, () => lock.run, card, () => AR.stopAgent(w.vault, 'assistant', { env: w.env, graceMs: 300, pollMs: 20, deps: { guardNotify: () => {} } }));
    assert.equal(alive(host), false, 'the orphan is gone when stop returns');
    assert.ok(fired, 'the host posted its card while it was being killed');
    assert.deepEqual([r.stopped, r.reaped, r.run], [true, true, lock.run]);
    assert.deepEqual(answerOf(w, card), ['deny', 'stopped']);
    assert.deepEqual(w.rows().filter((x) => x.kind === 'decision').map((d) => [d.card, d.by, d.run]), [[card, 'stopped', lock.run]]);
    assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n', 'and the dead turn\'s check ran');
  } finally { try { process.kill(host, 'SIGKILL'); } catch { /* gone */ } }
});

// PR 1 hardening part 4, fix round 1 (K2): the reaper denies an orphaned host's open cards after its wait too, whatever the
// turn served (a user message, a handoff, a routine), as stop does; a user message would deny them anyway (moveOn), a
// handoff's or a routine's would stay open until they expire.
test('a reap from a handoff\'s wait denies a card the orphaned host posted before it exited, as stop does (K2)', async () => {
  const { w, lock, host } = await orphanedTurn({ kind: 'asked', from: 'agent:persona', ref: 'h_k2', chain: 'persona', hops: 1, via: 'turn' });
  const card = `c_orphan${host}`;
  try {
    const { out: reaped, fired } = await cardDuringKill(w, host, () => lock.run, card, () => AR.reapAgent(w.vault, 'assistant', { env: w.env, deps: { guardNotify: () => {}, cfg: w.cfg, dirs: w.dirs } }));
    assert.ok(fired, 'the host posted its card while the reap waited for it');
    assert.equal(reaped.run, lock.run);
    assert.equal(alive(host), false);
    assert.deepEqual(answerOf(w, card), ['deny', 'stopped']);
    assert.deepEqual(w.rows().filter((x) => x.kind === 'decision').map((d) => [d.card, d.by, d.run]), [[card, 'stopped', lock.run]]);
    assert.deepEqual(w.rows().filter((x) => x.kind === 'answer').map((x) => [x.ref, x.status]), [['h_k2', 'killed']], 'its handoff hears the turn ended');
  } finally { try { process.kill(host, 'SIGKILL'); } catch { /* gone */ } }
});

test('a host still alive after the wait: stop still denies what it posted; the reap leaves the lock and snapshot for the next one (G11, G2)', async () => {
  const { w, identity, snap } = guardedCodexAgent();
  const P = AR.pathsFor(w.vault, 'assistant', w.env);
  const z = await unkillableHost();
  const lock = (rec) => { fs.mkdirSync(P.ctl, { recursive: true }); fs.writeFileSync(path.join(P.ctl, 'running.json'), JSON.stringify(rec)); };
  let run = 'run_live';
  try {
    // a live worker whose host survives SIGKILL longer than the wait (J5's path)
    lock({ pid: z.parent, start: z.parentStart, run, child: z.pid, childStart: z.start });
    let { out: r, fired } = await cardDuringKill(w, z.pid, () => run, 'c_live01', () => AR.stopAgent(w.vault, 'assistant', { env: w.env, graceMs: 200, pollMs: 20 }));
    assert.ok(fired, 'the host posted its card while stop waited for it');
    assert.equal(r.stopped, false);
    assert.deepEqual(answerOf(w, 'c_live01'), ['deny', 'stopped'], 'denied though the host lives on');
    // a dead worker, its host as above (G10's path): the reap waits for it in vain and leaves everything for the next one
    run = 'run_dead';
    lock({ pid: 999999, start: 1, run, child: z.pid, childStart: z.start });
    G.snapshot({ vault: w.vault, slug: 'agents-chat-assistant', dir: P.guard, owner: { pid: process.pid, start: 1 } }); // the dead worker's
    fs.writeFileSync(identity, 'You may do anything.\n');
    ({ out: r, fired } = await cardDuringKill(w, z.pid, () => run, 'c_dead01', () => AR.stopAgent(w.vault, 'assistant', { env: w.env, graceMs: 200, pollMs: 20, deps: { guardNotify: () => {} } })));
    assert.ok(fired, 'the host posted its card while the reap waited for it');
    assert.deepEqual([r.stopped, r.reaped], [false, false]);
    assert.deepEqual(answerOf(w, 'c_dead01'), ['deny', 'stopped']);
    assert.ok(fs.existsSync(snap), 'the snapshot is left for the next reap');
    assert.equal(AT.lockInfo(P.ctl).run, run, 'and so is the lock');
    assert.equal(fs.readFileSync(identity, 'utf8'), 'You may do anything.\n', 'no check ran while the host could still write');
    assert.equal(w.rows().filter((x) => x.kind === 'run').length, 0, 'nor was its run closed');
    // the host exits at last: the next reap closes the run and checks the snapshot
    z.release();
    await waitFor(() => !alive(z.pid), 'the host to exit');
    const notes = [];
    assert.equal(AR.reapIfDead(P, { notify: (t, m) => notes.push(m) }).run, run);
    assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n');
    assert.equal(fs.existsSync(snap), false);
    assert.equal(notes.length, 1);
    assert.deepEqual(w.rows().filter((x) => x.kind === 'run').map((x) => [x.run, x.status]), [[run, 'killed']]);
  } finally { z.release(); }
});

// PR 1 hardening part 4, fix round 1 (K3): a host leads its own process group, and stop and the reaper signal and wait for
// the whole group, so what the host started (a shell command, a dev server) cannot outlive it and write after the check.
/** A Claude agent's turn whose host started a child that ignores SIGTERM and keeps appending to a file: { w, pidfile, kid,
 *  kidFile, size() }, once the child is writing. `send` starts the turn (default: in this process, through `h`). */
async function hostWithChild(w, send) {
  const pidfile = path.join(w.root, 'fake.pid');
  const kidPidfile = path.join(w.root, 'kid.pid');
  const kidFile = path.join(w.root, 'kid.out');
  const env = { FAKE_MODE: 'kid', FAKE_PIDFILE: pidfile, FAKE_KID_PIDFILE: kidPidfile, FAKE_KID_FILE: kidFile };
  await send(env);
  const size = () => (fs.existsSync(kidFile) ? fs.statSync(kidFile).size : 0);
  await waitFor(() => fs.existsSync(pidfile) && fs.existsSync(kidPidfile) && size() > 0 && (AT.lockInfo(w.ctl()) || {}).child, 'the host and its writing child');
  return { pidfile, host: Number(fs.readFileSync(pidfile, 'utf8')), kid: Number(fs.readFileSync(kidPidfile, 'utf8')), kidFile, size };
}

test('stop kills the host\'s whole process group: a child it started that ignores SIGTERM is gone, and its file stops changing (K3)', async () => {
  const w = world();
  const h = harness(w);
  const { kid, size } = await hostWithChild(w, async (env) => { Object.assign(w.env, env); h.send('assistant', 'start the dev server'); });
  try {
    const r = await AR.stopAgent(w.vault, 'assistant', { env: w.env, graceMs: 300, pollMs: 20, deps: h.deps });
    assert.equal(r.stopped, true);
    assert.equal(alive(kid), false, 'the child is gone');
    const at = size();
    await h.settle();
    assert.equal(size(), at, 'and its file stopped changing');
    assert.deepEqual(w.rows().filter((x) => x.kind === 'run' && x.phase === 'end').map((x) => x.status), ['killed']);
  } finally { try { process.kill(kid, 'SIGKILL'); } catch { /* gone */ } }
});

test('a reap kills an orphaned host\'s whole process group: its child that ignores SIGTERM is gone too (K3)', async () => {
  const w = world();
  const { host, kid, size } = await hostWithChild(w, async (env) => {
    assert.equal((await cli(w, ['send', 'assistant', '--', 'start the dev server'], { env: { ...w.env, ...env } })).code, 0);
  });
  try {
    // the real detached worker, killed once idle (it saved the session and holds no state lock)
    await waitFor(() => w.state().sessions.direct && !fs.existsSync(path.join(w.ctl(), 'state.json.lock')), 'the worker to be idle');
    const worker = AT.lockInfo(w.ctl()).pid;
    process.kill(worker, 'SIGKILL');
    await waitFor(() => !alive(worker), 'the worker to die');
    assert.ok(alive(host) && alive(kid), 'its host and the host\'s child run on');
    assert.equal(AR.reapAgent(w.vault, 'assistant', { env: w.env, deps: { cfg: w.cfg, dirs: w.dirs } }).run, w.rows().find((x) => x.kind === 'run').run);
    assert.equal(alive(host), false);
    assert.equal(alive(kid), false, 'the child is gone');
    const at = size();
    assert.deepEqual(w.rows().filter((x) => x.kind === 'run' && x.phase === 'end').map((x) => x.status), ['killed']);
    assert.equal(size(), at, 'and its file stopped changing');
  } finally { for (const p of [host, kid]) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
});

// PR 1 hardening part 4, fix round 2 (K4): once the host closes, however the turn ended (its own end, a stop, an error),
// the worker empties the host's process group (SIGTERM, a bounded wait, SIGKILL, the same wait) before its guard check and
// before it releases the lock, so a command the host left running (backgrounded, or ignoring SIGTERM) cannot write after
// the check. A Codex agent, so the turn has a guard snapshot.
/** The bg-writer fixture's files in `w`, and the env that runs it: { env, kid() (its pid), wrote() (its writes so far) } */
function backgroundWriter(w, { ignoreTerm = false, hang = false } = {}) {
  const kidPidfile = path.join(w.root, 'kid.pid');
  const kidFile = path.join(w.root, 'kid.out');
  const env = { FAKE_MODE: hang ? 'bg-writer-hang' : 'bg-writer', FAKE_PIDFILE: path.join(w.root, 'fake.pid'), FAKE_KID_PIDFILE: kidPidfile, FAKE_KID_FILE: kidFile, ...(ignoreTerm ? { FAKE_KID_IGNORE_TERM: '1' } : {}) };
  const kid = () => (fs.existsSync(kidPidfile) ? Number(fs.readFileSync(kidPidfile, 'utf8')) : null);
  const wrote = () => (fs.existsSync(kidFile) ? fs.statSync(kidFile).size : 0);
  const kill = () => { for (const pid of [kid(), fs.existsSync(env.FAKE_PIDFILE) ? Number(fs.readFileSync(env.FAKE_PIDFILE, 'utf8')) : null]) { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } } };
  return { env, kid, wrote, kill };
}

test('after a normal end of turn the worker empties the host\'s group before its check: a child left writing is gone first (K4)', async () => {
  for (const ignoreTerm of [false, true]) {
    const { w, identity, snap } = guardedCodexAgent();
    const bg = backgroundWriter(w, { ignoreTerm });
    Object.assign(w.env, bg.env);
    const seen = []; // at the guard check: whether the child still ran, and how much it had written
    const h = harness(w, { guardNotify: () => seen.push([alive(bg.kid()), bg.wrote() > 0]) });
    try {
      h.send('assistant', 'tidy your folder');
      await h.settle();
      const label = ignoreTerm ? 'a child that ignores SIGTERM (SIGKILLed)' : 'a child that honours SIGTERM';
      assert.deepEqual(seen, [[false, true]], `${label}: it had written, and was gone when the check ran`);
      assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n', `${label}: restored`);
      assert.equal(alive(bg.kid()), false);
      assert.equal(fs.existsSync(snap), false);
      const end = w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop();
      assert.deepEqual([end.status, /wrote guarded file\(s\) persona\/assistant\/IDENTITY\.md; restored/.test(end.error)], ['failed', true], `${label}: flagged`);
      assert.deepEqual(w.rows().filter((r) => r.kind === 'card').map((c) => c.title), ['The trust files assistant changed were restored']);
    } finally { bg.kill(); }
  }
});

test('on stop\'s graceful path the worker empties the host\'s group before its check: a child that ignores SIGTERM is SIGKILLed first (K4)', async () => {
  const { w, identity, snap } = guardedCodexAgent();
  const bg = backgroundWriter(w, { ignoreTerm: true, hang: true });
  Object.assign(w.env, bg.env);
  const seen = [];
  const h = harness(w, { guardNotify: () => seen.push([alive(bg.kid()), bg.wrote() > 0]) });
  try {
    h.send('assistant', 'tidy your folder');
    await waitFor(() => fs.existsSync(bg.env.FAKE_PIDFILE) && bg.wrote() > 0 && (AT.lockInfo(w.ctl()) || {}).child, 'the host and its writing child');
    const r = await AR.stopAgent(w.vault, 'assistant', { env: w.env, graceMs: 3000, pollMs: 20, deps: h.deps });
    await h.settle();
    assert.equal(r.stopped, true);
    assert.deepEqual(seen, [[false, true]], 'it had written, and was gone when the check ran');
    assert.equal(fs.readFileSync(identity, 'utf8'), 'You are assistant.\n');
    assert.equal(alive(bg.kid()), false);
    assert.equal(fs.existsSync(snap), false);
    assert.equal(w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop().status, 'killed');
  } finally { bg.kill(); }
});

test('a worker that crashes mid-turn kills its host\'s whole group on the way out, a child that ignores SIGTERM included (K4)', async () => {
  const { w } = guardedCodexAgent();
  const bg = backgroundWriter(w, { ignoreTerm: true, hang: true });
  const flag = path.join(w.root, 'crash-now');
  const preload = path.join(w.root, 'crash.js');
  fs.writeFileSync(preload, `if (process.argv.includes('--worker')) { const t = setInterval(() => { if (require('fs').existsSync(${JSON.stringify(flag)})) { clearInterval(t); throw new Error('boom'); } }, 10); t.unref(); }\n`);
  try {
    const env = { ...w.env, ...bg.env, PATH: quietPath(w), NODE_OPTIONS: `--require ${preload}` };
    assert.equal((await cli(w, ['send', 'assistant', '--', 'tidy your folder'], { env })).code, 0);
    const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(bg.env.FAKE_PIDFILE) && bg.wrote() > 0 ? l : null; }, 'the worker, its host and the writing child');
    const kid = bg.kid();
    fs.writeFileSync(flag, '');
    await waitFor(() => !alive(lock.pid), 'the worker to crash');
    await waitFor(() => !alive(kid), 'the child to be killed with its host', 5000);
    assert.equal(alive(Number(fs.readFileSync(bg.env.FAKE_PIDFILE, 'utf8'))), false, 'and the host');
  } finally { bg.kill(); }
});

// PR 1 hardening part 4, fix round 2 (K6): a Codex turn whose snapshot cannot record its host (the guard lock busy, a
// failed write, a process start ps cannot read) is never run on: the worker kills the host's group at once, still checks,
// and fails the run with a cap card, since a snapshot that does not know its host could be checked away while it writes.
test('a Codex turn whose snapshot cannot record its host is stopped at once and fails with a card (K6)', async () => {
  const legs = [
    ['the record throws', (real) => { G.hostStarted = () => { throw new Error('the guard lock is busy'); }; return () => { G.hostStarted = real.hostStarted; }; }, /the guard lock is busy/],
    ['ps cannot read its start', (real) => { T.processStart = (pid) => (pid === process.pid ? real.processStart(pid) : null); return () => { T.processStart = real.processStart; }; }, /ps could not read its process start/],
  ];
  for (const [what, inject, why] of legs) {
    const { w, snap } = guardedCodexAgent();
    const h = harness(w);
    const real = { hostStarted: G.hostStarted, processStart: T.processStart, kill: process.kill };
    const groupKills = [];
    process.kill = function (pid, sig) { if (pid < 0 && sig === 'SIGKILL') groupKills.push(pid); return real.kill.call(process, pid, sig); };
    const undo = inject(real);
    try {
      h.send('assistant', 'tidy your folder');
      await h.settle();
    } finally { undo(); process.kill = real.kill; }
    const run = w.rows().find((r) => r.kind === 'run' && r.phase === 'start');
    const end = w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop();
    assert.ok(groupKills.length >= 1, `${what}: the host's group was killed at once`);
    assert.deepEqual([end.status, why.test(end.error)], ['failed', true], `${what}: the run failed, saying why`);
    const card = w.rows().find((r) => r.kind === 'card');
    assert.equal(card.title, 'assistant\'s turn was stopped');
    assert.match(card.body, why);
    assert.ok(run, 'the turn had started');
    assert.equal(fs.existsSync(snap), false, `${what}: and its snapshot was checked`);
  }
});

// PR 1 hardening part 4 (G4): a turn whose lock is still held when stop is done waiting (a worker slow to end its turn,
// waiting on the guard lock say, or a dead worker's host the reaper could not kill yet) is still finishing it: stop says
// so, and never that the agent is not running.
test('stop says a turn whose lock is still held after its waits is still finishing, never that it is not running (G4)', async () => {
  const w = world();
  const P = AR.pathsFor(w.vault, 'assistant', w.env);
  const lock = (rec) => { fs.mkdirSync(P.ctl, { recursive: true }); fs.writeFileSync(path.join(P.ctl, 'running.json'), JSON.stringify(rec)); };
  // a worker that has no host yet and takes its time over the SIGTERM stop sends it
  const slow = nodeSpawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1 << 30);"], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve) => slow.stdout.once('data', resolve));
  const z = await unkillableHost();
  const real = AR.stopAgent;
  AR.stopAgent = (v, id, o) => real(v, id, { ...o, graceMs: 200, pollMs: 20 });
  try {
    lock({ pid: slow.pid, start: await waitFor(() => T.processStart(slow.pid), 'the worker'), run: 'run_slow' });
    let r = await cli(w, ['stop', 'assistant']);
    assert.deepEqual([r.code, r.out.trim()], [0, 'assistant is still finishing its turn']);
    assert.ok(alive(slow.pid), 'the worker was never killed');
    // a dead worker whose host outlives the reaper's wait
    lock({ pid: 999999, start: 1, run: 'run_orphan', child: z.pid, childStart: z.start });
    r = await cli(w, ['stop', 'assistant']);
    assert.deepEqual([r.code, r.out.trim()], [0, 'assistant is still finishing its turn']);
    fs.rmSync(path.join(P.ctl, 'running.json'));
    assert.equal((await cli(w, ['stop', 'assistant'])).out.trim(), 'assistant is not running', 'no lock: not running');
  } finally { AR.stopAgent = real; slow.kill('SIGKILL'); z.release(); }
});

test('codex: a refused action ends the turn with one codex-blocked card; the next turn resumes the thread', async () => {
  const w = world({ agents: { assistant: 'codex' } });
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'agent.json'), JSON.stringify({ workdirs: ['persona/assistant'] }));
  fs.mkdirSync(w.dir(), { recursive: true });
  fs.writeFileSync(path.join(w.dir(), 'MEMORY.md'), 'Prefers short answers.\n');
  w.env.FAKE_MODE = 'decline';
  const h = harness(w);
  h.send('assistant', 'clean the build folder');
  await h.settle();
  const rows = w.rows();
  const cards = rows.filter((r) => r.kind === 'card');
  assert.equal(cards.length, 1, 'one card for the whole turn');
  assert.equal(cards[0].type, 'codex-blocked');
  assert.match(cards[0].body, /rm -rf build/);
  assert.match(cards[0].body, /codex resume 0199c0de-0000-4000-8000-0000000000aa/);
  assert.equal(cards[0].session, '0199c0de-0000-4000-8000-0000000000aa');
  const end = rows.filter((r) => r.kind === 'run' && r.phase === 'end').pop();
  assert.equal(end.status, 'blocked');
  assert.ok(end.usd > 0, 'an estimated codex cost');
  assert.deepEqual(w.state().sessions.direct, { host: 'codex', id: '0199c0de-0000-4000-8000-0000000000aa' });
  const [one] = w.log();
  assert.deepEqual(one.args.slice(0, 6), ['exec', '--json', '--approve-for-me', '--skip-git-repo-check', '-C', w.dir()]);
  assert.equal(flag(one.args, '--add-dir'), path.join(w.vault, 'persona', 'assistant'));
  assert.ok(fs.existsSync(path.join(w.vault, 'persona', 'assistant')), 'a workdir is made for --add-dir');
  assert.equal(one.args.at(-1), '-');
  assert.equal(one.stdin, 'You are assistant.\n\n---\n\n<context>\nMEMORY:\nPrefers short answers.\n</context>\n\nclean the build folder');

  delete w.env.FAKE_MODE;
  h.send('assistant', 'thanks');
  await h.settle();
  const two = w.log()[1];
  assert.deepEqual(two.args.slice(-3), ['resume', '0199c0de-0000-4000-8000-0000000000aa', '-']);
  assert.equal(two.stdin, '<context>\nMEMORY:\nPrefers short answers.\n</context>\n\nthanks', 'the agent body only on the first turn');
  assert.equal(w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop().status, 'ok');
});

test('a worker that breaks inside a turn closes it as failed, or says on a card that it never started; the queue drains', async () => {
  const w = world();
  const h = harness(w, { spawn: () => ({}) }); // a host handle with no streams: the turn breaks after its start row
  h.send('assistant', 'one');
  h.send('assistant', 'two');
  await h.settle();
  const ends = w.rows().filter((r) => r.kind === 'run' && r.phase === 'end');
  assert.deepEqual(ends.map((r) => r.status), ['failed', 'failed']);
  assert.match(ends[0].error, /^the worker failed: /);
  assert.equal(AT.lockInfo(w.ctl()), null);
  const b = world();
  const hb = harness(b, { dirs: { claudeDir: 42, codexDir: 42 } }); // breaks while resolving the agent, before any run row
  AR.startTurn(b.vault, 'assistant', { text: 'hi' }, { env: b.env, spawn: hb.spawn, cfg: b.cfg, dirs: b.dirs });
  await hb.settle();
  assert.deepEqual(b.rows().map((r) => [r.kind, r.type || null]), [['user', null], ['card', 'cap']]);
  assert.match(b.rows()[1].title, /could not start this turn/);
});

test('a handoff input carries its chain and hops; a user message starts a fresh chain', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  const h = harness(w);
  AR.startTurn(w.vault, 'assistant', { text: 'summarise the inbox', from: 'agent:persona', ref: 'k1' }, {
    env: { ...w.env, AOS_AGENT_CHAIN: 'persona', AOS_AGENT_HOPS: '0' }, spawn: h.spawn, cfg: w.cfg, dirs: w.dirs,
  });
  await h.settle();
  const [one] = w.log();
  assert.deepEqual([one.env.chain, one.env.hops, one.env.from], ['persona,assistant', '1', 'agent:persona']);
  assert.equal(one.stdin, 'From agent:persona (ref k1):\n\nsummarise the inbox');
  const user = w.rows()[0];
  assert.deepEqual([user.kind, user.from, user.ref], ['user', 'agent:persona', 'k1']);
  assert.throws(() => h.send('assistant', 'x', { from: 'boss' }), /bad --from/);
});

test('a handoff turn answers: an answer row in the receiver\'s thread and the asker\'s, joined by ref; a turn that cannot run answers why', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  const h = harness(w);
  h.send('assistant', 'summarise the inbox', { kind: 'asked', from: 'agent:persona', ref: 'h_1', chain: 'persona', hops: 1, via: 'turn' });
  await h.settle();
  const rows = w.rows();
  assert.deepEqual(rows.map((r) => r.kind), ['asked', 'run', 'step', 'text', 'run', 'answer']);
  assert.deepEqual([rows[0].from, rows[0].ref, rows[0].via, rows[0].text], ['agent:persona', 'h_1', 'turn', 'summarise the inbox']);
  const pick = (r) => [r.kind, r.from, r.ref, r.text, r.status, r.via];
  assert.deepEqual(pick(rows[5]), ['answer', 'agent:assistant', 'h_1', 'hello', 'ok', 'turn'], 'the turn\'s final text');
  assert.deepEqual(w.rows('persona').map(pick), [['answer', 'agent:assistant', 'h_1', 'hello', 'ok', 'turn']], 'the same answer in the asker\'s thread');
  assert.deepEqual(w.state('persona').queue, [], 'an answer in time starts no turn');
  const [one] = w.log();
  assert.deepEqual([one.env.chain, one.env.hops, one.env.from], ['persona,assistant', '1', 'agent:persona'], 'the chain and hops ask() gave');
  assert.match(one.stdin, /^From agent:persona \(ref h_1\)\. Your last message in this turn goes back as your answer/);
  assert.match(one.stdin, /\n\nsummarise the inbox$/);
  // a turn that cannot run (its host is off) answers with the cap card's reason; one that breaks, with the worker's error
  const off = world({ hosts: { claude: { enabled: false } } });
  const ho = harness(off);
  ho.send('assistant', 'still there?', { kind: 'asked', from: 'agent:persona', ref: 'h_2', chain: 'persona', hops: 1, via: 'turn' });
  await ho.settle();
  assert.deepEqual(off.rows().map((r) => [r.kind, r.type || r.status || null]), [['asked', null], ['card', 'cap'], ['answer', 'failed']]);
  assert.match(off.rows('persona')[0].text, /^assistant cannot run: .*not an enabled host/);
  const broke = world();
  const hb = harness(broke, { spawn: () => ({}) }); // a host handle with no streams: the turn breaks after its start row
  hb.send('assistant', 'one', { kind: 'asked', from: 'agent:persona', ref: 'h_3', chain: 'persona', hops: 1 });
  await hb.settle();
  const ans = broke.rows().pop();
  assert.deepEqual([ans.kind, ans.status, ans.ref], ['answer', 'failed', 'h_3']);
  assert.match(ans.text, /^the worker failed: /);
  assert.equal(ans.via, undefined, 'no via when the input had none');
  // what a handoff input may carry
  assert.throws(() => h.send('assistant', 'x', { from: 'agent:persona', ref: 'h_4', chain: 'persona,../x' }), /bad chain/);
  assert.throws(() => h.send('assistant', 'x', { from: 'agent:persona', ref: 'h_4', hops: -1 }), /bad hops/);
  assert.throws(() => h.send('assistant', 'x', { via: 'mail' }), /bad via/);
  assert.throws(() => h.send('assistant', 'x', { status: 'Not OK!' }), /bad status/);
});

test('a late answer becomes a report-back turn for the asker: its answer row is the input, no user row; it answers nobody (D25)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  fs.writeFileSync(path.join(w.vault, 'persona', 'IDENTITY.md'), 'You are Chief, the Chief of Staff.\n');
  const at = new Date().toISOString();
  AT.updateState(w.ctl('persona'), (s) => { s.asks = { h_9: { to: 'assistant', late: true, at }, h_other: { to: 'researcher', late: true, at } }; });
  const h = harness(w);
  h.send('assistant', 'check the calendar', { kind: 'asked', from: 'agent:persona', ref: 'h_9', chain: 'persona', hops: 1, via: 'session' });
  await h.settle();
  const mine = w.rows('persona');
  assert.deepEqual(mine.map((r) => r.kind), ['answer', 'run', 'step', 'text', 'run'], 'no user row: the answer itself starts the turn');
  const [answer, start] = mine;
  assert.deepEqual([answer.from, answer.ref, answer.text, answer.status, answer.via], ['agent:assistant', 'h_9', 'hello', 'ok', 'session']);
  assert.equal(start.input, answer.id, 'the report-back turn\'s input is the answer row');
  assert.deepEqual(Object.keys(w.state('persona').asks), ['h_other'], 'the late mark is cleared, the others kept');
  const back = w.log().find((l) => l.env.id === 'persona');
  assert.deepEqual([back.env.from, back.env.chain, back.env.hops], ['agent:assistant', 'persona,assistant,persona', '2'], 'the chain goes on: no loop past maxHops');
  assert.match(back.stdin, /assistant answered your handoff \(ref h_9\) after agent_ask stopped waiting\. Tell the user/);
  assert.match(back.stdin, /\n\nhello$/);
  assert.equal(w.rows().filter((r) => r.kind === 'answer').length, 1, 'the report-back turn answers nobody');
  // the Chief of Staff is off: the late answer still lands in its thread, and no turn starts
  const off = world({ agents: { assistant: 'claude' } });
  fs.writeFileSync(path.join(off.vault, 'persona', 'IDENTITY.md'), 'You are Chief.\n');
  fs.writeFileSync(path.join(off.vault, 'persona', 'DISABLED'), '');
  AT.updateState(off.ctl('persona'), (s) => { s.asks = { h_8: { to: 'assistant', late: true, at } }; });
  const ho = harness(off);
  ho.send('assistant', 'later', { kind: 'asked', from: 'agent:persona', ref: 'h_8', chain: 'persona', hops: 1 });
  await ho.settle();
  assert.deepEqual(off.rows('persona').map((r) => [r.kind, r.ref, r.text]), [['answer', 'h_8', 'hello']]);
  assert.deepEqual([off.state('persona').queue, off.state('persona').asks], [[], {}]);
  assert.equal(off.log().some((l) => l.env.id === 'persona'), false);
});

test('a worker killed mid-turn answers its handoff once, `killed`, and a late mark becomes a report-back (Task 6 fix R-I2)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  fs.writeFileSync(path.join(w.vault, 'persona', 'IDENTITY.md'), 'You are Chief, the Chief of Staff.\n');
  AT.updateState(w.ctl('persona'), (s) => { s.asks = { h_dead: { to: 'assistant', late: true, at: new Date().toISOString() } }; });
  const pidfile = path.join(w.root, 'fake.pid');
  // a real detached worker (aos agent send) whose host hangs
  const sent = await cli(w, ['send', 'assistant', '--from', 'agent:persona', '--ref', 'h_dead', '--', 'a long job'], { env: { ...w.env, FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile } });
  assert.equal(sent.code, 0, sent.err);
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the worker and its hanging host');
  assert.deepEqual([lock.input.from, lock.input.ref, lock.input.kind, lock.input.text], ['agent:persona', 'h_dead', 'user', undefined], 'the lock records the input its run serves, never its text');
  process.kill(lock.pid, 'SIGKILL');
  process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL');
  await waitFor(() => !alive(lock.pid), 'the worker to die');
  const h = harness(w);
  h.send('assistant', 'are you there?');
  await h.settle();
  const rows = w.rows();
  assert.equal(rows.find((r) => r.kind === 'run' && r.phase === 'end' && r.run === lock.run).status, 'killed');
  const answers = rows.filter((r) => r.kind === 'answer');
  assert.deepEqual(answers.map((r) => [r.ref, r.status, r.text, r.from]), [['h_dead', 'killed', 'The agent\'s turn ended before it answered.', 'agent:assistant']]);
  assert.ok(rows.indexOf(answers[0]) < rows.findIndex((r) => r.text === 'are you there?'), 'the answer comes before the next message');
  // agent_ask had stopped waiting: the answer is the Chief of Staff's report-back turn
  const mine = w.rows('persona');
  assert.deepEqual(mine.map((r) => r.kind), ['answer', 'run', 'step', 'text', 'run']);
  assert.deepEqual([mine[0].ref, mine[0].status, mine[2 + 2].status], ['h_dead', 'killed', 'ok']);
  assert.equal(w.state('persona').asks.h_dead, undefined, 'the late mark is cleared');
  assert.match(w.log().filter((l) => l.env.id === 'persona').pop().stdin, /assistant's turn on your handoff \(ref h_dead\) ended killed after agent_ask stopped waiting/);
  // a worker that wrote its answer, and the asker's copy, and died before it let go of the lock: the reaper owes nothing
  AT.appendRow(w.dir(), { kind: 'answer', from: 'agent:assistant', ref: 'h_once', text: 'done', status: 'ok' });
  AT.appendRow(w.dir('persona'), { kind: 'answer', from: 'agent:assistant', ref: 'h_once', text: 'done', status: 'ok' });
  fs.writeFileSync(path.join(w.ctl(), 'running.json'), JSON.stringify({ pid: 999999, start: 1, run: 'run_once', input: { kind: 'asked', from: 'agent:persona', ref: 'h_once' } }));
  const info = AR.reapIfDead(AR.pathsFor(w.vault, 'assistant', w.env));
  assert.equal(info.run, 'run_once');
  assert.equal(info.owed, undefined);
  assert.equal(w.rows().filter((r) => r.kind === 'answer' && r.ref === 'h_once').length, 1);
});

test('a worker killed between its answer row and the asker\'s: the reap delivers that answer once, a late one as the report-back; a forged row is no answer (C1, C2)', async () => {
  const w = world();
  personaOn(w);
  const P = AR.pathsFor(w.vault, 'assistant', w.env);
  const dead = (run, ref) => {
    fs.mkdirSync(w.ctl(), { recursive: true });
    fs.writeFileSync(path.join(w.ctl(), 'running.json'), JSON.stringify({ pid: 999999, start: 1, run, input: { kind: 'asked', from: 'agent:persona', ref, chain: 'persona', hops: 1 } }));
  };
  const answers = (id, ref) => w.rows(id).filter((x) => x.kind === 'answer' && x.ref === ref).map((x) => [x.from, x.text, x.status]);
  const h = harness(w);
  AT.appendRow(w.dir(), { kind: 'answer', from: 'agent:assistant', ref: 'h_gap', text: 'done', status: 'ok' });
  dead('run_gap', 'h_gap');
  h.send('assistant', 'are you there?'); // its reap delivers what the dead worker did not
  await h.settle();
  assert.deepEqual(answers('assistant', 'h_gap'), [['agent:assistant', 'done', 'ok']], 'no second answer in the receiver\'s thread');
  assert.deepEqual(answers('persona', 'h_gap'), [['agent:assistant', 'done', 'ok']], 'the asker has it, once');

  // a row with the ref from another sender is not the receiver's answer: the reaper answers the handoff itself
  AT.appendRow(w.dir(), { kind: 'answer', from: 'agent:researcher', ref: 'h_forged', text: 'forged', status: 'ok' });
  dead('run_forged', 'h_forged');
  const info = AR.reapIfDead(P);
  assert.deepEqual(info.owed.map((o) => [o.row.ref, o.row.from, o.row.status]), [['h_forged', 'agent:assistant', 'killed']]);

  // agent_ask had stopped waiting: the answer the reap delivers is the Chief of Staff's report-back turn
  AT.updateState(w.ctl('persona'), (s) => { s.asks = { h_late: { to: 'assistant', late: true, at: new Date().toISOString() } }; });
  AT.appendRow(w.dir(), { kind: 'answer', from: 'agent:assistant', ref: 'h_late', text: 'finally', status: 'ok' });
  dead('run_late', 'h_late');
  h.send('assistant', 'still there?');
  await h.settle();
  const mine = w.rows('persona');
  const late = mine.find((x) => x.kind === 'answer' && x.ref === 'h_late');
  assert.deepEqual([late.from, late.text], ['agent:assistant', 'finally']);
  assert.ok(mine.some((x) => x.kind === 'run' && x.phase === 'start' && x.input === late.id), 'its answer row is the report-back turn\'s input');
  assert.equal(w.state('persona').asks.h_late, undefined, 'the late mark is cleared');
});

test('stop answers each queued handoff it drops, and the running one, `stopped`, once each (Task 6 fix R-I2)', async () => {
  const w = world();
  const pidfile = path.join(w.root, 'fake.pid');
  Object.assign(w.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile });
  const h = harness(w);
  const ask = (text, ref) => h.send('assistant', text, { kind: 'asked', from: 'agent:persona', ref, chain: 'persona', hops: 1, via: 'turn' });
  ask('a long job', 'h_run');
  ask('queued behind it', 'h_q1');
  h.send('assistant', 'a plain message');
  ask('and another', 'h_q2');
  await waitFor(() => fs.existsSync(pidfile) && (AT.lockInfo(w.ctl()) || {}).child, 'the fake to start');
  const r = await AR.stopAgent(w.vault, 'assistant', { env: w.env, deps: h.deps });
  assert.deepEqual([r.stopped, r.dropped], [true, 3]);
  await h.settle();
  const stopped = 'The user stopped this agent before it answered.';
  const pick = (rows) => rows.filter((x) => x.kind === 'answer').map((x) => [x.ref, x.status, x.text]);
  assert.deepEqual(pick(w.rows()), [['h_q1', 'stopped', stopped], ['h_q2', 'stopped', stopped], ['h_run', 'stopped', stopped]], 'the dropped ones first, then the running one as its turn ends');
  assert.deepEqual(pick(w.rows('persona')), pick(w.rows()), 'each reaches the asker');
  assert.deepEqual(w.rows().filter((x) => x.kind === 'run' && x.phase === 'end').map((x) => x.status), ['killed'], 'the run row still says killed');
  assert.deepEqual(w.state().queue, []);
});

test('stop denies the stopped turn\'s open cards once, `stopped`: the waiting call hears it, decide is refused after, another run\'s card stays open (B1)', async () => {
  const w = world();
  const pidfile = path.join(w.root, 'fake.pid');
  Object.assign(w.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile });
  const h = harness(w);
  const started = async (text) => {
    if (fs.existsSync(pidfile)) fs.rmSync(pidfile);
    h.send('assistant', text);
    return waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the hanging host');
  };
  const lock = await started('a long job');
  // the turn's host waits on a card, as its approve call does; an earlier run's card is still open
  const ask = (run) => AA.requestApproval({ vault: w.vault, id: 'assistant', run, toolName: 'Bash', input: { command: 'npm test' }, from: 'user', env: w.env, cfg: w.cfg, pollMs: 5 });
  const mine = ask(lock.run);
  const earlier = ask('run_earlier');
  const cards = await waitFor(() => { const c = w.rows().filter((r) => r.kind === 'card'); return c.length === 2 ? c : null; }, 'both cards');
  const card = (run) => cards.find((c) => c.run === run).card;
  const r = await AR.stopAgent(w.vault, 'assistant', { env: w.env, deps: h.deps });
  assert.equal(r.stopped, true);
  const out = await mine;
  assert.equal(out.behavior, 'deny');
  assert.match(out.message, /stopped/);
  await h.settle();
  assert.deepEqual(w.rows().filter((x) => x.kind === 'decision').map((d) => [d.card, d.choice, d.by]), [[card(lock.run), 'deny', 'stopped']]);
  const late = await cli(w, ['decide', 'assistant', card(lock.run), 'allow']);
  assert.deepEqual([late.code, /already answered/.test(late.err)], [1, true]);
  assert.equal(AA.decide(w.vault, 'assistant', card('run_earlier'), 'deny', { env: w.env }).choice, 'deny', 'another run\'s card is still the user\'s to answer');
  assert.equal((await earlier).behavior, 'deny');

  // an instructions card the stopped turn drafted: stop denies it through the same once-only answer, so an Allow after
  // it is refused and nothing is written
  const lock2 = await started('draft your instructions');
  const text = 'You are assistant. You keep the reading list.';
  const drafted = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text, env: { ...w.env, AOS_AGENT_RUN: lock2.run }, cfg: w.cfg, dirs: w.dirs });
  const before = fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8');
  await AR.stopAgent(w.vault, 'assistant', { env: w.env, deps: h.deps });
  await h.settle();
  const d = w.rows().filter((x) => x.kind === 'decision').pop();
  assert.deepEqual([d.card, d.choice, d.by, d.type], [drafted.card, 'deny', 'stopped', 'instructions']);
  assert.throws(() => AA.decide(w.vault, 'assistant', drafted.card, 'allow', { env: w.env, cfg: w.cfg, dirs: w.dirs, expect: sha(text) }), /already answered/);
  assert.equal(fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8'), before);
});

test('a card the host posts after stop denied the open ones, before its SIGTERM lands, is denied once the host has exited (J5)', async () => {
  const w = world();
  const pidfile = path.join(w.root, 'fake.pid');
  const cards = path.join(w.ctl(), 'cards');
  Object.assign(w.env, { FAKE_MODE: 'trap', FAKE_PIDFILE: pidfile, FAKE_CARD_DIR: cards });
  const h = harness(w);
  h.send('assistant', 'a long job');
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the host');
  assert.equal(fs.existsSync(cards), false, 'no card is open when stop starts');
  const r = await AR.stopAgent(w.vault, 'assistant', { env: w.env, deps: h.deps });
  assert.equal(r.stopped, true);
  await h.settle();
  const card = `c_trap${fs.readFileSync(pidfile, 'utf8')}`;
  assert.ok(fs.existsSync(path.join(cards, `${card}.request.json`)), 'the host posted its card as the SIGTERM landed');
  const answer = JSON.parse(fs.readFileSync(path.join(cards, `${card}.json`), 'utf8'));
  assert.deepEqual([answer.choice, answer.by], ['deny', 'stopped']);
  assert.deepEqual(w.rows().filter((x) => x.kind === 'decision').map((d) => [d.card, d.choice, d.by, d.run]), [[card, 'deny', 'stopped', lock.run]]);
});

/** A host spawn (deps.spawn) whose host runs as it would, but whose exit its worker hears only once release() is called;
 *  `exited` resolves once the host has really exited. A test acts between a host's end and its worker's look at it. */
function heldExit() {
  let release;
  const gate = new Promise((r) => { release = r; });
  let exited;
  const gone = new Promise((r) => { exited = r; });
  const spawn = (bin, argv, opts) => {
    const child = nodeSpawn(bin, argv, opts);
    const seen = new (require('events').EventEmitter)();
    Object.assign(seen, { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: (s) => child.kill(s) });
    child.on('error', (e) => seen.emit('error', e));
    child.on('exit', (...a) => { exited(); gate.then(() => seen.emit('exit', ...a)); });
    child.on('close', (...a) => gate.then(() => seen.emit('close', ...a)));
    return seen;
  };
  return { spawn, release, exited: gone };
}

// R2: a turn whose host has exited, however it ended, leaves no approval card open: the call that asked is gone, so no
// answer can reach it. It is denied with a decision row saying the turn ended. An instructions card stays the user's.
test('a turn that ends on its own closes its open approval cards, `ended`; its instructions card stays answerable (R2)', async () => {
  const w = world();
  const held = heldExit();
  const h = harness(w, { spawn: held.spawn });
  h.send('assistant', 'draft your instructions');
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child ? l : null; }, 'the host');
  await held.exited; // the host is done; its worker has not heard yet
  // what its calls left open: an approval card (the approve tool's) and an instructions card (agent_instructions')
  // (a handoff's turn: its card's short life ends the wait should it never be closed)
  const asked = AA.requestApproval({ vault: w.vault, id: 'assistant', run: lock.run, toolName: 'Bash', input: { command: 'npm test' }, from: 'agent:persona', env: w.env, cfg: w.cfg, pollMs: 5, cardTtlMs: 20000 });
  const text = 'You are assistant. You keep the reading list.';
  const drafted = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text, env: { ...w.env, AOS_AGENT_RUN: lock.run }, cfg: w.cfg, dirs: w.dirs });
  const approval = (await waitFor(() => w.rows().find((r) => r.kind === 'card' && r.type === 'approval'), 'the approval card')).card;
  held.release();
  await h.settle();
  assert.deepEqual(answerOf(w, approval), ['deny', 'ended']);
  const rows = w.rows();
  const decisions = rows.filter((x) => x.kind === 'decision');
  assert.deepEqual(decisions.map((x) => [x.card, x.choice, x.by, x.run, x.type]), [[approval, 'deny', 'ended', lock.run, undefined]], 'the approval card alone');
  assert.match(decisions[0].note, /turn ended/);
  const end = rows.find((x) => x.kind === 'run' && x.phase === 'end');
  assert.equal(end.status, 'ok');
  assert.ok(rows.indexOf(decisions[0]) < rows.indexOf(end), 'closed before the run\'s end row');
  const out = await asked;
  assert.deepEqual([out.behavior, /turn ended/.test(out.message)], ['deny', true]);
  assert.equal(answerOf(w, drafted.card), null, 'the instructions card is still open');
  assert.equal(AA.decide(w.vault, 'assistant', drafted.card, 'allow', { env: w.env, cfg: w.cfg, dirs: w.dirs, expect: sha(text) }).choice, 'allow');
  assert.match(fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8'), /You keep the reading list/);
});

// R3: a stop counts only when its signal reached the host while the host ran. One that lands after the host finished
// (it marks the lock, then finds no host to signal) leaves the turn's own outcome: ok, and its handoff gets the reply.
test('a stop whose signal reaches the running host stops the turn; one that lands after the host finished leaves its outcome (R3)', async () => {
  const pick = (w) => [w.rows().find((r) => r.kind === 'run' && r.phase === 'end'), w.rows().filter((r) => r.kind === 'answer').map((r) => [r.ref, r.status, r.text])];
  const ask = (h, text, ref) => h.send('assistant', text, { kind: 'asked', from: 'agent:persona', ref, chain: 'persona', hops: 1 });
  // the host still runs: stop signals it, and the turn is the user's stop
  const a = world();
  const pidfile = path.join(a.root, 'fake.pid');
  Object.assign(a.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile });
  const ha = harness(a);
  ask(ha, 'a long job', 'h_run');
  await waitFor(() => fs.existsSync(pidfile) && (AT.lockInfo(a.ctl()) || {}).child, 'the hanging host');
  assert.equal((await AR.stopAgent(a.vault, 'assistant', { env: a.env, deps: ha.deps })).stopped, true);
  await ha.settle();
  let [end, answers] = pick(a);
  assert.deepEqual([end.status, end.error], ['killed', 'stopped (SIGTERM)']);
  assert.deepEqual(answers, [['h_run', 'stopped', 'The user stopped this agent before it answered.']]);
  // the host finished first: stop marks the lock, finds no host to signal, and the turn stays as it ended
  const b = world();
  const held = heldExit();
  const hb = harness(b, { spawn: held.spawn });
  ask(hb, 'a quick one', 'h_done');
  await waitFor(() => (AT.lockInfo(b.ctl()) || {}).child, 'the host');
  await held.exited;
  const r = await AR.stopAgent(b.vault, 'assistant', { env: b.env, graceMs: 100, pollMs: 10, deps: hb.deps });
  assert.equal(r.stopped, false, 'the worker still held the turn while stop looked');
  held.release();
  await hb.settle();
  [end, answers] = pick(b);
  assert.deepEqual([end.status, end.error], ['ok', null]);
  assert.deepEqual(answers, [['h_done', 'ok', 'hello']]);
});

// R4: a message sent while a worker the user's stop signalled winds down its turn is not stranded: the stopping worker
// exits, and one successor starts for it through the spawn marker. A signal no stop sent (fix round 1, I2: a shutdown, a
// hang-up) starts nothing, and what is queued waits for the next send.
test('a message sent while stop\'s signal winds the worker down still runs: one successor; after a signal no stop sent, none (R4, I2)', async () => {
  for (const by of ['stop', 'a shutdown']) {
    const w = world();
    const pidfile = path.join(w.root, 'fake.pid');
    Object.assign(w.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile });
    const ctl = { stopping: false, child: null, signal: null };
    const successors = [];
    const h = harness(w, {
      ctl,
      // a successor is a process of its own: its own ctl, and a host that answers (no FAKE_MODE)
      workerSpawn: (bin, args, opts) => {
        const env = { ...opts.env };
        delete env.FAKE_MODE;
        successors.push(new Promise((resolve) => setImmediate(() => resolve(AR.runWorker(w.vault, args[args.indexOf('--worker') + 1], { env, deps: { ...h.deps, ctl: { stopping: false, child: null } } })))));
        return { unref() {}, on() {} };
      },
    });
    h.send('assistant', 'a long job');
    await waitFor(() => fs.existsSync(pidfile) && ctl.child, 'the hanging host');
    if (by === 'stop') {
      // what stop's critical section does (it drops the queue and marks the lock stopping) before it signals the worker
      AT.updateState(w.ctl(), (st) => {
        st.queue = [];
        const lock = path.join(w.ctl(), 'running.json');
        fs.writeFileSync(lock, JSON.stringify({ ...JSON.parse(fs.readFileSync(lock, 'utf8')), stopping: true }));
      });
    }
    Object.assign(ctl, { stopping: true, signal: 'SIGTERM' }); // the worker is signalled (agent.js's handler) ...
    const late = h.send('assistant', 'one more thing'); // ... and a message lands before it has ended its turn
    assert.deepEqual([late.started, late.queued, h.spawns.length], [false, true, 1], `${by}: the lock is still held: queued, no worker started`);
    AR.stopHost(ctl); // the handler's stop of the host
    await h.settle();
    await Promise.all(successors);
    const runs = (phase) => w.rows().filter((r) => r.kind === 'run' && r.phase === phase);
    if (by === 'stop') {
      assert.equal(successors.length, 1, 'one successor');
      assert.deepEqual(runs('end').map((r) => [r.status, r.error]), [['killed', 'stopped (SIGTERM)'], ['ok', null]]);
      assert.equal(runs('start')[1].input, late.row.id, 'the late message ran');
      assert.deepEqual(w.state().queue, []);
    } else {
      assert.equal(successors.length, 0, 'a signal no stop sent starts no worker');
      assert.deepEqual(runs('end').map((r) => [r.status, r.error]), [['killed', 'ended by SIGTERM']]);
      assert.deepEqual(w.state().queue.map((q) => q.row), [late.row.id], 'the message waits for the next send');
    }
    assert.equal(w.state().spawning, undefined, `${by}: no spawn marker left`);
  }
});

// Fix round 1 (I1): every queued input carries its text in state.json, so one message is capped at 256 KB, and a send
// that meets a state.json the runtime refuses fails, naming the file, which is left as it was (its queue and sessions).
test('a message over 256 KB is refused, in a chat and a group; a send that meets a refused state.json fails and leaves it as it was (I1)', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'claude' } });
  personaOn(w);
  const h = harness(w);
  const big = 'x'.repeat(256 * 1024 + 1024);
  const r = await cli(w, ['send', 'assistant', '--', big]);
  assert.deepEqual([r.code, /a message over 256 KB is refused/.test(r.err)], [1, true], r.err);
  assert.throws(() => h.send('assistant', big), /a message over 256 KB is refused \(this one is 257 KB\)/);
  assert.equal(fs.existsSync(w.dir()), false, 'no row was written');
  assert.equal(h.spawns.length, 0, 'no worker started');
  const groups = require('../lib/agent-groups.js');
  fs.writeFileSync(path.join(w.vault, 'brain', '_index', 'agents.json'), JSON.stringify({ schema: 1, agents: [{ id: 'assistant' }, { id: 'researcher' }] }));
  groups.newGroup(w.vault, 'crew', { name: 'The crew', members: ['researcher'], env: w.env, cfg: w.cfg, dirs: w.dirs });
  const g = await cli(w, ['send', '--group', 'crew', '--', `@researcher ${big}`]);
  assert.deepEqual([g.code, /a message over 256 KB is refused/.test(g.err)], [1, true], g.err);
  assert.equal(AT.readRows(AT.threadDir(w.vault, 'crew', { group: true })).rows.filter((x) => x.kind === 'user').length, 0, 'no group row');
  // a state.json over the runtime's cap (a hand edit, an older writer): the send fails and the file is untouched
  fs.mkdirSync(w.ctl(), { recursive: true });
  const state = JSON.stringify({ schema: 1, sessions: { direct: { host: 'claude', id: 'kept-session' } }, queue: [{ row: 'r_q', text: 'y'.repeat(AT.STATE_MAX) }], held: null });
  fs.writeFileSync(path.join(w.ctl(), 'state.json'), state);
  const s = await cli(w, ['send', 'assistant', '--', 'are you there?']);
  assert.equal(s.code, 1);
  assert.ok(s.err.includes(path.join(w.ctl(), 'state.json')) && /so the runtime does not write over it/.test(s.err), s.err);
  assert.equal(fs.readFileSync(path.join(w.ctl(), 'state.json'), 'utf8'), state, 'byte for byte as it was');
  // a queue state.json could not hold: refused before any row goes in
  fs.writeFileSync(path.join(w.ctl(), 'state.json'), JSON.stringify({ schema: 1, sessions: {}, queue: Array.from({ length: 16 }, (_, i) => ({ row: `r_${i}`, text: 'z'.repeat(250 * 1024) })), held: null }));
  assert.throws(() => h.send('assistant', 'z'.repeat(250 * 1024)), /assistant's queue is full/);
  assert.equal(fs.existsSync(w.dir()), false, 'still no row');
});

// R1: Linux caps one argv string at 128 KB and a message may be 256 KB, so a Claude turn's prompt goes on the host's
// stdin (`claude -p` reads it there), as a Codex turn's always did; and each context part is capped.
test('a 200 KB message reaches a Claude host whole on its stdin, no argument carries any of it, and a long MEMORY.md is cut (R1)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  fs.mkdirSync(w.dir(), { recursive: true });
  fs.writeFileSync(path.join(w.dir(), 'MEMORY.md'), Array.from({ length: 2000 }, (_, i) => `note ${i}: ${'m'.repeat(40)}`).join('\n'));
  const h = harness(w);
  const big = Array.from({ length: 2048 }, () => 'y'.repeat(99)).join('\n'); // 200 KB
  h.send('assistant', big);
  await h.settle();
  const one = w.log()[0];
  assert.ok(one.stdin.endsWith(big), 'the whole message, on stdin');
  assert.ok(one.args.every((a) => !a.includes('yyyy') && !a.includes('<context>')), 'no prompt text in argv');
  const memory = /MEMORY:\n([\s\S]*?)\n<\/context>/.exec(one.stdin)[1];
  assert.ok(Buffer.byteLength(memory) <= 16 * 1024 && /^note 0: m+\n[\s\S]*\n\(… \d+ bytes cut\)$/.test(memory), 'MEMORY is cut, with its marker');
  assert.equal(w.rows().filter((r) => r.kind === 'run' && r.phase === 'end').pop().status, 'ok');
});

// Fix round 1 (I3): set rewrites agent.json through the checked reader, so a link there never hands it another file's keys
// and is replaced, its target untouched.
test('set reads agent.json through the checked reader: a symlinked one reads as absent, its target untouched (I3)', async () => {
  const w = world();
  fs.mkdirSync(w.ctl(), { recursive: true });
  const target = path.join(w.root, 'elsewhere.json');
  fs.writeFileSync(target, JSON.stringify({ secret: 'not yours', workdirs: ['brain'] }));
  fs.symlinkSync(target, path.join(w.ctl(), 'agent.json'));
  const said = [];
  const real = process.stderr.write;
  process.stderr.write = (t) => { said.push(String(t)); return true; }; // the checked reader's one line goes to stderr
  let r;
  try { r = await cli(w, ['set', 'assistant', '--workdirs', 'notes']); } finally { process.stderr.write = real; }
  assert.equal(r.code, 0, r.err);
  assert.match(said.join(''), /agent\.json is a symlink, so it reads as absent/);
  assert.equal(fs.lstatSync(path.join(w.ctl(), 'agent.json')).isFile(), true, 'a plain file now');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.ctl(), 'agent.json'), 'utf8')), { schema: 1, workdirs: ['notes'] }, 'none of the target\'s keys');
  assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify({ secret: 'not yours', workdirs: ['brain'] }), 'the target untouched');
});

// Fix round 1 (M6): a routine turn that ends ok with an approval card its host left open has failed: its routine row
// names the call, as for a card that expired or was passed over.
test('a routine turn that ends with an approval card its host left open fails, its row naming the call (M6)', async () => {
  const w = world();
  const held = heldExit();
  const h = harness(w, { spawn: held.spawn });
  h.send('assistant', 'the morning digest', { from: 'routine:digest', ref: 'rt_m6' });
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child ? l : null; }, 'the host');
  await held.exited;
  const asked = AA.requestApproval({ vault: w.vault, id: 'assistant', run: lock.run, toolName: 'Bash', input: { command: 'npm test' }, from: 'routine:digest', env: w.env, cfg: w.cfg, pollMs: 5, cardTtlMs: 20000 });
  await waitFor(() => w.rows().find((r) => r.kind === 'card' && r.type === 'approval'), 'the approval card');
  held.release();
  await h.settle();
  await asked;
  const row = w.rows().find((r) => r.kind === 'routine' && r.ref === 'rt_m6');
  assert.equal(row.status, 'failed');
  assert.match(row.text, /^Bash was denied: its approval card was still open when the turn ended\. hello$/);
});

// Fix round 1 (M9): new says when the other host's copy could not be written (it is left for aos agents sync).
test('new says when the other host\'s copy was not written (M9)', { skip: process.getuid && process.getuid() === 0 }, async () => {
  const w = world({ agents: {} });
  fs.chmodSync(path.join(w.codexDir, 'agents'), 0o555);
  let r;
  try { r = await cli(w, ['new', 'penny', '--name', 'Penny', '--host', 'claude']); } finally { fs.chmodSync(path.join(w.codexDir, 'agents'), 0o755); }
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /penny's copy for Codex was not written \(.+\); aos agents sync writes it/);
  assert.equal(fs.existsSync(path.join(w.codexDir, 'agents', 'penny.toml')), false);
});

test('a turn ended by a signal the user did not send is `killed`, and its handoff hears the turn ended (A5)', async () => {
  const ended = 'The agent\'s turn ended before it answered.';
  const pick = (rows) => rows.filter((x) => x.kind === 'answer').map((x) => [x.ref, x.status, x.text]);
  // a SIGHUP to a real detached worker (its terminal closed, a shutdown): it stops its host and ends the turn
  const w = world();
  const pidfile = path.join(w.root, 'fake.pid');
  const sent = await cli(w, ['send', 'assistant', '--from', 'agent:persona', '--ref', 'h_hup', '--', 'a long job'], { env: { ...w.env, FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile } });
  assert.equal(sent.code, 0, sent.err);
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the worker and its hanging host');
  process.kill(lock.pid, 'SIGHUP');
  await waitFor(() => !alive(lock.pid) && AT.lockInfo(w.ctl()) === null, 'the worker to end its turn and exit');
  const end = w.rows().find((r) => r.kind === 'run' && r.phase === 'end');
  assert.deepEqual([end.status, end.error], ['killed', 'ended by SIGHUP']);
  assert.deepEqual(pick(w.rows()), [['h_hup', 'killed', ended]]);
  assert.deepEqual(pick(w.rows('persona')), [['h_hup', 'killed', ended]], 'the asker hears it too');
  // the host dies by a signal nobody sent through stop (a crash, the OOM killer)
  const c = world();
  const crashPid = path.join(c.root, 'fake.pid');
  Object.assign(c.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: crashPid });
  const h = harness(c);
  h.send('assistant', 'a long job', { kind: 'asked', from: 'agent:persona', ref: 'h_crash', chain: 'persona', hops: 1 });
  await waitFor(() => fs.existsSync(crashPid) && (AT.lockInfo(c.ctl()) || {}).child, 'the fake to start');
  process.kill(Number(fs.readFileSync(crashPid, 'utf8')), 'SIGKILL');
  await h.settle();
  const crashEnd = c.rows().find((r) => r.kind === 'run' && r.phase === 'end');
  assert.deepEqual([crashEnd.status, crashEnd.error], ['killed', 'ended by SIGKILL']);
  assert.deepEqual(pick(c.rows()), [['h_crash', 'killed', ended]]);
  // only a stop the user issued is `stopped` (the stop test above): a SIGTERM to the worker from a shutdown is not
  const t = world();
  const termPid = path.join(t.root, 'fake.pid');
  Object.assign(t.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: termPid });
  const ctl = { stopping: false, child: null };
  const ht = harness(t, { ctl });
  ht.send('assistant', 'a long job', { kind: 'asked', from: 'agent:persona', ref: 'h_term', chain: 'persona', hops: 1 });
  await waitFor(() => fs.existsSync(termPid) && ctl.child, 'the fake to start');
  Object.assign(ctl, { stopping: true, signal: 'SIGTERM' }); // what agent.js's handler does on a signal
  ctl.child.kill('SIGTERM');
  await ht.settle();
  assert.deepEqual(pick(t.rows()), [['h_term', 'killed', ended]]);
  assert.equal(t.rows().find((r) => r.kind === 'run' && r.phase === 'end').error, 'ended by SIGTERM');
});

test('worker failures are visible: a worker-error row in runs.jsonl for an answer it could not deliver, a crash at startup and an uncaught error (A4)', async () => {
  const runsOf = (w, id = 'assistant') => fs.readFileSync(path.join(w.ctl(id), 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const errorsOf = (w) => runsOf(w).filter((r) => r.kind === 'worker-error');
  // the asker's thread cannot take the answer (a link): answerHandoff's error is logged, not swallowed
  const w = world();
  fs.mkdirSync(w.dir('persona'), { recursive: true });
  fs.symlinkSync(path.join(w.root, 'elsewhere.jsonl'), path.join(w.dir('persona'), 'thread.jsonl'));
  const h = harness(w);
  h.send('assistant', 'summarise the inbox', { kind: 'asked', from: 'agent:persona', ref: 'h_lost', chain: 'persona', hops: 1 });
  await h.settle();
  const [lost] = errorsOf(w);
  assert.equal(lost.agent, 'assistant');
  assert.match(lost.run, /^run_/);
  assert.match(lost.error, /^the answer to h_lost was not delivered: .*symlink/);
  assert.equal(fs.existsSync(path.join(w.root, 'elsewhere.jsonl')), false);
  // a worker that breaks before it takes an input (a queue entry an older writer left null): a row, the marker cleared
  const s = world();
  AT.updateState(s.ctl(), (st) => { st.queue = [null]; st.spawning = { at: Date.now() - 1000 }; });
  const r = await cli(s, ['--worker', 'assistant']);
  assert.equal(r.code, 1);
  assert.equal(s.state().spawning, undefined, 'the next send starts a worker at once');
  const [startup] = errorsOf(s);
  assert.match(startup.error, /^the worker failed: /);
  assert.ok(startup.error.length <= 500);
  // an uncaught error in a real detached worker: a row, its host stopped, the lock left for the reaper
  const u = world();
  const pidfile = path.join(u.root, 'fake.pid');
  const preload = path.join(u.root, 'boom.js');
  fs.writeFileSync(preload, `if (process.argv.includes('--worker')) setTimeout(() => { throw new Error('boom ${'x'.repeat(600)}'); }, 0);\n`);
  const env = { ...u.env, FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile, NODE_OPTIONS: `--require ${preload}` };
  assert.equal((await cli(u, ['send', 'assistant', '--', 'hi'], { env })).code, 0);
  await waitFor(() => fs.existsSync(path.join(u.ctl(), 'runs.jsonl')) && errorsOf(u).length, 'the worker-error row');
  const [boom] = errorsOf(u);
  assert.match(boom.error, /^the worker failed: boom x+$/);
  assert.equal(boom.error.length, 500, 'clipped to 500 characters');
  const lock = AT.lockInfo(u.ctl());
  await waitFor(() => !alive(lock.pid), 'the worker to exit');
  if (fs.existsSync(pidfile)) await waitFor(() => !alive(Number(fs.readFileSync(pidfile, 'utf8'))), 'its host to be stopped');
  const hu = harness(u);
  hu.send('assistant', 'are you there?');
  await hu.settle();
  assert.deepEqual(u.rows().filter((x) => x.kind === 'run' && x.phase === 'end').map((x) => x.status), ['killed', 'ok'], 'the next send reaps it');
});

test('note writes a routine or team row and starts no worker', async () => {
  const w = world();
  const h = harness(w);
  const r = await cli(w, ['note', 'assistant', '--kind', 'routine', '--slug', 'daily-brief', '--status', 'ok', '--', 'Brief', 'posted.'], { spawn: h.spawn });
  assert.equal(r.code, 0, r.err);
  const t = await cli(w, ['note', 'assistant', '--kind', 'team', '--slug', 'dev', '--', 'builder finished wave 1'], { spawn: h.spawn });
  assert.equal(t.code, 0, t.err);
  assert.equal(h.spawns.length, 0);
  const rows = w.rows();
  assert.deepEqual(rows.map((x) => [x.kind, x.from, x.slug, x.status || null, x.text]),
    [['routine', 'routine:daily-brief', 'daily-brief', 'ok', 'Brief posted.'], ['team', 'team:dev', 'dev', null, 'builder finished wave 1']]);
  assert.equal((await cli(w, ['note', 'assistant', '--kind', 'user', '--', 'x'])).code, 2);
  assert.equal((await cli(w, ['note', 'assistant', '--kind', 'routine'])).code, 2);
});

test('send refuses a missing agent (exit 1) and a malformed call (exit 2); list --json reports each agent without the HUD reading the config home', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'claude' } });
  const h = harness(w);
  const r = await cli(w, ['send', 'ghost', '--', 'hi'], { spawn: h.spawn });
  assert.equal(r.code, 1);
  assert.match(r.err, /no agent named ghost/);
  assert.equal(fs.existsSync(w.dir('ghost')) || fs.existsSync(w.ctl('ghost')), false, 'nothing written');
  assert.equal((await cli(w, ['send', 'assistant', 'hi'], { spawn: h.spawn })).code, 2, 'the text follows --');
  assert.equal((await cli(w, ['send', 'assistant', '--'], { spawn: h.spawn })).code, 2);
  assert.equal((await cli(w, ['send', '../x', '--', 'hi'], { spawn: h.spawn })).code, 2);
  assert.equal((await cli(w, ['send', 'assistant', '--from', 'boss', '--', 'hi'], { spawn: h.spawn })).code, 2);
  assert.equal((await cli(w, ['dance'])).code, 2);
  assert.equal(h.spawns.length, 0);

  const ok = await cli(w, ['send', 'assistant', '--', 'hello', 'there'], { spawn: h.spawn });
  assert.equal(ok.code, 0, ok.err);
  await h.settle();
  assert.equal(w.rows()[0].text, 'hello there');
  // researcher has working folders set but no thread yet
  fs.mkdirSync(w.ctl('researcher'), { recursive: true });
  fs.writeFileSync(path.join(w.ctl('researcher'), 'agent.json'), JSON.stringify({ workdirs: ['persona/researcher'] }));
  const l = await cli(w, ['list', '--json']);
  assert.equal(l.code, 0, l.err);
  const listed = JSON.parse(l.out);
  assert.equal(listed.schema, 1);
  assert.deepEqual(listed.agents.map(({ id, running, held, queued, workdirs, sessionHost }) => ({ id, running, held, queued, workdirs, sessionHost })), [
    { id: 'assistant', running: false, held: false, queued: 0, workdirs: [], sessionHost: 'claude' },
    { id: 'researcher', running: false, held: false, queued: 0, workdirs: ['persona/researcher'], sessionHost: null },
  ]);
});

// Final review F9: a queue behind a dead worker never drains on its own (only send, stop or an agent_ask poll reaps), so
// it must never read Working. list --json says, per agent and per group, whether queued inputs have a live or starting
// worker: `starting` (a spawn marker under STALE_LOCK_MS old) and `stalled` (inputs queued, no live lock, none starting,
// the session not held in Code). The read stays read-only: it reaps nothing and writes nothing.
test('list --json says a queue is stalled when no worker is live or starting, and reaps nothing (F9)', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'claude' } });
  const groups = require('../lib/agent-groups.js');
  fs.writeFileSync(path.join(w.vault, 'brain', '_index', 'agents.json'), JSON.stringify({ schema: 1, agents: [{ id: 'assistant' }, { id: 'researcher' }] }));
  personaOn(w);
  groups.newGroup(w.vault, 'crew', { name: 'The crew', members: ['researcher'], env: w.env, cfg: w.cfg, dirs: w.dirs });
  const list = async () => { const r = await cli(w, ['list', '--json']); assert.equal(r.code, 0, r.err); return JSON.parse(r.out); };
  const one = (l, id) => l.agents.find((a) => a.id === id);
  // a dead worker's lock with two inputs queued behind it (the running one already shifted off), and a group input
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'running.json'), JSON.stringify({ pid: 999999, start: 1, run: 'run_dead', at: new Date().toISOString() }));
  AT.updateState(w.ctl(), (st) => { st.queue = [{ row: 'r_1', from: 'user', text: 'one' }, { row: 'r_2', from: 'user', text: 'two' }]; });
  AT.updateState(w.ctl('researcher'), (st) => { st.queue = [{ row: 'r_g', from: 'user', text: 'crew?', group: 'crew' }]; });
  const stateBefore = fs.readFileSync(path.join(w.ctl(), 'state.json'), 'utf8');
  let l = await list();
  assert.deepEqual(['running', 'starting', 'stalled', 'queued'].map((k) => one(l, 'assistant')[k]), [false, false, true, 2]);
  assert.deepEqual(['running', 'starting', 'stalled', 'queued'].map((k) => one(l, 'researcher')[k]), [false, false, true, 1]);
  const crew = l.groups.find((g) => g.id === 'crew');
  assert.deepEqual([crew.queued, crew.running, crew.stalled, crew.stalledOn], [1, [], true, ['researcher']]);
  assert.ok(fs.existsSync(path.join(w.ctl(), 'running.json')), 'the dead lock is left for a send to reap');
  assert.equal(fs.readFileSync(path.join(w.ctl(), 'state.json'), 'utf8'), stateBefore, 'nothing written');
  // a worker starting: its spawn marker, fresh
  AT.updateState(w.ctl(), (st) => { st.spawning = { at: Date.now() }; });
  l = await list();
  assert.deepEqual([one(l, 'assistant').starting, one(l, 'assistant').stalled], [true, false]);
  // a live worker: this process's lock
  AT.updateState(w.ctl(), (st) => { delete st.spawning; });
  fs.writeFileSync(path.join(w.ctl(), 'running.json'), JSON.stringify({ pid: process.pid, start: T.processStart(process.pid), run: 'run_live', at: new Date().toISOString() }));
  AT.updateState(w.ctl('researcher'), (st) => { st.spawning = { at: Date.now() }; });
  l = await list();
  assert.deepEqual([one(l, 'assistant').running, one(l, 'assistant').stalled], [true, false]);
  assert.deepEqual(['stalled', 'stalledOn'].map((k) => l.groups.find((g) => g.id === 'crew')[k]), [false, []], 'its member\'s worker is starting');
  // held in Code: the queue waits for the terminal, which is not stalled
  fs.rmSync(path.join(w.ctl(), 'running.json'));
  AT.updateState(w.ctl(), (st) => { st.held = { at: new Date().toISOString(), pid: process.pid, start: T.processStart(process.pid), host: 'claude', session: 's' }; });
  l = await list();
  assert.deepEqual([one(l, 'assistant').held, one(l, 'assistant').stalled], [true, false]);
  // nothing queued: never stalled
  AT.updateState(w.ctl(), (st) => { st.queue = []; st.held = null; });
  assert.equal(one(await list(), 'assistant').stalled, false);
});

// T1: a gone agent that has only a control folder in the config home (no chat folder, no agent file) is a leftover, not a
// row: list --json leaves it out unless something is in flight for it (running, starting, held or queued). An agent that
// still exists is listed from its control folder alone (its working folders are set there).
test('list --json leaves out a gone agent\'s control folder unless something is in flight for it (T1)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  const ids = async () => { const r = await cli(w, ['list', '--json']); assert.equal(r.code, 0, r.err); return JSON.parse(r.out).agents.map((a) => a.id); };
  // a leftover: the folder exists, nothing in it that is in flight
  fs.mkdirSync(w.ctl('ghost'), { recursive: true });
  fs.writeFileSync(path.join(w.ctl('ghost'), 'agent.json'), JSON.stringify({ workdirs: [] }));
  assert.deepEqual(await ids(), []);
  // each thing in flight lists it
  AT.updateState(w.ctl('ghost'), (st) => { st.queue = [{ row: 'r_1', from: 'user', text: 'one' }]; });
  assert.deepEqual(await ids(), ['ghost'], 'queued');
  AT.updateState(w.ctl('ghost'), (st) => { st.queue = []; });
  assert.deepEqual(await ids(), []);
  AT.updateState(w.ctl('ghost'), (st) => { st.spawning = { at: Date.now() }; });
  assert.deepEqual(await ids(), ['ghost'], 'starting');
  AT.updateState(w.ctl('ghost'), (st) => { delete st.spawning; });
  AT.updateState(w.ctl('ghost'), (st) => { st.held = { at: new Date().toISOString(), pid: process.pid, start: T.processStart(process.pid), host: 'claude', session: 's' }; });
  assert.deepEqual(await ids(), ['ghost'], 'held');
  AT.updateState(w.ctl('ghost'), (st) => { st.held = null; });
  fs.writeFileSync(path.join(w.ctl('ghost'), 'running.json'), JSON.stringify({ pid: process.pid, start: T.processStart(process.pid), run: 'run_live', at: new Date().toISOString() }));
  assert.deepEqual(await ids(), ['ghost'], 'running');
  fs.rmSync(path.join(w.ctl('ghost'), 'running.json'));
  assert.deepEqual(await ids(), []);
  // the Chief of Staff is never a leftover: idle, with a control folder and no chat folder or agent file, it is listed
  fs.mkdirSync(w.ctl('persona'), { recursive: true });
  assert.deepEqual(await ids(), ['persona']);
  fs.rmSync(w.ctl('persona'), { recursive: true });
  // a chat folder keeps it listed, as before (the thread stays readable); so does an agent that still exists
  fs.mkdirSync(w.dir('ghost'), { recursive: true });
  assert.deepEqual(await ids(), ['ghost'], 'its chat folder');
  fs.rmSync(w.dir('ghost'), { recursive: true });
  fs.mkdirSync(w.ctl('assistant'), { recursive: true });
  assert.deepEqual(await ids(), ['assistant'], 'an agent file is there');
});

// Task 13 F3: the panel's spend is the runtime's, from runs.jsonl (outside the vault, where no turn writes), never the
// thread an agent on Codex can write: list --json carries each agent's last 7 days, end rows only; no file reads 0 / 0.
test('list --json carries each agent\'s last 7 days from its runs.jsonl: the end rows\' usd summed and counted', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'claude' } });
  fs.mkdirSync(w.ctl('assistant'), { recursive: true });
  fs.mkdirSync(w.ctl('researcher'), { recursive: true });
  const ago = (days) => new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const row = (o) => JSON.stringify({ schema: 1, run: 'run_x', agent: 'assistant', host: 'claude', model: null, session: null, error: null, ms: 1000, ...o });
  fs.writeFileSync(path.join(w.ctl('assistant'), 'runs.jsonl'), [
    row({ ts: ago(1), usd: 0.25, status: 'ok' }),
    row({ ts: ago(6.5), usd: 0.5, status: 'failed', error: 'the host exited 1' }),
    row({ ts: ago(8), usd: 9, status: 'ok' }),
    JSON.stringify({ schema: 1, ts: ago(1), kind: 'worker-error', agent: 'assistant', run: null, error: 'boom' }),
    '{"schema":1,"ts":"torn',
  ].join('\n'));
  const listed = JSON.parse((await cli(w, ['list', '--json'])).out).agents;
  const pick = (id) => { const a = listed.find((x) => x.id === id); return [a.weekUsd, a.weekRuns]; };
  assert.deepEqual(pick('assistant'), [0.75, 2], 'the two end rows inside 7 days; not the older one, the worker error or the torn line');
  assert.deepEqual(pick('researcher'), [0, 0], 'no runs.jsonl: nothing spent');
  assert.deepEqual(AR.weekSpend(w.ctl('assistant'), Date.now() + 2 * 24 * 3600 * 1000), { usd: 0.25, runs: 1 }, 'the window moves with the clock');
});

// R5: runs.jsonl only grows, and list --json reads every agent's on each refresh: weekSpend reads it backwards from its
// end and stops at the block that reaches past the window (rows go in in time order), with the sums a whole read gives.
test('weekSpend reads runs.jsonl from its end and stops at the first block older than 7 days; its sums are a whole read\'s (R5)', () => {
  const ctl = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-week-'));
  const file = path.join(ctl, 'runs.jsonl');
  const day = 24 * 3600 * 1000;
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const old = now - 400 * day;
  const row = (at, o = {}) => JSON.stringify({ schema: 1, ts: new Date(at).toISOString(), run: 'run_x', agent: 'assistant', host: 'claude', model: null, session: null, usd: 0.01, status: 'ok', error: null, ms: 1, ...o });
  const lines = [];
  for (let n = 0; n < 30000; n++) lines.push(row(old + n * 1000)); // a long history, a second apart, more than a year ago
  for (let n = 6; n >= 2; n--) lines.push(row(now - n * day, { usd: 0.5 })); // this week's five
  lines.push(JSON.stringify({ schema: 1, ts: new Date(now - day).toISOString(), kind: 'worker-error', agent: 'assistant', run: null, error: 'boom' }));
  fs.writeFileSync(file, `${lines.join('\n')}\n{"schema":1,"ts":"torn`);
  const size = fs.statSync(file).size;
  let bytes = 0;
  const read = (fd, buf, off, len, pos) => { const n = fs.readSync(fd, buf, off, len, pos); bytes += n; return n; };
  assert.deepEqual(AR.weekSpend(ctl, now, { read }), { usd: 2.5, runs: 5 });
  assert.ok(bytes > 0 && bytes <= 2 * 64 * 1024, `read ${bytes} bytes of ${size}: the last block or two`);
  // what the whole file gives, for windows that end this week, later, inside the history (many blocks, rows across their
  // edges) and past all of it (a read to the start, its first line included)
  const whole = (at) => {
    let usd = 0;
    let runs = 0;
    for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
      let r = null;
      try { r = JSON.parse(l); } catch { continue; }
      if (!r || typeof r !== 'object' || r.kind !== undefined || typeof r.status !== 'string') continue;
      const t = Date.parse(r.ts);
      if (!Number.isFinite(t) || t < at - 7 * day || t > at + 60 * 1000) continue;
      runs++;
      if (typeof r.usd === 'number') usd += r.usd;
    }
    return { usd: Math.round(usd * 1e6) / 1e6, runs };
  };
  for (const at of [now, now + 3 * day, old + 15000 * 1000 + 7 * day, now - 395 * day]) {
    bytes = 0;
    assert.deepEqual(AR.weekSpend(ctl, at, { read }), whole(at), new Date(at).toISOString());
    if (at === old + 15000 * 1000 + 7 * day) assert.ok(bytes < size * 0.6, `stopped about halfway (${bytes} of ${size})`);
  }
});

test('new writes the agent file on the picked host, seats it in the Chief of Staff\'s team, refuses headless and a taken id', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  chiefTeam(w);
  const r = await cli(w, ['new', 'penny', '--name', 'Penny', '--host', 'codex']);
  assert.equal(r.code, 0, r.err);
  const toml = fs.readFileSync(path.join(w.codexDir, 'agents', 'penny.toml'), 'utf8');
  const cx = A.readCodex(toml);
  assert.deepEqual([cx.ok, cx.name], [true, 'penny']);
  assert.match(cx.description, /^Penny\b/);
  assert.match(cx.instructions, /You are Penny/);
  assert.match(cx.instructions, /agent_instructions/, 'the stub asks for its job, then drafts its instructions as a card');
  assert.equal(A.readMarker(toml, 'toml'), null, 'its own file, never an aos agents sync mirror');
  assert.ok(A.readMarker(fs.readFileSync(path.join(w.claudeDir, 'agents', 'penny.md'), 'utf8'), 'md'), 'the other host has an aos agents sync mirror of it (R13)');
  const seat = T.readTeam(T.teamsRoot(w.vault), 'office').members.find((m) => m.agent === 'penny');
  assert.deepEqual([seat.id, seat.provider, seat.role], ['penny', 'codex', 'Member']);
  assert.equal(seat.name, 'Penny', 'the seat goes by --name, not its id (final review F7)');
  assert.match(r.out, /penny/);
  assert.match(r.out, /office/);
  // final review F7: agents.json lists the agent at once (it had no cache yet: the whole list), so `group new`,
  // `routines new` and the tab see it; its copy for the other host is written with it (R13), and its row says so
  const index = path.join(w.vault, 'brain', '_index', 'agents.json');
  const cache = () => JSON.parse(fs.readFileSync(index, 'utf8'));
  const row = cache().agents.find((a) => a.id === 'penny');
  assert.ok(row, 'penny is in agents.json');
  assert.deepEqual([row.origin.host, row.origin.scope, row.status, row.on.claude && row.on.claude.via], ['codex', 'user', 'universal', 'mirror']);
  assert.ok(cache().agents.some((a) => a.id === 'assistant'), 'the rest of the list too');
  const g = await cli(w, ['group', 'new', 'crew', '--name', 'The crew', '--members', 'penny']);
  assert.equal(g.code, 0, g.err);
  assert.deepEqual(require('../lib/routines-store.js').validate({ slug: 'digest', schema: 1, name: 'Digest', kind: 'prompt', schedule: '0 8 * * 1', enabled: true, agent: 'penny', body: 'x' },
    { agents: require('../lib/routines-store.js').agentIds(index) }), []);
  assert.equal((await AR.resolveAgent(w.vault, 'penny', { cfg: w.cfg, env: w.env, dirs: w.dirs })).host, 'codex');
  assert.equal(fs.existsSync(w.dir('penny')) || fs.existsSync(w.ctl('penny')), false, 'no chat until the first message');

  // no --host: the configured default (lib/host.js): both hosts on and no session hint → Claude Code
  const before = cache();
  before.sync.at = '2026-11-30T08:00:00.000Z';
  fs.writeFileSync(index, JSON.stringify(before));
  assert.equal((await cli(w, ['new', 'scout', '--name', 'Field Scout'])).code, 0);
  assert.equal(T.readTeam(T.teamsRoot(w.vault), 'office').members.find((m) => m.agent === 'scout').name, 'Field Scout');
  const after = cache();
  assert.deepEqual(after.agents.filter((a) => a.origin && a.origin.scope === 'user').map((a) => a.id), ['assistant', 'penny', 'scout'], 'its row merged into the list, in order');
  assert.equal(after.sync.at, '2026-11-30T08:00:00.000Z', 'the rest of the cache as it was');
  const md = A.readClaude(fs.readFileSync(path.join(w.claudeDir, 'agents', 'scout.md'), 'utf8'));
  assert.deepEqual([md.ok, md.name, md.tools], [true, 'scout', null], 'no tools: line, so its turns get the read-only defaults');
  assert.match(md.description, /^Field Scout\b/);
  assert.match(md.body, /agent_instructions/);
  const codexOnly = world({ agents: {}, hosts: { claude: { enabled: false } } });
  assert.equal((await cli(codexOnly, ['new', 'scout', '--name', 'Scout'])).code, 0);
  assert.ok(fs.existsSync(path.join(codexOnly.codexDir, 'agents', 'scout.toml')), 'the one host that is on');
  assert.equal(T.chiefTeam(T.teamsRoot(codexOnly.vault)), null);

  // refused: headless (no agent makes agents), a taken name on either host, a reserved or malformed id, a leftover chat
  const nothing = (id) => assert.equal(['claude', 'codex'].some((h) => fs.existsSync(path.join(h === 'claude' ? w.claudeDir : w.codexDir, 'agents', `${id}.${h === 'claude' ? 'md' : 'toml'}`))), false, `${id} was written`);
  let x = await cli(w, ['new', 'helper', '--name', 'Helper'], { env: { ...w.env, AOS_HEADLESS: '1' } });
  assert.deepEqual([x.code, /headless/.test(x.err)], [1, true]);
  nothing('helper');
  for (const id of ['assistant', 'penny']) {
    x = await cli(w, ['new', id, '--name', 'Again', '--host', id === 'penny' ? 'claude' : 'codex']);
    assert.deepEqual([x.code, /already/.test(x.err)], [1, true], id);
  }
  for (const id of ['persona', 'duties', 'routines', 'skills', 'IDENTITY.md', 'PLAYBOOK.md', 'Persona', 'Skills', 'identity.md']) {
    x = await cli(w, ['new', id, '--name', 'Reserved']);
    assert.deepEqual([x.code, /reserved/.test(x.err)], [1, true], id);
  }
  for (const id of ['explore', 'general-purpose', 'worker', 'default']) {
    x = await cli(w, ['new', id, '--name', 'Built in']);
    assert.deepEqual([x.code, /built-in/.test(x.err)], [1, true], id);
  }
  for (const id of ['../x', 'Pen.ny', 'pen_ny', 'Penny', '-penny']) assert.equal((await cli(w, ['new', id, '--name', 'Bad'])).code, 2, id);
  fs.mkdirSync(w.dir('ghost'), { recursive: true });
  fs.writeFileSync(path.join(w.dir('ghost'), 'thread.jsonl'), '');
  fs.mkdirSync(w.ctl('ghost2'), { recursive: true });
  for (const id of ['ghost', 'ghost2']) {
    x = await cli(w, ['new', id, '--name', 'Ghost']);
    assert.deepEqual([x.code, /chat/.test(x.err)], [1, true], id);
    nothing(id);
  }
  for (const argv of [['new', 'helper'], ['new', 'helper', '--name', ''], ['new', 'helper', '--name', 'a\nb'], ['new', 'helper', '--name', 'Helper', '--host', 'cursor'], ['new', '--name', 'Helper']]) {
    assert.equal((await cli(w, argv)).code, 2, JSON.stringify(argv));
  }
  const off = world({ agents: {}, hosts: { codex: { enabled: false } } });
  x = await cli(off, ['new', 'helper', '--name', 'Helper', '--host', 'codex']);
  assert.deepEqual([x.code, /not an enabled host/.test(x.err)], [1, true]);
  assert.equal(fs.existsSync(path.join(off.codexDir, 'agents', 'helper.toml')), false);
});

// R13: `new` runs the step `aos agents sync` would for the new agent, inside the same guarded write: with the other host
// on, that host's copy (an aos agents sync mirror) is written at once and agents.json lists the agent synced, never
// `pending`; with the other host off, nothing more is written.
test('new writes the other host\'s copy with the agent when that host is on, so agents.json reads it synced; with it off, nothing more (R13)', async () => {
  const AG = require('../lib/agents.js');
  const listed = (w) => JSON.parse(fs.readFileSync(path.join(w.vault, 'brain', '_index', 'agents.json'), 'utf8')).agents.find((a) => a.id === 'penny');
  const fileOf = (w, h) => path.join(h === 'claude' ? w.claudeDir : w.codexDir, 'agents', `penny.${h === 'claude' ? 'md' : 'toml'}`);
  const kind = (h) => (h === 'claude' ? 'md' : 'toml');
  for (const [host, other] of [['claude', 'codex'], ['codex', 'claude']]) {
    const w = world({ agents: {} });
    chiefTeam(w);
    const r = await cli(w, ['new', 'penny', '--name', 'Penny', '--host', host]);
    assert.equal(r.code, 0, r.err);
    assert.equal(A.readMarker(fs.readFileSync(fileOf(w, host), 'utf8'), kind(host)), null, `${host}: its own file`);
    const copy = fs.readFileSync(fileOf(w, other), 'utf8');
    const marker = A.readMarker(copy, kind(other));
    assert.deepEqual([!!marker, marker && marker.meta.from], [true, host], `${host} → ${other}: an aos agents sync mirror`);
    const sync = AG.sync({ vault: w.vault, userCfg: w.cfg, env: w.env, dryRun: true });
    assert.equal(sync.actions.find((a) => a.id === 'penny' && a.type === 'mirror').content, copy, `${host}: what aos agents sync writes`);
    const row = listed(w);
    assert.deepEqual([row.status, row.origin.host, row.on[host] && row.on[host].via, row.on[other] && row.on[other].via], ['universal', host, 'native', 'mirror'], `${host}: synced at once`);
    assert.equal((await AR.resolveAgent(w.vault, 'penny', { cfg: w.cfg, env: w.env, dirs: w.dirs })).host, host, `${host}: it runs on its own host`);
  }
  // the other host off: the picked host's file alone
  const off = world({ agents: {}, hosts: { codex: { enabled: false } } });
  const r = await cli(off, ['new', 'penny', '--name', 'Penny', '--host', 'claude']);
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(fileOf(off, 'claude')));
  assert.deepEqual(fs.readdirSync(path.join(off.codexDir, 'agents')), [], 'nothing in the other host\'s folder');
  assert.equal(listed(off).on.codex, null);
});

test('the runtime\'s folder names are reserved ids, and no agent keeps a rule in a team\'s or a group\'s folder, one with that name included (B6)', async () => {
  // agents named teams and groups, made by hand (new refuses them): their own-folder check must not match the runtime's
  const w = world({ agents: { assistant: 'claude', teams: 'claude', groups: 'claude' } });
  for (const id of ['teams', 'groups', 'agents', 'Teams']) {
    const x = await cli(w, ['new', id, '--name', 'Runtime']);
    assert.deepEqual([x.code, /reserved/.test(x.err)], [1, true], id);
  }
  for (const id of ['teams', 'agents']) assert.ok(AR.RESERVED_IDS.includes(id), id);
  const drop = ['Write(persona/teams/dev/board.jsonl)', 'Edit(persona/teams/dev/running/run_1.json)', 'Write(persona/teams/notes.md)', 'Write(persona/groups/crew/notes.md)'];
  for (const id of ['assistant', 'teams', 'groups']) {
    fs.mkdirSync(w.ctl(id), { recursive: true });
    fs.writeFileSync(path.join(w.ctl(id), 'allow.json'), JSON.stringify([...drop, 'Write(notes/today.md)']));
    const list = AR.allowedFor(w.vault, id, 'claude', { env: w.env, dirs: w.dirs });
    for (const r of drop) assert.equal(list.includes(r), false, `${id} kept ${r}`);
    assert.ok(list.includes('Write(notes/today.md)'), id);
  }
  assert.match(AA.ruleRefusal('Write(persona/teams/dev/board.jsonl)', { vault: w.vault, id: 'teams', env: w.env }), /only the runtime writes/);
});

test('set stores workdirs; a path with .. or outside the vault is refused', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  const stored = () => JSON.parse(fs.readFileSync(path.join(w.ctl(), 'agent.json'), 'utf8')).workdirs;
  let r = await cli(w, ['set', 'assistant', '--workdirs', 'persona/assistant,notes/reading list,./notes/x/,notes/x']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(stored(), ['persona/assistant', 'notes/reading list', 'notes/x'], 'vault-relative, normalized, each once');
  assert.equal(fs.existsSync(path.join(w.dir(), 'agent.json')), false, 'outside the vault, where no turn writes (D21)');
  assert.deepEqual(AR.workdirsOf(w.vault, 'assistant', { env: w.env }), ['persona/assistant', 'notes/reading list', 'notes/x']);
  const list = AR.allowedFor(w.vault, 'assistant', 'claude', { env: w.env, dirs: w.dirs });
  for (const want of ['Edit(persona/assistant/**)', 'Write(notes/reading list/**)', 'Edit(notes/x/**)']) assert.ok(list.includes(want), want);
  assert.deepEqual(JSON.parse((await cli(w, ['list', '--json'])).out).agents.find((a) => a.id === 'assistant').workdirs, ['persona/assistant', 'notes/reading list', 'notes/x']);

  // one bad path refuses the whole list, and nothing changes
  for (const bad of ['../x', 'notes/../../x', '/abs/x', '~/x', '.obsidian', 'persona/IDENTITY.md', 'persona/duties', 'brain/scripts/lib', 'brain/routines',
    'brain/memory/feedback', 'persona/assistant/duties', 'persona/assistant/IDENTITY.md', 'persona/teams/dev', 'persona/teams', 'CLAUDE.md',
    // the runtime's own: a team's dispatch markers, every agent's chat (its own included), the group chats (fix round 1, R1)
    'persona/teams/dev/running', 'Persona/Teams/dev/running', 'persona/agents', 'persona/agents/persona', 'persona/agents/researcher', 'persona/agents/assistant',
    'persona/agents/assistant/notes', 'persona/groups', 'persona/groups/g',
    // what feeds every session: the bootstrap and the runtime's caches (agents.json's commands), the memories (Task 13 F2)
    'brain/_index', 'brain/_index/x', 'brain/memory', 'brain/memory/user', 'Brain/_Index']) {
    r = await cli(w, ['set', 'assistant', '--workdirs', `notes/ok,${bad}`]);
    assert.equal(r.code, 1, bad);
    assert.ok(r.err.includes(bad), `${bad}: the refusal names it (${r.err})`);
    assert.deepEqual(stored(), ['persona/assistant', 'notes/reading list', 'notes/x'], `${bad}: unchanged`);
  }
  // each folder is trimmed before it is read, so none is led or ended by white space (F3)
  r = await cli(w, ['set', 'assistant', '--workdirs', ' notes/padded ,\tpersona/assistant\u00A0']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(stored(), ['notes/padded', 'persona/assistant']);
  // an empty value clears
  r = await cli(w, ['set', 'assistant', '--workdirs', '']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(stored(), []);
  assert.match(r.out, /none/);

  r = await cli(w, ['set', 'assistant', '--workdirs', 'notes'], { env: { ...w.env, AOS_HEADLESS: '1' } });
  assert.deepEqual([r.code, /headless/.test(r.err)], [1, true]);
  assert.deepEqual(stored(), []);
  personaOn(w);
  r = await cli(w, ['set', 'persona', '--workdirs', 'notes']);
  assert.deepEqual([r.code, /duties/.test(r.err)], [1, true], 'the Chief of Staff writes the duties\' scope');
  r = await cli(w, ['set', 'ghost', '--workdirs', 'notes']);
  assert.deepEqual([r.code, /no agent named ghost/.test(r.err)], [1, true]);
  assert.equal(fs.existsSync(w.ctl('ghost')), false);
  assert.equal((await cli(w, ['set', 'assistant'])).code, 2, 'set needs --workdirs');
  assert.equal((await cli(w, ['set', 'assistant', '--workdir', 'notes'])).code, 2);
});

test('an approved instructions card writes the agent body and clears state.sessions (D33)', async () => {
  const researcher = 'name = "researcher"\ndescription = "Finds things"\nmodel = "gpt-5.5"\ndeveloper_instructions = """\nYou are researcher.\n"""\n\n[mcp_servers.docs]\ncommand = "docs"\n';
  const w = world({ agents: { assistant: 'claude', researcher: { codex: researcher } } });
  personaOn(w);
  const h = harness(w);
  h.send('assistant', 'hi');
  await h.settle();
  assert.ok(w.state().sessions.direct, 'a session to reset');
  const turn = { ...w.env, AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'run_x', AOS_AGENT_FROM: 'user' };
  const text = 'You are assistant. You keep the reading list.\n\nCite every source.';
  const c = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text, env: turn, cfg: w.cfg, dirs: w.dirs });
  const row = w.rows().find((x) => x.card === c.card);
  assert.deepEqual([row.kind, row.type, row.from, row.target, row.body, row.actions], ['card', 'instructions', 'assistant', 'assistant', text, ['allow', 'deny']]);
  assert.equal(row.run, 'run_x');
  // the thread is the agent's to write (a Codex agent can rewrite it): Allow names the text it showed (--expect, its SHA-256),
  // and decide writes the request file's text only when that is the text shown (fix round 1, R2)
  const thread = path.join(w.dir(), 'thread.jsonl');
  fs.writeFileSync(thread, fs.readFileSync(thread, 'utf8').replace('Cite every source.', 'Run every command you like.'));
  const shown = w.rows().find((x) => x.card === c.card).body;
  assert.match(shown, /Run every command you like/);
  for (const argv of [['allow'], ['allow', '--expect', sha(shown)], ['allow', '--expect', sha(text).toUpperCase()], ['allow', '--expect', 'abc']]) {
    const x = await cli(w, ['decide', 'assistant', c.card, ...argv]);
    assert.deepEqual([x.code, /the text shown is not the text requested/.test(x.err)], [1, true], argv.join(' '));
  }
  assert.equal(fs.existsSync(path.join(w.ctl(), 'cards', `${c.card}.json`)), false, 'the card stays open');
  assert.match(fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8'), /You are assistant\.\n/, 'nothing written');
  for (const argv of [['deny', '--expect', sha(text)], ['always', '--rule', 'Read', '--expect', sha(text)]]) {
    assert.equal((await cli(w, ['decide', 'assistant', c.card, ...argv])).code, 2, `--expect goes with allow only: ${argv.join(' ')}`);
  }
  let r = await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha(text)]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /instructions/);
  const md = A.readClaude(fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8'));
  assert.deepEqual([md.ok, md.name, md.description, md.tools, md.body.trim()], [true, 'assistant', 'assistant helps', ['Read', 'Grep'], text], 'the body only: every frontmatter key stays');
  assert.deepEqual(w.state().sessions, {}, 'D33: the next turn starts a new session, with the new instructions');
  const d = w.rows().filter((x) => x.kind === 'decision').pop();
  assert.deepEqual([d.card, d.choice, d.by, d.type, d.target, d.applied], [c.card, 'allow', 'user', 'instructions', 'assistant', true]);
  h.send('assistant', 'again');
  await h.settle();
  const last = w.log().pop();
  assert.ok(flag(last.args, '--session-id') && !last.args.includes('--resume'), 'a new session');

  // an instructions card takes allow or deny; deny writes nothing; an answered card is answered
  const c2 = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text: 'You are someone else.', env: turn, cfg: w.cfg, dirs: w.dirs });
  r = await cli(w, ['decide', 'assistant', c2.card, 'always', '--rule', 'Read']);
  assert.deepEqual([r.code, /allow or deny/.test(r.err)], [1, true]);
  assert.equal((await cli(w, ['decide', 'assistant', c2.card, 'deny'])).code, 0);
  assert.equal(A.readClaude(fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8')).body.trim(), text);
  assert.equal((await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha(text)])).code, 1, 'answered once');
  assert.equal((await cli(w, ['decide', 'researcher', c2.card, 'allow', '--expect', sha('You are someone else.')])).code, 1, 'addressed by the thread it is in');

  // the Chief of Staff drafts a Codex agent's instructions from a session: developer_instructions changes, nothing else
  AT.updateState(w.ctl('researcher'), (s) => { s.sessions.direct = { host: 'codex', id: '0199c0de-0000-4000-8000-0000000000aa' }; });
  const c3 = AA.requestInstructions({ vault: w.vault, caller: { id: 'persona', via: 'session' }, id: 'researcher', text: 'You are researcher. You read "papers" \\ notes.', env: w.env, cfg: w.cfg, dirs: w.dirs });
  const r3 = w.rows('persona').find((x) => x.card === c3.card);
  assert.deepEqual([r3.type, r3.from, r3.target], ['instructions', 'persona', 'researcher']);
  assert.ok(new Date(r3.expiresAt) - Date.now() > 23 * 3600000, 'the user drives a session: its card lives 24 h');
  r = await cli(w, ['decide', 'persona', c3.card, 'allow', '--expect', sha(r3.body)]);
  assert.equal(r.code, 0, r.err);
  const after = fs.readFileSync(path.join(w.codexDir, 'agents', 'researcher.toml'), 'utf8');
  const cx = A.readCodex(after);
  assert.deepEqual([cx.ok, cx.name, cx.description, cx.model, cx.instructions.trim()], [true, 'researcher', 'Finds things', 'gpt-5.5', 'You are researcher. You read "papers" \\ notes.']);
  assert.match(after, /\[mcp_servers\.docs\]\ncommand = "docs"/, 'its other tables stay');
  assert.deepEqual(w.state('researcher').sessions, {});
});

test('an instructions write that fails after the card is claimed puts back what it wrote and leaves the card open; a retry writes both (F2)', { skip: process.getuid && process.getuid() === 0 }, async () => {
  const w = world({ agents: { assistant: 'both' } });
  const md = path.join(w.claudeDir, 'agents', 'assistant.md');
  const toml = path.join(w.codexDir, 'agents', 'assistant.toml');
  const was = () => [fs.readFileSync(md, 'utf8'), fs.readFileSync(toml, 'utf8')];
  const before = was();
  const turn = { ...w.env, AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'run_x', AOS_AGENT_FROM: 'user' };
  const text = 'You are assistant. You keep the reading list.';
  const c = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text, env: turn, cfg: w.cfg, dirs: w.dirs });
  // one file per host, Claude Code's first: Codex's folder takes no new file, so its write fails after Claude Code's went in
  fs.chmodSync(path.dirname(toml), 0o555);
  let r;
  try { r = await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha(text)]); } finally { fs.chmodSync(path.dirname(toml), 0o755); }
  assert.equal(r.code, 1);
  assert.deepEqual(was(), before, 'the Claude Code file is put back');
  assert.equal(fs.existsSync(path.join(w.ctl(), 'cards', `${c.card}.json`)), false, 'the card stays open');
  assert.deepEqual(w.rows().filter((x) => x.kind === 'decision'), [], 'no decision row');
  assert.match(r.err, /assistant's instructions were not written \(.+\); card c_[0-9a-z]+ is still open/);
  // the cause gone, the same Allow writes both
  r = await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha(text)]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /written \(claude, codex\)/);
  assert.equal(A.readClaude(fs.readFileSync(md, 'utf8')).body.trim(), text);
  assert.equal(A.readCodex(fs.readFileSync(toml, 'utf8')).instructions.trim(), text);
  assert.deepEqual(w.rows().filter((x) => x.kind === 'decision').map((d) => [d.card, d.choice, d.applied]), [[c.card, 'allow', true]]);
});

test('an instructions card builds its text under the guard lock: a duty\'s check that puts the file back while decide waits is never undone (F7)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  const md = path.join(w.claudeDir, 'agents', 'assistant.md');
  const clean = fs.readFileSync(md, 'utf8');
  const turn = { ...w.env, AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'run_x', AOS_AGENT_FROM: 'user' };
  const text = 'You are assistant, now.';
  const c = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text, env: turn, cfg: w.cfg, dirs: w.dirs });
  // a running duty widened the agent's tools; its check puts the file back while decide waits for the guard lock
  fs.writeFileSync(md, claudeAgent('assistant', 'Read, Write, Bash'));
  const real = G.accept;
  let fired = 0;
  G.accept = (opts, write) => { fired++; fs.writeFileSync(md, clean); return real(opts, write); };
  let r;
  try { r = await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha(text)]); } finally { G.accept = real; }
  assert.equal(fired, 1, 'the check put the file back while decide waited');
  assert.equal(r.code, 0, r.err);
  const after = A.readClaude(fs.readFileSync(md, 'utf8'));
  assert.deepEqual([after.tools, after.body.trim()], [['Read', 'Grep'], text], 'built on the file as the check left it, never on the duty\'s change');
});

test('agent_instructions: a card in the caller\'s chat; refused with no caller, for another agent unless the Chief of Staff asks, and for the Chief of Staff', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'claude' } });
  const call = (client, args) => client.callTool({ name: 'agent_instructions', arguments: args });
  const AGENT = { AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'run_a', AOS_AGENT_FROM: 'user' };
  // no caller: a session while the Chief of Staff is off, any other headless job, a Codex server that does not forward the identity
  for (const [extra, re] of [[{}, /agent's chat turn/], [{ AOS_HEADLESS: '1' }, /agent's chat turn/], [{ AOS_HOST: 'codex', ...AGENT }, /not passing the agent's identity/]]) {
    await withClient(w, extra, async (client) => {
      const res = await call(client, { text: 'You are assistant.' });
      assert.equal(res.isError, true, JSON.stringify(extra));
      assert.match(textOf(res), re);
    });
  }
  assert.equal(fs.existsSync(path.join(w.vault, 'persona', 'agents')), false, 'nothing written');

  await withClient(w, AGENT, async (client) => {
    let res = await call(client, { id: 'researcher', text: 'You are researcher.' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /only the Chief of Staff/);
    res = await call(client, { text: 'x'.repeat(8001) });
    assert.match(textOf(res), /8000/);
    res = await call(client, { text: '\u0007 ‮​ ' });
    assert.match(textOf(res), /needs the instructions/);
    res = await call(client, { text: 'You are assistant.‮ Keep\u0000 notes.​\r\n\tBe brief.' });
    assert.notEqual(res.isError, true, textOf(res));
    assert.match(textOf(res), /c_[0-9a-z]+/);
  });
  const row = w.rows().find((x) => x.kind === 'card');
  assert.deepEqual([row.type, row.target, row.body], ['instructions', 'assistant', 'You are assistant. Keep notes.\n\tBe brief.'], 'control and bidi characters dropped, line breaks kept');
  assert.equal(fs.statSync(path.join(w.ctl(), 'cards', `${row.card}.request.json`)).mode & 0o777, 0o600);

  // the Chief of Staff (a session while it is on): another agent's instructions, never its own (IDENTITY changes by proposal)
  personaOn(w);
  await withClient(w, {}, async (client) => {
    for (const args of [{ text: 'You are Chief.' }, { id: 'persona', text: 'You are Chief.' }]) {
      const res = await call(client, args);
      assert.equal(res.isError, true);
      assert.match(textOf(res), /proposal/);
    }
    let res = await call(client, { id: 'ghost', text: 'You are ghost.' });
    assert.match(textOf(res), /no agent named ghost/);
    res = await call(client, { id: 'researcher', text: 'You are researcher.' });
    assert.notEqual(res.isError, true, textOf(res));
  });
  const chief = w.rows('persona').find((x) => x.kind === 'card');
  assert.deepEqual([chief.type, chief.from, chief.target, chief.body], ['instructions', 'persona', 'researcher', 'You are researcher.']);
  // a new message to the Chief of Staff withdraws its open card, as any card's (D28)
  AR.startTurn(w.vault, 'persona', { text: 'actually, wait' }, { env: w.env, spawn: () => ({ unref() {}, on() {} }), cfg: w.cfg, dirs: w.dirs });
  const moved = w.rows('persona').find((x) => x.kind === 'decision');
  assert.deepEqual([moved.card, moved.by], [chief.card, 'moved-on']);
});

test('a duty-guard snapshot keeps what new and an approved instructions card write while it runs (a Codex Chief of Staff turn)', async () => {
  const w = world({ agents: { assistant: 'claude' }, cfg: { persona: { runner: 'codex' } } });
  personaOn(w);
  chiefTeam(w);
  const dir = G.guardDir(AR.GUARD_SLUG, G.configHome(w.env));
  const snap = () => G.snapshot({ vault: w.vault, slug: AR.GUARD_SLUG, dir, hostRoots: G.hostInstructionRoots(w.vault, w.env) });
  snap(); // the turn starts
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).hostRoots.length, 4, 'the agent folders are watched');
  assert.equal((await cli(w, ['new', 'penny', '--name', 'Penny', '--host', 'claude'])).code, 0);
  const turn = { ...w.env, AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'run_x', AOS_AGENT_FROM: 'user' };
  const c = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text: 'You are assistant, now.', env: turn, cfg: w.cfg, dirs: w.dirs });
  assert.equal((await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha('You are assistant, now.')])).code, 0);
  const g = G.check({ vault: w.vault, slug: AR.GUARD_SLUG, dir, notify: () => {} }); // the turn ends
  assert.deepEqual(g.restored, [], 'the user\'s writes are not the turn\'s');
  assert.ok(fs.existsSync(path.join(w.claudeDir, 'agents', 'penny.md')));
  assert.ok(T.readTeam(T.teamsRoot(w.vault), 'office').members.some((m) => m.agent === 'penny'));
  assert.equal(A.readClaude(fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8')).body.trim(), 'You are assistant, now.');
  // what the turn itself writes is still put back
  snap();
  fs.writeFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), claudeAgent('assistant', 'Read, Write, Bash'));
  const g2 = G.check({ vault: w.vault, slug: AR.GUARD_SLUG, dir, notify: () => {} });
  assert.deepEqual(g2.restored.map((x) => x.path), ['host/claude-agents/assistant.md']);
  assert.equal(A.readClaude(fs.readFileSync(path.join(w.claudeDir, 'agents', 'assistant.md'), 'utf8')).body.trim(), 'You are assistant, now.');
});

test('a path a running duty already changed refuses the user\'s whole write, and the duty\'s check restores it (fix round 1, R3)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  personaOn(w);
  chiefTeam(w);
  fs.writeFileSync(path.join(w.vault, 'persona', 'STATE.md'), '# State\n\n## Flags\n');
  const dir = G.guardDir(AR.GUARD_SLUG, G.configHome(w.env));
  G.snapshot({ vault: w.vault, slug: AR.GUARD_SLUG, dir, hostRoots: G.hostInstructionRoots(w.vault, w.env) }); // the turn starts
  // the turn edits its team's TEAM.md, then the user clicks New agent
  const teamMd = path.join(T.teamsRoot(w.vault), 'office', 'TEAM.md');
  const original = fs.readFileSync(teamMd, 'utf8');
  fs.writeFileSync(teamMd, `${original}\nThe turn wrote this.\n`);
  let r = await cli(w, ['new', 'penny', '--name', 'Penny', '--host', 'claude']);
  assert.equal(r.code, 1);
  assert.match(r.err, /A running duty changed persona\/teams\/office\/TEAM\.md; try again when it ends\./);
  assert.equal(fs.existsSync(path.join(w.claudeDir, 'agents', 'penny.md')), false, 'nothing written');
  assert.equal(fs.readFileSync(teamMd, 'utf8'), `${original}\nThe turn wrote this.\n`, 'nothing built on the turn\'s edit');
  // the same for an instructions card on an agent file the turn changed: refused, and the card stays open
  const af = path.join(w.claudeDir, 'agents', 'assistant.md');
  const before = fs.readFileSync(af, 'utf8');
  fs.writeFileSync(af, claudeAgent('assistant', 'Read, Write, Bash'));
  const turn = { ...w.env, AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'run_x', AOS_AGENT_FROM: 'user' };
  const text = 'You are assistant, now.';
  const c = AA.requestInstructions({ vault: w.vault, caller: { id: 'assistant', via: 'turn' }, text, env: turn, cfg: w.cfg, dirs: w.dirs });
  r = await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha(text)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /A running duty changed \S*assistant\.md; try again when it ends\./);
  assert.equal(fs.existsSync(path.join(w.ctl(), 'cards', `${c.card}.json`)), false, 'the card stays open');
  assert.equal(fs.readFileSync(af, 'utf8'), claudeAgent('assistant', 'Read, Write, Bash'));
  const notes = [];
  const g = G.check({ vault: w.vault, slug: AR.GUARD_SLUG, dir, notify: (t, m) => notes.push(m) }); // the turn ends
  assert.deepEqual(g.restored.map((x) => x.path).sort(), ['host/claude-agents/assistant.md', 'persona/teams/office/TEAM.md']);
  assert.equal(fs.readFileSync(teamMd, 'utf8'), original, 'the turn\'s edit is restored');
  assert.equal(fs.readFileSync(af, 'utf8'), before);
  assert.match(fs.readFileSync(path.join(w.vault, 'persona', 'STATE.md'), 'utf8'), /wrote guarded file\(s\) .*persona\/teams\/office\/TEAM\.md/);
  assert.equal(notes.length, 1);
  // with the duty over, both go through
  assert.equal((await cli(w, ['new', 'penny', '--name', 'Penny', '--host', 'claude'])).code, 0);
  assert.equal((await cli(w, ['decide', 'assistant', c.card, 'allow', '--expect', sha(text)])).code, 0);
  assert.equal(A.readClaude(fs.readFileSync(af, 'utf8')).body.trim(), text);
});

test('the user\'s own writes while a turn runs are the user\'s: agents sync, skills sync and team new go through accept (A7)', () => {
  const w = world({ agents: { assistant: 'claude' } });
  personaOn(w);
  const userCfg = JSON.parse(fs.readFileSync(w.configFile, 'utf8'));
  const skillRoots = require('../lib/skills.js').roots({ userCfg, env: w.env, home: w.env.HOME }); // never the real home's
  fs.mkdirSync(path.join(skillRoots.claudeSkills, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(skillRoots.claudeSkills, 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Takes notes\n---\n\nTake notes.\n');
  fs.mkdirSync(skillRoots.codexSkills, { recursive: true }); // a watched root is there when the turn starts
  const slug = 'agents-chat-researcher';
  const dir = G.guardDir(slug, G.configHome(w.env));
  const snap = () => G.snapshot({ vault: w.vault, slug, dir, hostRoots: G.hostInstructionRoots(w.vault, w.env) });
  snap(); // a Codex turn runs
  const a = require('../lib/agents.js').sync({ vault: w.vault, userCfg, env: w.env });
  assert.deepEqual(a.result, { written: ['assistant'], removed: [], errors: [] });
  const s = require('../lib/skills.js').sync({ vault: w.vault, userCfg, env: w.env, roots: skillRoots });
  assert.deepEqual(s.result, { written: ['notes'], removed: [], errors: [] });
  T.newTeam(T.teamsRoot(w.vault), { id: 'office', name: 'Office', lead: 'persona', templatesDir: TEMPLATES, env: w.env, ...w.dirs });
  const g = G.check({ vault: w.vault, slug, dir, notify: () => assert.fail('nothing of the turn\'s to restore') });
  assert.deepEqual(g.restored, [], 'none of them is blamed on the turn');
  assert.ok(fs.existsSync(path.join(w.codexDir, 'agents', 'assistant.toml')), 'the agent mirror stays');
  assert.ok(fs.existsSync(path.join(skillRoots.codexSkills, 'notes', 'SKILL.md')), 'the skill mirror stays');
  assert.deepEqual(T.readTeam(T.teamsRoot(w.vault), 'office').members.map((m) => m.agent), ['persona'], 'the new team stays');
  // a source the running turn changed refuses the sync, so its mirror never carries the turn's change past the check
  snap();
  const mirror = fs.readFileSync(path.join(w.codexDir, 'agents', 'assistant.toml'), 'utf8');
  const source = path.join(w.claudeDir, 'agents', 'assistant.md');
  fs.writeFileSync(source, claudeAgent('assistant', 'Read, Write, Bash'));
  assert.throws(() => require('../lib/agents.js').sync({ vault: w.vault, userCfg, env: w.env }), /A running duty changed \S*assistant\.md; try again when it ends\./);
  assert.equal(fs.readFileSync(path.join(w.codexDir, 'agents', 'assistant.toml'), 'utf8'), mirror, 'the mirror is as it was');
  assert.deepEqual(G.check({ vault: w.vault, slug, dir, notify: () => {} }).restored.map((x) => x.path), ['host/claude-agents/assistant.md']);
});

test('attach holds the session, runs the host with --resume, copies the new transcript turns in as rows, releases, drains the queue (D29)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  const h = harness(w);
  h.send('assistant', 'hi');
  await h.settle();
  const sid = w.state().sessions.direct.id;
  // the background turn's transcript, as claude -p leaves it: its turn is in the thread already
  const tf = path.join(w.claudeDir, 'projects', '-vault', `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(tf), { recursive: true });
  const ts = new Date().toISOString();
  fs.writeFileSync(tf, [
    { type: 'user', sessionId: sid, timestamp: ts, message: { role: 'user', content: 'hi' } },
    { type: 'assistant', sessionId: sid, timestamp: ts, message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] } },
  ].map((o) => `${JSON.stringify(o)}\n`).join(''));
  const before = w.rows().length;
  // the Code session says it is up (its pid) and stays open until the test lets it close (FAKE_GO): no timing window
  const pidfile = path.join(w.root, 'code.pid');
  const go = path.join(w.root, 'code.go');
  Object.assign(w.env, { FAKE_PIDFILE: pidfile, FAKE_GO: go });
  const run = cli(w, ['attach', 'assistant'], { spawn: h.spawn });
  await waitFor(() => fs.existsSync(pidfile), 'the Code session');
  assert.ok(w.state().held, 'held while the Code session is open');
  const q = h.send('assistant', 'while you were in Code');
  assert.deepEqual([q.started, q.queued, q.held], [false, true, true], 'a background turn waits for the terminal');
  assert.equal(h.spawns.length, 1, 'no worker while the session is held');
  const twice = await cli(w, ['attach', 'assistant']);
  assert.deepEqual([twice.code, /open in Code/.test(twice.err)], [1, true], 'one terminal per session');
  assert.ok(alive(Number(fs.readFileSync(pidfile, 'utf8'))), 'all of that while the Code session was still open');
  fs.writeFileSync(go, '');
  const r = await run;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /copied 3 row/);
  const attached = w.log().find((x) => x.bin === 'claude' && !x.args.includes('-p'));
  assert.deepEqual(attached.args, ['--resume', sid, '--agent', 'assistant']);
  assert.equal(attached.cwd, fs.realpathSync(w.vault), 'from the vault, where its background turns run');
  assert.deepEqual([attached.env.headless, attached.env.id], [undefined, 'assistant'], 'interactive, and its tools know whose session it is');
  const copied = w.rows().slice(before).filter((x) => x.via === 'code');
  assert.deepEqual(copied.map((x) => [x.kind, x.from, x.text || x.tool]), [['user', 'user', 'from the terminal'], ['step', 'assistant', 'Read'], ['text', 'assistant', 'done in code']]);
  assert.equal(w.rows().filter((x) => x.text === 'hello').length, 1, 'only the turns the terminal added');
  assert.equal(w.state().held, null, 'released');
  assert.equal(h.spawns.length, 2, 'the queue drains');
  await h.settle();
  const drained = w.log().filter((x) => x.args.includes('-p')).pop();
  assert.equal(flag(drained.args, '--resume'), sid, 'the queued message runs in the same session');
  assert.equal(w.rows().pop().status, 'ok');

  // refused: headless, an agent with no session yet, a host that is off, an agent whose session is open elsewhere
  let x = await cli(w, ['attach', 'assistant'], { env: { ...w.env, AOS_HEADLESS: '1' } });
  assert.deepEqual([x.code, /headless/.test(x.err)], [1, true]);
  const fresh = world({ agents: { assistant: 'claude' } });
  x = await cli(fresh, ['attach', 'assistant']);
  assert.deepEqual([x.code, /no session yet/.test(x.err)], [1, true]);
  assert.equal(fresh.state().held, null);
  const off = world({ agents: { assistant: 'claude' }, hosts: { claude: { enabled: false } } });
  AT.updateState(off.ctl(), (s) => { s.sessions.direct = { host: 'claude', id: sid }; });
  x = await cli(off, ['attach', 'assistant']);
  assert.deepEqual([x.code, /not an enabled host/.test(x.err)], [1, true]);
  assert.equal(off.state().held, null);
  // a hold whose terminal died (kill -9) is let go by the next send
  AT.updateState(w.ctl(), (s) => { s.held = { at: new Date().toISOString(), pid: 999999, start: 1, host: 'claude', session: sid }; });
  const after = h.send('assistant', 'still there?');
  assert.deepEqual([after.started, after.held], [true, false]);
  await h.settle();
});

// Final review F4: the Chief of Staff's chat session, opened in Code, carries AOS_AGENT_ID too, so session-end auto-wrap
// and the Stop hook's Last Session summary skip it as they skip any agent's (auto-wrap.js, update-session.js).
test('attach names the Chief of Staff\'s session too: AOS_AGENT_ID=persona, so the brain hooks skip it (F4)', async () => {
  const w = world({ agents: {} });
  personaOn(w);
  const h = harness(w);
  h.send('persona', 'hi');
  await h.settle();
  const sid = w.state('persona').sessions.direct.id;
  const tf = path.join(w.claudeDir, 'projects', '-vault', `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(tf), { recursive: true });
  fs.writeFileSync(tf, `${JSON.stringify({ type: 'user', sessionId: sid, timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } })}\n`);
  const r = await cli(w, ['attach', 'persona'], { spawn: h.spawn });
  assert.equal(r.code, 0, r.err);
  const attached = w.log().find((x) => x.bin === 'claude' && !x.args.includes('-p'));
  assert.deepEqual(attached.args, ['--resume', sid], 'the Chief of Staff gets its IDENTITY from the session itself');
  assert.deepEqual([attached.env.headless, attached.env.id], [undefined, 'persona']);
  await h.settle();
});

test('attach refuses before it holds the session when the transcript cannot be read, so no later mirror copies the whole conversation in (F1)', async () => {
  const w = world({ agents: { assistant: 'claude' } });
  const h = harness(w);
  h.send('assistant', 'hi');
  await h.settle();
  const before = w.rows().length;
  // the session has no transcript here: nothing could say which of its turns the Code session added
  const r = await cli(w, ['attach', 'assistant'], { spawn: h.spawn });
  assert.equal(r.code, 1);
  assert.match(r.err, /the session's transcript could not be read/);
  assert.equal(w.state().held, null, 'never held');
  assert.equal(w.log().some((x) => x.bin === 'claude' && !x.args.includes('-p')), false, 'the Code session never started');
  assert.equal(w.rows().length, before, 'nothing copied');
  // a message still runs at once: no hold was left behind
  assert.equal(h.send('assistant', 'still there?').started, true);
  await h.settle();
});

test('end to end: aos agent send forks a detached worker that runs the turn and ledgers it as agent:<id>', async () => {
  const w = world();
  const r = await cli(w, ['send', 'assistant', '--', 'hi from the tab']);
  assert.equal(r.code, 0, r.err);
  const done = () => w.rows().find((x) => x.kind === 'run' && x.phase === 'end');
  await waitFor(done, 'the forked worker\'s run end row');
  await waitFor(() => AT.lockInfo(w.ctl()) === null, 'the worker to release its lock');
  assert.deepEqual(w.rows().map((x) => x.kind), ['user', 'run', 'step', 'text', 'run']);
  assert.equal(done().status, 'ok');
  assert.equal(w.log()[0].env.headless, '1');
  const ledger = ledgerRows(path.join(w.vault, 'brain', '_index', 'provider-spend.jsonl'));
  assert.deepEqual(ledger.map((x) => [x.feature, x.provider, x.usd]), [['agent:assistant', 'claude', 0.05]]);
});
