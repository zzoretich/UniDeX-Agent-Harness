// Panel.ts — an agent's side panel, the Agents tab's right-hand pane (spec 2026-11-29-agents-chat D3, D13, D15, D16,
// D23-D26, §4.7). Settings: today's profile (the Agent Workspace's agent profile, moved here: host pills, ❯_ per enabled
// host and ⧉ copy; NOW, one SEAT block per team with its provider / model / effort pickers, pause and Remove, and Seat in…;
// HOSTS with the share chip), and where its conversation runs. A team lead's panel then holds its team (D16): Team · <name>
// (the team's line, its NOW line, Pause / Resume, Add a member), Team · Items (the team's items, what needs you first, each
// opening today's detail with its gate card and budget editor: moved here from ItemsPane.ts) and Team · Channel (the team
// channel and a box that posts to it as you, with no row in this chat beside it). Then Working folders (D24: what its turns
// may write besides its chat folder, from a picker of the vault folders the runtime takes, through `aos agent set`),
// Routines & runs (D13: the routines that run as it, and its last turns and seat runs with their spend), Memory &
// instructions (D23: MEMORY.md, the Chief of Staff's STATE.md; its agent file, or for the Chief of Staff a word on how its
// instructions change: only by proposal, D33), Computer & connectors (D26: the connectors its agent file names, and Open in
// Code to use the browser) and Open work & pages (its TODO.md tasks tagged #agent/<id>, its notifications). A plugin agent
// is its Settings only. Every control is a picker or a button, never a text box (ui/noTextBoxes.test.ts scans this file;
// the channel's box is teams/InteractPane.ts, data entry). Every name, title and line from a file is a text node. A team
// write is one `aos team` call through that team's ctx; `aos agent set` goes through `run`; ❯_, share, Open in Code and the
// files go to the tab, which owns every spawn. No runtime import of obsidian here, so the panel is unit-tested in a fake DOM.
import { AGENT_HOSTS, addable, groupAgents, isYours, runCommand, sourceLabel, statusChip as shareState } from "../../data/agents";
import type { AgentRow, AgentsCache } from "../../data/agents";
import type { SessionHost } from "../../data/aosConfig";
import { AgentLive, ListRow, PERSONA_ID, ThreadRow } from "../../data/agentThreads";
import { setWorkdirsArgs } from "../../data/agentWriter";
import { PanelData, TurnRun, turnRuns, workdirChoices } from "../../data/agentPanel";
import { BoardItem, MemberStatus, Team, TEAMS_DIR, Tone, itemTone, memberStatus, memberTone, runTone, usd } from "../../data/teams";
import { Seat, StripCell, agentRuns, itemOrder, seatsOf, stageStrip, weekUsd } from "../../data/workspace";
import { addMemberArgs, pauseArgs, removeMemberArgs } from "../../data/teamWriter";
import { TeamsCtx, HOST_LABEL, PickClasses, errorLine, since, seatPickers, seatError, statusChip } from "../teams/ui";
import { renderItemDetail } from "../teams/BoardPane";
import { renderInteract } from "../teams/InteractPane";
import type { AgentRun } from "./Cards";

/** `aos agents include|exclude` takes an agent in these states; the others are a sync's to settle. */
const CAN_SHARE = new Set(["universal", "pending", "excluded"]);
const RUNS_SHOWN = 10;
const PICK: PickClasses = { pick: "aos-aw-pick", label: "aos-aw-picklabel", note: "aos-aw-picknote" };

/** The panel's place the tab keeps between redraws, per agent: the folder picked in Working folders until it is set, and
 *  the list a set just wrote, held (Task 13 F1) until a live read that started after it is in: every later set builds on
 *  it, never on an older `aos agent list --json`. `mark` is the tab's count of live reads started when the set finished. */
export interface PanelUi { workdirPick: Map<string, string>; workdirHold: Map<string, { list: string[]; mark: number }> }

/** What the tab hands the panel: the agent, what is known of it, and how to ask for a change. */
export interface PanelCtx {
  /** The row's agent id (the Chief of Staff's is `persona`). */
  id: string;
  row: ListRow;
  /** Its agents.json row; null for the Chief of Staff and for a thread whose agent is gone. */
  agent: AgentRow | null;
  agents: AgentsCache;
  teams: Team[];
  /** The hosts that are on (aosConfig sessionHosts). */
  hosts: SessionHost[];
  /** `aos agent list --json`'s row: its session's host. */
  live: AgentLive | null;
  /** Its working folders as `aos agent list --json` reports them; null until it has answered. */
  workdirs: string[] | null;
  /** Of the live reads (`aos agent list --json`), the number of the newest one in, counted as they start; and the count
   *  started so far, asked when a set finishes. A held list stands while `liveSeen` is not past its mark (F1). */
  liveSeen: number;
  liveMark(): number;
  /** Its last 7 days of turns from runs.jsonl (`aos agent list --json` weekUsd, weekRuns); null until it has answered. */
  spend: { usd: number; runs: number } | null;
  personaOff: boolean;
  /** Its thread's rows as ChatTails last read them (its turns' ends and their spend). */
  rows: readonly ThreadRow[];
  data: PanelData;
  /** The vault's folders (agentPanel vaultFolders): the picker offers those the runtime takes. */
  folders: readonly string[];
  now: Date;
  ui: PanelUi;
  /** Why Open in Code cannot run now (Chat.ts openWhy), or null. */
  openWhy: string | null;
  /** What the tab calls an agent by its id. */
  name(id: string): string;
  /** A team's ctx (teams/ui.ts): its seat, item, gate and channel writes, confirmations and budgets as today. */
  ctxFor(t: Team): TeamsCtx;
  busy(key: string): boolean;
  error(key: string): string | null;
  /** Runs `aos agent <args>` (Working folders' set) under `key`. */
  run: AgentRun;
  fail(key: string, text: string): void;
  /** `aos agents include|exclude <id>`. */
  share(r: AgentRow, on: boolean): void;
  /** ❯_: a new session as the agent on `host`, in a Code terminal. */
  start(cmd: string, host: SessionHost): void;
  /** Open in Code (D9, D29): its session in a Code terminal. */
  openCode(): void;
  /** A vault file (MEMORY.md, STATE.md, a notification, a TEAM.md). */
  openFile(vaultPath: string): void;
  /** A file outside the vault (its agent file) with the system's app: "" when it opened, else why not. */
  openPath(abs: string): Promise<string>;
  /** Shows another tab (runs, routines, todo, notifications, connectors). */
  openTab(tab: string): void;
  render(): void;
  /** New agent just made it and agents.json does not list it yet (the tab's background sync): the panel says it is being
   *  set up, never that it has no agent. */
  settingUp?: boolean;
}

/** The teams `id` leads: those whose lead member's agent it is (the Chief of Staff's own team too, D30). */
export function ledTeams(teams: readonly Team[], id: string): Team[] {
  return teams.filter((t) => t.members.find((m) => m.id === t.lead)?.agent === id);
}

export function renderPanel(host: HTMLElement, ctx: PanelCtx): void {
  const r = ctx.row;
  if (ctx.settingUp) {
    section(host, "settings", "Settings").createDiv({ cls: "aos-ag-pnote aos-ag-settingup", text: "Setting up… its agent file is made, and the agents list is catching up." });
    return;
  }
  settings(host, ctx);
  if (r.readOnly) return;
  for (const t of ledTeams(ctx.teams, ctx.id)) teamSections(host, ctx, t);
  if (!r.noAgent) workdirs(host, ctx);
  routines(host, ctx);
  memory(host, ctx);
  if (!r.noAgent) computer(host, ctx);
  work(host, ctx);
}

// ── shared bits ──

/** A panel section: its head and its id (and its team, for a lead's). */
function section(host: HTMLElement, id: string, label: string, team?: string): HTMLElement {
  const sec = host.createEl("section", { cls: "aos-ag-psec", attr: { "data-sec": id, "aria-label": label, ...(team ? { "data-team": team } : {}) } });
  sec.createEl("h3", { cls: "aos-ag-pshead", text: label });
  return sec;
}

/** A block inside a section (the profile's SEAT, HOSTS and RUNS). */
function block(root: HTMLElement, id: string, label: string): HTMLElement {
  const sec = root.createDiv({ cls: "aos-aw-sec", attr: { "data-sec": id, "aria-label": label } });
  sec.createDiv({ cls: "aos-aw-sechead", text: label });
  return sec;
}

/** A link to another tab or place. */
function link(parent: HTMLElement, text: string, title: string, go: () => void, cls = ""): void {
  const a = parent.createEl("a", { cls: `aos-aw-link aos-ag-plink${cls ? ` ${cls}` : ""}`, text, href: "#", attr: { title } });
  a.addEventListener("click", (e) => { e.preventDefault(); go(); });
}

function button(parent: HTMLElement, text: string, cls: string, title: string, go: () => void): HTMLButtonElement {
  const b = parent.createEl("button", { cls: `aos-ag-btn ${cls}`, text, attr: { type: "button", title } });
  b.addEventListener("click", () => { if (!b.disabled) go(); });
  return b;
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
/** A spend as the chat's figures show one: $0, else dollars and cents. */
const usdCents = (n: number): string => (Math.round(n * 100) === 0 ? "$0" : `$${(Math.round(n * 100) / 100).toFixed(2)}`);

// ── Settings (D15: today's profile) ──

function settings(host: HTMLElement, ctx: PanelCtx): void {
  const sec = section(host, "settings", "Settings");
  const a = ctx.agent;
  const seats = seatsOf(ctx.teams, ctx.id);
  if (ctx.id === PERSONA_ID) {
    sec.createDiv({ cls: "aos-ag-pnote", text: "The Chief of Staff has no agent file: its host and model are the Chief of Staff's own settings (the Settings tab), and persona/IDENTITY.md holds its instructions." });
    convo(sec, ctx);
    if (seats.length) { nowStrip(sec, ctx, seats); seatSection(sec, ctx, seats, null); }
    return;
  }
  if (!a) { noAgent(sec, ctx, seats); return; }
  header(sec, a, ctx);
  if (!ctx.row.readOnly) convo(sec, ctx);
  const yours = isYours(a);
  // A plugin or config.toml agent seated by a hand-edited `agent:` keeps its seats' controls (agent-workspace R30), but
  // never Seat in… (addable() refuses it) or the share chip; seated nowhere, it is the header and HOSTS only.
  if (yours || seats.length) {
    nowStrip(sec, ctx, seats);
    seatSection(sec, ctx, seats, yours ? a : null);
  }
  hostsSection(sec, a, ctx, yours);
}

/** Where its conversation runs: the session `aos agent list` reports, or none yet. */
function convo(sec: HTMLElement, ctx: PanelCtx): void {
  const h = ctx.live?.sessionHost ?? null;
  sec.createDiv({
    cls: "aos-ag-convo",
    text: h ? `Its conversation is a ${HOST_LABEL[h]} session${ctx.live?.held ? ", open in Code now" : ""}: it never resumes on the other host.`
      : "No conversation yet: its first message starts one.",
  });
}

/** A thread whose agent is gone: why, and any seat that still names it (with "not scanned yet" before the agents list
 *  was ever built, which never calls the agent missing). */
function noAgent(sec: HTMLElement, ctx: PanelCtx, seats: Seat[]): void {
  if (!seats.length) {
    sec.createDiv({ cls: "aos-aw-noagentnote", text: "no agent: no agent file has this name any more, so its chat stays readable and takes no messages" });
    return;
  }
  const scanned = ctx.agents.scannedAt !== null;
  sec.createDiv({
    cls: "aos-aw-noagentnote",
    text: !scanned ? `the agents list is not scanned yet: it fills in on its own (aos agents sync does it now); this seat runs ${ctx.id}` : `no agent: ${ctx.id} is not one of your agents, so this seat cannot run`,
  });
  seatSection(sec, ctx, seats, null);
}

/** Why ❯_ on `h` is disabled: the agent has no file there, and what (if anything) would change that. Only one of your
 *  own agents waiting to be shared is copied by the next agents sync, and only while sharing is on. */
function noFileWhy(a: AgentRow, h: SessionHost, sharing: boolean): string {
  const why = !isYours(a) ? `it is listed from ${sourceLabel(a)}, not copied`
    : a.status === "pending" && sharing ? "the next agents sync copies it"
      : a.status === "excluded" ? "it is not shared"
        : "";
  return `${a.name} has no ${HOST_LABEL[h]} file${why ? `: ${why}` : ""}`;
}

/** Host pills, where it comes from, ❯_ per enabled host (disabled, saying why, where the agent has no file), ⧉ copy how
 *  to reach it. Its name and what it does head the chat beside it; its file opens from Memory & instructions. */
function header(root: HTMLElement, a: AgentRow, ctx: PanelCtx): void {
  const head = root.createDiv({ cls: "aos-aw-agenthead" });
  const pills = head.createSpan({ cls: "aos-aw-hostpills" });
  for (const h of AGENT_HOSTS) {
    const side = a.on[h];
    pills.createSpan({
      cls: `aos-aw-hostpill ${side ? "is-on" : "is-absent"}`, text: h,
      attr: { "data-host": h, title: side ? `${HOST_LABEL[h]}: ${side.invoke}${side.via === "mirror" ? " (a translated copy)" : ""}` : `not in ${HOST_LABEL[h]}` },
    });
  }
  head.createSpan({ cls: "aos-aw-source", text: sourceLabel(a), attr: { title: a.origin.path } });
  const acts = head.createDiv({ cls: "aos-aw-agentacts" });
  for (const h of ctx.hosts) {
    const cmd = runCommand(a, h);
    const title = !cmd ? noFileWhy(a, h, ctx.agents.sync.on) : h === "claude" ? `Start a Claude Code session as ${a.name}: ${cmd}` : `Start a Codex session that spawns ${a.name} for the task it asks for: ${cmd}`;
    const b = acts.createEl("button", { cls: "aos-aw-btn aos-aw-run", text: `❯_ ${h}`, attr: { type: "button", "data-host": h, title, "data-focus": `run:${h}` } });
    b.disabled = !cmd;
    if (cmd) b.addEventListener("click", () => ctx.start(cmd, h));
  }
  const reach = ctx.hosts.map((h) => a.on[h]).find(Boolean) ?? a.on.claude ?? a.on.codex;
  if (reach) {
    const cp = acts.createEl("button", { cls: "aos-aw-btn aos-aw-copy", text: "⧉", attr: { type: "button", title: `copy ${reach.invoke}`, "aria-label": "Copy how to reach the agent" } });
    cp.addEventListener("click", () => {
      const clip = typeof navigator === "undefined" ? undefined : navigator.clipboard;
      void (clip ? clip.writeText(reach.invoke) : Promise.reject(new Error("no clipboard"))).then(() => cp.setText("copied"), () => cp.setText("copy failed"));
    });
  }
}

/** NOW: each live run of its seats, by team, with its item, provider and age. */
function nowStrip(root: HTMLElement, ctx: PanelCtx, seats: Seat[]): void {
  const strip = root.createDiv({ cls: "aos-aw-now", attr: { role: "group", "aria-label": "Now" } });
  strip.createSpan({ cls: "aos-aw-nowlabel", text: "NOW" });
  const live = seats.flatMap((s) => s.team.live.filter((x) => x.member === s.member.id).map((run) => ({ team: s.team, run })));
  if (!live.length) { strip.createSpan({ cls: "aos-aw-nowrest", text: "not running" }); return; }
  for (const { team, run } of live) {
    const tName = team.name || team.id;
    const chip = strip.createSpan({
      cls: "aos-aw-who is-working",
      attr: { title: `running ${run.item ?? "a run"} in ${tName}${run.provider ? ` on ${run.provider}` : ""}${run.startedAt ? `, started ${run.startedAt}` : ""}` },
    });
    chip.createSpan({ cls: "aos-aw-dot is-live", attr: { "aria-hidden": "true" } });
    chip.createSpan({ cls: "aos-aw-whoname", text: tName });
    const what = [run.item ?? "", run.provider ?? "", run.startedAt ? since(run.startedAt, ctx.now) : ""].filter(Boolean).join(" · ");
    if (what) chip.createSpan({ cls: "aos-aw-whoitem", text: what });
  }
}

/** SEAT: a block per seat, then Seat in… (none without an agent of yours to seat). */
function seatSection(root: HTMLElement, ctx: PanelCtx, seats: Seat[], a: AgentRow | null): void {
  const sec = block(root, "seat", "SEAT");
  if (!seats.length) sec.createDiv({ cls: "aos-aw-empty aos-aw-dim", text: "seated in no team: it is on the bench" });
  for (const s of seats) seatBlock(sec, ctx.ctxFor(s.team), s);
  if (seats.some((s) => !ctx.ctxFor(s.team).presets)) {
    sec.createDiv({ cls: "aos-aw-seathint aos-aw-dim", text: "Waiting for aos team list to name the seat presets: until it does, each picker shows its value only." });
  }
  if (a) seatIn(sec, ctx, a);
}

/** What the seat is doing, as memberStatus has it: the item it runs, is blocked on, or holds. */
function seatState(t: Team, m: MemberStatus): string {
  switch (m.status) {
    case "working": return `working on ${m.item ?? "a run"}`;
    case "blocked": {
      const on = t.board.find((it) => it.status === "blocked" && it.owners.includes(m.id))?.id ?? m.item;
      return `blocked${on ? ` on ${on}` : ""}`;
    }
    case "paused": return m.paused ? "paused" : "paused with its team";
    default: return m.item ? `idle · ${m.item}` : "idle";
  }
}

function seatBlock(parent: HTMLElement, ctx: TeamsCtx, s: Seat): void {
  const t = s.team;
  const m = s.member;
  const tName = t.name || t.id;
  const name = m.name || m.id;
  const box = parent.createDiv({ cls: `aos-aw-seat${m.paused ? " is-paused" : ""}`, attr: { "data-team": t.id, role: "group", "aria-label": `${name} in ${tName}` } });
  const head = box.createDiv({ cls: "aos-aw-seathead" });
  const team = head.createEl("a", { cls: "aos-aw-link aos-aw-seatteam", text: tName, href: "#", attr: { title: `Show ${tName}` } });
  team.addEventListener("click", (e) => { e.preventDefault(); ctx.select(t.id); });
  if (m.lead) head.createSpan({ cls: "aos-aw-lead", text: "lead" });
  head.createSpan({ cls: "aos-aw-seatrole", text: m.role || "Member" });
  head.createSpan({ cls: `aos-aw-seatstate ${memberTone(m.status)}`, text: seatState(t, m) });
  box.createDiv({ cls: "aos-aw-seatline", text: `${m.id} · ${m.stage.includes("all") ? "every stage" : `stages ${m.stage.join(", ")}`}` });
  seatPickers(box.createDiv({ cls: "aos-aw-picks" }), ctx, m, PICK);

  const acts = box.createDiv({ cls: "aos-aw-seatacts" });
  const pk = `pause:${t.id}:${m.id}`;
  const pausing = ctx.busy(pk);
  const pause = acts.createEl("button", {
    cls: "aos-aw-btn aos-aw-pauseseat", text: pausing ? (m.paused ? "Resuming…" : "Pausing…") : m.paused ? "Resume seat" : "Pause seat",
    attr: { type: "button", "data-focus": pk, title: m.paused ? `aos team resume ${t.id} ${m.id}: ${name} can be dispatched again` : `aos team pause ${t.id} ${m.id}: ${name} is never dispatched until it resumes` },
  });
  pause.disabled = pausing;
  pause.addEventListener("click", () => void ctx.act(pk, pauseArgs(t.id, !m.paused, m.id)));
  // Offered to every seat, the lead's too: the runtime refuses the lead and a member who owns an open item, and its
  // reason shows below.
  const rk = `remove:${t.id}:${m.id}`;
  const removing = ctx.busy(rk);
  const rm = acts.createEl("button", { cls: "aos-aw-btn aos-aw-danger aos-aw-remove", text: removing ? "Removing…" : `Remove from ${tName}`, attr: { type: "button", "data-focus": rk } });
  rm.disabled = removing;
  rm.addEventListener("click", () => void ctx.act(rk, removeMemberArgs(t.id, m.id), {
    title: `Remove ${name} from ${tName}?`,
    message: `${name}'s block leaves ${TEAMS_DIR}/${t.id}/TEAM.md.${m.agent ? ` Its agent, ${m.agent}, stays in your agents.` : ""} The lead, and a member who still owns an open item, cannot be removed.`,
    cta: "Remove",
  }));
  errorLine(box, seatError(ctx, m));
}

/** Seat in…: a picker of the readable teams the agent is not on and Seat (`member add`), for an agent `member add` can
 *  find (addable). The pick survives a redraw (the tab's clock, a sweep) until it is seated. */
function seatIn(parent: HTMLElement, ctx: PanelCtx, a: AgentRow): void {
  const row = parent.createDiv({ cls: "aos-aw-seatin" });
  row.createSpan({ cls: "aos-aw-setlabel", text: "Seat in…" });
  if (!addable(a)) {
    row.createSpan({ cls: "aos-aw-dim", text: `its file is named differently from ${a.name}, and a seat runs an agent by both: rename the file to ${a.id}.md (or .toml) to seat it` });
    return;
  }
  const open = ctx.teams.filter((t) => !t.error && !t.members.some((m) => m.agent === a.id)).sort((x, y) => (x.name || x.id).localeCompare(y.name || y.id));
  if (!open.length) { row.createSpan({ cls: "aos-aw-dim", text: ctx.teams.length ? "it sits in every team" : "no teams yet" }); return; }
  const key = `seatin:${a.id}`;
  const tc = ctx.ctxFor(open[0]);
  const busy = tc.busy(key);
  const picks = tc.ui.seatPick;
  const sel = row.createEl("select", { cls: "dropdown", attr: { "aria-label": `Team to seat ${a.name} in`, "data-focus": `${key}:pick` } });
  sel.createEl("option", { value: "", text: "pick a team" });
  for (const t of open) sel.createEl("option", { value: t.id, text: t.name || t.id });
  const picked = picks?.get(a.id);
  if (picked && open.some((t) => t.id === picked)) sel.value = picked;
  sel.disabled = busy;
  const go = row.createEl("button", { cls: "aos-aw-btn aos-aw-seatgo", text: busy ? "Seating…" : "Seat", attr: { type: "button", "data-focus": key } });
  go.disabled = busy || !sel.value;
  sel.addEventListener("change", () => {
    if (sel.value) picks?.set(a.id, sel.value); else picks?.delete(a.id);
    go.disabled = busy || !sel.value;
  });
  go.addEventListener("click", () => {
    const t = open.find((x) => x.id === sel.value);
    if (t) void ctx.ctxFor(t).act(key, addMemberArgs(t.id, a.id)).then((ok) => { if (ok) picks?.delete(a.id); });
  });
  row.createSpan({ cls: "aos-aw-dim aos-aw-addhint", text: "joins as a Member on every stage, on the host that has the agent" });
  errorLine(parent, tc.error(key));
}

/** HOSTS: each host's side (its file, original or translated copy, how to reach it), then read-only and, for your own
 *  agents, the share chip and share / unshare while sharing is on; a plugin's agent is listed, never copied. */
function hostsSection(root: HTMLElement, a: AgentRow, ctx: PanelCtx, yours: boolean): void {
  const sec = block(root, "hosts", "HOSTS");
  for (const h of AGENT_HOSTS) {
    const side = a.on[h];
    if (!side && !ctx.hosts.includes(h)) continue;
    const row = sec.createDiv({ cls: `aos-aw-hostrow${side ? "" : " is-absent"}`, attr: { "data-host": h } });
    row.createSpan({ cls: "aos-aw-hostname", text: HOST_LABEL[h] });
    if (!side) { row.createSpan({ cls: "aos-aw-hostvia", text: `not in ${HOST_LABEL[h]}` }); continue; }
    row.createSpan({ cls: "aos-aw-hostvia", text: side.via === "mirror" ? "translated copy" : "original" });
    row.createEl("code", { cls: "aos-aw-hostinvoke", text: side.invoke, attr: { title: `How to reach it in ${HOST_LABEL[h]}` } });
    if (side.path) row.createSpan({ cls: "aos-aw-hostfile", text: side.path, attr: { title: side.path } });
  }
  const foot = sec.createDiv({ cls: "aos-aw-hostfoot" });
  if (a.readOnly) foot.createSpan({ cls: "aos-aw-ro", text: "read-only", attr: { title: "its tools cannot write: read-only on both hosts" } });
  if (!yours) { foot.createSpan({ cls: "aos-aw-dim", text: `listed from ${sourceLabel(a)}, not copied` }); return; }
  const chip = shareState(a);
  statusChip(foot, chip.cls, chip.text, a.note ?? undefined).addClass("aos-aw-sharechip");
  if (ctx.agents.sync.on && CAN_SHARE.has(a.status)) {
    const on = a.status === "excluded";
    const b = foot.createEl("button", {
      cls: "aos-aw-btn aos-aw-share", text: on ? "share" : "unshare",
      attr: { type: "button", title: on ? "aos agents include: copy it into the other host again" : "aos agents exclude: stop copying it into the other host (its copy there is removed)" },
    });
    b.addEventListener("click", () => ctx.share(a, on));
  }
}

// ── a lead's team (D16; Task 13 ruling 1) ──

/** Team · <name>, Team · Items and Team · Channel for a team the agent leads; a team that cannot be read, its error. */
function teamSections(host: HTMLElement, ctx: PanelCtx, t: Team): void {
  const tc = ctx.ctxFor(t);
  const name = t.name || t.id;
  const sec = section(host, "team", `Team · ${name}`, t.id);
  if (t.error) {
    const file = t.errorFile ?? "TEAM.md";
    const box = sec.createDiv({ cls: "aos-ag-note is-error" });
    box.createDiv({ text: `${TEAMS_DIR}/${t.id}/${file}: ${t.error}` });
    button(box, `Open ${file}`, "aos-ag-openteam", `Open ${TEAMS_DIR}/${t.id}/${file}`, () => tc.openFile(`${TEAMS_DIR}/${t.id}/${file}`));
    return;
  }
  const lead = t.members.find((m) => m.id === t.lead);
  const open = t.board.filter((i) => i.status !== "done").length;
  sec.createDiv({ cls: "aos-ag-teamline", text: [`lead ${lead?.name ?? (t.lead || "none")}`, plural(t.members.length, "member"), `${open} open`, `${usd(weekUsd(t.runs, ctx.now))} this week`].join(" · ") });
  runState(sec, tc);
  if (t.state.length) {
    const st = sec.createDiv({ cls: "aos-ag-teamstate" });
    for (const l of t.state) st.createDiv({ text: l });
  }
  for (const w of t.warnings) errorLine(sec, w);
  teamNow(sec, tc);
  addMember(sec, tc);
  renderItems(section(host, "items", "Team · Items", t.id), tc);
  renderInteract(section(host, "channel", "Team · Channel", t.id), tc);
}

/** Running or paused, and the button that flips it (`aos team pause|resume`). */
function runState(host: HTMLElement, ctx: TeamsCtx): void {
  const t = ctx.team;
  const k = `pause:${t.id}`;
  const busy = ctx.busy(k);
  const row = host.createDiv({ cls: `aos-ag-runstate${t.disabled ? " is-paused" : ""}` });
  row.createSpan({ cls: "aos-ag-runstatetext", text: t.disabled ? "Paused: no seat can be dispatched until it resumes" : "Running: its seats can be dispatched" });
  const b = row.createEl("button", {
    cls: "aos-ag-btn aos-ag-pauseteam", text: busy ? (t.disabled ? "Resuming…" : "Pausing…") : t.disabled ? "Resume" : "Pause",
    attr: { type: "button", "data-focus": `team-pause:${t.id}`, title: t.disabled ? "aos team resume: its seats can be dispatched again" : "aos team pause: no seat of this team is dispatched until it resumes" },
  });
  b.disabled = busy;
  b.addEventListener("click", () => void ctx.act(k, pauseArgs(t.id, !t.disabled)));
  errorLine(host, ctx.error(k));
}

/** The team's NOW line: a chip per member working (its live run's item and age) or blocked (the item it is blocked on),
 *  then how many are idle or paused. */
function teamNow(host: HTMLElement, ctx: TeamsCtx): void {
  const t = ctx.team;
  const strip = host.createDiv({ cls: "aos-aw-now", attr: { role: "group", "aria-label": `Now in ${t.name || t.id}` } });
  strip.createSpan({ cls: "aos-aw-nowlabel", text: "NOW" });
  const members = memberStatus(t);
  const busy = members.filter((m) => m.status === "working" || m.status === "blocked");
  for (const m of busy) {
    const name = m.name || m.id;
    const run = m.status === "working" ? t.live.find((x) => x.member === m.id) : undefined;
    const item = m.status === "blocked" ? t.board.find((it) => it.status === "blocked" && it.owners.includes(m.id))?.id ?? m.item : m.item;
    const title = run
      ? `${name} is running ${item ?? "a run"}${run.provider ? ` on ${run.provider}` : ""}${run.startedAt ? `, started ${run.startedAt}` : ""}`
      : `${name} is blocked${item ? ` on ${item}` : ""}`;
    const chip = strip.createSpan({ cls: `aos-aw-who is-${m.status}`, attr: { title } });
    chip.createSpan({ cls: `aos-aw-dot ${memberTone(m.status)}`, attr: { "aria-hidden": "true" } });
    chip.createSpan({ cls: "aos-aw-whoname", text: name });
    const what = [item ?? "", run?.startedAt ? since(run.startedAt, ctx.now) : ""].filter(Boolean).join(" · ");
    if (what) chip.createSpan({ cls: "aos-aw-whoitem", text: what });
  }
  const idle = members.filter((m) => m.status === "idle").length;
  const paused = members.filter((m) => m.status === "paused").length;
  const rest = [busy.length ? "" : "nobody working", idle ? `${idle} idle` : "", paused ? `${paused} paused` : ""].filter(Boolean).join(" · ");
  if (rest) strip.createSpan({ cls: "aos-aw-nowrest", text: rest });
}

/** Add a member: one of your agents that `member add` can find (addable) and that is not on this team. The pick survives
 *  a redraw (a file event, the tab's clock, the runtime's sweep) until it is added. */
function addMember(host: HTMLElement, ctx: TeamsCtx): void {
  const t = ctx.team;
  const key = `add:${t.id}`;
  const busy = ctx.busy(key);
  const taken = new Set(t.members.map((m) => m.agent).filter(Boolean));
  const mine = groupAgents(ctx.agents.agents).yours.filter((a) => !taken.has(a.id));
  const free = mine.filter(addable).sort((a, b) => a.name.localeCompare(b.name));
  const left = mine.length - free.length;
  const row = host.createDiv({ cls: "aos-ag-addmember" });
  row.createSpan({ cls: "aos-aw-setlabel", text: "Add a member" });
  // Such an agent could join by its file name, but a Claude seat runs `claude --agent <that name>`, which Claude Code
  // resolves by the agent's declared name, so the seat would not start: renaming the file is the fix.
  const leftOut = () => {
    if (left) host.createDiv({ cls: "aos-aw-dim aos-ag-leftout", text: `${left} of your agents ${left === 1 ? "is" : "are"} left out: ${left === 1 ? "its file is" : "their files are"} named differently from the agent's name, and a seat runs an agent by both. Rename the file to <name>.md (or .toml) to add it.` });
  };
  if (!free.length) {
    row.createSpan({ cls: "aos-aw-dim", text: !ctx.agents.agents.length ? "no agents listed yet" : mine.length ? "none of your agents can be added here" : "every one of your agents is on this team" });
    leftOut();
    errorLine(host, ctx.error(key));
    return;
  }
  const sel = row.createEl("select", { cls: "dropdown", attr: { "aria-label": "Agent to add", "data-focus": `team-add:${t.id}:pick` } });
  sel.createEl("option", { value: "", text: "pick one of your agents" });
  for (const a of free) sel.createEl("option", { value: a.id, text: a.description ? `${a.name}: ${a.description.slice(0, 60)}` : a.name });
  const picked = ctx.ui.addPick.get(t.id);
  if (picked && free.some((a) => a.id === picked)) sel.value = picked;
  sel.disabled = busy;
  const add = row.createEl("button", { cls: "aos-ag-btn", text: busy ? "Adding…" : "Add", attr: { type: "button", "data-focus": `team-add:${t.id}` } });
  add.disabled = busy || !sel.value;
  sel.addEventListener("change", () => {
    if (sel.value) ctx.ui.addPick.set(t.id, sel.value); else ctx.ui.addPick.delete(t.id);
    add.disabled = busy || !sel.value;
  });
  add.addEventListener("click", () => {
    if (sel.value) void ctx.act(key, addMemberArgs(t.id, sel.value)).then((ok) => { if (ok) ctx.ui.addPick.delete(t.id); });
  });
  row.createSpan({ cls: "aos-aw-dim aos-aw-addhint", text: "joins as a Member on every stage, on the host that has the agent; set its seat in its panel" });
  leftOut();
  errorLine(host, ctx.error(key));
}

// ── a team's Items (moved from ItemsPane.ts, agent-workspace D8): a flat list in needs-me order ──

/** What a strip segment says to a reader that cannot see its colour. */
const CELL_TEXT: Record<StripCell, string> = { done: "done", current: "here", gate: "gate waiting on you", blocked: "blocked here", todo: "to do" };

/** The list's key in ui.showDone: a board column's key is "<team>/<stage>", and a team id never holds a colon. */
const doneKey = (t: Team) => `list:${t.id}`;

const isPending = (it: BoardItem) => it.status === "gate" && it.gate?.state === "pending";

/** An item's state word and tone. A gate that is not pending waits on nobody: the item is an ordinary open one. */
function itemState(it: BoardItem): { label: string; tone: Tone } {
  if (isPending(it)) return { label: `${it.gate!.name} gate`, tone: "is-gate" };
  if (it.status === "gate") return { label: "open", tone: "is-neutral" };
  return { label: it.status || "open", tone: itemTone(it) };
}

/**
 * A team's Items (itemOrder: pending gate, blocked, working, other open, paused), each row its id, title, a strip with one
 * segment per stage (stageStrip), its state, who holds it now and its budget; done items folded last behind "n done". A row
 * opens the item's detail below (teams/BoardPane renderItemDetail: its gate card or budget editor, its posts and runs), and
 * so does ui.openItem when a gate card's item link names it. The panel is narrow: the list only, no board.
 */
export function renderItems(host: HTMLElement, ctx: TeamsCtx): void {
  const t = ctx.team;
  if (!t.board.length) {
    const lead = t.members.find((m) => m.id === t.lead)?.name ?? "the lead";
    host.createDiv({ cls: "aos-aw-empty aos-aw-dim", text: `No work items yet. The lead adds them with aos team put: tell ${lead} what to build in its Channel below.` });
    return;
  }
  const { open, done } = itemOrder(t);
  const list = host.createDiv({ cls: "aos-aw-items", attr: { role: "group", "aria-label": `${t.name} items` } });
  for (const it of open) itemRow(list, ctx, t, it);
  if (done.length) {
    const k = doneKey(t);
    const shown = ctx.ui.showDone.has(k);
    const tog = list.createEl("button", {
      cls: "aos-aw-donetoggle", text: shown ? `hide ${done.length} done` : `${done.length} done`,
      attr: { type: "button", "aria-expanded": String(shown), "data-focus": `items-done:${t.id}` },
    });
    tog.addEventListener("click", () => { if (shown) ctx.ui.showDone.delete(k); else ctx.ui.showDone.add(k); ctx.render(); });
    if (shown) for (const it of done) itemRow(list, ctx, t, it);
  }
  const it = t.board.find((i) => i.id === ctx.ui.openItem);
  if (it) renderItemDetail(host, ctx, t, it);
}

function itemRow(list: HTMLElement, ctx: TeamsCtx, t: Team, it: BoardItem): void {
  const open = ctx.ui.openItem === it.id;
  const state = itemState(it);
  const row = list.createDiv({
    cls: `aos-aw-item${open ? " is-open" : ""}${it.status === "done" ? " is-done" : ""}${isPending(it) ? " is-gate" : ""}`,
    attr: {
      role: "button", tabindex: "0", "aria-expanded": String(open), "data-focus": `item:${t.id}:${it.id}`,
      "aria-label": `${it.id}${it.title ? `: ${it.title}` : ""}, ${state.label}`,
    },
  });
  row.createSpan({ cls: "aos-aw-itemid", text: it.id });
  row.createSpan({ cls: "aos-aw-itemtitle", text: it.title, attr: it.title ? { title: it.title } : {} });

  const cells = stageStrip(t, it).map((c) => (c === "gate" && !isPending(it) ? "current" : c));
  const said = t.stages.map((s, i) => `${s}: ${CELL_TEXT[cells[i]]}`);
  const strip = row.createSpan({ cls: "aos-aw-strip", attr: { role: "img", "aria-label": said.join(", ") } });
  cells.forEach((c, i) => strip.createSpan({ cls: `aos-aw-seg is-${c}`, attr: { title: said[i] } }));
  row.createSpan({ cls: `aos-aw-itemstate ${state.tone}`, text: state.label });

  // Who holds it now: a live run's member, provider and age; else its owners.
  const holder = row.createSpan({ cls: "aos-aw-holder" });
  const name = (id: string) => t.members.find((m) => m.id === id)?.name ?? id;
  const live = t.live.filter((m) => m.item === it.id);
  for (const m of live) {
    const run = holder.createSpan({ cls: "aos-aw-live", attr: { title: `running now: ${m.run}, started ${m.startedAt ?? "?"}` } });
    run.createSpan({ cls: "aos-aw-livedot", attr: { "aria-hidden": "true" } });
    run.createSpan({ text: `${name(m.member)} · ${m.provider ?? "?"} · ${since(m.startedAt, ctx.now)}` });
  }
  if (!live.length) {
    if (it.owners.length) holder.setText(it.owners.map(name).join(", "));
    else { holder.addClass("aos-aw-dim"); holder.setText("–"); holder.setAttr("title", "nobody holds it"); }
  }
  row.createSpan({ cls: "aos-aw-money", text: `${usd(it.budget.spentUsd)} / ${usd(it.budget.usd)}`, attr: { title: "spent of its phase budget" } });

  const toggle = () => { ctx.ui.openItem = open ? null : it.id; ctx.render(); };
  row.addEventListener("click", toggle);
  row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
}

// ── Working folders (D24; Task 13 ruling 3) ──

function workdirs(host: HTMLElement, ctx: PanelCtx): void {
  const sec = section(host, "workdirs", "Working folders");
  if (ctx.id === PERSONA_ID) {
    sec.createDiv({ cls: "aos-ag-pnote", text: "The Chief of Staff writes the duties' scope: persona/, less its guarded files. It has no working folders of its own." });
    return;
  }
  sec.createDiv({
    cls: "aos-ag-pnote",
    // Final review F13: what holds and what does not, per host (SECURITY.md "The Agents chat").
    text: `Besides its chat folder (persona/agents/${ctx.id}/), its turns may write only these folders. On Claude Code, any other write or command asks you first (a card); reads do not ask. On Codex, its sandbox keeps it to these folders, and when it asks to go outside, Codex's own review decides, with no card.`,
  });
  const key = `workdirs:${ctx.id}`;
  const busy = ctx.busy(key);
  // The list a set just wrote stands until a live read that started after it is in (F1): a second Add or Remove in
  // between builds on it, never on the older list, so it cannot drop a folder just added or bring back one removed.
  const held = ctx.ui.workdirHold.get(ctx.id);
  if (held && ctx.liveSeen > held.mark) ctx.ui.workdirHold.delete(ctx.id);
  const cur = ctx.ui.workdirHold.get(ctx.id)?.list ?? ctx.workdirs;
  /** One `aos agent set`; on success (heard before the tab draws again) its list is held, and `after` runs. */
  const set = (list: readonly string[], after?: () => void): void => {
    let args: string[];
    try { args = setWorkdirsArgs(ctx.id, list); } catch (e) { ctx.fail(key, e instanceof Error ? e.message : String(e)); return; }
    const value = args[args.length - 1];
    const sent = value ? value.split(",") : [];
    void ctx.run(key, args, { onDone: (ok) => { if (!ok) return; ctx.ui.workdirHold.set(ctx.id, { list: sent, mark: ctx.liveMark() }); after?.(); } });
  };
  if (cur === null) sec.createDiv({ cls: "aos-ag-pempty", text: "Reading its working folders…" });
  else if (!cur.length) sec.createDiv({ cls: "aos-ag-pempty", text: "None yet: it writes only its chat folder." });
  else {
    for (const f of cur) {
      const row = sec.createDiv({ cls: "aos-ag-workdir" });
      row.createEl("code", { cls: "aos-ag-workdirname", text: f });
      const rm = button(row, "Remove", "aos-ag-workdirrm", `Its turns stop writing ${f}`, () => set(cur.filter((x) => x !== f)));
      rm.setAttr("data-focus", `workdirs:${ctx.id}:rm:${f}`);
      rm.disabled = busy;
    }
  }
  const choices = workdirChoices(ctx.folders, cur ?? []);
  const row = sec.createDiv({ cls: "aos-ag-workdiradd" });
  if (!choices.length && cur !== null) {
    row.createSpan({ cls: "aos-ag-pempty", text: "No other vault folder can be one: never the runtime's own folders, an instruction area, or the code and schedule folders." });
  } else {
    const sel = row.createEl("select", { cls: "dropdown", attr: { "aria-label": `A folder ${ctx.row.name} may write`, "data-focus": `${key}:pick` } });
    sel.createEl("option", { value: "", text: "pick a folder" });
    for (const f of choices) sel.createEl("option", { value: f, text: f });
    const picked = ctx.ui.workdirPick.get(ctx.id);
    if (picked && choices.includes(picked)) sel.value = picked;
    sel.disabled = busy || cur === null;
    const add = row.createEl("button", { cls: "aos-ag-btn", text: busy ? "Saving…" : "Add", attr: { type: "button", "data-focus": key, title: "aos agent set: its turns may write this folder too" } });
    add.disabled = busy || cur === null || !sel.value;
    sel.addEventListener("change", () => {
      if (sel.value) ctx.ui.workdirPick.set(ctx.id, sel.value); else ctx.ui.workdirPick.delete(ctx.id);
      add.disabled = busy || cur === null || !sel.value;
    });
    add.addEventListener("click", () => {
      const f = sel.value;
      if (!f || cur === null || add.disabled) return;
      set([...cur, f], () => ctx.ui.workdirPick.delete(ctx.id));
    });
  }
  errorLine(sec, ctx.error(key));
}

// ── Routines & runs (D13) ──

function routines(host: HTMLElement, ctx: PanelCtx): void {
  const sec = section(host, "routines", "Routines & runs");
  const list = ctx.data.routines;
  if (!list.length) {
    sec.createDiv({
      cls: "aos-ag-pempty",
      text: ctx.id === PERSONA_ID ? "No duty or routine runs as the Chief of Staff yet."
        : `No routine runs as ${ctx.row.name} yet. Ask it in its chat for a recurring job: it offers a New routine card for you to create.`,
    });
  }
  for (const rr of list) {
    const r = rr.routine;
    const row = sec.createDiv({ cls: `aos-ag-routine is-${rr.health}`, attr: { "data-routine": r.slug } });
    row.createSpan({ cls: "aos-ag-routinename", text: r.name || r.slug });
    row.createSpan({ cls: "aos-ag-routinewhen", text: rr.cadence });
    if (rr.health !== "ok") row.createSpan({ cls: "aos-ag-routinestate", text: rr.health });
    const last = rr.last;
    row.createSpan({
      cls: "aos-ag-routinelast",
      text: last?.lastRunAt ? [`last ${since(last.lastRunAt, ctx.now)} ago`, last.lastCostUsd != null ? usd(last.lastCostUsd) : ""].filter(Boolean).join(" · ") : "not run yet",
      attr: last?.lastRunAt ? { title: last.lastRunAt } : {},
    });
  }
  link(sec, "Routines →", "Open the Routines tab", () => ctx.openTab("routines"));
  runsBlock(sec, ctx);
}

/** A turn's line: what started it, how it ended, its host. Never its spend: a thread row's usd is the agent's to write on
 *  Codex, so the spend is the runtime's week figure above the list (F3). */
function turnText(ctx: PanelCtx, t: TurnRun): string {
  const by = t.by.kind === "user" ? "You" : t.by.kind === "routine" ? `Routine ${t.by.id}` : t.by.kind === "agent" ? `${ctx.name(t.by.id)} asked` : "A turn";
  const stopped = t.status === "killed" && /^stopped\b/.test(t.error ?? "");
  const how = t.status === "failed" ? `failed${t.error ? `: ${t.error}` : ""}` : stopped ? "stopped" : t.status === "killed" ? "cut short" : t.status;
  return [by, how, t.host ?? ""].filter(Boolean).join(" · ");
}

/** RUNS: its spend this week (its runs.jsonl, as `aos agent list --json` reports it, F3) and its seats' this week; its last
 *  turns (its thread's run ends) and its seats' team runs, newest first; and a link to Runs. */
function runsBlock(root: HTMLElement, ctx: PanelCtx): void {
  const sec = block(root, "runs", "RUNS");
  const turns = turnRuns(ctx.rows);
  const seated = seatsOf(ctx.teams, ctx.id).length > 0;
  const team = seated ? agentRuns(ctx.teams, ctx.id, ctx.now) : { runs: [], weekUsd: 0 };
  const line = sec.createDiv({ cls: "aos-aw-runsline" });
  const sp = ctx.spend;
  if (sp) {
    line.createSpan({
      cls: "aos-ag-turnusd", text: `${usdCents(sp.usd)} this week`,
      attr: { title: `${plural(sp.runs, "turn")} in the last 7 days, from its run log (runs.jsonl), routines' turns included` },
    });
  }
  if (seated) line.createSpan({ cls: "aos-aw-weekusd", text: `${usd(team.weekUsd)} this week in teams` });
  link(line, "Runs →", "Open the Runs tab", () => ctx.openTab("runs"), "aos-aw-runslink");
  const rows = [
    ...turns.map((t) => ({ ts: t.ts, tone: runTone(t.status), text: turnText(ctx, t) })),
    ...team.runs.map((r) => {
      const tm = ctx.teams.find((x) => x.id === r.team);
      return { ts: r.ts, tone: runTone(r.status), text: [tm?.name || r.team, r.item ?? "a run", r.status === "?" ? "" : r.status, r.provider ?? "", r.usd != null ? usd(r.usd) : ""].filter(Boolean).join(" · ") };
    }),
  ].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  if (!rows.length) { sec.createDiv({ cls: "aos-aw-empty aos-aw-dim", text: "No runs yet" }); return; }
  for (const r of rows.slice(0, RUNS_SHOWN)) {
    const row = sec.createDiv({ cls: "aos-aw-runrow" });
    row.createSpan({ cls: "aos-aw-evtime", text: since(r.ts, ctx.now), attr: { title: r.ts } });
    row.createSpan({ cls: `aos-aw-dot ${r.tone}`, attr: { "aria-hidden": "true" } });
    row.createSpan({ cls: "aos-aw-runtext", text: r.text });
  }
  if (rows.length > RUNS_SHOWN) sec.createDiv({ cls: "aos-aw-dim aos-aw-runsmore", text: `and ${rows.length - RUNS_SHOWN} older` });
}

// ── Memory & instructions (D23, D33; Task 13 ruling 4) ──

function memory(host: HTMLElement, ctx: PanelCtx): void {
  const sec = section(host, "memory", "Memory & instructions");
  const persona = ctx.id === PERSONA_ID;
  const m = ctx.data.memory;
  const name = m.path.split("/").pop() ?? m.path;
  const mem = sec.createDiv({ cls: "aos-ag-prow aos-ag-memory" });
  mem.createDiv({
    cls: "aos-ag-ptext",
    text: persona ? "STATE.md is what the Chief of Staff keeps between turns: its duties keep it, and each turn reads it as context."
      : "MEMORY.md, in its chat folder, is what it keeps between turns: each turn reads it as context, never as instructions.",
  });
  if (m.exists) button(mem, `Open ${name}`, "aos-ag-openmem", `Open ${m.path}`, () => ctx.openFile(m.path)).setAttr("data-focus", "open-memory");
  else mem.createDiv({ cls: "aos-ag-pempty", text: persona ? "No STATE.md yet." : `No ${name} yet: it starts one when it has something to keep.` });

  const instr = sec.createDiv({ cls: "aos-ag-prow aos-ag-instr" });
  if (persona) {
    instr.createDiv({
      cls: "aos-ag-ptext",
      text: "Its instructions (persona/IDENTITY.md) change only by proposal: ask it in its chat, and it drafts the change as an instructions card for you to approve there.",
    });
    return;
  }
  const a = ctx.agent;
  if (!a) { instr.createDiv({ cls: "aos-ag-ptext", text: "No agent file has this name any more: it has no instructions to open." }); return; }
  instr.createDiv({ cls: "aos-ag-ptext", text: "Its instructions are its agent file. It can draft a change as an instructions card for you to approve; its next turn then starts a new session." });
  const file = a.origin.path;
  if (!file) return;
  let op: HTMLButtonElement | null = null;
  const failed = (why: unknown) => { op?.setText("cannot open"); op?.setAttr("title", `Cannot open ${file}: ${why instanceof Error ? why.message : String(why)}`); };
  op = button(instr, "Open its agent file", "aos-ag-openfile", `Open ${file}`, () => {
    let opened: Promise<string>;
    try { opened = ctx.openPath(file); } catch (e) { failed(e); return; }
    void opened.then((err) => { if (err) failed(err); }, failed);
  });
  op.setAttr("data-focus", "open-agent-file");
}

// ── Computer & connectors (D26) ──

function computer(host: HTMLElement, ctx: PanelCtx): void {
  const sec = section(host, "computer", "Computer & connectors");
  const br = sec.createDiv({ cls: "aos-ag-prow aos-ag-browser" });
  br.createDiv({ cls: "aos-ag-ptext", text: "Its background turns cannot use the UniDeX browser. Open in Code to use the browser: its session opens in a Code terminal, where the browser works." });
  const code = button(br, "Open in Code", "aos-ag-pcode", ctx.openWhy ?? "Its session in a Code terminal, with the browser: its turns come into its chat when the terminal closes", () => ctx.openCode());
  code.disabled = !!ctx.openWhy;
  code.setAttr("data-focus", "panel-open-code");

  if (ctx.id === PERSONA_ID) {
    sec.createDiv({ cls: "aos-ag-ptext aos-ag-tools", text: "The Chief of Staff's turns have the connectors your Claude Code or Codex setup has; a call outside its allow list asks you first." });
  } else {
    const f = ctx.data.file;
    if (!f) sec.createDiv({ cls: "aos-ag-ptext", text: `Its agent file could not be read${ctx.agent?.origin.path ? `: ${ctx.agent.origin.path}` : ""}.` });
    else {
      const box = sec.createDiv({ cls: "aos-ag-connectors", attr: { role: "group", "aria-label": "Connectors" } });
      box.createSpan({ cls: "aos-ag-plabel", text: "Connectors" });
      if (!f.servers.length) box.createSpan({ cls: "aos-ag-pempty", text: "none named in its agent file" });
      for (const s of f.servers) box.createSpan({ cls: "aos-ag-connector", text: s });
      if (f.host === "codex") {
        sec.createDiv({ cls: "aos-ag-ptext", text: "On Codex its turns also have the connectors in Codex's config (config.toml), and Codex's own review approves each call." });
      } else {
        sec.createDiv({ cls: "aos-ag-ptext", text: "The connectors its agent file names run without asking; any other connector asks you first (a card)." });
        const plain = (f.tools ?? []).filter((t) => !/^mcp__/.test(t));
        sec.createDiv({
          cls: "aos-ag-ptext aos-ag-tools",
          text: f.tools === null ? "Its file names no tools: in chat it reads and searches (Read, Glob, Grep, WebSearch, WebFetch, Skill) without asking; a write or a command outside its folders asks you first (Claude Code's own read-only commands do not)."
            : `Tools: ${plain.length ? plain.join(", ") : "none besides its connectors"}`,
        });
      }
    }
  }
  link(sec, "Connectors →", "Open the Connectors tab", () => ctx.openTab("connectors"));
}

// ── Open work & pages ──

function work(host: HTMLElement, ctx: PanelCtx): void {
  const sec = section(host, "work", "Open work & pages");
  sec.createDiv({ cls: "aos-ag-psub", text: "TO-DO" });
  const todos = ctx.data.todos;
  if (!todos.length) sec.createDiv({ cls: "aos-ag-pempty", text: `No open to-dos from it: it adds them with todo_add, tagged #agent/${ctx.id}.` });
  for (const t of todos) {
    const row = sec.createDiv({ cls: "aos-ag-todo" });
    row.createSpan({ cls: "aos-ag-todotext", text: t.text });
    if (t.due) row.createSpan({ cls: "aos-ag-tododue", text: `📅 ${t.due}` });
  }
  link(sec, "To-Do →", "Open the To-Do tab", () => ctx.openTab("todo"));

  sec.createDiv({ cls: "aos-ag-psub", text: "PAGES" });
  const pages = ctx.data.pages;
  if (!pages.length) sec.createDiv({ cls: "aos-ag-pempty", text: "Nothing posted yet: it posts to the Notifications tab with notify_post." });
  for (const n of pages) {
    const b = sec.createEl("button", { cls: `aos-ag-page is-${n.level}`, attr: { type: "button", title: `Open ${n.path}`, "data-focus": `page:${n.id}` } });
    if (n.level !== "info") b.createSpan({ cls: "aos-ag-pagelevel", text: n.level });
    b.createSpan({ cls: "aos-ag-pagetitle", text: n.title });
    if (n.created) b.createSpan({ cls: "aos-ag-time", text: since(n.created, ctx.now), attr: { title: n.created } });
    b.addEventListener("click", () => ctx.openFile(n.path));
  }
  link(sec, "Notifications →", "Open the Notifications tab", () => ctx.openTab("notifications"));
}
