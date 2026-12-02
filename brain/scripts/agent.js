#!/usr/bin/env node
'use strict';
/**
 * agent.js — `aos agent`: one ongoing chat per agent, the Chief of Staff (`persona`) on top (spec 2026-11-29-agents-chat
 * §4.2). The thread files are lib/agent-threads.js, the turns lib/agent-run.js; the Agents tab, routines and the
 * agenticos tools all call this same file.
 *
 *   send <id> [--from user|agent:<id>|routine:<slug>] [--ref <r>] -- <text>
 *        append the input row and start the agent's background worker, or queue it behind the running turn
 *   send --group <g> [--from user|routine:<slug>] -- <text>
 *        a message to a group chat (lib/agent-groups.js): its row in the group's thread, then each member it @mentions
 *        (@everyone: all, the lead too; nobody: the Chief of Staff, the group's lead) takes it in its group session; with
 *        the Chief of Staff off, a message for the lead gets a "no lead" row. An agent's post in a group wakes nobody
 *   send <member> --group <g> [--from …] [--ref <r>] -- <text>
 *        that one member (or the lead) takes it in the group, as the lead's handoffs do; refused for a non-member
 *   group new <g> --name <text> [--members <a,b>]   a group chat the Chief of Staff leads, its members agents.json ids
 *   group add <g> <member>  ·  group remove <g> <member>
 *        who is in it; the lead is never added or removed. All three refused headless
 *   decide <id> <card> allow|deny
 *   decide <id> <card> always --rule <the rule the card shows>
 *   decide <id> <card> allow --expect <sha256 of the text the card shows>
 *        answer a card in <id>'s chat (the Agents tab's buttons): an approval card's waiting turn goes on or is denied, and
 *        always keeps the card's rule in the agent's allow list when it is the rule the request holds; an instructions
 *        card's allow, when the text shown is the text requested, writes the agent's instructions and its next turn starts
 *        a new session; a routine card's (Create), likewise, runs aos routines new with the routine the card shows, then
 *        its sync (lib/agent-approve.js).
 *        Refused headless, so no agent answers its own card
 *   new <id> --name <text> [--host claude|codex]
 *        make an agent: its agent file on that host (else the configured default) with a stub that asks for its job, seated
 *        in the Chief of Staff's team when there is one. Refused headless
 *   set <id> --workdirs <a,b>     the vault folders the agent may write (comma-separated; empty clears). Refused headless
 *   attach <id>                   Open in Code: the agent's session in this terminal; its turns come into the chat when it
 *                                 exits, and messages sent meanwhile wait for it. Refused headless
 *   stop <id>                     drop the queue and stop the running turn (its run row ends `killed`)
 *   list [--json]                 each agent: running, held, queued, workdirs, its session's host, last row; each group:
 *                                 its name, members, last row and the members running a turn in it
 *   note <id> --kind routine|team [--slug <s>] [--status <s>] -- <text>
 *        a row that starts no turn: a routine's result, a seat run or channel post for a team lead (D22)
 *   --worker <id>                 the detached worker `send` starts (not for people)
 *
 * Exit 0 on success, 1 when the request is refused (no such agent or group, the Chief of Staff is off; a card that is
 * unknown, answered or expired, or instructions that could not be written; decide, new, set, attach or a group verb
 * headless; a group message one of its targets could not take, once every target was tried), 2 on a usage error.
 */
const T = require('./lib/teams.js');
const AR = require('./lib/agent-run.js');
const AM = require('./lib/agent-manage.js');

const USAGE = `usage: aos agent send <id> [--from user|agent:<id>|routine:<slug>] [--ref <r>] -- <text>
       aos agent send --group <g> [--from user|routine:<slug>] -- <text>
       aos agent send <member> --group <g> [--from …] [--ref <r>] -- <text>
       aos agent group new <g> --name <text> [--members <a,b>]
       aos agent group add|remove <g> <member>
       aos agent decide <id> <card> allow|deny
       aos agent decide <id> <card> always --rule <rule>
       aos agent decide <id> <card> allow --expect <sha256>
       aos agent new <id> --name <text> [--host claude|codex]
       aos agent set <id> --workdirs <a,b>
       aos agent attach <id>
       aos agent stop <id>
       aos agent list [--json]
       aos agent note <id> --kind routine|team [--slug <s>] [--status <s>] -- <text>
`;
const BOOL = new Set(['json']);
const VALUE = new Set(['from', 'ref', 'kind', 'slug', 'status', 'worker', 'rule', 'expect', 'name', 'host', 'workdirs', 'group', 'members']);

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

/** What a group send did, in one line (agent-groups.js sendGroup's result). */
function groupSent(r) {
  const parts = [];
  if (r.started.length) parts.push(`sent to ${r.started.join(', ')}`);
  if (r.queued.length) parts.push(`queued behind the current turn of ${r.queued.join(', ')}`);
  if (r.held.length) parts.push(`waiting while ${r.held.join(', ')} ${r.held.length === 1 ? 'is' : 'are'} open in Code`);
  if (r.noLead) parts.push(`no lead: ${r.noLead}`);
  if (r.failed.length) parts.push(`not taken by ${r.failed.map((f) => f.id).join(', ')}`);
  return parts.join('; ') || 'nobody took it';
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
  const started = Date.now();
  try {
    const v = vault || require('./lib/paths.js').VAULT;
    if (flags.worker) {
      try {
        await AR.runWorker(v, flags.worker, { env, deps: { ...(cfg ? { cfg } : {}), ...deps } });
      } catch (e) {
        AR.workerFailed(flags.worker, e, { env, since: started }); // its stdio goes nowhere: runs.jsonl says why
        throw e;
      }
      return 0;
    }
    if (flags.group !== undefined && verb !== 'send') throw new T.UsageError('--group goes with send');
    if (flags.members !== undefined && !(verb === 'group' && id === 'new')) throw new T.UsageError('--members goes with group new');
    switch (verb) {
      case 'send': {
        if (flags.group !== undefined) {
          // Every target is tried; one that could not take it is a row in the group and a line here, and the exit is 1.
          const r = require('./lib/agent-groups.js').sendGroup(v, flags.group, { text: needText(), from: flags.from || 'user', ref: flags.ref, only: id || null }, { env, spawn, ...(cfg ? { cfg } : {}) });
          say(`posted in ${flags.group}: ${groupSent(r)}`);
          for (const f of r.failed) err(`agent: ${f.id} did not get it: ${f.why}\n`);
          return r.failed.length ? 1 : 0;
        }
        needId();
        const r = AR.startTurn(v, id, { kind: 'user', from: flags.from || 'user', ref: flags.ref, text: needText() }, { env, spawn, ...(cfg ? { cfg } : {}) });
        say(r.started ? `sent to ${id}` : r.held ? `queued: ${id}'s session is open in Code` : `queued behind ${id}'s current turn`);
        return 0;
      }
      case 'decide': {
        needId();
        if (!card || !choice) throw new T.UsageError('decide needs <id> <card> allow|always|deny');
        const r = require('./lib/agent-approve.js').decide(v, id, card, choice, { env, rule: flags.rule, expect: flags.expect, ...(cfg ? { cfg } : {}), ...(deps.routines ? { routines: deps.routines } : {}) });
        if (r.type === 'routine') {
          const file = `brain/routines/${r.slug}.md`;
          if (choice === 'deny') say(`denied ${card}`);
          else if (r.created && r.synced) say(`allowed ${card}: routine ${r.slug} is written (${file}) and scheduled; it runs as ${r.agent}`);
          else if (r.created) { say(`allowed ${card}: routine ${r.slug} is written (${file}), it runs as ${r.agent}`); err(`agent: its schedule is not applied yet: ${r.why}; aos routines sync applies it\n`); return 1; }
          else { err(`agent: allowed ${card}, but routine ${r.slug} was not written: ${r.why}\n`); return 1; }
          if (r.warning) err(`agent: ${r.warning}\n`);
          return 0;
        }
        if (r.type === 'instructions') {
          if (choice === 'deny') say(`denied ${card}`);
          else if (r.applied) say(`allowed ${card}: ${r.target}'s instructions are written (${r.hosts.join(', ')}), and its next turn starts a new session`);
          else { err(`agent: allowed ${card}, but ${r.target}'s instructions were not written: ${r.why}\n`); return 1; }
          if (r.warning) err(`agent: ${r.warning}\n`);
          return 0;
        }
        if (choice === 'deny') say(`denied ${card}`);
        else if (r.kept) say(`allowed ${card}; ${r.rule} is in ${id}'s allow list now`);
        else say(`allowed ${card} once${choice === 'always' ? `; the rule was not kept: ${r.why}` : ''}`);
        if (r.warning) err(`agent: ${r.warning}\n`);
        return 0;
      }
      case 'new': {
        needId();
        if (flags.name === undefined) throw new T.UsageError('new needs --name <text>');
        const r = AM.newAgent(v, id, { name: flags.name, host: flags.host, env, deps, ...(cfg ? { cfg } : {}) });
        say(`made ${id} on ${r.host === 'claude' ? 'Claude Code' : 'Codex'} (${r.file}); ${r.member ? `it joined the ${r.team} team` : `not seated: ${r.seat}`}`);
        if (r.copyNote) err(`agent: ${id}'s copy for ${r.host === 'claude' ? 'Codex' : 'Claude Code'} was not written (${r.copyNote}); aos agents sync writes it\n`);
        if (!r.indexed) err(`agent: brain/_index/agents.json does not list ${id} yet (${r.indexNote}); aos agents sync refreshes it\n`);
        return 0;
      }
      case 'set': {
        needId();
        if (flags.workdirs === undefined) throw new T.UsageError('set needs --workdirs <a,b> (an empty value clears them)');
        const list = AM.setWorkdirs(v, id, flags.workdirs, { env, ...(cfg ? { cfg } : {}) });
        say(`${id}'s working folders: ${list.length ? list.join(', ') : 'none'}`);
        return 0;
      }
      case 'attach': {
        needId();
        const r = await AM.attachAgent(v, id, { env, spawn, deps, ...(cfg ? { cfg } : {}) });
        say(`copied ${r.copied} row(s) from the Code session into ${id}'s chat${r.note ? ` (${r.note})` : ''}`);
        if (r.error) { err(`agent: the ${r.host === 'claude' ? 'Claude Code' : 'Codex'} session did not start: ${r.error}\n`); return 1; }
        return 0;
      }
      case 'stop': {
        const r = await AR.stopAgent(v, needId(), { env });
        const dropped = r.dropped ? `; dropped ${r.dropped} queued message(s)` : '';
        if (r.stopped) say(`stopped ${id}${r.run ? ` (${r.run})` : ''}${dropped}`);
        else if (r.finishing) say(`${id} is still finishing its turn${dropped}`); // its lock outlived stop's waits
        else say(r.dropped ? `${id} had no turn running${dropped}` : `${id} is not running`);
        return 0;
      }
      case 'group': {
        const GR = require('./lib/agent-groups.js');
        const [, sub, g, member] = positional;
        if (!['new', 'add', 'remove'].includes(sub)) throw new T.UsageError(`group takes new, add or remove, not ${sub || 'nothing'}`);
        if (!g) throw new T.UsageError(`group ${sub} needs <g>`);
        // one form each, as the other verbs: no stray argument, flag or -- text
        const extra = Object.keys(flags).filter((k) => !(sub === 'new' && (k === 'name' || k === 'members')));
        if (extra.length) throw new T.UsageError(`group ${sub} takes no --${extra[0]}`);
        if (positional.length > (sub === 'new' ? 3 : 4)) throw new T.UsageError(`group ${sub} takes ${sub === 'new' ? '<g> --name <text> [--members <a,b>]' : '<g> <member>'}, not ${positional.slice(sub === 'new' ? 3 : 4).join(' ')}`);
        if (text !== null) throw new T.UsageError(`group ${sub} takes no -- text`);
        if (sub === 'new') {
          if (flags.name === undefined) throw new T.UsageError('group new needs --name <text>');
          const r = GR.newGroup(v, g, { name: flags.name, members: flags.members, env, ...(cfg ? { cfg } : {}), ...(deps.dirs ? { dirs: deps.dirs } : {}) });
          say(`made the group ${r.id} ("${r.name}"): the Chief of Staff leads it; ${r.members.length ? `members: ${r.members.join(', ')}` : 'no members yet'}`);
          return 0;
        }
        if (!member) throw new T.UsageError(`group ${sub} needs <g> <member>`);
        if (sub === 'add') { GR.addMember(v, g, member, { env }); say(`${member} joined ${g}`); } else { GR.removeMember(v, g, member, { env }); say(`${member} left ${g}`); }
        return 0;
      }
      case 'list': {
        // { id, running, run, held, queued, workdirs, sessionHost, last, weekUsd, weekRuns }: the HUD reads this, never the
        // config home (weekUsd / weekRuns: its last 7 days of runs.jsonl, agent-run.js weekSpend); each group's { id, name,
        // members, last, running } (agent-groups.js listGroups)
        const rows = AR.listThreads(v, { env, ...(cfg ? { cfg } : {}) });
        const groups = require('./lib/agent-groups.js').listGroups(v, { env });
        if (flags.json) { out(`${JSON.stringify({ schema: 1, agents: rows, groups }, null, 2)}\n`); return 0; }
        if (!rows.length && !groups.length) { say('No agent chats yet. `aos agent send <id> -- <text>` starts one.'); return 0; }
        const lines = rows.map((r) => `${r.id}  ${r.running ? 'working' : 'idle'}${r.queued ? ` · ${r.queued} queued${r.stalled ? ' (no worker: send a message to run them, or stop)' : ''}` : ''}${r.held ? ' · open in Code' : ''}${r.last ? ` · last ${r.last.kind} ${r.last.ts}` : ''}`);
        for (const g of groups) lines.push(`group ${g.id}  ${g.members.length} member${g.members.length === 1 ? '' : 's'} · ${g.running.length ? `working: ${g.running.join(', ')}` : 'idle'}${g.last ? ` · last ${g.last.kind} ${g.last.ts}` : ''}`);
        say(lines.join('\n'));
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
  // The worker stops its host on a signal (a stop of a worker with no host yet, a shutdown) and ends after that turn; the
  // signal goes on the run row (a turn the user did not stop is `ended by <signal>`).
  const ctl = { stopping: false, child: null, signal: null };
  const at = process.argv.indexOf('--worker');
  if (at !== -1) {
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
      process.on(sig, () => {
        Object.assign(ctl, { stopping: true, signal: ctl.signal || sig });
        AR.stopHost(ctl); // the host's whole process group; the worker empties what is left before its check
      });
    }
    // An uncaught error: a worker-error row, its host's whole process group killed (nothing it started outlives the worker
    // to write after the reaper's check), and out; the next send reaps the lock and closes the run.
    const started = Date.now();
    const crashed = (e) => {
      AR.workerFailed(process.argv[at + 1], e, { since: started });
      AR.stopHost(ctl, 'SIGKILL');
      process.exit(1);
    };
    process.on('uncaughtException', crashed);
    process.on('unhandledRejection', crashed);
  }
  main(process.argv.slice(2), { deps: { ctl } }).then((code) => { process.exitCode = code; });
}

module.exports = { main, parseArgs, USAGE };
