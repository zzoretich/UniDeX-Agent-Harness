// GroupPanel.ts — a group's side panel, the Agents tab's right-hand pane when a group is selected (spec
// 2026-11-29-agents-chat D14, D15, D19, §4.6; ruling H3). Members: the Chief of Staff first with LEAD (it leads every
// group and is never removed), then each member with its avatar and Remove (`aos agent group remove`), and Add, a picker
// of your agents not in the group yet (`aos agent group add`). How it routes: D14 in one paragraph (and D19 with the Chief
// of Staff off). Routines: the routines that run as each member (`agent: <member>`), grouped by member, read-only, each a
// link to the Routines tab; a routine posts to its agent's own chat, so none belongs to the group. A GROUP.md that would
// not parse shows why and Open GROUP.md, and changes no member. Every control is a picker or a button, never a text box
// (ui/noTextBoxes.test.ts scans this file). Every name and line is a text node. Each write is one `aos agent group` call
// through `run`; the tab owns every spawn and keeps the picker's choice between redraws. No runtime import of obsidian
// here, so the panel is unit-tested in a fake DOM.
import { GroupLive, GROUPS_DIR, PERSONA_ID } from "../../data/agentThreads";
import type { RoutineRow } from "../../data/routines";
import { groupAddArgs, groupRemoveArgs } from "../../data/agentWriter";
import { usd } from "../../data/teams";
import { errorLine, since } from "../teams/ui";
import type { AgentRun } from "./Cards";
import { avatar, initial } from "./List";
import { chiefOffNote } from "./GroupChat";

/** The panel's place the tab keeps between redraws: the agent picked in Add, per group. */
export interface GroupPanelUi { addPick: Map<string, string> }

/** What the tab hands a group's panel. */
export interface GroupPanelCtx {
  /** `aos agent list --json`'s group: its name, members, and why its GROUP.md would not parse. */
  group: GroupLive;
  /** Your agents agents.json lists (the Add picker offers those not in the group). */
  agents: readonly { id: string; name: string }[];
  /** The Chief of Staff's name: it leads the group. */
  leadName: string;
  /** The Chief of Staff is off, and whether it was ever set up (D19). */
  personaOff: boolean;
  personaSetUp?: boolean;
  /** agents.maxHops: how many handoffs end a chain. */
  maxHops: number;
  name(id: string): string;
  colour(id: string): string;
  /** The members' routines (agentPanel groupRoutines): each member with one, in the group's order. */
  routines: readonly { id: string; rows: readonly RoutineRow[] }[];
  now: Date;
  ui: GroupPanelUi;
  busy(key: string): boolean;
  error(key: string): string | null;
  /** Runs `aos agent <args>` (group add, group remove) under `key`. */
  run: AgentRun;
  fail(key: string, text: string): void;
  /** Shows another tab (routines). */
  openTab(tab: string): void;
  /** A vault file (a GROUP.md to repair). */
  openFile(vaultPath: string): void;
  render(): void;
}

export function renderGroupPanel(host: HTMLElement, ctx: GroupPanelCtx): void {
  members(host, ctx);
  routing(host, ctx);
  routines(host, ctx);
}

/** A panel section: its head and its id. */
function section(host: HTMLElement, id: string, label: string): HTMLElement {
  const sec = host.createEl("section", { cls: "aos-ag-psec", attr: { "data-sec": id, "aria-label": label } });
  sec.createEl("h3", { cls: "aos-ag-pshead", text: label });
  return sec;
}

function link(parent: HTMLElement, text: string, title: string, go: () => void, cls = ""): void {
  const a = parent.createEl("a", { cls: `aos-aw-link aos-ag-plink${cls ? ` ${cls}` : ""}`, text, href: "#", attr: { title } });
  a.addEventListener("click", (e) => { e.preventDefault(); go(); });
}

/** One `aos agent group <verb>` under `key`; a value the surface would refuse is shown under the section, never run. */
function act(ctx: GroupPanelCtx, key: string, build: () => string[], after?: () => void): void {
  let args: string[];
  try { args = build(); } catch (e) { ctx.fail(key, e instanceof Error ? e.message : String(e)); return; }
  void ctx.run(key, args, { onDone: (ok) => { if (ok) after?.(); } });
}

/** Members: the lead fixed on top, each member with Remove, then Add. */
function members(host: HTMLElement, ctx: GroupPanelCtx): void {
  const g = ctx.group;
  const sec = section(host, "members", "Members");
  if (g.error) {
    // Nothing is changed from here while GROUP.md cannot be read: the runtime refuses every group verb on it.
    sec.createDiv({ cls: "aos-ag-pnote is-broken", text: `GROUP.md could not be read: ${g.error}` });
    link(sec, "Open GROUP.md", "Open the file to repair it", () => ctx.openFile(`${GROUPS_DIR}/${g.id}/GROUP.md`));
    return;
  }
  const lead = sec.createDiv({ cls: "aos-ag-member is-lead", attr: { "data-member": PERSONA_ID } });
  avatar(lead, ctx.colour(PERSONA_ID), "★", "idle", true);
  lead.createSpan({ cls: "aos-ag-membername", text: ctx.leadName });
  lead.createSpan({ cls: "aos-ag-memberlead", text: "LEAD", attr: { title: "The Chief of Staff leads every group: a message naming nobody goes to it, and it is never removed" } });
  if (ctx.personaOff) lead.createSpan({ cls: "aos-ag-memberoff", text: "off" });
  for (const id of g.members) {
    const key = `group-remove:${g.id}:${id}`;
    const busy = ctx.busy(key);
    const row = sec.createDiv({ cls: "aos-ag-member", attr: { "data-member": id } });
    avatar(row, ctx.colour(id), initial(ctx.name(id)), "idle");
    row.createSpan({ cls: "aos-ag-membername", text: ctx.name(id) });
    if (ctx.name(id) !== id) row.createSpan({ cls: "aos-ag-memberid", text: id });
    const rm = row.createEl("button", {
      cls: "aos-ag-btn aos-ag-memberrm", text: busy ? "Removing…" : "Remove",
      attr: { type: "button", title: `aos agent group remove: ${ctx.name(id)} leaves this group (its own chat stays)`, "data-focus": key },
    });
    rm.disabled = busy;
    rm.addEventListener("click", () => { if (!rm.disabled) act(ctx, key, () => groupRemoveArgs(g.id, id)); });
    errorLine(row, ctx.error(key));
  }
  if (!g.members.length) sec.createDiv({ cls: "aos-ag-pempty", text: "No members yet: the Chief of Staff answers here alone until you add one." });
  add(sec, ctx);
}

/** Add: a picker of your agents not in the group, and Add, on once one is picked. */
function add(sec: HTMLElement, ctx: GroupPanelCtx): void {
  const g = ctx.group;
  const key = `group-add:${g.id}`;
  const busy = ctx.busy(key);
  const free = ctx.agents.filter((a) => a.id !== PERSONA_ID && !g.members.includes(a.id));
  if (!free.length) {
    sec.createDiv({ cls: "aos-ag-pempty", text: ctx.agents.length ? "Every one of your agents is in this group." : "No agents of yours yet: + New agent makes one." });
    errorLine(sec, ctx.error(key));
    return;
  }
  const row = sec.createDiv({ cls: "aos-ag-memberadd" });
  const sel = row.createEl("select", { cls: "dropdown", attr: { "aria-label": `An agent to add to ${g.name}`, "data-focus": `${key}:pick` } });
  sel.createEl("option", { value: "", text: "pick one of your agents" });
  for (const a of free) sel.createEl("option", { value: a.id, text: a.name !== a.id ? `${a.name} (${a.id})` : a.id });
  const picked = ctx.ui.addPick.get(g.id);
  if (picked && free.some((a) => a.id === picked)) sel.value = picked;
  sel.disabled = busy;
  const b = row.createEl("button", { cls: "aos-ag-btn", text: busy ? "Adding…" : "Add", attr: { type: "button", "data-focus": key, title: "aos agent group add: it joins this group" } });
  b.disabled = busy || !sel.value;
  sel.addEventListener("change", () => {
    if (sel.value) ctx.ui.addPick.set(g.id, sel.value); else ctx.ui.addPick.delete(g.id);
    b.disabled = busy || !sel.value;
  });
  b.addEventListener("click", () => {
    const id = sel.value;
    if (!id || b.disabled) return;
    act(ctx, key, () => groupAddArgs(g.id, id), () => ctx.ui.addPick.delete(g.id));
  });
  errorLine(sec, ctx.error(key));
}

/** How it routes (D14; D19 with the Chief of Staff off), in one paragraph. */
function routing(host: HTMLElement, ctx: GroupPanelCtx): void {
  const sec = section(host, "routing", "How it routes");
  sec.createDiv({
    cls: "aos-ag-ptext",
    text: `A message naming nobody goes to ${ctx.leadName}, which leads the group and hands members work. @name goes to that member only, and @everyone to all. Agents' replies wake nobody: only the lead's handoffs do, and a chain stops after ${ctx.maxHops} handoffs.`,
  });
  if (ctx.personaOff) sec.createDiv({ cls: "aos-ag-pnote is-warn", text: chiefOffNote(ctx.personaSetUp) });
}

/** Routines: each member's agent routines, under its name, read-only, each a link to the Routines tab. */
function routines(host: HTMLElement, ctx: GroupPanelCtx): void {
  const sec = section(host, "routines", "Routines");
  if (!ctx.routines.length) sec.createDiv({ cls: "aos-ag-pempty", text: "No routine runs as a member of this group." });
  for (const g of ctx.routines) {
    sec.createDiv({ cls: "aos-ag-psub", text: ctx.name(g.id) });
    for (const rr of g.rows) {
      const r = rr.routine;
      const row = sec.createDiv({ cls: `aos-ag-routine is-${rr.health}`, attr: { "data-routine": r.slug } });
      link(row, r.name || r.slug, `Open the Routines tab: ${r.name || r.slug} runs as ${ctx.name(g.id)}`, () => ctx.openTab("routines"), "aos-ag-routinename");
      row.createSpan({ cls: "aos-ag-routinewhen", text: rr.cadence });
      if (rr.health !== "ok") row.createSpan({ cls: "aos-ag-routinestate", text: rr.health });
      const last = rr.last;
      row.createSpan({
        cls: "aos-ag-routinelast",
        text: last?.lastRunAt ? [`last ${since(last.lastRunAt, ctx.now)} ago`, last.lastCostUsd != null ? usd(last.lastCostUsd) : ""].filter(Boolean).join(" · ") : "not run yet",
        attr: last?.lastRunAt ? { title: last.lastRunAt } : {},
      });
    }
  }
  sec.createDiv({ cls: "aos-ag-pnote", text: "A routine posts to its agent's own chat, never to a group." });
}
