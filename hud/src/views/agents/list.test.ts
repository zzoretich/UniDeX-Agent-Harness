import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { CHAT_WINDOW, PERSONA_ID, INK, ListInput, ListModel, ThreadRow, colourOf, groupInputs, listModel, needsYou, parseGroups, parseLive, parseThread, readPersona } from "../../data/agentThreads";
import { readThread, threadIds } from "../../data/fixtures/threads";
import { readAgents, parseAgents } from "../../data/agents";
import { readTeams, diskAdapter } from "../../data/teams";
import { agentsBadge, touchesBadges } from "../../data/badges";
import { PERSONA_ON_ARGS, PERSONA_SETUP_COMMAND } from "../../data/agentWriter";
import { renderList, withMade, findRow, linkPending, linkTarget, settleWant, cancelPending, AgentsCtx, ListFilter } from "./List";

// The Agents tab's list (spec 2026-11-29-agents-chat D4, D5, D17): the Chief of Staff's hero card, the All · Needs you ·
// Working chips, a row per agent with its colour, its ring and its last line, and the keyboard; drawn into a small fake
// of Obsidian's DOM helpers against the fixture vault Task 10's models read. Then the rail: its label, the alias and
// the badge.
const VAULT = path.resolve(__dirname, "../../data/fixtures/agents-vault");
const HUD = path.resolve(__dirname, "../../..");
/** The fixture's clock: assistant's approval card (24 h) is open, the Dev team's discuss gate is pending. */
const NOW = Date.parse("2026-11-27T20:00:00.000Z");

type Opts = { cls?: string; text?: string; attr?: Record<string, string>; href?: string };
type Ev = { key?: string; target?: El };
class El {
  kids: El[] = [];
  cls = new Set<string>();
  attrs = new Map<string, string>();
  own: string;
  disabled = false;
  focused = false;
  props = new Map<string, string>();
  style = { setProperty: (k: string, v: string) => { this.props.set(k, v); } };
  onkeydown: ((e: unknown) => void) | null = null;
  private on = new Map<string, ((e: unknown) => void)[]>();
  constructor(public tag: string, o: Opts = {}) {
    for (const c of (o.cls ?? "").split(/\s+/).filter(Boolean)) this.cls.add(c);
    for (const [k, v] of Object.entries(o.attr ?? {})) this.attrs.set(k, v);
    this.own = o.text ?? "";
  }
  createEl(tag: string, o?: Opts): El { const e = new El(tag, o); this.kids.push(e); return e; }
  createDiv(o?: Opts): El { return this.createEl("div", o); }
  createSpan(o?: Opts): El { return this.createEl("span", o); }
  setAttr(k: string, v: string): void { this.attrs.set(k, v); }
  addClass(c: string): void { this.cls.add(c); }
  empty(): void { this.kids = []; }
  setText(s: string): void { this.own = s; this.kids = []; }
  focus(): void { this.focused = true; }
  addEventListener(ev: string, fn: (e: unknown) => void): void { this.on.set(ev, [...(this.on.get(ev) ?? []), fn]); }
  get text(): string { return this.own + this.kids.map((k) => k.text).join(""); }
  all(): El[] { return [this, ...this.kids.flatMap((k) => k.all())]; }
  find(cls: string): El[] { return this.all().filter((e) => e.cls.has(cls)); }
  one(cls: string): El { const e = this.find(cls)[0]; assert.ok(e, `no .${cls}`); return e; }
  fire(ev: string, e: Ev = {}): void {
    const evt = { preventDefault() {}, stopPropagation() {}, target: this, ...e };
    for (const fn of this.on.get(ev) ?? []) fn(evt);
    if (ev === "keydown") this.onkeydown?.(evt);
  }
}
const html = (e: El) => e as unknown as HTMLElement;

async function input(over: Partial<ListInput> = {}): Promise<ListInput> {
  return {
    agents: readAgents(VAULT), teams: await readTeams(diskAdapter(VAULT)),
    threads: new Map(threadIds(VAULT).map((id) => [id, readThread(VAULT, id, { last: CHAT_WINDOW }).rows])),
    live: new Map(), persona: readPersona(VAULT), now: NOW, ...over,
  };
}

/** The ctx the tab hands renderList, recording what the list asks of it. */
function harness(model: ListModel, o: { selected?: string | null; filter?: ListFilter; open?: string[] } = {}) {
  const selects: string[] = [];
  const filters: ListFilter[] = [];
  const toggles: string[] = [];
  const ctx: AgentsCtx = {
    model, selected: o.selected ?? null, filter: o.filter ?? "all", open: new Set(o.open ?? []), now: new Date(NOW),
    select: (k) => { selects.push(k); }, setFilter: (f) => { filters.push(f); }, toggle: (k) => { toggles.push(k); },
  };
  return { ctx, selects, filters, toggles };
}
function draw(ctx: AgentsCtx): El {
  const nav = new El("nav");
  renderList(html(nav), ctx);
  return nav;
}
/** The rows shown (agents, seats, groups, plugins), by key. */
const rowKeys = (nav: El) => nav.find("aos-ag-row").map((r) => r.attrs.get("data-key"));

test("the hero card shows the name, CHIEF OF STAFF, the one line and Needs you · <what>", async () => {
  const m = listModel(await input());
  const nav = draw(harness(m).ctx);
  const hero = nav.one("aos-ag-hero");
  assert.equal(hero.attrs.get("data-key"), PERSONA_ID);
  assert.equal(hero.one("aos-ag-name").text, "Chief");
  assert.equal(hero.one("aos-ag-tag").text, "CHIEF OF STAFF");
  assert.equal(hero.one("aos-ag-about").text, "The chief of staff of this fixture vault.", "the lead of IDENTITY.md, addressed to the user");
  assert.equal(hero.one("aos-ag-needs").text, "Needs you · Dev: Landing page (discuss gate)");
  // D5: the Chief of Staff is ink with a star; its ring is the status light (violet: it needs you).
  const av = hero.one("aos-ag-avatar");
  assert.equal(av.props.get("--aos-ag-colour"), INK);
  assert.equal(av.text, "★");
  assert.ok(av.cls.has("is-chief") && av.cls.has("is-needs"));
  assert.equal(hero.attrs.get("aria-label"), "Chief, Chief of Staff, needs you: Dev: Landing page (discuss gate)");
  // Nothing waits: no Needs you line, its last line instead.
  const quiet = draw(harness(listModel(await input({ teams: [] }))).ctx).one("aos-ag-hero");
  assert.equal(quiet.find("aos-ag-needs").length, 0);
  assert.equal(quiet.one("aos-ag-last").text, "Two things: the dev team's discuss gate, and the weekly brief, which the researcher wrote.");
  assert.ok(quiet.one("aos-ag-avatar").cls.has("is-idle"));
  // Persona off (D19, D32): the card stays on top and says so; its gates are drawn on their leads.
  const off = draw(harness(listModel(await input({ persona: { setUp: true, disabled: true, name: "Chief", about: "The chief of staff of this fixture vault." } }))).ctx);
  assert.ok(off.one("aos-ag-hero").cls.has("is-off"));
  assert.equal(off.one("aos-ag-hero").one("aos-ag-about").text, "Chief of Staff is off");
  assert.equal(off.one("aos-ag-hero").find("aos-ag-needs").length, 0);
  // Selected: the card says so; a click selects it.
  const h = harness(m, { selected: PERSONA_ID });
  const sel = draw(h.ctx).one("aos-ag-hero");
  assert.equal(sel.attrs.get("role"), "button");
  assert.equal(sel.attrs.get("aria-current"), "true");
  assert.ok(sel.cls.has("is-selected"));
  sel.fire("click");
  assert.deepEqual(h.selects, [PERSONA_ID]);
});

test("persona off: the hero reads Chief of Staff is off with Turn on (aos persona on) and Set up…", async () => {
  // What the buttons run: Turn on is `aos persona on` (the agent-chat surface admits it); Set up… types `aos persona`, the
  // interview, into a Code terminal.
  assert.deepEqual(PERSONA_ON_ARGS, ["persona", "on"]);
  assert.equal(PERSONA_SETUP_COMMAND, "aos persona");
  const turns: string[] = [];
  const persona = (o: { busy?: boolean; error?: string | null } = {}) => ({
    busy: o.busy ?? false, error: o.error ?? null, on: () => { turns.push("on"); }, setUp: () => { turns.push("setUp"); },
  });
  const offModel = async (setUp: boolean) => listModel(await input({ persona: { setUp, disabled: true, name: "Chief", about: "The chief of staff of this fixture vault." } }));
  // Off (persona/DISABLED), set up: the card says so, and beside it Turn on and Set up…, outside the card's own button.
  const h = harness(await offModel(true));
  const nav = draw({ ...h.ctx, persona: persona() });
  const hero = nav.one("aos-ag-hero");
  assert.equal(hero.one("aos-ag-about").text, "Chief of Staff is off");
  assert.equal(hero.attrs.get("aria-label"), "Chief, Chief of Staff, off");
  assert.equal(hero.find("aos-ag-btn").length, 0, "no button inside the card's role=button");
  const acts = nav.one("aos-ag-heroacts");
  assert.equal(acts.attrs.get("role"), "group");
  assert.deepEqual(acts.find("aos-ag-btn").map((b) => b.text), ["Turn on", "Set up…"]);
  const [on, setUp] = acts.find("aos-ag-btn");
  assert.match(on.attrs.get("title") ?? "", /aos persona on/);
  assert.match(setUp.attrs.get("title") ?? "", /aos persona/);
  on.fire("click");
  setUp.fire("click");
  assert.deepEqual(turns, ["on", "setUp"]);
  assert.deepEqual(h.selects, [], "a button beside the card selects nothing");
  // While Turn on runs it says so and takes no second click; a refusal shows under the buttons.
  const busy = draw({ ...h.ctx, persona: persona({ busy: true, error: "Turning the Chief of Staff on is off in this app. In a terminal, run aos persona on." }) }).one("aos-ag-heroacts");
  const [b] = busy.find("aos-ag-btn");
  assert.equal(b.text, "Turning on…");
  assert.equal(b.disabled, true);
  assert.equal(busy.one("aos-at-error").text, "Turning the Chief of Staff on is off in this app. In a terminal, run aos persona on.");
  // Never set up: nothing to turn on, so Set up… alone.
  const fresh = draw({ ...harness(await offModel(false)).ctx, persona: persona() });
  assert.deepEqual(fresh.one("aos-ag-heroacts").find("aos-ag-btn").map((x) => x.text), ["Set up…"]);
  // On: no such buttons.
  assert.equal(draw({ ...harness(listModel(await input())).ctx, persona: persona() }).find("aos-ag-heroacts").length, 0);
});

test("+ New agent sits at the list's foot beside + New team, under every chip, and asks the tab for the dialog", async () => {
  const m = listModel(await input());
  let made = 0;
  let teams = 0;
  for (const filter of ["all", "needs", "working"] as const) {
    const h = harness(m, { filter });
    const nav = draw({ ...h.ctx, newAgent: () => { made++; }, newTeam: () => { teams++; } });
    const acts = nav.one("aos-ag-listacts");
    assert.deepEqual(acts.find("aos-ag-btn").map((b) => b.text), ["+ New agent", "+ New team"], filter);
    assert.equal(nav.all().filter((e) => e.attrs.get("role") === "tree").flatMap((t) => t.all()).filter((e) => e.tag === "button").length, 0, "no button inside the tree");
    const add = acts.find("aos-ag-btn")[0];
    assert.equal(add.attrs.get("data-tour"), "agents-new");
    add.fire("click");
  }
  assert.equal(made, 3);
  assert.equal(teams, 0);
  // A tab that offers neither draws no foot.
  assert.equal(draw(harness(m).ctx).find("aos-ag-listacts").length, 0);
});

test("light-theme initials: an avatar names its accent (data-accent), so the theme can give green, amber and cyan dark initials (C1)", async () => {
  const m = listModel(await input());
  const nav = draw(harness(m, { open: ["team:dev"] }).ctx);
  const av = (k: string) => nav.find("aos-ag-row").find((r) => r.attrs.get("data-key") === k)!.one("aos-ag-avatar");
  assert.equal(av("assistant").attrs.get("data-accent"), "3", "green: --udx-chart-3");
  assert.equal(av("dev-lead").attrs.get("data-accent"), "2", "purple: --udx-chart-2");
  // The Chief of Staff's ink takes no accent: its star keeps the inverse colours.
  assert.equal(nav.one("aos-ag-hero").one("aos-ag-avatar").attrs.get("data-accent"), undefined);
  // The stylesheet: dark initials (--udx-inv, dark in the light theme) on accents 3, 4 and 6, in the light theme only.
  const css = fs.readFileSync(path.join(HUD, "styles.css"), "utf8");
  const rule = /body\.theme-light \.aos-ag-avatar\[data-accent="3"\],\s*body\.theme-light \.aos-ag-avatar\[data-accent="4"\],\s*body\.theme-light \.aos-ag-avatar\[data-accent="6"\]\s*\{\s*color: var\(--udx-inv\);\s*\}/;
  assert.match(css, rule);
  assert.doesNotMatch(css, /body\.theme-dark \.aos-ag-avatar\[data-accent/, "the dark theme keeps its initials");
});

test("New agent's agent is listed and never called gone before agents.json lists it (C2, C4)", async () => {
  // Made, with no thread or agents.json row yet: a row in AGENTS by its id, on, with no "no agent" mark.
  const m = listModel(await input());
  withMade(m, new Set(["penny", "gone"]));
  const penny = findRow(m, "penny");
  assert.ok(penny, "listed at once, so it can be selected before its first message is sent");
  assert.equal(penny.noAgent, false);
  assert.equal(penny.name, "penny");
  assert.equal(m.agents.filter((r) => r.id === "penny").length, 1);
  // A thread already there (its first message landed) is kept, and not dim.
  assert.equal(findRow(m, "gone")!.noAgent, false);
  assert.equal(m.agents.filter((r) => r.id === "gone").length, 1);
  // Nothing made: nothing changes.
  const plain = listModel(await input());
  withMade(plain, new Set());
  assert.equal(findRow(plain, "gone")!.noAgent, true);
  assert.equal(findRow(plain, "penny"), null);
});

test("a broken team's fold opens to its reason and Open TEAM.md: a treeitem that opens the file by click and by Enter (C5)", async () => {
  const inp = await input();
  const dev = inp.teams.find((t) => t.id === "dev")!;
  const broken: typeof dev = { ...dev, id: "broken", name: "", lead: "x", members: [], board: [], error: "unsupported TEAM.md line 4: - one", errorFile: "TEAM.md" };
  const m = listModel({ ...inp, teams: [...inp.teams, broken] });
  const opened: string[] = [];
  const h = harness(m);
  const folded = draw({ ...h.ctx, openFile: (p) => { opened.push(p); } });
  const fold = folded.find("aos-ag-fold").find((f) => f.attrs.get("data-key") === "team:broken")!;
  assert.ok(fold.cls.has("is-broken"));
  assert.equal(fold.attrs.get("aria-expanded"), "false", "a broken team folds and opens like any other");
  assert.equal(folded.find("aos-ag-brokenrow").length, 0);
  fold.fire("click");
  assert.deepEqual(h.toggles, ["team:broken"]);
  // Open: one treeitem under it (never a button inside the tree) naming the bad line and Open TEAM.md.
  const nav = draw({ ...harness(m, { open: ["team:broken"] }).ctx, openFile: (p) => { opened.push(p); } });
  const item = nav.one("aos-ag-brokenrow");
  assert.equal(item.attrs.get("role"), "treeitem");
  assert.equal(item.attrs.get("aria-level"), "2");
  assert.equal(item.attrs.get("aria-label"), "TEAM.md: unsupported TEAM.md line 4: - one. Open TEAM.md");
  assert.equal(item.one("aos-ag-brokenwhy").text, "TEAM.md: unsupported TEAM.md line 4: - one");
  assert.equal(item.one("aos-ag-brokenopen").text, "Open TEAM.md");
  assert.equal(nav.one("aos-ag-rows").all().filter((e) => e.tag === "button").length, 0);
  item.fire("click");
  assert.deepEqual(opened, ["persona/teams/broken/TEAM.md"]);
  // The keyboard walks to it, and Enter or Space opens the file too (never selects a chat).
  const sel = harness(m, { open: ["team:broken"] });
  const nav2 = draw({ ...sel.ctx, openFile: (p) => { opened.push(p); } });
  const item2 = nav2.one("aos-ag-brokenrow");
  assert.equal(item2.attrs.get("data-walk"), "1");
  nav2.fire("keydown", { key: "Enter", target: item2 });
  nav2.fire("keydown", { key: " ", target: item2 });
  assert.deepEqual(opened, ["persona/teams/broken/TEAM.md", "persona/teams/broken/TEAM.md", "persona/teams/broken/TEAM.md"]);
  assert.deepEqual(sel.selects, []);
});

test("chips All · Needs you · Working filter the rows", async () => {
  const live = parseLive({ schema: 1, agents: [{ id: "researcher", running: true, run: "run_r2", held: false, queued: 0, workdirs: [], sessionHost: "codex", last: null }] });
  const m = listModel(await input({ live }));
  const h = harness(m);
  const all = draw(h.ctx);
  const chips = all.one("aos-ag-chips");
  assert.equal(chips.attrs.get("role"), "group");
  assert.deepEqual(chips.find("aos-ag-chip").map((c) => c.one("aos-ag-chiplabel").text), ["All", "Needs you", "Working"]);
  assert.deepEqual(chips.find("aos-ag-chip").map((c) => c.attrs.get("aria-pressed")), ["true", "false", "false"]);
  // Needs you counts the agents waiting on you, the hero included (D17).
  assert.equal(chips.find("aos-ag-chip")[1].one("aos-ag-chipcount").text, String(needsYou(m).length));
  // All (D4): AGENTS (the Chief of Staff's team, agents seated nowhere, a thread whose agent is gone), every other team
  // folded under its name, the plugin agents folded; nothing under a fold is drawn until it is opened.
  assert.deepEqual(all.find("aos-ag-sec").map((s) => s.text), ["AGENTS", "GROUPS"]);
  assert.equal(all.one("aos-ag-nogroups").text, "No groups yet: + New group makes one, led by the Chief of Staff.");
  assert.deepEqual(rowKeys(all), ["assistant", "researcher", "gone"]);
  assert.deepEqual(all.find("aos-ag-fold").map((f) => [f.attrs.get("data-key"), f.attrs.get("aria-expanded"), f.one("aos-ag-foldname").text]),
    [["team:dev", "false", "Dev"], ["plugins", "false", "Plugin agents"]]);
  const open = draw(harness(m, { open: ["team:dev", "plugins"] }).ctx);
  assert.deepEqual(rowKeys(open), ["assistant", "researcher", "gone", "dev-lead", "dev-builder", "plugin:kit:planner", "plugin:docs_researcher"]);
  assert.equal(open.find("aos-ag-row").find((r) => r.attrs.get("data-key") === "dev-lead")!.one("aos-ag-lead").text, "lead");
  assert.ok(open.find("aos-ag-row").find((r) => r.attrs.get("data-key") === "plugin:kit:planner")!.cls.has("is-readonly"));
  // A fold's click asks the tab to open it.
  all.find("aos-ag-fold")[0].fire("click");
  assert.deepEqual(h.toggles, ["team:dev"]);
  // A chip's click asks for its filter.
  chips.find("aos-ag-chip")[1].fire("click");
  chips.find("aos-ag-chip")[2].fire("click");
  assert.deepEqual(h.filters, ["needs", "working"]);
  // Needs you: every agent with an open card, oldest first, flat, past the folds; the hero stays the card on top.
  const needs = draw(harness(m, { filter: "needs" }).ctx);
  assert.deepEqual(needs.find("aos-ag-chip").map((c) => c.attrs.get("aria-pressed")), ["false", "true", "false"]);
  assert.deepEqual(rowKeys(needs), ["assistant"]);
  assert.equal(needs.find("aos-ag-fold").length, 0);
  const off = listModel(await input({ persona: { setUp: true, disabled: true, name: "Chief", about: null } }));
  assert.deepEqual(rowKeys(draw(harness(off, { filter: "needs" }).ctx)), ["assistant", "dev-lead"], "with the Chief of Staff off its gates wait on the lead (D32)");
  // Working: the agents whose turn runs now.
  assert.deepEqual(rowKeys(draw(harness(m, { filter: "working" }).ctx)), ["researcher"]);
  // Nothing to show: one dim line.
  const quiet = listModel(await input({ teams: [], threads: new Map() }));
  assert.equal(draw(harness(quiet, { filter: "needs" }).ctx).one("aos-ag-empty").text, "Nothing waits on you.");
  assert.equal(draw(harness(quiet, { filter: "working" }).ctx).one("aos-ag-empty").text, "No agent is working.");
});

test("a row shows the agent's colour, its ring by status and its last line", async () => {
  const live = parseLive({ schema: 1, agents: [{ id: "researcher", running: true, run: "run_r2", held: false, queued: 0, workdirs: [], sessionHost: "codex", last: null }] });
  const m = listModel(await input({ live }));
  const nav = draw(harness(m, { selected: "researcher", open: ["team:dev"] }).ctx);
  const row = (k: string) => nav.find("aos-ag-row").find((r) => r.attrs.get("data-key") === k)!;
  // assistant: green from its file, violet ring (an open card), and what it needs in place of its last line.
  const a = row("assistant");
  assert.equal(a.one("aos-ag-avatar").props.get("--aos-ag-colour"), "var(--udx-chart-3)");
  assert.equal(a.one("aos-ag-avatar").text, "A");
  assert.ok(a.one("aos-ag-avatar").cls.has("is-needs"));
  assert.equal(a.one("aos-ag-name").text, "assistant");
  assert.equal(a.one("aos-ag-last").text, "Needs you · assistant wants to use mcp__mail__archive");
  assert.ok(a.one("aos-ag-last").cls.has("is-needs"));
  assert.equal(a.one("aos-ag-time").text, "12h");
  // researcher: no colour in its file, the stable pick by id; blue ring (working); its last line.
  const r = row("researcher");
  assert.equal(r.one("aos-ag-avatar").props.get("--aos-ag-colour"), colourOf({ id: "researcher" }));
  assert.ok(r.one("aos-ag-avatar").cls.has("is-working"));
  assert.equal(r.one("aos-ag-last").text, "Three releases this week; the brief is in notes.");
  assert.ok(r.cls.has("is-selected"));
  assert.equal(r.attrs.get("aria-selected"), "true");
  assert.equal(r.attrs.get("tabindex"), "0", "the selected row is the list's tab stop");
  assert.equal(nav.one("aos-ag-hero").attrs.get("tabindex"), "-1");
  // dev-lead: purple, idle (no ring), the team row its last line.
  const d = row("dev-lead");
  assert.equal(d.one("aos-ag-avatar").props.get("--aos-ag-colour"), "var(--udx-chart-2)");
  assert.ok(d.one("aos-ag-avatar").cls.has("is-idle"));
  assert.equal(d.one("aos-ag-last").text, "builder finished wave 1 of site-01");
  assert.equal(d.attrs.get("aria-level"), "2", "a team's seat sits under its fold");
  // gone: a thread whose agent is gone, dim, named so (Review focus 5).
  const g = row("gone");
  assert.ok(g.cls.has("is-noagent"));
  assert.equal(g.one("aos-ag-noagent").text, "no agent");
  assert.equal(g.one("aos-ag-last").text, "Sorted: twelve to read, four to drop.");
  // A failed turn: a red ring.
  const failed = { ...m, agents: m.agents.map((x) => (x.id === "gone" ? { ...x, status: "error" as const } : x)) };
  assert.ok(draw(harness(failed).ctx).find("aos-ag-row").find((x) => x.attrs.get("data-key") === "gone")!.one("aos-ag-avatar").cls.has("is-error"));
  // A session open in Code says so (D29).
  const held = { ...m, agents: m.agents.map((x) => (x.id === "assistant" ? { ...x, held: true } : x)) };
  assert.equal(draw(harness(held).ctx).find("aos-ag-row")[0].one("aos-ag-held").text, "in Code");
  // A click selects the row.
  const h = harness(m);
  draw(h.ctx).find("aos-ag-row")[1].fire("click");
  assert.deepEqual(h.selects, ["researcher"]);
});

test("↑↓ walk the rows, Enter selects", async () => {
  const m = listModel(await input());
  const h = harness(m, { open: ["team:dev"] });
  const nav = draw(h.ctx);
  const tree = nav.one("aos-ag-rows");
  assert.equal(tree.attrs.get("role"), "tree");
  const walk = [nav.one("aos-ag-hero"), ...tree.all().filter((e) => e.attrs.get("data-walk") === "1")];
  assert.deepEqual(walk.map((e) => e.attrs.get("data-key")), [PERSONA_ID, "assistant", "researcher", "gone", "team:dev", "dev-lead", "dev-builder", "plugins"]);
  // With nothing selected, the hero is the tab stop.
  assert.equal(walk[0].attrs.get("tabindex"), "0");
  const key = (from: El, k: string) => { for (const e of walk) e.focused = false; nav.fire("keydown", { key: k, target: from }); return walk.find((e) => e.focused)?.attrs.get("data-key"); };
  assert.equal(key(walk[0], "ArrowDown"), "assistant");
  assert.equal(key(walk[1], "ArrowDown"), "researcher");
  assert.equal(key(walk[2], "ArrowUp"), "assistant");
  assert.equal(key(walk[1], "ArrowUp"), PERSONA_ID);
  assert.equal(key(walk[0], "ArrowUp"), undefined, "the top stays put");
  assert.equal(key(walk[0], "End"), "plugins");
  assert.equal(key(walk[7], "Home"), PERSONA_ID);
  assert.equal(key(walk[5], "ArrowLeft"), "team:dev", "← from a seat goes up to its team");
  // Enter (and Space) selects a row; on a team it folds or opens it.
  nav.fire("keydown", { key: "Enter", target: walk[2] });
  nav.fire("keydown", { key: " ", target: walk[0] });
  nav.fire("keydown", { key: "Enter", target: walk[4] });
  nav.fire("keydown", { key: "ArrowRight", target: walk[7] });
  assert.deepEqual(h.selects, ["researcher", PERSONA_ID]);
  assert.deepEqual(h.toggles, ["team:dev", "plugins"]);
  // An open team's ← folds it; a folded one's → opens it, and → on an open one steps in.
  nav.fire("keydown", { key: "ArrowLeft", target: walk[4] });
  assert.deepEqual(h.toggles, ["team:dev", "plugins", "team:dev"]);
  assert.equal(key(walk[4], "ArrowRight"), "dev-lead");
});

test("the rail says Agents and agents still opens it", () => {
  const view = fs.readFileSync(path.join(HUD, "src/views/WorkbenchView.ts"), "utf8");
  // D2: the label Agents, the bot icon, today's slot right after Code; the id stays agent-teams.
  const rail = [...view.matchAll(/\{ id: "([a-z-]+)", icon: "([a-z-]+)", label: "([^"]+)" \}/g)].map((x) => [x[1], x[2], x[3]]);
  assert.deepEqual(rail.slice(0, 4), [["notifications", "bell", "Notifications"], ["pulse", "activity", "Pulse"], ["term", "terminal", "Code"], ["agent-teams", "bot", "Agents"]]);
  assert.doesNotMatch(view, /Agent Workspace"/);
  // "agents" is an alias of it (links, Settings' agents.exclude button) and the tab it builds is the Agents tab.
  assert.match(view, /TAB_ALIASES: Record<string, string> = \{ agents: "agent-teams", chat: "term" \}/);
  assert.match(view, /if \(id === "agent-teams"\) return new AgentsTab\(this\.plugin, this\);/);
  assert.equal(fs.existsSync(path.join(HUD, "src/views/AgentWorkspaceTab.ts")), false, "the console it replaces is gone (D16)");
  // The palette: "agents" opens it by the tab's name; the old command id says where it now lands.
  const main = fs.readFileSync(path.join(HUD, "main.ts"), "utf8");
  assert.match(main, /t === "agents" \? "Agents"/);
  assert.match(main, /t === "agent-teams" \? "Agent Workspace \(now Agents\)"/);
});

test("the rail badge counts pending gates plus open cards", async () => {
  const { teams, threads } = await input();
  // The Dev team's discuss gate, and assistant's approval card; researcher's card was answered.
  assert.equal(agentsBadge(teams, threads.values(), NOW), 2);
  // A card past its expiry no longer waits (D28); the gate still does.
  assert.equal(agentsBadge(teams, threads.values(), Date.parse("2026-11-28T09:00:00.000Z")), 1);
  assert.equal(agentsBadge([], threads.values(), NOW), 1);
  assert.equal(agentsBadge(teams, [], NOW), 1);
  // A Continue in Code card waits too, until the next turn.
  const blocked = [{ id: "c_x", ts: "2026-11-27T19:00:00.000Z", kind: "card" as const, from: "researcher", card: "c_x", type: "codex-blocked" as const, title: "Continue in Code" }];
  assert.equal(agentsBadge(teams, [...threads.values(), blocked], NOW), 3);
  // A thread's write recounts it, as a board's does.
  for (const p of ["persona/agents/assistant/thread.jsonl", "persona/agents/penny", "persona/agents", "persona/teams/dev/board.jsonl"]) assert.equal(touchesBadges(p), true, p);
  assert.equal(touchesBadges("persona/agentsx/a.md"), false);
  // On a Codex-only machine the count is the same: nothing in it reads the hosts.
  const codexOnly = parseAgents(JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(VAULT, "brain/_index/agents.json"), "utf8")), hosts: { claude: false, codex: true } }));
  const m = listModel({ ...(await input()), agents: codexOnly });
  assert.equal(m.hero.status, "needs");
  assert.deepEqual(rowKeys(draw(harness(m).ctx)), ["assistant", "researcher", "gone"]);
});

// ── GROUPS (spec 2026-11-29-agents-chat D4, D5, D14; ruling H1) ──

const grows = (...lines: Record<string, unknown>[]): ThreadRow[] => parseThread(lines.map((l) => JSON.stringify({ schema: 1, ...l })).join("\n")).rows;
const GROUPS = parseGroups({
  schema: 1, agents: [],
  groups: [
    { id: "crew", name: "The crew", members: ["assistant", "researcher", "dev-lead", "dev-builder"], last: null, running: ["assistant"] },
    { id: "pair", name: "Pair", members: ["researcher"], last: null, running: [] },
    { id: "broken", name: "broken", members: [], last: null, running: [], error: "group broken's GROUP.md does not parse (bad line 2)" },
  ],
});
const CREW_ROWS = grows(
  { id: "g1", ts: "2026-11-27T10:00:00.000Z", kind: "user", from: "user", text: "@assistant what is due?" },
  { id: "g2", ts: "2026-11-27T10:00:05.000Z", kind: "text", from: "agent:assistant", text: "Two invoices, both Friday." },
);

test("GROUPS lists each group with stacked avatars and its last line", async () => {
  const m = listModel(await input({ groups: groupInputs(GROUPS, new Map([["crew", CREW_ROWS]])) }));
  const h = harness(m, { selected: "group:crew" });
  const nav = draw(h.ctx);
  assert.deepEqual(nav.find("aos-ag-sec").map((s) => s.text), ["AGENTS", "GROUPS"]);
  assert.deepEqual(rowKeys(nav), ["assistant", "researcher", "gone", "group:crew", "group:pair", "group:broken"]);
  const row = (k: string) => nav.find("aos-ag-row").find((r) => r.attrs.get("data-key") === k)!;
  const crew = row("group:crew");
  assert.ok(crew.cls.has("is-group") && crew.cls.has("is-working") && crew.cls.has("is-selected"));
  assert.equal(crew.attrs.get("role"), "treeitem");
  assert.equal(crew.attrs.get("aria-selected"), "true");
  assert.equal(crew.one("aos-ag-name").text, "The crew");
  assert.equal(crew.one("aos-ag-last").text, "assistant: Two invoices, both Friday.");
  assert.equal(crew.attrs.get("aria-label"), "The crew, group, working, assistant: Two invoices, both Friday.");
  // Stacked avatars (D5): the Chief of Staff first (ink, its star, the ring the group's status lights), then members in
  // GROUP.md order, three faces at most, then +N.
  const stack = crew.one("aos-ag-stack");
  assert.equal(stack.attrs.get("aria-hidden"), "true");
  const faces = stack.find("aos-ag-avatar");
  assert.deepEqual(faces.map((f) => f.text), ["★", "A", "R"]);
  assert.deepEqual(faces.map((f) => f.props.get("--aos-ag-colour")), [INK, "var(--udx-chart-3)", colourOf({ id: "researcher" })]);
  assert.ok(faces[0].cls.has("is-chief") && faces[0].cls.has("is-working"));
  assert.ok(faces.slice(1).every((f) => f.cls.has("is-idle")), "the ring is the group's, on the lead's face");
  assert.equal(faces[1].attrs.get("data-accent"), "3", "a member's face names its accent (C1's light-theme initials)");
  assert.equal(stack.one("aos-ag-stackmore").text, "+2");
  // A group with one member: two faces, no +N; a group with nothing said yet has no last line.
  const pair = row("group:pair");
  assert.deepEqual(pair.one("aos-ag-stack").find("aos-ag-avatar").map((f) => f.text), ["★", "R"]);
  assert.equal(pair.one("aos-ag-stack").find("aos-ag-stackmore").length, 0);
  assert.equal(pair.find("aos-ag-last").length, 0);
  // A GROUP.md that won't parse: a dim row with the reason.
  const broken = row("group:broken");
  assert.ok(broken.cls.has("is-broken"));
  assert.equal(broken.one("aos-ag-last").text, "group broken's GROUP.md does not parse (bad line 2)");
  assert.match(broken.attrs.get("aria-label")!, /could not be read/);
  // A click selects the group's chat; ↑↓ and Enter walk the groups with the rest.
  crew.fire("click");
  assert.deepEqual(h.selects, ["group:crew"]);
  nav.fire("keydown", { key: "Enter", target: row("group:pair") });
  assert.deepEqual(h.selects, ["group:crew", "group:pair"]);
  // The chips: Working lists the group a member runs in; Needs you, a group with an open card.
  assert.deepEqual(rowKeys(draw(harness(m, { filter: "working" }).ctx)), ["group:crew"]);
  const card = grows(...CREW_ROWS.map((r) => ({ ...r })), { id: "c1", ts: "2026-11-27T06:00:05.000Z", kind: "card", from: "agent:assistant", agent: "assistant", type: "approval", card: "c_grp00001", title: "assistant wants to use Bash", actions: ["allow", "deny"], expiresAt: "2026-11-28T06:00:05.000Z" });
  const needs = listModel(await input({ groups: groupInputs(GROUPS, new Map([["crew", card]])) }));
  assert.deepEqual(rowKeys(draw(harness(needs, { filter: "needs" }).ctx)), ["group:crew", "assistant"]);
  // A link to a group selects it (H5): group:<id>.
  assert.deepEqual(linkTarget(m, { node: "group:pair", pane: null }), { key: "group:pair", open: [] });
  assert.deepEqual(linkTarget(m, { node: "group:nope", pane: null }), { key: null, open: [] });
  // T11: a group link made at mount waits for the first `aos agent list --json` answer (the groups come from it), then
  // resolves; with no such group in the answer it falls back to the Chief of Staff.
  const gone = { node: "group:nope", pane: null };
  assert.equal(linkPending({ node: "group:pair" }, false), true, "before the first answer");
  assert.equal(linkPending({ node: "group:pair" }, true), false, "after it");
  assert.equal(linkPending({ node: "agent:assistant" }, false), false, "only a group link waits");
  assert.deepEqual(linkTarget(m, gone, { answered: true }), { key: PERSONA_ID, open: [] });
  assert.deepEqual(linkTarget(m, { node: "group:pair", pane: null }, { answered: true }), { key: "group:pair", open: [] });
  // Before any answer the model has no groups: the link names no row yet, so it must not be settled on.
  const before = listModel({ ...(await input()), groups: [] });
  assert.deepEqual(linkTarget(before, { node: "group:pair", pane: null }), { key: null, open: [] });
  // The tab's settle, as a visit goes: the link made at mount stays pending through the first draws, then resolves.
  const link = { via: "link" as const, node: "group:pair", pane: null };
  let st = settleWant(before, link, false);
  assert.deepEqual([st.want, st.target], [link, null], "pending before the first answer");
  st = settleWant(m, st.want, true);
  assert.deepEqual([st.want, st.target], [null, { key: "group:pair", open: [] }], "the group is there: selected, the link spent");
  st = settleWant(before, link, true);
  assert.deepEqual([st.want, st.target], [null, { key: PERSONA_ID, open: [] }], "answered and the group is not there: the Chief of Staff");
  st = settleWant(m, { via: "link", node: "group:nope", pane: null }, true);
  assert.deepEqual(st.target, { key: PERSONA_ID, open: [] }, "no such group: the Chief of Staff");
  assert.deepEqual(settleWant(m, { via: "rail", node: null, pane: null }, false), { want: null, target: null });
  // M2: a row picked before the answer cancels the waiting link; any other want is left alone.
  assert.equal(cancelPending(link), null);
  const agentLink = { via: "link" as const, node: "agent:assistant", pane: null };
  assert.equal(cancelPending(agentLink), agentLink);
  assert.equal(cancelPending(null), null);
});

test("+ New group sits at the list's foot beside + New agent and + New team, under every chip; the tour's groups step finds it", async () => {
  const m = listModel(await input());
  let groups = 0;
  for (const filter of ["all", "needs", "working"] as const) {
    const nav = draw({ ...harness(m, { filter }).ctx, newAgent: () => {}, newTeam: () => {}, newGroup: () => { groups++; } });
    const acts = nav.one("aos-ag-listacts");
    assert.deepEqual(acts.find("aos-ag-btn").map((b) => b.text), ["+ New agent", "+ New group", "+ New team"], filter);
    const add = acts.find("aos-ag-btn")[1];
    assert.equal(add.attrs.get("data-tour"), "agents-groups");
    add.fire("click");
  }
  assert.equal(groups, 3);
});
