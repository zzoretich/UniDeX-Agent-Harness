#!/usr/bin/env node
'use strict';
/**
 * agent.js — `aos agent`: one ongoing chat per agent, the Chief of Staff (`persona`) on top (spec 2026-11-29-agents-chat
 * §4.2). The thread files are lib/agent-threads.js, the turns lib/agent-run.js; the Agents tab, routines and the
 * agenticos tools all call this same file.
 *
 *   send <id> [--from user|agent:<id>|routine:<slug>] [--ref <r>] -- <text>
 *        append the input row and start the agent's background worker, or queue it behind the running turn
 *   decide <id> <card> allow|always|deny
 *        answer an approval card (the Agents tab's buttons): the waiting turn goes on or is denied; always also keeps
 *        the card's rule in the agent's allow list (lib/agent-approve.js). Refused headless, so no agent answers its own
 *        card
 *   stop <id>                     drop the queue and stop the running turn (its run row ends `killed`)
 *   list [--json]                 each agent: running, held, queued, workdirs, its session's host, last row
 *   note <id> --kind routine|team [--slug <s>] [--status <s>] -- <text>
 *        a row that starts no turn: a routine's result, a seat run or channel post for a team lead (D22)
 *   --worker <id>                 the detached worker `send` starts (not for people)
 *
 * Exit 0 on success, 1 when the request is refused (no such agent, the Chief of Staff is off; a card that is unknown,
 * answered or expired; decide headless), 2 on a usage error.
 */
const T = require('./lib/teams.js');
const AR = require('./lib/agent-run.js');

const USAGE = `usage: aos agent send <id> [--from user|agent:<id>|routine:<slug>] [--ref <r>] -- <text>
       aos agent decide <id> <card> allow|always|deny
       aos agent stop <id>
       aos agent list [--json]
       aos agent note <id> --kind routine|team [--slug <s>] [--status <s>] -- <text>
`;
const BOOL = new Set(['json']);
const VALUE = new Set(['from', 'ref', 'kind', 'slug', 'status', 'worker']);

/** { flags, positional, text }: `text` is everything after the first `--`, joined (null when there is no `--`). */
function parseArgs(argv) {
  const flags = {};
  const positional = [];
  let text = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { text = argv.slice(i + 1).join(' '); break; }
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const k = a.slice(2);
    if (BOOL.has(k)) { flags[k] = true; continue; }
    if (!VALUE.has(k)) throw new T.UsageError(`unknown flag --${k}`);
    const v = argv[i + 1];
    if (v === undefined) throw new T.UsageError(`--${k} needs a value`);
    i++;
    flags[k] = v;
  }
  return { flags, positional, text };
}

/** → exit code. Every dependency is injectable so tests run in-process: `spawn` starts the worker, `deps` reach runWorker. */
async function main(argv, {
  out = (s) => process.stdout.write(s),
  err = (s) => process.stderr.write(s),
  env = process.env,
  vault = null,
  cfg = null,
  spawn,
  deps = {},
} = {}) {
  let parsed;
  try { parsed = parseArgs(argv); } catch (e) { err(`agent: ${e.message}\n${USAGE}`); return 2; }
  const { flags, positional, text } = parsed;
  const [verb, id, card, choice] = positional;
  const say = (s) => out(`${s}\n`);
  const needId = () => { if (!id) throw new T.UsageError(`${verb} needs <id>`); return id; };
  const needText = () => { if (text === null || !text.trim()) throw new T.UsageError(`${verb} needs -- <text>`); return text; };
  try {
    const v = vault || require('./lib/paths.js').VAULT;
    if (flags.worker) {
      await AR.runWorker(v, flags.worker, { env, deps: { ...(cfg ? { cfg } : {}), ...deps } });
      return 0;
    }
    switch (verb) {
      case 'send': {
        needId();
        const r = AR.startTurn(v, id, { kind: 'user', from: flags.from || 'user', ref: flags.ref, text: needText() }, { env, spawn, ...(cfg ? { cfg } : {}) });
        say(r.started ? `sent to ${id}` : r.held ? `queued: ${id}'s session is open in Code` : `queued behind ${id}'s current turn`);
        return 0;
      }
      case 'decide': {
        needId();
        if (!card || !choice) throw new T.UsageError('decide needs <id> <card> allow|always|deny');
        const r = require('./lib/agent-approve.js').decide(v, id, card, choice, { env, ...(cfg ? { cfg } : {}) });
        if (choice === 'deny') say(`denied ${card}`);
        else if (r.kept) say(`allowed ${card}; ${r.rule} is in ${id}'s allow list now`);
        else say(`allowed ${card} once${choice === 'always' ? `; the rule was not kept: ${r.why}` : ''}`);
        if (r.warning) err(`agent: ${r.warning}\n`);
        return 0;
      }
      case 'stop': {
        const r = await AR.stopAgent(v, needId(), { env });
        say(r.stopped ? `stopped ${id}${r.run ? ` (${r.run})` : ''}${r.dropped ? `; dropped ${r.dropped} queued message(s)` : ''}` : `${id} is not running`);
        return 0;
      }
      case 'list': {
        // { id, running, run, held, queued, workdirs, sessionHost, last }: the HUD reads this, never the config home
        const rows = AR.listThreads(v, { env });
        if (flags.json) { out(`${JSON.stringify({ schema: 1, agents: rows }, null, 2)}\n`); return 0; }
        if (!rows.length) { say('No agent chats yet. `aos agent send <id> -- <text>` starts one.'); return 0; }
        say(rows.map((r) => `${r.id}  ${r.running ? 'working' : 'idle'}${r.queued ? ` · ${r.queued} queued` : ''}${r.held ? ' · open in Code' : ''}${r.last ? ` · last ${r.last.kind} ${r.last.ts}` : ''}`).join('\n'));
        return 0;
      }
      case 'note': {
        needId();
        const row = AR.noteRow(v, id, { kind: flags.kind, slug: flags.slug, status: flags.status, text: needText() });
        say(`noted a ${row.kind} row in ${id}'s thread`);
        return 0;
      }
      default:
        throw new T.UsageError(verb ? `unknown verb ${verb}` : 'which verb?');
    }
  } catch (e) {
    if (e instanceof T.UsageError) { err(`agent: ${e.message}\n${USAGE}`); return 2; }
    if (e instanceof T.Refusal) { err(`agent: refused: ${e.message}\n`); return 1; }
    err(`agent: ${e.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  for (const s of [process.stdout, process.stderr]) s.on('error', () => {});
  // The worker stops its host on a signal (a stop of a worker with no host yet, a shutdown) and ends after that turn.
  const ctl = { stopping: false, child: null };
  if (process.argv.includes('--worker')) {
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
      process.on(sig, () => {
        ctl.stopping = true;
        if (ctl.child) { try { ctl.child.kill('SIGTERM'); } catch { /* gone */ } }
      });
    }
  }
  main(process.argv.slice(2), { deps: { ctl } }).then((code) => { process.exitCode = code; });
}

module.exports = { main, parseArgs, USAGE };
