import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import { Team, readTeams, diskAdapter, teamFrom, memberStatus } from "../../data/teams";
import { parseAgents } from "../../data/agents";
import type { AgentRow, AgentsCache } from "../../data/agents";
import { agentRuns, seatsOf } from "../../data/workspace";
import type { Presets } from "../../data/teamWriter";
import type { SessionHost } from "../../data/aosConfig";
import type { TeamsCtx, TeamsView, Confirm } from "../teams/ui";
import { renderItems } from "./ItemsPane";
import { renderAgent } from "./AgentPane";

// A team's Items and an agent's profile (spec 2026-11-12-agent-workspace-design D8, D11, D12), which move into the Agents
// tab's side panel (agents-chat D16), drawn into a small fake of Obsidian's DOM helpers and driven through the ctx the tab
// hands them, against the shared fixture vault.
const VAULT = path.resolve(__dirname, "../../data/fixtures/teams-vault");
const NOW = new Date("2026-09-20T13:00:00.000Z");

type Opts = { cls?: string; text?: string; attr?: Record<string, string>; href?: string };
type Ev = { key?: string; target?: El };
class El {
  kids: El[] = [];
  cls = new Set<string>();
  attrs = new Map<string, string>();
  own: string;
  disabled = false;
  focused = false;
  value = "";
  private on = new Map<string, ((e: unknown) => void)[]>();
  constructor(public tag: string, o: Opts = {}) {
    for (const c of (o.cls ?? "").split(/\s+/).filter(Boolean)) this.cls.add(c);
    for (const [k, v] of Object.entries(o.attr ?? {})) this.attrs.set(k, v);
    this.own = o.text ?? "";
  }
  createEl(tag: string, o?: Opts): El { const e = new El(tag, o); this.kids.push(e); return e; }
  createDiv(o?: Opts): El { return this.createEl("div", o); }
  createSpan(o?: Opts): El { return this.createEl("span", o); }
  appendText(s: string): void { this.kids.push(new El("#text", { text: s })); }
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
  fire(ev: string, e: Ev = {}): void { for (const fn of this.on.get(ev) ?? []) fn({ preventDefault() {}, stopPropagation() {}, target: this, ...e }); }
  press(label: RegExp): void {
    const b = this.all().find((e) => (e.tag === "button" || e.tag === "a") && label.test(e.text));
    assert.ok(b && !b.disabled, `no enabled ${label}`);
    b.fire("click");
  }
}
const html = (e: El) => e as unknown as HTMLElement;

const AGENTS = parseAgents(JSON.stringify({ schema: 1, agents: [{ id: "team-lead", name: "team-lead", on: {
  claude: { invoke: "@agent-team-lead", run: "claude --agent team-lead" },
  codex: { invoke: "team-lead", run: "codex 'Use the team-lead agent. Ask me what it should work on.'" },
} }] }));

function harness(t: Team, teams: Team[] = [t], o: { hosts?: SessionHost[]; busy?: (k: string) => boolean; agents?: typeof AGENTS } = {}) {
  const acts: { key: string; args: string[]; confirm?: Confirm }[] = [];
  const terms: { cmd: string; host?: SessionHost }[] = [];
  const opened: string[] = [];
  const selects: [string, TeamsView | undefined, string | null | undefined][] = [];
  let renders = 0;
  const ui = {
    team: t.id, view: "activity" as TeamsView, gateUsd: new Map(), budgetUsd: new Map(), openItem: null, showDone: new Set<string>(),
    channelItem: null, drafts: new Map(), addPick: new Map(), activityPages: new Map<string, number>(), seatPick: new Map<string, string>(),
  };
  const c = {
    app: {}, teams, team: t, agents: o.agents ?? AGENTS, hosts: o.hosts ?? ["claude"], presets: null, now: NOW, ui,
    teamCmd: "aos team", hostEnv: { claude: "", codex: "" },
    busy: o.busy ?? (() => false), error: () => null,
    act: async (key: string, args: string[], confirm?: Confirm) => { acts.push({ key, args, confirm }); return true; },
    term: (cmd: string, host?: SessionHost) => { terms.push({ cmd, host }); },
    render: () => { renders++; }, select: (id: string, view?: TeamsView, item?: string | null) => { selects.push([id, view, item]); },
    openFile: (p: string) => { opened.push(p); },
  } as unknown as TeamsCtx;
  return { c, ui, acts, terms, opened, selects, renders: () => renders };
}

/** Lets an act's .then run. */
const settled = () => new Promise<void>((r) => setImmediate(r));

async function fixture(): Promise<Team[]> { return readTeams(diskAdapter(VAULT)); }
async function team(id: string): Promise<Team> {
  const t = (await fixture()).find((x) => x.id === id);
  assert.ok(t, `no ${id} team`);
  return t;
}

/** A team whose channel holds `n` posts, a minute apart, the last one a minute before NOW. */
function chatty(n: number): Team {
  const rows = Array.from({ length: n }, (_, i) => JSON.stringify({
    ts: new Date(NOW.getTime() - (n - i) * 60_000).toISOString(), from: "lead", item: null, kind: i === n - 1 ? "blocker" : "note", text: `post ${i + 1}`,
  }));
  return teamFrom({
    id: "busy", disabled: false, markers: [], state: null, board: null, runs: null, channel: `${rows.join("\n")}\n`,
    teamMd: "---\nid: busy\nname: Busy\nlead: lead\nmembers:\n  - id: lead\n    name: Lead\n    agent: team-lead\n---\n",
  });
}

// ── Items (D8) ──

/** Each list row as "<id> | <title> | <strip cells> | <state> | <who holds it> | <budget>". */
const itemRows = (root: El) => root.find("aos-aw-item").map((r) => [
  r.one("aos-aw-itemid").text, r.one("aos-aw-itemtitle").text,
  r.one("aos-aw-strip").find("aos-aw-seg").map((s) => [...s.cls].find((c) => c.startsWith("is-"))?.slice(3)).join(" "),
  r.one("aos-aw-itemstate").text, r.one("aos-aw-holder").text, r.one("aos-aw-money").text,
].join(" | "));

test("items: a flat list in needs-me order, each row its id, title, stage strip, state, who holds it and budget; done folded last", async () => {
  const lab = await team("lab");
  const h = harness(lab);
  const root = new El("section");
  renderItems(html(root), h.c, "list", () => {});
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
  // The strip names each stage's state for a reader that cannot see its colours.
  assert.equal(first.one("aos-aw-strip").attrs.get("aria-label"), "discuss: gate waiting on you, plan: to do, execute: to do, verify: to do, ship: to do");
  assert.equal(first.one("aos-aw-strip").find("aos-aw-seg")[0].attrs.get("title"), "discuss: gate waiting on you");
  // A live run names who holds it, on which provider, for how long.
  const live = root.find("aos-aw-item")[2].one("aos-aw-live");
  assert.equal(live.attrs.get("title"), "running now: lab-site-02-builder-c, started 2026-09-20T12:50:00.000Z");
  // The done item waits behind its toggle, as the board's done toggle.
  const tog = root.one("aos-aw-donetoggle");
  assert.equal(tog.text, "1 done");
  assert.equal(tog.attrs.get("aria-expanded"), "false");
  tog.fire("click");
  assert.ok(h.ui.showDone.has("list:lab"));
  assert.equal(h.renders(), 1);
  const shown = new El("section");
  renderItems(html(shown), h.c, "list", () => {});
  assert.equal(shown.one("aos-aw-donetoggle").text, "hide 1 done");
  assert.deepEqual(itemRows(shown).slice(3), ["site-00 | Scaffold | done done done done done | done | – | $14.50 / $20"]);
  assert.ok(shown.find("aos-aw-item")[3].cls.has("is-done"));
  shown.one("aos-aw-donetoggle").fire("click");
  assert.ok(!h.ui.showDone.has("list:lab"));
});

test("items: a row opens the item's detail below, Enter does too, and a second click closes it", async () => {
  const lab = await team("lab");
  const h = harness(lab);
  const root = new El("section");
  renderItems(html(root), h.c, "list", () => {});
  assert.equal(root.find("aos-at-detail").length, 0);
  root.find("aos-aw-item")[1].fire("click");
  assert.equal(h.c.ui.openItem, "site-03");
  assert.equal(h.renders(), 1);

  const open = new El("section");
  renderItems(html(open), h.c, "list", () => {});
  const row = open.find("aos-aw-item")[1];
  assert.ok(row.cls.has("is-open"));
  assert.equal(row.attrs.get("aria-expanded"), "true");
  // The detail is today's: facts, the budget editor of an open item, the latest posts, its runs; it sits after the list.
  const d = open.one("aos-at-detail");
  assert.ok(open.kids.indexOf(d) > open.kids.indexOf(open.one("aos-aw-items")), "the detail is below the list");
  assert.equal(d.one("aos-at-detailtitle").text, "Blog");
  assert.deepEqual(d.one("aos-at-facts").kids.filter((x) => x.tag === "dd").map((x) => x.text).slice(0, 3), ["verify · blocked", "Reviewer", "$19.10 spent of $25 · 3 Codex runs"]);
  assert.equal(d.find("aos-at-budget").length, 1);
  assert.equal(d.one("aos-at-posts").find("aos-at-post").length, 1);
  assert.equal(d.one("aos-at-runs").find("aos-inv-row").length, 1);
  // Its posts link goes to the Channel, filtered to the item.
  d.press(/^All posts on this item in Channel$/);
  assert.equal(h.c.ui.channelItem, "site-03");
  assert.deepEqual(h.selects, [["lab", "channel", undefined]]);
  row.fire("click");
  assert.equal(h.c.ui.openItem, null);
  open.find("aos-aw-item")[0].fire("keydown", { key: "Enter" });
  assert.equal(h.c.ui.openItem, "site-01");
  // A pending gate's detail carries its gate card, whose item link lands on Items with the item open.
  const gated = new El("section");
  renderItems(html(gated), h.c, "list", () => {});
  const card = gated.one("aos-at-detail").one("aos-at-gate");
  card.one("aos-at-itemid").fire("click");
  assert.deepEqual(h.selects.at(-1), ["lab", "items", "site-01"]);
});

test("items: the item ui.openItem names shows its detail, a done one folded or not, in list and board mode", async () => {
  const lab = await team("lab");
  const h = harness(lab);
  h.c.ui.openItem = "site-00";
  const list = new El("section");
  renderItems(html(list), h.c, "list", () => {});
  assert.equal(list.find("aos-aw-item").length, 3, "the done item stays folded");
  assert.equal(list.one("aos-at-detail").one("aos-at-detailtitle").text, "Scaffold");
  const board = new El("section");
  renderItems(html(board), h.c, "board", () => {});
  assert.equal(board.one("aos-at-detail").one("aos-at-detailtitle").text, "Scaffold");
  // An id no longer on the board shows no detail.
  h.c.ui.openItem = "gone-01";
  const none = new El("section");
  renderItems(html(none), h.c, "list", () => {});
  assert.equal(none.find("aos-at-detail").length, 0);
});

test("items: board mode is today's board, one column per stage; a card opens the same detail", async () => {
  const lab = await team("lab");
  const h = harness(lab);
  const root = new El("section");
  renderItems(html(root), h.c, "board", () => {});
  assert.equal(root.find("aos-aw-items").length, 0);
  assert.deepEqual(root.find("aos-at-colhead").map((c) => c.kids[0].text), ["DISCUSS", "PLAN", "EXECUTE", "VERIFY", "SHIP"]);
  root.find("aos-at-card").find((c) => c.one("aos-at-itemid").text === "site-02")!.fire("click");
  assert.equal(h.c.ui.openItem, "site-02");
});

test("items: an item whose gate is not pending is an ordinary open item, ranked with the open ones", () => {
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
  renderItems(html(root), harness(t).c, "list", () => {});
  assert.deepEqual(itemRows(root), [
    "a-03 | Working one | done current todo todo todo | working | Lead | $1 / $5",
    "a-02 | Decided gate | done current todo todo todo | open | Lead | $1 / $5",
    "a-01 | Paused one | done current todo todo todo | paused | Lead | $1 / $5",
  ]);
  assert.ok(root.find("aos-aw-item")[1].one("aos-aw-itemstate").cls.has("is-neutral"));
  assert.equal(root.find("aos-aw-donetoggle").length, 0, "nothing done, no toggle");
});

test("items: an empty board says how items arrive, in list and board mode", () => {
  const quiet = chatty(1);
  const list = new El("section");
  renderItems(html(list), harness(quiet).c, "list", () => {});
  assert.equal(list.find("aos-aw-item").length, 0);
  assert.equal(list.one("aos-aw-empty").text, "No work items yet. The lead adds them with aos team put: tell Lead what to build in Channel.");
  const board = new El("section");
  renderItems(html(board), harness(quiet).c, "board", () => {});
  assert.equal(board.one("aos-at-emptyline").text, "No work items yet. The lead adds them with aos team put: tell Lead what to build in Channel.");
});

// ── an agent's profile (D11, D12) ──

const PRESETS: Presets = {
  provider: ["claude", "codex", "opposite"], model: ["inherit", "claude-sonnet-5", "gpt-5"], effort: ["inherit", "low", "medium", "high"],
  models: { claude: ["claude-sonnet-5"], codex: ["gpt-5"] },
};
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

/** renderAgent as the tab calls it: the seats and runs from the teams, every team's ctx sharing one log of acts. */
function profile(agent: AgentRow | null, teams: Team[], o: {
  hosts?: SessionHost[]; member?: { team: Team; id: string }; agents?: AgentsCache; presets?: Presets | null; sharing?: boolean;
  busy?: (k: string) => boolean; error?: (k: string) => string | null;
} = {}) {
  const agents = o.agents ?? PROFILE;
  const base = harness(teams[0], teams, { agents, hosts: o.hosts, busy: o.busy });
  const shares: [string, boolean][] = [];
  const runs: [string, SessionHost][] = [];
  let runsOpened = 0;
  const ctxFor = (t: Team) => ({ ...base.c, team: t, presets: o.presets === undefined ? PRESETS : o.presets, ...(o.error ? { error: o.error } : {}) }) as TeamsCtx;
  const m = o.member;
  const seats = agent ? seatsOf(teams, agent.id) : m ? memberStatus(m.team).filter((x) => x.id === m.id).map((member) => ({ team: m.team, member })) : [];
  const draw = () => {
    const root = new El("section");
    renderAgent(html(root), {
      agent, member: m ?? null, seats, runs: agent ? agentRuns(teams, agent.id, NOW) : { runs: [], weekUsd: 0 }, ctxFor, hosts: o.hosts ?? ["claude"], teams,
      share: (r, on) => { shares.push([r.id, on]); }, run: (cmd, h) => { runs.push([cmd, h]); },
      sharing: o.sharing ?? agents.sync.on, openRuns: () => { runsOpened++; },
    });
    return root;
  };
  return { root: draw(), draw, ...base, shares, runs, runsOpened: () => runsOpened };
}
const select = (box: El, cls: string): El => { const s = box.one(cls).all().find((e) => e.tag === "select"); assert.ok(s, `no select in .${cls}`); return s; };
const secs = (root: El) => root.find("aos-aw-sec").map((s) => s.attrs.get("data-sec"));

test("agent profile: the header's host pills, ❯_ per enabled host, ⧉ and open; NOW; one SEAT block per team; HOSTS; recent runs and the week's spend", async () => {
  const lab = await team("lab");
  const p = profile(agentRow("team-builder"), [lab, YARD], { hosts: ["claude", "codex"] });
  const r = p.root;
  assert.equal(r.one("aos-aw-panetitle").text, "team-builder");
  assert.deepEqual(r.find("aos-aw-hostpill").map((e) => [e.text, e.cls.has("is-on")]), [["claude", true], ["codex", true]]);
  assert.equal(r.one("aos-aw-agentdesc").text, "Builds the work.");
  assert.deepEqual(r.find("aos-aw-run").map((b) => [b.text, b.disabled]), [["❯_ claude", false], ["❯_ codex", false]]);
  r.press(/^❯_ codex$/);
  assert.deepEqual(p.runs, [["codex 'Use the team-builder agent.'", "codex"]]);
  assert.equal(r.one("aos-aw-copy").attrs.get("title"), "copy @agent-team-builder");
  assert.equal(r.one("aos-aw-open").attrs.get("title"), "Open /a/agents/team-builder.md");
  assert.deepEqual(secs(r), ["seat", "hosts", "runs"]);
  // NOW: the lab seat's live run, with its age.
  const now = r.one("aos-aw-now");
  assert.deepEqual(now.find("aos-aw-whoname").map((e) => e.text), ["Lab"]);
  assert.equal(now.one("aos-aw-whoitem").text, "site-02 · claude · 10m");
  // SEAT: one block per team, its team, role, state and stages; the pickers hold each seat's own values.
  const seats = r.find("aos-aw-seat");
  assert.deepEqual(seats.map((s) => s.attrs.get("data-team")), ["lab", "yard"]);
  assert.deepEqual(seats.map((s) => s.one("aos-aw-seatteam").text), ["Lab", "Yard"]);
  assert.deepEqual(seats.map((s) => s.one("aos-aw-seatrole").text), ["Builds the work", "Helps out"]);
  assert.deepEqual(seats.map((s) => s.one("aos-aw-seatstate").text), ["working on site-02", "idle"]);
  assert.deepEqual(seats.map((s) => s.one("aos-aw-seatline").text), ["builder · stages discuss, plan, execute", "hand · stages plan"]);
  assert.deepEqual(["provider", "model", "effort"].map((k) => select(seats[0], `aos-aw-pick-${k}`).value), ["claude", "claude-sonnet-5", "high"]);
  assert.deepEqual(["provider", "model", "effort"].map((k) => select(seats[1], `aos-aw-pick-${k}`).value), ["codex", "inherit", "low"]);
  // A Codex seat's model picker offers only what Codex runs.
  assert.deepEqual(select(seats[1], "aos-aw-pick-model").kids.map((o) => o.text), ["inherit", "gpt-5"]);
  const effort = select(seats[1], "aos-aw-pick-effort");
  effort.value = "high";
  effort.fire("change");
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["set:yard:hand:effort", ["set", "yard", "hand", "effort", "high"]]]);
  // The team's name selects the team.
  seats[1].one("aos-aw-seatteam").fire("click");
  assert.deepEqual(p.selects, [["yard", undefined, undefined]]);
  // HOSTS: each side's file, original or translated copy, how to reach it; the share chip and unshare.
  assert.deepEqual(r.find("aos-aw-hostrow").map((e) => [e.attrs.get("data-host"), e.one("aos-aw-hostvia").text, e.one("aos-aw-hostinvoke").text, e.one("aos-aw-hostfile").text]), [
    ["claude", "original", "@agent-team-builder", "/a/agents/team-builder.md"], ["codex", "translated copy", "team-builder", "/c/agents/team-builder.toml"],
  ]);
  assert.equal(r.one("aos-aw-sharechip").text, "on both");
  r.press(/^unshare$/);
  assert.deepEqual(p.shares, [["team-builder", false]]);
  // RECENT RUNS: its seats' runs across teams, this week's spend, a link to Runs.
  assert.equal(r.one("aos-aw-weekusd").text, "$3.44 this week");
  assert.deepEqual(r.find("aos-aw-runtext").map((e) => e.text), ["Lab · site-01 · ok · claude · $3.44"]);
  r.press(/^Runs →$/);
  assert.equal(p.runsOpened(), 1);
});

test("agent profile: pause seat, and Remove from <team> asks first; the lead is offered Remove too and the runtime's refusal shows on its seat", async () => {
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
  // Busy, the buttons say so.
  const busy = profile(agentRow("team-builder"), [lab, YARD], { busy: (k) => k === "pause:lab:builder" || k === "remove:yard:hand" });
  const [b0, b1] = busy.root.find("aos-aw-seat");
  assert.equal(b0.one("aos-aw-pauseseat").text, "Pausing…");
  assert.ok(b0.one("aos-aw-pauseseat").disabled);
  assert.equal(b1.one("aos-aw-remove").text, "Removing…");
  // The lead: Remove is offered, and what the runtime says comes back on its seat.
  const lead = profile({ ...agentRow("team-builder"), id: "team-lead", name: "team-lead" }, [lab], {
    error: (k) => (k === "remove:lab:lead" ? "the lead cannot be removed; make another member the lead in TEAM.md first" : null),
  });
  const ls = lead.root.one("aos-aw-seat");
  assert.equal(ls.one("aos-aw-lead").text, "lead");
  assert.equal(ls.one("aos-aw-remove").text, "Remove from Lab");
  assert.equal(ls.one("aos-at-error").text, "the lead cannot be removed; make another member the lead in TEAM.md first");
});

test("agent profile: Seat in… lists the readable teams it is not on; the pick survives a redraw; Seat runs member add", async () => {
  const teams = await fixture();
  const p = profile(agentRow("team-builder"), teams);
  const box = p.root.one("aos-aw-seatin");
  const sel = box.all().find((e) => e.tag === "select")!;
  assert.deepEqual(sel.kids.map((o) => o.text), ["pick a team", "Ops"], "not Lab, which it is on, nor the broken team");
  const go = () => p.root.one("aos-aw-seatin").all().find((e) => e.tag === "button")!;
  assert.ok(go().disabled, "nothing picked yet");
  sel.value = "ops";
  sel.fire("change");
  assert.equal(p.ui.seatPick.get("team-builder"), "ops");
  const again = p.draw();
  const box2 = again.one("aos-aw-seatin");
  assert.equal(box2.all().find((e) => e.tag === "select")!.value, "ops");
  const seat = box2.all().find((e) => e.tag === "button")!;
  assert.equal(seat.text, "Seat");
  assert.ok(!seat.disabled);
  seat.fire("click");
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["seatin:team-builder", ["member", "add", "ops", "team-builder"]]]);
  await settled();
  assert.equal(p.ui.seatPick.has("team-builder"), false, "a seated agent's pick is dropped");
  // An agent whose file is named otherwise cannot be seated, and is told why; one on every team says so.
  assert.match(profile(agentRow("odd"), teams).root.one("aos-aw-seatin").text, /named differently from odd.*rename the file to odd\.md/);
  assert.match(profile(agentRow("team-builder"), [YARD]).root.one("aos-aw-seatin").text, /it sits in every team/);
});

test("agent profile: a bench agent has no seat and no runs; with sharing off, no share or unshare; read-only shows", async () => {
  const teams = await fixture();
  const p = profile(agentRow("scout"), teams, { sharing: false });
  const r = p.root;
  assert.deepEqual(secs(r), ["seat", "hosts", "runs"]);
  assert.equal(r.find("aos-aw-seat").length, 0);
  assert.match(r.one("aos-aw-sec").text, /seated in no team: it is on the bench/);
  assert.equal(r.one("aos-aw-now").one("aos-aw-nowrest").text, "not running");
  assert.equal(r.one("aos-aw-ro").text, "read-only");
  assert.equal(r.one("aos-aw-sharechip").text, "not shared yet");
  assert.equal(r.all().filter((e) => e.tag === "button" && /^(un)?share$/.test(e.text)).length, 0);
  assert.equal(r.one("aos-aw-weekusd").text, "$0 this week");
  assert.equal(r.find("aos-aw-runrow").length, 0);
  // Sharing on, a pending agent can be unshared; an excluded one shared.
  profile(agentRow("scout"), teams, { sharing: true }).root.press(/^unshare$/);
  const out = profile({ ...agentRow("scout"), status: "excluded" }, teams, { sharing: true });
  assert.equal(out.root.one("aos-aw-sharechip").text, "not shared");
  out.root.press(/^share$/);
  assert.deepEqual(out.shares, [["scout", true]]);
});

test("agent profile: a plugin agent is the header and HOSTS only, with no SEAT, Seat in… or share chip", async () => {
  const teams = await fixture();
  const r = profile(agentRow("kit:helper"), teams).root;
  assert.equal(r.one("aos-aw-panetitle").text, "helper");
  assert.equal(r.one("aos-aw-source").text, "kit");
  assert.deepEqual(secs(r), ["hosts"]);
  for (const cls of ["aos-aw-now", "aos-aw-seat", "aos-aw-seatin", "aos-aw-sharechip", "aos-aw-runsline"]) assert.equal(r.find(cls).length, 0, cls);
  assert.equal(r.all().filter((e) => e.tag === "button" && /^(un)?share$/.test(e.text)).length, 0);
  assert.deepEqual(r.find("aos-aw-run").map((b) => b.text), ["❯_ claude"]);
  assert.match(r.one("aos-aw-hostfoot").text, /listed from kit, not copied/);
});

test("agent profile: a plugin agent seated in a team (a hand-edited agent:) gets NOW and its SEAT blocks; never Seat in… or the share chip", async () => {
  const kit = teamFrom({
    id: "kit", disabled: false, markers: [], state: null, board: null, runs: null, channel: null,
    teamMd: "---\nid: kit\nname: Kit\nlead: boss\nmembers:\n  - id: boss\n    name: Boss\n    agent: team-lead\n  - id: helper\n    name: Helper\n    role: Helps out\n    agent: kit:helper\n    provider: claude\n    model: inherit\n    effort: low\n    stage: [plan]\n---\n",
  });
  const p = profile(agentRow("kit:helper"), [kit]);
  const r = p.root;
  assert.deepEqual(secs(r), ["seat", "hosts"]);
  assert.equal(r.one("aos-aw-now").one("aos-aw-nowrest").text, "not running");
  const seat = r.one("aos-aw-seat");
  assert.equal(seat.attrs.get("data-team"), "kit");
  assert.equal(seat.one("aos-aw-seatrole").text, "Helps out");
  assert.deepEqual(["provider", "model", "effort"].map((k) => select(seat, `aos-aw-pick-${k}`).value), ["claude", "inherit", "low"]);
  seat.press(/^Pause seat$/);
  seat.press(/^Remove from Kit$/);
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["pause:kit:helper", ["pause", "kit", "helper"]], ["remove:kit:helper", ["member", "remove", "kit", "helper"]]]);
  for (const cls of ["aos-aw-seatin", "aos-aw-sharechip", "aos-aw-runsline"]) assert.equal(r.find(cls).length, 0, cls);
  assert.equal(r.all().filter((e) => e.tag === "button" && /^(un)?share$/.test(e.text)).length, 0);
  assert.match(r.one("aos-aw-hostfoot").text, /listed from kit, not copied/);
  // Seated nowhere, it is the header and HOSTS only.
  assert.deepEqual(secs(profile(agentRow("kit:helper"), [YARD]).root), ["hosts"]);
});

test("agent profile: a disabled ❯_ says sync now copies the agent only for one of yours waiting to be shared; otherwise why, or nothing", async () => {
  const teams = await fixture();
  const title = (a: AgentRow, sharing: boolean) => {
    const b = profile(a, teams, { hosts: ["claude", "codex"], sharing }).root.find("aos-aw-run").find((x) => x.attrs.get("data-host") === "codex");
    assert.ok(b?.disabled, a.id);
    return b.attrs.get("title");
  };
  assert.equal(title(agentRow("scout"), true), "scout has no Codex file: sync now copies it");
  assert.equal(title(agentRow("scout"), false), "scout has no Codex file", "sharing off: sync now copies nothing");
  assert.equal(title({ ...agentRow("scout"), status: "excluded" }, true), "scout has no Codex file: it is not shared");
  assert.equal(title(agentRow("kit:helper"), true), "helper has no Codex file: it is listed from kit, not copied");
  assert.equal(title({ ...agentRow("kit:helper"), origin: { ...agentRow("kit:helper").origin, scope: "config", plugin: null } }, true), "helper has no Codex file: it is listed from config.toml, not copied");
  for (const status of ["invalid", "edited", "differs", "error", "listed"]) assert.equal(title({ ...agentRow("scout"), status }, true), "scout has no Codex file", status);
});

test("a member whose agent is missing: its seat with \"no agent\"; before the agents list is scanned it never says the agent is missing", async () => {
  const teams = await fixture();
  const ops = teams.find((t) => t.id === "ops")!;
  const p = profile(null, teams, { member: { team: ops, id: "scout" } });
  const r = p.root;
  assert.equal(r.one("aos-aw-panetitle").text, "Scout");
  assert.equal(r.one("aos-aw-noagentnote").text, "no agent: ops-scout is not one of your agents, so this seat cannot run");
  assert.deepEqual(secs(r), ["seat"]);
  const seat = r.one("aos-aw-seat");
  assert.equal(seat.attrs.get("data-team"), "ops");
  assert.equal(seat.one("aos-aw-seatstate").text, "paused");
  assert.equal(r.find("aos-aw-seatin").length, 0);
  seat.press(/^Resume seat$/);
  assert.deepEqual(p.acts.map((a) => [a.key, a.args]), [["pause:ops:scout", ["resume", "ops", "scout"]]]);
  // Its team is paused: the lead's seat says so, and is not itself paused.
  const chief = profile(null, teams, { member: { team: ops, id: "chief" } }).root.one("aos-aw-seat");
  assert.equal(chief.one("aos-aw-seatstate").text, "paused with its team");
  assert.equal(chief.one("aos-aw-pauseseat").text, "Pause seat");
  // No agents list yet: the seat, and a note that never calls the agent missing.
  const unscanned = profile(null, teams, { member: { team: ops, id: "scout" }, agents: parseAgents(null) }).root;
  assert.equal(unscanned.one("aos-aw-noagentnote").text, "the agents list is not scanned yet — sync now builds it; this seat runs ops-scout");
  assert.doesNotMatch(unscanned.text, /not one of your agents/);
  assert.equal(unscanned.find("aos-aw-seat").length, 1);
});

test("agent profile on a Codex-only machine: ❯_ codex alone, disabled with why when the agent has no Codex file; HOSTS says it is not in Codex", async () => {
  const teams = await fixture();
  const r = profile(agentRow("scout"), teams, { hosts: ["codex"], sharing: false }).root;
  const runs = r.find("aos-aw-run");
  assert.deepEqual(runs.map((b) => [b.text, b.disabled]), [["❯_ codex", true]]);
  assert.equal(runs[0].attrs.get("title"), "scout has no Codex file");
  assert.deepEqual(r.find("aos-aw-hostrow").map((e) => [e.attrs.get("data-host"), e.one("aos-aw-hostvia").text]), [["claude", "original"], ["codex", "not in Codex"]]);
  // The builder has its Codex copy: ❯_ codex runs it.
  const b = profile(agentRow("team-builder"), teams, { hosts: ["codex"] });
  b.root.press(/^❯_ codex$/);
  assert.deepEqual(b.runs, [["codex 'Use the team-builder agent.'", "codex"]]);
});
