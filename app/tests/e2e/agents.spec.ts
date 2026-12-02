// Agents (spec 2026-11-29-agents-chat D2-D9, D11, D15-D19, D30, D32, §4.7, §4.8): a chat panel for your agents, the Chief
// of Staff on top. The rail button and its count, the `agents` alias and links, the list (the hero card, the chips,
// AGENTS, the teams folded under their names, the plugin agents) and its keys; the Chief of Staff's chat with the pending
// team gates drawn in it (presets, Approve asks first, Redirect ❯_); the side panel (an agent's settings and seats, a
// lead's team with its items and channel, folded away); the Chief of Staff off (Turn on, Set up…, its gates on their
// leads); + New agent and + New team; the tab's manners in the real app (a hidden tab reads nothing, one thread write
// is one read and one redraw, an Asked pill scrolls to its exchange); the avatars' contrast in the dark theme. Read-only
// first (no write surface on), then with the Agents chat surface on: a message through a stand-in claude to its reply,
// Open in Code, a real approval card, an instructions card and a routine card answered and accepted by the runtime with
// the hash the page computed, New agent, Turn on and the working folders. Group chats (§4.6, D14, D19): GROUPS, a group's
// chat and panel, @ completion and New group read-only; with the surface on, a group made, a message routed to the Chief
// of Staff, an @mention routed to one member, a member's card answered in the group, the panel's Add and Remove, and a
// message no lead takes with the Chief of Staff off. Gate approvals with Agent Teams on are in teams-writes.spec.ts,
// share / unshare in sharing-writes.spec.ts, a Codex-only machine in variants.spec.ts.

import { expect, test, type Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  FX, appEnv, badge, chatAuth, chatReply, claudeCalls, closeNotes, content, guardWrites, installChatStubs, notePath, openTab, pulseArea, rail, shareBothHosts,
  terminalText, useApp, type AppHandle,
} from "./harness";
import { NEW_AGENT_HELLO, NO_AGENT_NEW, NO_GROUP_NEW, NO_PERSONA_ON } from "../../../hud/src/data/agentWriter";

const AGENTS = "brain/_index/agents.json";
const SYNC = "▶ aos.js agents sync";
type Cache = { scannedAt: string; agents: Array<Record<string, unknown>> };
const readCache = (): Cache => JSON.parse(fs.readFileSync(FX.v(AGENTS), "utf8")) as Cache;
const writeCache = (c: Cache): void => fs.writeFileSync(FX.v(AGENTS), `${JSON.stringify(c, null, 2)}\n`);

/** Runs the vault's `aos` launcher as a user at a terminal would (no AOS_HEADLESS), in the fixture's environment. */
function aos(...args: string[]): string {
  const r = spawnSync("/bin/sh", [FX.v("brain/scripts/bin/aos"), ...args], { env: appEnv({ AOS_HEADLESS: undefined }), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`aos ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString();
const thread = (id: string) => FX.v(`persona/agents/${id}/thread.jsonl`);
type Row = Record<string, unknown>;
const rowsOf = (id: string): Row[] => (fs.existsSync(thread(id)) ? fs.readFileSync(thread(id), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row) : []);
function writeThread(id: string, rows: Row[]): void {
  fs.mkdirSync(path.dirname(thread(id)), { recursive: true });
  fs.writeFileSync(thread(id), rows.map((r) => `${JSON.stringify({ schema: 1, ...r })}\n`).join(""));
}

/** A plugin's agent as `aos agents sync` lists one: read-only, folded, no chat (D4). */
function pluginRow(): Record<string, unknown> {
  const file = path.join(FX.claude, "plugins/cache/sample-market/logbook/1.2.0/agents/keeper.md");
  return {
    id: "logbook:keeper", name: "keeper", description: "Keeps the ship's log.", origin: { host: "claude", scope: "plugin", plugin: "logbook", path: file },
    on: { claude: { path: file, via: "native", invoke: "@agent-keeper", run: "claude --agent keeper" }, codex: null }, readOnly: false, status: "listed", note: null,
  };
}

/**
 * The fixture plus `assistant`, one of your agents seated in no team (AGENTS), as its Claude Code file and the vault's
 * own `aos agents sync` list it; a plugin agent; and two chats written as the runtime writes them: the Chief of Staff
 * asked assistant for the tide tables (an Asked pill), and assistant's chat runs long after that exchange, so the pill
 * has to scroll back to it.
 */
function agentsFixture(): void {
  fs.mkdirSync(path.join(FX.claude, "agents"), { recursive: true });
  fs.writeFileSync(path.join(FX.claude, "agents", "assistant.md"),
    "---\nname: assistant\ndescription: Keeps the reading list and drafts the weekly digest.\ntools: Read, Grep, Glob\ncolor: green\n---\n\nYou are assistant. Keep the reading list in notes/.\n");
  aos("agents", "sync");
  const c = readCache();
  c.agents.push(pluginRow());
  c.scannedAt = new Date().toISOString();
  writeCache(c);
  writeThread("persona", [
    { id: "r_p1", ts: ago(120), kind: "user", from: "user", text: "What is on today?" },
    { id: "r_p2", ts: ago(119), kind: "ask", from: "persona", to: "assistant", task: "Find this week's tide tables", ref: "h_e2e1", via: "turn" },
    { id: "r_p3", ts: ago(100), kind: "answer", from: "agent:assistant", ref: "h_e2e1", text: "The tide tables are in notes/tides.md.", status: "ok", via: "turn" },
    { id: "r_p4", ts: ago(99), kind: "text", from: "persona", text: "The tide tables are in notes/tides.md, and two gates wait on you." },
  ]);
  const later: Row[] = [];
  for (let i = 1; i <= 30; i++) {
    later.push({ id: `r_a${i}u`, ts: ago(90 - 2 * i), kind: "user", from: "user", text: `Add item ${i} to the reading list.` });
    later.push({ id: `r_a${i}t`, ts: ago(89 - 2 * i), kind: "text", from: "assistant", text: `Added item ${i}.` });
  }
  writeThread("assistant", [
    { id: "r_a0", ts: ago(119), kind: "asked", from: "agent:persona", ref: "h_e2e1", text: "Find this week's tide tables", via: "turn" },
    { id: "r_a1", ts: ago(101), kind: "text", from: "assistant", text: "Found them: notes/tides.md." },
    ...later,
  ]);
}

const gthread = (g: string) => FX.v(`persona/groups/${g}/thread.jsonl`);
const groupRows = (g: string): Row[] => (fs.existsSync(gthread(g)) ? fs.readFileSync(gthread(g), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row) : []);

/**
 * The fixture of agentsFixture plus a group the vault's own `aos agent group new` makes (the crew: the Chief of Staff leads,
 * assistant is its member), its chat as the runtime writes one (your message, the lead's handoff to assistant, assistant's
 * reply and its folded answer, the lead's reply, a message no lead took), and a routine that runs as assistant.
 */
function groupsFixture(): void {
  agentsFixture();
  aos("agent", "group", "new", "crew", "--name", "The crew", "--members", "assistant");
  fs.writeFileSync(gthread("crew"), [
    { id: "r_g1", ts: ago(30), kind: "user", from: "user", text: "What is due this week?" },
    { id: "r_g2", ts: ago(29), kind: "ask", from: "agent:persona", to: "assistant", task: "List this week's invoices", ref: "h_g1", via: "turn" },
    { id: "r_g3", ts: ago(28), kind: "text", from: "agent:assistant", text: "Two invoices, both due Friday." },
    { id: "r_g4", ts: ago(28), kind: "answer", from: "agent:assistant", ref: "h_g1", status: "ok", text: "Two invoices, both due Friday.", via: "turn" },
    { id: "r_g5", ts: ago(27), kind: "text", from: "agent:persona", text: "Both invoices are due Friday." },
    { id: "r_g6", ts: ago(20), kind: "run", from: "aos", phase: "end", run: null, status: "no-lead", error: "No lead took this message: the Chief of Staff is off. @-mention a member to reach it." },
  ].map((r) => `${JSON.stringify({ schema: 1, ...r })}\n`).join(""));
  fs.writeFileSync(FX.v("brain/routines/inbox-sweep.md"), "---\nschema: 1\nname: Inbox sweep\nkind: prompt\nschedule: \"0 8 * * *\"\nenabled: true\nguarded: false\nagent: assistant\n---\nSweep the inbox.\n");
}

const railIds = (win: Page) => win.locator(".aos-wb-railtabs .aos-wb-railbtn").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.tab));
const link = (win: Page, params: Record<string, string>) =>
  win.evaluate((p) => (window as unknown as { aosHost: { app: { handleProtocol(a: string, p: Record<string, string>): boolean } } }).aosHost.app.handleProtocol("agenticos", p), params);
/** WorkbenchView.open, as a link or Pulse calls it, with a node to reveal, or as a tour step does, with a pane by kind. */
const reveal = (win: Page, target: { tab: string; node?: string; pane?: "needs" | "team" | "agent" | "chief" }) =>
  win.evaluate((t) => (window as unknown as { aosHost: { app: { workspace: { getLeavesOfType(v: string): Array<{ view: { open(t: object): boolean } }> } } } })
    .aosHost.app.workspace.getLeavesOfType("agentic-os-workbench")[0].view.open(t), target);

/** The Agents tab's locators. */
function agentsUi(app: () => AppHandle) {
  const C = () => content(app().win);
  const list = () => C().locator(".aos-ag-list");
  const hero = () => list().locator(".aos-ag-hero");
  const row = (key: string) => list().locator(`.aos-ag-row[data-key="${key}"]`);
  const fold = (key: string) => list().locator(`.aos-ag-fold[data-key="${key}"]`);
  const chip = (f: string) => list().locator(`.aos-ag-chip[data-filter="${f}"]`);
  const main = () => C().locator(".aos-ag-main");
  const log = () => main().locator(".aos-ag-log");
  const panel = () => C().locator(".aos-ag-panel");
  const gate = (item: string) => log().locator(".aos-ag-gate .aos-at-gate", { has: app().win.locator(".aos-at-itemid", { hasText: item }) });
  /** Every row and fold of the list as "<level> <name>", in order (the hero and chips are not in the tree). */
  const shape = () => list().locator(".aos-ag-rows [data-walk]").evaluateAll((els) => els.map((e) => `${e.getAttribute("aria-level")} ${(e.querySelector(".aos-ag-name, .aos-ag-foldname")?.textContent ?? "")}`));
  /** Shows a row's chat, opening its team's folds first when it sits only in a folded team (an agent: link does). */
  async function show(key: string): Promise<void> {
    if (!(await row(key).count())) await reveal(app().win, { tab: "agent-teams", node: `agent:${key}` });
    await row(key).first().click();
    await expect(main()).toHaveAttribute("data-key", key);
  }
  return { C, list, hero, row, fold, chip, main, log, panel, gate, shape, show };
}

test.describe("Agents", () => {
  const app = useApp({ prepare: agentsFixture });
  const { list, hero, row, fold, chip, main, log, panel, gate, shape, show } = agentsUi(app);
  test.beforeEach(async () => {
    await openTab(app().win, "agent-teams");
    if (await chip("all").getAttribute("aria-pressed") !== "true") await chip("all").click();
    // Every fold closed again, the deepest first (a link or a test before this one may have opened some).
    const opened = list().locator(".aos-ag-fold[aria-expanded='true']");
    for (let n = await opened.count(); n > 0; n = await opened.count()) {
      await opened.last().click();
      await expect(opened).toHaveCount(n - 1);
    }
  });

  test("rail: Agents after Code with the bot icon and the gate count; tab=agents and tab=agent-teams links open it; a rail click keeps the row shown", async () => {
    const { win } = app();
    const ids = await railIds(win);
    expect(ids.indexOf("agent-teams")).toBe(ids.indexOf("term") + 1);
    const seq = await win.locator(".aos-wb-railtabs > *").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.tab ?? (e.classList.contains("aos-wb-railsep") ? "|" : "?")));
    expect(seq[seq.indexOf("agent-teams") + 1]).toBe("|");
    await expect(rail(win, "agent-teams")).toHaveAttribute("aria-label", "Agents");
    await expect(rail(win, "agent-teams").locator(".aos-wb-raillabel")).toHaveText("Agents");
    await expect(rail(win, "agent-teams").locator(".aos-wb-railicon")).toHaveAttribute("data-icon", "bot");
    await expect(badge(win, "agent-teams")).toHaveText("2");
    await expect(rail(win, "agents")).toHaveCount(0);
    // Home is the Chief of Staff's chat (D7).
    await expect(hero()).toHaveAttribute("aria-current", "true");
    await expect(main()).toHaveAttribute("data-key", "persona");
    // A rail click keeps the row shown.
    await show("assistant");
    await openTab(win, "pulse");
    await openTab(win, "agent-teams");
    await expect(main()).toHaveAttribute("data-key", "assistant");
    // A link that names nothing shows the agent that has waited longest on you (D17): the Chief of Staff, whose chat holds
    // both gates; through the old id and the alias alike.
    for (const tab of ["agents", "agent-teams"]) {
      await show("assistant");
      await openTab(win, "pulse");
      expect(await link(win, { tab })).toBe(true);
      await expect(rail(win, "agent-teams")).toHaveClass(/is-active/);
      await expect(main()).toHaveAttribute("data-key", "persona");
    }
    // Pulse's per-team Board → names its team: its lead's chat, with the folds above it open (D16).
    await openTab(win, "pulse");
    const pop = await pulseArea(win, "agents");
    await pop.locator(".aos-pp-row", { hasText: "Survey — team" }).locator("button", { hasText: "Board →" }).click();
    await expect(rail(win, "agent-teams")).toHaveClass(/is-active/);
    await expect(main()).toHaveAttribute("data-key", "survey-lead");
    await expect(fold("team:example")).toHaveAttribute("aria-expanded", "true");
    await expect(fold("team:survey")).toHaveAttribute("aria-expanded", "true");
    await expect(row("survey-lead")).toHaveAttribute("aria-selected", "true");
  });

  test("a tour step's pane by kind: chief the Chief of Staff, needs the Needs you chip, agent the first agent", async () => {
    const { win } = app();
    await show("assistant");
    expect(await reveal(win, { tab: "agent-teams", pane: "chief" })).toBe(true);
    await expect(main()).toHaveAttribute("data-key", "persona");
    expect(await reveal(win, { tab: "agent-teams", pane: "agent" })).toBe(true);
    await expect(main()).toHaveAttribute("data-key", "assistant");
    expect(await reveal(win, { tab: "agent-teams", pane: "needs" })).toBe(true);
    await expect(chip("needs")).toHaveAttribute("aria-pressed", "true");
    await expect(main()).toHaveAttribute("data-key", "persona");
    await chip("all").click();
  });

  test("the list: the hero card, the chips, AGENTS, every team folded under its name with its lead first, the broken team marked, the plugin agents folded", async () => {
    const { win } = app();
    await expect(hero().locator(".aos-ag-name")).toHaveText("Nimbus");
    await expect(hero().locator(".aos-ag-tag")).toHaveText("CHIEF OF STAFF");
    await expect(hero().locator(".aos-ag-about")).toHaveText("The persistent chief of staff for this vault.");
    await expect(hero().locator(".aos-ag-needs")).toHaveText("Needs you · Example: Tide table parser (discuss gate)");
    await expect(hero().locator(".aos-ag-avatar")).toHaveText("★");
    await expect(hero().locator(".aos-ag-avatar")).toHaveClass(/is-needs/);
    await expect(list().locator(".aos-ag-chip .aos-ag-chiplabel")).toHaveText(["All", "Needs you", "Working"]);
    await expect(chip("needs").locator(".aos-ag-chipcount")).toHaveText("1");
    await expect.poll(shape).toEqual(["1 assistant", "1 broken", "1 Example", "1 Plugin agents"]);
    await expect(row("assistant").locator(".aos-ag-last")).toHaveText("Added item 30.");
    // The broken TEAM.md: a rose ! whose title names the line.
    await expect(fold("team:broken")).toHaveClass(/is-broken/);
    await expect(fold("team:broken").locator(".aos-ag-broken")).toHaveText("!");
    await expect(fold("team:broken")).toHaveAttribute("title", /TEAM\.md: unsupported TEAM\.md line/);
    // It stays repairable (C5): open, it shows the bad line and Open TEAM.md, which opens the file as a note.
    await fold("team:broken").click();
    const repair = list().locator(".aos-ag-brokenrow[data-key='broken:broken']");
    await expect(repair).toHaveAttribute("role", "treeitem");
    await expect(repair.locator(".aos-ag-brokenwhy")).toContainText("TEAM.md: unsupported TEAM.md line");
    await expect(repair.locator(".aos-ag-brokenopen")).toHaveText("Open TEAM.md");
    await repair.click();
    await expect(notePath(win)).toHaveText("persona/teams/broken/TEAM.md");
    await closeNotes(win);
    // And by the keyboard: Enter on it opens the file too.
    await repair.focus();
    await win.keyboard.press("Enter");
    await expect(notePath(win)).toHaveText("persona/teams/broken/TEAM.md");
    await closeNotes(win);
    await fold("team:broken").click();
    // Example opens to its lead first, its seats and Survey under it; Survey opens to its own.
    await expect(fold("team:example").locator(".aos-ag-count")).toHaveText("3");
    await fold("team:example").click();
    await expect.poll(shape).toEqual(["1 assistant", "1 broken", "1 Example", "2 team-lead", "2 team-builder", "2 team-reviewer", "2 Survey", "1 Plugin agents"]);
    await expect(row("team-lead").locator(".aos-ag-lead")).toHaveText("lead");
    await fold("team:survey").click();
    await expect.poll(shape).toEqual(["1 assistant", "1 broken", "1 Example", "2 team-lead", "2 team-builder", "2 team-reviewer", "2 Survey", "3 survey-lead", "3 field-researcher", "1 Plugin agents"]);
    // The plugin agents: counted, folded, read-only, with no chat; the panel is its Settings only.
    await expect(fold("plugins").locator(".aos-ag-count")).toHaveText("1");
    await fold("plugins").click();
    await expect(row("plugin:logbook:keeper").locator(".aos-ag-ro")).toHaveText("read-only");
    await row("plugin:logbook:keeper").click();
    await expect(main()).toHaveAttribute("data-key", "plugin:logbook:keeper");
    await expect(main().locator(".aos-ag-chatempty")).toHaveText("A plugin agent or a config.toml role: listed here, with no chat.");
    await expect(panel().locator(".aos-ag-psec")).toHaveCount(1);
    await expect(panel().locator(".aos-aw-hostfoot")).toContainText("listed from logbook, not copied");
    // The chips: Needs you lists the Chief of Staff (its gates) on the card alone; Working, nobody.
    await chip("needs").click();
    await expect(list().locator(".aos-ag-empty")).toHaveText("Nothing waits on you.");
    await chip("working").click();
    await expect(list().locator(".aos-ag-empty")).toHaveText("No agent is working.");
    await chip("all").click();
    await expect(win.locator(".modal")).toHaveCount(0);
  });

  test("the list's keys: ↑↓ walk the hero, the rows and the folds; Enter selects; → opens a fold and ← folds it", async () => {
    const { win } = app();
    await hero().focus();
    await win.keyboard.press("ArrowDown");
    await expect(row("assistant")).toBeFocused();
    await win.keyboard.press("Enter");
    await expect(main()).toHaveAttribute("data-key", "assistant");
    await expect(row("assistant")).toBeFocused();
    await win.keyboard.press("ArrowDown");
    await win.keyboard.press("ArrowDown");
    await expect(fold("team:example")).toBeFocused();
    await win.keyboard.press("ArrowRight");
    await expect(fold("team:example")).toHaveAttribute("aria-expanded", "true");
    await expect(fold("team:example")).toBeFocused();
    await win.keyboard.press("ArrowRight");
    await expect(row("team-lead")).toBeFocused();
    await win.keyboard.press("ArrowLeft");
    await expect(fold("team:example")).toBeFocused();
    await win.keyboard.press("ArrowLeft");
    await expect(fold("team:example")).toHaveAttribute("aria-expanded", "false");
    await expect(row("team-lead")).toHaveCount(0);
    await win.keyboard.press("Home");
    await expect(hero()).toBeFocused();
    await win.keyboard.press("Enter");
    await expect(main()).toHaveAttribute("data-key", "persona");
  });

  test("a redraw keeps the list where it was scrolled, and the row that has the keyboard", async () => {
    const { win } = app();
    // A short list, so it scrolls. Each redraw builds a new list, so the height rides on a style sheet.
    await win.evaluate(() => {
      const s = document.createElement("style");
      s.id = "ag-short-list";
      s.textContent = ".aos-ag-list { flex: none !important; height: 160px !important; }";
      document.head.appendChild(s);
    });
    try {
      await fold("team:example").click();
      await fold("team:survey").click();
      await row("field-researcher").click();
      await expect(row("field-researcher")).toBeFocused();
      const top = await list().evaluate((el) => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
      expect(top).toBeGreaterThan(0);
      // A sync landing redraws the tab (its cache rewritten, the same bytes), as the 30 s clock does.
      const old = await list().elementHandle();
      fs.writeFileSync(FX.v(AGENTS), fs.readFileSync(FX.v(AGENTS)));
      await expect.poll(() => old!.evaluate((e) => e.isConnected)).toBe(false);
      await expect(row("field-researcher")).toBeFocused();
      expect(await list().evaluate((el) => el.scrollTop)).toBe(top);
      await win.keyboard.press("Home");
      await expect(hero()).toBeFocused();
      expect(await list().evaluate((el) => el.scrollTop)).toBe(0);
    } finally {
      await win.evaluate(() => document.getElementById("ag-short-list")?.remove());
    }
  });

  // ── the Chief of Staff's chat: the pending team gates drawn in it (D16) ──

  test("the Chief of Staff's chat: its rows, then each pending gate with item, gate, wait, spend, pitch and presets", async () => {
    await hero().click();
    await expect(main().locator(".aos-ag-chattitle")).toHaveText("Nimbus");
    await expect(main().locator(".aos-ag-chathead .aos-ag-tag")).toHaveText("CHIEF OF STAFF");
    await expect(log().locator("[data-item]")).toHaveCount(6);
    expect(await log().locator("[data-item]").evaluateAll((els) => els.map((e) => e.getAttribute("data-item")))).toEqual(["user", "ask", "answer", "text", "gate", "gate"]);
    await expect(log().locator(".aos-ag-handoff.is-ask .aos-ag-pill")).toHaveText("Asked assistant");
    await expect(log().locator(".aos-ag-gate .aos-at-gate")).toHaveCount(2);
    const g = gate("harbor-01");
    await expect(g.locator(".aos-at-teamtag")).toHaveText("Example");
    await expect(g.locator(".aos-at-itemtitle")).toHaveText("Tide table parser");
    await expect(g.locator(".aos-at-gatename")).toHaveText("Discuss gate");
    await expect(g.locator(".aos-at-gatemeta")).toContainText(/waiting \d+[mhd]/);
    await expect(g.locator(".aos-at-gatemeta")).toContainText("$6 spent of $10");
    await expect(g.locator(".aos-at-pitch .aos-at-from")).toHaveText("Lead");
    await expect(g.locator(".aos-at-pitchtext")).toContainText("Discuss gate open on harbor-01: scope is the tide parser; I propose $10.");
    await expect(g.locator(".aos-at-preset")).toHaveText(["$5", "$10 proposed", "$20"]);
    await expect(g.locator(".aos-at-preset", { hasText: "$5" })).toBeDisabled();
    await expect(g.locator(".aos-at-approve")).toHaveText("Approve · $10");
    await expect(g.locator(".aos-at-gateacts button", { hasText: "Redirect" })).toHaveText("Redirect ❯_");
    await expect(gate("survey-01").locator(".aos-at-teamtag")).toHaveText("Survey");
    await expect(gate("survey-01").locator(".aos-at-approve")).toHaveText("Approve · $5");
  });

  test("a preset or − / + changes the Approve amount, writing nothing; Approve asks first and Cancel writes nothing", async () => {
    const h = app();
    await hero().click();
    const writes = await guardWrites(h);
    await gate("harbor-01").locator(".aos-at-preset", { hasText: "$20" }).click();
    await expect(gate("harbor-01").locator(".aos-at-approve")).toHaveText("Approve · $20");
    await gate("harbor-01").locator(".aos-at-step", { hasText: "−" }).click();
    await expect(gate("harbor-01").locator(".aos-at-approve")).toHaveText("Approve · $15");
    await gate("harbor-01").locator(".aos-at-preset", { hasText: "$10 proposed" }).click();
    await expect(gate("harbor-01").locator(".aos-at-approve")).toHaveText("Approve · $10");
    await gate("harbor-01").locator(".aos-at-approve").click();
    const modal = h.win.locator(".modal");
    await expect(modal.locator(".modal-content h3")).toHaveText("Approve the Discuss gate on harbor-01?");
    await modal.locator("button", { hasText: "Cancel" }).click();
    await expect(h.win.locator(".modal")).toHaveCount(0);
    expect(await guardWrites(h)).toEqual(writes);
    expect((await h.guard()).filter((e) => e.kind === "spawn" && / gate /.test(e.what))).toEqual([]);
  });

  test("with the Agent Teams surface off, an approve from the chat is refused: the card says why, nothing is written", async () => {
    const h = app();
    await hero().click();
    const dir = FX.v("persona/teams/example");
    const files = () => ["board.jsonl", "channel.jsonl", "TEAM.md"].map((f) => fs.readFileSync(`${dir}/${f}`, "utf8"));
    const before = files();
    await gate("harbor-01").locator(".aos-at-approve").click();
    await h.win.locator(".modal button.mod-cta", { hasText: "Approve" }).click();
    await expect(gate("harbor-01").locator(".aos-at-error")).toContainText("refused; no write surface that allows it is on");
    await expect(rail(h.win, "agent-teams")).toHaveClass(/is-active/);
    await expect.poll(async () => (await h.guard()).filter((e) => e.kind === "spawn" && / gate /.test(e.what)).map((e) => e.what))
      .toEqual([expect.stringMatching(/\/team\.js gate approve example harbor-01 --expect .* --usd 10$/)]);
    expect(files()).toEqual(before);
    await h.win.evaluate(() => { (window as unknown as { aosHost: { guard: { log: unknown[] } } }).aosHost.guard.log.length = 0; });
  });

  test("Redirect ❯_ in the chat opens the lead in Code", async () => {
    const { win } = app();
    await hero().click();
    await gate("harbor-01").locator(".aos-at-gateacts button", { hasText: "Redirect" }).click();
    await expect(rail(win, "term")).toHaveClass(/is-active/);
    await expect.poll(() => terminalText(win), { timeout: 10_000 }).toContain("[fixture claude stub] --agent team-lead");
    expect((await terminalText(win)).replace(/\s+/g, " ")).toContain("gate redirect");
  });

  test("an Asked pill opens the other agent's chat scrolled to the exchange, and the answer pill comes back", async () => {
    await hero().click();
    await log().locator(".aos-ag-handoff.is-ask .aos-ag-pill").click();
    await expect(main()).toHaveAttribute("data-key", "assistant");
    const at = log().locator(".aos-ag-handoff.is-focus");
    await expect(at).toHaveAttribute("data-ref", "h_e2e1");
    await expect(at.locator(".aos-ag-pill")).toHaveText("Nimbus asked");
    // Scrolled to it, not to the chat's end: the exchange is in view, the last reply is not.
    await expect(at).toBeInViewport();
    await expect(log().locator("[data-row='r_a30t']")).not.toBeInViewport();
    await at.locator(".aos-ag-pill").click();
    await expect(main()).toHaveAttribute("data-key", "persona");
    await expect(log().locator(".aos-ag-handoff.is-focus").first()).toHaveAttribute("data-ref", "h_e2e1");
  });

  // ── the side panel (D3, D15, D16) ──

  test("the panel: the Chief of Staff's sections; Hide panel folds it away for every agent until it is shown again", async () => {
    await hero().click();
    await expect(panel()).toHaveAttribute("aria-label", "Nimbus: settings, work and pages");
    expect(await panel().locator(".aos-ag-psec").evaluateAll((els) => els.map((e) => e.getAttribute("data-sec")))).toEqual(["settings", "workdirs", "routines", "memory", "computer", "work"]);
    await expect(panel().locator("[data-sec='settings'] .aos-ag-pnote")).toContainText("The Chief of Staff has no agent file");
    await expect(panel().locator("[data-sec='memory'] button.aos-ag-openmem")).toHaveText("Open STATE.md");
    await panel().locator("button.aos-ag-paneltoggle").click();
    await expect(panel()).toHaveClass(/is-folded/);
    await expect(panel().locator(".aos-ag-psec")).toHaveCount(0);
    await expect(panel().locator("button.aos-ag-paneltoggle")).toHaveText("Panel");
    await expect(panel().locator("button.aos-ag-paneltoggle")).toBeFocused();
    await show("assistant");
    await expect(panel()).toHaveClass(/is-folded/);
    await panel().locator("button.aos-ag-paneltoggle").click();
    await expect(panel()).not.toHaveClass(/is-folded/);
    await expect(panel().locator("[data-sec='settings'] .aos-aw-hostpill[data-host='claude']")).toHaveClass(/is-on/);
    await expect(panel().locator("[data-sec='workdirs'] .aos-ag-pempty")).toHaveText("None yet: it writes only its chat folder.");
  });

  test("a lead's panel holds its team: its line, NOW, Pause, Add a member, its items with their detail, its channel", async () => {
    await show("team-lead");
    const team = panel().locator(".aos-ag-psec[data-sec='team']");
    await expect(team.locator(".aos-ag-pshead")).toHaveText("Team · Example");
    await expect(team.locator(".aos-ag-teamline")).toHaveText(/^lead Lead · 3 members · 4 open · \$[\d.]+ this week$/);
    await expect(team.locator(".aos-ag-runstate")).toContainText("Running: its seats can be dispatched");
    await expect(team.locator("button.aos-ag-pauseteam")).toHaveText("Pause");
    const now = team.locator(".aos-aw-now");
    await expect(now.locator(".aos-aw-whoname")).toHaveText(["Reviewer"]);
    await expect(now.locator(".aos-aw-whoitem")).toHaveText(["harbor-03"]);
    await expect(now.locator(".aos-aw-nowrest")).toHaveText("2 idle");
    const offered = await team.locator(".aos-ag-addmember select option").allTextContents();
    expect(offered[0]).toBe("pick one of your agents");
    for (const a of ["assistant", "field-researcher", "survey-lead"]) expect(offered.some((o) => o.startsWith(a)), a).toBe(true);
    for (const a of ["team-lead", "team-builder", "team-reviewer"]) expect(offered.some((o) => o.startsWith(a)), a).toBe(false);
    // Items: what needs you first; a row opens the item's detail.
    const items = panel().locator(".aos-ag-psec[data-sec='items']");
    await expect(items.locator(".aos-aw-item .aos-aw-itemid")).toHaveText(["harbor-01", "harbor-03", "harbor-02", "harbor-04"]);
    await items.locator(".aos-aw-item", { hasText: "harbor-02" }).click();
    await expect(items.locator(".aos-at-detail .aos-at-detailtitle")).toHaveText("Chart tile cache");
    await expect(items.locator(".aos-at-detail .aos-at-facts dd").first()).toHaveText("execute · working");
    await items.locator(".aos-at-detail .aos-at-close").click();
    await expect(items.locator(".aos-at-detail")).toHaveCount(0);
    // Channel: the posts with @mentions, item chips, the box addressed to the lead.
    const ch = panel().locator(".aos-ag-psec[data-sec='channel']");
    await expect(ch.locator(".aos-at-channel .aos-at-post")).toHaveCount(4);
    await expect(ch.locator(".aos-at-channel .aos-at-mention.is-known").first()).toHaveText("@builder");
    await expect(ch.locator("textarea.aos-at-msg")).toHaveAttribute("placeholder", "Message @lead. Enter sends, Shift+Enter adds a line.");
  });

  test("a gate card's item link in the Chief of Staff's chat opens its lead's panel with that item's detail", async () => {
    await hero().click();
    await gate("survey-01").locator(".aos-at-itemid").click();
    await expect(main()).toHaveAttribute("data-key", "survey-lead");
    const items = panel().locator(".aos-ag-psec[data-sec='items']");
    await expect(items.locator(".aos-at-detail .aos-at-detailtitle")).toHaveText("Pick survey sites");
    await items.locator(".aos-at-detail .aos-at-close").click();
  });

  test("an agent's panel: host pills, ❯_ per enabled host, its seat with pickers, HOSTS, its runs; ❯_ claude starts it in Code", async () => {
    const { win } = app();
    await show("team-builder");
    const s = panel().locator(".aos-ag-psec[data-sec='settings']");
    await expect(s.locator(".aos-aw-hostpill")).toHaveText(["claude", "codex"]);
    await expect(s.locator(".aos-aw-hostpill[data-host='codex']")).toHaveClass(/is-absent/);
    await expect(s.locator("button.aos-aw-run")).toHaveText(["❯_ claude"]);
    await expect(s.locator(".aos-aw-seat .aos-aw-seatteam")).toHaveText(["Example"]);
    await expect(s.locator(".aos-aw-seat[data-team='example'] .aos-aw-pick-effort select")).toHaveValue("high");
    await expect(s.locator(".aos-aw-seat[data-team='example'] button")).toHaveText(["Pause seat", "Remove from Example"]);
    await expect(s.locator(".aos-aw-sec[data-sec='hosts'] .aos-aw-hostrow[data-host='claude'] .aos-aw-hostvia")).toHaveText("original");
    await expect(panel().locator(".aos-aw-runtext").first()).toHaveText("Example · harbor-02 · ok · claude · $2.40");
    await expect(panel().locator("input[type='text'], input[type='search'], input:not([type])")).toHaveCount(0);
    // With the Agent Teams surface off (this app writes nothing), a seat pick is refused: the seat says why, and TEAM.md,
    // the board and the channel stay as they were.
    const h = app();
    const dir = FX.v("persona/teams/example");
    const files = () => ["board.jsonl", "channel.jsonl", "TEAM.md"].map((f) => fs.readFileSync(`${dir}/${f}`, "utf8"));
    const before = files();
    const effort = s.locator(".aos-aw-seat[data-team='example'] .aos-aw-pick-effort select");
    await effort.selectOption("low");
    await expect(s.locator(".aos-aw-seat[data-team='example'] .aos-at-error")).toContainText("refused; no write surface that allows it is on");
    await expect.poll(async () => (await h.guard()).filter((e) => e.kind === "spawn" && / set /.test(e.what)).map((e) => e.what))
      .toEqual([expect.stringMatching(/\/team\.js set example builder effort low$/)]);
    expect(files()).toEqual(before);
    await expect(effort).toHaveValue("high");
    await h.win.evaluate(() => { (window as unknown as { aosHost: { guard: { log: unknown[] } } }).aosHost.guard.log.length = 0; });
    // RUNS: Runs → opens the Runs tab.
    await panel().locator("a.aos-aw-runslink").click();
    await expect(rail(win, "runs")).toHaveClass(/is-active/);
    await openTab(win, "agent-teams");
    await expect(main()).toHaveAttribute("data-key", "team-builder");
    await s.locator("button.aos-aw-run").click();
    await expect(rail(win, "term")).toHaveClass(/is-active/);
    await expect.poll(() => terminalText(win), { timeout: 10_000 }).toContain("[fixture claude stub] --agent team-builder");
  });

  // ── the Chief of Staff off (D19, D32) ──

  test("the Chief of Staff off: the hero says so with Turn on and Set up…; its gates wait on their leads; Turn on is refused in this read-only app; Set up… opens aos persona in Code", async () => {
    const h = app();
    const { win } = h;
    const flag = FX.v("persona/DISABLED");
    fs.writeFileSync(flag, `disabled ${new Date().toISOString()}\n`);
    try {
      await expect(hero().locator(".aos-ag-about")).toHaveText("Chief of Staff is off");
      await expect(hero()).toHaveClass(/is-off/);
      await expect(hero().locator(".aos-ag-needs")).toHaveCount(0);
      const acts = list().locator(".aos-ag-heroacts");
      await expect(acts.locator("button")).toHaveText(["Turn on", "Set up…"]);
      // Its chat takes no message; its gates are on their leads' chats and in Needs you (D32).
      await hero().click();
      await expect(main().locator(".aos-ag-composewhy")).toHaveText("The Chief of Staff is off: turn it on to chat with it here; your other agents still chat");
      await expect(log().locator(".aos-ag-gate")).toHaveCount(0);
      await chip("needs").click();
      expect(await list().locator(".aos-ag-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-key")))).toEqual(["team-lead", "survey-lead"]);
      await row("team-lead").click();
      await expect(gate("harbor-01")).toHaveCount(1);
      await chip("all").click();
      // Turn on: refused here, saying how to do it in a terminal; DISABLED stays.
      await acts.locator("button", { hasText: "Turn on" }).click();
      await expect(list().locator(".aos-ag-heroacts .aos-at-error")).toHaveText(NO_PERSONA_ON);
      await expect.poll(async () => (await h.guard()).filter((e) => e.kind === "spawn" && /persona on$/.test(e.what)).length).toBe(1);
      expect(fs.existsSync(flag)).toBe(true);
      // Set up… types the interview into a Code terminal.
      await list().locator(".aos-ag-heroacts button", { hasText: "Set up…" }).click();
      await expect(rail(win, "term")).toHaveClass(/is-active/);
      await expect.poll(() => terminalText(win), { timeout: 10_000 }).toContain("aos persona");
    } finally {
      fs.rmSync(flag, { force: true });
      await h.win.evaluate(() => { (window as unknown as { aosHost: { guard: { log: unknown[] } } }).aosHost.guard.log.length = 0; });
    }
    await openTab(win, "agent-teams");
    await expect(hero().locator(".aos-ag-needs")).toHaveText("Needs you · Example: Tide table parser (discuss gate)");
    await expect(list().locator(".aos-ag-heroacts")).toHaveCount(0);
  });

  // ── + New agent and + New team (D18) ──

  test("+ New agent opens its dialog: the id follows the name, one host on asks no host; Create is refused in this read-only app with the command for a terminal", async () => {
    const h = app();
    const { win } = h;
    await list().locator("button", { hasText: "+ New agent" }).click();
    const dlg = win.locator(".modal.mod-ag-newagent");
    await expect(dlg.locator("h3")).toHaveText("New agent");
    const name = dlg.locator("input.aos-ag-newname");
    await expect(name).toBeFocused();
    await expect(dlg.locator("select")).toHaveCount(0);
    await expect(dlg.locator("button", { hasText: "Create" })).toBeDisabled();
    await name.pressSequentially("Assistant");
    await expect(dlg.locator(".aos-ag-newwhy")).toHaveText("An agent with the id assistant already exists.");
    await name.fill("Penny");
    await expect(dlg.locator(".aos-ag-newid")).toHaveText("id penny · persona/agents/penny/");
    await name.press("Enter");
    await expect(dlg.locator(".aos-ag-newerror")).toHaveText(NO_AGENT_NEW);
    await expect(dlg.locator(".aos-ag-newerror")).not.toContainText("Penny");
    await expect(dlg.locator("button", { hasText: "Create" })).toBeEnabled();
    await expect.poll(async () => (await h.guard()).filter((e) => e.kind === "spawn" && / new /.test(e.what)).map((e) => e.what))
      .toEqual([expect.stringMatching(/\/agent\.js new penny --name Penny$/)]);
    expect(fs.existsSync(path.join(FX.claude, "agents", "penny.md"))).toBe(false);
    await win.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);
    // + New team beside it opens its own dialog.
    await list().locator("button", { hasText: "+ New team" }).click();
    await expect(win.locator(".modal.mod-aw-newteam h3")).toHaveText("New team");
    await win.keyboard.press("Escape");
    await expect(win.locator(".modal")).toHaveCount(0);
    await h.win.evaluate(() => { (window as unknown as { aosHost: { guard: { log: unknown[] } } }).aosHost.guard.log.length = 0; });
  });

  // ── the tab in the real app (Task 12's carry): reads, redraws ──

  test("a hidden Agents tab reads nothing; shown, one thread write is one tail read and one redraw", async () => {
    const { win } = app();
    await show("assistant");
    // Count what the tab and the view's chat store do: the tab's reads, redraws and live asks, the store's tail reads. The
    // originals are kept on the page and put back at the end.
    await win.evaluate(() => {
      type Tab = { refresh(): Promise<void>; render(): void; fetchLive(): Promise<void>; schedule(ms?: number): void };
      const view = (window as unknown as { aosHost: { app: { workspace: { getLeavesOfType(t: string): Array<{ view: { getTab(id: string): Tab; agentChats: { read(p?: unknown): void } } }> } } } })
        .aosHost.app.workspace.getLeavesOfType("agentic-os-workbench")[0].view;
      const tab = view.getTab("agent-teams");
      const n = { refresh: 0, render: 0, live: 0, reads: 0 };
      const undo: Array<() => void> = [];
      (window as unknown as { __agN: typeof n; __agUndo: typeof undo }).__agN = n;
      (window as unknown as { __agUndo: typeof undo }).__agUndo = undo;
      // The tab's own work counts only while it is shown (hidden, the redraw and the live ask return at once); the
      // store's tail reads always count, so a full read by a hidden tab shows there.
      const shown = () => (view as unknown as { isTabActive(id: string): boolean }).isTabActive("agent-teams");
      const wrap = <T extends object>(o: T, k: keyof T & string, c: keyof typeof n, always = false) => {
        const own = Object.prototype.hasOwnProperty.call(o, k);
        const was = (o as Record<string, unknown>)[k];
        const f = (was as (...a: unknown[]) => unknown).bind(o);
        (o as Record<string, unknown>)[k] = (...a: unknown[]) => { if (always || shown()) n[c]++; return f(...a); };
        undo.push(() => { if (own) (o as Record<string, unknown>)[k] = was; else delete (o as Record<string, unknown>)[k]; });
      };
      wrap(tab, "refresh", "refresh");
      wrap(tab, "render", "render");
      wrap(tab, "fetchLive", "live");
      wrap(view.agentChats, "read", "reads", true);
    });
    const counts = () => win.evaluate(() => ({ ...(window as unknown as { __agN: Record<string, number> }).__agN }));
    const zero = () => win.evaluate(() => { const n = (window as unknown as { __agN: Record<string, number> }).__agN; for (const k of Object.keys(n)) n[k] = 0; });
    const append = (text: string) => fs.appendFileSync(thread("assistant"), `${JSON.stringify({ schema: 1, id: `r_x${Date.now()}`, ts: new Date().toISOString(), kind: "text", from: "assistant", text })}\n`);
    /** Runs one of the tab's own steps in the page: a read asked of it, its clock stopped, or mounted again. */
    const onTab = (step: "refresh" | "schedule" | "stop-clock" | "mount") => win.evaluate(async (what) => {
      type TabHandle = { refresh(): Promise<void>; schedule(ms?: number): void; tick: number | null; host: HTMLElement; mount(h: HTMLElement): void };
      const tab = (window as unknown as { aosHost: { app: { workspace: { getLeavesOfType(t: string): Array<{ view: { getTab(id: string): TabHandle } }> } } } })
        .aosHost.app.workspace.getLeavesOfType("agentic-os-workbench")[0].view.getTab("agent-teams");
      if (what === "refresh") await tab.refresh();
      else if (what === "schedule") tab.schedule(0);
      else if (what === "stop-clock") { if (tab.tick !== null) { window.clearInterval(tab.tick); tab.tick = null; } }
      else tab.mount(tab.host);
    }, step);
    try {
      // Hidden: a write reaches the rail's badge (the view's one tail read), and the tab reads and draws nothing; a read
      // asked of it while hidden (as a sweep or a sync that ends late asks) reads nothing either.
      await openTab(win, "todo");
      await win.waitForTimeout(1_500);
      await zero();
      append("Written while you were on To-Do.");
      await expect.poll(async () => (await counts()).reads, { timeout: 5_000 }).toBe(1);
      await onTab("refresh");
      await onTab("schedule");
      await win.waitForTimeout(1_500);
      expect(await counts()).toEqual({ refresh: 0, render: 0, live: 0, reads: 1 });

      // Shown, settled, the tab's 30 s clock stopped for the measurement: one write is one tail read and one redraw (the
      // live ask that follows changes nothing shown).
      await openTab(win, "agent-teams");
      await expect(log().locator(".aos-ag-msg").last()).toHaveText(/Written while you were on To-Do\./);
      await onTab("stop-clock");
      await win.waitForTimeout(4_000);
      await zero();
      append("Written while you watch.");
      await expect(log().locator(".aos-ag-msg").last()).toHaveText(/Written while you watch\./);
      await win.waitForTimeout(4_000);
      expect(await counts()).toEqual({ refresh: 0, render: 1, live: 1, reads: 1 });
    } finally {
      // The tab's clock back (mount starts it when it is not running), and every wrapped method as it was.
      await onTab("mount");
      await win.evaluate(() => { for (const u of (window as unknown as { __agUndo: Array<() => void> }).__agUndo.splice(0)) u(); });
    }
  });

  // Last in this block: it adds a gate to the board the tests above count.
  test("a gate put on the board by the lead shows on the rail within a second, with another tab active, and in the Chief of Staff's chat", async () => {
    const { win } = app();
    await openTab(win, "memory");
    const put = spawnSync(process.execPath, [FX.v("brain/scripts/team.js"), "put", "example", "--from", "lead", JSON.stringify({ id: "harbor-05", title: "Tile legend", stage: "ship", status: "gate", owner: "lead", gate: { name: "ship", state: "pending" } })],
      { env: appEnv(), encoding: "utf8" });
    expect(put.status, put.stderr).toBe(0);
    await expect(badge(win, "agent-teams")).toHaveText("3", { timeout: 2000 });
    await openTab(win, "agent-teams");
    await hero().click();
    await expect(log().locator(".aos-ag-gate .aos-at-gate")).toHaveCount(3);
    await expect(gate("harbor-05").locator(".aos-at-gatename")).toHaveText("Ship gate");
  });
});

test.describe("Agents: group chats, read-only", () => {
  const app = useApp({ prepare: groupsFixture });
  const { list, row, main, log, panel } = agentsUi(app);
  test.beforeEach(async () => { await openTab(app().win, "agent-teams"); });

  test("GROUPS lists the group with its faces and last line; its chat names each speaker, folds the answer, draws the no-lead notice; @ completes members by key and mouse; Enter sends send --group, refused here", async () => {
    const h = app();
    const crew = row("group:crew");
    // aos agent list --json lists it (its name, members, who runs in it); its chat's tail gives the last line.
    await expect(crew.locator(".aos-ag-name")).toHaveText("The crew", { timeout: 15_000 });
    await expect(list().locator(".aos-ag-sec")).toHaveText(["AGENTS", "GROUPS"]);
    await expect(crew.locator(".aos-ag-stack .aos-ag-avatar")).toHaveText(["★", "A"]);
    await expect(crew.locator(".aos-ag-last")).toHaveText("Nimbus: Both invoices are due Friday.");
    await expect(crew).toHaveAttribute("role", "treeitem");
    await crew.click();
    await expect(main()).toHaveAttribute("data-key", "group:crew");
    await expect(main().locator(".aos-ag-chattitle")).toHaveText("The crew");
    await expect(main().locator(".aos-ag-chathead .aos-ag-tag")).toHaveText("GROUP");
    await expect(main().locator(".aos-ag-chatabout")).toHaveText("Led by Nimbus · assistant");
    // Each row names its speaker beside its avatar; the lead's handoff says who asked whom; the answer is folded.
    await expect(log().locator(".aos-ag-msg .aos-ag-who")).toHaveText(["You", "assistant", "Nimbus"]);
    await expect(log().locator(".aos-ag-msg.is-agent").first().locator(".aos-ag-avatar")).toHaveText("A");
    await expect(log().locator(".aos-ag-handoff.is-ask .aos-ag-who")).toHaveText("Nimbus asked assistant");
    const answer = log().locator(".aos-ag-answer");
    await expect(answer.locator(".aos-ag-answerwho")).toHaveText("assistant answered Nimbus · ok");
    await expect(answer.locator(".aos-ag-msgtext")).toHaveCount(0);
    await answer.locator("button.aos-ag-answerfold").click();
    await expect(log().locator(".aos-ag-answer .aos-ag-msgtext")).toHaveText("Two invoices, both due Friday.");
    await expect(log().locator(".aos-ag-notice[data-status='no-lead']")).toHaveText(/^No lead took this message/);
    await expect(log().locator(".aos-ag-runend")).toHaveCount(0);
    // The composer: @ opens the members and @everyone; ↓ walks, Enter puts one in; a press on one puts it in too.
    const box = main().locator("textarea.aos-ag-msgbox");
    await box.click();
    await box.pressSequentially("Thanks @");
    const opts = main().locator(".aos-ag-mentions .aos-ag-mention");
    await expect(opts).toHaveCount(2);
    expect(await opts.evaluateAll((els) => els.map((e) => e.getAttribute("data-id")))).toEqual(["assistant", "everyone"]);
    await expect(main().locator(".aos-ag-mentions")).toHaveAttribute("role", "listbox");
    await box.press("ArrowDown");
    await expect(box).toHaveAttribute("aria-activedescendant", (await opts.nth(1).getAttribute("id"))!);
    await box.press("Enter");
    await expect(box).toHaveValue("Thanks @everyone ");
    await expect(main().locator(".aos-ag-mentions")).toBeHidden();
    await box.pressSequentially("and @a");
    await opts.first().click();
    await expect(box).toHaveValue("Thanks @everyone and @assistant ");
    await expect(box).toBeFocused();
    // Enter sends the group's own form; this app writes nothing, so the refusal shows and nothing is written.
    await box.press("Enter");
    // T8: the refusal is one line naming the command for a terminal, as the tab built it.
    await expect(main().locator(".aos-ag-compose .aos-at-error")).toHaveText("Agent chat is off in this app. In a terminal: aos agent send --group crew --from user -- 'Thanks @everyone and @assistant'");
    await expect.poll(async () => (await h.guard()).filter((e) => e.kind === "spawn" && / send /.test(e.what)).map((e) => e.what))
      .toEqual([expect.stringMatching(/\/agent\.js send --group crew --from user -- Thanks @everyone and @assistant$/)]);
    expect(groupRows("crew").length).toBe(6);
    await h.win.evaluate(() => { (window as unknown as { aosHost: { guard: { log: unknown[] } } }).aosHost.guard.log.length = 0; });
  });

  test("the group panel: the Chief of Staff LEAD and never removable, assistant with Remove, Add's picker of your other agents, how it routes, assistant's routine; Hide panel folds it", async () => {
    const { win } = app();
    await row("group:crew").click();
    await expect(panel()).toHaveAttribute("aria-label", "The crew: members, routing and routines");
    expect(await panel().locator(".aos-ag-psec").evaluateAll((els) => els.map((e) => e.getAttribute("data-sec")))).toEqual(["members", "routing", "routines"]);
    const members = panel().locator("[data-sec='members'] .aos-ag-member");
    expect(await members.evaluateAll((els) => els.map((e) => e.getAttribute("data-member")))).toEqual(["persona", "assistant"]);
    await expect(members.first().locator(".aos-ag-memberlead")).toHaveText("LEAD");
    await expect(members.first().locator("button")).toHaveCount(0);
    await expect(members.nth(1).locator("button")).toHaveText("Remove");
    const offered = await panel().locator(".aos-ag-memberadd select option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    expect(offered[0]).toBe("");
    expect(offered).not.toContain("assistant");
    expect(offered).not.toContain("persona");
    expect(offered).toContain("team-builder");
    await expect(panel().locator("[data-sec='routing'] .aos-ag-ptext")).toContainText("A message naming nobody goes to Nimbus");
    await expect(panel().locator("[data-sec='routines'] .aos-ag-psub")).toHaveText(["assistant"]);
    await expect(panel().locator("[data-sec='routines'] .aos-ag-routinename")).toHaveText("Inbox sweep");
    await expect(panel().locator("input[type='text'], textarea")).toHaveCount(0);
    await panel().locator("[data-sec='routines'] a.aos-ag-routinename").click();
    await expect(rail(win, "routines")).toHaveClass(/is-active/);
    await openTab(win, "agent-teams");
    await expect(main()).toHaveAttribute("data-key", "group:crew");
    await panel().locator("button.aos-ag-paneltoggle").click();
    await expect(panel()).toHaveClass(/is-folded/);
    await panel().locator("button.aos-ag-paneltoggle").click();
    await expect(panel().locator(".aos-ag-psec")).toHaveCount(3);
  });

  test("every avatar a group shows (its row's faces, its speakers, its members) carries its initials at 4.5:1 or more in both themes (D5; C1)", async () => {
    const h = app();
    await row("group:crew").click();
    await expect(panel().locator(".aos-ag-member")).toHaveCount(2);
    const theme = (s: string) => h.app.evaluate((_e, v) => { (globalThis as unknown as { __aosMain: { setTheme(s: string): unknown } }).__aosMain.setTheme(v); }, s);
    try {
      for (const t of ["light", "dark"]) {
        await theme(t);
        await expect(h.win.locator("body")).toHaveClass(new RegExp(`\\btheme-${t}\\b`));
        const ratios = await h.win.evaluate(() => {
          const rgb = (c: string): number[] => c.match(/\d+(\.\d+)?/g)!.map(Number).slice(0, 3);
          const lum = ([r, g, b]: number[]) => [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; })
            .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
          const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
          return Array.from(document.querySelectorAll<HTMLElement>(".aos-ag .aos-ag-stack .aos-ag-avatar, .aos-ag-log .aos-ag-avatar, .aos-ag-panel .aos-ag-member .aos-ag-avatar"))
            .map((el) => { const cs = getComputedStyle(el); return { where: el.parentElement?.className ?? "", r: ratio(rgb(cs.backgroundColor), rgb(cs.color)) }; });
        });
        expect(ratios.length).toBeGreaterThanOrEqual(6);
        for (const x of ratios) expect(x.r, `${t}: ${x.where}`).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      await theme("light");
    }
  });

  test("+ New group opens its dialog: the id follows the name, an agent's id or a group's is refused, members are your agents; Create is refused in this read-only app with the command for a terminal", async () => {
    const h = app();
    const { win } = h;
    await list().locator("button", { hasText: "+ New group" }).click();
    const dlg = win.locator(".modal.mod-ag-newgroup");
    await expect(dlg.locator("h3")).toHaveText("New group");
    const name = dlg.locator("input.aos-ag-newname");
    await expect(name).toBeFocused();
    await name.fill("Crew");
    await expect(dlg.locator(".aos-ag-newwhy")).toHaveText("A group with the id crew already exists.");
    await name.fill("Assistant");
    await expect(dlg.locator(".aos-ag-newwhy")).toHaveText("assistant is an agent's id: a group needs a name no agent has.");
    await name.fill("Field team");
    await expect(dlg.locator(".aos-ag-newid")).toHaveText("id field-team · persona/groups/field-team/");
    await dlg.locator(".aos-ag-newmember", { hasText: "assistant" }).locator("input[type='checkbox']").check();
    await dlg.locator("button", { hasText: "Create" }).click();
    await expect(dlg.locator(".aos-ag-newerror")).toHaveText(NO_GROUP_NEW);
    await expect.poll(async () => (await h.guard()).filter((e) => e.kind === "spawn" && / group /.test(e.what)).map((e) => e.what))
      .toEqual([expect.stringMatching(/\/agent\.js group new field-team --name Field team --members assistant$/)]);
    expect(fs.existsSync(FX.v("persona/groups/field-team"))).toBe(false);
    await win.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);
    await h.win.evaluate(() => { (window as unknown as { aosHost: { guard: { log: unknown[] } } }).aosHost.guard.log.length = 0; });
  });
});

test.describe("Agents: a group link made as the tab first opens (T11)", () => {
  const app = useApp({ prepare: groupsFixture });
  const { main } = agentsUi(app);

  test("a group: link opened before the first aos agent list answer waits for it, then selects that group's chat", async () => {
    // The tab has not been opened yet: the link mounts it, and the groups come only from the list's first answer.
    const opened = await reveal(app().win, { tab: "agent-teams", node: "group:crew" });
    expect(opened).toBe(true);
    await expect(main()).toHaveAttribute("data-key", "group:crew", { timeout: 15_000 });
    await expect(main().locator(".aos-ag-chattitle")).toHaveText("The crew");
    // A link to a group that does not exist falls back to the Chief of Staff once the list has answered.
    await reveal(app().win, { tab: "agent-teams", node: "group:nope" });
    await expect(main()).toHaveAttribute("data-key", "persona", { timeout: 15_000 });
  });
});

test.describe("Agents: the avatars in both themes", () => {
  const app = useApp({ prepare: agentsFixture });
  const theme = (h: AppHandle, s: string) => h.app.evaluate((_e, v) => { (globalThis as unknown as { __aosMain: { setTheme(s: string): unknown } }).__aosMain.setTheme(v); }, s);

  test("every avatar colour carries its initials at 4.5:1 or more, in the light theme and in the dark (agents-chat D5; C1)", async () => {
    const h = app();
    await openTab(h.win, "agent-teams");
    try {
      for (const t of ["light", "dark"]) {
        await theme(h, t);
        await expect(h.win.locator("body")).toHaveClass(new RegExp(`\\btheme-${t}\\b`));
        // Each of the six accents as an avatar would take it (a probe in the list, so the list's rules apply), and every
        // avatar drawn in the list now, each its background against its initials as the page computes them.
        const ratios = await h.win.evaluate(() => {
          const rgb = (c: string): number[] => c.match(/\d+(\.\d+)?/g)!.map(Number).slice(0, 3);
          const lum = ([r, g, b]: number[]) => [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; })
            .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
          const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
          const of = (el: HTMLElement) => { const cs = getComputedStyle(el); return ratio(rgb(cs.backgroundColor), rgb(cs.color)); };
          const list = document.querySelector<HTMLElement>(".aos-ag-list")!;
          const accents = [1, 2, 3, 4, 5, 6].map((i) => {
            const probe = document.createElement("span");
            probe.className = "aos-ag-avatar is-idle";
            probe.dataset.accent = String(i);
            probe.style.setProperty("--aos-ag-colour", `var(--udx-chart-${i})`);
            probe.textContent = "A";
            list.appendChild(probe);
            const r = of(probe);
            probe.remove();
            return r;
          });
          const drawn = Array.from(document.querySelectorAll<HTMLElement>(".aos-ag-list .aos-ag-avatar:not(.is-chief)")).map(of);
          return { accents, drawn };
        });
        for (const [i, r] of ratios.accents.entries()) expect(r, `${t}: --udx-chart-${i + 1}`).toBeGreaterThanOrEqual(4.5);
        expect(ratios.drawn.length).toBeGreaterThan(0);
        for (const r of ratios.drawn) expect(r, t).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      await theme(h, "light");
    }
  });
});

test.describe("a stale agents cache", () => {
  const backdate = (): void => {
    const c = readCache();
    c.scannedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    writeCache(c);
  };
  const app = useApp({ prepare: backdate });
  const syncs = () => app().notices.filter((n) => n === SYNC).length;

  test("a stale agents cache spawns aos agents sync once", async () => {
    const h = app();
    await openTab(h.win, "agent-teams");
    await expect.poll(syncs).toBe(1);
    await openTab(h.win, "pulse");
    await openTab(h.win, "agent-teams");
    await h.win.waitForTimeout(500);
    expect(syncs()).toBe(1);
  });
});

test.describe("both hosts, with the sharing surface off", () => {
  const app = useApp({ prepare: shareBothHosts });
  const { panel, show } = agentsUi(app);

  test("an agent's unshare in its panel is refused: the Notice says why, and the config and the Codex copy stay", async () => {
    const h = app();
    const cfg = fs.readFileSync(FX.v("brain/config.json"), "utf8");
    const copy = path.join(FX.home, ".codex", "agents", "team-reviewer.toml");
    const before = fs.readFileSync(copy, "utf8");
    await openTab(h.win, "agent-teams");
    await show("team-reviewer");
    const hosts = panel().locator(".aos-aw-sec[data-sec='hosts']");
    await expect(hosts.locator(".aos-aw-sharechip")).toHaveText("on both");
    await hosts.locator("button.aos-aw-share", { hasText: /^unshare$/ }).click();
    await expect.poll(async () => (await h.guard()).filter((e) => e.kind === "spawn").map((e) => e.what))
      .toContainEqual(expect.stringMatching(/\/cli\/aos\.js agents exclude team-reviewer$/));
    await expect(h.win.locator(".notice-container")).toContainText("spawn failed: brain/scripts/cli/aos.js");
    await expect(hosts.locator(".aos-aw-sharechip")).toHaveText("on both");
    expect(fs.readFileSync(FX.v("brain/config.json"), "utf8")).toBe(cfg);
    expect(fs.readFileSync(copy, "utf8")).toBe(before);
    await h.win.evaluate(() => { (window as unknown as { aosHost: { guard: { log: unknown[] } } }).aosHost.guard.log.length = 0; });
  });
});

// ── with the Agents chat surface on: messages, cards, New agent, Turn on (§4.7, §4.8) ──

/** The session the stand-in claude reports, and the reply it streams, as headless Claude Code prints them. */
const SESSION = "0199c0de-0000-4000-8000-0000000e2e01";
const REPLY = "Tide tables first, then the harbour chart.";
const stream = (text: string): string => [
  { type: "system", subtype: "init", session_id: SESSION },
  { type: "assistant", session_id: SESSION, message: { content: [{ type: "text", text }] } },
  { type: "result", subtype: "success", is_error: false, session_id: SESSION, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } },
].map((e) => JSON.stringify(e)).join("\n") + "\n";

/** A runtime call in the fixture's environment, as an agent turn's MCP tool makes it (lib/agent-approve.js). */
function approve(js: string): string {
  const lib = FX.v("brain/scripts/lib/agent-approve.js");
  const r = spawnSync(process.execPath, ["-e", `const A = require(${JSON.stringify(lib)}); const vault = ${JSON.stringify(FX.vault)}; Promise.resolve((${js})).then((v) => process.stdout.write(JSON.stringify(v)))`],
    { env: appEnv({ AOS_HEADLESS: undefined }), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`agent-approve: ${r.stderr}`);
  return r.stdout;
}

test.describe("Agents with the Agents chat surface on", () => {
  const app = useApp({
    env: { AOS_APP_WRITE: "agent-chat", AOS_NO_CLAUDE: undefined, AOS_NO_CODEX: undefined },
    prepare: () => { agentsFixture(); installChatStubs(); chatReply({ stdout: stream(REPLY) }); },
  });
  const { list, hero, row, main, log, panel, show } = agentsUi(app);
  test.beforeEach(async () => { await openTab(app().win, "agent-teams"); });
  test.afterEach(async () => {
    // Every change went through the runtime: the tab wrote nothing, and no spawn it made was refused.
    expect(await guardWrites(app())).toEqual([]);
    expect((await app().guard()).filter((e) => e.kind === "spawn")).toEqual([]);
  });

  test("a message runs a turn through the stand-in claude, and its reply lands in the chat; the box keeps the keyboard", async () => {
    await show("assistant");
    const box = main().locator("textarea.aos-ag-msgbox");
    await box.click();
    await box.fill("Which comes first?");
    await box.press("Enter");
    // Sent: the box is empty and still has the keyboard (Task 13's fix), the message is in the chat, then the reply.
    await expect(box).toHaveValue("");
    await expect(box).toBeFocused();
    await expect(log().locator(".aos-ag-msg.is-you").last().locator(".aos-ag-msgtext")).toHaveText("Which comes first?");
    await expect(log().locator(".aos-ag-msg.is-agent").last().locator(".aos-ag-msgtext")).toHaveText(REPLY, { timeout: 20_000 });
    await expect(box).toBeFocused();
    // Final review F11: the reply is spoken once, through the tab's one live region outside what each redraw rebuilds.
    const region = app().win.locator("[data-announce]");
    await expect(region).toHaveCount(1);
    await expect(region).toHaveAttribute("aria-live", "polite");
    await expect(region).toHaveText(`assistant: ${REPLY}`);
    await expect(log()).not.toHaveAttribute("role", "log");
    // The turn ran as the agent, headless, with the approve tool as its prompt tool (D11).
    const call = claudeCalls().find((c) => c.argv.includes("--agent") && c.argv[c.argv.indexOf("--agent") + 1] === "assistant");
    expect(call).toBeTruthy();
    expect(call!.argv).toEqual(expect.arrayContaining(["-p", "--permission-prompt-tool", "mcp__plugin_agenticos_agenticos__approve"]));
    // R1: the message reached the host on its stdin, and no argument carries it
    expect(call!.stdin).toContain("Which comes first?");
    expect(call!.argv.some((a) => a.includes("Which comes first?"))).toBe(false);
    expect(call!.env.AOS_HEADLESS).toBe("1");
    expect(rowsOf("assistant").filter((r) => r.kind === "user").pop()).toMatchObject({ from: "user", text: "Which comes first?" });
    expect(rowsOf("assistant").filter((r) => r.kind === "text").pop()).toMatchObject({ from: "assistant", text: REPLY });
    // The panel says where its conversation now runs.
    await expect(panel().locator(".aos-ag-convo")).toHaveText("Its conversation is a Claude Code session: it never resumes on the other host.");
  });

  test("Open in Code opens a Code terminal running this vault's agent.js attach for the agent (D9, D29)", async () => {
    const { win } = app();
    await show("assistant");
    const open = main().locator("button.aos-ag-opencode");
    await expect(open).toBeEnabled({ timeout: 15_000 });
    await open.click();
    await expect(rail(win, "term")).toHaveClass(/is-active/);
    await expect.poll(async () => (await terminalText(win)).replace(/\s+/g, " "), { timeout: 10_000 }).toContain("'attach' 'assistant'");
    const metas = await win.evaluate(() => (window as unknown as { aosHost: { plugin: { terminalPool: { list(): Array<{ meta: { host: string; origin: string | null } }> } } } })
      .aosHost.plugin.terminalPool.list().map((s) => s.meta));
    expect(metas.some((m) => m.host === "claude" && m.origin === "Agents")).toBe(true);
  });

  test("an approval card the runtime posts is answered with Allow once: the waiting call is allowed, and the card says so", async () => {
    await show("assistant");
    // The approve tool's own call, as a Claude turn makes it (requestApproval waits for the answer only decide writes).
    const lib = FX.v("brain/scripts/lib/agent-approve.js");
    const child: ChildProcess = spawn(process.execPath, ["-e",
      `require(${JSON.stringify(lib)}).requestApproval({ vault: ${JSON.stringify(FX.vault)}, id: "assistant", run: "run_e2e", toolName: "Bash", input: { command: "git status --short" }, from: "user", pollMs: 50 }).then((a) => process.stdout.write(JSON.stringify(a)))`],
      { env: appEnv({ AOS_HEADLESS: undefined }), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (d) => { out += String(d); });
    try {
      const card = log().locator(".aos-ag-card.is-approval.is-open");
      await expect(card.locator(".aos-ag-cardtitle")).toHaveText("assistant wants to use Bash", { timeout: 15_000 });
      await expect(card.locator(".aos-ag-cardbody")).toHaveText("git status --short");
      await expect(card.locator("button")).toHaveText(["Allow once", "Always allow", "Deny"]);
      await expect(card.locator(".aos-ag-cardrule")).toHaveText("Always adds Bash(git status --short) to its allow list");
      // Final review F11: a redraw (here the agents list rewritten, as a sync lands; a row landing or the clock alike)
      // keeps the keyboard on the card's Allow once, by its data-focus key.
      const allow = card.locator("button", { hasText: "Allow once" });
      await allow.focus();
      await expect(allow).toBeFocused();
      const old = await main().elementHandle();
      fs.writeFileSync(FX.v(AGENTS), fs.readFileSync(FX.v(AGENTS)));
      await expect.poll(() => old!.evaluate((e) => e.isConnected)).toBe(false);
      await expect(log().locator(".aos-ag-card.is-approval.is-open button", { hasText: "Allow once" })).toBeFocused();
      // Answered from the keyboard: its button goes, and the keyboard stays on its card, never on the page.
      await app().win.keyboard.press("Enter");
      await expect.poll(() => out, { timeout: 15_000 }).toContain('"behavior":"allow"');
      const answered = log().locator(".aos-ag-card.is-approval").last();
      await expect(answered.locator(".aos-ag-cardout")).toHaveText("Allowed once");
      await expect(answered).toBeFocused();
      // F1: the Allow named the body it showed, and the runtime took it (a mismatch would leave the card open)
      expect(rowsOf("assistant").filter((r) => r.kind === "decision").pop()).toMatchObject({ choice: "allow", by: "user" });
    } finally {
      child.kill();
    }
  });

  test("an approval card more than 200 rows back still waits: drawn at the top under 'Waiting from earlier', counted, and answered with the hash it showed (T5)", async () => {
    await show("assistant");
    const lib = FX.v("brain/scripts/lib/agent-approve.js");
    const child: ChildProcess = spawn(process.execPath, ["-e",
      `require(${JSON.stringify(lib)}).requestApproval({ vault: ${JSON.stringify(FX.vault)}, id: "assistant", run: "run_e2e_old", toolName: "Bash", input: { command: "git status --short" }, from: "user", pollMs: 50 }).then((a) => process.stdout.write(JSON.stringify(a)))`],
      { env: appEnv({ AOS_HEADLESS: undefined }), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (d) => { out += String(d); });
    try {
      await expect(log().locator(".aos-ag-card.is-approval.is-open .aos-ag-cardtitle")).toHaveText("assistant wants to use Bash", { timeout: 15_000 });
      // The chat runs on: 250 more rows push the card out of the 200-row window.
      let more = "";
      for (let i = 0; i < 250; i++) more += `${JSON.stringify({ schema: 1, id: `r_old${i}`, ts: new Date(Date.now() + i).toISOString(), kind: "text", from: "assistant", text: `Later note ${i}.` })}\n`;
      fs.appendFileSync(thread("assistant"), more);
      await expect(log().locator(".aos-ag-msgtext", { hasText: "Later note 249." })).toBeVisible({ timeout: 15_000 });
      await expect(log().locator(".aos-ag-msgtext", { hasText: "Later note 0." })).toHaveCount(0);
      const earlier = log().locator(".aos-ag-earlier");
      await expect(earlier).toHaveText("Waiting from earlier");
      const card = log().locator(".aos-ag-card.is-approval.is-open");
      await expect(card).toHaveCount(1);
      // the first thing in the chat, the label then the card, and the row says it needs you
      await expect(log().locator("[data-item]").first()).toHaveAttribute("data-item", "earlier");
      await expect(row("assistant")).toHaveAttribute("aria-label", /Needs you · assistant wants to use Bash/);
      await expect(card.locator("button")).toHaveText(["Allow once", "Always allow", "Deny"]);
      await card.locator("button", { hasText: "Allow once" }).click();
      // The runtime took the answer (it checks the --expect hash of the body the card showed).
      await expect.poll(() => out, { timeout: 15_000 }).toContain('"behavior":"allow"');
      expect(rowsOf("assistant").filter((r) => r.kind === "decision").pop()).toMatchObject({ choice: "allow", by: "user" });
      await expect(log().locator(".aos-ag-earlier")).toHaveCount(0);
    } finally {
      child.kill();
    }
  });

  test("an instructions card's Allow and a routine card's Create carry the hash the page computed, and the runtime accepts it and writes the result", async () => {
    await show("assistant");
    // An instructions card, as agent_instructions posts one: the runtime holds the text, the row shows it.
    const text = "You are assistant. Keep the reading list in notes/reading.md, one line per item, newest first.";
    approve(`A.requestInstructions({ vault, caller: { id: "assistant", via: "session" }, text: ${JSON.stringify(text)} })`);
    const instr = log().locator(".aos-ag-card.is-instructions.is-open");
    await expect(instr.locator(".aos-ag-cardbody")).toHaveText(text);
    await instr.locator("button", { hasText: "Allow" }).click();
    await expect(log().locator(".aos-ag-card.is-instructions").last().locator(".aos-ag-cardout")).toHaveText(/^Allowed: the instructions are written/, { timeout: 30_000 });
    await expect.poll(() => fs.readFileSync(path.join(FX.claude, "agents", "assistant.md"), "utf8")).toContain(text);
    // A routine card, as routine_propose posts one: Create runs aos routines new with the card's fields (and its sync).
    approve(`A.requestRoutine({ vault, caller: { id: "assistant", via: "session" }, name: "Reading digest", schedule: "0 8 * * 1", prompt: "List the five newest items on the reading list." })`);
    const routine = log().locator(".aos-ag-card.is-routine.is-open");
    await expect(routine.locator(".aos-ag-cardbody")).toContainText("Name: Reading digest");
    await routine.locator("button", { hasText: "Create" }).click();
    await expect(log().locator(".aos-ag-card.is-routine").last().locator(".aos-ag-cardout")).toHaveText(/^Created/, { timeout: 60_000 });
    const file = FX.v("brain/routines/reading-digest.md");
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^agent: assistant$/m);
    expect(rowsOf("assistant").filter((r) => r.kind === "decision").map((r) => r.choice).slice(-2)).toEqual(["allow", "allow"]);
  });

  test("+ New agent: Create runs aos agent new; the new agent's chat opens with its first message sent, and the list shows it once synced", async () => {
    const { win } = app();
    await list().locator("button", { hasText: "+ New agent" }).click();
    const dlg = win.locator(".modal.mod-ag-newagent");
    await dlg.locator("input.aos-ag-newname").fill("Penny");
    await dlg.locator("button", { hasText: "Create" }).click();
    await expect(dlg).toHaveCount(0, { timeout: 15_000 });
    const file = path.join(FX.claude, "agents", "penny.md");
    expect(fs.readFileSync(file, "utf8")).toContain("Penny, an agent you chat with in the Agents tab");
    // Its chat is shown, with its first message (the stub's reply follows: its job, asked for).
    await expect(main()).toHaveAttribute("data-key", "penny", { timeout: 15_000 });
    await expect(log().locator(".aos-ag-msg.is-you").first().locator(".aos-ag-msgtext")).toHaveText(NEW_AGENT_HELLO);
    await expect(main().locator(".aos-ag-composewhy")).toHaveCount(0);
    await expect(log().locator(".aos-ag-msg.is-agent").first()).toBeVisible({ timeout: 20_000 });
    // The background sync lists it by its name.
    await expect.poll(() => readCache().agents.some((a) => a.id === "penny"), { timeout: 30_000 }).toBe(true);
    await expect(row("penny").locator(".aos-ag-name")).toHaveText("Penny");
    await expect(row("penny").locator(".aos-ag-noagent")).toHaveCount(0);
  });

  test("Turn on runs aos persona on: persona/DISABLED goes and the hero is back", async () => {
    const flag = FX.v("persona/DISABLED");
    fs.writeFileSync(flag, `disabled ${new Date().toISOString()}\n`);
    await expect(hero().locator(".aos-ag-about")).toHaveText("Chief of Staff is off");
    await list().locator(".aos-ag-heroacts button", { hasText: "Turn on" }).click();
    await expect.poll(() => fs.existsSync(flag)).toBe(false);
    await expect(hero().locator(".aos-ag-about")).toHaveText("The persistent chief of staff for this vault.");
    await expect(list().locator(".aos-ag-heroacts")).toHaveCount(0);
  });

  test("the panel's working folders: Add runs aos agent set, and the folder shows as set; Remove takes it off", async () => {
    await show("assistant");
    const sec = panel().locator(".aos-ag-psec[data-sec='workdirs']");
    const pick = sec.locator(".aos-ag-workdiradd select");
    await expect(pick).toBeEnabled({ timeout: 15_000 });
    // The picker offers the vault's folders the runtime takes: never its own, an instruction area, code or schedules.
    const offered = await pick.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    expect(offered[0]).toBe("");
    for (const never of ["brain/_index", "brain/scripts", "persona/teams", "persona/agents"]) expect(offered).not.toContain(never);
    const folder = offered[1];
    expect(folder).toBeTruthy();
    await pick.selectOption(folder);
    await sec.locator(".aos-ag-workdiradd button", { hasText: "Add" }).click();
    await expect(sec.locator(".aos-ag-workdirname")).toHaveText([folder], { timeout: 15_000 });
    await sec.locator(".aos-ag-workdir button", { hasText: "Remove" }).click();
    await expect(sec.locator(".aos-ag-pempty")).toHaveText("None yet: it writes only its chat folder.", { timeout: 15_000 });
  });

  // ── group chats (§4.6, D14, D19; rulings H2-H4) ──

  /** The group the first of these tests makes, made by the vault's own aos when a test runs without it (a fresh worker). */
  const ensureCrew = async (): Promise<void> => {
    if (!fs.existsSync(FX.v("persona/groups/the-crew/GROUP.md"))) aos("agent", "group", "new", "the-crew", "--name", "The crew", "--members", "assistant");
    await expect(row("group:the-crew")).toHaveCount(1, { timeout: 15_000 });
    await row("group:the-crew").click();
    await expect(main()).toHaveAttribute("data-key", "group:the-crew");
  };

  test("+ New group makes a group and selects it; a message naming nobody runs the Chief of Staff's turn there; an @mention picked with the keyboard runs that member's turn alone", async () => {
    const { win } = app();
    // The Chief of Staff's turn runs on a host it is signed in to (headless.js resolveChief probes it): the stand-in claude.
    chatAuth(true);
    try {
      const direct = rowsOf("assistant").length;
      await list().locator("button", { hasText: "+ New group" }).click();
      const dlg = win.locator(".modal.mod-ag-newgroup");
      await dlg.locator("input.aos-ag-newname").fill("The crew");
      await dlg.locator(".aos-ag-newmember", { hasText: "assistant" }).locator("input[type='checkbox']").check();
      await dlg.locator("button", { hasText: "Create" }).click();
      await expect(dlg).toHaveCount(0, { timeout: 15_000 });
      expect(fs.readFileSync(FX.v("persona/groups/the-crew/GROUP.md"), "utf8")).toMatch(/^members: \[assistant\]$/m);
      await expect(main()).toHaveAttribute("data-key", "group:the-crew");
      await expect(row("group:the-crew").locator(".aos-ag-name")).toHaveText("The crew");
      // A message naming nobody: the Chief of Staff's turn, its reply in the group under its name.
      const box = main().locator("textarea.aos-ag-msgbox");
      await box.click();
      await box.fill("What is on today?");
      await box.press("Enter");
      await expect(box).toHaveValue("");
      await expect(log().locator(".aos-ag-msg.is-agent").last().locator(".aos-ag-msgtext")).toHaveText(REPLY, { timeout: 20_000 });
      await expect(log().locator(".aos-ag-msg.is-agent").last().locator(".aos-ag-who")).toHaveText("Nimbus");
      expect(groupRows("the-crew").filter((r) => r.kind === "text").map((r) => r.from)).toEqual(["agent:persona"]);
      // An @mention, completed from the list with Tab: assistant's turn alone, in its group session.
      await expect.poll(() => groupRows("the-crew").some((r) => r.kind === "run" && r.phase === "end"), { timeout: 20_000 }).toBe(true);
      const before = claudeCalls().length;
      await box.pressSequentially("@as");
      await expect(main().locator(".aos-ag-mentions .aos-ag-mention")).toHaveCount(1);
      await box.press("Tab");
      await box.pressSequentially("which invoices are due?");
      await expect(box).toHaveValue("@assistant which invoices are due?");
      await box.press("Enter");
      await expect.poll(() => groupRows("the-crew").filter((r) => r.kind === "text").map((r) => r.from), { timeout: 20_000 }).toEqual(["agent:persona", "agent:assistant"]);
      await expect(log().locator(".aos-ag-msg.is-agent").last().locator(".aos-ag-who")).toHaveText("assistant");
      const calls = claudeCalls().slice(before);
      expect(calls.map((c) => (c.argv.includes("--agent") ? c.argv[c.argv.indexOf("--agent") + 1] : "lead"))).toEqual(["assistant"]);
      expect(groupRows("the-crew").filter((r) => r.kind === "user").map((r) => [r.from, r.text])).toEqual([["user", "What is on today?"], ["user", "@assistant which invoices are due?"]]);
      expect(rowsOf("assistant").length, "the member's own chat gets none of the group's rows").toBe(direct);
    } finally {
      chatAuth(null);
    }
  });

  test("a member's approval card in the group is answered with Allow once through the member's id; the panel's Add and Remove change who is in it", async () => {
    await ensureCrew();
    const lib = FX.v("brain/scripts/lib/agent-approve.js");
    const child: ChildProcess = spawn(process.execPath, ["-e",
      `require(${JSON.stringify(lib)}).requestApproval({ vault: ${JSON.stringify(FX.vault)}, id: "assistant", run: "run_g2e", toolName: "Bash", input: { command: "git log --oneline -1" }, from: "user", pollMs: 50 }).then((a) => process.stdout.write(JSON.stringify(a)))`],
      { env: appEnv({ AOS_HEADLESS: undefined, AOS_AGENT_GROUP: "the-crew" }), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (d) => { out += String(d); });
    try {
      const card = log().locator(".aos-ag-card.is-approval.is-open");
      await expect(card.locator(".aos-ag-cardtitle")).toHaveText("assistant wants to use Bash", { timeout: 15_000 });
      await card.locator("button", { hasText: "Allow once" }).click();
      await expect.poll(() => out, { timeout: 15_000 }).toContain('"behavior":"allow"');
      await expect(log().locator(".aos-ag-card.is-approval").last().locator(".aos-ag-cardout")).toHaveText("Allowed once");
      expect(groupRows("the-crew").filter((r) => r.kind === "decision").pop()).toMatchObject({ choice: "allow", by: "user", agent: "assistant" });
    } finally {
      child.kill();
    }
    // Add: one of your other agents joins; Remove: it leaves; the lead stays.
    const sec = panel().locator("[data-sec='members']");
    const pick = sec.locator(".aos-ag-memberadd select");
    const id = (await pick.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)))[1];
    expect(id).toBeTruthy();
    await pick.selectOption(id);
    await sec.locator(".aos-ag-memberadd button", { hasText: "Add" }).click();
    await expect(sec.locator(`.aos-ag-member[data-member='${id}']`)).toHaveCount(1, { timeout: 15_000 });
    expect(fs.readFileSync(FX.v("persona/groups/the-crew/GROUP.md"), "utf8")).toMatch(new RegExp(`^members: \\[assistant, ${id}\\]$`, "m"));
    await sec.locator(`.aos-ag-member[data-member='${id}'] button`, { hasText: "Remove" }).click();
    await expect(sec.locator(`.aos-ag-member[data-member='${id}']`)).toHaveCount(0, { timeout: 15_000 });
    await expect(sec.locator(".aos-ag-member[data-member='persona'] .aos-ag-memberlead")).toHaveText("LEAD");
  });

  test("a member's group turn: its own chat reads Working in the group, never as its own; the group chat's Stop stops it (fix F1, F2)", async () => {
    await ensureCrew();
    // A turn that takes a while, so it can be seen running and stopped.
    chatReply({ stdout: stream(REPLY), delayMs: 30_000 });
    try {
      const box = main().locator("textarea.aos-ag-msgbox");
      await box.click();
      await box.fill("@assistant sort the whole reading list");
      await box.press("Enter");
      const working = main().locator(".aos-ag-working");
      await expect(working.locator(".aos-ag-workingtext")).toHaveText("assistant is working…", { timeout: 15_000 });
      // Its own chat: Working in the group, with a Stop that says so; its list row is not Working.
      await row("assistant").click();
      await expect(main().locator(".aos-ag-working .aos-ag-workingtext")).toHaveText("Working in The crew…", { timeout: 10_000 });
      await expect(main().locator(".aos-ag-working .aos-ag-stop")).toHaveAttribute("title", "Stop assistant's turn in The crew and drop the messages waiting for it");
      await expect(main().locator(".aos-ag-working .aos-ag-queued")).toHaveCount(0);
      await expect(row("assistant").locator(".aos-ag-avatar")).not.toHaveClass(/is-working/);
      // The group chat's Stop: stop assistant, through the page's runner; its turn ends stopped.
      await row("group:the-crew").click();
      await working.locator(".aos-ag-stop").click();
      await expect.poll(() => groupRows("the-crew").filter((r) => r.kind === "run" && r.phase === "end").map((r) => [r.status, String(r.error ?? "").split(" ")[0]]).pop(), { timeout: 15_000 })
        .toEqual(["killed", "stopped"]);
      await expect(main().locator(".aos-ag-working")).toHaveCount(0, { timeout: 15_000 });
      await expect(log().locator(".aos-ag-runend").last()).toHaveText("assistant: Stopped");
    } finally {
      chatReply({ stdout: stream(REPLY) });
    }
  });

  test("with the Chief of Staff off, the group's composer says a message naming nobody gets no answer; one sent gets the no-lead notice and runs no turn (D19)", async () => {
    const flag = FX.v("persona/DISABLED");
    fs.writeFileSync(flag, `disabled ${new Date().toISOString()}\n`);
    try {
      await ensureCrew();
      await expect(main().locator(".aos-ag-composenote")).toHaveText("The Chief of Staff is off: a message naming nobody gets no answer until it is back. @name still reaches a member.");
      const before = claudeCalls().length;
      const box = main().locator("textarea.aos-ag-msgbox");
      await box.click();
      await box.fill("Anyone there?");
      await box.press("Enter");
      await expect(log().locator(".aos-ag-notice[data-status='no-lead']").last()).toHaveText(/^No lead took this message/, { timeout: 15_000 });
      expect(groupRows("the-crew").filter((r) => r.kind === "run" && r.status === "no-lead")).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 1_000));
      expect(claudeCalls().length).toBe(before);
    } finally {
      fs.rmSync(flag, { force: true });
    }
  });
});
