'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The vault must exist BEFORE paths.js loads (pipeline-report.js resolves PATHS.INDEX at require time).
const VAULT = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-vault-'));
fs.mkdirSync(path.join(VAULT, 'brain', '_index'), { recursive: true });
fs.mkdirSync(path.join(VAULT, 'brain', 'routines'), { recursive: true });
fs.writeFileSync(path.join(VAULT, 'brain', 'config.json'), JSON.stringify({ provider: 'none' }));
process.env.BRAIN_VAULT = VAULT;
delete process.env.AOS_VAULT;

const store = require('../lib/routines-store.js');
const { withReport, readLedgerFile } = require('../lib/pipeline-report.js');
const { parseClaudeJson, rowFrom } = require('../persona/record-spend.js');
const { runRoutine, promptArgs } = require('../routines/run-routine.js');

const ROUTINES = path.join(VAULT, 'brain', 'routines');
const STATE = path.join(VAULT, 'brain', '_index', 'routines.json');
const LOGS = path.join(VAULT, 'logs');

const base = { schema: 1, name: 'T', schedule: '0 9 * * *', enabled: true };
function put(slug, extra, body = '') { store.write({ slug, ...base, ...extra, body }, { dir: ROUTINES }); }

/** Injected deps: a scripted spawn, an in-memory ledger, a fixed clock. */
function deps(over = {}) {
  const calls = [];
  const ledger = [];
  let t = new Date('2026-09-21T13:00:00.000Z').getTime();
  const d = {
    vault: VAULT,
    store: { read: (slug) => store.read(slug, { dir: ROUTINES }), patchState: (slug, m) => store.patchState(slug, m, { file: STATE }) },
    config: () => ({ claude: { model: 'haiku' }, routines: { enabled: true, perRunUsd: 2, perDayUsd: 6, tools: 'Read,Glob' } }),
    withReport,
    spawn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0, stdout: 'ok\n', stderr: '' }; },
    recordSpend: (row) => { ledger.push(row); return row; },
    routineSpendToday: () => ledger.reduce((s, r) => s + r.usd, 0),
    claudeBin: () => '/fake/claude',
    parseClaudeJson, rowFrom,
    now: () => new Date((t += 1500)),
    env: { PATH: '/usr/bin:/bin', HOME: VAULT, CLAUDECODE: '1' },
    logDir: LOGS,
    out: '', err: '',
    stdout(s) { d.out += s; },
    stderr(s) { d.err += s; },
    calls, ledger,
    ...over,
  };
  return d;
}
const state = () => store.readState({ file: STATE });

beforeEach(() => {
  for (const f of fs.readdirSync(ROUTINES)) fs.unlinkSync(path.join(ROUTINES, f));
  try { fs.unlinkSync(STATE); } catch {}
  fs.rmSync(LOGS, { recursive: true, force: true });
});

test('unknown or invalid slug → exit 2, nothing recorded', async () => {
  const d = deps();
  assert.equal(await runRoutine('nope', { deps: d }), 2);
  assert.match(d.err, /no routine "nope"/);
  fs.writeFileSync(path.join(ROUTINES, 'broken.md'), '---\nschema: 1\nname: x\nkind: prompt\nschedule: "0 99 * * *"\nenabled: true\n---\nhi\n');
  assert.equal(await runRoutine('broken', { deps: d }), 2);
  assert.match(d.err, /invalid: schedule/);
  assert.deepEqual(state().routines, {});
  assert.equal(d.calls.length, 0);
});

test('disabled routine → exit 0, skip recorded, no spawn', async () => {
  put('off', { kind: 'command', argv: ['true'], enabled: false });
  const d = deps();
  assert.equal(await runRoutine('off', { deps: d }), 0);
  assert.equal(d.calls.length, 0);
  assert.equal(state().routines.off.lastSkipReason, 'routine disabled');
  assert.equal(state().routines.off.lastRunAt, null);
});

test('routines.enabled=false in config is a global kill switch', async () => {
  put('cmd', { kind: 'command', argv: ['true'] });
  const d = deps({ config: () => ({ routines: { enabled: false } }) });
  assert.equal(await runRoutine('cmd', { deps: d }), 0);
  assert.equal(d.calls.length, 0);
  assert.match(state().routines.cmd.lastSkipReason, /disabled in config/);
});

test('command kind: argv spawned directly in the vault, no shell, state + ledger + log written', async () => {
  put('scan', { kind: 'command', argv: ['node', 'brain/scripts/scan-vault.js', '--quiet'], timeoutSec: 30 });
  const d = deps();
  assert.equal(await runRoutine('scan', { deps: d }), 0);
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].cmd, 'node');
  assert.deepEqual(d.calls[0].args, ['brain/scripts/scan-vault.js', '--quiet']);
  assert.equal(d.calls[0].opts.cwd, VAULT);
  assert.equal(d.calls[0].opts.timeout, 30_000);
  assert.equal(d.calls[0].opts.shell, undefined);
  const e = state().routines.scan;
  assert.equal(e.lastExit, 0);
  assert.equal(e.failStreak, 0);
  assert.equal(e.lastTrigger, 'scheduled');
  assert.equal(e.lastCostUsd, null);
  assert.equal(e.lastError, null);
  assert.equal(e.lastRunAt, '2026-09-21T13:00:01.500Z');
  assert.equal(e.lastDurationMs, 1500);
  const led = readLedgerFile().pipelines['routine:scan'].lastRun;
  assert.equal(led.status, 'ok');
  assert.equal(led.provider, 'local');
  const log = fs.readFileSync(path.join(LOGS, 'routine-scan.log'), 'utf8');
  assert.match(log, /^\[2026-09-21T13:00:01\.500Z\] routine=scan kind=command trigger=scheduled exit=0\nok\n$/);
});

test('failure: non-zero exit mirrored, failStreak increments then resets, stderr tail kept, pipelines row is error', async () => {
  put('flaky', { kind: 'command', argv: ['sh', '-c', 'exit 3'] });
  const d = deps({ spawn: () => ({ status: 3, stdout: '', stderr: 'boom\n' }) });
  assert.equal(await runRoutine('flaky', { deps: d }), 3);
  assert.equal(state().routines.flaky.failStreak, 1);
  assert.equal(state().routines.flaky.lastError, 'boom');
  assert.equal(await runRoutine('flaky', { deps: d, trigger: 'manual' }), 3);
  assert.equal(state().routines.flaky.failStreak, 2);
  assert.equal(state().routines.flaky.lastTrigger, 'manual');
  assert.equal(readLedgerFile().pipelines['routine:flaky'].lastRun.status, 'error');
  assert.match(d.err, /flaky failed \(exit 3\): boom/);
  const ok = deps();
  assert.equal(await runRoutine('flaky', { deps: ok }), 0);
  assert.equal(state().routines.flaky.failStreak, 0);
  assert.equal(state().routines.flaky.lastError, null);
});

test('missing binary → 127; timeout signal → 124 with a timed-out message', async () => {
  put('gone', { kind: 'command', argv: ['no-such-binary-xyz'] });
  const enoent = Object.assign(new Error('spawn no-such-binary-xyz ENOENT'), { code: 'ENOENT' });
  assert.equal(await runRoutine('gone', { deps: deps({ spawn: () => ({ status: null, stdout: '', stderr: '', error: enoent }) }) }), 127);
  put('slow', { kind: 'command', argv: ['sleep', '99'], timeoutSec: 5 });
  assert.equal(await runRoutine('slow', { deps: deps({ spawn: () => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }) }) }), 124);
  assert.equal(state().routines.slow.lastError, 'timed out after 5s');
});

test('duty kind: delegates to run-duty.sh with the inherited env, ledgered as persona', async () => {
  put('monitor', { kind: 'duty', guarded: true });
  const d = deps();
  assert.equal(await runRoutine('monitor', { deps: d }), 0);
  assert.equal(d.calls[0].cmd, 'sh');
  assert.deepEqual(d.calls[0].args, [path.join(VAULT, 'brain', 'scripts', 'persona', 'run-duty.sh'), 'monitor']);
  assert.equal(d.calls[0].opts.env.CLAUDECODE, '1', 'duty env is passed through untouched (run-duty.sh does its own unset)');
  assert.equal(d.calls[0].opts.env.AOS_HEADLESS, undefined);
  assert.equal(readLedgerFile().pipelines['routine:monitor'].lastRun.provider, 'persona');
  assert.equal(d.ledger.length, 0, 'the duty runner ledgers its own duty:* row');
  assert.equal(d.calls[0].opts.env.PERSONA_MAX_USD, undefined, 'no budgetUsd → the runner\'s own default');
  assert.equal(d.calls[0].opts.env.PERSONA_TOOLS, undefined);
  assert.equal(d.calls[0].opts.env.PERSONA_MODEL, undefined, 'no model → the schedule\'s PERSONA_MODEL');
  assert.equal(d.calls[0].opts.env.PERSONA_EFFORT, undefined);
});

// Spec 2026-09-22-persona-reflect-daily-design D7: the tick starts the daily reflect early through this entrypoint; the
// trigger is recorded so `aos routines list` can tell an early run from the 22:00 one.
test('duty kind: the early trigger (tick-started reflect) is recorded, and main() maps --early to it', async () => {
  put('reflect-daily', { kind: 'duty', guarded: true, budgetUsd: 0.5 });
  const d = deps();
  assert.equal(await runRoutine('reflect-daily', { deps: d, trigger: 'early' }), 0);
  assert.equal(state().routines['reflect-daily'].lastTrigger, 'early');
  assert.equal(d.calls[0].opts.env.PERSONA_MAX_USD, '0.5');
  assert.ok(require('../routines/run-routine.js').TRIGGERS.includes('early'));
  assert.equal(await runRoutine('reflect-daily', { deps: deps(), trigger: 'bogus' }), 0);
  assert.equal(state().routines['reflect-daily'].lastTrigger, 'scheduled', 'an unknown trigger still falls back');
});

test('duty kind: budgetUsd and tools in the routine file reach run-duty.sh as PERSONA_MAX_USD and PERSONA_TOOLS, placeholders expanded', async () => {
  put('tick', { kind: 'duty', guarded: true, budgetUsd: 0.05, tools: 'Read,Glob,Bash({{NODE}} {{VAULT}}/brain/scripts/persona/tick.js:*)' });
  const d = deps();
  assert.equal(await runRoutine('tick', { deps: d }), 0);
  assert.equal(d.calls[0].opts.env.PERSONA_MAX_USD, '0.05');
  assert.equal(d.calls[0].opts.env.PERSONA_TOOLS, `Read,Glob,Bash(${process.execPath} ${VAULT}/brain/scripts/persona/tick.js:*)`);
  assert.equal(d.calls[0].opts.env.CLAUDECODE, '1', 'the rest of the env is still passed through');
});

// Spec 2026-10-24-persona-learning-loop-design D11: `{{NODE}}` was only this process's realpath (Homebrew's versioned
// Cellar node) while the duty prompts and run-duty.sh's own rules name the schedule's stable link, so under dontAsk every
// helper call was denied. A rule naming `{{NODE}}` now appears once per spelling; the other rules once.
test('duty kind: a tools rule with {{NODE}} is allowed for the schedule\'s AOS_NODE, agenticos.json\'s node and this node', async () => {
  put('tick', { kind: 'duty', guarded: true, tools: 'Read,Bash(date:*),Bash({{NODE}} {{VAULT}}/brain/scripts/persona/tick.js:*)' });
  const stable = '/opt/homebrew/opt/node/bin/node';
  const recorded = '/usr/local/bin/node';
  const d = deps({ env: { PATH: '/usr/bin:/bin', HOME: VAULT, AOS_NODE: stable }, config: () => ({ node: recorded, routines: { enabled: true, perRunUsd: 2, perDayUsd: 6 } }) });
  assert.equal(await runRoutine('tick', { deps: d }), 0);
  const rule = (n) => `Bash(${n} ${VAULT}/brain/scripts/persona/tick.js:*)`;
  assert.equal(d.calls[0].opts.env.PERSONA_TOOLS, ['Read', 'Bash(date:*)', rule(stable), rule(recorded), rule(process.execPath)].join(','));
  const same = deps({ env: { PATH: '/usr/bin:/bin', HOME: VAULT, AOS_NODE: process.execPath }, config: () => ({ node: process.execPath, routines: { enabled: true, perRunUsd: 2, perDayUsd: 6 } }) });
  assert.equal(await runRoutine('tick', { deps: same }), 0);
  assert.equal(same.calls[0].opts.env.PERSONA_TOOLS, ['Read', 'Bash(date:*)', rule(process.execPath)].join(','), 'one spelling, one rule');
});

test('duty kind: writes in the routine file reach run-duty.sh as PERSONA_WRITES (spec 2026-09-23-duty-write-scope-design D5)', async () => {
  put('sitrep', { kind: 'duty', writes: ['notes/inbox/', 'TODO.md'] });
  const d = deps();
  assert.equal(await runRoutine('sitrep', { deps: d }), 0);
  assert.equal(d.calls[0].opts.env.PERSONA_WRITES, 'notes/inbox/,TODO.md');
});

test('duty kind: model and effort in the routine file override the schedule\'s PERSONA_MODEL and PERSONA_EFFORT (spec 2026-09-24-duty-model-settings-design D1)', async () => {
  put('reflect', { kind: 'duty', guarded: true, model: 'sonnet', effort: 'high' });
  const d = deps({ env: { PATH: '/usr/bin:/bin', HOME: VAULT, PERSONA_MODEL: 'haiku', PERSONA_EFFORT: 'medium' } });
  assert.equal(await runRoutine('reflect', { deps: d }), 0);
  assert.equal(d.calls[0].opts.env.PERSONA_MODEL, 'sonnet');
  assert.equal(d.calls[0].opts.env.PERSONA_EFFORT, 'high');
  put('tick', { kind: 'duty', guarded: true, effort: 'low' });
  const t = deps({ env: { PATH: '/usr/bin:/bin', HOME: VAULT, PERSONA_MODEL: 'haiku', PERSONA_EFFORT: 'medium' } });
  assert.equal(await runRoutine('tick', { deps: t }), 0);
  assert.equal(t.calls[0].opts.env.PERSONA_MODEL, 'haiku', 'a key the routine leaves out keeps the schedule\'s value');
  assert.equal(t.calls[0].opts.env.PERSONA_EFFORT, 'low');
});

test('prompt kind: claude -p argv, headless env, ledger row routine:<slug>, cost recorded', async () => {
  put('brief', { kind: 'prompt', model: 'sonnet', effort: 'low', budgetUsd: 0.5 }, 'Write the brief.\n');
  const json = JSON.stringify({ type: 'result', result: 'done', total_cost_usd: 0.0421, usage: { input_tokens: 10, output_tokens: 5 }, duration_ms: 900 });
  const d = deps({ spawn: (cmd, args, opts) => { d.calls.push({ cmd, args, opts }); return { status: 0, stdout: `noise\n${json}\n`, stderr: '' }; } });
  assert.equal(await runRoutine('brief', { deps: d }), 0);
  const c = d.calls[0];
  assert.equal(c.cmd, '/fake/claude');
  assert.deepEqual(c.args, ['-p', 'Write the brief.\n', '--model', 'sonnet', '--effort', 'low', '--allowedTools', 'Read,Glob',
    '--max-budget-usd', '0.5', '--output-format', 'json', '--strict-mcp-config', '--no-session-persistence']);
  assert.equal(c.opts.env.AOS_HEADLESS, '1');
  assert.equal(c.opts.env.CLAUDECODE, undefined);
  assert.equal(c.opts.cwd, VAULT);
  assert.equal(d.ledger.length, 1);
  assert.equal(d.ledger[0].feature, 'routine:brief');
  assert.equal(d.ledger[0].model, 'sonnet');
  assert.equal(d.ledger[0].usd, 0.0421);
  assert.equal(state().routines.brief.lastCostUsd, 0.0421);
  assert.equal(readLedgerFile().pipelines['routine:brief'].lastRun.counts.usd, 0.0421);
});

test('prompt kind: defaults come from config (claude.model, routines.perRunUsd, routines.tools)', () => {
  const args = promptArgs({ body: 'b' }, { claude: { model: 'haiku' }, routines: { perRunUsd: 1.25, tools: 'Read' } });
  assert.deepEqual(args.slice(0, 9), ['-p', 'b', '--model', 'haiku', '--effort', 'medium', '--allowedTools', 'Read', '--max-budget-usd']);
  assert.equal(args[9], '1.25');
  assert.equal(promptArgs({ body: 'b' }, {})[3], 'haiku');
  assert.equal(promptArgs({ body: 'b' }, {})[7], 'Read,Glob,Grep');
});

test('prompt kind: the daily cap trips on routine:* spend only and skips without spawning', async () => {
  put('brief', { kind: 'prompt' }, 'x');
  const d = deps({ routineSpendToday: () => 6.0 });
  assert.equal(await runRoutine('brief', { deps: d }), 0);
  assert.equal(d.calls.length, 0);
  assert.match(state().routines.brief.lastSkipReason, /daily cap reached \(6\.00 of 6 USD\)/);
  const under = deps({ routineSpendToday: () => 5.99, spawn: (cmd, args) => { under.calls.push({ cmd, args }); return { status: 0, stdout: '{}', stderr: '' }; } });
  assert.equal(await runRoutine('brief', { deps: under }), 0);
  assert.equal(under.calls.length, 1);
});

test('prompt kind: no claude binary → exit 1 with a clear message; is_error result → exit 1', async () => {
  put('brief', { kind: 'prompt' }, 'x');
  const d = deps({ claudeBin: () => null });
  assert.equal(await runRoutine('brief', { deps: d }), 1);
  assert.match(d.err, /no runner for prompt routines \(claude CLI not found\)/);
  const bad = JSON.stringify({ type: 'result', is_error: true, result: 'budget exceeded', total_cost_usd: 0.01 });
  const e = deps({ spawn: () => ({ status: 0, stdout: bad, stderr: '' }) });
  assert.equal(await runRoutine('brief', { deps: e }), 1);
  assert.equal(state().routines.brief.lastError, 'budget exceeded');
  assert.equal(state().routines.brief.failStreak, 1);
});

test('--dry-run prints the invocation and executes nothing; the prompt body is elided', async () => {
  put('brief', { kind: 'prompt' }, 'secret body');
  const d = deps();
  assert.equal(await runRoutine('brief', { deps: d, dryRun: true }), 0);
  assert.equal(d.calls.length, 0);
  assert.match(d.out, /^\/fake\/claude\n-p\n<brief body>\n--model\nhaiku\n/);
  assert.ok(!d.out.includes('secret body'));
  assert.deepEqual(state().routines, {});
});

test('command kind: {{NODE}} and {{VAULT}} in argv expand to this node and the vault; anything else stays literal', async () => {
  put('wd', { kind: 'command', argv: ['{{NODE}}', '{{VAULT}}/brain/scripts/persona/watchdog.js', '--keep-{{X}}'] });
  const d = deps();
  assert.equal(await runRoutine('wd', { dryRun: true, deps: d }), 0);
  assert.equal(d.out, `${process.execPath}\n${VAULT}/brain/scripts/persona/watchdog.js\n--keep-{{X}}\n`);
  const d2 = deps({ node: '/opt/n/bin/node' });
  assert.equal(await runRoutine('wd', { deps: d2 }), 0);
  assert.equal(d2.calls[0].cmd, '/opt/n/bin/node');
  assert.deepEqual(d2.calls[0].args, [`${VAULT}/brain/scripts/persona/watchdog.js`, '--keep-{{X}}']);
  assert.equal(d2.calls[0].opts.cwd, VAULT);
});

test('codex runner: the body goes on stdin, the spend is estimated from the event stream, dry-run shows the argv (codex-parity D4/D5)', async () => {
  put('cx', { kind: 'prompt', effort: 'high' }, 'Summarise the vault.');
  const events = [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 500 } }),
  ].join('\n') + '\n';
  process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-codex-home-'));
  const { rowFromCodex, parseCodexEvents } = require('../persona/record-spend.js');
  const d = deps({
    runner: (cfg) => ({ host: 'codex', bin: '/fake/codex', model: cfg.codex && cfg.codex.model || null, reason: 'auto' }),
    config: () => ({ claude: { model: 'haiku' }, codex: { model: 'gpt-5-mini' }, routines: { enabled: true, perRunUsd: 2, perDayUsd: 6, tools: 'Read,Glob' } }),
    spawn: (cmd, args, opts) => { d.calls.push({ cmd, args, opts }); return { status: 0, stdout: events, stderr: '' }; },
    rowFromCodex, parseCodexEvents,
  });
  assert.equal(await runRoutine('cx', { deps: d, dryRun: true }), 0);
  assert.match(d.out, /^\/fake\/codex\nexec\n-\n--skip-git-repo-check\n--ephemeral\n-s\nworkspace-write\n-c\nfeatures\.hooks=false\n--json\n-o\n.*aos-routine-cx-.*\n-m\ngpt-5-mini\n-c\nmodel_reasoning_effort="high"\n<cx body on stdin>\n$/);
  assert.equal(d.calls.length, 0);
  assert.equal(await runRoutine('cx', { deps: d }), 0);
  assert.equal(d.calls.length, 1);
  const c = d.calls[0];
  assert.equal(c.cmd, '/fake/codex');
  assert.equal(c.opts.input, 'Summarise the vault.\n');
  assert.equal(c.opts.stdio[0], 'pipe');
  assert.equal(c.opts.env.AOS_HEADLESS, '1');
  assert.equal(c.opts.env.CLAUDECODE, undefined);
  assert.ok(!c.args.includes('--allowedTools') && !c.args.includes('--max-budget-usd'), 'no Claude-only flags reach codex');
  assert.equal(d.ledger.length, 1);
  assert.equal(d.ledger[0].provider, 'codex');
  assert.equal(d.ledger[0].model, 'gpt-5-mini');
  assert.equal(d.ledger[0].inputTokens, 1000);
  assert.ok(d.ledger[0].usd > 0, 'priced from the usage block');
  assert.equal(state().routines.cx.lastExit, 0);
  assert.equal(state().routines.cx.lastCostUsd, d.ledger[0].usd);
  assert.equal(readLedgerFile().pipelines['routine:cx'].lastRun.provider, 'codex');
  // a failed turn: the error text from the stream becomes lastError
  const bad = deps({
    runner: () => ({ host: 'codex', bin: '/fake/codex', model: null, reason: 'auto' }),
    spawn: () => ({ status: 1, stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'quota exceeded' } }) + '\n', stderr: '' }),
    rowFromCodex, parseCodexEvents,
  });
  assert.equal(await runRoutine('cx', { deps: bad }), 1);
  assert.equal(state().routines.cx.lastError, 'quota exceeded');
  assert.equal(bad.ledger[0].usd, 0);
  assert.equal(bad.ledger[0].model, 'codex-default');
});

test('a routine that turns itself off takes its own schedule out: aos routines unschedule <slug>, last (install-import B10)', async () => {
  put('import-digest', { kind: 'command', argv: ['{{NODE}}', 'digest.js'] });
  const taken = [];
  const d = deps({
    // The digest's last run: its queue empty, it writes `enabled: false` into its own routine file.
    spawn: (cmd, args) => { d.calls.push({ cmd, args }); const r = store.read('import-digest', { dir: ROUTINES }); store.write({ ...r, enabled: false }, { dir: ROUTINES }); return { status: 0, stdout: 'import-digest: done, and the routine is off\n', stderr: '' }; },
    unschedule: (o) => { taken.push({ ...o, recorded: !!state().routines['import-digest'] }); return true; },
  });
  d.calls = [];
  assert.equal(await runRoutine('import-digest', { deps: d }), 0);
  assert.equal(taken.length, 1);
  assert.equal(taken[0].slug, 'import-digest');
  assert.equal(taken[0].vault, VAULT);
  assert.equal(taken[0].logFile, path.join(LOGS, 'routine-import-digest.log'));
  assert.equal(taken[0].recorded, true, 'after the run is recorded: unloading its own schedule may stop this process');
  assert.match(d.out, /import-digest turned itself off; taking its schedule out \(aos routines unschedule import-digest\)/);
  // A routine that stays on, or one that was already off (a skip), takes nothing out.
  put('alpha', { kind: 'command', argv: ['true'] });
  const on = deps({ unschedule: (o) => { taken.push(o); return true; } });
  assert.equal(await runRoutine('alpha', { deps: on }), 0);
  assert.equal(await runRoutine('import-digest', { deps: on }), 0);
  assert.equal(taken.length, 1);
  // An unschedule that could not start says what to run instead.
  put('import-digest', { kind: 'command', argv: ['true'] });
  const failing = deps({
    spawn: () => { const r = store.read('import-digest', { dir: ROUTINES }); store.write({ ...r, enabled: false }, { dir: ROUTINES }); return { status: 0, stdout: '', stderr: '' }; },
    unschedule: () => { throw new Error('no cli'); },
  });
  assert.equal(await runRoutine('import-digest', { deps: failing }), 0);
  assert.match(failing.out, /turned itself off; run aos routines unschedule import-digest to take its schedule out/);
});

test('unscheduleRoutine starts `aos routines unschedule <slug>` detached from the vendored CLI only, its output in the routine log', () => {
  const { unscheduleRoutine, cliPath } = require('../routines/run-routine.js');
  // In a checkout there is no brain/scripts/cli: no fallback above brain/scripts (that would be inside a vault).
  assert.equal(cliPath(), null);
  assert.equal(unscheduleRoutine({ slug: 'x', vault: VAULT, env: {}, logFile: path.join(LOGS, 'r.log') }, () => { throw new Error('never spawned'); }), false);
  const scripts = path.join(VAULT, 'brain', 'scripts');
  fs.mkdirSync(path.join(scripts, 'cli'), { recursive: true });
  fs.mkdirSync(path.join(scripts, 'routines'), { recursive: true });
  fs.writeFileSync(path.join(scripts, 'cli', 'aos.js'), '');
  fs.mkdirSync(path.join(VAULT, 'cli'), { recursive: true });
  fs.writeFileSync(path.join(VAULT, 'cli', 'aos.js'), '// a file the page could write: never run');
  const vendored = cliPath(path.join(scripts, 'routines'));
  assert.equal(vendored, path.join(scripts, 'cli', 'aos.js'));
  fs.mkdirSync(LOGS, { recursive: true });
  const logFile = path.join(LOGS, 'routine-x.log');
  const seen = [];
  const child = { on() { return child; }, unref() { seen.push('unref'); } };
  const ok = unscheduleRoutine({ slug: 'import-digest', vault: VAULT, env: { PATH: '/usr/bin', HOME: VAULT }, logFile, cli: vendored }, (cmd, args, opts) => { seen.push({ cmd, args, opts }); return child; });
  assert.equal(ok, true);
  assert.equal(seen[0].cmd, process.execPath);
  assert.deepEqual(seen[0].args, [vendored, 'routines', 'unschedule', 'import-digest']);
  assert.equal(seen[0].opts.detached, true);
  assert.equal(seen[0].opts.cwd, VAULT);
  assert.equal(seen[0].opts.env.AOS_VAULT, VAULT);
  assert.equal(typeof seen[0].opts.stdio[1], 'number', 'stdout to the routine log');
  assert.equal(seen[1], 'unref');
  assert.ok(fs.existsSync(logFile));
  fs.rmSync(path.join(VAULT, 'cli'), { recursive: true, force: true });
  fs.rmSync(scripts, { recursive: true, force: true });
});

// ── local-first A6/A7: a prompt routine that names its engine ──

const { resolveRunner } = require('../lib/headless.js');
const BINS = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-bins-'));
const fakeBin = (name) => { const p = path.join(BINS, name); fs.writeFileSync(p, '#!/bin/sh\n', { mode: 0o755 }); return p; };
const CLAUDE_BIN = fakeBin('claude');
const CODEX_BIN = fakeBin('codex');
const HOSTS = {
  claude: { claude: { enabled: true, bin: CLAUDE_BIN }, codex: { enabled: false, bin: CODEX_BIN } },
  codex: { claude: { enabled: false, bin: CLAUDE_BIN }, codex: { enabled: true, bin: CODEX_BIN } },
  both: { claude: { enabled: true, bin: CLAUDE_BIN }, codex: { enabled: true, bin: CODEX_BIN } },
  none: { claude: { enabled: false }, codex: { enabled: false } },
};
/** deps on a machine with these hosts, the real runner resolution over fake binaries. */
function hostDeps(mode, over = {}) {
  const cfg = { claude: { model: 'haiku' }, hosts: HOSTS[mode], routines: { enabled: true, perRunUsd: 2, perDayUsd: 6, tools: 'Read,Glob', ...(over.routines || {}) } };
  const { rowFromCodex, parseCodexEvents } = require('../persona/record-spend.js');
  return deps({
    config: () => cfg,
    runner: (c, host) => resolveRunner({ cfg: c, kind: 'routines', env: { PATH: '/usr/bin:/bin' }, lookup: () => null, candidates: false, host }),
    rowFromCodex, parseCodexEvents,
    ...over.deps,
  });
}
const localOk = { ok: true, reason: 'local-ready', lc: { engine: 'ollama', url: 'http://127.0.0.1:11434' }, model: 'qwen3.5:9b' };
const agentResult = (over = {}) => ({ status: 'ok', final: 'Wrote the digest.', error: null, turns: 3, toolCalls: 4, wrote: ['notes/d.md'], refused: [], journal: ['turn 1: list_files notes → ok (12 chars)'], engine: 'ollama', model: 'qwen3.5:9b', usage: { inputTokens: 900, outputTokens: 90 }, ms: 4200, ...over });

test('engine local: the local agent runs in process — one $0 ollama ledger row, the journal and the final message in the log, no cap', async () => {
  put('digest', { kind: 'prompt', engine: 'local', writes: ['notes/'], maxTurns: 6, timeoutSec: 60 }, 'Digest the notes.');
  let got = null;
  const d = hostDeps('none', { deps: {
    routineSpendToday: () => 99,   // the prompt cap is for hosted spend: a local run is never capped
    resolveLocal: async (cfg, model) => { assert.equal(model, null); return localOk; },
    localAgent: async (opts) => { got = opts; return agentResult(); },
  } });
  assert.equal(await runRoutine('digest', { deps: d }), 0);
  assert.equal(d.calls.length, 0, 'nothing spawned');
  assert.equal(got.routine.slug, 'digest');
  assert.equal(got.model, 'qwen3.5:9b');
  assert.equal(got.timeoutMs, 60_000);
  assert.equal(got.vault, VAULT);
  assert.deepEqual(d.ledger, [{ feature: 'routine:digest', provider: 'ollama', model: 'qwen3.5:9b', usd: 0, inputTokens: 900, outputTokens: 90, ms: 4200 }]);
  const e = state().routines.digest;
  assert.deepEqual([e.lastExit, e.lastCostUsd, e.lastError, e.failStreak], [0, 0, null, 0]);
  const led = readLedgerFile().pipelines['routine:digest'].lastRun;
  assert.equal(led.provider, 'ollama');
  assert.deepEqual([led.counts.turns, led.counts.tools, led.counts.usd], [3, 4, 0]);
  const log = fs.readFileSync(path.join(LOGS, 'routine-digest.log'), 'utf8');
  assert.match(log, /^\[[^\]]+\] routine=digest kind=prompt engine=local trigger=scheduled exit=0 usd=0\nengine=ollama model=qwen3\.5:9b turns=3 tools=4 wrote=notes\/d\.md\nturn 1: list_files notes → ok \(12 chars\)\n--- final ---\nWrote the digest\.\n$/);
});

test('engine local: the engine down or the model not pulled is a skip with reason local-down — nothing run, spent or ledgered', async () => {
  put('digest', { kind: 'prompt', engine: 'local', model: 'qwen3.5:4b' }, 'x');
  let asked = null;
  const d = hostDeps('both', { deps: {
    resolveLocal: async (cfg, model) => { asked = model; return { ok: false, reason: 'local-down', detail: 'qwen3.5:4b is not pulled on Ollama at http://127.0.0.1:11434 (aos local pull qwen3.5:4b)' }; },
    localAgent: async () => { throw new Error('must not run'); },
  } });
  assert.equal(await runRoutine('digest', { deps: d }), 0);
  assert.equal(asked, 'qwen3.5:4b');
  assert.equal(d.calls.length, 0, 'never the hosts instead');
  assert.deepEqual(d.ledger, []);
  const e = state().routines.digest;
  assert.equal(e.lastRunAt, null, 'not a run: the next fire retries');
  assert.equal(e.lastSkipReason, 'local-down: qwen3.5:4b is not pulled on Ollama at http://127.0.0.1:11434 (aos local pull qwen3.5:4b)');
  assert.match(d.out, /digest skipped — local-down: /);
});

test('engine local: a failed or timed-out agent run is a failed routine with its reason (exit 1 / 124)', async () => {
  put('digest', { kind: 'prompt', engine: 'local' }, 'x');
  const fail = hostDeps('claude', { deps: { resolveLocal: async () => localOk, localAgent: async () => agentResult({ status: 'error', final: null, error: 'stopped after 24 turns without a final answer (maxTurns)' }) } });
  assert.equal(await runRoutine('digest', { deps: fail }), 1);
  assert.equal(state().routines.digest.lastError, 'stopped after 24 turns without a final answer (maxTurns)');
  assert.equal(state().routines.digest.failStreak, 1);
  assert.equal(readLedgerFile().pipelines['routine:digest'].lastRun.status, 'error');
  assert.equal(fail.ledger[0].usd, 0, 'still one $0 row: the run happened');
  const slow = hostDeps('claude', { deps: { resolveLocal: async () => localOk, localAgent: async () => agentResult({ status: 'timeout', final: null, error: 'timed out after 60s' }) } });
  assert.equal(await runRoutine('digest', { deps: slow }), 124);
  assert.equal(state().routines.digest.lastError, 'timed out after 60s');
  assert.match(fs.readFileSync(path.join(LOGS, 'routine-digest.log'), 'utf8'), /--- error ---\ntimed out after 60s\n$/);
});

test('engine local: --dry-run names the engine, the model and the limits without asking the engine', async () => {
  put('digest', { kind: 'prompt', engine: 'local', model: 'qwen3.5:4b', writes: ['notes/', 'TODO.md'] }, 'secret body');
  const d = hostDeps('none', { deps: { resolveLocal: async () => { throw new Error('no probe on a dry run'); } } });
  assert.equal(await runRoutine('digest', { deps: d, dryRun: true }), 0);
  assert.equal(d.out, 'local-agent\nengine=ollama\nurl=http://127.0.0.1:11434\nmodel=qwen3.5:4b\nmaxTurns=24\nwrites=notes/,TODO.md\n<digest body>\n');
  assert.deepEqual(state().routines, {});
});

test('engine claude / codex: that host on every machine that has it; a routine without engine keeps routines.runner', async () => {
  // both hosts, routines.runner codex: engine claude still runs claude, with its Claude model
  put('cl', { kind: 'prompt', engine: 'claude', model: 'sonnet' }, 'x');
  const a = hostDeps('both', { routines: { runner: 'codex' } });
  assert.equal(await runRoutine('cl', { deps: a, dryRun: true }), 0);
  assert.match(a.out, new RegExp(`^${CLAUDE_BIN}\\n-p\\n<cl body>\\n--model\\nsonnet\\n`));
  // both hosts: engine codex runs codex with the routine's own Codex model
  put('cx', { kind: 'prompt', engine: 'codex', model: 'gpt-6-sol', effort: 'low' }, 'x');
  const b = hostDeps('both');
  assert.equal(await runRoutine('cx', { deps: b, dryRun: true }), 0);
  assert.match(b.out, new RegExp(`^${CODEX_BIN}\\nexec\\n-\\n[\\s\\S]*\\n-m\\ngpt-6-sol\\n-c\\nmodel_reasoning_effort="low"\\n<cx body on stdin>\\n$`));
  // Codex only, no model in the file: routines.codexModel
  const c = hostDeps('codex', { routines: { codexModel: 'gpt-6-luna' } });
  put('cx2', { kind: 'prompt', engine: 'codex' }, 'x');
  assert.equal(await runRoutine('cx2', { deps: c, dryRun: true }), 0);
  assert.match(c.out, /\n-m\ngpt-6-luna\n/);
  // Claude only, no engine: today's resolution, unchanged
  put('plain', { kind: 'prompt' }, 'x');
  const e = hostDeps('claude');
  assert.equal(await runRoutine('plain', { deps: e, dryRun: true }), 0);
  assert.match(e.out, new RegExp(`^${CLAUDE_BIN}\\n-p\\n<plain body>\\n--model\\nhaiku\\n`));
  // Codex only, no engine: auto falls to codex as before, and the Claude alias never reaches it
  put('plain2', { kind: 'prompt', model: 'opus' }, 'x');
  const f = hostDeps('codex');
  assert.equal(await runRoutine('plain2', { deps: f, dryRun: true }), 0);
  assert.match(f.out, new RegExp(`^${CODEX_BIN}\\nexec\\n`));
  assert.ok(!f.out.includes('opus'));
});

test('engine claude / codex on a machine without that host: a failed run naming it — never the other host', async () => {
  put('cl', { kind: 'prompt', engine: 'claude' }, 'x');
  const codexOnly = hostDeps('codex');
  assert.equal(await runRoutine('cl', { deps: codexOnly }), 1);
  assert.equal(codexOnly.calls.length, 0, 'codex was not used instead');
  const e = state().routines.cl;
  assert.equal(e.lastExit, 1);
  assert.equal(e.lastError, 'engine claude: claude is not an enabled host — add it (aos hosts add claude) or pick another engine');
  assert.equal(readLedgerFile().pipelines['routine:cl'].lastRun.provider, 'claude');
  assert.equal(readLedgerFile().pipelines['routine:cl'].lastRun.status, 'error');
  assert.match(fs.readFileSync(path.join(LOGS, 'routine-cl.log'), 'utf8'), /routine=cl kind=prompt engine=claude trigger=scheduled exit=1\nengine claude: claude is not an enabled host/);
  put('cx', { kind: 'prompt', engine: 'codex' }, 'x');
  const claudeOnly = hostDeps('claude');
  assert.equal(await runRoutine('cx', { deps: claudeOnly }), 1);
  assert.equal(claudeOnly.calls.length, 0);
  assert.match(state().routines.cx.lastError, /^engine codex: codex is not an enabled host/);
  const noHost = hostDeps('none');
  assert.equal(await runRoutine('cx', { deps: noHost, dryRun: true }), 1);
  assert.match(noHost.out, /cx cannot run — engine codex: codex is not an enabled host/);
  // enabled, but the CLI is gone
  const gone = hostDeps('both', { deps: { runner: (c, host) => resolveRunner({ cfg: { ...c, hosts: { ...HOSTS.both, codex: { enabled: true, bin: '/nowhere/codex' } } }, kind: 'routines', env: { PATH: '/usr/bin:/bin' }, lookup: () => null, candidates: false, host }) } });
  assert.equal(await runRoutine('cx', { deps: gone }), 1);
  assert.equal(gone.calls.length, 0);
  assert.equal(state().routines.cx.lastError, 'engine codex: codex CLI not found — install Codex or pick another engine');
});

test('engine local end to end: run-routine → local-agent → a fake Ollama on the loopback interface', async () => {
  const http = require('http');
  const replies = [
    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'write_file', arguments: { path: 'notes/out.md', content: 'hello\n' } } }] }, prompt_eval_count: 10, eval_count: 2 },
    { message: { role: 'assistant', content: 'Wrote notes/out.md.' }, prompt_eval_count: 20, eval_count: 4 },
  ];
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/api/tags' ? { models: [{ name: 'qwen3.5:9b' }] } : replies.shift()));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    put('e2e', { kind: 'prompt', engine: 'local', writes: ['notes/'] }, 'Write hello to notes/out.md.');
    const counts = [];
    const L = require('../lib/local-agent.js');
    const d = hostDeps('none', { deps: {
      config: () => ({ local: { engine: 'ollama', url: `http://127.0.0.1:${srv.address().port}` }, routines: { enabled: true } }),
      resolveLocal: (cfg, model) => L.resolveLocal({ cfg, model }),
      localAgent: (opts) => L.runLocalAgent({ ...opts, deps: { recordLocalCall: (c) => counts.push(c), postNotification: () => ({}) } }),
    } });
    assert.equal(await runRoutine('e2e', { deps: d }), 0);
    assert.equal(fs.readFileSync(path.join(VAULT, 'notes', 'out.md'), 'utf8'), 'hello\n');
    assert.deepEqual(d.ledger.map((r) => [r.provider, r.usd, r.inputTokens, r.outputTokens]), [['ollama', 0, 30, 6]]);
    assert.equal(counts.length, 2);
    assert.match(fs.readFileSync(path.join(LOGS, 'routine-e2e.log'), 'utf8'), /turn 1: write_file notes\/out\.md → ok \(29 chars\)\n--- final ---\nWrote notes\/out\.md\.\n$/);
  } finally {
    srv.close();
    fs.rmSync(path.join(VAULT, 'notes'), { recursive: true, force: true });
  }
});

test('engine local: a local-agent run that turns its routine off takes its schedule out too; a local-down skip never does (B10 with A6)', async () => {
  put('wind-down', { kind: 'prompt', engine: 'local', writes: ['notes/'], maxTurns: 4, timeoutSec: 60 }, 'Finish the queue, then turn yourself off.');
  const taken = [];
  const d = hostDeps('none', { deps: {
    resolveLocal: async () => localOk,
    // The agent's last turn: the queue is empty, so the routine turns itself off.
    localAgent: async () => { const r = store.read('wind-down', { dir: ROUTINES }); store.write({ ...r, enabled: false }, { dir: ROUTINES }); return agentResult(); },
    unschedule: (o) => { taken.push({ ...o, recorded: state().routines['wind-down'] && state().routines['wind-down'].lastExit }); return true; },
  } });
  assert.equal(await runRoutine('wind-down', { deps: d }), 0);
  assert.equal(d.calls.length, 0, 'nothing spawned: the agent ran in process');
  assert.deepEqual(taken.map((t) => [t.slug, t.vault, t.recorded]), [['wind-down', VAULT, 0]], 'after the run is recorded');
  assert.match(d.out, /wind-down turned itself off; taking its schedule out \(aos routines unschedule wind-down\)/);
  // The engine down: a skip, nothing run, the routine still on, nothing taken out.
  put('wind-down', { kind: 'prompt', engine: 'local', writes: ['notes/'], maxTurns: 4, timeoutSec: 60 }, 'Finish the queue, then turn yourself off.');
  const down = hostDeps('none', { deps: {
    resolveLocal: async () => ({ ok: false, reason: 'local-down', lc: localOk.lc, model: null }),
    localAgent: async () => { throw new Error('never run'); },
    unschedule: (o) => { taken.push(o); return true; },
  } });
  assert.equal(await runRoutine('wind-down', { deps: down }), 0);
  assert.equal(taken.length, 1);
});

// ── agents-chat §4.5, D13: a prompt routine with `agent:` runs as that agent's turn (agent-run startTurn) and waits for it ──

const AR = require('../lib/agent-run.js');
const AT = require('../lib/agent-threads.js');
const { world, harness, waitFor, flag } = require('./agent-world.js');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * The routine `routine` (slug brief, agent assistant unless it says) in agent-world vault `w`'s brain/routines, with
 * agents.json beside it listing the world's agents, and run-routine deps whose agent turns run through a harness (the
 * worker in this process; FAKE_* from w.env). One ledger for both, so plan's cap and the turn see the same rows.
 */
function agentRoutine(w, routine = {}, { ledger = [] } = {}) {
  const dir = path.join(w.vault, 'brain', 'routines');
  const file = path.join(w.vault, 'brain', '_index', 'routines.json');
  const ids = [w.claudeDir, w.codexDir].flatMap((d) => fs.readdirSync(path.join(d, 'agents'))).map((f) => f.replace(/\.(md|toml)$/, ''));
  fs.writeFileSync(path.join(w.vault, 'brain', '_index', 'agents.json'), JSON.stringify({ schema: 1, agents: [...new Set(ids)].map((id) => ({ id })) }));
  store.write({ slug: 'brief', ...base, kind: 'prompt', agent: 'assistant', body: 'Write the morning brief.', ...routine }, { dir });
  const sum = (re) => () => ledger.filter((r) => re.test(r.feature)).reduce((s, r) => s + r.usd, 0);
  const recordSpend = (row) => { ledger.push(row); return row; };
  const h = harness(w, { recordSpend, spentToday: sum(/^agent:/), routineSpendToday: sum(/^routine:/) });
  const d = deps({
    vault: w.vault, config: () => w.cfg, recordSpend, routineSpendToday: sum(/^routine:/), env: w.env, logDir: path.join(w.root, 'logs'),
    store: { read: (slug) => store.read(slug, { dir }), patchState: (slug, m) => store.patchState(slug, m, { file }) },
    turn: { env: w.env, spawn: h.spawn, dirs: w.dirs, pollMs: 10 },
  });
  return { h, d, ledger, st: (slug = 'brief') => store.readState({ file }).routines[slug] };
}

test('an agent routine runs through aos agent and its result is a routine row in the thread (fake host)', async () => {
  const w = world({ agents: { assistant: 'claude', researcher: 'codex' } });
  const { h, d, st } = agentRoutine(w, { model: 'sonnet', budgetUsd: 0.5 });
  assert.equal(await runRoutine('brief', { deps: d, dryRun: true }), 0);
  assert.equal(d.out, 'aos agent send assistant --from routine:brief\nmodel=sonnet budget=0.5\n<brief body>\n');
  assert.deepEqual([w.rows(), d.calls], [[], []], 'a dry run sends nothing');

  assert.equal(await runRoutine('brief', { deps: d }), 0, d.err);
  await h.settle();
  const rows = w.rows();
  assert.deepEqual(rows.map((r) => r.kind), ['user', 'run', 'step', 'text', 'run', 'routine']);
  assert.deepEqual([rows[0].from, rows[0].text], ['routine:brief', 'Write the morning brief.']);
  assert.deepEqual([rows[4].status, rows[4].usd], ['ok', 0.05]);
  const r = rows[5];
  assert.deepEqual([r.from, r.slug, r.status, r.text, r.run], ['routine:brief', 'brief', 'ok', 'hello', rows[1].run], 'its result, from its turn');
  assert.match(r.ref, /^rt_[0-9a-z]+$/);
  const call = w.log()[0];
  assert.equal(call.bin, 'claude');
  assert.equal(flag(call.args, '--agent'), 'assistant');
  assert.equal(flag(call.args, '--model'), 'sonnet', 'the routine\'s model');
  assert.equal(flag(call.args, '--max-budget-usd'), '0.50', 'the routine\'s budget');
  assert.equal(flag(call.args, '--permission-prompt-tool'), 'mcp__plugin_agenticos_agenticos__approve', 'the agent\'s allowlist and cards, not routines.tools');
  assert.match(call.stdin, /From routine:brief \(ref rt_[0-9a-z]+\):\n\nWrite the morning brief\./);
  assert.equal(call.env.from, 'routine:brief');
  assert.deepEqual([st().lastExit, st().lastCostUsd, st().lastError], [0, 0.05, null]);
  assert.match(fs.readFileSync(path.join(w.root, 'logs', 'routine-brief.log'), 'utf8'), /routine=brief kind=prompt agent=assistant trigger=scheduled exit=0 usd=0\.05\n[^]*hello/);
  assert.equal(d.calls.length, 0, 'no claude -p of its own');

  // On a Codex agent: its host runs it, and a Claude model the routine names is not one of Codex's, so the agent's is used
  const c = agentRoutine(w, { slug: 'digest', agent: 'researcher', model: 'sonnet' });
  assert.equal(await runRoutine('digest', { deps: c.d }), 0, c.d.err);
  await c.h.settle();
  const codex = w.log().pop();
  assert.equal(codex.bin, 'codex');
  assert.equal(codex.args.includes('sonnet'), false);
  assert.match(codex.stdin, /From routine:digest \(ref rt_[0-9a-z]+\):\n\nWrite the morning brief\./);
  const done = w.rows('researcher').pop();
  assert.deepEqual([done.kind, done.slug, done.status, done.text], ['routine', 'digest', 'ok', 'hello']);
  assert.equal(c.st('digest').lastExit, 0);
});

test('its spend is routine:<slug> and counts against routines.perDayUsd, not agents.perDayUsd', async () => {
  const w = world({ cfg: { agents: { perDayUsd: 1 }, routines: { perDayUsd: 0.08 } } });
  const ledger = [{ feature: 'agent:assistant', provider: 'claude', usd: 5 }]; // the agents' day is spent
  const { h, d, st } = agentRoutine(w, {}, { ledger });
  assert.equal(await runRoutine('brief', { deps: d }), 0, d.err);
  await h.settle();
  assert.deepEqual(ledger.slice(1).map((r) => [r.feature, r.provider, r.usd]), [['routine:brief', 'claude', 0.05]], 'ledgered as the routine, never agent:assistant');
  assert.equal(flag(w.log()[0].args, '--max-budget-usd'), '2.00', 'no budgetUsd: the routine run cap (routines.perRunUsd), not the agents\' none');
  assert.equal(await runRoutine('brief', { deps: d }), 0, d.err);
  await h.settle();
  assert.equal(ledger.length, 3);
  // $0.10 of $0.08: plan skips before any turn starts
  assert.equal(await runRoutine('brief', { deps: d }), 0);
  assert.match(st().lastSkipReason, /^daily cap reached \(0\.10 of 0\.08 USD\)$/);
  assert.equal(w.log().length, 2, 'no third turn');
  assert.deepEqual(w.rows().filter((r) => r.kind === 'routine').map((r) => r.status), ['ok', 'ok']);
  // The turn applies the routine cap too (a routine input that waited in the queue meanwhile): a cap card and its routine
  // row, no host. A chat turn is still under agents.perDayUsd.
  h.send('assistant', 'one more', { from: 'routine:brief', ref: 'rt_cap' });
  await h.settle();
  const [card, row] = w.rows().slice(-2);
  assert.deepEqual([card.kind, card.type], ['card', 'cap']);
  assert.match(card.body, /\$0\.10 of \$0\.08 today \(routines\.perDayUsd\)/);
  assert.deepEqual([row.kind, row.ref, row.status], ['routine', 'rt_cap', 'failed']);
  assert.match(row.text, /routines\.perDayUsd/);
  h.send('assistant', 'are you there?');
  await h.settle();
  assert.match(w.rows().pop().body, /agents\.perDayUsd/);
  assert.equal(w.log().length, 2, 'neither ran a host');
});

// T8-R1: with no timeoutSec of its own, the routine outwaits a card's life, so an unattended card ends it as the card's
// expiry (a deny), never as a timeout. agents.askTimeoutSec shorter than the card's life, as at the defaults (600 s,
// 30 min); the card's life shortened through agents.cardTtlMin (its least, 1 min): it expires on its own clock.
test('a card from a routine turn expires as a deny and the routine records failed', async () => {
  const w = world({ cfg: { agents: { cardTtlMin: 1, askTimeoutSec: 30 } } });
  // the card's lifetime is a test's 1.5 s (agents.cardTtlMin's minimum is a minute): it still expires on its own clock
  Object.assign(w.env, { FAKE_MODE: 'approve', FAKE_APPROVE: require.resolve('../lib/agent-approve.js'), FAKE_CARD_TTL_MS: '1500' });
  const { h, d, st } = agentRoutine(w);
  const run = runRoutine('brief', { deps: d });
  const card = await waitFor(() => w.rows().find((r) => r.kind === 'card' && r.type === 'approval'), 'the routine turn\'s card');
  const req = JSON.parse(fs.readFileSync(path.join(w.ctl(), 'cards', `${card.card}.request.json`), 'utf8'));
  assert.equal(req.from, 'routine:brief');
  assert.equal(Date.parse(req.expiresAt) - Date.parse(req.started), 1500, 'an unattended turn\'s lifetime, never a user-started turn\'s 24 h');
  assert.equal(await run, 1, d.err); // nobody answers it
  await h.settle();
  const rows = w.rows();
  assert.deepEqual(rows.filter((r) => r.kind === 'decision').map((r) => [r.card, r.choice, r.by]), [[card.card, 'deny', 'expired']]);
  assert.equal(rows.find((r) => r.kind === 'run' && r.phase === 'end').status, 'ok', 'the turn itself ended');
  const r = rows.pop();
  assert.deepEqual([r.kind, r.slug, r.status], ['routine', 'brief', 'failed']);
  assert.match(r.text, /^Bash was denied: its approval card expired with no answer\. /);
  assert.match(r.text, /The approval card for Bash expired after \d+ min with no answer/, 'and the agent\'s reply');
  assert.equal(st().lastExit, 1, 'failed, not timed out (124)');
  assert.match(st().lastError, /^Bash was denied: its approval card expired with no answer\. /);
  assert.match(fs.readFileSync(path.join(w.root, 'logs', 'routine-brief.log'), 'utf8'), /exit=1 usd=0\.05\n[^]*Bash was denied/);
});

// T8-R1: a routine's own timeoutSec, shorter than the card's life, ends its wait with the card open: lastError names it.
test('a routine whose own timeout ends while its turn waits on a card names the card; the turn goes on', async () => {
  const w = world();
  Object.assign(w.env, { FAKE_MODE: 'approve', FAKE_APPROVE: require.resolve('../lib/agent-approve.js') });
  const { h, d, st } = agentRoutine(w, { timeoutSec: 1 });
  // A handshake, not a window: the wait's clock starts once the card is up, so its one second ends with the card open.
  d.turn.sent = () => waitFor(() => w.rows().find((r) => r.kind === 'card' && r.type === 'approval'), 'the routine turn\'s card');
  assert.equal(await runRoutine('brief', { deps: d }), 124, d.err);
  assert.equal(st().lastError, 'waiting on an approval card (assistant wants to use Bash) when the routine\'s wait ended (after 1s); the turn goes on, and its result lands in assistant\'s thread');
  assert.equal(AT.lockInfo(w.ctl()).alive, true, 'the turn is not stopped');
  assert.equal(w.rows().some((r) => r.kind === 'decision' || r.kind === 'routine'), false, 'the card is still open');
  await AR.stopAgent(w.vault, 'assistant', { env: w.env });
  await h.settle();
  assert.deepEqual(w.rows().filter((r) => r.kind === 'routine').map((r) => r.status), ['stopped']);
});

test('a routine whose worker dies mid-turn records the turn killed, never a hang', async () => {
  const w = world();
  const pidfile = path.join(w.root, 'fake.pid');
  Object.assign(w.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile });
  const { d, st } = agentRoutine(w);
  d.turn = { env: w.env, dirs: w.dirs, pollMs: 20 }; // a real detached worker
  const run = runRoutine('brief', { deps: d });
  const lock = await waitFor(() => { const l = AT.lockInfo(w.ctl()); return l && l.child && fs.existsSync(pidfile) ? l : null; }, 'the worker and its hanging host');
  const host = Number(fs.readFileSync(pidfile, 'utf8'));
  try {
    process.kill(lock.pid, 'SIGKILL'); // its host lives on until the reaper the routine's wait runs kills it
    assert.equal(await run, 1, d.err);
  } finally { if (alive(host)) process.kill(host, 'SIGKILL'); }
  assert.equal(alive(host), false, 'the reaper killed the orphaned host');
  const rows = w.rows();
  assert.equal(rows.find((r) => r.kind === 'run' && r.phase === 'end' && r.run === lock.run).status, 'killed');
  assert.deepEqual(rows.filter((r) => r.kind === 'routine').map((r) => [r.status, r.run, r.text]), [['killed', lock.run, 'The agent\'s turn ended before it answered.']]);
  assert.deepEqual([st().lastExit, st().lastError], [1, 'The agent\'s turn ended before it answered.']);
});

test('a routine that outlives its timeout records failed with the reason; its turn goes on and still posts its row', async () => {
  const w = world();
  const pidfile = path.join(w.root, 'fake.pid');
  Object.assign(w.env, { FAKE_MODE: 'hang', FAKE_PIDFILE: pidfile });
  const { h, d, st } = agentRoutine(w, { timeoutSec: 1 });
  assert.equal(await runRoutine('brief', { deps: d }), 124, d.err);
  assert.match(st().lastError, /^timed out after 1s waiting for assistant's turn; the turn goes on, and its result lands in assistant's thread$/);
  await waitFor(() => fs.existsSync(pidfile) && (AT.lockInfo(w.ctl()) || {}).child, 'the fake to start');
  assert.equal(AT.lockInfo(w.ctl()).alive, true, 'the turn is not stopped');
  assert.equal(w.rows().some((r) => r.kind === 'routine'), false);
  h.send('assistant', 'the next brief', { from: 'routine:brief', ref: 'rt_queued' }); // waits behind it
  await AR.stopAgent(w.vault, 'assistant', { env: w.env });
  await h.settle();
  assert.deepEqual(w.rows().filter((r) => r.kind === 'routine').map((r) => [r.ref === 'rt_queued', r.status, r.text]), [
    [true, 'stopped', 'The user stopped this agent before it answered.'], // the dropped one, first: stop drops the queue first
    [false, 'stopped', 'The user stopped this agent before it answered.'],
  ]);
});
