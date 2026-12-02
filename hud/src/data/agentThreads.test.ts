import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire } from "module";
import {
  ROW_KINDS, CARD_TYPES, CHAT_WINDOW, PERSONA_ID, ThreadRow, ListInput, ListModel, parseThread, openCards, decisions,
  statusOf, parseLive, liveAnswerNote, readPersona, identityLead, displayName, colourOf, ACCENTS, INK, chiefTeamOf, listModel, needsYou, parseGroups, groupInputs } from "./agentThreads";
import { readThread, threadIds, threadView } from "./fixtures/threads";
import { readAgents, parseAgents, AgentRow } from "./agents";
import { readTeams, diskAdapter, Team } from "./teams";

// The fixture vault (spec 2026-11-29-agents-chat §4.1, D4, D30): agents.json with two user agents (assistant, seated in
// the Chief of Staff's team; researcher, seated nowhere), a Dev-like team's two, a plugin agent and a config.toml role;
// the Office team led by `agent: persona`; the Dev team with a pending gate; threads for persona, assistant (an open
// approval card), researcher (a torn last line), dev-lead (a team row) and gone (no agent). Both sides read it.
const VAULT = path.resolve(__dirname, "fixtures/agents-vault");
const REPO = path.resolve(__dirname, "../../..");
const req = createRequire(__filename);
const AT = req(path.join(REPO, "brain/scripts/lib/agent-threads.js"));
const TS = req(path.join(REPO, "brain/scripts/lib/teams.js"));
/** The fixture's clock: assistant's card (24 h) is open, researcher's expired card was answered anyway. */
const NOW = Date.parse("2026-11-27T20:00:00.000Z");

const thread = (id: string): ThreadRow[] => readThread(VAULT, id).rows;
async function input(over: Partial<ListInput> = {}): Promise<ListInput> {
  const ids = threadIds(VAULT);
  return {
    agents: readAgents(VAULT), teams: await readTeams(diskAdapter(VAULT)), threads: new Map(ids.map((id) => [id, thread(id)])),
    live: new Map(), persona: readPersona(VAULT), now: NOW, ...over,
  };
}
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const row = (m: ListModel, id: string) => [m.hero, ...m.agents, ...m.teams.flatMap((t) => t.rows), ...m.plugins].find((r) => r.id === id);

test("the row kinds and card types are the runtime's (lib/agent-threads.js ROW_KINDS; spec §4.1)", () => {
  assert.deepEqual([...ROW_KINDS], AT.ROW_KINDS);
  assert.deepEqual([...CARD_TYPES], ["approval", "codex-blocked", "routine", "instructions", "agent", "cap"]);
  assert.equal(PERSONA_ID, AT.PERSONA_ID);
  assert.equal(CHAT_WINDOW, 200);
});

test("parseThread reads every fixture thread as the runtime's readRows does: the same rows, a torn line skipped and counted", () => {
  for (const id of threadIds(VAULT)) {
    const js = AT.readRows(path.join(VAULT, "persona", "agents", id));
    const hud = readThread(VAULT, id);
    assert.deepEqual(hud.rows.map((r) => [r.id, r.ts, r.kind, r.from]), js.rows.map((r: Record<string, string>) => [r.id, r.ts, r.kind, r.from]), id);
    assert.equal(hud.torn, js.torn, id);
  }
  const r = readThread(VAULT, "researcher");
  assert.equal(r.torn, 1, "the half-written last line");
  assert.deepEqual(r.rows.map((x) => x.kind), ["asked", "run", "card", "decision", "text", "run"]);
  // each kind's fields as the runtime wrote them
  const [asked, start, card, decision, text, end] = r.rows;
  assert.deepEqual([asked.ref, asked.text, asked.via], ["h_p1", "A short brief on this week's releases", "turn"]);
  assert.deepEqual([start.phase, start.run, start.host, start.session], ["start", "run_r1", "codex", "s_r1"]);
  assert.deepEqual([card.card, card.type, card.title, card.rule, card.actions, card.expiresAt], ["c_ab12cd34ef", "approval", "researcher wants to use WebFetch", "WebFetch", ["allow", "always", "deny"], "2026-11-27T10:30:30.000Z"]);
  assert.deepEqual([decision.card, decision.choice, decision.by], ["c_ab12cd34ef", "allow", "user"]);
  assert.equal(text.text, "Three releases this week; the brief is in notes.");
  assert.deepEqual([end.phase, end.status, end.usd, end.error, end.ms], ["end", "ok", 0.02, null, 83000]);
  const persona = thread(PERSONA_ID);
  assert.deepEqual([persona[2].kind, persona[2].to, persona[2].task, persona[3].kind, persona[3].status], ["ask", "researcher", "A short brief on this week's releases", "answer", "ok"]);
  assert.deepEqual(threadIds(VAULT), ["assistant", "dev-lead", "gone", "persona", "researcher"]);
});

test("parseThread: a torn line mid-file or last is skipped; an unknown kind, a non-object or a row with no kind is dropped", () => {
  const good = (i: number) => JSON.stringify({ schema: 1, id: `r_${i}`, ts: `2026-11-27T10:00:0${i}.000Z`, kind: "text", from: "assistant", text: `t${i}` });
  const p = parseThread([good(1), '{"schema":1,"id":"r_x","kind":"te', good(2), JSON.stringify({ id: "r_y", kind: "groupy" }), "[1,2]", "null", "", good(3), '{"id":"r_z"'].join("\n"));
  assert.deepEqual(p.rows.map((r) => r.id), ["r_1", "r_2", "r_3"]);
  assert.equal(p.torn, 2);
  assert.equal(p.skipped, 3);
  assert.deepEqual(parseThread(null), { rows: [], torn: 0, skipped: 0 });
  // a card with an unknown type stays a card with no type; a decision's unknown choice or by is dropped, not guessed
  const odd = parseThread(`${JSON.stringify({ id: "c_1", kind: "card", type: "telepathy", card: "c_aaaaaa1" })}\n${JSON.stringify({ id: "r_d", kind: "decision", card: "c_aaaaaa1", choice: "maybe", by: "cat" })}\n`);
  assert.deepEqual([odd.rows[0].type, odd.rows[1].choice, odd.rows[1].by], [undefined, undefined, undefined]);
});

test("threadView: 200 of 50,000, older counts the rest; a torn line is skipped (Review focus 3)", () => {
  const lines: string[] = [];
  for (let i = 0; i < 50_000; i++) {
    lines.push(JSON.stringify({ schema: 1, id: `r_${i}`, ts: new Date(NOW + i * 1000).toISOString(), kind: i % 2 ? "text" : "user", from: i % 2 ? "assistant" : "user", text: `message ${i}` }));
    if (i === 25_000) lines.push('{"schema":1,"id":"r_torn","kind":"text","text":"cut sh');
  }
  const file = fs.mkdtempSync(path.join(os.tmpdir(), "aos-agent-threads-"));
  fs.mkdirSync(path.join(file, "persona", "agents", "assistant"), { recursive: true });
  fs.writeFileSync(path.join(file, "persona", "agents", "assistant", "thread.jsonl"), `${lines.join("\n")}\n{"schema":1,"id":"r_last","kind":"te`);
  const all = readThread(file, "assistant");
  assert.equal(all.rows.length, 50_000);
  assert.equal(all.torn, 2, "the one mid-file and the half-written last line");
  const v = threadView(all.rows);
  assert.equal(v.rows.length, 200);
  assert.equal(v.older, 49_800);
  assert.deepEqual([v.rows[0].id, v.rows[199].id], ["r_49800", "r_49999"]);
  assert.deepEqual(threadView(all.rows.slice(0, 120)), { rows: all.rows.slice(0, 120), older: 0 });
  assert.equal(threadView(all.rows, 50).older, 49_950);
  // the tail read (the list's): the last rows only, read from the end of the file, the torn last line skipped
  const tail = readThread(file, "assistant", { last: 30 });
  assert.deepEqual(ids(tail.rows), ids(all.rows.slice(-30)));
  assert.equal(tail.torn, 1);
  assert.deepEqual(readThread(file, "nobody"), { rows: [], torn: 0, skipped: 0 });
});

test("openCards: a card is open until its decision row or its expiry; codex-blocked until the next turn; cap never", () => {
  const assistant = thread("assistant");
  assert.deepEqual(openCards(assistant, NOW).map((c) => c.card), ["c_mi3k0a1b2c"]);
  assert.deepEqual(openCards(assistant, Date.parse("2026-11-28T08:00:00.000Z")), [], "expired at expiresAt");
  assert.deepEqual(openCards(thread("researcher"), Date.parse("2026-11-27T10:00:35.000Z")), [], "answered");
  assert.equal(decisions(thread("researcher")).get("c_ab12cd34ef")?.choice, "allow");
  const rows = parseThread([
    { id: "c_cb0001", kind: "card", type: "codex-blocked", card: "c_cb0001", title: "Codex stopped at an action that needs you", session: "s_x" },
    { id: "c_cap001", kind: "card", type: "cap", card: "c_cap001", title: "researcher could not start this turn" },
  ].map((r) => JSON.stringify(r)).join("\n")).rows;
  assert.deepEqual(openCards(rows, NOW).map((c) => c.card), ["c_cb0001"]);
  const next = parseThread(JSON.stringify({ id: "r_n", kind: "run", phase: "start", run: "run_2" })).rows;
  assert.deepEqual(openCards([...rows, ...next], NOW), [], "a later turn started: Continue in Code is no longer what it waits on");
});

test("statusOf: needs over working over error over idle; a reaped or failed run is an error, a user's stop is not", () => {
  const rows = (...r: object[]) => parseThread(r.map((x) => JSON.stringify(x)).join("\n")).rows;
  const ok = rows({ id: "r1", kind: "run", phase: "end", status: "ok" });
  assert.equal(statusOf(ok, false, 0), "idle");
  assert.equal(statusOf(ok, true, 0), "working");
  assert.equal(statusOf(ok, true, 1), "needs");
  assert.equal(statusOf(rows({ id: "r1", kind: "run", phase: "end", status: "failed", error: "capped" }), false, 0), "error");
  assert.equal(statusOf(rows({ id: "r1", kind: "run", phase: "end", status: "killed", error: "the worker stopped before the turn ended" }), false, 0), "error");
  assert.equal(statusOf(rows({ id: "r1", kind: "run", phase: "end", status: "killed", error: "stopped (SIGTERM)" }), false, 0), "idle");
  assert.equal(statusOf(rows({ id: "c1", kind: "card", type: "cap", card: "c_cap001", title: "x" }), false, 0), "error", "a turn that could not start");
  assert.equal(statusOf(rows({ id: "c1", kind: "card", type: "cap", card: "c_cap001" }, { id: "u", kind: "user", text: "again" }), false, 0), "idle");
  // a run start with no end and no live worker never reads as Working (Review focus 1): the next send reaps it
  assert.equal(statusOf(rows({ id: "r1", kind: "run", phase: "start" }), false, 0), "idle");
  assert.equal(statusOf([], false, 0), "idle");
});

test("parseLive: aos agent list --json by id; anything else is no live state", () => {
  const live = parseLive({ schema: 1, agents: [
    { id: "assistant", running: true, run: "run_a1", held: false, queued: 2, workdirs: ["notes"], sessionHost: "claude", last: { id: "c_mi3k0a1b2c", kind: "card", ts: "2026-11-27T08:00:00.000Z" }, weekUsd: 0.75, weekRuns: 2 },
    { id: "constructor", running: false, held: { pid: 1 }, queued: "x", sessionHost: "cursor", weekUsd: -1, weekRuns: 1.5 }, { running: true }, null,
  ] });
  assert.deepEqual(live.get("assistant"), {
    id: "assistant", running: true, run: "run_a1", held: false, queued: 2, queuedBy: {}, queuedDirect: 2, workdirs: ["notes"], starting: null, stalled: null, sessionHost: "claude",
    last: { id: "c_mi3k0a1b2c", kind: "card", ts: "2026-11-27T08:00:00.000Z" }, weekUsd: 0.75, weekRuns: 2,
  });
  // A week's spend that is not a sum and a count (negative, fractional, missing) reads as none (Task 13 F3).
  assert.deepEqual(live.get("constructor"), { id: "constructor", running: false, run: null, held: false, queued: 0, queuedBy: {}, queuedDirect: 0, workdirs: [], starting: null, stalled: null, sessionHost: null, last: null, weekUsd: 0, weekRuns: 0 });
  assert.equal(live.size, 2);
  for (const bad of [null, "nope", { schema: 2, agents: [] }, { schema: 1 }]) assert.equal(parseLive(bad).size, 0);
  // T2: a newer runtime's answer reads as no live state, and the tab says so rather than showing every agent idle.
  assert.equal(liveAnswerNote({ schema: 2, agents: [{ id: "assistant", running: true }] }), "This vault's runtime is newer than the app. Update the app to see who is working.");
  for (const fine of [{ schema: 1, agents: [] }, { schema: 1 }, null, "nope", { agents: [] }]) assert.equal(liveAnswerNote(fine), null);
});

test("colourOf: a file colour maps to its accent, none gives the same pick every time, persona is ink (D5)", () => {
  const a = (id: string, color?: string | null) => ({ id, color });
  assert.equal(colourOf(a("assistant", "green")), "var(--udx-chart-3)");
  assert.equal(colourOf(a("x", "blue")), "var(--udx-chart-1)");
  assert.equal(colourOf(a("x", "Purple")), "var(--udx-chart-2)");
  assert.equal(colourOf(a("x", "orange")), colourOf(a("y", "yellow")));
  assert.equal(colourOf(a("x", "cyan")), "var(--udx-chart-6)");
  assert.equal(colourOf(a("x", "pink")), "var(--udx-chart-5)");
  assert.ok(ACCENTS.includes(colourOf(a("x", "red"))), "every name Claude Code's agent files use has an accent");
  for (const name of ["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]) assert.ok(ACCENTS.includes(colourOf(a("z", name))), name);
  // none, or a name with no accent: a stable pick by id from the same accents
  const pick = colourOf(a("researcher"));
  assert.ok(ACCENTS.includes(pick));
  for (let i = 0; i < 5; i++) assert.equal(colourOf(a("researcher")), pick);
  assert.equal(colourOf(a("researcher", "chartreuse")), pick);
  assert.equal(new Set(["assistant", "researcher", "dev-lead", "dev-builder", "penny", "scout", "writer", "triage"].map((id) => colourOf(a(id)))).size > 2, true, "ids spread over the accents");
  assert.equal(colourOf(a(PERSONA_ID)), INK);
  assert.equal(colourOf(a(PERSONA_ID, "green")), INK, "the Chief of Staff is always ink");
  assert.equal(INK, "var(--udx-inv)");
  assert.deepEqual(ACCENTS, ["var(--udx-chart-1)", "var(--udx-chart-2)", "var(--udx-chart-3)", "var(--udx-chart-4)", "var(--udx-chart-5)", "var(--udx-chart-6)"]);
});

test("displayName: a New agent's name leads its description; any other agent goes by its name", () => {
  const r = (name: string, description: string) => ({ ...parseAgents(JSON.stringify({ schema: 1, agents: [{ id: name.toLowerCase(), name: name.toLowerCase(), description }] })).agents[0] }) as AgentRow;
  assert.equal(displayName(r("penny", "Penny, an agent you chat with in the Agents tab")), "Penny");
  assert.equal(displayName(r("lane", "Penny, Lane, an agent you chat with in the Agents tab")), "Penny, Lane");
  assert.equal(displayName(r("assistant", "Keeps the to-do list and the mail in order")), "assistant");
  assert.equal(displayName(r("x", "Reviews diffs, an agent of few words")), "x");
});

test("chiefTeamOf is the runtime's chiefTeam: the first top-level team whose lead is agent: persona (D30)", async () => {
  const teams = await readTeams(diskAdapter(VAULT));
  assert.equal(chiefTeamOf(teams)?.id, TS.chiefTeam(TS.teamsRoot(VAULT)).id);
  assert.equal(chiefTeamOf(teams)?.id, "office");
  assert.equal(chiefTeamOf(teams.filter((t) => t.id !== "office")), null);
  const child: Team = { ...teams.find((t) => t.id === "office")!, id: "annex", parent: "dev" };
  assert.equal(chiefTeamOf([child, ...teams.filter((t) => t.id === "dev")]), null, "a child team is not the Chief of Staff's");
});

test("the hero is persona; AGENTS = the Chief of Staff's team's members plus agents seated nowhere; other teams fold with the lead first; plugins read-only", async () => {
  const m = listModel(await input());
  assert.deepEqual([m.hero.id, m.hero.name, m.hero.colour, m.hero.off, m.hero.setUp, m.hero.team], [PERSONA_ID, "Chief", INK, false, true, "office"]);
  assert.deepEqual(ids(m.agents), ["assistant", "researcher", "gone"]);
  assert.deepEqual(m.agents.map((r) => r.noAgent), [false, false, true]);
  const a = m.agents[0];
  assert.deepEqual([a.name, a.about, a.colour, a.host, a.status, a.cards, a.needs, a.since], ["assistant", "Keeps the to-do list and the mail in order", "var(--udx-chart-3)", "claude", "needs", 1, "assistant wants to use mcp__mail__archive", "2026-11-27T08:00:00.000Z"]);
  assert.deepEqual([a.last, a.lastKind], ["assistant wants to use mcp__mail__archive", "card"]);
  const r = m.agents[1];
  assert.deepEqual([r.status, r.host, r.last, r.colour], ["idle", "codex", "Three releases this week; the brief is in notes.", colourOf({ id: "researcher" })]);
  assert.deepEqual(m.teams.map((t) => [t.team.id, t.depth, ids(t.rows), t.rows.map((x) => x.lead)]), [["dev", 0, ["dev-lead", "dev-builder"], [true, false]]]);
  assert.deepEqual([row(m, "dev-lead")?.colour, row(m, "dev-lead")?.last], ["var(--udx-chart-2)", "builder finished wave 1 of site-01"]);
  assert.deepEqual(m.plugins.map((p) => [p.id, p.readOnly, p.status]), [["kit:planner", true, "idle"], ["docs_researcher", true, "idle"]]);
  assert.deepEqual(m.groups, []);
  // the hero carries the dev team's pending gate (D16) and its own last line
  assert.deepEqual([m.hero.gates, m.hero.status, m.hero.needs, m.hero.since], [1, "needs", "Dev: Landing page (discuss gate)", "2026-11-27T15:00:00.000Z"]);
  assert.equal(m.hero.last, "Two things: the dev team's discuss gate, and the weekly brief, which the researcher wrote.");
  assert.equal(row(m, "dev-lead")?.gates, 0);
});

test("the hero's one line is the lead of IDENTITY.md's first paragraph, addressed to the user (D4's what it does)", async () => {
  const m = listModel(await input());
  assert.equal(m.hero.about, "The chief of staff of this fixture vault.");
  // aos init's template speaks to the agent ("You are <name>, …"): the card drops that address and keeps what it is.
  const tpl = "---\ntype: persona-identity\n---\n\n# Chief\n\nYou are Chief, the persistent chief of staff for this vault. You address the user as you.\n\n## Voice\nCalm.\n";
  assert.equal(identityLead(tpl, "Chief"), "The persistent chief of staff for this vault.");
  // A hand-written identity keeps its own first sentence, its lines joined, Markdown emphasis dropped.
  assert.equal(identityLead("# Chief\n\nRuns the **office**\nand the week's plan! Then more.\n", "Chief"), "Runs the office and the week's plan!");
  assert.equal(identityLead("# Chief\n\nNo full stop at all", "Chief"), "No full stop at all");
  assert.equal(identityLead("# Chief\nYou are Chief — the one who routes the work.", "Chief"), "The one who routes the work.");
  // Nothing after the H1 but a heading, no H1, or no file: no line (the card shows none).
  assert.equal(identityLead("# Chief\n\n## Voice\nCalm.\n", "Chief"), null);
  assert.equal(identityLead("Just text, no heading.", null), null);
  assert.equal(identityLead(null, null), null);
  assert.equal(identityLead(`# Chief\n\n${"word ".repeat(80)}`, "Chief")!.length <= 200, true, "one line of at most 200 characters");
  assert.equal(listModel(await input({ persona: { setUp: false, disabled: false, name: null, about: null } })).hero.about, "");
});

test("the list reads aos agent list --json: working, queued behind a turn, held in Code", async () => {
  const live = parseLive({ schema: 1, agents: [
    { id: "assistant", running: true, run: "run_a1", held: false, queued: 0, workdirs: [], sessionHost: "claude", last: null },
    { id: "researcher", running: true, run: "run_r2", held: false, queued: 0, workdirs: [], sessionHost: "codex", last: null },
    { id: "dev-lead", running: false, run: null, held: false, queued: 1, workdirs: [], sessionHost: "claude", last: null },
    { id: "dev-builder", running: false, run: null, held: true, queued: 1, workdirs: [], sessionHost: "claude", last: null },
  ] });
  const m = listModel(await input({ live }));
  assert.equal(row(m, "researcher")?.status, "working");
  assert.equal(row(m, "dev-lead")?.status, "working", "an input queued with no hold: its worker is starting");
  assert.deepEqual([row(m, "dev-builder")?.status, row(m, "dev-builder")?.held, row(m, "dev-builder")?.queued], ["idle", true, 1]);
  assert.equal(row(m, "assistant")?.status, "needs", "an open card outranks a running turn");
});

// Final review F9: a queue behind a worker that died never drains on its own, so it must never read Working. A runtime
// that says tells a starting worker (Working) from a stalled queue (idle, `stalled`, its count waiting); an older one's
// answer (no `starting`, no `stalled`) keeps the old reading: a queued input with no hold is its worker starting.
test("a stalled queue reads idle and stalled, never Working; a starting worker reads Working; an older runtime keeps the old reading (F9)", async () => {
  const live = parseLive({ schema: 1, agents: [
    { id: "dev-lead", running: false, run: null, held: false, queued: 2, queuedBy: { direct: 2 }, starting: false, stalled: true, workdirs: [], sessionHost: "claude", last: null },
    { id: "dev-builder", running: false, run: null, held: false, queued: 1, queuedBy: { direct: 1 }, starting: true, stalled: false, workdirs: [], sessionHost: "claude", last: null },
    { id: "researcher", running: false, run: null, held: false, queued: 1, workdirs: [], sessionHost: "codex", last: null },
    { id: "survey-lead", running: false, run: null, held: false, queued: 1, queuedBy: { "group:crew": 1 }, starting: false, stalled: true, workdirs: [], sessionHost: "claude", last: null },
  ] });
  assert.deepEqual([live.get("dev-lead")!.starting, live.get("dev-lead")!.stalled], [false, true]);
  const m = listModel(await input({ live }));
  const pick = (id: string) => { const r = row(m, id)!; return [r.status, r.stalled, r.queued]; };
  assert.deepEqual(pick("dev-lead"), ["idle", true, 2], "stalled: nothing runs it");
  assert.deepEqual(pick("dev-builder"), ["working", false, 1], "its worker is starting");
  assert.deepEqual(pick("researcher"), ["working", false, 1], "an older runtime: queued with no hold reads as starting");
  assert.deepEqual(pick("survey-lead"), ["idle", false, 0], "a group's stalled input is the group's, not its own chat's");
  // a group whose inputs wait on a stalled member: not Working, and stalled; one with a member running stays Working
  const groups = parseGroups({ schema: 1, agents: [], groups: [
    { id: "crew", name: "The crew", members: ["survey-lead"], last: null, running: [], queued: 1, stalled: true, stalledOn: ["survey-lead", "Bad Id"] },
    { id: "deck", name: "Deck", members: ["dev-lead"], last: null, running: ["dev-lead"], queued: 1, stalled: true, stalledOn: ["persona"] },
  ] });
  assert.deepEqual(groups.get("crew")!.stalledOn, ["survey-lead"]);
  const g = listModel(await input({ live, groups: groupInputs(groups, new Map()) })).groups;
  assert.deepEqual(g.map((r) => [r.id, r.status, r.stalled, r.queued]), [["crew", "idle", true, 1], ["deck", "working", false, 1]]);
});

test("persona off: hero.off === true, set up or not; its gates go to their leads (D19, D32)", async () => {
  const off = listModel(await input({ persona: { setUp: true, disabled: true, name: "Chief", about: "The chief of staff of this fixture vault." } }));
  assert.deepEqual([off.hero.off, off.hero.setUp], [true, true]);
  const never = listModel(await input({ persona: { setUp: false, disabled: false, name: null, about: null } }));
  assert.deepEqual([never.hero.off, never.hero.setUp, never.hero.name], [true, false, "Chief of Staff"]);
  assert.deepEqual([off.hero.gates, row(off, "dev-lead")?.gates, row(off, "dev-lead")?.status, row(off, "dev-lead")?.needs], [0, 1, "needs", "Dev: Landing page (discuss gate)"]);
  // the fixture's files: IDENTITY.md and no DISABLED
  assert.deepEqual(readPersona(VAULT), { setUp: true, disabled: false, name: "Chief", about: "The chief of staff of this fixture vault." });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aos-agent-persona-"));
  fs.cpSync(VAULT, base, { recursive: true });
  fs.writeFileSync(path.join(base, "persona", "DISABLED"), "");
  assert.deepEqual(readPersona(base), { setUp: true, disabled: true, name: "Chief", about: "The chief of staff of this fixture vault." });
  fs.rmSync(path.join(base, "persona", "IDENTITY.md"));
  assert.deepEqual(readPersona(base), { setUp: false, disabled: true, name: null, about: null });
});

test("a thread whose agent is gone is a dim no-agent row with its rows (Review focus 5)", async () => {
  const m = listModel(await input());
  const gone = m.agents.find((r) => r.id === "gone");
  assert.ok(gone, "kept in the list");
  assert.deepEqual([gone.noAgent, gone.name, gone.status, gone.host, gone.last, gone.lastTs], [true, "gone", "idle", null, "Sorted: twelve to read, four to drop.", "2026-11-20T09:00:40.000Z"]);
  assert.deepEqual(threadView(thread("gone")).rows.map((r) => r.kind), ["user", "run", "text", "run"], "its thread stays readable");
  // a thread only aos agent list knows of (its chat folder gone, its control folder left) is one too, and a team seat whose
  // agent file is gone is dim in its team, never duplicated under AGENTS
  const live = parseLive({ schema: 1, agents: [{ id: "old-helper", running: false, held: false, queued: 0, workdirs: [], sessionHost: null, last: null }] });
  const cache = readAgents(VAULT);
  const noBuilder = { ...cache, agents: cache.agents.filter((a) => a.id !== "dev-builder") };
  const m2 = listModel(await input({ live, agents: noBuilder }));
  assert.deepEqual(ids(m2.agents), ["assistant", "researcher", "gone", "old-helper"]);
  assert.deepEqual(m2.teams[0].rows.map((r) => [r.id, r.noAgent, r.name]), [["dev-lead", false, "dev-lead"], ["dev-builder", true, "Builder"]]);
});

test("needsYou: rows with an open card, oldest first, and pending gates on persona (on the lead when persona is off, D32)", async () => {
  const on = listModel(await input());
  assert.deepEqual(needsYou(on).map((r) => [r.id, r.since]), [["assistant", "2026-11-27T08:00:00.000Z"], [PERSONA_ID, "2026-11-27T15:00:00.000Z"]]);
  const off = listModel(await input({ persona: { setUp: true, disabled: true, name: "Chief", about: "The chief of staff of this fixture vault." } }));
  assert.deepEqual(needsYou(off).map((r) => r.id), ["assistant", "dev-lead"]);
  // an agent in two places (AGENTS and a team) is listed once
  const teams = await readTeams(diskAdapter(VAULT));
  const dev = teams.find((t) => t.id === "dev")!;
  const twice = { ...dev, members: [...dev.members, { ...dev.members[1], id: "helper", agent: "assistant" }] };
  const m = listModel(await input({ teams: [...teams.filter((t) => t.id !== "dev"), twice] }));
  assert.deepEqual(needsYou(m).map((r) => r.id), ["assistant", PERSONA_ID]);
  // nothing open, no gate: nobody
  const quiet = listModel(await input({ teams: [], threads: new Map() }));
  assert.deepEqual(needsYou(quiet), []);
});

// ── group chats (spec 2026-11-29-agents-chat D4, D14, D19; rulings H1, H6) ──

/** Rows from JSON lines, as a thread file holds them. */
const rowsOf = (...lines: Record<string, unknown>[]): ThreadRow[] => parseThread(lines.map((l) => JSON.stringify({ schema: 1, ...l })).join("\n")).rows;

test("parseGroups: aos agent list --json's groups by id (name, members, last row, the members running a turn in it, a GROUP.md that won't parse)", () => {
  const g = parseGroups({
    schema: 1, agents: [],
    groups: [
      { id: "crew", name: "The crew", members: ["assistant", "researcher", "assistant", 7, "persona"], last: { id: "r_1", kind: "text", ts: "2026-11-27T10:00:00.000Z" }, running: ["persona", 3] },
      { id: "broken", name: "broken", members: [], last: null, running: [], error: "group broken's GROUP.md does not parse (bad line 2)" },
      { id: "Bad Id", name: "x", members: [], last: null, running: [] },
      { name: "no id" },
    ],
  });
  assert.deepEqual([...g.keys()], ["crew", "broken"]);
  assert.deepEqual(g.get("crew"), {
    id: "crew", name: "The crew", members: ["assistant", "researcher"], last: { id: "r_1", kind: "text", ts: "2026-11-27T10:00:00.000Z" }, running: ["persona"], queued: 0, stalledOn: [], error: null,
  });
  assert.equal(g.get("broken")!.error, "group broken's GROUP.md does not parse (bad line 2)");
  // an older runtime (no groups) or anything else: none
  assert.equal(parseGroups({ schema: 1, agents: [] }).size, 0);
  assert.equal(parseGroups(null).size, 0);
});

test("GROUPS: each group a row with its faces (the lead first), its last line as speaker: text, Working while a member runs, a broken GROUP.md dim with its reason", async () => {
  const live = parseLive({ schema: 1, agents: [{ id: "assistant", running: true, run: "run_g", held: false, queued: 0, workdirs: [], sessionHost: "claude", last: null }] });
  const groups = parseGroups({
    schema: 1, agents: [],
    groups: [
      { id: "crew", name: "The crew", members: ["assistant", "researcher"], last: null, running: ["assistant"] },
      { id: "quiet", name: "Quiet", members: ["researcher"], last: null, running: [] },
      { id: "broken", name: "broken", members: [], last: null, running: [], error: "group broken's GROUP.md does not parse (bad line 2)" },
    ],
  });
  const threads = new Map<string, readonly ThreadRow[]>([
    ["crew", rowsOf(
      { id: "g1", ts: "2026-11-27T10:00:00.000Z", kind: "user", from: "user", text: "@assistant what is due?" },
      { id: "g2", ts: "2026-11-27T10:00:05.000Z", kind: "text", from: "agent:assistant", text: "Two invoices,\n  both Friday." },
    )],
    ["quiet", rowsOf(
      { id: "q1", ts: "2026-11-27T09:00:00.000Z", kind: "user", from: "user", text: "Morning" },
      { id: "q2", ts: "2026-11-27T09:00:05.000Z", kind: "text", from: "agent:persona", text: "Morning! Nothing waits." },
      { id: "q3", ts: "2026-11-27T09:00:06.000Z", kind: "run", from: "aos", phase: "end", run: null, status: "no-lead", error: "No lead took this message" },
    )],
  ]);
  const m = listModel(await input({ live, groups: groupInputs(groups, threads) }));
  assert.deepEqual(m.groups.map((r) => r.id), ["crew", "quiet", "broken"]);
  const crew = m.groups[0];
  assert.deepEqual([crew.name, crew.status, crew.last, crew.lastKind, crew.noAgent, crew.broken], ["The crew", "working", "assistant: Two invoices, both Friday.", "text", false, null]);
  // the faces: the Chief of Staff (ink) first, then each member in GROUP.md order with its colour and name
  assert.deepEqual(crew.faces, [{ id: PERSONA_ID, name: "Chief", colour: INK }, { id: "assistant", name: "assistant", colour: "var(--udx-chart-3)" }, { id: "researcher", name: "researcher", colour: colourOf({ id: "researcher" }) }]);
  const quiet = m.groups[1];
  assert.deepEqual([quiet.status, quiet.last], ["idle", "Chief: Morning! Nothing waits."], "a notice row is no last line; the lead speaks by its name");
  const broken = m.groups[2];
  assert.deepEqual([broken.status, broken.broken, broken.last], ["idle", "group broken's GROUP.md does not parse (bad line 2)", null]);
  // a user's line reads You
  const mine = listModel(await input({ groups: groupInputs(groups, new Map([["crew", rowsOf({ id: "g1", ts: "2026-11-27T10:00:00.000Z", kind: "user", from: "user", text: "hello all" })]])) }));
  assert.equal(mine.groups[0].last, "You: hello all");
});

test("the direct row is not Working for group work: a member whose live turn serves a group reads idle in AGENTS, and the group reads Working (H6)", async () => {
  const live = parseLive({ schema: 1, agents: [{ id: "researcher", running: true, run: "run_g", held: false, queued: 0, workdirs: [], sessionHost: "codex", last: null }] });
  const busy = parseGroups({ schema: 1, agents: [], groups: [{ id: "crew", name: "The crew", members: ["researcher"], last: null, running: ["researcher"] }] });
  const m = listModel(await input({ live, groups: groupInputs(busy, new Map()) }));
  assert.equal(m.agents.find((r) => r.id === "researcher")!.status, "idle");
  assert.equal(m.groups[0].status, "working");
  // its own turn (no group runs it): Working, as before
  const own = listModel(await input({ live, groups: groupInputs(parseGroups({ schema: 1, agents: [], groups: [{ id: "crew", name: "The crew", members: ["researcher"], last: null, running: [] }] }), new Map()) }));
  assert.equal(own.agents.find((r) => r.id === "researcher")!.status, "working");
  assert.equal(own.groups[0].status, "idle");
});

test("queuedBy: an agent's own row counts only its direct inputs; a queued group input makes it neither Working nor waiting (fix F1)", async () => {
  // A runtime that splits the queue: assistant has one input waiting for the crew and none of its own, no live turn yet
  // (its worker starting): its own row stays idle with nothing waiting.
  const live = parseLive({ schema: 1, agents: [
    { id: "assistant", running: false, held: false, queued: 1, queuedBy: { "group:crew": 1 }, workdirs: [], sessionHost: "claude", last: null },
    { id: "researcher", running: false, held: false, queued: 3, queuedBy: { direct: 2, "group:crew": 1, x: "bad", y: -1 }, workdirs: [], sessionHost: "codex", last: null },
  ] });
  assert.deepEqual([live.get("assistant")!.queuedDirect, live.get("researcher")!.queuedDirect], [0, 2]);
  assert.deepEqual(live.get("researcher")!.queuedBy, { direct: 2, "group:crew": 1 });
  const groups = parseGroups({ schema: 1, agents: [], groups: [{ id: "crew", name: "The crew", members: ["assistant", "researcher"], last: null, running: [], queued: 2 }] });
  assert.equal(groups.get("crew")!.queued, 2);
  const m = listModel(await input({ live, groups: groupInputs(groups, new Map()) }));
  const a = m.agents.find((r) => r.id === "assistant")!;
  assert.deepEqual([a.status, a.queued], ["needs", 0], "its open card still leads; nothing of its own waits");
  const r = m.agents.find((x) => x.id === "researcher")!;
  assert.deepEqual([r.status, r.queued], ["working", 2], "its own two inputs: its worker is starting");
  // An older runtime (no queuedBy): the total stands for its own, as before.
  assert.equal(parseLive({ schema: 1, agents: [{ id: "assistant", running: false, held: false, queued: 2, workdirs: [], sessionHost: null, last: null }] }).get("assistant")!.queuedDirect, 2);
});

test("Needs you and Working list a group: an open card in its thread, or a member running in it", async () => {
  const groups = parseGroups({ schema: 1, agents: [], groups: [{ id: "crew", name: "The crew", members: ["assistant"], last: null, running: [] }] });
  const card = rowsOf(
    { id: "g1", ts: "2026-11-27T06:00:00.000Z", kind: "user", from: "user", text: "@assistant run the tests" },
    { id: "c1", ts: "2026-11-27T06:00:05.000Z", kind: "card", from: "agent:assistant", agent: "assistant", type: "approval", card: "c_grp00001", title: "assistant wants to use Bash", actions: ["allow", "always", "deny"], expiresAt: "2026-11-28T06:00:05.000Z" },
  );
  const m = listModel(await input({ groups: groupInputs(groups, new Map([["crew", card]])) }));
  assert.deepEqual([m.groups[0].status, m.groups[0].cards, m.groups[0].needs], ["needs", 1, "assistant wants to use Bash"]);
  assert.deepEqual(needsYou(m).map((r) => r.id), ["crew", "assistant", PERSONA_ID], "the oldest first, the group among them");
});
