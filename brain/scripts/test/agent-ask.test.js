'use strict';
// lib/agent-ask.js and its MCP tools (spec 2026-11-29-agents-chat §4.4, D8, D22, D24, D25, D27, D31): the Chief of Staff
// hands work to an agent with agent_ask and reads its thread with agent_read; an agent turn adds a to-do with todo_add and
// a notification with notify_post. The tools run through the SDK client against the real server, whose agent_ask starts a
// real detached worker running the fake claude (agent-world.js, which answers "done" here), so a handoff round-trips as it
// does live; the library is called in-process, with the harness's worker, for the edges.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// This file's own ledger: recordSpend writes into the vault paths.js resolved first (agent-run.test.js says why).
const LEDGER_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ask-ledger-'));
fs.mkdirSync(path.join(LEDGER_VAULT, 'brain', '_index'), { recursive: true });
fs.writeFileSync(path.join(LEDGER_VAULT, 'brain', 'config.json'), JSON.stringify({ provider: 'none' }));
process.env.AOS_VAULT = LEDGER_VAULT;

const AK = require('../lib/agent-ask.js');
const AR = require('../lib/agent-run.js');
const AM = require('../lib/agent-manage.js');
const AT = require('../lib/agent-threads.js');
const NT = require('../lib/notifications.js');
const { world, harness, cli, waitFor, withClient } = require('./agent-world.js');

/** The env of the Chief of Staff's own chat turn, as the worker sets it on its host (and so on this MCP server). */
const CHIEF_TURN = { AOS_HEADLESS: '1', AOS_AGENT_ID: 'persona', AOS_AGENT_RUN: 'run_chief', AOS_AGENT_CHAIN: 'persona', AOS_AGENT_HOPS: '0', AOS_AGENT_FROM: 'user' };
const AGENT_TURN = { AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'run_a', AOS_AGENT_CHAIN: 'assistant', AOS_AGENT_HOPS: '0', AOS_AGENT_FROM: 'user' };

function chiefWorld(opts = {}) {
  const w = world({ agents: { assistant: 'claude', researcher: 'claude' }, ...opts });
  w.env.FAKE_REPLY = 'done';
  return w;
}
const on = (w) => fs.writeFileSync(path.join(w.vault, 'persona', 'IDENTITY.md'), 'You are Chief, the Chief of Staff.\n');
const call = (client, name, args) => client.callTool({ name, arguments: args });
const textOf = (res) => res.content[0].text;
const refOf = (res) => (/\(ref (h_[0-9a-z]+)\)/.exec(textOf(res)) || [])[1];
const idle = (w, id = 'assistant') => waitFor(() => AT.lockInfo(w.ctl(id)) === null && !w.state(id).spawning, `${id}'s worker to finish`);

test('the Chief of Staff asks: ask, asked and answer rows joined by ref; the answer comes back', async () => {
  const w = chiefWorld();
  // a long thread to read, with a torn line in its tail
  const rdir = w.dir('researcher');
  for (let i = 0; i < 60; i++) AT.appendRow(rdir, { kind: 'text', from: 'researcher', text: `line ${i}` });
  fs.appendFileSync(path.join(rdir, 'thread.jsonl'), '{"kind":"text","text":"cut sho');
  AT.appendRow(rdir, { kind: 'text', from: 'researcher', text: 'the last\nline' });

  await withClient(w, CHIEF_TURN, async (client) => {
    const res = await call(client, 'agent_ask', { to: 'assistant', task: 'summarise the inbox' });
    assert.notEqual(res.isError, true, textOf(res));
    const ref = refOf(res);
    assert.match(ref, /^h_[0-9a-z]+$/);
    assert.match(textOf(res), /^assistant answered \(ref h_[0-9a-z]+\):\n\ndone$/);

    const ask = w.rows('persona').find((r) => r.kind === 'ask');
    assert.deepEqual([ask.from, ask.to, ask.task, ask.ref, ask.via], ['persona', 'assistant', 'summarise the inbox', ref, 'turn']);
    const theirs = w.rows();
    assert.deepEqual(theirs.map((r) => r.kind), ['asked', 'run', 'step', 'text', 'run', 'answer'], 'the handoff ran in the receiver\'s own thread (D8)');
    assert.deepEqual([theirs[0].from, theirs[0].ref, theirs[0].text, theirs[0].via], ['agent:persona', ref, 'summarise the inbox', 'turn']);
    const pick = (r) => [r.kind, r.from, r.ref, r.text, r.status, r.via];
    assert.deepEqual(pick(theirs[5]), ['answer', 'agent:assistant', ref, 'done', 'ok', 'turn']);
    await waitFor(() => w.rows('persona').some((r) => r.kind === 'answer'), 'the answer in the Chief of Staff\'s thread');
    assert.deepEqual(w.rows('persona').map(pick), [['ask', 'persona', ref, undefined, undefined, 'turn'], pick(theirs[5])]);
    const [turn] = w.log();
    assert.deepEqual([turn.env.id, turn.env.from, turn.env.chain, turn.env.hops], ['assistant', 'agent:persona', 'persona,assistant', '1']);
    // what a Codex registration forwards, and the host, which only approve reads (a Codex server never sees it: it denies)
    assert.deepEqual(turn.vars, [...AK.AGENT_ENV_VARS, 'AOS_AGENT_HOST'].sort(), 'the worker sets what a Codex registration forwards, and the host');
    assert.equal(AK.AGENT_ENV_VARS.includes('AOS_AGENT_HOST'), false);
    assert.ok(AK.TURN_ENV.includes('AOS_AGENT_HOST'), 'a receiver\'s worker never inherits the asker\'s host');

    // agent_read: compact lines, the last `last` rows
    const read = await call(client, 'agent_read', { id: 'assistant', last: 100 });
    assert.notEqual(read.isError, true, textOf(read));
    const lines = textOf(read).split('\n');
    assert.equal(lines.length, 6);
    assert.match(lines[0], /^\d{4}-\d\d-\d\dT\S+ asked agent:persona: summarise the inbox$/);
    assert.match(lines[3], /^\S+ text assistant: done$/);
    assert.match(lines[5], /^\S+ answer agent:assistant: done$/);
    assert.equal(textOf(await call(client, 'agent_read', { id: 'assistant', last: 2 })).split('\n').length, 2);
    // at most 50 rows, the torn line skipped (not counted in the 50), a row's line breaks folded
    const long = textOf(await call(client, 'agent_read', { id: 'researcher', last: 500 })).split('\n');
    assert.equal(long.length, 50, 'the last 50 rows; the torn line takes no slot');
    assert.match(long[0], /text researcher: line 11$/);
    assert.match(long[49], /text researcher: the last line$/);
    assert.equal(long.some((l) => l.includes('cut sho')), false);
    const none = await call(client, 'agent_read', { id: 'penny' });
    assert.notEqual(none.isError, true);
    assert.match(textOf(none), /penny has no chat yet/);
  });
  await idle(w);
  const st = w.state('persona');
  assert.deepEqual([st.queue, st.asks], [[], undefined], 'answered in time: nothing late, no report-back turn');
});

test('only the Chief of Staff may ask or read', async () => {
  const w = chiefWorld();
  on(w);
  await withClient(w, AGENT_TURN, async (client) => {
    for (const [name, args] of [['agent_ask', { to: 'researcher', task: 'help me' }], ['agent_read', { id: 'researcher' }]]) {
      const res = await call(client, name, args);
      assert.equal(res.isError, true, name);
      assert.match(textOf(res), /only the Chief of Staff/, name);
    }
  });
  // a duty, routine or other headless job is nobody, though the persona is on
  await withClient(w, { AOS_HEADLESS: '1' }, async (client) => {
    const res = await call(client, 'agent_ask', { to: 'researcher', task: 'help me' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /only the Chief of Staff/);
  });
  assert.equal(fs.existsSync(path.join(w.vault, 'persona', 'agents')), false, 'nothing written');
  assert.deepEqual(w.log(), []);
});

test('an interactive session is the Chief of Staff only while the persona is on; its rows say via: session', async () => {
  const w = chiefWorld();
  const vault = w.vault;
  assert.deepEqual(AK.callerOf({ AOS_AGENT_ID: 'assistant', AOS_HEADLESS: '1' }, { vault }), { id: 'assistant', via: 'turn' });
  assert.equal(AK.callerOf({ AOS_AGENT_ID: '../x' }, { vault }), null);
  assert.equal(AK.callerOf({}, { vault }), null, 'the persona is not set up');
  on(w);
  assert.deepEqual(AK.callerOf({}, { vault }), { id: 'persona', via: 'session' });
  assert.equal(AK.callerOf({ AOS_HEADLESS: '1' }, { vault }), null, 'a headless job is never a caller');

  await withClient(w, {}, async (client) => {
    const res = await call(client, 'agent_ask', { to: 'assistant', task: 'what is due this week?' });
    assert.notEqual(res.isError, true, textOf(res));
    const ref = refOf(res);
    assert.match(textOf(res), /\n\ndone$/);
    await waitFor(() => w.rows('persona').some((r) => r.kind === 'answer'), 'the answer in the Chief of Staff\'s thread');
    const handoff = [...w.rows('persona'), ...w.rows()].filter((r) => ['ask', 'asked', 'answer'].includes(r.kind));
    assert.deepEqual(handoff.map((r) => [r.kind, r.ref, r.via]),
      [['ask', ref, 'session'], ['answer', ref, 'session'], ['asked', ref, 'session'], ['answer', ref, 'session']], 'D31: marked via: session');
    assert.deepEqual([w.log()[0].env.chain, w.log()[0].env.hops], ['persona,assistant', '1']);
    assert.match(textOf(await call(client, 'agent_read', { id: 'assistant', last: 1 })), /answer agent:assistant: done$/);
  });
  await idle(w);
  fs.writeFileSync(path.join(w.vault, 'persona', 'DISABLED'), '');
  assert.equal(AK.callerOf({}, { vault }), null);
  await withClient(w, {}, async (client) => {
    for (const [name, args] of [['agent_ask', { to: 'assistant', task: 'again' }], ['agent_read', { id: 'assistant' }]]) {
      const res = await call(client, name, args);
      assert.equal(res.isError, true, name);
      assert.match(textOf(res), /only the Chief of Staff/, name);
    }
  });
  assert.equal(w.rows('persona').filter((r) => r.kind === 'ask').length, 1, 'the refused ask wrote nothing');
});

test('a target already in the chain is refused; hops past maxHops are refused', async () => {
  const w = chiefWorld({ cfg: { agents: { maxHops: 3 } } });
  await withClient(w, { ...CHIEF_TURN, AOS_AGENT_CHAIN: 'persona,assistant', AOS_AGENT_HOPS: '1' }, async (client) => {
    const res = await call(client, 'agent_ask', { to: 'assistant', task: 'and you again' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /assistant is already in this handoff chain \(persona → assistant\)/);
  });
  await withClient(w, { ...CHIEF_TURN, AOS_AGENT_HOPS: '3' }, async (client) => {
    const res = await call(client, 'agent_ask', { to: 'researcher', task: 'one more' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /agents\.maxHops is 3/);
    for (const [to, why] of [['persona', /never hands work to itself/], ['ghost', /no agent named ghost/], ['../x', /agent id/]]) {
      const r = await call(client, 'agent_ask', { to, task: 'hello' });
      assert.equal(r.isError, true, to);
      assert.match(textOf(r), why, to);
    }
  });
  assert.equal(fs.existsSync(path.join(w.vault, 'persona', 'agents')), false, 'a refused ask writes nothing');
  assert.deepEqual(w.log(), []);

  // in-process: one hop under the cap runs, its receiver one hop further; the answer is { status, text, ref }
  const h = harness(w);
  const base = { vault: w.vault, caller: { id: 'persona', via: 'turn' }, to: 'assistant', task: 'the last hop', cfg: w.cfg, dirs: w.dirs, spawn: h.spawn, pollMs: 20 };
  const env = { ...w.env, AOS_AGENT_ID: 'persona', AOS_AGENT_CHAIN: 'persona', AOS_AGENT_HOPS: '2' };
  const r = await AK.ask({ ...base, env });
  await h.settle();
  assert.deepEqual(r, { status: 'answered', text: 'done', ref: r.ref, result: 'ok' });
  assert.deepEqual([w.log()[0].env.chain, w.log()[0].env.hops], ['persona,assistant', '3']);
  await assert.rejects(AK.ask({ ...base, env: { ...env, AOS_AGENT_HOPS: '3' } }), /agents\.maxHops/);
  await assert.rejects(AK.ask({ ...base, env, task: 'x'.repeat(4001) }), /at most 4000/);
  await assert.rejects(AK.ask({ ...base, env, task: '  ' }), /needs a task/);
  await assert.rejects(AK.ask({ ...base, env, caller: { id: 'assistant', via: 'turn' } }), /only the Chief of Staff/);
  await assert.rejects(AK.ask({ ...base, env, caller: null }), /only the Chief of Staff/);
});

test('past askTimeoutSec: started, then the late answer starts a report-back turn for persona', async () => {
  const w = chiefWorld({ cfg: { agents: { askTimeoutSec: 1 } } });
  on(w);
  // the Chief of Staff's session is open in Code (D29), so the report-back input waits in its queue where we can see it: a
  // live hold, this process standing in for the terminal (liveHold lets go of a hold whose process is gone, and then the
  // late answer starts a detached worker that races this test's own runWorker for the input)
  AT.updateState(w.ctl('persona'), (s) => { s.held = { at: new Date().toISOString(), pid: process.pid }; });
  let ref;
  await withClient(w, { ...CHIEF_TURN, FAKE_SLEEP_MS: '3000' }, async (client) => {
    const res = await call(client, 'agent_ask', { to: 'assistant', task: 'a slow job' });
    assert.notEqual(res.isError, true, textOf(res));
    ref = refOf(res);
    assert.match(textOf(res), /^assistant is still working on it \(ref h_[0-9a-z]+\): agent_ask stopped waiting after 1 s/);
    assert.match(textOf(res), /a new turn/);
    assert.equal(w.rows().some((r) => r.kind === 'answer'), false, 'it returned before the answer');
  });
  const late = w.state('persona').asks[ref];
  assert.deepEqual([late.to, late.late], ['assistant', true]);

  const queued = await waitFor(() => w.state('persona').queue.find((q) => q.ref === ref), 'the report-back input in persona\'s queue');
  assert.deepEqual([queued.kind, queued.from, queued.text, queued.status, queued.via], ['answer', 'agent:assistant', 'done', 'ok', 'turn']);
  const held = w.state('persona');
  assert.deepEqual([!!held.held, held.spawning, AT.lockInfo(w.ctl('persona'))], [true, undefined, null], 'the hold stands: no worker of persona\'s starts and takes the input first');
  assert.equal(held.asks[ref], undefined, 'the late mark is cleared');
  const mine = w.rows('persona');
  assert.deepEqual(mine.map((r) => r.kind), ['ask', 'answer'], 'no user row');
  assert.equal(queued.row, mine[1].id, 'the answer row is the queued input');
  assert.equal(w.rows().pop().kind, 'answer');
  await idle(w);

  // the session closes and the queue drains: the report-back turn tells the user
  AT.updateState(w.ctl('persona'), (s) => { s.held = null; });
  const h = harness(w);
  await AR.runWorker(w.vault, 'persona', { env: w.env, deps: h.deps });
  const back = w.log().filter((l) => l.env.id === 'persona').pop();
  assert.match(back.args[1], new RegExp(`assistant answered your handoff \\(ref ${ref}\\) after agent_ask stopped waiting\\. Tell the user`));
  assert.match(back.args[1], /\n\ndone$/);
  const after = w.rows('persona');
  assert.deepEqual(after.map((r) => r.kind), ['ask', 'answer', 'run', 'step', 'text', 'run']);
  assert.equal(after[2].input, after[1].id);
  assert.equal(after.pop().status, 'ok');
});

test('only the receiver answers a handoff: an answer row with the ref from anyone else is not its answer (C1)', async () => {
  const w = chiefWorld({ cfg: { agents: { askTimeoutSec: 30 } } });
  on(w);
  const pidfile = path.join(w.root, 'fake.pid');
  const env = { ...w.env, ...CHIEF_TURN, FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile };
  const asking = AK.ask({ vault: w.vault, caller: { id: 'persona', via: 'turn' }, to: 'assistant', task: 'a long job', env, cfg: w.cfg, dirs: w.dirs, pollMs: 20 });
  await waitFor(() => fs.existsSync(pidfile) && (AT.lockInfo(w.ctl()) || {}).child, 'the receiver\'s hanging host');
  const ref = w.rows('persona').find((r) => r.kind === 'ask').ref;
  // a row another sender forged in the receiver's thread (or the user, or the Chief of Staff itself)
  for (const from of ['agent:researcher', 'user', 'agent:persona']) AT.appendRow(w.dir(), { kind: 'answer', from, ref, text: 'forged', status: 'ok' });
  process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL'); // the turn ends: the receiver's own answer follows
  const r = await asking;
  assert.deepEqual([r.status, r.result, r.text], ['answered', 'killed', 'The agent\'s turn ended before it answered.']);
  await idle(w);
});

test('a receiver whose worker dies is reaped while agent_ask waits: its `killed` answer comes back, not a timeout (C2)', async () => {
  const w = chiefWorld({ cfg: { agents: { askTimeoutSec: 20 } } });
  on(w);
  const pidfile = path.join(w.root, 'fake.pid');
  const env = { ...w.env, ...CHIEF_TURN, FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile };
  const asking = AK.ask({ vault: w.vault, caller: { id: 'persona', via: 'turn' }, to: 'assistant', task: 'a long job', env, cfg: w.cfg, dirs: w.dirs, pollMs: 20 });
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the receiver\'s worker and its hanging host');
  process.kill(lock.pid, 'SIGKILL'); // kill -9 on the worker: nothing of it answers
  process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL');
  const r = await asking;
  assert.deepEqual([r.status, r.result, r.text], ['answered', 'killed', 'The agent\'s turn ended before it answered.']);
  assert.equal(w.rows().find((x) => x.kind === 'run' && x.phase === 'end' && x.run === lock.run).status, 'killed');
  assert.equal(AT.lockInfo(w.ctl()), null, 'the dead lock is gone');
  const answers = (id) => w.rows(id).filter((x) => x.kind === 'answer').map((x) => [x.ref, x.from, x.status]);
  assert.deepEqual(answers('assistant'), [[r.ref, 'agent:assistant', 'killed']]);
  assert.deepEqual(answers('persona'), [[r.ref, 'agent:assistant', 'killed']], 'delivered to the asker once');
});

test('a lock that cannot be removed never makes agent_ask spin: each look still waits its poll and the deadline holds (J2)', async () => {
  const w = chiefWorld({ cfg: { agents: { askTimeoutSec: 1 } } });
  on(w);
  // the receiver's running.json is a folder, long stale: it reads as dead at every look, and its unlink always fails
  const lock = path.join(w.ctl(), 'running.json');
  fs.mkdirSync(lock, { recursive: true });
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const h = harness(w);
  const real = AR.reapAgent;
  let looks = 0;
  let reaps = 0;
  AR.reapAgent = (...args) => {
    looks++;
    if (looks > 200) throw new Error('the poll spins'); // breaks a spin, so a regression fails here instead of hanging
    const r = real(...args);
    if (r) reaps++;
    return r;
  };
  const t0 = Date.now();
  let r;
  try {
    r = await AK.ask({ vault: w.vault, caller: { id: 'persona', via: 'turn' }, to: 'assistant', task: 'a job', env: { ...w.env, ...CHIEF_TURN }, cfg: w.cfg, dirs: w.dirs, spawn: h.spawn, pollMs: 100 });
  } finally { AR.reapAgent = real; }
  assert.ok(reaps > 0, 'the unremovable lock was reaped at a look');
  assert.ok(looks <= 15, `one look per poll over the 1 s wait, not ${looks}`);
  assert.equal(r.status, 'started', 'the deadline still ends the wait');
  assert.ok(Date.now() - t0 >= 1000);
  assert.equal(h.spawns.length, 0, 'no worker while the lock is there');
  assert.ok(fs.statSync(lock).isDirectory(), 'the lock is still there');
});

test('a reap starts a worker for what the dead run left queued: a handoff behind it is answered, not timed out (J4)', async () => {
  const w = chiefWorld({ cfg: { agents: { askTimeoutSec: 8 } } });
  on(w);
  const pidfile = path.join(w.root, 'fake.pid');
  // the receiver is busy with the user's message: a real detached worker whose host hangs
  const sent = await cli(w, ['send', 'assistant', '--', 'a long job'], { env: { ...w.env, FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile } });
  assert.equal(sent.code, 0, sent.err);
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the receiver\'s worker and its hanging host');
  const h = harness(w);
  const asking = AK.ask({ vault: w.vault, caller: { id: 'persona', via: 'turn' }, to: 'assistant', task: 'a quick job', env: { ...w.env, ...CHIEF_TURN }, cfg: w.cfg, dirs: w.dirs, spawn: h.spawn, pollMs: 20 });
  await waitFor(() => w.state().queue.some((q) => q.kind === 'asked'), 'the handoff queued behind the running turn');
  assert.equal(h.spawns.length, 0, 'queued: the running worker would have taken it next');
  process.kill(lock.pid, 'SIGKILL'); // kill -9 on the worker, then its host: nothing is left to drain the queue
  process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL');
  const r = await asking;
  assert.deepEqual([r.status, r.result, r.text], ['answered', 'ok', 'done']);
  assert.equal(h.spawns.length, 1, 'the reap started one worker for the queue');
  await h.settle();
  assert.equal(w.rows().find((x) => x.kind === 'run' && x.phase === 'end' && x.run === lock.run).status, 'killed');
  assert.deepEqual([w.state().queue, w.state().spawning, AT.lockInfo(w.ctl())], [[], undefined, null], 'drained, the marker cleared, the lock released');
});

test('a Codex server without the identity marker refuses all four tools; with it, AOS_AGENT_ID is that agent, not the Chief of Staff (Task 6 fix R-C1)', async () => {
  const w = chiefWorld();
  on(w); // the persona is on: an unmarked Codex server must still never act as it
  const gap = /^\S+ refused: Codex is not passing the agent's identity to the agenticos server yet; run `aos upgrade`\.$/;
  const four = [['agent_ask', { to: 'assistant', task: 'hello' }], ['agent_read', { id: 'assistant' }], ['todo_add', { text: 'x' }], ['notify_post', { title: 'x' }]];
  // A registration from before the forwarding (only AOS_HOST reaches the server), even one that somehow sees an agent id.
  for (const extra of [{}, { AOS_HEADLESS: '1', AOS_AGENT_ID: 'assistant', AOS_AGENT_RUN: 'r1' }]) {
    await withClient(w, { AOS_HOST: 'codex', ...extra }, async (client) => {
      for (const [name, args] of four) {
        const res = await call(client, name, args);
        assert.equal(res.isError, true, name);
        assert.match(textOf(res), gap, name);
      }
    });
  }
  assert.equal(fs.existsSync(path.join(w.vault, 'TODO.md')) || fs.existsSync(path.join(w.vault, 'persona', 'agents')), false, 'nothing written');
  assert.equal(AK.callerOf({ AOS_HOST: 'codex' }, { vault: w.vault }), null);
  assert.equal(AK.callerOf({ AOS_HOST: 'codex', AOS_AGENT_ID: 'assistant' }, { vault: w.vault }), null);
  assert.equal(AK.identityGap({ AOS_HOST: 'claude' }), null, 'Claude Code passes its whole environment');
  // A forwarding registration: the marker and the turn's variables. A Codex agent is itself, never the Chief of Staff.
  await withClient(w, { AOS_HOST: 'codex', [AK.IDENTITY_MARKER]: '1', ...AGENT_TURN }, async (client) => {
    // what Codex approves (cli/codex-host.js): the tools that write; agent_read is read-only and needs no approval
    const hints = Object.fromEntries((await client.listTools()).tools.filter((t) => /^(agent_|todo_|notify_|routine_propose$)/.test(t.name)).map((t) => [t.name, t.annotations.readOnlyHint]));
    assert.deepEqual(hints, { agent_ask: false, agent_read: true, todo_add: false, notify_post: false, agent_instructions: false, routine_propose: false });
    assert.deepEqual(require('../sdk/lib/agent-tools.js').CODEX_APPROVED, Object.keys(hints).filter((n) => !hints[n]));
    const res = await call(client, 'agent_ask', { to: 'researcher', task: 'help me' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /only the Chief of Staff can hand off work with agent_ask; assistant cannot/);
    const t = await call(client, 'todo_add', { text: 'from a Codex turn' });
    assert.notEqual(t.isError, true, textOf(t));
    assert.match(textOf(t), /#agent\/assistant$/);
  });
  // An interactive Codex session with the marker is the Chief of Staff, via session, as in Claude Code (D31).
  assert.deepEqual(AK.callerOf({ AOS_HOST: 'codex', [AK.IDENTITY_MARKER]: '1' }, { vault: w.vault }), { id: 'persona', via: 'session' });
  assert.equal(AK.callerOf({ AOS_HOST: 'codex', [AK.IDENTITY_MARKER]: '1', AOS_HEADLESS: '1' }, { vault: w.vault }), null);
  // Codex's tool_timeout_sec covers the longest wait Settings allows.
  const S = require('../lib/settings-schema.js');
  assert.equal(AK.MCP_TOOL_TIMEOUT_SEC, S.SETTINGS.find((s) => s.key === 'agents.askTimeoutSec').max + 60);
});

test('todo_add appends a #agent/<id> task to TODO.md; notify_post posts from <id>', async () => {
  const w = chiefWorld();
  on(w); // an interactive session is the Chief of Staff, but these two are for agent turns only
  const todo = path.join(w.vault, 'TODO.md');
  assert.equal(AK.TODO_SEED, fs.readFileSync(path.join(__dirname, '..', '..', '..', 'vault-template', 'TODO.md'), 'utf8'), 'the seed /todo writes');
  await withClient(w, AGENT_TURN, async (client) => {
    const a = await call(client, 'todo_add', { text: 'Renew the domain\nbefore Friday' });
    assert.notEqual(a.isError, true, textOf(a));
    assert.match(textOf(a), /- \[ \] Renew the domain before Friday #agent\/assistant/);
    assert.notEqual((await call(client, 'todo_add', { text: 'Book the venue 📅 2026-12-01' })).isError, true);
    const n = await call(client, 'notify_post', { title: 'Inbox summarised', body: 'Three threads need you.', level: 'info' });
    assert.notEqual(n.isError, true, textOf(n));
    const bad = await call(client, 'notify_post', { title: 'Loud', level: 'loud' });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /level must be one of/);
  });
  assert.equal(fs.readFileSync(todo, 'utf8'), AK.TODO_SEED.replace('## Open\n', '## Open\n- [ ] Renew the domain before Friday #agent/assistant\n- [ ] Book the venue 📅 2026-12-01 #agent/assistant\n'));
  const items = NT.list(w.vault).items;
  assert.deepEqual(items.map((i) => [i.from, i.title, i.level]), [['assistant', 'Inbox summarised', 'info']]);
  assert.match(fs.readFileSync(path.join(w.vault, items[0].path), 'utf8'), /Three threads need you\./);

  // not an agent turn (an interactive session, though it is the Chief of Staff): refused, nothing written
  const before = fs.readFileSync(todo, 'utf8');
  await withClient(w, {}, async (client) => {
    for (const [name, args] of [['todo_add', { text: 'from a session' }], ['notify_post', { title: 'from a session', level: 'info' }]]) {
      const res = await call(client, name, args);
      assert.equal(res.isError, true, name);
      assert.match(textOf(res), /agent turn/, name);
    }
  });
  assert.equal(fs.readFileSync(todo, 'utf8'), before);
  assert.equal(NT.list(w.vault).items.length, 1);

  // an existing list: only the new line goes in, after the last open item and its indented lines; CRLF kept
  const caller = { id: 'researcher', via: 'turn' };
  const mine = ['# To-Do', '', 'Mine.', '', '## Open', '- [ ] First #work', '  - a sub-note', '- [x] Done in Open', '', 'A paragraph.', '', '## Done', '- [x] Old ✅ 2026-11-01'];
  fs.writeFileSync(todo, mine.join('\n'));
  AK.addTodo({ vault: w.vault, caller, text: 'Read the paper' });
  const want = [...mine];
  want.splice(8, 0, '- [ ] Read the paper #agent/researcher');
  assert.equal(fs.readFileSync(todo, 'utf8'), want.join('\n'), 'no trailing newline added, nothing else changed');
  fs.writeFileSync(todo, '# To-Do\r\n\r\n## Open\r\n- [ ] One\r\n\r\n## Done\r\n');
  AK.addTodo({ vault: w.vault, caller, text: 'Two' });
  assert.equal(fs.readFileSync(todo, 'utf8'), '# To-Do\r\n\r\n## Open\r\n- [ ] One\r\n- [ ] Two #agent/researcher\r\n\r\n## Done\r\n');
  assert.throws(() => AK.addTodo({ vault: w.vault, caller, text: 'x'.repeat(501) }), /at most 500/);
  assert.throws(() => AK.addTodo({ vault: w.vault, caller, text: ' \n ' }), /needs text/);
  assert.throws(() => AK.addTodo({ vault: w.vault, caller: { id: 'persona', via: 'session' }, text: 'x' }), /agent turn/);
  assert.throws(() => AK.postNotice({ vault: w.vault, caller, title: 't'.repeat(121), level: 'info', cfg: w.cfg }), /at most 120/);
  assert.throws(() => AK.postNotice({ vault: w.vault, caller, title: 'ok', body: 'b'.repeat(4001), level: 'info', cfg: w.cfg }), /at most 4000/);
  assert.equal(fs.existsSync(`${todo}.lock`), false, 'the lock is released');
});

test('todo_add neutralises an #agent/ or #ws/ tag that is not the caller\'s own: the To-Do tab never files it elsewhere (C4)', () => {
  const w = chiefWorld();
  const caller = { id: 'researcher', via: 'turn' };
  const add = (text) => AK.addTodo({ vault: w.vault, caller, text }).line;
  assert.equal(add('#agent/persona: ping #ws/site and #AGENT/assistant; keep #agent/researcher, #work and a#agent/x'),
    '- [ ] \uFF03agent/persona: ping \uFF03ws/site and \uFF03AGENT/assistant; keep #agent/researcher, #work and a#agent/x #agent/researcher');
  // a working folder is never in workspaces/ (write-areas guards it), so no #ws/ tag is a caller's own
  AM.setWorkdirs(w.vault, 'researcher', 'notes', { env: w.env, cfg: w.cfg, dirs: w.dirs });
  assert.equal(add('see #ws/notes'), '- [ ] see \uFF03ws/notes #agent/researcher');
  assert.throws(() => AM.setWorkdirs(w.vault, 'researcher', 'workspaces/site', { env: w.env, cfg: w.cfg, dirs: w.dirs }), /workspaces/);
});

test('notify_post raises the OS banner for an alert, through the notifier aos notify post uses (C5)', () => {
  const w = chiefWorld();
  const caller = { id: 'researcher', via: 'turn' };
  const calls = [];
  const notify = (title, message) => { calls.push([title, message]); return true; };
  const r = AK.postNotice({ vault: w.vault, caller, title: 'Disk almost full', body: '## Downloads\nClean the downloads folder.', level: 'alert', cfg: w.cfg, notify });
  assert.equal(r.alerted, true);
  assert.deepEqual(calls, [['Disk almost full', 'Downloads']]);
  assert.equal(AK.postNotice({ vault: w.vault, caller, title: 'FYI', level: 'info', cfg: w.cfg, notify }).alerted, false, 'info raises none');
  assert.equal(calls.length, 1);
  // with none injected, the OS notifier is watchdog.js osNotify, as notify.js post passes it
  const WD = require('../persona/watchdog.js');
  const real = WD.osNotify;
  const seen = [];
  WD.osNotify = (title, message) => { seen.push([title, message]); return true; };
  try {
    assert.equal(AK.postNotice({ vault: w.vault, caller, title: 'Breaking news', body: 'It happened.', level: 'breaking', cfg: w.cfg }).alerted, true);
  } finally { WD.osNotify = real; }
  assert.deepEqual(seen, [['BREAKING · Breaking news', 'It happened.']]);
});
