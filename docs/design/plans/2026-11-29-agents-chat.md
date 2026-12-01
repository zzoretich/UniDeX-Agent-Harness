# Agents chat: build plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** turn the Agent Workspace tab into **Agents**: one ongoing chat per agent, the Chief of Staff on top as the
front door, handoffs, approval cards, routine owners and group chats, run on either host by a new `aos agent` verb.

**Architecture:** the runtime owns every turn. `brain/scripts/agent.js` (`aos agent`) appends to thread files under
`persona/agents/<id>/` and starts a detached worker (`lib/agent-run.js`) that runs the host through a new
`headless.agentArgs` and parses its stream with `lib/session-events.js`. New agenticos MCP tools (`approve`,
`agent_ask`, …) connect turns to the user and to each other. The HUD only tails the thread files and runs `aos agent`
behind a new `agent-chat` surface.

**Tech stack:** runtime Node ≥ 20 CommonJS, `node:test` (`npm test -w brain/scripts`), MCP via the existing
`@modelcontextprotocol/sdk` + `zod`; HUD TypeScript (`npm test -w hud`, `npm run typecheck`); app unit and e2e
(`cd app && npm run test:unit && npm run test:e2e`).

**Spec:** `docs/design/specs/2026-11-29-agents-chat-design.md` (D1–D33). Built on `feat/agents-chat` in the worktree
`~/AgenticOS-Workbench.worktrees/agents-chat`, base `1ad03d90` (2.9.1). Mockups are in a private canvas; the spec's
decisions are the contract.

## Global constraints

- Tab id stays `agent-teams`, `agents` stays an alias; label **Agents**, icon `bot`, today's rail slot (D2).
- Every turn runs through `aos agent` → `lib/agent-run.js` → `headless.agentArgs`; nothing else builds a host argv for a chat turn, and the HUD never spawns a host (D10).
- Chat data: `persona/agents/<id>/`, `persona/groups/<id>/`; approval state: `<config home>/agenticos-agents/<id>/`; the Chief of Staff's id is `persona` (D21).
- Claude turns: `--permission-mode default --permission-prompts host --permission-prompt-tool mcp__plugin_agenticos_agenticos__approve` with D24's allowlist; Codex turns: `exec … --json -s workspace-write --approve-for-me` rooted at the agent's folders (D11, D12, D24).
- Defaults (config `agents.*`): `perTurnUsd` 1, `perDayUsd` 10, `cardTtlMin` 30, `askTimeoutSec` 600, `maxHops` 8; a user-started turn's card lives 24 h; the chat window is 200 rows; a group turn's context is the last 30 rows.
- Workers run under `headlessEnv` (`AOS_HEADLESS=1`); `decide`, `set`, `new` and `attach` refuse headless.
- Only the Chief of Staff calls `agent_ask` / `agent_read` (D22, D31); `agent_ask` refuses a target already in `AOS_AGENT_CHAIN` (D27).
- STATE and `MEMORY.md` go in a `<context>` block at the head of every prompt, never the system prompt (D33).
- No new runtime dependency. macOS and Linux. Every hook path keeps exiting 0 with empty stdout.
- Public repo: fixtures and docs use generic names (`assistant`, `researcher`, a Chief of Staff called `Chief`); no absolute home paths (`os.homedir()`, `os.tmpdir()`).
- Never run a test file with bare `node --test` (it writes the real vault): `npm test`, or `--require ./tools/test-env.js`.
- `plugin/` is the source: run `npm run build:codex-plugin` and commit `codex-plugin/` in the same commit.
- CSS classes `.aos-ag-*`, `--udx-*` tokens only (`npm run check:hex` clean). Tour `since: "2.10.0"` (bump it if the release gets another number). Every CHANGELOG Added/Changed bullet carries `<!-- tour: … -->` or `<!-- no-tour: … -->`.
- Commits authored as the GitHub login with its noreply address; trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` only.

## Review focus

1. **A worker that died mid-turn** (app quit, `kill -9`, reboot) leaves `running.json`: the next `send` reaps it (pid plus process start, as `team-run`'s `processStart`), writes a `run` end row `status: killed`, and drains the queue; the row never says "Working…" forever. Pinned in Task 4.
2. **Two sends at once** (a double click, a routine firing during a user message): exactly one worker starts and both inputs run in arrival order; no row is lost. Pinned in Task 4.
3. **A torn or huge thread** (a half-written last line; 50,000 rows): the runtime appends on a fresh line, readers skip the torn line, the HUD shows the last 200 and "older". Pinned in Task 1 and Task 10.
4. **The agent's host went away** (its saved session is Claude's, but Claude is now off or signed out): the turn writes a `cap` card saying why, never resumes a Claude session under Codex, and the composer says so. Pinned in Task 4 and Task 12.
5. **A thread whose agent is gone** (renamed or deleted file, no `agents.json` row): the list keeps it as a dim "no agent" row with its thread readable and the composer off. Pinned in Task 10.

---

## File structure

| File | PR | New / changed | What |
|---|---|---|---|
| spec, this plan | 1 | new | committed first |
| `brain/scripts/lib/agent-threads.js` (+ test) | 1 | new | paths, rows, state, the lock file, `agent.json` |
| `brain/scripts/lib/host.js`, `persona/duty-guard.js` | 1 | changed | `aosConfigHome(env)` moves into `host.js` |
| `brain/scripts/lib/headless.js`, `test/headless.test.js` | 1 | changed | `agentArgs`, `contextBlock` |
| `brain/scripts/lib/agent-run.js`, `brain/scripts/agent.js` (+ tests) | 1 | new | the worker; `aos agent send|stop|list|note|decide|set|new|attach` |
| `brain/scripts/lib/agent-approve.js`, `lib/agent-ask.js`, `sdk/lib/agent-tools.js` (+ tests) | 1 | new | approvals, handoffs, the MCP tools |
| `brain/scripts/sdk/mcp-server.js` | 1 | changed | `registerAgentTools` |
| `brain/scripts/lib/teams.js` | 1 | changed | export `AGENT_RE`; a lead may be `agent: persona` (D30) |
| `brain/scripts/sdk/lib/spend-ledger.js`, `persona/record-spend.js` | 1 | changed | the `agent:` family and its daily cap |
| `brain/scripts/config.default.json`, `lib/settings-schema.js`, `hud/src/data/aosConfig.ts` | 1 | changed | `agents.*` keys |
| `plugin/bin/aos`, `cli/plugin-manifests.test.js` | 1 | changed | the `agent` arm |
| `app/src/shared/surfaces.ts`, `app/tests/unit/write-policy.test.ts`, `SECURITY.md` | 1 | changed | the `agent-chat` surface, `verified: false` |
| `plugin/commands/agents.md`, `plugin/commands/team.md`, `codex-plugin/**` | 1 | changed | the tools and the tab's name; rebuilt |
| `brain/scripts/lib/routines-store.js`, `routines/run-routine.js`, `cli/aos.js` (+ tests) | 2 | changed | `agent:`, agent routines, `aos routines new` |
| `brain/scripts/persona/run-duty.sh`, `lib/team-run.js` | 2 | changed | a `routine` row per duty, a `team` row per seat run |
| `hud/src/data/agentThreads.ts`, `hud/src/data/agentWriter.ts` (+ tests) | 3 | new | thread and list models; argv builders |
| `hud/src/views/AgentsTab.ts`, `hud/src/views/agents/{List,Chat,Cards,Composer,Panel}.ts`, `hud/src/ui/NewAgentModal.ts` | 3 | new | the tab |
| `hud/src/views/AgentWorkspaceTab.ts`, `views/workspace/{Tree,NeedsPane,TeamPane,ActivityPane,SettingsPane}.ts` | 3 | removed | replaced (D16); `ItemsPane`, `AgentPane` blocks move into `views/agents/Panel.ts` |
| `hud/src/views/WorkbenchView.ts`, `hud/main.ts`, `hud/styles.css`, `hud/src/ui/noTextBoxes.test.ts` | 3 | changed | label, wiring, `.aos-ag-*`, the panel joins the no-text-box list |
| `hud/src/tour/{steps.json,steps.ts,whatsnew.json}` | 3 | changed | chapter `agents`, the 2.10.0 card |
| `app/tests/e2e/agents.spec.ts`, `variants.spec.ts`, `teams-writes.spec.ts`, `COVERAGE.md`, `docs/app-smoke.md`, `CHANGELOG.md` | 3 | new / changed | replaces `agent-workspace.spec.ts`; AG rows; smoke per host |
| `brain/scripts/lib/agent-groups.js` (+ test), `hud/src/views/agents/Group*.ts` | 4 | new | groups, runtime and UI |
| `README.md`, `docs/commands.md`, `docs/assets/screens/agents.png`, `vault-template/persona/identity.template.md` | 5 | changed | docs; the surface flipped on after its live checks |

---

## PR 1: runtime (`feat: aos agent — threads, background turns, approvals and handoffs`)

### Task 1: the live check (D11), then the thread store

**Files:** Create `brain/scripts/lib/agent-threads.js`, `brain/scripts/test/agent-threads.test.js`. Modify
`brain/scripts/lib/host.js` (add `aosConfigHome`), `brain/scripts/persona/duty-guard.js:162-167` (use it).

**Interfaces:** Produces `PERSONA_ID = 'persona'`, `ROW_KINDS` (`user text step ask asked answer card decision routine
team run`), `threadDir(vault, id, { group = false } = {}) → string`, `approvalDir(id, env = process.env) → string`
(`<aosConfigHome>/agenticos-agents/<id>`), `appendRow(dir, row) → row` (adds `schema: 1`, `id: r_<base36 ms><4 hex>`,
`ts`), `readRows(dir, { last } = {}) → { rows, torn }`, `readState(dir) → State`, `updateState(dir, fn) → State`,
`readAgentConfig(dir) → { workdirs: string[] }`, `takeLock(dir, info) → boolean`, `lockInfo(dir) → object | null`,
`releaseLock(dir)`.

- [ ] **Step 1: The live check. Ask the user first: it spends about $0.05.** In a scratch dir, a 20-line MCP server whose one tool answers `{behavior:"deny", message:"probe"}` and logs its input; run `claude -p "create the file probe.txt containing hi" --permission-mode default --permission-prompts host --permission-prompt-tool mcp__probe__ask --mcp-config <cfg> --output-format json` with `Read` allowed only. Expected: the tool's log names `Write`, no `probe.txt` exists, the reply mentions the denial. Record the command and result for the PR body. **If the tool was not called, stop and bring it back to the user (spec §8).**
- [ ] **Step 2: Write the failing tests** in `agent-threads.test.js` (temp vault, `AOS_CONFIG` in a temp dir):
  - `threadDir: agents and groups beside persona/teams` → `persona/agents/assistant`, `persona/groups/crew`; `threadDir(v, '../x')` throws.
  - `approvalDir is outside the vault, beside duty-guard` → `path.join(path.dirname(AOS_CONFIG), 'agenticos-agents', 'assistant')`.
  - `appendRow stamps schema, id and ts and refuses an unknown kind` (`kind: 'nope'` throws; two rows get distinct ids).
  - `a torn tail: the next append starts a fresh line and readRows skips the torn one` (write `{"kind":"text"` with no newline, append, `readRows` → one row, `torn === 1`).
  - `readRows last: 200 of 50,000 rows without reading them all into JSON` (assert `rows.length === 200`, last row's `n === 49999`).
  - `the lock: one taker; a dead pid's lock is reported dead` (`takeLock` twice → `true`, `false`; a lock with pid 999999 → `lockInfo(...).alive === false`).
  - `duty-guard's snapshot dir is unchanged` (existing duty-guard tests stay green).
- [ ] **Step 3: Run** `npm test -w brain/scripts`. Expected: FAIL, no module.
- [ ] **Step 4: Implement.** `appendRow` opens with `a`, writes `\n` first when the file's last byte is not a newline; `readRows` reads the tail backwards in 64 KiB blocks until it has `last` complete lines; `takeLock` uses `fs.openSync(file, 'wx')` and records `{pid, start: processStart(pid), run, startedAt}` (reuse `teams.processStart`); `updateState` under `teams.withLock`.
- [ ] **Step 5: Run.** Expected: PASS, duty-guard tests included.
- [ ] **Step 6: Commit** the spec, this plan and the store — `feat: agent thread files and their lock`.

### Task 2: config keys and the `agent:` spend family

**Files:** Modify `brain/scripts/config.default.json:32` (`agents`), `brain/scripts/lib/settings-schema.js`,
`hud/src/data/aosConfig.ts` (types :39-71, `VAULT_CONFIG_DEFAULTS` :131), `brain/scripts/sdk/lib/spend-ledger.js:61`,
`brain/scripts/persona/record-spend.js`. Tests in `spend-ledger.test.js`, `record-spend.test.js`, `settingsDefaults.test.ts`.

**Interfaces:** Produces config `agents: { sync, exclude, perTurnUsd: 1, perDayUsd: 10, cardTtlMin: 30,
askTimeoutSec: 600, maxHops: 8 }`; `AGENT_ROWS = /^agent:/` and `agentSpendToday(rows, now) → number` exported from
`spend-ledger.js`.

- [ ] **Step 1: Write the failing tests:** `an agent: row is not hook spend` (a `feature: 'agent:assistant'` row leaves the hook total at 0); `agentSpendToday sums today's agent: rows only` (two today, one yesterday, one `routine:x` → the two); the settings-schema test lists the five keys with their defaults and ranges (`perTurnUsd` 0.05–20, `perDayUsd` 0–200, `cardTtlMin` 1–1440, `askTimeoutSec` 30–3600, `maxHops` 1–20); `settingsDefaults.test.ts` stays in step with `config.default.json`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** (add `agent` to `HOOK_EXCLUDE`, the new regex and sum beside `TEAM_ROWS`).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: agents.* config keys and the agent: spend family`.

### Task 3: `agentArgs` and the context block

**Files:** Modify `brain/scripts/lib/headless.js` (beside `seatArgs` :355, exports :401); test `test/headless.test.js`.

**Interfaces:** Produces `agentArgs(host, { agent, persona = false, system, prompt, context = '', session, newSession,
model, effort, budget, allowed = [], cwd, addDirs = [] }) → { argv, stdin }` and `contextBlock({ state, memory, group })
→ string` (`''` when all are empty, else `<context>\n…\n</context>\n\n`).

- [ ] **Step 1: Write the failing tests:**
  - `claude, an agent resuming`: `agentArgs('claude', { agent: 'assistant', prompt: 'hi', session: 'S1', budget: 1, allowed: ['Read', 'Edit(persona/agents/assistant/**)'] }).argv` deep-equals `['-p', 'hi', '--output-format', 'stream-json', '--verbose', '--resume', 'S1', '--agent', 'assistant', '--permission-mode', 'default', '--permission-prompts', 'host', '--permission-prompt-tool', 'mcp__plugin_agenticos_agenticos__approve', '--allowedTools', 'Read,Edit(persona/agents/assistant/**)', '--max-budget-usd', '1.00']`.
  - `claude, the Chief of Staff's first turn`: `{ persona: true, system: 'ID', newSession: 'N1', … }` has `--session-id N1` and `--append-system-prompt ID`, and no `--agent`.
  - `the prompt opens with the context`: `prompt: 'hi', context: contextBlock({ memory: 'm' })` → the `-p` value starts `<context>` and ends `hi`.
  - `codex, first turn and resume`: first → `argv` starts `['exec', '-', '--json', '-s', 'workspace-write', '--approve-for-me', '-C', cwd]` with `--add-dir` per dir, `stdin` = body, `---`, context, prompt; with `session: 'T1'` → `['exec', 'resume', 'T1', '-', …]` and `stdin` without the body.
  - `contextBlock: empty is empty; a group's rows come last`.
- [ ] **Step 2: Run** `npm test -w brain/scripts`. Expected: FAIL.
- [ ] **Step 3: Implement** (reuse `seatArgs`' `set()` and effort checks; `model`/`effort` as `seatArgs` adds them).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: headless.agentArgs for resumed chat turns on both hosts`.

### Task 4: the worker and `aos agent send|stop|list|note`

**Files:** Create `brain/scripts/lib/agent-run.js`, `brain/scripts/agent.js`, `brain/scripts/test/agent-run.test.js`
(fake `claude` and `codex` written as `team-run.test.js:20-50` does, emitting a `stream-json` / `exec --json` turn).
Modify `plugin/bin/aos:98` (`agent) SCRIPT=agent.js ;;`), `cli/plugin-manifests.test.js`, `lib/teams.js` (export
`AGENT_RE`).

**Interfaces:** Consumes Task 1–3. Produces `resolveAgent(vault, id, { cfg, env }) → { host, bin, model, effort, agent,
persona, reason }`, `allowedFor(vault, id, host) → string[]`, `startTurn(vault, id, input, { env, spawn }) → { queued }`,
`runWorker(vault, id, { env, deps }) → Promise<void>` (one turn per queued input until the queue is empty), and the CLI
`main(argv, { out, err, env }) → exit code` with `send <id> [--from …] [--ref …] -- <text>`, `stop <id>`, `list --json`,
`note <id> --kind routine|team [--slug s] [--status s] -- <text>`. Exit 0 ok, 1 refused, 2 usage.

- [ ] **Step 1: Write the failing tests:**
  - `send appends the user row and one worker runs the turn`: rows `user`, `run` start, `text` "hello", `run` end `status: ok`; `state.sessions.direct` = the fake's session id; the fake's argv log shows `--session-id` on turn 1 and `--resume <id>` on turn 2.
  - `two sends at once run in order with one worker` (Review focus 2): fire both before awaiting; one `running.json` taken; rows `user a, …, user b, …`.
  - `a dead worker's lock is reaped` (Review focus 1): seed `running.json` with pid 999999 → the next `send` writes `run` end `status: killed`, then runs.
  - `stop kills the worker and writes status: killed`.
  - `the agent's host is off: a cap card, no spawn` (Review focus 4): `hosts.claude.enabled: false` with a Claude session saved → one `card` row `type: 'cap'`, the fake log empty.
  - `the daily cap: perDayUsd spent → a cap card`; `ledger rows are feature agent:<id> with the fake's usd`.
  - `allowedFor: the agent's non-writing tools, its folders, the agenticos tools, allow.json`: an agent file with `tools: Read, Write, Bash, mcp__mail__search` → includes `Read`, `mcp__mail__search`, `Edit(persona/agents/assistant/**)`, `Write(persona/assistant/**)` for a workdir, `mcp__plugin_agenticos_agenticos__todo_add`; never bare `Write` or `Bash`.
  - `persona: resolveChief picks the host, IDENTITY goes in --append-system-prompt, STATE in the context`.
  - `persona's allowlist is the duties' scope: Edit/Write on persona/** but never a write_areas GUARDED path (persona/IDENTITY.md, persona/duties/ …)` (D24).
  - `codex: a refused action ends the turn with a codex-blocked card` (the fake emits an `item.completed` with a declined command).
  - `note writes a routine row and starts no worker`; `send refuses a missing agent` (exit 1, "no agent named").
  - `plugin-manifests: bin/aos routes agent to agent.js`.
- [ ] **Step 2: Run** `npm test -w brain/scripts` and `npm test -w cli`. Expected: FAIL.
- [ ] **Step 3: Implement.** `startTurn` appends the input row, pushes it on `state.queue`, and spawns `node agent.js --worker <id>` detached (`respawnDetached`) unless `lockInfo` is alive or `state.held`. `runWorker` takes the lock, pops inputs, builds `agentArgs` (host from the seat's provider in any team, else the agent file's host, else `resolveRunner`; `persona` through `resolveChief`), spawns with `headlessEnv` plus `AOS_AGENT_ID`, `AOS_AGENT_RUN`, `AOS_AGENT_CHAIN`, `AOS_AGENT_HOPS`, feeds stdout to `createParser(host)`, maps `text` → `text`, `tool` → `step`, `session` → state, `usage`/`done` → the `run` end row and `recordSpend({ feature: 'agent:<id>' })`; appends `runs.jsonl`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: aos agent send runs an agent's turn in the background`.

### Task 5: approval cards — `approve` and `aos agent decide`

**Files:** Create `brain/scripts/lib/agent-approve.js`, `brain/scripts/sdk/lib/agent-tools.js`,
`brain/scripts/test/agent-approve.test.js` (MCP client as `routine-list-tool.test.js`). Modify `sdk/mcp-server.js`
(call `registerAgentTools` beside `registerComputerTools` :418), `agent.js` (`decide`).

**Interfaces:** Produces `requestApproval({ vault, id, run, toolName, input, started, env, now, pollMs = 500 }) →
Promise<{ behavior: 'allow', updatedInput } | { behavior: 'deny', message }>`, `decide(vault, id, card, choice, { env })`,
`expireCards(vault, id, { now, cfg })`, `registerAgentTools(server, { vault, env })`; MCP `approve {tool_name, input}`.

- [ ] **Step 1: Write the failing tests:**
  - `approve writes a card and waits; decide allow returns allow with the input`: call `approve` with `AOS_AGENT_ID=assistant`, `AOS_AGENT_RUN=r1`; a `card` row appears (`type: 'approval'`, `title` names the tool); `decide(…, 'allow')` → the call resolves `{behavior:'allow', updatedInput: input}` and a `decision` row `by: 'user'`.
  - `always adds the exact rule to allow.json outside the vault` (`Bash(git status:*)` style for Bash, `Write(<path>)` for files).
  - `deny returns deny with a message the agent can read`.
  - `an unattended card expires as a deny after cardTtlMin` (`from: routine:x`, a clock 31 min on → `by: 'expired'`); `a user-started card lives 24 h`.
  - `a new user message denies the open card` (D28: `startTurn` with a `user` input while a card is open → `decision by: 'moved-on'`).
  - `decide refuses headless, an unknown card and an expired one` (exit 1, "expired").
  - `approve refuses without AOS_AGENT_ID` (deny, "not an agent turn").
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Card files go to `approvalDir(id)/cards/<card>.json` (`0600`); `requestApproval` polls for the answer file; `decide` refuses under `AOS_HEADLESS=1`; the tool's comment says it is the second headless vault writer, scoped to its own agent's thread (as `wrap_session`'s says).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: approval cards for agent turns through an agenticos prompt tool`.

### Task 6: handoffs and the scoped writers

**Files:** Create `brain/scripts/lib/agent-ask.js`, `brain/scripts/test/agent-ask.test.js`. Modify
`sdk/lib/agent-tools.js`.

**Interfaces:** Produces `callerOf(env, { vault, cfg }) → { id, via: 'turn' | 'session' } | null` (D31: an agent turn's
`AOS_AGENT_ID`; an interactive session counts as `persona` when the persona is on), `ask({ vault, caller, to, task, env,
cfg }) → Promise<{ status: 'answered', text, ref } | { status: 'started', ref }>`; MCP `agent_ask {to, task}`,
`agent_read {id, last}`, `todo_add {text}`, `notify_post {title, body, level}`.

- [ ] **Step 1: Write the failing tests:**
  - `the Chief of Staff asks: ask, asked and answer rows joined by ref; the answer comes back` (fake host answers "done").
  - `only the Chief of Staff may ask or read` (`AOS_AGENT_ID=assistant` → refused, "only the Chief of Staff").
  - `an interactive session is the Chief of Staff only while the persona is on; its rows say via: session`.
  - `a target already in the chain is refused` (`AOS_AGENT_CHAIN=persona,assistant`, `to: 'assistant'`); `hops past maxHops are refused`.
  - `past askTimeoutSec: started, then the late answer starts a report-back turn for persona` (timeout 1 s; a `user`-less queued input `from: agent:assistant` appears in `persona`'s queue).
  - `todo_add appends a #agent/<id> task to TODO.md; notify_post posts from <id>` (`lib/notifications.js` `post`).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** (`ask` uses `startTurn` with `--from agent:<caller> --ref <r>` and polls the receiver's rows for `answer` with that `ref`).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: the Chief of Staff hands work to agents with agent_ask`.

### Task 7: `new`, `set`, `attach`, the Chief of Staff's team, and the surface

**Files:** Modify `agent.js`, `agent-tools.js` (`agent_instructions`), `lib/teams.js` (D30), `app/src/shared/surfaces.ts`,
`app/tests/unit/write-policy.test.ts`, `SECURITY.md`, `plugin/commands/agents.md`, `plugin/commands/team.md`. Tests in
`agent-run.test.js`, `teams.test.js`, `write-policy.test.ts`.

**Interfaces:** Produces `chiefTeam(root) → Team | null` in `teams.js`; CLI `new <id> --name <text> [--host claude|codex]`,
`set <id> --workdirs <a,b>`, `attach <id>`; MCP `agent_instructions {text}` → an `instructions` card applied by
`decide`. Surface `agent-chat` with `MSG = /[\s\S]{1,8000}/`, `CARD = /c_[a-z0-9]{6,32}/`, `REL_LIST`
(comma-separated vault-relative paths, no `..`).

- [ ] **Step 1: Write the failing tests:**
  - `new writes the agent file on the picked host, seats it in the Chief of Staff's team, refuses headless and a taken id`.
  - `chiefTeam: the top-level team whose lead is agent: persona; none → null; two → the first by orderTeams`; `a lead with agent: persona is admitted although it has no agent file`.
  - `set stores workdirs; a path with .. or outside the vault is refused`.
  - `an approved instructions card writes the agent body and clears state.sessions` (D33).
  - `attach holds the session, runs the host with --resume, copies the new transcript turns in as rows, releases, drains the queue` (fake host; transcript read through `lib/code-mirror.js` `mirrorOnce`).
  - `write-policy`: `agent-chat` admits `agent.js send assistant -- <text with newlines>`, `decide assistant c_abc123 allow`, `set assistant --workdirs persona/assistant`, `stop assistant`, `new penny --name Penny --host codex`, `list --json` (background); refuses `send assistant <text>` without `--`, `set … --workdirs ../x`, `decide … maybe`; the surface is not in the verified default.
- [ ] **Step 2: Run** the three suites. Expected: FAIL.
- [ ] **Step 3: Implement**; SECURITY.md gets a row in the surfaces table and a paragraph on the write scope and the approval files outside the vault; `agents.md` and `team.md` name the Agents tab and say the Chief of Staff hands off with `agent_ask` (Claude form in the source). Then `npm run build:codex-plugin`.
- [ ] **Step 4: Run** `npm test`, `(cd app && npm run test:unit)`, `npm run lint`, `node tools/build-codex-plugin.js --check`. Expected: PASS.
- [ ] **Step 5: Commit** with `codex-plugin/` — `feat: aos agent new, set and attach, and the agent-chat surface`.

---

## PR 2: routines (`feat: routines run as their owner agent and post into its thread`)

### Task 8: `agent:` on prompt routines

**Files:** Modify `brain/scripts/lib/routines-store.js` (`KEY_ORDER` :36, `validate` :130), `routines/run-routine.js`
(`plan` :169, `runRoutine` :215). Tests `routines-store.test.js`, `run-routine.test.js`.

**Interfaces:** Consumes `startTurn`. A routine with `agent:` runs `startTurn(vault, agent, { kind: 'user', from:
'routine:<slug>', text: body })` and waits for its turn; ledger `routine:<slug>`; `routines.perDayUsd` applies.

- [ ] **Step 1: Write the failing tests:** `validate: agent must be a known agent id or persona, only on prompt routines`; `an agent routine runs through aos agent and its result is a routine row in the thread` (fake host); `its spend is routine:<slug> and counts against routines.perDayUsd, not agents.perDayUsd`; `a card from a routine turn expires as a deny and the routine records failed`.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: a prompt routine can run as its owner agent`.

### Task 9: proposing routines; duties and seat runs in threads

**Files:** Modify `cli/aos.js` (the `routines` verb: `new`), `sdk/lib/agent-tools.js` (`routine_propose`),
`persona/run-duty.sh` (after the entry is appended, :357-366), `lib/team-run.js` (after the runs row, :453). Tests in
`cli/routines.test.js` (or the existing routines CLI test), `agent-approve.test.js`, `team-run.test.js`.

**Interfaces:** CLI `aos routines new <slug> --name <t> --schedule "<cron>" --agent <id> -- <prompt>` (refused headless;
writes `brain/routines/<slug>.md`, then `sync`); MCP `routine_propose {name, schedule, prompt}` → a `routine` card whose
Create runs it through `decide`.

- [ ] **Step 1: Write the failing tests:** `routines new writes a valid routine and syncs; refused headless`; `routine_propose writes a routine card; decide allow creates it`; `run-duty appends one routine row to persona's thread with the duty's status` (a fake duty run); `a seat run appends a team row to its lead's thread, no turn`.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement** (`run-duty.sh` and `team-run.js` call `agent.js note`). **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with `codex-plugin/` if plugin text changed — `feat: propose routines from chat; duties and seat runs post to threads`.

---

## PR 3: the tab (`feat: the Agents tab — one chat per agent, the Chief of Staff on top`)

### Task 10: rows, list and argv in the HUD

**Files:** Create `hud/src/data/agentThreads.ts`, `agentThreads.test.ts`, `hud/src/data/agentWriter.ts`,
`agentWriter.test.ts`, a fixture vault `hud/src/data/fixtures/agents-vault/` (two agents, `persona`, a team led by
`agent: persona`, a Dev-like team, a torn thread, a thread with no agent). Modify `brain/scripts/lib/agents.js` (rows
:189-198 carry the agent file's `color`), `hud/src/data/agents.ts` (`AgentRow.color?: string`), `test/agents.test.js`.

**Interfaces:** Produces `type RowKind`, `interface ThreadRow`, `threadView(rows: ThreadRow[], window = 200) →
{ rows, older: number }`, `interface ListModel { hero: HeroModel; agents: ListRow[]; groups: ListRow[]; teams: TeamGroup[];
plugins: ListRow[] }`, `listModel(input) → ListModel`, `statusOf(tail, running, cards) → "working" | "needs" | "idle" |
"error"`, `needsYou(model) → ListRow[]` (oldest first), `colourOf(row) → string` (the agent file's `color` mapped to a
`--udx-*` accent, else a stable pick by id; `persona` is always ink, D5); argv builders `sendArgs(id, text)`, `decideArgs(id, card,
choice)`, `setWorkdirsArgs(id, dirs)`, `newAgentArgs(id, name, host?)`, `attachCommand(id)`, `agentIdFrom(name)`.

- [ ] **Step 1: Write the failing tests:** `agents.json rows carry color` (runtime); `colourOf: a file colour maps to its accent, none gives the same pick every time, persona is ink`; `the hero is persona; AGENTS = the Chief of Staff's team's members plus agents seated nowhere; other teams fold with the lead first; plugins read-only`; `persona off: hero.off === true`; `a thread whose agent is gone is a dim no-agent row with its rows` (Review focus 5); `threadView: 200 of 50,000, older counts the rest; a torn line is skipped` (Review focus 3); `needsYou: rows with an open card, oldest first, and pending gates on persona (on the lead when persona is off, D32)`; argv builders deep-equal the surface's shapes from Task 7.
- [ ] **Step 2: Run** `npm test -w hud`. Expected: FAIL. **Step 3: Implement.** **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: the Agents tab's thread and list models`.

### Task 11: the tab shell, the list, the rail

**Files:** Create `hud/src/views/AgentsTab.ts`, `views/agents/List.ts`. Modify `WorkbenchView.ts:56` (label "Agents"),
the tab factory beside :591-597, `hud/main.ts` (palette names), `hud/styles.css`. Remove `AgentWorkspaceTab.ts`,
`views/workspace/{Tree,NeedsPane,TeamPane,ActivityPane,SettingsPane}.ts` and their tests' cases. Tests: a new
`views/agents/list.test.ts` (as `workspace/panes.test.ts` renders into a fake DOM).

**Interfaces:** `class AgentsTab` with the same constructor and lifecycle as `AgentWorkspaceTab` (:47-91);
`renderList(host: HTMLElement, ctx: AgentsCtx)`; `AgentsCtx { model, selected, filter, select(id), … }`.

- [ ] **Step 1: Write the failing tests:** `the hero card shows the name, CHIEF OF STAFF, the one line and Needs you · <what>`; `chips All · Needs you · Working filter the rows`; `a row shows the agent's colour, its ring by status and its last line`; `↑↓ walk the rows, Enter selects`; `the rail says Agents and agents still opens it`; `the rail badge counts pending gates plus open cards` (D17, `WorkbenchView.ts:462`).
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement** (watchers on `persona/agents/`, `persona/groups/`, teams and `agents.json`; today's 30 s tick and sweep). **Step 4: Run** `npm test -w hud && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** — `feat: the Agents list with the Chief of Staff on top`.

### Task 12: the chat, its cards and the composer

**Files:** Create `views/agents/{Chat,Cards,Composer}.ts`, `views/agents/chat.test.ts`.

**Interfaces:** `renderChat(host, ctx)`, `renderCard(host, row, ctx)`, `renderComposer(host, ctx)`; tails with
`CacheTail` (`data/codeChat.ts:18`).

- [ ] **Step 1: Write the failing tests:** `user, text and folded step rows render in order`; `an Asked pill opens the receiver's thread at its ref`; `an approval card's buttons run decide with the card id; an expired card shows expired, no buttons`; `pending gates draw in persona's chat at their open time and act through today's gate actions`; `a codex-blocked card's Continue in Code runs attachCommand`; `the composer runs send; with the agent's host off it is disabled and says why` (Review focus 4); `Open in Code runs attach through runInTerm`.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: the Agents chat with approval, routine and gate cards`.

### Task 13: the side panel

**Files:** Create `views/agents/Panel.ts`, `views/agents/panel.test.ts`; move `AgentPane.ts`'s header, seat and host
blocks and `ItemsPane.ts` into it, delete the originals. Modify `hud/src/ui/noTextBoxes.test.ts` (Panel in AgentPane's
place).

**Interfaces:** `renderPanel(host, ctx)` with sections Settings, Working folders, Routines & runs, Memory &
instructions, Computer & connectors, Open work & pages; a lead's panel adds Team · Items and Team · Channel.

- [ ] **Step 1: Write the failing tests:** `settings: today's seat pickers and host pills`; `working folders: a picker of vault folders runs set`; `routines with agent: this id and the last runs with spend`; `MEMORY.md and the agent file open; persona's instructions say they change by proposal`; `computer: connectors from the agent file and "Open in Code to use the browser"` (D26); `open work: TODO.md tasks tagged #agent/<id>; pages: notifications from <id>`; `a lead's panel has its team's items and channel`.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: the agent's side panel`.

### Task 14: new agent, Chief of Staff off, tour, e2e, docs rows

**Files:** Create `hud/src/ui/NewAgentModal.ts`, `app/tests/e2e/agents.spec.ts`. Modify `views/agents/List.ts` (the off
card), `hud/src/tour/{steps.json,steps.ts,whatsnew.json}`, `app/tests/e2e/{variants,teams-writes,shell,tab-layout}.spec.ts`,
`harness.ts`, `app/scripts/smoke-packaged.mjs` (label), `COVERAGE.md`, `docs/app-smoke.md`, `CHANGELOG.md`. Remove
`app/tests/e2e/agent-workspace.spec.ts`.

- [ ] **Step 1: Write the failing tests:** unit `New agent: a name gives an id; Create runs new (with a host only when both are on)`; unit `persona off: the hero reads Chief of Staff is off with Turn on (aos persona on) and Set up…`; e2e `agents.spec.ts`: the list on the fixture vault, a send through a fake host to a `text` row, an approval card answered, a gate approved from persona's chat, the panel, New agent; `variants.spec.ts`: on a Codex-only install the composer runs and Open in Code names Codex; tour: chapter `agents` (list, chat, cards, panel, new agent), `since: "2.10.0"`, every anchor resolves (`tour.spec.ts`).
- [ ] **Step 2: Run** `npm test -w hud`, `(cd app && npm run typecheck && npm run test:unit && npm run check:compat && npm run test:e2e)`. Expected: FAIL.
- [ ] **Step 3: Implement**; COVERAGE AG rows replace AW; `docs/app-smoke.md` §Agents per host; CHANGELOG `[Unreleased]` Changed/Added bullets with `<!-- tour: agents… -->`; `whatsnew.json` gets the 2.10.0 entry.
- [ ] **Step 4: Run** all of the above plus `node tools/changelog.js check current`. Expected: PASS.
- [ ] **Step 5: Commit** — `feat: new agents, the Chief of Staff off state, tour and e2e`.

---

## PR 4: groups (`feat: group chats led by the Chief of Staff`)

### Task 15: groups in the runtime

**Files:** Create `brain/scripts/lib/agent-groups.js`, `test/agent-groups.test.js`. Modify `agent.js` (`group new|add|remove`,
`send --group`), `lib/agent-run.js` (group sessions), `agent-ask.js` (answers post to the group), the surface.

**Interfaces:** `readGroup(vault, g) → { id, name, members }`, `routeGroup(text, group) → string[]` (mentions, else
`['persona']`); sessions keyed `group:<g>`; context = the group's last 30 rows.

- [ ] **Step 1: Write the failing tests:** `a message naming nobody goes to persona; @assistant goes only to assistant; @everyone to all`; `a member's reply posts to the group thread and wakes nobody`; `persona's agent_ask from the group posts the answer as the member's message`; `a chain past maxHops stops with a run row saying so`; `with persona off, a message naming nobody gets a "no lead" row`; `group new refuses headless; the lead cannot be removed`.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: group chats in the runtime`.

### Task 16: groups in the tab

**Files:** Create `views/agents/{GroupChat,GroupPanel}.ts`, `hud/src/ui/NewGroupModal.ts`; modify `List.ts`, `agents.spec.ts`.

- [ ] **Step 1: Write the failing tests:** `GROUPS lists each group with stacked avatars and its last line`; `the group chat names each speaker; the composer's @ completes members`; `the group panel: members with LEAD fixed, add and remove, how it routes, its routines`; e2e: a group made, a message routed to the lead, an @mention routed to one member.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** — `feat: group chats in the Agents tab`.

---

## PR 5: docs and the live checks (`docs: the Agents tab; agent-chat on after its live checks`)

### Task 17: the live checks and the surface on

- [ ] **Step 1: Ask the user first (it spends).** On the real vault after `aos upgrade --from-local <worktree>`: a Claude Code agent answers in chat; an approval card is allowed and one denied; the Chief of Staff's `agent_ask` round-trips and a late answer reports back; Open in Code attaches and copies its turns. On a throwaway Codex-only install made like `cli/rehearsal/codex-host.sh`: a turn, a codex-blocked card, Continue in Code. Then re-run `aos upgrade --from-local ~/AgenticOS-Workbench` from main (re-vendoring from a worktree repoints Codex's marketplace).
- [ ] **Step 2:** Set `verified: true` on `agent-chat` with a comment naming the checks and the date, as `team-create`'s; update the write-policy test.
- [ ] **Step 3: Commit** — `feat: agent-chat on after its live check on each host`.

### Task 18: docs

- [ ] **Step 1:** README card and `docs/assets/screens/agents.png` (`cd app && npm run screens`), `docs/commands.md` (`aos agent …`, `aos routines new`), `vault-template/persona/identity.template.md` (one line: hand off with `agent_ask`, Claude form), `cli/vault-template.test.js`; `npm run build:codex-plugin`.
- [ ] **Step 2: Run** `npm run gate -- --require-private`, `npm test`, `npm run lint && npm run lint:sh && npm run typecheck`, `node tools/changelog.js check current`, `node ~/.claude/skills/AgenticOS-New-Feature/scripts/parity-check.js --wip --rehearse`. Expected: all green.
- [ ] **Step 3: Commit** — `docs: the Agents tab`. Then the release, when the user asks for one.
