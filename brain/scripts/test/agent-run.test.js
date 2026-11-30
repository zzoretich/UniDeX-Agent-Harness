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

// This file's own ledger: recordSpend writes into the vault paths.js resolved first, and the suite's shared temp vault
// is used by every other test file at once.
const LEDGER_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-ledger-'));
fs.mkdirSync(path.join(LEDGER_VAULT, 'brain', '_index'), { recursive: true });
fs.writeFileSync(path.join(LEDGER_VAULT, 'brain', 'config.json'), JSON.stringify({ provider: 'none' }));
process.env.AOS_VAULT = LEDGER_VAULT;

const AR = require('../lib/agent-run.js');
const AT = require('../lib/agent-threads.js');
const SL = require('../sdk/lib/spend-ledger.js');
const { GUARDED } = require('../lib/write-areas.js');
const { claudeAgent, world, harness, cli, waitFor, flag } = require('./agent-world.js');

const ledgerRows = (file = SL.SPEND_PATH) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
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
  for (const t of ['agent_ask', 'agent_read']) assert.ok(list.includes(`mcp__plugin_agenticos_agenticos__${t}`), `its handoff tool ${t} needs no card (D22)`);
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
  assert.match(one.args[1], /^From agent:persona \(ref h_1\)\. Your last message in this turn goes back as your answer/);
  assert.match(one.args[1], /\n\nsummarise the inbox$/);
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
  assert.match(back.args[1], /assistant answered your handoff \(ref h_9\) after agent_ask stopped waiting\. Tell the user/);
  assert.match(back.args[1], /\n\nhello$/);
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
  assert.deepEqual(answers.map((r) => [r.ref, r.status, r.text, r.from]), [['h_dead', 'killed', 'The turn ended before it answered.', 'agent:assistant']]);
  assert.ok(rows.indexOf(answers[0]) < rows.findIndex((r) => r.text === 'are you there?'), 'the answer comes before the next message');
  // agent_ask had stopped waiting: the answer is the Chief of Staff's report-back turn
  const mine = w.rows('persona');
  assert.deepEqual(mine.map((r) => r.kind), ['answer', 'run', 'step', 'text', 'run']);
  assert.deepEqual([mine[0].ref, mine[0].status, mine[2 + 2].status], ['h_dead', 'killed', 'ok']);
  assert.equal(w.state('persona').asks.h_dead, undefined, 'the late mark is cleared');
  assert.match(w.log().filter((l) => l.env.id === 'persona').pop().args[1], /assistant's turn on your handoff \(ref h_dead\) ended killed after agent_ask stopped waiting/);
  // a worker that wrote its answer and died before it let go of the lock: the reaper adds no second one
  AT.appendRow(w.dir(), { kind: 'answer', from: 'agent:assistant', ref: 'h_once', text: 'done', status: 'ok' });
  fs.writeFileSync(path.join(w.ctl(), 'running.json'), JSON.stringify({ pid: 999999, start: 1, run: 'run_once', input: { kind: 'asked', from: 'agent:persona', ref: 'h_once' } }));
  const info = AR.reapIfDead(AR.pathsFor(w.vault, 'assistant', w.env));
  assert.equal(info.run, 'run_once');
  assert.equal(info.owed, undefined);
  assert.equal(w.rows().filter((r) => r.kind === 'answer' && r.ref === 'h_once').length, 1);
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
