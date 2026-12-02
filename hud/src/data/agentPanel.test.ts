import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fs as hostFs } from "../host";
import { readAgents } from "./agents";
import { parseThread } from "./agentThreads";
import { setWorkdirsArgs } from "./agentWriter";
import { describe } from "./cron";
import {
  WORKDIR_RUNTIME, agentFileFacts, agentRoutines, agentTodos, memoryPath, readAgentFile, readPages, readPanel, readRoutines, senderOf, turnRuns,
  vaultFolders, walkable, workdirChoices, workdirRefusal,
} from "./agentPanel";
// The runtime's own rule, which the panel's picker mirrors (lib/agent-run.js workdirRefusal over lib/write-areas.js).
import { workdirRefusal as runtimeRefusal } from "../../../brain/scripts/lib/agent-run.js";

// What an agent's side panel reads (spec 2026-11-29-agents-chat D13, D15, D23-D26, §4.7; Task 13 ruling 3): the folders
// its working-folder picker offers, its agent file's tools and connectors, its to-dos and pages, the routines it runs and
// its turns' spend, against the fixture vault Task 10's models read and temp vaults.
const VAULT = path.resolve(__dirname, "fixtures/agents-vault");
const NOW = new Date("2026-11-27T20:00:00.000Z");

test("working folders: the picker's rule is the runtime's, folder for folder; set takes what it offers", () => {
  const paths = [
    "notes", "notes/reading list", "persona/assistant", "persona/journal", "persona/proposals", "persona/skills", "persona/x.y", "brain/memory", "brain/_index",
    "persona", "persona/agents", "persona/agents/assistant", "persona/teams", "persona/teams/dev", "persona/groups", "persona/groups/g", "Persona/Teams",
    "brain/scripts", "brain/scripts/lib", "brain/routines", "workspaces", "workspaces/app", "persona/IDENTITY.md", "persona/duties", "persona/routines",
    "persona/assistant/duties", "persona/assistant/skills", "persona/assistant/IDENTITY.md", "brain/memory/feedback", "persona/flag-closer", "persona/repos.json",
    "CLAUDE.md", "AGENTS.md", ".obsidian", "notes/.hidden",
    // what feeds every session (Task 13 F2): the bootstrap and the runtime's caches, the memories
    "brain/_index", "brain/_index/x", "brain/memory", "brain/memory/user", "Brain/_Index",
  ];
  for (const p of paths) assert.equal(!!workdirRefusal(p), !!runtimeRefusal(p), `${p}: the HUD says ${workdirRefusal(p)}, the runtime ${runtimeRefusal(p)}`);
  assert.deepEqual([...WORKDIR_RUNTIME], ["persona/teams", "persona/agents", "persona/groups"]);
  assert.match(workdirRefusal("persona/agents/assistant") ?? "", /the runtime's \(persona\/agents\/\)/);
  assert.match(workdirRefusal("brain/scripts") ?? "", /guarded/);
  assert.match(workdirRefusal("brain/_index") ?? "", /feeds every session \(brain\/_index\/: the session bootstrap and the runtime's caches\)/);
  assert.match(workdirRefusal("brain/memory/user") ?? "", /feeds every session \(brain\/memory\/: memories feed every session\)/);
  // The choices: refused folders and the ones already set are not offered; each one offered is one set takes.
  const folders = ["brain", "brain/memory", "brain/routines", "brain/scripts", "notes", "notes/reading list", "persona", "persona/agents", "persona/assistant", "persona/teams", "workspaces"];
  const offered = workdirChoices(folders, ["notes"]);
  assert.deepEqual(offered, ["notes/reading list", "persona/assistant"], "brain holds brain/scripts, persona holds IDENTITY.md, brain/memory feeds every session");
  for (const f of offered) assert.deepEqual(setWorkdirsArgs("assistant", ["notes", f]), ["set", "assistant", "--workdirs", `notes,${f}`]);
  // A name set's argument cannot carry (a comma, a lead dash or space, a trailing space) is never offered.
  assert.deepEqual(workdirChoices(["a,b", "-x", " lead", "trail ", "ok"], []), ["ok"]);
});

test("vault folders: a bounded walk, no dot-folders or graph output, vault-relative and sorted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-panel-"));
  try {
    for (const d of ["notes/reading list/2026", "notes/x/y/z/deep", ".obsidian/plugins", "brain/graphify-out", "brain/memory", "persona/assistant", "node_modules/pkg"]) {
      fs.mkdirSync(path.join(dir, d), { recursive: true });
    }
    fs.writeFileSync(path.join(dir, "notes/a.md"), "x");
    assert.deepEqual(vaultFolders(hostFs, dir), [
      "brain", "brain/memory", "notes", "notes/reading list", "notes/reading list/2026", "notes/x", "notes/x/y", "persona", "persona/assistant",
    ]);
    assert.deepEqual(vaultFolders(hostFs, dir, { depth: 1 }), ["brain", "notes", "persona"]);
    assert.equal(vaultFolders(hostFs, dir, { max: 2 }).length, 2);
    assert.deepEqual(vaultFolders(hostFs, path.join(dir, "missing")), []);
    // The picker's walk does not go into an area the runtime refuses with everything under it; a folder that only holds
    // a guarded path (brain/, persona/) is walked.
    for (const d of ["brain/scripts/lib", "persona/agents/assistant", "workspaces/app/src"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.mkdirSync(path.join(dir, "brain/_index/agent-runs"), { recursive: true });
    const walked = vaultFolders(hostFs, dir, { descend: walkable });
    assert.ok(walked.includes("brain/scripts") && walked.includes("persona/agents") && walked.includes("workspaces"));
    for (const p of ["brain/scripts/lib", "persona/agents/assistant", "workspaces/app", "brain/_index/agent-runs"]) assert.ok(!walked.includes(p), p);
    assert.ok(walked.includes("persona/assistant"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the agent file: its tools and the connectors they name (Claude), its MCP tables (Codex); none read, null", () => {
  const md = [
    "---", "name: assistant", "description: Keeps the lists", "tools: Read, Grep, mcp__mail__search, mcp__mail__archive, mcp__calendar__list_events, WebFetch",
    "mcpServers:", "  - notes", "  - calendar", "color: green", "---", "You keep the lists.",
  ].join("\n");
  assert.deepEqual(agentFileFacts(md, "claude"), {
    host: "claude", tools: ["Read", "Grep", "mcp__mail__search", "mcp__mail__archive", "mcp__calendar__list_events", "WebFetch"], servers: ["mail", "calendar", "notes"],
  });
  // A block list of tools, an inline [a, b] list, a mapping of servers; no tools line at all.
  assert.deepEqual(agentFileFacts("---\nname: a\ntools:\n  - Read\n  - mcp__drive__read\nmcpServers:\n  drive:\n    command: x\n  notes:\n    url: y\n---\n", "claude"),
    { host: "claude", tools: ["Read", "mcp__drive__read"], servers: ["drive", "notes"] });
  assert.deepEqual(agentFileFacts("---\nname: a\ntools: [Read, \"Glob\"]\n---\n", "claude"), { host: "claude", tools: ["Read", "Glob"], servers: [] });
  assert.deepEqual(agentFileFacts("---\nname: a\ndescription: b\n---\nbody", "claude"), { host: "claude", tools: null, servers: [] });
  const toml = ['name = "researcher"', 'description = "Reads the web"', '[mcp_servers.search]', 'command = "x"', '[mcp_servers.search.env]', 'K = "v"', '[mcp_servers."docs-site"]', 'url = "y"'].join("\n");
  assert.deepEqual(agentFileFacts(toml, "codex"), { host: "codex", tools: null, servers: ["search", "docs-site"] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-panel-"));
  try {
    fs.writeFileSync(path.join(dir, "researcher.toml"), toml);
    fs.writeFileSync(path.join(dir, "assistant.md"), md);
    assert.equal(readAgentFile(hostFs, path.join(dir, "researcher.toml"))?.host, "codex");
    assert.equal(readAgentFile(hostFs, path.join(dir, "assistant.md"))?.host, "claude");
    assert.equal(readAgentFile(hostFs, path.join(dir, "gone.md")), null);
    assert.equal(readAgentFile(hostFs, ""), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("open work: TODO.md's open tasks tagged #agent/<id> (any case); pages: notifications from its sender slug, newest first", () => {
  const text = fs.readFileSync(path.join(VAULT, "TODO.md"), "utf8");
  assert.deepEqual(agentTodos(text, "assistant").map((t) => t.text), ["Reply to the landlord about the lease", "Unsubscribe from the two newsletters"]);
  assert.equal(agentTodos(text, "assistant")[0].due, "2026-11-30");
  assert.deepEqual(agentTodos(text, "researcher").map((t) => t.text), ["Read the releases brief"]);
  assert.deepEqual(agentTodos(null, "assistant"), []);
  // The sender: the id when it is a sender slug, else the runtime's slug of it (lib/agent-ask.js postNotice).
  assert.deepEqual([senderOf("assistant"), senderOf("Docs_Helper"), senderOf("persona")], ["assistant", "docs-helper", "persona"]);
  const pages = readPages(hostFs, VAULT, "assistant");
  assert.deepEqual(pages.map((p) => p.title), ["Inbox sorted: two to answer", "The lease answer is due Monday"], "not assistant-two's");
  assert.deepEqual(pages.map((p) => p.path), ["brain/notifications/2026/2026-11-27T0805-assistant-inbox-sorted.md", "brain/notifications/2026/2026-11-26T1700-assistant-lease-reminder.md"]);
  assert.deepEqual(readPages(hostFs, VAULT, "assistant", 1).map((p) => p.level), ["info"]);
  assert.deepEqual(readPages(hostFs, VAULT, "dev-lead"), []);
  assert.deepEqual(readPages(hostFs, path.join(VAULT, "missing"), "assistant"), []);
});

test("routines: the prompt routines with agent: <id>, each with its last run and spend; the Chief of Staff's are its duties too", () => {
  const { routines, state } = readRoutines(hostFs, VAULT);
  assert.deepEqual(routines.map((r) => r.slug), ["inbox-sweep", "sitrep", "weekly-brief"]);
  const mine = agentRoutines(routines, state, "assistant", NOW);
  assert.deepEqual(mine.map((r) => [r.routine.slug, r.cadence, r.last?.lastCostUsd ?? null]), [["inbox-sweep", describe("0 8 * * 1-5"), 0.12]]);
  assert.deepEqual(agentRoutines(routines, state, "researcher", NOW).map((r) => [r.routine.slug, r.health, r.last]), [["weekly-brief", "off", null]]);
  assert.deepEqual(agentRoutines(routines, state, "persona", NOW).map((r) => r.routine.slug), ["sitrep"]);
  assert.deepEqual(agentRoutines(routines, state, "dev-lead", NOW), []);
  assert.deepEqual(readRoutines(hostFs, path.join(VAULT, "missing")).routines, []);
});

test("runs: each turn's end, newest first, with its host, how it ended and what started it; never its spend (F3)", () => {
  const rows = parseThread([
    { id: "u1", ts: "2026-11-27T08:00:00.000Z", kind: "user", from: "user", text: "Sort the inbox" },
    { id: "s1", ts: "2026-11-27T08:00:01.000Z", kind: "run", from: "assistant", phase: "start", run: "run_1", host: "claude", input: "u1" },
    { id: "e1", ts: "2026-11-27T08:00:40.000Z", kind: "run", from: "assistant", phase: "end", run: "run_1", host: "claude", usd: 0.04, status: "ok" },
    { id: "u2", ts: "2026-11-27T09:00:00.000Z", kind: "user", from: "routine:inbox-sweep", text: "Sweep" },
    { id: "s2", ts: "2026-11-27T09:00:01.000Z", kind: "run", from: "assistant", phase: "start", run: "run_2", host: "codex", input: "u2" },
    { id: "e2", ts: "2026-11-27T09:00:30.000Z", kind: "run", from: "assistant", phase: "end", run: "run_2", host: "codex", usd: 0.12, status: "failed", error: "the host exited 1" },
    { id: "a3", ts: "2026-11-27T10:00:00.000Z", kind: "asked", from: "agent:persona", ref: "h_1", text: "A brief" },
    { id: "s3", ts: "2026-11-27T10:00:01.000Z", kind: "run", from: "assistant", phase: "start", run: "run_3", host: "claude", input: "a3" },
    { id: "e3", ts: "2026-11-27T10:00:09.000Z", kind: "run", from: "assistant", phase: "end", run: "run_3", host: "claude", usd: null, status: "killed", error: "stopped by the user" },
    { id: "e4", ts: "2026-11-27T11:00:00.000Z", kind: "run", from: "assistant", phase: "end", run: "run_4", host: "claude", usd: 0.01, status: "ok" },
  ].map((r) => JSON.stringify({ schema: 1, ...r })).join("\n")).rows;
  assert.deepEqual(turnRuns(rows).map((r) => [r.run, r.by, r.status, r.host]), [
    ["run_4", { kind: "unknown" }, "ok", "claude"],
    ["run_3", { kind: "agent", id: "persona" }, "killed", "claude"],
    ["run_2", { kind: "routine", id: "inbox-sweep" }, "failed", "codex"],
    ["run_1", { kind: "user" }, "ok", "claude"],
  ]);
  // A thread row's usd is the agent's to write on Codex: the panel's spend is aos agent list's (runs.jsonl), never this.
  assert.equal("usd" in turnRuns(rows)[0], false);
  assert.equal(turnRuns(rows)[2].error, "the host exited 1");
  assert.deepEqual(turnRuns([]), []);
});

test("readPanel: one agent's routines, to-dos, pages, memory file and agent file from the vault; the Chief of Staff's memory is STATE.md", () => {
  const agents = readAgents(VAULT);
  const assistant = agents.agents.find((a) => a.id === "assistant")!;
  const p = readPanel(hostFs, VAULT, "assistant", assistant, NOW);
  assert.deepEqual(p.routines.map((r) => r.routine.slug), ["inbox-sweep"]);
  assert.equal(p.todos.length, 2);
  assert.equal(p.pages.length, 2);
  assert.deepEqual(p.memory, { path: "persona/agents/assistant/MEMORY.md", exists: true });
  assert.equal(p.file, null, "the fixture's agent file path is not on this machine");
  const persona = readPanel(hostFs, VAULT, "persona", null, NOW);
  assert.deepEqual(persona.memory, { path: "persona/STATE.md", exists: true });
  assert.deepEqual(persona.routines.map((r) => r.routine.slug), ["sitrep"]);
  assert.equal(memoryPath("researcher"), "persona/agents/researcher/MEMORY.md");
  assert.equal(readPanel(hostFs, VAULT, "researcher", agents.agents.find((a) => a.id === "researcher")!, NOW).memory.exists, false);
});
