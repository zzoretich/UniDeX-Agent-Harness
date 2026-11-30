# UniDeX Agents: a chat panel for your agents, the Chief of Staff on top — design

**Date:** 2026-11-29
**Status:** approved 2026-11-29, on `feat/agents-chat`. *(user)* rows are the user's interview answers (mockups in a
private canvas, not in the repo); the rest are technical calls, and *(builder's call)* marks those settled after the
builder check. Code comments cite `agents-chat D<n>`.
**Base:** `main` at `1ad03d90` (2.9.1). The runtime (a new `aos agent` verb, thread files, new MCP tools, routines),
the HUD (the tab), the app's surface rules, plugin text (so `codex-plugin/` is rebuilt), docs.
**Scope:** the **Agent Workspace** tab becomes **Agents**, a chat panel for routines and productivity work, modelled on
open-source "AI teammate" apps (one persistent chat per agent, group chats, handoffs, routines, a side panel per agent).
Unlike them it is not flat: the **Chief of Staff** (the persona) is always the top agent and the front door. The Code
tab stays where the user and the Chief of Staff build software, and team boards keep running as they do.

---

## 1. Problem

1. **You can't talk to an agent where you see it.** Agent Workspace is a console (org tree, gates, Activity, Items,
   Settings). Talking to an agent means ❯_, a fresh terminal session in Code that the tab never shows again.
2. **Agents keep no thread.** There is no "what did my assistant do this week" in one place; routine results land in
   Notifications or the journal, not with the agent that produced them.
3. **The Chief of Staff can't route work.** It runs duties and is injected into every interactive session, but it cannot
   hand a task to another agent and get the result back, and the user can't see such an exchange.
4. **An agent's world is spread over five tabs:** its routines, browser, memory, connectors and posts.

## 2. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | *(user)* **Purpose.** Agents is a chat panel for routines and productivity work; development stays in Code with the Chief of Staff. | One tab for both. |
| D2 | *(user)* **Name and place.** Label **Agents**, icon `bot`, today's rail slot and badge. The id stays `agent-teams`, `agents` stays an alias (agent-workspace D3). | "Agent Workspace". "Team". |
| D3 | *(user)* **Layout A, three panes:** the agent list, the chat, the agent's side panel (foldable). | Two panes and a drawer. A home of agent cards. |
| D4 | *(user)* **The list.** The Chief of Staff as a **hero card** on top (name, CHIEF OF STAFF tag, what it does, what it needs from you); **AGENTS** (its team's members, D30, and agents seated nowhere); **GROUPS**; **+ New agent**; every other team folded under its name, lead first; plugin agents and config.toml roles folded and read-only, as today. Chips **All · Needs you · Working**. | A pinned row. An org tree under the Chief of Staff. |
| D5 | *(user)* **Avatars:** a colour per agent wherever it appears; the ring is the status light (blue working, violet needs you); the Chief of Staff is ink with a star. | Monochrome initials. Role glyphs. |
| D6 | *(user)* **One ongoing thread per agent**, forever; its routine results post into it. | Several conversations. Topic breaks. |
| D7 | *(user)* **Front door + direct.** The Chief of Staff's chat is home: it hands work to agents and reports back. The user can open any agent's chat; the Chief of Staff can read every thread. | Chief of Staff only. Peers. |
| D8 | *(user)* **A handoff runs in the receiver's own thread** (so it remembers) and the result returns to the sender, whose thread shows an **Asked X** pill that opens the exchange. | A one-off subagent inside the sender's turn. |
| D9 | *(user)* **Background turns, resumed,** plus **Open in Code**: the same host session, live in a Code terminal. | A live terminal per agent. Background only. |
| D10 | *(user)* **A runtime runner.** `aos agent send` runs every turn (chat, handoff, routine) through `lib/headless.js` on either host and appends to a thread file in the vault; the HUD reads and renders it; it works while the app is closed. | The app spawning hosts (routines and handoffs would need other paths). The Claude Agent SDK (Claude only). |
| D11 | **Approval cards (Claude Code).** Turns run in `default` permission mode with an allowlist (D24) and `--permission-prompts host`, with a new agenticos MCP tool, `approve`, as the prompt tool: anything outside the allowlist becomes a card (Allow once · Always · Deny) and the turn waits. **Always** adds that exact rule (the tool plus its pattern, Claude's allow-rule syntax) to the agent's allow list. Cards never block the chat (D28). | Auto mode: its classifier would allow writes outside D24's scope without asking. `--permission-prompts none`: silent denials. |
| D12 | *(user)* **The Codex gap.** `codex exec` cannot route a prompt out, so Codex turns run with `--approve-for-me` (Codex's automatic review) in a workspace-write sandbox rooted at D24's folders; a refusal ends the turn with a **Needs you · Continue in Code** card that opens `codex resume <session>` in a Code terminal. | Codex agents read-only here. Claude only. |
| D13 | *(user)* **Routines have an owner agent.** A `prompt` routine may carry `agent: <id>`: it runs as that agent and posts into its thread; the agent's panel lists it; an agent asked for a recurring job offers a **New routine** card. The Chief of Staff's duties are its routines and post their journal line to its thread. | Results in chat only. The panel only. |
| D14 | *(user)* **Group chats, the Chief of Staff always leads.** A message naming nobody goes to the lead; `@name` goes to that agent only; agents' posts wake nobody; only the lead's handoffs do; `agents.maxHops` (8) ends loops. | No groups. Groups later. |
| D15 | *(user)* **Side panel:** settings (today's profile: hosts, seats and pickers, share), **Routines & runs**, **Memory & instructions**, **Computer & connectors**, **Open work & pages**. | — |
| D16 | *(user)* **Today's console folds into the chat.** Pending team gates show as cards in the Chief of Staff's thread (today's gate-card actions); a team's items and channel move to its lead's panel; the org tree, Activity and the Needs-you node retire. | A Chat · Org switch. A Teams tab. |
| D17 | *(user)* **Needs you:** cards stay in their thread; the row reads **Needs you · <what>**; the **Needs you** chip lists every agent with an open card, oldest first; the rail badge counts gates plus cards. | Mirroring cards into the Chief of Staff's chat. A pinned row. |
| D18 | *(user)* **New agent:** a name (and a host when both are on); the agent then asks for its job in its chat and drafts its instructions as an approval card. Or ask the Chief of Staff, which drafts one for approval. New agents report to the Chief of Staff. | Only via the Chief of Staff. A form. |
| D19 | *(user)* **Chief of Staff off** (`persona/DISABLED`, or never set up): the hero card reads "Chief of Staff is off" with **Turn on** / **Set up…**; direct chats still work; groups have no lead until it is back; gates show in their lead's thread (D32). | A flat list. Requiring it. |
| D20 | *(user)* **Five PRs, one release** (§6). | Two releases. One PR. |
| D21 | **Chat data lives in `persona/agents/<id>/` and `persona/groups/<id>/`**, beside `persona/teams/`; an agent's own working folder (`persona/<name>/`, `lib/write-areas.js:28`) is untouched. Approval state (`cards/`, `allow.json`) lives outside the vault in `<config home>/agenticos-agents/<id>/`, as duty-guard keeps its snapshots (`duty-guard.js:19,167`). The Chief of Staff's thread has the reserved id `persona`. | `persona/<agent>/` (collides with user folders). Approval files in the vault (an agent could answer its own card). |
| D22 | *(user)* **Only the Chief of Staff hands off work in chat** (`agent_ask`) and reads other threads (`agent_read`). A team lead's chat is for questions and status; team work stays on the board with its gates and budgets and the lead's Code session; a finished seat run or a channel post adds a row to the lead's thread without starting a turn. | Leads handing off in chat (outside the board). Chat creating board items. |
| D23 | **Memory:** an optional `persona/agents/<id>/MEMORY.md` the agent keeps freely, as the Chief of Staff keeps STATE.md; it is context, not instructions (D33). | A memory MCP tool. Claude's `memory:` agent field (Claude only; unused today). |
| D24 | *(user)* **Write scope: own folders only.** A turn may write its chat folder and the working folders listed in `persona/agents/<id>/agent.json` (`workdirs`, set from the panel through `aos agent set`, refused headless); it adds to-dos and notifications through agenticos MCP tools (`todo_add`, `notify_post`); any other write is a card (Claude) or a Codex refusal (D12). The Chief of Staff's chat turns get the duties' scope (`persona/` minus the guarded files). | Anywhere in the vault, like a Code session. A read-only vault. |
| D25 | *(user)* **Late answers report back:** an `answer` that lands after `agent_ask` stopped waiting starts a short Chief of Staff turn that tells the user the result in its chat. | Only showing the answer as a row. |
| D26 | *(user)* **The browser is a follow-up.** Background turns can't use the UniDeX browser (§3); the panel's Computer section shows connectors and **Open in Code** for browser work. | Admitting app-started turns now. |
| D27 | *(builder's call)* **No ask-back loops.** Only the Chief of Staff calls `agent_ask` (D22), and it refuses a target already in the current chain (`AOS_AGENT_CHAIN`); a receiver puts any question in its answer. | Queuing an ask behind the waiting turn (deadlock). |
| D28 | *(builder's call)* **Cards under the one-turn lock.** A new user message to an agent denies its open card ("moved on") and runs next; every card expires as a deny: `agents.cardTtlMin` (30) for unattended turns, 24 h for user-started ones. | Cards that wait forever while everything queues behind them. |
| D29 | *(builder's call)* **Open in Code holds the session.** While the terminal runs, `state.json` marks the session held and that agent's background turns queue (a row says so); when it closes, the terminal's turns are copied into the thread with the existing transcript mirror (`lib/sessions.js`, `lib/code-mirror.js`) and the queue drains. | Two processes resuming one session. Losing the terminal's turns. |
| D30 | *(builder's call)* **The Chief of Staff's team** is the top-level team whose lead member has `agent: persona` (`teams.js` admits that id for a lead, as it has no agent file); several → the first by `orderTeams`; none → no team, and new agents stay unseated. | A config key. A team this feature creates. |
| D31 | *(builder's call)* **`agent_ask` from an interactive session** counts as the Chief of Staff when the persona is on (it is injected there), else it is refused; its rows go to the Chief of Staff's thread marked `via: session`, and a late answer lands there and reports back (D25). | Treating every caller alike. Refusing outside agent turns. |
| D32 | *(builder's call)* **Chief of Staff off:** pending gates show in each team lead's thread and in the Needs-you chip. | Gates with no home. |
| D33 | *(builder's call)* **Context each turn, instructions guarded.** Claude records the system prompt once per session (`--system-prompt-snapshot`, on by default) and Codex takes the agent body once, so STATE (the Chief of Staff) and MEMORY.md go in as a `<context>` block at the head of every prompt. Instructions (the agent file, IDENTITY) stay guarded: `instruction-guard` denies edits headless (`instruction-guard.js:91`); an `instructions` card is applied by `aos agent decide` (the user's click), and the next turn starts a new session. | Re-sending the whole system prompt. Turning the snapshot off. |

## 3. What already exists (verified at 1ad03d90)

- **Tab:** `RAIL_SECTIONS` (`WorkbenchView.ts:48-73`, `agent-teams` :56), `TAB_ALIASES` (:84). `AgentWorkspaceTab.ts`:
  `mount` watchers (:93), `TICK_MS` 30 s (:25), `refresh` (:136, `aos team list --json` sweep every 45 s), `act` (:198),
  `agentPane` (:521). Panes: `views/workspace/{Tree,NeedsPane,TeamPane,ActivityPane,ItemsPane,SettingsPane,AgentPane}.ts`;
  `views/teams/{InteractPane,BoardPane,ui}.ts` (`renderGateCard`).
- **Headless seam:** `lib/headless.js` exports `resolveRunner` (:126), `resolveChief` (:192, cap + sign-in + failover),
  `runnerArgs` (:284), `seatArgs` (:355; Claude `-p --agent --output-format json --permission-mode auto
  --permission-prompts none` :368-375; Codex `exec - -s workspace-write … approval_policy="never" --json` with the agent
  body inlined on stdin :357-366), `headlessEnv` (:382). Nothing resumes or streams today: the Sessions backend's
  `sessionArgs` (`stream-json`, `--resume`/`--session-id`, `codex exec resume`) went in a95e1cab, but
  `lib/session-events.js` `createParser(host)` still maps both hosts' streams to one event shape. `team-run.js:389,398`
  capture session ids.
- **The persona headless:** `persona/run-duty.sh` passes IDENTITY + STATE with `--append-system-prompt` on Claude
  (:215, :313-316) and on stdin on Codex (:308-311), in `dontAsk` mode with an allowlist; duty-guard snapshots the
  guarded files. Hooks that enter through `lib/hook-entry.js` exit headless (:15), so `inject-context.js:105-116` never
  reaches a background turn; `instruction-guard` does run there and denies instruction edits (`instruction-guard.js:91`).
- **MCP:** `sdk/mcp-server.js` `registerTool` + zod (e.g. :72-85); `wrap_session` (:374-412) is the only vault writer and
  refuses under `AOS_HEADLESS=1`; no permission-prompt tool exists.
- **Spend:** `sdk/lib/spend-ledger.js` `recordSpend` (:42); `HOOK_EXCLUDE` (:61) lists the background families.
- **Routines:** `run-routine.js` `promptSpec` (:111-120; `--strict-mcp-config`, so no MCP), the daily cap in `plan`
  (:190-212), ledger `routine:<slug>` (:299-310); `lib/routines-store.js` `validate` (:130-171), `KEY_ORDER` (:36);
  unknown keys are kept (:104).
- **Agents:** `lib/agents.js` `sync` (:375-395) writes `brain/_index/agents.json` (rows :189-198: id, origin, `on.claude`/
  `on.codex` with `run`); `cli/agents.js:15` verbs `list|sync|exclude|include|reset` — none creates an agent.
  `teams.js` `agentFiles` (:446), `newTeam` refuses a lead with no agent file, `assertInteractive` (:341).
- **Teams:** `channel.jsonl` via `post()` (`teams.js:227-235`); `runs.jsonl` (`team-run.js:453-457`); `decideGate`
  (`teams.js:352-383`, needs `--expect`, refused headless); `aos team merge` refused headless (`team-run.js:488`).
- **HUD plumbing:** `CacheTail` (`data/codeChat.ts:18-62`) tails any vault JSONL whose rows carry `kind`; `runAos`
  (`data/aosRun.ts:32`); surface rules (`app/src/shared/surfaces.ts:451-480`); `runInTerm` (`WorkbenchView.ts:478`) and
  `launchTerminal(host, {resume})` (:530). The agent-launch policy refuses `--agent` (`app/src/main/policy/agent-launch.ts:42-49`).
- **Notifications** carry a sender slug `from` (`lib/notifications.js:20,174-201`); **to-dos** parse `#a/b` tags
  (`data/todos.ts:31`).
- **Browser:** the Computer pane admits only an MCP server whose parent is a registered Code-terminal pid
  (`app/src/main/computer/admission.ts:105-131`, `registry.ts:7-16`, `pty.ts:400`).
- **Tour:** chapter `agent-workspace` (`hud/src/tour/steps.json:166-172`).

## 4. Design

### 4.1 Threads (PR 1)
`persona/agents/<id>/` (the chat folder, which the agent may write, D24): `thread.jsonl`, optional `MEMORY.md` and the
agent's own files. Out of the vault, in `<config home>/agenticos-agents/<id>/`: `state.json` (`sessions: {"direct"|"group:<g>":
{host, id}}`, `held`, queue), `running.json` (the one-turn lock), `runs.jsonl`, `agent.json` (`workdirs`), `cards/`,
`allow.json` — everything that decides how a turn runs stays where no turn can write it, as D21 put the approval state;
`aos agent list --json` reports what the HUD needs from them. A row is `{schema:1, id, ts, kind, from, …}` with kinds
`user`, `text`, `step` (a tool call summarised, drawn folded), `ask` / `asked` / `answer` (handoffs, joined by `ref`),
`card` (`{card, type: approval|codex-blocked|routine|instructions|agent|cap, title, detail, actions, expiresAt}`),
`decision` (`{card, choice, by: user|expired|moved-on|stopped}`), `routine` (`{slug, status, text}`), `team` (a seat result or
channel post for a lead, D22), `run` (`{phase, run, host, model, session, usd, status, error}`). Groups:
`persona/groups/<id>/GROUP.md` (`name`, `members`) and `thread.jsonl`. Readers are pure functions in
`hud/src/data/agentThreads.ts`.

### 4.2 The runner: `aos agent` (PR 1)
Verbs: `send <id> [--group <g>] [--from user|agent:<id>|routine:<slug>] [--ref <r>] -- <text>`, `decide <id> <card>
allow|deny` and `decide <id> <card> always --rule <the rule shown>`, `set <id> --workdirs <a,b>` (vault-relative,
comma-separated; empty clears), `stop <id>`, `new <id> --name <text> [--host claude|codex]`, `attach <id>` (Open in Code,
D29), `list --json`; `decide`, `set`, `new` and `attach` are refused headless. `send` appends the input row and starts a detached worker
unless one holds `running.json` or the session is held (D29); input arriving mid-turn is queued and becomes the next
turn. The worker's argv comes from a new `agentArgs(host, …)` in `headless.js`:
- **Claude:** `-p --output-format stream-json --verbose`, `--resume <id>` (or `--session-id <new>`), `--agent <name>`
  for an agent or `--append-system-prompt` IDENTITY for the Chief of Staff; `--permission-mode default
  --permission-prompts host --permission-prompt-tool mcp__plugin_agenticos_agenticos__approve`; `--allowedTools` = the
  agent's non-writing tools (its MCP connectors, Read/Glob/Grep, WebSearch/WebFetch, Skill), `Edit`/`Write` on D24's
  folders, the agenticos tools, and `allow.json`'s rules; `--max-budget-usd`. The prompt opens with D33's `<context>`.
  The user's MCP config loads as interactively, so connectors work.
- **Codex:** `exec [resume <id>] - --json -s workspace-write --approve-for-me -C <chat folder>` with `--add-dir` per
  workdir; the first turn's stdin carries the agent body (`seatArgs`' way) or IDENTITY, every turn the `<context>`.
- Streams parse with `session-events.createParser(host)` into rows. Host: the seat's provider, else the agent's own host,
  else `resolveRunner`; the Chief of Staff uses `resolveChief`. Model and effort: the seat's preset, else the agent
  file's, else `claude.model` / `codex.model`. A disabled host or a missing CLI writes a `cap` card saying why.
- **Spend:** rows `agent:<id>` (a routine turn stays `routine:<slug>` under the routine cap); `HOOK_EXCLUDE` learns
  `agent:`; caps `agents.perTurnUsd` (1) and `agents.perDayUsd` (10) over `agent:*`; a capped turn becomes a card.
- Every worker runs with `headlessEnv` (`AOS_HEADLESS=1`), so team writes, `decide`, `set` and `new` stay refused to agents.

### 4.3 Approvals (PR 1)
MCP `approve` follows Claude Code's prompt-tool contract (`{tool_name, input}` → `{behavior: allow, updatedInput}` |
`{behavior: deny, message}`). It finds its turn from `AOS_AGENT_ID` / `AOS_AGENT_RUN` (set by the worker), writes a
`card` row and waits for `cards/<card>.json`, which only `aos agent decide` writes (the HUD's buttons). D28's rules
expire it. Writing the card row is the second vault write allowed under `AOS_HEADLESS=1`, scoped to its own agent's
thread and documented beside `wrap_session`. Codex refusals become a `codex-blocked` card (D12).

### 4.4 Handoffs (PR 1)
MCP `agent_ask {to, task}` (D22, D27, D31) writes `ask` to the caller and `asked` to the receiver, runs `send <to>
--from agent:<caller> --ref <r>` and waits up to `agents.askTimeoutSec` (600) for the `answer`; past that it returns
"started", and the late `answer` starts D25's report-back turn. `AOS_AGENT_HOPS` counts against `agents.maxHops`.
MCP `agent_read {id, last}`. MCP `todo_add` and `notify_post` write as `aos todo` and `aos notify` do (D24). The
persona's IDENTITY template and the `/team` and `/agents` texts learn the tools.

### 4.5 Routines (PR 2)
`routines-store` validates `agent:` (an `agents.json` id or `persona`); `run-routine` hands an agent routine to `aos
agent send <id> --from routine:<slug>` with the routine's budget, model and daily cap (its allowlist is the agent's:
an unattended card expires as a deny). `run-duty.sh` appends each duty's journal line as a `routine` row in the Chief
of Staff's thread. MCP `routine_propose {name, schedule, prompt}` writes a `routine` card; **Create** runs a new `aos
routines new` (refused headless), then `aos routines sync`. Team runs append a `team` row to their lead's thread (D22).

### 4.6 Groups (PR 4)
`aos agent group new|add|remove`; `send --group <g>` routes mentions to those members, else to the lead; each turn runs
in the member's `group:<g>` session with the group's last 30 rows in its `<context>`; replies post to the group thread;
a member's post wakes nobody; the lead's `agent_ask` from a group posts the answer as the member's message.

### 4.7 The tab (PR 3)
`views/AgentsTab.ts` with `views/agents/{List,Chat,Panel,Cards,Composer}.ts` and `data/agentWriter.ts`; it replaces
`AgentWorkspaceTab.ts` and `views/workspace/*` (ItemsPane and InteractPane move into the lead's panel). The list follows
D4 from `agents.json`, teams, groups and each thread's tail (status from `running.json` and open cards). The chat tails
the thread with `CacheTail`: the last 200 rows, then "older"; `step` rows folded; an Asked pill opens the receiver's
thread at its `ref`; pending gates (`gateCards()`) are drawn in the Chief of Staff's thread (D32: the lead's) at their
open time, not written to it, and act as today. The composer is data entry (as Channel's box) and runs `aos agent send`.
Panel per D15: today's profile blocks plus **Working folders** (`aos agent set`); routines with `agent:` = this id and
`runs.jsonl`; `MEMORY.md` and the agent file (the Chief of Staff's IDENTITY changes go through a proposal, as now);
the agent file's tools and MCP servers, and D26's browser line; TODO.md tasks tagged `#agent/<id>` and notifications
`from: <id>`. **Open in Code:** the Chief of Staff through `launchTerminal(host, {resume})`; other agents through
`runInTerm` (`claude --resume <id> --agent <name>` / `codex resume <id>`); both mark the session held (D29). A new
`agent-chat` surface admits the verbs, `verified: false` until a live check per host. Tour chapter `agents` replaces
`agent-workspace`; a `whatsnew.json` entry.

### 4.8 New agent, Chief of Staff off (PR 3)
`aos agent new` writes `<claude config>/agents/<id>.md` or `<codex home>/agents/<id>.toml` with a stub that asks for its
job and calls MCP `agent_instructions {text}` → an `instructions` card → `decide` writes the body and resets the session
(D33); it joins the Chief of Staff's team when there is one (D30). The Chief of Staff drafts agents with the same tool.
D19's **Turn on** runs `aos persona on`; **Set up…** opens `aos persona` in a Code terminal.

## 5. Host parity

1. **Entry:** the rail, the palette, `tab=agent-teams|agents` links, on both hosts; `aos agent …` is host-neutral; in a
   session the Chief of Staff calls `mcp__plugin_agenticos_agenticos__agent_ask` (Claude Code) /
   `mcp__agenticos__agent_ask` (Codex plugin and direct). `/team` and `/agents` keep their verbs; their text names the tab.
2. **Hooks:** none added; `instruction-guard` already covers headless turns on both hosts.
3. **Model calls:** `lib/headless.js` (`agentArgs`, `resolveChief`); with no host enabled the composer is disabled and
   says why; provider `none` does not matter (no one-shot calls).
4. **Session data:** the runner keeps session ids from the stream in `state.json`; D29 copies a held session's terminal
   turns through `lib/sessions.js` / `code-mirror.js`, which read both hosts' formats.
5. **MCP:** `approve`, `agent_ask`, `agent_read`, `routine_propose`, `agent_instructions`, `todo_add`, `notify_post`,
   one name per host; `approve` is only ever called by Claude Code.
6. **Degradation:** D12 for Codex approvals; a disabled host's agents show the reason on a card and in the composer.
7. **Docs:** README card + screenshot, `docs/app-smoke.md` §Agents per host, `COVERAGE.md` rows, `SECURITY.md` (the new
   spawn, the write scope, the approval files), CHANGELOG + tour.

| Mode | How the user invokes it | What runs | What they see if it can't |
|---|---|---|---|
| Claude Code only | the Agents tab; the Chief of Staff's `agent_ask` | `aos agent send` → `claude -p … --resume`, default mode + allowlist; cards via `approve` | codex agents: a "Codex is off" card |
| Codex only (plugin · direct) | the same; `mcp__agenticos__agent_ask` | `codex exec resume --approve-for-me`, sandbox rooted at the agent's folders | refusals: Continue in Code (D12) |
| Both | all of the above | each agent on its seat's or file's host | — |

## 6. PRs

1. **Runtime:** threads, `aos agent send|decide|set|stop|new|list`, `agentArgs`, the MCP tools, approval state outside
   the vault, the `agent:` spend family and caps, config keys, fake-host stream tests, plugin text.
2. **Routines:** `agent:`, `routine_propose`, `aos routines new`, duties and team runs into threads.
3. **The tab:** list, chat, panel, cards, new agent, Chief of Staff off, rail label, old panes retired, `agent-chat`
   surface, tour, e2e (incl. `variants.spec.ts` Codex-only), smoke and coverage rows.
4. **Groups:** runtime and UI.
5. **Docs:** README, `docs/`, `vault-template`, `codex-plugin/` rebuilt, CHANGELOG and What's new. Then one release.

## 7. Out of scope

Deleting agents or groups; editing a team's lead, stages or gates; dispatching team work from chat (D22); agent-built
dashboards beyond listing posts; voice; Slack or email channels for agents; per-agent sandboxes; the browser for
background turns (D26, a follow-up); chat for plugin agents and config.toml roles.

## 8. Open questions

None open. A live check in PR 1 confirms that `default` mode with `--permission-prompts host` routes every
non-allowlisted call to `approve` on the installed Claude Code; if it does not, PR 1 stops and comes back here.
