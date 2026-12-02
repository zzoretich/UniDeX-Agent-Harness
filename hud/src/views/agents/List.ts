// List.ts — the Agents tab's list (spec 2026-11-29-agents-chat D4, D5, D17, D19, D32): the Chief of Staff's hero card on
// top (its name, the CHIEF OF STAFF tag, what it does, what it needs from you), the All · Needs you · Working chips, then
// AGENTS (its team's members and the agents seated nowhere, a thread whose agent is gone dim), GROUPS, every other team
// folded under its name with its lead first, and the plugin agents folded, read-only. Each row: the agent's colour, its
// ring as the status light (blue working, violet needs you, red a turn that failed), its name and its last line, or
// Needs you · <what>. ↑↓ walk the hero, the rows and the folds; Enter selects a row (on a fold it folds or opens it); →
// opens a fold (on an open one it steps in); ← folds an open one (on a seat it goes up to its team). A group's row (spec
// §4.6, ruling H1) stacks its faces, the Chief of Staff's first, and reads its last line as speaker: text; a GROUP.md that
// would not parse is a dim row with why. + New agent, + New group and + New team sit at the list's foot, outside the tree.
// The tab owns the state and redraws on each ask. No runtime import of obsidian here, so the list is unit-tested in a fake
// DOM.
import { ListModel, ListRow, PERSONA_ID, TeamGroup, colourOf, needsYou } from "../../data/agentThreads";
import { TEAMS_DIR } from "../../data/teams";
import { errorLine, since } from "../teams/ui";

export type ListFilter = "all" | "needs" | "working";
export const FILTERS: readonly { id: ListFilter; label: string }[] = [
  { id: "all", label: "All" }, { id: "needs", label: "Needs you" }, { id: "working", label: "Working" },
];

/** A row's key: an agent's id (the Chief of Staff's is `persona`), `group:<id>` for a group chat, `plugin:<id>` for a
 *  plugin agent or a config.toml role (an agent id never holds a colon). */
export const groupKey = (id: string): string => `group:${id}`;
export const pluginKey = (id: string): string => `plugin:${id}`;
/** A fold's key: `team:<id>` for a team, or the plugin agents'. */
export const teamFold = (id: string): string => `team:${id}`;
export const PLUGINS_FOLD = "plugins";

/** What the tab hands the list: its model, the row shown, the chip, the folds open, and how to ask for a change. */
export interface AgentsCtx {
  model: ListModel;
  /** The key of the row whose chat is shown. */
  selected: string | null;
  filter: ListFilter;
  /** The folds open now: every team and the plugin agents start folded (D4). */
  open: ReadonlySet<string>;
  now: Date;
  select(key: string): void;
  setFilter(f: ListFilter): void;
  toggle(fold: string): void;
  /** + New team, when the tab offers it. */
  newTeam?(): void;
  /** + New agent (D18), when the tab offers it. */
  newAgent?(): void;
  /** + New group (H4), when the tab offers it. */
  newGroup?(): void;
  /** The Chief of Staff off (D19): Turn on (`aos persona on`, its run busy or refused) and Set up… (`aos persona` in a Code
   *  terminal), when the tab offers them. */
  persona?: { busy: boolean; error: string | null; on(): void; setUp(): void };
  /** Opens a vault file (a broken team's TEAM.md, to repair it), when the tab offers it. */
  openFile?(vaultPath: string): void;
}

/** A row's key in the list. */
export function rowKey(m: ListModel, r: ListRow): string {
  return m.groups.includes(r) ? groupKey(r.id) : m.plugins.includes(r) ? pluginKey(r.id) : r.id;
}

/** The row a key names, wherever it is listed: the hero, AGENTS, a team, GROUPS or the plugin agents. */
export function findRow(m: ListModel, key: string): ListRow | null {
  if (key === PERSONA_ID) return m.hero;
  if (key.startsWith("group:")) return m.groups.find((r) => groupKey(r.id) === key) ?? null;
  if (key.startsWith("plugin:")) return m.plugins.find((r) => pluginKey(r.id) === key) ?? null;
  return m.agents.find((r) => r.id === key) ?? m.teams.flatMap((t) => t.rows).find((r) => r.id === key) ?? null;
}

/**
 * Agents New agent made that agents.json does not list yet (the tab's background `aos agents sync` lists them): each is
 * in the list at once, in AGENTS by its id when it has no row yet, so its chat can be selected before its first message
 * is sent, and a row it has (its thread, a seat in the Chief of Staff's team) is never called gone. Changes `m` in place.
 */
export function withMade(m: ListModel, made: ReadonlySet<string>): void {
  if (!made.size) return;
  const rows = [...m.agents, ...m.teams.flatMap((t) => t.rows)];
  for (const r of rows) if (r.noAgent && made.has(r.id)) r.noAgent = false;
  for (const id of made) {
    if (rows.some((r) => r.id === id)) continue;
    m.agents.push({
      id, name: id, about: "", colour: colourOf({ id }), status: "idle", needs: null, since: null, last: null, lastKind: null, lastTs: null,
      cards: 0, gates: 0, host: null, held: false, queued: 0, stalled: false, readOnly: false, noAgent: false, lead: false,
    });
  }
}

/** A team's fold and the fold of every team above it, the team's own first. */
function teamFolds(m: ListModel, id: string): string[] {
  const byId = new Map(m.teams.map((g) => [g.team.id, g.team]));
  const out: string[] = [];
  for (let t = byId.get(id); t && !out.includes(teamFold(t.id)); t = t.parent ? byId.get(t.parent) : undefined) out.push(teamFold(t.id));
  return out;
}

/** What a link selects: the row's key (null keeps the one shown), the folds to open so it is in view, and a chip. */
export interface LinkTarget { key: string | null; open: string[]; filter?: ListFilter }

/** A team's row: the Chief of Staff for its own team (D30), else its lead's seat with its fold and those above it open
 *  (D16: a team's work lives in its lead's chat and panel). */
function teamTarget(m: ListModel, id: string): LinkTarget {
  if (m.hero.team === id) return { key: PERSONA_ID, open: [] };
  const g = m.teams.find((x) => x.team.id === id);
  if (!g) return { key: null, open: [] };
  return { key: g.rows.find((r) => r.lead)?.id ?? null, open: teamFolds(m, id) };
}

/**
 * The row a link asks for (WorkbenchView.open's node and pane): "agent:<id>" that agent, its team's folds opened when it
 * sits only in a folded team; "team:<id>" the team's lead (teamTarget); "needs" the Needs you chip and the agent that has
 * waited longest; "group:<id>" that group's chat (H5); a tour step's pane by kind ("chief" the Chief of Staff, home); a
 * link that names nothing (a gate in the status bar) the agent that has waited longest on you (D17).
 */
export function linkTarget(m: ListModel, want: { node: string | null; pane: string | null }, o: { answered?: boolean } = {}): LinkTarget {
  const oldest = needsYou(m)[0];
  const { node, pane } = want;
  if (node?.startsWith("agent:")) {
    const id = node.slice("agent:".length);
    if (!findRow(m, id)) return { key: null, open: [] };
    if (id === PERSONA_ID || m.agents.some((r) => r.id === id)) return { key: id, open: [] };
    const g = m.teams.find((x) => x.rows.some((r) => r.id === id));
    return { key: id, open: g ? teamFolds(m, g.team.id) : [] };
  }
  if (node?.startsWith("team:")) return teamTarget(m, node.slice("team:".length));
  // A group is listed from `aos agent list --json`: once that has answered (`answered`), a link to none is the Chief of Staff's.
  if (node?.startsWith("group:")) return { key: findRow(m, node) ? node : o.answered ? PERSONA_ID : null, open: [] };
  if (node === "needs" || pane === "needs") return { key: oldest ? rowKey(m, oldest) : null, open: [], filter: "needs" };
  if (pane === "chief") return { key: PERSONA_ID, open: [] };
  if (pane === "team") return m.teams[0] ? teamTarget(m, m.teams[0].team.id) : { key: PERSONA_ID, open: [] };
  if (pane === "agent") return { key: m.agents[0]?.id ?? null, open: [] };
  return { key: !node && !pane && oldest ? rowKey(m, oldest) : null, open: [] };
}

/** Whether a link waits for `aos agent list --json`'s first answer (T11): a "group:<id>" link names a row that exists only
 *  once that answer has set the groups, so until it is in (or has failed) the link stays pending instead of being dropped. */
export function linkPending(want: { node: string | null }, answered: boolean): boolean {
  return !!want.node?.startsWith("group:") && !answered;
}

/** How the tab was last brought up (AgentsTab.want). */
export interface WantLink { via: "rail" | "link"; node: string | null; pane: string | null }

/** What settling a visit does (T11): the want that stays (a group link waits for the list's first answer), and the link's
 *  target to apply now, if any. */
export function settleWant(m: ListModel, want: WantLink | null, answered: boolean): { want: WantLink | null; target: LinkTarget | null } {
  if (want?.via === "link" && linkPending(want, answered)) return { want, target: null };
  return { want: null, target: want?.via === "link" ? linkTarget(m, want, { answered }) : null };
}

/** A row the user picks cancels a link still waiting for the list's answer (M2): it must not override the pick. */
export function cancelPending(want: WantLink | null): WantLink | null {
  return want?.via === "link" && linkPending(want, false) ? null : want;
}

/** The agents whose turn runs now, each once, in list order. */
function working(m: ListModel): ListRow[] {
  const seen = new Set<string>();
  return [m.hero, ...m.agents, ...m.groups, ...m.teams.flatMap((t) => t.rows)].filter((r) => {
    const k = rowKey(m, r);
    if (r.status !== "working" || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** One stop of the keyboard walk: the hero, a row or a fold, with its key and where it sits; `activate` is what Enter
 *  does on a stop that is no chat (a broken team's Open TEAM.md). */
interface Stop { el: HTMLElement; key: string; level: number; fold: boolean; open: boolean; expandable: boolean; activate?: () => void }

export function renderList(host: HTMLElement, ctx: AgentsCtx): void {
  host.empty();
  const m = ctx.model;
  const stops: Stop[] = [];
  hero(host, ctx, stops);
  chips(host, ctx);

  const shown = ctx.filter === "needs" ? needsYou(m) : ctx.filter === "working" ? working(m) : null;
  if (shown) {
    // A chip lists every agent it names, flat, past the folds; the hero stays the card on top.
    const rows = shown.filter((r) => r !== m.hero);
    if (!rows.length) host.createDiv({ cls: "aos-ag-empty", text: ctx.filter === "needs" ? "Nothing waits on you." : "No agent is working." });
    else {
      const tree = rowsBox(host);
      for (const r of rows) row(tree, ctx, r, rowKey(m, r), 1, stops);
    }
  } else {
    const tree = rowsBox(host);
    tree.createDiv({ cls: "aos-ag-sec", text: "AGENTS", attr: { "aria-hidden": "true" } });
    if (!m.agents.length) tree.createDiv({ cls: "aos-ag-none", text: "No agents yet", attr: { "aria-hidden": "true" } });
    for (const r of m.agents) row(tree, ctx, r, r.id, 1, stops);
    tree.createDiv({ cls: "aos-ag-sec", text: "GROUPS", attr: { "aria-hidden": "true" } });
    if (!m.groups.length) tree.createDiv({ cls: "aos-ag-none aos-ag-nogroups", text: "No groups yet: + New group makes one, led by the Chief of Staff.", attr: { "aria-hidden": "true" } });
    for (const r of m.groups) row(tree, ctx, r, groupKey(r.id), 1, stops);
    teams(tree, ctx, stops);
    if (m.plugins.length) fold(tree, ctx, { key: PLUGINS_FOLD, name: "Plugin agents", depth: 0, rows: m.plugins, keyOf: (r) => pluginKey(r.id), expandable: true }, stops);
  }
  listActs(host, ctx);

  // One tab stop for the walk: the selected row (its first, when an agent is listed twice), else the hero.
  const stop = stops.find((s) => !s.fold && s.key === ctx.selected) ?? stops[0];
  for (const s of stops) s.el.setAttr("tabindex", s === stop ? "0" : "-1");
  host.onkeydown = (e: KeyboardEvent) => walk(e, stops, ctx);
}

/** The list's foot, under every chip: + New agent (D4, D18), + New group (H1, H4) and + New team, each when the tab
 *  offers it; outside the tree, where a button is valid ARIA. */
function listActs(host: HTMLElement, ctx: AgentsCtx): void {
  if (!ctx.newAgent && !ctx.newTeam && !ctx.newGroup) return;
  const acts = host.createDiv({ cls: "aos-ag-listacts" });
  if (ctx.newAgent) {
    const b = acts.createEl("button", {
      cls: "aos-ag-btn aos-ag-newagentbtn", text: "+ New agent",
      attr: { type: "button", title: "Make an agent: it asks for its job in its chat", "data-tour": "agents-new" },
    });
    b.addEventListener("click", () => ctx.newAgent?.());
  }
  if (ctx.newGroup) {
    const b = acts.createEl("button", {
      cls: "aos-ag-btn aos-ag-newgroupbtn", text: "+ New group",
      attr: { type: "button", title: "Make a group chat of your agents, led by the Chief of Staff", "data-tour": "agents-groups" },
    });
    b.addEventListener("click", () => ctx.newGroup?.());
  }
  if (ctx.newTeam) {
    const b = acts.createEl("button", { cls: "aos-ag-btn", text: "+ New team", attr: { type: "button", title: "Make a team with a lead you pick" } });
    b.addEventListener("click", () => ctx.newTeam?.());
  }
}

/** The tree the rows and folds sit in. */
function rowsBox(host: HTMLElement): HTMLElement {
  return host.createDiv({ cls: "aos-ag-rows", attr: { role: "tree", "aria-label": "Agents" } });
}

function walk(e: KeyboardEvent, stops: Stop[], ctx: AgentsCtx): void {
  const i = stops.findIndex((s) => s.el === e.target);
  if (i < 0) return;
  const s = stops[i];
  const go = (j: number): void => { if (j >= 0 && j < stops.length) stops[j].el.focus(); };
  const parent = (): number => {
    for (let j = i - 1; j >= 0; j--) if (stops[j].level < s.level) return j;
    return -1;
  };
  switch (e.key) {
    case "ArrowDown": go(i + 1); break;
    case "ArrowUp": go(i - 1); break;
    case "Home": go(0); break;
    case "End": go(stops.length - 1); break;
    case "ArrowRight":
      if (s.fold && s.expandable && !s.open) ctx.toggle(s.key);
      else if (s.fold && s.open) go(i + 1);
      break;
    case "ArrowLeft":
      if (s.fold && s.open) ctx.toggle(s.key);
      else go(parent());
      break;
    case "Enter":
    case " ":
      if (s.activate) s.activate();
      else if (!s.fold) ctx.select(s.key);
      else if (s.expandable) ctx.toggle(s.key);
      break;
    default: return;
  }
  e.preventDefault();
}

/** An avatar (D5): the agent's colour, its initial (the Chief of Staff's star), the ring its status lights. */
export function avatar(host: HTMLElement, colour: string, text: string, status: ListRow["status"], chief = false): void {
  // Which accent it is (--udx-chart-N), so the stylesheet can pick initials that read on it in each theme.
  const accent = /--udx-chart-(\d)\b/.exec(colour)?.[1];
  const av = host.createSpan({ cls: `aos-ag-avatar is-${status}${chief ? " is-chief" : ""}`, text, attr: { "aria-hidden": "true", ...(accent ? { "data-accent": accent } : {}) } });
  av.style.setProperty("--aos-ag-colour", colour);
}

export const initial = (name: string): string => (Array.from(name.trim())[0] ?? "?").toUpperCase();
/** A group row's faces shown: three at most, the lead's first; the rest are +N. */
const FACES_SHOWN = 3;
const STATUS_WORD: Record<ListRow["status"], string> = { working: "working", needs: "needs you", idle: "", error: "its last turn failed" };

/** The Chief of Staff's hero card (D4): its name and tag, what it does, and what it needs from you, or its last line.
 *  Off (D19): it says so and needs nothing of you here, its gates waiting on their leads (D32). */
function hero(host: HTMLElement, ctx: AgentsCtx, stops: Stop[]): void {
  const h = ctx.model.hero;
  const on = ctx.selected === PERSONA_ID;
  const label = [h.name, "Chief of Staff", h.off ? "off" : "", h.needs ? `needs you: ${h.needs}` : STATUS_WORD[h.status]].filter(Boolean).join(", ");
  const card = host.createDiv({
    cls: `aos-ag-hero is-${h.status}${on ? " is-selected" : ""}${h.off ? " is-off" : ""}`,
    attr: { role: "button", "data-key": PERSONA_ID, "data-walk": "1", "aria-label": label, ...(on ? { "aria-current": "true" } : {}), "data-tour": "agents-hero" },
  });
  avatar(card, h.colour, "★", h.status, true);
  const body = card.createDiv({ cls: "aos-ag-herobody" });
  const head = body.createDiv({ cls: "aos-ag-herohead" });
  head.createSpan({ cls: "aos-ag-name", text: h.name });
  head.createSpan({ cls: "aos-ag-tag", text: "CHIEF OF STAFF" });
  const about = h.off ? "Chief of Staff is off" : h.about;
  if (about) body.createDiv({ cls: "aos-ag-about", text: about });
  if (h.needs) body.createDiv({ cls: "aos-ag-needs", text: `Needs you · ${h.needs}` });
  else if (h.last) body.createDiv({ cls: "aos-ag-last", text: h.last });
  card.addEventListener("click", () => ctx.select(PERSONA_ID));
  stops.push({ el: card, key: PERSONA_ID, level: 1, fold: false, open: false, expandable: false });
  if (h.off && ctx.persona) offActs(host, h.setUp, ctx.persona);
}

/** Off (D19, §4.8), under the card and outside its own button: Turn on (`aos persona on`, which removes persona/DISABLED;
 *  none when it was never set up, since there is nothing to turn on) and Set up… (the interview, `aos persona`, in a Code
 *  terminal), and why Turn on was refused. */
function offActs(host: HTMLElement, setUp: boolean, p: NonNullable<AgentsCtx["persona"]>): void {
  const acts = host.createDiv({ cls: "aos-ag-heroacts", attr: { role: "group", "aria-label": "Chief of Staff is off" } });
  const row = acts.createDiv({ cls: "aos-ag-heroactsrow" });
  if (setUp) {
    const on = row.createEl("button", {
      cls: "aos-ag-btn aos-ag-primary aos-ag-personaon", text: p.busy ? "Turning on…" : "Turn on",
      attr: { type: "button", title: "aos persona on: the Chief of Staff's chat, duties and briefing come back" },
    });
    on.disabled = p.busy;
    on.addEventListener("click", () => { if (!p.busy) p.on(); });
  }
  const set = row.createEl("button", {
    cls: "aos-ag-btn aos-ag-personasetup", text: "Set up…",
    attr: { type: "button", title: "Opens aos persona in a Code terminal: its questions set the Chief of Staff's name, voice and duties" },
  });
  set.addEventListener("click", () => p.setUp());
  errorLine(acts, p.error);
}

/** All · Needs you · Working (D17): Needs you counts every agent waiting on you, the hero included. */
function chips(host: HTMLElement, ctx: AgentsCtx): void {
  const bar = host.createDiv({ cls: "aos-ag-chips", attr: { role: "group", "aria-label": "Show" } });
  const counts: Record<ListFilter, number> = { all: 0, needs: needsYou(ctx.model).length, working: working(ctx.model).length };
  for (const f of FILTERS) {
    const on = ctx.filter === f.id;
    const n = counts[f.id];
    const b = bar.createEl("button", {
      cls: `aos-ag-chip${on ? " is-active" : ""}`,
      attr: { type: "button", "aria-pressed": String(on), "data-filter": f.id, ...(n ? { "aria-label": `${f.label}, ${n}` } : {}) },
    });
    b.createSpan({ cls: "aos-ag-chiplabel", text: f.label });
    if (n) b.createSpan({ cls: "aos-ag-chipcount", text: String(n) });
    b.addEventListener("click", () => ctx.setFilter(f.id));
  }
}

/** A group's faces (D5, H1): the Chief of Staff's ink and star first, wearing the group's ring, then its members' colours
 *  and initials, FACES_SHOWN at most, then +N. */
function faces(host: HTMLElement, r: ListRow): void {
  const all = r.faces ?? [];
  const stack = host.createSpan({ cls: "aos-ag-stack", attr: { "aria-hidden": "true" } });
  all.slice(0, FACES_SHOWN).forEach((f, i) => avatar(stack, f.colour, f.id === PERSONA_ID ? "★" : initial(f.name), i === 0 ? r.status : "idle", f.id === PERSONA_ID));
  if (all.length > FACES_SHOWN) stack.createSpan({ cls: "aos-ag-stackmore", text: `+${all.length - FACES_SHOWN}` });
}

/** A row: an agent, a group, a team's seat or a plugin agent. */
function row(host: HTMLElement, ctx: AgentsCtx, r: ListRow, key: string, level: number, stops: Stop[]): void {
  const on = ctx.selected === key;
  const group = r.faces !== undefined;
  const cls = ["aos-ag-row", `is-${r.status}`];
  if (on) cls.push("is-selected");
  if (group) cls.push("is-group");
  if (r.broken) cls.push("is-broken");
  if (r.noAgent) cls.push("is-noagent");
  if (r.readOnly) cls.push("is-readonly");
  const what = r.broken ? r.broken : r.needs ? `Needs you · ${r.needs}` : r.last ?? (r.readOnly ? r.about : "");
  const label = [
    r.name, group ? "group" : "", r.broken ? "its GROUP.md could not be read" : "", r.lead ? "lead" : "", r.noAgent ? "no agent" : "", r.readOnly ? "read-only" : "",
    r.needs || r.broken ? "" : STATUS_WORD[r.status], what,
  ].filter(Boolean).join(", ");
  const el = host.createDiv({
    cls: cls.join(" "),
    attr: { role: "treeitem", "data-key": key, "data-walk": "1", "aria-level": String(level), "aria-selected": String(on), "aria-label": label },
  });
  el.style.setProperty("--aos-ag-depth", String(level - 1));
  if (group) faces(el, r);
  else avatar(el, r.colour, initial(r.name), r.status);
  const body = el.createDiv({ cls: "aos-ag-rowbody" });
  const head = body.createDiv({ cls: "aos-ag-rowhead" });
  head.createSpan({ cls: "aos-ag-name", text: r.name });
  if (r.lead) head.createSpan({ cls: "aos-ag-lead", text: "lead" });
  if (r.noAgent) head.createSpan({ cls: "aos-ag-noagent", text: "no agent", attr: { title: "No agent file has this name any more: its chat stays readable" } });
  if (r.readOnly) head.createSpan({ cls: "aos-ag-ro", text: "read-only", attr: { title: "A plugin agent or a config.toml role: listed, with no chat" } });
  if (r.held) head.createSpan({ cls: "aos-ag-held", text: "in Code", attr: { title: "Its session is open in a Code terminal: its background turns wait until that closes" } });
  if (r.lastTs) head.createSpan({ cls: "aos-ag-time", text: since(r.lastTs, ctx.now), attr: { title: r.lastTs } });
  if (what) body.createDiv({ cls: `aos-ag-last${r.needs && !r.broken ? " is-needs" : ""}${r.broken ? " is-broken" : ""}`, text: what });
  el.addEventListener("click", () => ctx.select(key));
  stops.push({ el, key, level, fold: false, open: false, expandable: false });
}

/** Every team but the Chief of Staff's, in tree order, each folded under its name (D4). A sub-team sits under its parent
 *  and shows only while every team above it is open. */
function teams(host: HTMLElement, ctx: AgentsCtx, stops: Stop[]): void {
  const groups = ctx.model.teams;
  const byId = new Map(groups.map((g) => [g.team.id, g]));
  const above = (g: TeamGroup): TeamGroup[] => {
    const out: TeamGroup[] = [];
    for (let p = g.team.parent; p && p !== g.team.id && byId.has(p) && !out.some((x) => x.team.id === p); p = byId.get(p)!.team.parent) out.push(byId.get(p)!);
    return out;
  };
  for (const g of groups) {
    const up = above(g);
    if (up.some((x) => !ctx.open.has(teamFold(x.team.id)))) continue;
    const subs = groups.some((x) => x !== g && above(x)[0] === g);
    const file = g.team.errorFile ?? "TEAM.md";
    fold(host, ctx, {
      key: teamFold(g.team.id), name: g.team.name || g.team.id, depth: up.length, rows: g.rows, keyOf: (r) => r.id,
      // A broken team opens to its repair: the bad line and Open TEAM.md.
      expandable: g.rows.length > 0 || subs || !!g.team.error,
      broken: g.team.error ? `${file}: ${g.team.error}` : null,
      repair: g.team.error ? { team: g.team.id, file } : undefined,
    }, stops);
  }
}

interface FoldSpec {
  key: string; name: string; depth: number; rows: ListRow[]; keyOf: (r: ListRow) => string; expandable: boolean; broken?: string | null;
  /** A team whose file could not be read: the file to open to repair it. */
  repair?: { team: string; file: string };
}

/** A fold: its name, how many wait on you inside it, its count; open, its rows under it, lead first. */
function fold(host: HTMLElement, ctx: AgentsCtx, f: FoldSpec, stops: Stop[]): void {
  const open = f.expandable && ctx.open.has(f.key);
  const waiting = f.rows.filter((r) => r.cards + r.gates > 0).length;
  const el = host.createDiv({
    cls: `aos-ag-fold${f.broken ? " is-broken" : ""}`,
    attr: { role: "treeitem", "data-key": f.key, "data-walk": "1", "aria-level": String(f.depth + 1), ...(f.expandable ? { "aria-expanded": String(open) } : {}) },
  });
  el.style.setProperty("--aos-ag-depth", String(f.depth));
  if (f.broken) el.setAttr("title", f.broken);
  el.createSpan({ cls: "aos-ag-chev", text: f.expandable ? (open ? "▾" : "▸") : "", attr: { "aria-hidden": "true" } });
  el.createSpan({ cls: "aos-ag-foldname", text: f.name });
  if (f.broken) el.createSpan({ cls: "aos-ag-broken", text: "!", attr: { "aria-label": "could not be read" } });
  if (waiting) el.createSpan({ cls: "aos-ag-foldneeds", text: String(waiting), attr: { title: `${waiting} waiting on you`, "aria-label": `${waiting} waiting on you` } });
  el.createSpan({ cls: "aos-ag-count", text: String(f.rows.length), attr: { "aria-hidden": "true" } });
  el.addEventListener("click", () => { if (f.expandable) ctx.toggle(f.key); });
  stops.push({ el, key: f.key, level: f.depth + 1, fold: true, open, expandable: f.expandable });
  if (open && f.repair && f.broken) repairRow(host, ctx, f.broken, f.repair, f.depth + 2, stops);
  if (open) for (const r of f.rows) row(host, ctx, r, f.keyOf(r), f.depth + 2, stops);
}

/** A broken team's one row (the retired team pane's error card, in the tree): why its file could not be read, and Open
 *  <file>, a treeitem that opens it by click, Enter or Space; never a button inside the tree. */
function repairRow(host: HTMLElement, ctx: AgentsCtx, why: string, r: { team: string; file: string }, level: number, stops: Stop[]): void {
  const path = `${TEAMS_DIR}/${r.team}/${r.file}`;
  const el = host.createDiv({
    cls: "aos-ag-row aos-ag-brokenrow",
    attr: { role: "treeitem", "data-key": `broken:${r.team}`, "data-walk": "1", "aria-level": String(level), "aria-label": `${why}. Open ${r.file}`, title: `Open ${path}` },
  });
  el.style.setProperty("--aos-ag-depth", String(level - 1));
  const body = el.createDiv({ cls: "aos-ag-rowbody" });
  body.createDiv({ cls: "aos-ag-brokenwhy", text: why });
  body.createSpan({ cls: "aos-ag-brokenopen", text: `Open ${r.file}` });
  const open = (): void => ctx.openFile?.(path);
  el.addEventListener("click", open);
  stops.push({ el, key: `broken:${r.team}`, level, fold: false, open: false, expandable: false, activate: open });
}
