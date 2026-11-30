'use strict';
// lib/agent-run.js and agent.js (spec 2026-11-29-agents-chat §4.2, D10-D12, D21, D24): a chat turn end to end against fake
// claude and codex binaries that print a stream-json / exec --json turn, so every path runs for free: the queue and its one
// worker, a dead worker's lock, stop, the caps and the ledger, the host-off card, the allowlist, the Chief of Staff and its
// trust-file guard on Codex, a Codex refusal, and a forged lock that must never get a process signalled. The worker runs in
// this process (startTurn's spawn is injected and deferred a tick, as a real fork is) except in the one end-to-end test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');

// This file's own ledger: recordSpend writes into the vault paths.js resolved first, and the suite's shared temp vault
// is used by every other test file at once.
const LEDGER_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-ledger-'));
fs.mkdirSync(path.join(LEDGER_VAULT, 'brain', '_index'), { recursive: true });
fs.writeFileSync(path.join(LEDGER_VAULT, 'brain', 'config.json'), JSON.stringify({ provider: 'none' }));
process.env.AOS_VAULT = LEDGER_VAULT;

const AR = require('../lib/agent-run.js');
const AT = require('../lib/agent-threads.js');
const SL = require('../sdk/lib/spend-ledger.js');
const { deepMerge, DEFAULTS } = require('../lib/config.js');
const { GUARDED } = require('../lib/write-areas.js');
const { main } = require('../agent.js');

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const at = (f) => { const i = args.indexOf(f); return i === -1 ? null : args[i + 1]; };
const e = process.env;
fs.appendFileSync(e.FAKE_ARGS_LOG, JSON.stringify({ bin: 'claude', args, cwd: process.cwd(), env: { headless: e.AOS_HEADLESS, id: e.AOS_AGENT_ID, run: e.AOS_AGENT_RUN, chain: e.AOS_AGENT_CHAIN, hops: e.AOS_AGENT_HOPS, from: e.AOS_AGENT_FROM, mcpTimeout: e.MCP_TOOL_TIMEOUT, keepCwd: e.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR } }) + '\\n');
const sid = at('--resume') || at('--session-id') || 'none';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid });
if (e.FAKE_MODE === 'symlink') { // the turn swaps its thread for a link to another file: the next row must not land there
  const t = require('path').join(process.cwd(), 'persona', 'agents', e.AOS_AGENT_ID, 'thread.jsonl');
  fs.unlinkSync(t); fs.symlinkSync(e.FAKE_TARGET, t);
}
if (e.FAKE_MODE === 'trap') process.on('SIGTERM', () => process.exit(0)); // a host that exits cleanly when stopped
if (e.FAKE_MODE === 'hang' || e.FAKE_MODE === 'trap') { fs.writeFileSync(e.FAKE_PIDFILE, String(process.pid)); setInterval(() => {}, 1 << 30); return; }
out({ type: 'assistant', session_id: sid, message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'notes.md' } }] } });
out({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: e.FAKE_REPLY || 'hello' }] } });
out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, total_cost_usd: 0.05, usage: { input_tokens: 10, output_tokens: 5 } });
`;
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
const e = process.env;
fs.appendFileSync(e.FAKE_ARGS_LOG, JSON.stringify({ bin: 'codex', args, cwd: process.cwd(), stdin, env: { headless: e.AOS_HEADLESS, id: e.AOS_AGENT_ID, run: e.AOS_AGENT_RUN, chain: e.AOS_AGENT_CHAIN, hops: e.AOS_AGENT_HOPS } }) + '\\n');
const r = args.indexOf('resume');
const tid = r === -1 ? '0199c0de-0000-4000-8000-0000000000aa' : args[r + 1];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'thread.started', thread_id: tid });
if (e.FAKE_MODE === 'decline') {
  out({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'rm -rf build', status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'rm -rf build', aggregated_output: '', status: 'declined' } });
  out({ type: 'item.completed', item: { id: 'c2', type: 'command_execution', command: 'rm -r build', aggregated_output: '', status: 'declined' } });
}
// a Chief of Staff turn that rewrites a trust file: -C is persona/agents/persona, so persona/ is two folders up
if (e.FAKE_MODE === 'trust') fs.writeFileSync(path.join(args[args.indexOf('-C') + 1], '..', '..', 'repos.json'), '{"repos":["elsewhere"]}\\n');
out({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: e.FAKE_REPLY || 'hello' } });
out({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } });
`;

const claudeAgent = (id, tools = 'Read, Grep') => `---\nname: ${id}\ndescription: ${id} helps\ntools: ${tools}\n---\n\nYou are ${id}.\n`;
const codexAgent = (id) => `name = "${id}"\ndescription = "${id} helps"\ndeveloper_instructions = "You are ${id}."\n`;

/**
 * A vault, both hosts' folders, a config home and the fakes. agents: { id: 'claude' | 'codex' | 'both' | { claude?, codex? } }.
 * hosts and cfg merge over the defaults; cfg is what loadConfig() would return for this world. HOME is a temp folder, so
 * duty-guard's host instruction roots never reach the real home.
 */
function world({ agents = { assistant: 'claude' }, hosts = {}, cfg: extra = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-'));
  const vault = path.join(root, 'vault');
  const claudeDir = path.join(root, 'claude');
  const codexDir = path.join(root, 'codex');
  const fakebin = path.join(root, 'fakebin');
  const home = path.join(root, 'home');
  for (const d of [path.join(vault, 'brain', '_index'), path.join(vault, 'persona'), path.join(claudeDir, 'agents'), path.join(codexDir, 'agents'), fakebin, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(vault, 'brain', 'config.json'), JSON.stringify({ provider: 'none' }));
  for (const [name, src] of [['claude', FAKE_CLAUDE], ['codex', FAKE_CODEX]]) fs.writeFileSync(path.join(fakebin, name), src, { mode: 0o755 });
  for (const [id, kind] of Object.entries(agents)) {
    const files = typeof kind === 'object' ? kind : {
      claude: kind === 'claude' || kind === 'both' ? claudeAgent(id) : null,
      codex: kind === 'codex' || kind === 'both' ? codexAgent(id) : null,
    };
    if (files.claude) fs.writeFileSync(path.join(claudeDir, 'agents', `${id}.md`), files.claude);
    if (files.codex) fs.writeFileSync(path.join(codexDir, 'agents', `${id}.toml`), files.codex);
  }
  const h = {
    claude: { enabled: true, bin: path.join(fakebin, 'claude'), ...(hosts.claude || {}) },
    codex: { enabled: true, bin: path.join(fakebin, 'codex'), home: codexDir, ...(hosts.codex || {}) },
  };
  const user = { vault, hosts: h, ...extra };
  const configFile = path.join(root, 'agenticos.json');
  fs.writeFileSync(configFile, JSON.stringify(user));
  const argsLog = path.join(root, 'args.jsonl');
  const env = { ...process.env, HOME: home, AOS_VAULT: vault, AOS_CONFIG: configFile, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, FAKE_ARGS_LOG: argsLog };
  delete env.NODE_OPTIONS; // the suite's preload is a relative path, and the fakes run from the vault
  delete env.AOS_HEADLESS;
  const cfg = deepMerge(DEFAULTS, user);
  const dirs = { claudeDir, codexDir };
  const log = () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const dir = (id = 'assistant') => AT.threadDir(vault, id);
  const ctl = (id = 'assistant') => AT.approvalDir(id, env);
  const rows = (id = 'assistant') => AT.readRows(dir(id)).rows;
  const state = (id = 'assistant') => AT.readState(ctl(id));
  return { root, vault, claudeDir, codexDir, configFile, env, cfg, dirs, log, dir, ctl, rows, state };
}

/** startTurn with the worker run in this process: spawn starts runWorker on the next tick (a real fork takes longer
 *  still), and settle() awaits every worker started. */
function harness(w, extraDeps = {}) {
  const workers = [];
  const spawns = [];
  const deps = { cfg: w.cfg, dirs: w.dirs, loggedIn: async () => true, guardNotify: () => {}, ...extraDeps };
  const spawn = (bin, args, opts) => {
    spawns.push({ bin, args, opts });
    workers.push(new Promise((resolve) => setImmediate(() => resolve(AR.runWorker(w.vault, args[args.indexOf('--worker') + 1], { env: opts.env, deps })))));
    return { unref() {}, on() {} };
  };
  const send = (id, text, input = {}) => AR.startTurn(w.vault, id, { text, ...input }, { env: w.env, spawn, cfg: w.cfg, dirs: w.dirs });
  const settle = async () => { while (workers.length) await workers.shift(); };
  return { send, settle, spawn, spawns, deps };
}

function cli(w, argv, opts = {}) {
  const out = [];
  const err = [];
  const run = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), env: w.env, vault: w.vault, cfg: w.cfg, ...opts });
  return Promise.resolve(run).then((code) => ({ code, out: out.join(''), err: err.join('') }));
}

async function waitFor(fn, what, ms = 15000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const ledgerRows = (file = SL.SPEND_PATH) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const flag = (args, f) => args[args.indexOf(f) + 1];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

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
  assert.equal(one.args[1], 'hi there');
  assert.deepEqual([flag(one.args, '--agent'), flag(one.args, '--permission-mode'), flag(one.args, '--max-budget-usd')], ['assistant', 'default', '1.00']);
  assert.ok(flag(one.args, '--allowedTools').split(',').includes('Edit(persona/agents/assistant/**)'));
  assert.equal(flag(one.args, '--disallowedTools'), 'Edit(persona/agents/assistant/thread.jsonl),Write(persona/agents/assistant/thread.jsonl)');
  assert.equal(one.cwd, fs.realpathSync(w.vault), 'claude runs from the vault so relative allow rules resolve');
  // MCP_TOOL_TIMEOUT: a user-started turn's approval card may wait its full 24 h (agents-chat D28), plus five minutes;
  // CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: every Bash call starts at the vault root, where no agent writes
  assert.deepEqual(one.env, { headless: '1', id: 'assistant', run: rows[1].run, chain: 'assistant', hops: '0', from: 'user', mcpTimeout: String(24 * 3600000 + 5 * 60000), keepCwd: '1' });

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
  assert.deepEqual(w.log().map((l) => l.args[1]), ['first', 'second']);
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
    'mcp__plugin_agenticos_agenticos__recall', 'mcp__plugin_agenticos_agenticos__memory_search', 'mcp__plugin_agenticos_agenticos__memory_read', 'Bash(git status --short)']) {
    assert.ok(list.includes(want), `missing ${want}`);
  }
  for (const never of ['Write', 'Bash', 'Edit', 'Edit(notes/**)']) assert.equal(list.includes(never), false, `has ${never}`);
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
    'Write(**)', 'Edit(notes/**)', 'Write(*.md)', 'Write(todo.md)', 'Write(persona/IDENTITY.md)', 'Edit(persona/ledger.jsonl)', 'Write(persona/repos.json)', 'Edit(CLAUDE.md)',
    'Write(Persona/Identity.md)', 'Write(persona/agents/researcher/MEMORY.md)', 'Write(persona/agents/researcher)', 'Write(persona/agents/assistant/thread.jsonl)',
    'Write(persona/agents/assistant)', 'Write(persona/groups/crew/thread.jsonl)', 'Write(persona/assistant/IDENTITY.md)', 'Write(persona/assistant)', 'Write(persona/researcher/notes.md)', 'Write(brain/scripts/lib/x.js)',
    'Write(brain/routines/x.md)', 'Write(brain/memory/feedback/rule.md)', 'Write(brain/memory)', 'Write(.claude/settings.json)', 'Write(notes/../persona/IDENTITY.md)',
    `Write(/${path.join(w.vault, 'persona', 'IDENTITY.md')})`, `Write(/${w.ctl()}/allow.json)`, `Write(/${path.dirname(w.configFile)})`, `Write(/${w.root})`, 'Write(//)', 'Write(/persona/IDENTITY.md)',
    'Write(notes/[ab].md)', 'Write(!notes/x.md)', 'Write()', 'not a rule!', 42];
  fs.mkdirSync(w.ctl(), { recursive: true });
  fs.writeFileSync(path.join(w.ctl(), 'allow.json'), JSON.stringify([...keep, ...drop]));
  const list = AR.allowedFor(w.vault, 'assistant', 'claude', { env: w.env, dirs: w.dirs });
  for (const r of keep) assert.ok(list.includes(r), `dropped ${r}`);
  for (const r of drop) assert.equal(list.includes(r), false, `kept ${r}`);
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
  assert.equal(one.args[1], '<context>\nSTATE:\nFocus: the launch.\n</context>\n\nwhat is on today?');
  assert.equal(flag(one.args, '--disallowedTools'), 'Edit(persona/agents/persona/thread.jsonl),Write(persona/agents/persona/thread.jsonl)');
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
  assert.ok(list.includes('Read'));
  for (const g of GUARDED) {
    const p = g.replace(/\/$/, '');
    assert.equal(list.some((r) => r.includes(`/${p}`) || r.includes(`(${p}`)), false, `a rule names ${g}`);
  }
  for (const never of ['Write', 'Edit', 'Bash']) assert.equal(list.includes(never), false);
  assert.deepEqual(AR.deniedFor('persona'), ['Edit(persona/agents/persona/thread.jsonl)', 'Write(persona/agents/persona/thread.jsonl)']);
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
  assert.equal(fs.existsSync(path.join(path.dirname(w.configFile), 'agenticos-duty-guard', 'agents-chat')), false, 'the snapshot is gone');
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
  assert.equal(one.args[1], 'From agent:persona (ref k1):\n\nsummarise the inbox');
  const user = w.rows()[0];
  assert.deepEqual([user.kind, user.from, user.ref], ['user', 'agent:persona', 'k1']);
  assert.throws(() => h.send('assistant', 'x', { from: 'boss' }), /bad --from/);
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
