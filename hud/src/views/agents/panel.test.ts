import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import { fs as hostFs } from "../../host";
import { CHAT_WINDOW, ListModel, PERSONA_ID, ThreadRow, listModel, parseLive, parseThread, readPersona } from "../../data/agentThreads";
import { readThread, threadIds } from "../../data/fixtures/threads";
import { parseAgents, readAgents } from "../../data/agents";
import type { AgentRow, AgentsCache } from "../../data/agents";
import { Team, readTeams, diskAdapter, teamFrom } from "../../data/teams";
import type { Presets } from "../../data/teamWriter";
import type { SessionHost } from "../../data/aosConfig";
import { PanelData, readPanel } from "../../data/agentPanel";
import type { TeamsCtx, TeamsView, Confirm } from "../teams/ui";
import { findRow } from "./List";
import { PanelCtx, renderItems, renderPanel } from "./Panel";

// An agent's side panel (spec 2026-11-29-agents-chat D13, D15, D16, D23-D26, §4.7; Task 13 rulings 1-4): Settings (today's
// profile: host pills, ❯_, seats and their pickers, share), Working folders, Routines & runs, Memory & instructions,
// Computer & connectors, Open work & pages, and a lead's Team, Team · Items and Team · Channel; drawn into a small fake of
// Obsidian's DOM helpers against the agents fixture vault. Then the blocks moved from the Agent Workspace's agent profile
// and a team's Items (AgentPane.ts, ItemsPane.ts), against the teams fixture vault, as before.
const VAULT = path.resolve(__dirname, "../../data/fixtures/agents-vault");
const TEAMS_VAULT = path.resolve(__dirname, "../../data/fixtures/teams-vault");
const NOW = new Date("2026-11-27T20:00:00.000Z");

type Opts = { cls?: string; text?: string; attr?: Record<string, string>; href?: string; value?: string };
type Ev = { key?: string; shiftKey?: boolean; isComposing?: boolean; target?: El };
class El {
  kids: El[] = [];
  cls = new Set<string>();
  attrs = new Map<string, string>();
  own: string;
  disabled = false;
  focused = false;
  value = "";
  props = new Map<string, string>();
  style = { setProperty: (k: string, v: string) => { this.props.set(k, v); } };
  onkeydown: ((e: unknown) => void) | null = null;
  private on = new Map<string, ((e: unknown) => void)[]>();
  constructor(public tag: string, o: Opts = {}) {
    for (const c of (o.cls ?? "").split(/\s+/).filter(Boolean)) this.cls.add(c);
    for (const [k, v] of Object.entries(o.attr ?? {})) this.attrs.set(k, v);
    if (o.href !== undefined) this.attrs.set("href", o.href);
    if (o.value !== undefined) this.value = o.value;
    this.own = o.text ?? "";
  }
  createEl(tag: string, o?: Opts): El { const e = new El(tag, o); this.kids.push(e); return e; }
  createDiv(o?: Opts): El { return this.createEl("div", o); }
  createSpan(o?: Opts): El { return this.createEl("span", o); }
  setAttr(k: string, v: string): void { this.attrs.set(k, v); }
  addClass(c: string): void { this.cls.add(c); }
  toggleClass(c: string, on: boolean): void { if (on) this.cls.add(c); else this.cls.delete(c); }
  empty(): void { this.kids = []; }
  setText(s: string): void { this.own = s; this.kids = []; }
  appendText(s: string): void { this.kids.push(new El("#text", { text: s })); }
  focus(): void { this.focused = true; }
  addEventListener(ev: string, fn: (e: unknown) => void): void { this.on.set(ev, [...(this.on.get(ev) ?? []), fn]); }
  get text(): string { return this.own + this.kids.map((k) => k.text).join(""); }
  all(): El[] { return [this, ...this.kids.flatMap((k) => k.all())]; }
  find(cls: string): El[] { return this.all().filter((e) => e.cls.has(cls)); }
  one(cls: string): El { const e = this.find(cls)[0]; assert.ok(e, `no .${cls}`); return e; }
  buttons(): El[] { return this.all().filter((e) => e.tag === "button" || e.tag === "a"); }
  button(label: string | RegExp): El {
    const b = this.buttons().find((e) => (typeof label === "string" ? e.text === label : label.test(e.text)));
    assert.ok(b, `no button ${String(label)} among ${JSON.stringify(this.buttons().map((x) => x.text))}`);
    return b;
  }
  press(label: string | RegExp): void {
    const b = this.button(label);
    assert.ok(!b.disabled, `${String(label)} is disabled`);
    b.fire("click");
  }
  fire(ev: string, e: Ev = {}): void {
    const evt = { preventDefault() {}, stopPropagation() {}, target: this, ...e };
    for (const fn of this.on.get(ev) ?? []) fn(evt);
    if (ev === "keydown") this.onkeydown?.(evt);
  }
  select(): El { const s = this.all().find((e) => e.tag === "select"); assert.ok(s, "no select"); return s; }
}
const html = (e: El) => e as unknown as HTMLElement;
/** Lets an act's .then run. */
const settled = () => new Promise<void>((r) => setImmediate(r));

const PRESETS: Presets = {
  provider: ["claude", "codex", "opposite"], model: ["inherit", "claude-sonnet-5", "gpt-5"], effort: ["inherit", "low", "medium", "high"],
  models: { claude: ["claude-sonnet-5"], codex: ["gpt-5"] },
};

interface Calls {
  acts: { key: string; args: string[]; confirm?: Confirm }[];
  runs: { key: string; args: string[] }[];
  shares: [string, boolean][];
  starts: [string, SessionHost][];
  files: string[];
  paths: string[];
  tabs: string[];
  codes: number;
  selects: [string, TeamsView | undefined, string | null | undefined][];
  terms: { cmd: string; host?: SessionHost }[];
  fails: { key: string; text: string }[];
  renders: number;
}

type Over = Partial<Omit<PanelCtx, "data">> & { data?: Partial<PanelData>; agents?: AgentsCache; model?: ListModel; presets?: Presets | null; teamBusy?: (k: string) => boolean; teamError?: (k: string) => string | null; runOk?: boolean };

/** The ctx the tab hands renderPanel for the agents fixture's row `key` (an agent id, `plugin:<id>`), recording what the
 *  panel asks of it. */
async function harness(key: string, o: Over = {}) {
  const agents = o.agents ?? readAgents(VAULT);
  const teams = o.teams ?? await readTeams(diskAdapter(VAULT));
  const model = o.model ?? listModel({
    agents, teams, threads: new Map(threadIds(VAULT).map((t) => [t, readThread(VAULT, t, { last: CHAT_WINDOW }).rows])), live: new Map(), persona: readPersona(VAULT), now: NOW.getTime(),
  });
  const row = findRow(model, key);
  assert.ok(row, `no row ${key}`);
  const id = row.id;
  const agent = agents.agents.find((a) => a.id === id) ?? null;
  const calls: Calls = { acts: [], runs: [], shares: [], starts: [], files: [], paths: [], tabs: [], codes: 0, selects: [], terms: [], fails: [], renders: 0 };
  const ui = {
    team: null, view: "items" as TeamsView, gateUsd: new Map(), budgetUsd: new Map(), openItem: null as string | null, showDone: new Set<string>(),
    channelItem: null as string | null, drafts: new Map<string, string>(), addPick: new Map<string, string>(), seatPick: new Map<string, string>(),
  };
  const ctxFor = (t: Team): TeamsCtx => ({
    app: {} as TeamsCtx["app"], teams, team: t, agents, hosts: o.hosts ?? ["claude", "codex"], presets: o.presets === undefined ? PRESETS : o.presets, now: NOW, ui,
    teamCmd: "aos team", hostEnv: { claude: "", codex: "" },
    busy: o.teamBusy ?? (() => false), error: o.teamError ?? (() => null),
    act: async (key, args, confirm) => { calls.acts.push({ key, args, confirm }); return true; },
    term: (cmd, host) => { calls.terms.push({ cmd, host }); },
    render: () => { calls.renders++; }, select: (team, view, item) => { calls.selects.push([team, view, item]); },
    openFile: (p) => { calls.files.push(p); },
  });
  const data: PanelData = { ...readPanel(hostFs, VAULT, id, agent, NOW), ...o.data };
  const runOk = o.runOk ?? true;
  const ctx: PanelCtx = {
    id, row, agent, agents, teams, hosts: ["claude", "codex"], live: null, workdirs: [], personaOff: model.hero.off, rows: readThread(VAULT, id).rows,
    folders: [], now: NOW, ui: { workdirPick: new Map(), workdirHold: new Map() }, openWhy: null, spend: null, liveSeen: 0, liveMark: () => 0,
    name: (a) => (a === PERSONA_ID ? model.hero.name : findRow(model, a)?.name ?? a),
    ctxFor, busy: () => false, error: () => null,
    run: async (key, args, ro) => { calls.runs.push({ key, args }); ro?.onDone?.(runOk); return runOk; },
    fail: (key, text) => { calls.fails.push({ key, text }); },
    share: (r, on) => { calls.shares.push([r.id, on]); },
    start: (cmd, host) => { calls.starts.push([cmd, host]); },
    openCode: () => { calls.codes++; },
    openFile: (p) => { calls.files.push(p); },
    openPath: async (p) => { calls.paths.push(p); return ""; },
    openTab: (t) => { calls.tabs.push(t); },
    render: () => { calls.renders++; },
    ...o, data,
  };
  return { ctx, calls, ui, teams, model };
}
function draw(ctx: PanelCtx): El {
  const root = new El("aside");
  renderPanel(html(root), ctx);
  return root;
}
/** The panel's sections, in order: each one's data-sec (and its team, for a lead's). */
const sections = (root: El) => root.find("aos-ag-psec").map((s) => (s.attrs.get("data-team") ? `${s.attrs.get("data-sec")}:${s.attrs.get("data-team")}` : s.attrs.get("data-sec")));
const sec = (root: El, id: string): El => { const s = root.find("aos-ag-psec").find((x) => x.attrs.get("data-sec") === id); assert.ok(s, `no section ${id}`); return s; };
const live = (id: string, over: Record<string, unknown> = {}) => parseLive({ schema: 1, agents: [{ id, running: false, held: false, queued: 0, workdirs: [], sessionHost: null, last: null, ...over }] }).get(id)!;

test("settings: today's seat pickers and host pills", async () => {
  const { ctx, calls } = await harness("dev-builder", { live: live("dev-builder", { sessionHost: "claude" }) });
  const root = draw(ctx);
  assert.deepEqual(sections(root), ["settings", "workdirs", "routines", "memory", "computer", "work"]);
  const s = sec(root, "settings");
  assert.equal(s.one("aos-ag-pshead").text, "Settings");
  // Host pills: its Claude Code file, no Codex one; ❯_ per enabled host, the Codex one off and saying why.
  assert.deepEqual(s.find("aos-aw-hostpill").map((e) => [e.text, e.cls.has("is-on")]), [["claude", true], ["codex", false]]);
  assert.deepEqual(s.find("aos-aw-run").map((b) => [b.text, b.disabled]), [["❯_ claude", false], ["❯_ codex", true]]);
  assert.equal(s.find("aos-aw-run")[1].attrs.get("title"), "dev-builder has no Codex file: the next agents sync copies it");
  s.press("❯_ claude");
  assert.deepEqual(calls.starts, [["claude --agent dev-builder", "claude"]]);
  assert.match(s.one("aos-ag-convo").text, /Claude Code session/);
  // Its seat in Dev with today's pickers: a pick is one `aos team set` through that team's ctx.
  const seat = s.one("aos-aw-seat");
  assert.equal(seat.attrs.get("data-team"), "dev");
  assert.equal(seat.one("aos-aw-seatrole").text, "Builds the work");
  const effort = seat.one("aos-aw-pick-effort").select();
  assert.equal(effort.value, "high");
  effort.value = "low";
  effort.fire("change");
  assert.deepEqual(calls.acts.map((a) => [a.key, a.args]), [["set:dev:builder:effort", ["set", "dev", "builder", "effort", "low"]]]);
  // Seat in… offers the teams it is not on; HOSTS shows each side and the share chip.
  assert.deepEqual(s.one("aos-aw-seatin").select().kids.map((k) => k.text), ["pick a team", "Office"]);
  assert.deepEqual(s.find("aos-aw-hostrow").map((e) => [e.attrs.get("data-host"), e.one("aos-aw-hostvia").text]), [["claude", "original"], ["codex", "not in Codex"]]);
  assert.equal(s.one("aos-aw-sharechip").text, "not shared yet");
  s.press("unshare");
  assert.deepEqual(calls.shares, [["dev-builder", false]]);

  // The Chief of Staff has no agent file: no pills or ❯_, what decides its host, and its seat as its team's lead.
  const chief = draw((await harness(PERSONA_ID)).ctx);
  const cs = sec(chief, "settings");
  assert.equal(cs.find("aos-aw-hostpill").length, 0);
  assert.equal(cs.find("aos-aw-run").length, 0);
  assert.match(cs.one("aos-ag-pnote").text, /Chief of Staff's own settings/);
  assert.match(cs.one("aos-ag-convo").text, /No conversation yet/);
  assert.deepEqual(cs.find("aos-aw-seat").map((x) => x.attrs.get("data-team")), ["office"]);
  assert.equal(cs.find("aos-aw-seatin").length, 0);
  // A lead's provider picker has no opposite provider (it runs in the user's own session).
  assert.ok(!cs.one("aos-aw-pick-provider").select().kids.some((k) => k.text === "opposite"));
});

test("working folders: a picker of vault folders runs set", async () => {
  const folders = ["brain", "brain/memory", "brain/scripts", "notes", "notes/reading list", "persona", "persona/agents", "persona/assistant", "persona/teams", "workspaces"];
  const { ctx, calls } = await harness("assistant", { workdirs: ["notes"], folders });
  const root = draw(ctx);
  const w = sec(root, "workdirs");
  assert.equal(w.one("aos-ag-pshead").text, "Working folders");
  assert.match(w.one("aos-ag-pnote").text, /persona\/agents\/assistant\//);
  // final review F13: never that Codex refuses a write outside: its own review decides, with no card; reads never ask
  assert.match(w.one("aos-ag-pnote").text, /On Codex, its sandbox keeps it to these folders, and when it asks to go outside, Codex's own review decides, with no card\./);
  assert.match(w.one("aos-ag-pnote").text, /reads do not ask/);
  assert.doesNotMatch(w.one("aos-ag-pnote").text, /refused/);
  // Each folder it has, with Remove; the picker offers only the folders the runtime takes and it does not have yet.
  assert.deepEqual(w.find("aos-ag-workdir").map((e) => e.one("aos-ag-workdirname").text), ["notes"]);
  const sel = w.select();
  assert.deepEqual(sel.kids.map((k) => k.text), ["pick a folder", "notes/reading list", "persona/assistant"], "never brain/memory or brain/_index (F2)");
  const add = w.button("Add");
  assert.equal(add.disabled, true, "nothing picked");
  sel.value = "notes/reading list";
  sel.fire("change");
  assert.equal(ctx.ui.workdirPick.get("assistant"), "notes/reading list");
  // The pick survives a redraw (a row landing, the clock) until it is set.
  const again = sec(draw(ctx), "workdirs");
  assert.equal(again.select().value, "notes/reading list");
  again.press("Add");
  assert.deepEqual(calls.runs, [{ key: "workdirs:assistant", args: ["set", "assistant", "--workdirs", "notes,notes/reading list"] }]);
  await settled();
  assert.equal(ctx.ui.workdirPick.has("assistant"), false, "a set folder's pick is dropped");
  w.find("aos-ag-workdir")[0].press("Remove");
  assert.deepEqual(calls.runs[1], { key: "workdirs:assistant", args: ["set", "assistant", "--workdirs", ""] });
  // What the runtime refuses comes back under the section, in its own words; busy, it says so.
  const refused = sec(draw({ ...ctx, error: (k) => (k === "workdirs:assistant" ? "notes: guarded (brain/scripts/)" : null) }), "workdirs");
  assert.equal(refused.one("aos-at-error").text, "notes: guarded (brain/scripts/)");
  const busy = sec(draw({ ...ctx, busy: (k) => k === "workdirs:assistant" }), "workdirs");
  assert.equal(busy.button("Saving…").disabled, true);
  assert.equal(busy.select().disabled, true);
  // Before aos agent list has answered (a panel with no set of its own held), its folders are not known: nothing can be
  // set over them yet.
  const unknown = sec(draw({ ...ctx, workdirs: null, ui: { workdirPick: new Map(), workdirHold: new Map() } }), "workdirs");
  assert.match(unknown.text, /Reading its working folders/);
  assert.equal(unknown.button("Add").disabled, true);
  // None to offer: it says why.
  assert.match(sec(draw({ ...ctx, folders: ["brain/scripts", "persona/teams"] }), "workdirs").text, /No other vault folder can be one/);
  // The Chief of Staff writes the duties' scope: no picker.
  const chief = sec(draw((await harness(PERSONA_ID, { folders })).ctx), "workdirs");
  assert.match(chief.text, /duties' scope/);
  assert.equal(chief.all().filter((e) => e.tag === "select").length, 0);
});

test("working folders: a set's list stands until a live read after it; Add then Add keeps both, Remove then Remove never brings one back (F1)", async () => {
  const folders = ["notes", "notes/a", "notes/b", "persona/assistant"];
  // aos agent list last said ["notes"]; no live read happens during this test (liveSeen stays 0, liveMark 0).
  const { ctx, calls } = await harness("assistant", { workdirs: ["notes"], folders });
  const pick = (root: El, f: string) => { const s = sec(root, "workdirs").select(); s.value = f; s.fire("change"); };
  const names = (root: El) => sec(root, "workdirs").find("aos-ag-workdir").map((e) => e.one("aos-ag-workdirname").text);
  // (a) After Add A resolves, the next draw shows A, though aos agent list has not said so yet.
  let root = draw(ctx);
  pick(root, "notes/a");
  sec(root, "workdirs").press("Add");
  await settled();
  root = draw(ctx);
  assert.deepEqual(names(root), ["notes", "notes/a"]);
  // (b) Add B with no live read between: the list sent holds both.
  pick(root, "notes/b");
  sec(root, "workdirs").press("Add");
  await settled();
  assert.deepEqual(calls.runs.map((r) => r.args.at(-1)), ["notes,notes/a", "notes,notes/a,notes/b"]);
  // (c) Remove A, then Remove B: the second list never holds A again.
  root = draw(ctx);
  sec(root, "workdirs").find("aos-ag-workdir").find((e) => e.one("aos-ag-workdirname").text === "notes/a")!.press("Remove");
  await settled();
  root = draw(ctx);
  assert.deepEqual(names(root), ["notes", "notes/b"]);
  sec(root, "workdirs").find("aos-ag-workdir").find((e) => e.one("aos-ag-workdirname").text === "notes/b")!.press("Remove");
  await settled();
  assert.deepEqual(calls.runs.map((r) => r.args.at(-1)), ["notes,notes/a", "notes,notes/a,notes/b", "notes,notes/b", "notes"]);
  assert.ok(!calls.runs.at(-1)!.args.at(-1)!.split(",").includes("notes/a"));
  // A live read that started after the last set has finished: its list is the truth again, whatever it says.
  assert.deepEqual(names(draw({ ...ctx, workdirs: ["notes", "persona/assistant"], liveSeen: 1 })), ["notes", "persona/assistant"]);
  assert.equal(ctx.ui.workdirHold.has("assistant"), false, "the held list is dropped once a later read is in");
  // A live read that started before the set finished does not count (liveSeen not past the mark the set took).
  const marked = await harness("assistant", { workdirs: ["notes"], folders, liveSeen: 4, liveMark: () => 4 });
  const m = draw(marked.ctx);
  pick(m, "notes/a");
  sec(m, "workdirs").press("Add");
  await settled();
  assert.deepEqual(names(draw(marked.ctx)), ["notes", "notes/a"]);
  // A failed set holds nothing: the list stays as aos agent list said.
  const failed = await harness("assistant", { workdirs: ["notes"], folders, runOk: false });
  const f = draw(failed.ctx);
  pick(f, "notes/a");
  sec(f, "workdirs").press("Add");
  await settled();
  assert.deepEqual(names(draw(failed.ctx)), ["notes"]);
  assert.equal(failed.ctx.ui.workdirHold.has("assistant"), false);
  assert.equal(failed.ctx.ui.workdirPick.get("assistant"), "notes/a", "a failed set keeps the pick");
});

test("routines with agent: this id and the last runs with spend", async () => {
  const turns = parseThread([
    { id: "u1", ts: "2026-11-27T08:00:00.000Z", kind: "user", from: "routine:inbox-sweep", text: "Sweep" },
    { id: "s1", ts: "2026-11-27T08:00:01.000Z", kind: "run", from: "assistant", phase: "start", run: "run_1", host: "claude", input: "u1" },
    { id: "e1", ts: "2026-11-27T08:00:40.000Z", kind: "run", from: "assistant", phase: "end", run: "run_1", host: "claude", usd: 0.12, status: "ok" },
    { id: "u2", ts: "2026-11-27T19:00:00.000Z", kind: "user", from: "user", text: "And the receipts?" },
    { id: "s2", ts: "2026-11-27T19:00:01.000Z", kind: "run", from: "assistant", phase: "start", run: "run_2", host: "claude", input: "u2" },
    { id: "e2", ts: "2026-11-27T19:00:30.000Z", kind: "run", from: "assistant", phase: "end", run: "run_2", host: "claude", usd: 0.04, status: "failed", error: "the host exited 1" },
  ].map((r) => JSON.stringify({ schema: 1, ...r })).join("\n")).rows;
  const { ctx, calls } = await harness("assistant", { rows: turns, spend: { usd: 1.5, runs: 3 } });
  const r = sec(draw(ctx), "routines");
  assert.equal(r.one("aos-ag-pshead").text, "Routines & runs");
  // The routines that run as it: name, cadence, and its last run's time and spend (routines.json).
  const rows = r.find("aos-ag-routine");
  assert.deepEqual(rows.map((e) => e.attrs.get("data-routine")), ["inbox-sweep"]);
  assert.equal(rows[0].one("aos-ag-routinename").text, "Inbox sweep");
  assert.match(rows[0].one("aos-ag-routinelast").text, /\$0\.12/);
  r.press("Routines →");
  assert.deepEqual(calls.tabs, ["routines"]);
  // Its last turns, newest first, each with what started it, how it ended and its host; the spend is the runtime's
  // (aos agent list's last 7 days of runs.jsonl, F3), never the usd a thread row carries.
  assert.deepEqual(r.find("aos-aw-runtext").map((e) => e.text), ["You · failed: the host exited 1 · claude", "Routine inbox-sweep · ok · claude"]);
  assert.equal(r.one("aos-ag-turnusd").text, "$1.50 this week");
  assert.match(r.one("aos-ag-turnusd").attrs.get("title") ?? "", /3 turns in the last 7 days/);
  assert.doesNotMatch(r.text, /\$0\.04|\$0\.16/);
  // Before aos agent list has answered, no figure; one with no runs says $0.
  assert.equal(sec(draw({ ...ctx, spend: null }), "routines").find("aos-ag-turnusd").length, 0);
  assert.equal(sec(draw({ ...ctx, spend: { usd: 0, runs: 0 } }), "routines").one("aos-ag-turnusd").text, "$0 this week");
  r.press("Runs →");
  assert.deepEqual(calls.tabs, ["routines", "runs"]);
  // None: how one comes (D13); an agent whose routine is off says so; the Chief of Staff's are its duties.
  const lead = sec(draw((await harness("dev-lead")).ctx), "routines");
  assert.match(lead.text, /No routine runs as dev-lead yet/);
  assert.match(lead.text, /New routine card/);
  assert.match(lead.text, /No runs yet/);
  assert.match(sec(draw((await harness("researcher")).ctx), "routines").one("aos-ag-routine").text, /off/);
  assert.deepEqual(sec(draw((await harness(PERSONA_ID)).ctx), "routines").find("aos-ag-routine").map((e) => e.attrs.get("data-routine")), ["sitrep"]);
});

test("MEMORY.md and the agent file open; persona's instructions say they change by proposal", async () => {
  const { ctx, calls } = await harness("assistant");
  const m = sec(draw(ctx), "memory");
  assert.equal(m.one("aos-ag-pshead").text, "Memory & instructions");
  m.press("Open MEMORY.md");
  assert.deepEqual(calls.files, ["persona/agents/assistant/MEMORY.md"]);
  m.press("Open its agent file");
  assert.deepEqual(calls.paths, ["/c/agents/assistant.md"]);
  // A file that could not be opened says so on its button.
  const bad = await harness("assistant", { openPath: async () => "no app" });
  const bm = sec(draw(bad.ctx), "memory");
  bm.press("Open its agent file");
  await settled();
  assert.equal(bm.one("aos-ag-openfile").text, "cannot open");
  // No MEMORY.md yet: nothing to open, and what it is for.
  const researcher = sec(draw((await harness("researcher")).ctx), "memory");
  assert.equal(researcher.buttons().filter((b) => /MEMORY/.test(b.text)).length, 0);
  assert.match(researcher.text, /No MEMORY\.md yet/);
  // The Chief of Staff: its memory is STATE.md; its instructions change only by proposal, and nothing opens IDENTITY.md.
  const chief = await harness(PERSONA_ID);
  const cm = sec(draw(chief.ctx), "memory");
  cm.press("Open STATE.md");
  assert.deepEqual(chief.calls.files, ["persona/STATE.md"]);
  assert.match(cm.one("aos-ag-instr").text, /change only by proposal/);
  assert.match(cm.one("aos-ag-instr").text, /instructions card/);
  assert.equal(cm.buttons().filter((b) => /IDENTITY|agent file|instructions/i.test(b.text)).length, 0);
  // A thread whose agent is gone has no file to open.
  assert.match(sec(draw((await harness("gone")).ctx), "memory").one("aos-ag-instr").text, /No agent file has this name/);
});

test("computer: connectors from the agent file and \"Open in Code to use the browser\"", async () => {
  const file = { host: "claude" as const, tools: ["Read", "Grep", "mcp__mail__search", "mcp__mail__archive", "WebFetch"], servers: ["mail", "calendar"] };
  const { ctx, calls } = await harness("assistant", { data: { file } });
  const c = sec(draw(ctx), "computer");
  assert.equal(c.one("aos-ag-pshead").text, "Computer & connectors");
  assert.deepEqual(c.find("aos-ag-connector").map((e) => e.text), ["mail", "calendar"]);
  assert.match(c.one("aos-ag-tools").text, /Read, Grep, WebFetch/);
  // D26: background turns cannot use the UniDeX browser; Open in Code is how.
  assert.match(c.one("aos-ag-browser").text, /Open in Code to use the browser/);
  c.press("Open in Code");
  assert.equal(calls.codes, 1);
  const why = sec(draw({ ...ctx, openWhy: "Open in Code needs its session: send it a message first" }), "computer");
  assert.equal(why.button("Open in Code").disabled, true);
  assert.equal(why.button("Open in Code").attrs.get("title"), "Open in Code needs its session: send it a message first");
  c.press("Connectors →");
  assert.deepEqual(calls.tabs, ["connectors"]);
  // No tools line: it reads and searches, and anything else asks first; a file that could not be read says so.
  assert.match(sec(draw({ ...ctx, data: { ...ctx.data, file: { host: "claude", tools: null, servers: [] } } }), "computer").one("aos-ag-tools").text, /names no tools/);
  assert.match(sec(draw({ ...ctx, data: { ...ctx.data, file: null } }), "computer").text, /could not be read/);
  // A Codex agent: the MCP tables in its file, and Codex's own connectors.
  const codex = await harness("researcher", { data: { file: { host: "codex", tools: null, servers: ["search"] } } });
  const cx = sec(draw(codex.ctx), "computer");
  assert.deepEqual(cx.find("aos-ag-connector").map((e) => e.text), ["search"]);
  assert.match(cx.text, /Codex/);
  // Connector names from a file are text, never markup.
  const odd = sec(draw({ ...ctx, data: { ...ctx.data, file: { host: "claude", tools: null, servers: ["<img src=x>"] } } }), "computer");
  assert.equal(odd.one("aos-ag-connector").text, "<img src=x>");
  assert.equal(odd.all().filter((e) => e.tag === "img").length, 0);
});

test("open work: TODO.md tasks tagged #agent/<id>; pages: notifications from <id>", async () => {
  const { ctx, calls } = await harness("assistant");
  const w = sec(draw(ctx), "work");
  assert.equal(w.one("aos-ag-pshead").text, "Open work & pages");
  assert.deepEqual(w.find("aos-ag-todo").map((e) => e.one("aos-ag-todotext").text), ["Reply to the landlord about the lease", "Unsubscribe from the two newsletters"]);
  assert.match(w.find("aos-ag-todo")[0].text, /2026-11-30/);
  w.press("To-Do →");
  assert.deepEqual(w.find("aos-ag-page").map((e) => e.one("aos-ag-pagetitle").text), ["Inbox sorted: two to answer", "The lease answer is due Monday"]);
  w.find("aos-ag-page")[1].fire("click");
  assert.deepEqual(calls.files, ["brain/notifications/2026/2026-11-26T1700-assistant-lease-reminder.md"]);
  w.press("Notifications →");
  assert.deepEqual(calls.tabs, ["todo", "notifications"]);
  // Nothing yet: how each comes.
  const lead = sec(draw((await harness("dev-lead")).ctx), "work");
  assert.match(lead.text, /No open to-dos from it/);
  assert.match(lead.text, /#agent\/dev-lead/);
  assert.match(lead.text, /Nothing posted yet/);
  // A to-do's and a page's words are text, never markup.
  const t = (await harness("assistant")).ctx;
  const markup = draw({ ...t, data: { ...t.data, todos: [{ ...t.data.todos[0], text: "<b>bold</b>" }], pages: [{ ...t.data.pages[0], title: "<script>x</script>" }] } });
  assert.equal(sec(markup, "work").one("aos-ag-todotext").text, "<b>bold</b>");
  assert.equal(sec(markup, "work").one("aos-ag-pagetitle").text, "<script>x</script>");
  assert.equal(markup.all().filter((e) => e.tag === "b" || e.tag === "script").length, 0);
});

test("a lead's panel has its team's items and channel", async () => {
  const { ctx, calls, ui } = await harness("dev-lead");
  const root = draw(ctx);
  assert.deepEqual(sections(root), ["settings", "team:dev", "items:dev", "channel:dev", "workdirs", "routines", "memory", "computer", "work"]);
  // Team · Items: the team's items, what needs you first; a row opens its detail.
  const items = root.find("aos-ag-psec").find((s) => s.attrs.get("data-sec") === "items")!;
  assert.equal(items.one("aos-ag-pshead").text, "Team · Items");
  assert.deepEqual(items.find("aos-aw-item").map((e) => e.one("aos-aw-itemid").text), ["site-01"]);
  items.find("aos-aw-item")[0].fire("click");
  assert.equal(ui.openItem, "site-01");
  // Team · Channel: the team's posts as text, and the box posts to it as you without a row in this chat (ruling 2).
  const ch = root.find("aos-ag-psec").find((s) => s.attrs.get("data-sec") === "channel")!;
  assert.equal(ch.one("aos-ag-pshead").text, "Team · Channel");
  assert.deepEqual(ch.find("aos-at-posttext").map((e) => e.text), ["wave 1 is in; the hero copy waits on @lead", "@lead keep it under $20"]);
  assert.equal(ch.find("aos-at-interactbar").length, 0, "no Talk to the lead: this is the lead's own panel");
  ui.drafts.set("dev", "ship it");
  const box = ch.all().find((e) => e.tag === "textarea")!;
  box.value = "ship it";
  box.fire("keydown", { key: "Enter" });
  assert.deepEqual(calls.acts.map((a) => [a.key, a.args]), [["post:dev", ["post", "dev", "--from", "user", "--kind", "note", "--no-lead-row", "@lead ship it"]]]);
  assert.match(ch.one("aos-at-hint").text, /not into this chat/);
  // final review F11: while the post runs the box is read-only, never disabled, so a redraw can put the keyboard back in it
  const posting = (await harness("dev-lead", { teamBusy: (k) => k === "post:dev" })).ctx;
  const busyBox = draw(posting).find("aos-ag-psec").find((x) => x.attrs.get("data-sec") === "channel")!.all().find((e) => e.tag === "textarea")! as unknown as { disabled: boolean; readOnly?: boolean };
  assert.deepEqual([busyBox.disabled, busyBox.readOnly], [false, true]);
  // The Chief of Staff leads its own team (D30): its panel holds that team's items and channel.
  assert.deepEqual(sections(draw((await harness(PERSONA_ID)).ctx)).filter((s) => /:/.test(String(s))), ["team:office", "items:office", "channel:office"]);
  // An agent that leads no team has none.
  assert.equal(sections(draw((await harness("assistant")).ctx)).some((s) => /^(team|items|channel):/.test(String(s))), false);
});

test("a lead's Team section: the NOW line, Pause and Resume, Add a member, and an item's gate and budget as today (ruling 1)", async () => {
  const { ctx, calls, ui, teams } = await harness("dev-lead");
  const t = sec(draw(ctx), "team");
  assert.equal(t.one("aos-ag-pshead").text, "Team · Dev");
  assert.equal(t.one("aos-ag-teamline").text, "lead Lead · 2 members · 1 open · $0 this week");
  // NOW: who is working or blocked, the rest counted.
  assert.equal(t.one("aos-aw-now").one("aos-aw-nowrest").text, "nobody working · 2 idle");
  // Pause asks the runtime to stop dispatching the team; paused, the button resumes it.
  t.press("Pause");
  assert.deepEqual(calls.acts.at(-1), { key: "pause:dev", args: ["pause", "dev"], confirm: undefined });
  const paused = teams.map((x) => (x.id === "dev" ? { ...x, disabled: true } : x));
  const p = sec(draw({ ...ctx, teams: paused }), "team");
  assert.match(p.one("aos-ag-runstate").text, /Paused/);
  p.press("Resume");
  assert.deepEqual(calls.acts.at(-1)?.args, ["resume", "dev"]);
  // Add a member: your agents that member add can find and that are not on the team; the pick survives a redraw.
  const sel = t.one("aos-ag-addmember").select();
  assert.deepEqual(sel.kids.map((k) => k.value), ["", "assistant", "researcher"]);
  sel.value = "assistant";
  sel.fire("change");
  assert.equal(ui.addPick.get("dev"), "assistant");
  const again = sec(draw(ctx), "team").one("aos-ag-addmember");
  assert.equal(again.select().value, "assistant");
  again.press("Add");
  assert.deepEqual(calls.acts.at(-1)?.args, ["member", "add", "dev", "assistant"]);
  await settled();
  assert.equal(ui.addPick.has("dev"), false);
  // An item's detail in Team · Items carries today's gate card: Approve asks first and names the row it read (--expect).
  ui.openItem = "site-01";
  const items = sec(draw(ctx), "items");
  const gate = items.one("aos-at-detail").one("aos-at-gate");
  gate.press(/^Approve/);
  const approve = calls.acts.at(-1)!;
  assert.equal(approve.key, "gate:dev:site-01");
  assert.deepEqual(approve.args.slice(0, 5), ["gate", "approve", "dev", "site-01", "--expect"]);
  assert.equal(approve.confirm?.title, "Approve the Discuss gate on site-01?");
  assert.equal(approve.confirm?.cta, "Approve");
  // A team whose TEAM.md cannot be read: what is wrong, and Open TEAM.md.
  const broken: Team[] = teams.map((x) => (x.id === "dev" ? { ...x, error: "no lead", errorFile: "TEAM.md" as const } : x));
  const b = sec(draw({ ...ctx, teams: broken }), "team");
  assert.match(b.text, /persona\/teams\/dev\/TEAM\.md: no lead/);
  b.press("Open TEAM.md");
  assert.deepEqual(calls.files, ["persona/teams/dev/TEAM.md"]);
});

test("a plugin agent's panel is its Settings only; a group has none of an agent's sections", async () => {
  const kit = await harness("plugin:kit:planner");
  assert.deepEqual(sections(draw(kit.ctx)), ["settings"]);
  assert.match(sec(draw(kit.ctx), "settings").one("aos-aw-hostfoot").text, /listed from kit, not copied/);
  // A thread whose agent is gone: what it has left, and no picker, connectors or ❯_.
  const gone = draw((await harness("gone")).ctx);
  assert.deepEqual(sections(gone), ["settings", "routines", "memory", "work"]);
  assert.match(sec(gone, "settings").one("aos-aw-noagentnote").text, /no agent/i);
});

// ── moved from the Agent Workspace: a team's Items (ItemsPane.ts) and an agent's profile (AgentPane.ts) ──

const TNOW = new Date("2026-09-20T13:00:00.000Z");

const TEAM_AGENTS = parseAgents(JSON.stringify({ schema: 1, agents: [{ id: "team-lead", name: "team-lead", on: {
  claude: { invoke: "@agent-team-lead", run: "claude --agent team-lead" },
  codex: { invoke: "team-lead", run: "codex 'Use the team-lead agent. Ask me what it should work on.'" },
} }] }));

function teamHarness(t: Team, teams: Team[] = [t], o: { hosts?: SessionHost[]; busy?: (k: string) => boolean; agents?: AgentsCache } = {}) {
  const acts: { key: string; args: string[]; confirm?: Confirm }[] = [];
  const selects: [string, TeamsView | undefined, string | null | undefined][] = [];
  let renders = 0;
  const ui = {
    team: t.id, view: "items" as TeamsView, gateUsd: new Map(), budgetUsd: new Map(), openItem: null as string | null, showDone: new Set<string>(),
    channelItem: null as string | null, drafts: new Map(), addPick: new Map(), seatPick: new Map<string, string>(),
  };
  const c = {
    app: {}, teams, team: t, agents: o.agents ?? TEAM_AGENTS, hosts: o.hosts ?? ["claude"], presets: null, now: TNOW, ui,
    teamCmd: "aos team", hostEnv: { claude: "", codex: "" },
    busy: o.busy ?? (() => false), error: () => null,
    act: async (key: string, args: string[], confirm?: Confirm) => { acts.push({ key, args, confirm }); return true; },
    term: () => {}, render: () => { renders++; }, select: (id: string, view?: TeamsView, item?: string | null) => { selects.push([id, view, item]); },
    openFile: () => {},
  } as unknown as TeamsCtx;
  return { c, ui, acts, selects, renders: () => renders };
}
async function fixture(): Promise<Team[]> { return readTeams(diskAdapter(TEAMS_VAULT)); }
async function team(id: string): Promise<Team> {
  const t = (await fixture()).find((x) => x.id === id);
  assert.ok(t, `no ${id} team`);
  return t;
}
/** A team with one lead and an empty board. */
const quiet = (): Team => teamFrom({
  id: "busy", disabled: false, markers: [], state: null, board: null, runs: null, channel: null,
  teamMd: "---\nid: busy\nname: Busy\nlead: lead\nmembers:\n  - id: lead\n    name: Lead\n    agent: team-lead\n---\n",
});

/** Each list row as "<id> | <title> | <strip cells> | <state> | <who holds it> | <budget>". */
const itemRows = (root: El) => root.find("aos-aw-item").map((r) => [
  r.one("aos-aw-itemid").text, r.one("aos-aw-itemtitle").text,
  r.one("aos-aw-strip").find("aos-aw-seg").map((s) => [...s.cls].find((c) => c.startsWith("is-"))?.slice(3)).join(" "),
  r.one("aos-aw-itemstate").text, r.one("aos-aw-holder").text, r.one("aos-aw-money").text,
].join(" | "));

test("items: a flat list in needs-me order, each row its id, title, stage strip, state, who holds it and budget; done folded last", async () => {
  const lab = await team("lab");
  const h = teamHarness(lab);
  const root = new El("section");
  renderItems(html(root), h.c);
  assert.deepEqual(itemRows(root), [
    "site-01 | Landing page | gate todo todo todo todo | discuss gate | Lead | $3.44 / $20",
    "site-03 | Blog | done done done blocked todo | blocked | Reviewer | $19.10 / $25",
    "site-02 | Contact form | done done current todo todo | working | Builder · claude · 10m | $8.20 / $30",
  ]);
  const first = root.find("aos-aw-item")[0];
  assert.equal(first.attrs.get("role"), "button");
  assert.equal(first.attrs.get("tabindex"), "0");
  assert.equal(first.attrs.get("aria-expanded"), "false");
  assert.equal(first.attrs.get("aria-label"), "site-01: Landing page, discuss gate");
  assert.ok(first.one("aos-aw-itemstate").cls.has("is-gate"));
  assert.equal(first.one("aos-aw-strip").attrs.get("aria-label"), "discuss: gate waiting on you, plan: to do, execute: to do, verify: to do, ship: to do");
  assert.equal(root.find("aos-aw-item")[2].one("aos-aw-live").attrs.get("title"), "running now: lab-site-02-builder-c, started 2026-09-20T12:50:00.000Z");
  const tog = root.one("aos-aw-donetoggle");
  assert.equal(tog.text, "1 done");
  tog.fire("click");
  assert.ok(h.ui.showDone.has("list:lab"));
  assert.equal(h.renders(), 1);
  const shown = new El("section");
  renderItems(html(shown), h.c);
  assert.equal(shown.one("aos-aw-donetoggle").text, "hide 1 done");
  assert.deepEqual(itemRows(shown).slice(3), ["site-00 | Scaffold | done done done done done | done | – | $14.50 / $20"]);
  // The panel is narrow: the list only, no list · board toggle.
  assert.equal(root.find("aos-aw-itemsmode").length, 0);
});

test("items: a row opens the item's detail below, Enter does too, and a second click closes it; the item ui.openItem names shows", async () => {
  const lab = await team("lab");
  const h = teamHarness(lab);
  const root = new El("section");
  renderItems(html(root), h.c);
  assert.equal(root.find("aos-at-detail").length, 0);
  root.find("aos-aw-item")[1].fire("click");
  assert.equal(h.c.ui.openItem, "site-03");
  const open = new El("section");
  renderItems(html(open), h.c);
  const row = open.find("aos-aw-item")[1];
  assert.ok(row.cls.has("is-open"));
  const d = open.one("aos-at-detail");
  assert.ok(open.kids.indexOf(d) > open.kids.indexOf(open.one("aos-aw-items")), "the detail is below the list");
  assert.equal(d.one("aos-at-detailtitle").text, "Blog");
  assert.equal(d.find("aos-at-budget").length, 1);
  d.press(/^All posts on this item in Channel$/);
  assert.equal(h.c.ui.channelItem, "site-03");
  assert.deepEqual(h.selects, [["lab", "channel", undefined]]);
  row.fire("click");
  assert.equal(h.c.ui.openItem, null);
  open.find("aos-aw-item")[0].fire("keydown", { key: "Enter" });
  assert.equal(h.c.ui.openItem, "site-01");
  const gated = new El("section");
  renderItems(html(gated), h.c);
  gated.one("aos-at-detail").one("aos-at-gate").one("aos-at-itemid").fire("click");
  assert.deepEqual(h.selects.at(-1), ["lab", "items", "site-01"]);
  // A done item named by ui.openItem shows its detail while staying folded; an id gone from the board shows none.
  h.c.ui.openItem = "site-00";
  const done = new El("section");
  renderItems(html(done), h.c);
  assert.equal(done.find("aos-aw-item").length, 3);
  assert.equal(done.one("aos-at-detail").one("aos-at-detailtitle").text, "Scaffold");
  h.c.ui.openItem = "gone-01";
  const none = new El("section");
  renderItems(html(none), h.c);
  assert.equal(none.find("aos-at-detail").length, 0);
});

test("items: an item whose gate is not pending is an ordinary open item; an empty board says how items arrive", () => {
  const row = (o: Record<string, unknown>) => JSON.stringify({ schema: 1, ts: "2026-09-20T10:00:00.000Z", by: "lead", stage: "plan", owner: "lead", budget: { usd: 5, spentUsd: 1 }, ...o });
  const t = teamFrom({
    id: "mix", disabled: false, markers: [], state: null, runs: null, channel: null,
    board: [
      row({ id: "a-01", title: "Paused one", status: "paused" }),
      row({ id: "a-02", title: "Decided gate", status: "gate", gate: { name: "plan", state: "approved", by: "user" } }),
      row({ id: "a-03", title: "Working one", status: "working" }),
    ].join("\n") + "\n",
    teamMd: "---\nid: mix\nname: Mix\nlead: lead\nmembers:\n  - id: lead\n    name: Lead\n    agent: team-lead\n---\n",
  });
  const root = new El("section");
  renderItems(html(root), teamHarness(t).c);
  assert.deepEqual(itemRows(root), [
    "a-03 | Working one | done current todo todo todo | working | Lead | $1 / $5",
    "a-02 | Decided gate | done current todo todo todo | open | Lead | $1 / $5",
    "a-01 | Paused one | done current todo todo todo | paused | Lead | $1 / $5",
  ]);
  assert.equal(root.find("aos-aw-donetoggle").length, 0);
  const empty = new El("section");
  renderItems(html(empty), teamHarness(quiet()).c);
  assert.equal(empty.one("aos-aw-empty").text, "No work items yet. The lead adds them with aos team put: tell Lead what to build in its Channel below.");
});

/** The builder on both hosts (its Codex side a translated copy), shared; scout on Claude Code only, read-only and not yet
 *  shared; odd, whose file is named otherwise; and a plugin's agent. */
const PROFILE = parseAgents(JSON.stringify({ schema: 1, scannedAt: "2026-09-20T12:00:00.000Z", sync: { on: true }, agents: [
  {
    id: "team-builder", name: "team-builder", description: "Builds the work.", status: "universal",
    origin: { host: "claude", scope: "user", path: "/a/agents/team-builder.md" },
    on: {
      claude: { path: "/a/agents/team-builder.md", via: "native", invoke: "@agent-team-builder", run: "claude --agent team-builder" },
      codex: { path: "/c/agents/team-builder.toml", via: "mirror", invoke: "team-builder", run: "codex 'Use the team-builder agent.'" },
    },
  },
  {
    id: "scout", name: "scout", status: "pending", readOnly: true, origin: { host: "claude", scope: "user", path: "/a/agents/scout.md" },
    on: { claude: { path: "/a/agents/scout.md", via: "native", invoke: "@agent-scout", run: "claude --agent scout" } },
  },
  { id: "odd", name: "odd", origin: { host: "claude", scope: "user", path: "/a/agents/other-name.md" }, on: { claude: { path: "/a/agents/other-name.md", invoke: "@agent-odd", run: "claude --agent odd" } } },
  {
    id: "kit:helper", name: "helper", description: "Helps.", origin: { host: "claude", scope: "plugin", plugin: "kit", path: "/a/plugins/kit/agents/helper.md" },
    on: { claude: { path: "/a/plugins/kit/agents/helper.md", via: "native", invoke: "@agent-helper", run: "claude --agent helper" } },
  },
] }));
const agentRow = (id: string): AgentRow => { const a = PROFILE.agents.find((x) => x.id === id); assert.ok(a, id); return a; };
/** A second team the builder sits in, on Codex, under another lead. */
const YARD = teamFrom({
  id: "yard", disabled: false, markers: [], state: null, board: null, runs: null, channel: null,
  teamMd: "---\nid: yard\nname: Yard\nlead: boss\nmembers:\n  - id: boss\n    name: Boss\n    agent: team-lead\n  - id: hand\n    name: Hand\n    role: Helps out\n    agent: team-builder\n    provider: codex\n    model: inherit\n    effort: low\n    stage: [plan]\n---\n",
});
const EMPTY: PanelData = { routines: [], todos: [], pages: [], file: null, memory: { path: "persona/agents/x/MEMORY.md", exists: false } };

/** renderPanel as the tab calls it for one of the teams fixture's agents (or, with no agent, the seat whose agent is gone). */
function profile(agent: AgentRow | null, teams: Team[], o: {
  hosts?: SessionHost[]; id?: string; agents?: AgentsCache; presets?: Presets | null; sharing?: boolean; plugin?: boolean;
  busy?: (k: string) => boolean; error?: (k: string) => string | null;
} = {}) {
  const base = PROFILE;
  const agents = o.agents ?? (o.sharing === undefined ? base : { ...base, sync: { ...base.sync, on: o.sharing } });
  const th = teamHarness(teams[0], teams, { agents, hosts: o.hosts, busy: o.busy });
  const shares: [string, boolean][] = [];
  const starts: [string, SessionHost][] = [];
  const tabs: string[] = [];
  const ctxFor = (t: Team) => ({ ...th.c, team: t, presets: o.presets === undefined ? PRESETS : o.presets, ...(o.error ? { error: o.error } : {}) }) as TeamsCtx;
  const id = agent?.id ?? o.id ?? "x";
  const row = {
    id, name: agent?.name ?? id, about: "", colour: "", status: "idle" as const, needs: null, since: null, last: null, lastKind: null, lastTs: null, cards: 0, gates: 0,
    host: null, held: false, queued: 0, stalled: false, readOnly: !!o.plugin, noAgent: !agent, lead: false,
  };
  const draw = () => {
    const root = new El("aside");
    renderPanel(html(root), {
      id, row, agent, agents, teams, hosts: o.hosts ?? ["claude"], live: null, workdirs: [], personaOff: false, rows: [], data: EMPTY, folders: [], now: TNOW,
      ui: { workdirPick: new Map(), workdirHold: new Map() }, openWhy: null, spend: null, liveSeen: 0, liveMark: () => 0, name: (a) => a, ctxFor, busy: () => false, error: () => null,
      run: async () => true, fail: () => {}, share: (r, on) => { shares.push([r.id, on]); }, start: (cmd, h) => { starts.push([cmd, h]); },
      openCode: () => {}, openFile: () => {}, openPath: async () => "", openTab: (t) => { tabs.push(t); }, render: () => {},
    });
    return root;
  };
  return { root: draw(), draw, ...th, shares, starts, tabs };
}
const select = (box: El, cls: string): El => box.one(cls).select();
const secs = (root: El) => root.find("aos-aw-sec").map((s) => s.attrs.get("data-sec"));

test("settings (the agent profile's blocks): host pills, ❯_ per enabled host, ⧉; NOW; one SEAT block per team; HOSTS; its seats' runs and the week's spend", async () => {
  const lab = await team("lab");
  const p = profile(agentRow("team-builder"), [lab, YARD], { hosts: ["claude", "codex"] });
  const r = p.root;
  assert.deepEqual(r.find("aos-aw-hostpill").map((e) => [e.text, e.cls.has("is-on")]), [["claude", true], ["codex", true]]);
  assert.deepEqual(r.find("aos-aw-run").map((b) => [b.text, b.disabled]), [["❯_ claude", false], ["❯_ codex", false]]);
  r.press(/^❯_ codex$/);
  assert.deepEqual(p.starts, [["codex 'Use the team-builder agent.'", "codex"]]);
  assert.equal(r.one("aos-aw-copy").attrs.get("title"), "copy @agent-team-builder");
  assert.deepEqual(secs(r), ["seat", "hosts", "runs"]);
  const now = r.one("aos-aw-now");
  assert.deepEqual(now.find("aos-aw-whoname").map((e) => e.text), ["Lab"]);
  assert.equal(now.one("aos-aw-whoitem").text, "site-02 · claude · 10m");
  const seats = r.find("aos-aw-seat");
  assert.deepEqual(seats.map((s) => s.attrs.get("data-team")), ["lab", "yard"]);
  assert.deepEqual(seats.map((s) => s.one("aos-aw-seatrole").text), ["Builds the work", "Helps out"]);
  assert.deepEqual(seats.map((s) => s.one("aos-aw-seatstate").text), ["working on site-02", "idle"]);
  assert.deepEqual(seats.map((s) => s.one("aos-aw-seatline").text), ["builder · stages discuss, plan, execute", "hand · stages plan"]);
  assert.deepEqual(["provider", "model", "effort"].map((k) => select(seats[0], `aos-aw-pick-${k}`).value), ["claude", "claude-sonnet-5", "high"]);
  assert.deepEqual(["provider", "model", "effort"].map((k) => select(seats[1], `aos-aw-pick-${k}`).value), ["codex", "inherit", "low"]);
  assert.deepEqual(select(seats[1], "aos-aw-pick-model").kids.map((o) => o.text), ["inherit", "gpt-5"]);
  const effort = select(seats[1], "aos-aw-pick-effort");
  effort.value = "high";
  effort.fire("change");
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["set:yard:hand:effort", ["set", "yard", "hand", "effort", "high"]]]);
  seats[1].one("aos-aw-seatteam").fire("click");
  assert.deepEqual(p.selects, [["yard", undefined, undefined]]);
  assert.deepEqual(r.find("aos-aw-hostrow").map((e) => [e.attrs.get("data-host"), e.one("aos-aw-hostvia").text, e.one("aos-aw-hostinvoke").text, e.one("aos-aw-hostfile").text]), [
    ["claude", "original", "@agent-team-builder", "/a/agents/team-builder.md"], ["codex", "translated copy", "team-builder", "/c/agents/team-builder.toml"],
  ]);
  assert.equal(r.one("aos-aw-sharechip").text, "on both");
  r.press(/^unshare$/);
  assert.deepEqual(p.shares, [["team-builder", false]]);
  // Its seats' runs (Routines & runs), across teams, and this week's spend; a link to Runs.
  assert.equal(r.one("aos-aw-weekusd").text, "$3.44 this week in teams");
  assert.deepEqual(r.find("aos-aw-runtext").map((e) => e.text), ["Lab · site-01 · ok · claude · $3.44"]);
  r.press(/^Runs →$/);
  assert.deepEqual(p.tabs, ["runs"]);
});

test("settings: pause seat, and Remove from <team> asks first; the lead is offered Remove too and the runtime's refusal shows on its seat", async () => {
  const lab = await team("lab");
  const p = profile(agentRow("team-builder"), [lab, YARD]);
  const seat = p.root.find("aos-aw-seat")[0];
  seat.press(/^Pause seat$/);
  seat.press(/^Remove from Lab$/);
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["pause:lab:builder", ["pause", "lab", "builder"]], ["remove:lab:builder", ["member", "remove", "lab", "builder"]]]);
  assert.equal(p.acts[0].confirm, undefined);
  assert.equal(p.acts[1].confirm?.title, "Remove Builder from Lab?");
  assert.match(p.acts[1].confirm?.message ?? "", /^Builder's block leaves persona\/teams\/lab\/TEAM\.md\. Its agent, team-builder, stays in your agents\./);
  assert.equal(p.acts[1].confirm?.cta, "Remove");
  const busy = profile(agentRow("team-builder"), [lab, YARD], { busy: (k) => k === "pause:lab:builder" || k === "remove:yard:hand" });
  const [b0, b1] = busy.root.find("aos-aw-seat");
  assert.equal(b0.one("aos-aw-pauseseat").text, "Pausing…");
  assert.ok(b0.one("aos-aw-pauseseat").disabled);
  assert.equal(b1.one("aos-aw-remove").text, "Removing…");
  const lead = profile({ ...agentRow("team-builder"), id: "team-lead", name: "team-lead" }, [lab], {
    error: (k) => (k === "remove:lab:lead" ? "the lead cannot be removed; make another member the lead in TEAM.md first" : null),
  });
  const ls = lead.root.one("aos-aw-seat");
  assert.equal(ls.one("aos-aw-lead").text, "lead");
  assert.equal(ls.one("aos-aw-remove").text, "Remove from Lab");
  assert.equal(ls.one("aos-at-error").text, "the lead cannot be removed; make another member the lead in TEAM.md first");
});

test("settings: Seat in… lists the readable teams it is not on; the pick survives a redraw; Seat runs member add", async () => {
  const teams = await fixture();
  const p = profile(agentRow("team-builder"), teams);
  const sel = p.root.one("aos-aw-seatin").select();
  assert.deepEqual(sel.kids.map((o) => o.text), ["pick a team", "Ops"], "not Lab, which it is on, nor the broken team");
  sel.value = "ops";
  sel.fire("change");
  assert.equal(p.ui.seatPick.get("team-builder"), "ops");
  const box2 = p.draw().one("aos-aw-seatin");
  assert.equal(box2.select().value, "ops");
  const seat = box2.all().find((e) => e.tag === "button")!;
  assert.equal(seat.text, "Seat");
  seat.fire("click");
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["seatin:team-builder", ["member", "add", "ops", "team-builder"]]]);
  await settled();
  assert.equal(p.ui.seatPick.has("team-builder"), false, "a seated agent's pick is dropped");
  assert.match(profile(agentRow("odd"), teams).root.one("aos-aw-seatin").text, /named differently from odd.*rename the file to odd\.md/);
  assert.match(profile(agentRow("team-builder"), [YARD]).root.one("aos-aw-seatin").text, /it sits in every team/);
});

test("settings: a bench agent has no seat and no team runs; with sharing off, no share or unshare; read-only shows", async () => {
  const teams = await fixture();
  const r = profile(agentRow("scout"), teams, { sharing: false }).root;
  assert.deepEqual(secs(r), ["seat", "hosts", "runs"]);
  assert.equal(r.find("aos-aw-seat").length, 0);
  assert.match(r.one("aos-aw-sec").text, /seated in no team: it is on the bench/);
  assert.equal(r.one("aos-aw-now").one("aos-aw-nowrest").text, "not running");
  assert.equal(r.one("aos-aw-ro").text, "read-only");
  assert.equal(r.one("aos-aw-sharechip").text, "not shared yet");
  assert.equal(r.all().filter((e) => e.tag === "button" && /^(un)?share$/.test(e.text)).length, 0);
  assert.equal(r.find("aos-aw-weekusd").length, 0);
  assert.equal(r.find("aos-aw-runrow").length, 0);
  profile(agentRow("scout"), teams, { sharing: true }).root.press(/^unshare$/);
  const out = profile({ ...agentRow("scout"), status: "excluded" }, teams, { sharing: true });
  assert.equal(out.root.one("aos-aw-sharechip").text, "not shared");
  out.root.press(/^share$/);
  assert.deepEqual(out.shares, [["scout", true]]);
});

test("settings: a plugin agent is its host pills and HOSTS only; seated in a team (a hand-edited agent:), its NOW and SEAT blocks too", async () => {
  const teams = await fixture();
  const r = profile(agentRow("kit:helper"), teams, { plugin: true }).root;
  assert.deepEqual(secs(r), ["hosts"]);
  for (const cls of ["aos-aw-now", "aos-aw-seat", "aos-aw-seatin", "aos-aw-sharechip", "aos-aw-runsline"]) assert.equal(r.find(cls).length, 0, cls);
  assert.deepEqual(r.find("aos-aw-run").map((b) => b.text), ["❯_ claude"]);
  assert.match(r.one("aos-aw-hostfoot").text, /listed from kit, not copied/);
  const kit = teamFrom({
    id: "kit", disabled: false, markers: [], state: null, board: null, runs: null, channel: null,
    teamMd: "---\nid: kit\nname: Kit\nlead: boss\nmembers:\n  - id: boss\n    name: Boss\n    agent: team-lead\n  - id: helper\n    name: Helper\n    role: Helps out\n    agent: kit:helper\n    provider: claude\n    model: inherit\n    effort: low\n    stage: [plan]\n---\n",
  });
  const p = profile(agentRow("kit:helper"), [kit], { plugin: true });
  assert.deepEqual(secs(p.root), ["seat", "hosts"]);
  const seat = p.root.one("aos-aw-seat");
  assert.equal(seat.attrs.get("data-team"), "kit");
  seat.press(/^Pause seat$/);
  assert.deepEqual(p.acts.map((a) => a.args), [["pause", "kit", "helper"]]);
  for (const cls of ["aos-aw-seatin", "aos-aw-sharechip"]) assert.equal(p.root.find(cls).length, 0, cls);
});

test("settings: a disabled ❯_ says the next agents sync copies the agent only for one of yours waiting to be shared; otherwise why, or nothing", async () => {
  const teams = await fixture();
  const title = (a: AgentRow, sharing: boolean) => {
    const b = profile(a, teams, { hosts: ["claude", "codex"], sharing, plugin: a.origin.scope === "plugin" || a.origin.scope === "config" }).root.find("aos-aw-run").find((x) => x.attrs.get("data-host") === "codex");
    assert.ok(b?.disabled, a.id);
    return b.attrs.get("title");
  };
  assert.equal(title(agentRow("scout"), true), "scout has no Codex file: the next agents sync copies it");
  assert.equal(title(agentRow("scout"), false), "scout has no Codex file", "sharing off: a sync copies nothing");
  assert.equal(title({ ...agentRow("scout"), status: "excluded" }, true), "scout has no Codex file: it is not shared");
  assert.equal(title(agentRow("kit:helper"), true), "helper has no Codex file: it is listed from kit, not copied");
  for (const status of ["invalid", "edited", "differs", "error", "listed"]) assert.equal(title({ ...agentRow("scout"), status }, true), "scout has no Codex file", status);
});

test("a just-made agent (New agent, not in agents.json yet) shows Setting up…, never the no-agent note (C2)", async () => {
  const { ctx } = await harness("gone", { agent: null, settingUp: true });
  const root = draw(ctx);
  assert.deepEqual(sections(root), ["settings"]);
  assert.equal(root.one("aos-ag-settingup").text, "Setting up… its agent file is made, and the agents list is catching up.");
  assert.equal(root.find("aos-aw-noagentnote").length, 0);
  assert.doesNotMatch(root.text, /no agent/);
  // Once listed (or never made here), the panel is the usual one.
  const { ctx: after } = await harness("gone", { agent: null });
  assert.ok(draw(after).find("aos-aw-noagentnote").length > 0);
});

test("settings: a seat whose agent is missing says so, and never calls it missing before the agents list was scanned", async () => {
  const teams = await fixture();
  const p = profile(null, teams, { id: "ops-scout" });
  const r = p.root;
  assert.equal(r.one("aos-aw-noagentnote").text, "no agent: ops-scout is not one of your agents, so this seat cannot run");
  const seat = r.one("aos-aw-seat");
  assert.equal(seat.attrs.get("data-team"), "ops");
  assert.equal(seat.one("aos-aw-seatstate").text, "paused");
  assert.equal(r.find("aos-aw-seatin").length, 0);
  seat.press(/^Resume seat$/);
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["pause:ops:scout", ["resume", "ops", "scout"]]]);
  const unscanned = profile(null, teams, { id: "ops-scout", agents: parseAgents(null) }).root;
  assert.equal(unscanned.one("aos-aw-noagentnote").text, "the agents list is not scanned yet: it fills in on its own (aos agents sync does it now); this seat runs ops-scout");
  assert.doesNotMatch(unscanned.text, /not one of your agents/);
});

test("settings on a Codex-only machine: ❯_ codex alone, disabled with why when the agent has no Codex file; HOSTS says it is not in Codex", async () => {
  const teams = await fixture();
  const r = profile(agentRow("scout"), teams, { hosts: ["codex"], sharing: false }).root;
  assert.deepEqual(r.find("aos-aw-run").map((b) => [b.text, b.disabled]), [["❯_ codex", true]]);
  assert.equal(r.find("aos-aw-run")[0].attrs.get("title"), "scout has no Codex file");
  assert.deepEqual(r.find("aos-aw-hostrow").map((e) => [e.attrs.get("data-host"), e.one("aos-aw-hostvia").text]), [["claude", "original"], ["codex", "not in Codex"]]);
  const b = profile(agentRow("team-builder"), teams, { hosts: ["codex"] });
  b.root.press(/^❯_ codex$/);
  assert.deepEqual(b.starts, [["codex 'Use the team-builder agent.'", "codex"]]);
});

// Thread rows keep the input a turn's start names (lib/agent-run.js: `input`), which the runs read.
test("a run's start row keeps its input row's id", () => {
  const rows: ThreadRow[] = parseThread(JSON.stringify({ schema: 1, id: "s1", ts: "x", kind: "run", from: "a", phase: "start", run: "r", input: "u1" })).rows;
  assert.equal(rows[0].input, "u1");
});
