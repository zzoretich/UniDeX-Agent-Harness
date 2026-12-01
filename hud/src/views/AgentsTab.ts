import { Notice } from "obsidian";
import type { TAbstractFile } from "obsidian";
import * as path from "path";
import type AgenticOSPlugin from "../../main";
import type { RevealTarget, WorkbenchView } from "./WorkbenchView";
import { NewTeamModal } from "../ui/NewTeamModal";
import { PERSONA_IDENTITY_PATH, readAgenticosJson, sessionHosts, SessionHost } from "../data/aosConfig";
import { AgentsCache, AGENTS_PATH, emptyAgents, readAgents, agentsStale } from "../data/agents";
import { AOS_CLI, failureText } from "../data/aosRun";
import { Team, TEAMS_DIR, readTeams, diskAdapter, touchesTeams } from "../data/teams";
import { TeamRunner, teamRunner, teamFailure, ListJson, LIST_ARGS as TEAM_LIST_ARGS } from "../data/teamWriter";
import { AgentRunner, agentRunner, LIST_ARGS as AGENT_LIST_ARGS } from "../data/agentWriter";
import {
  AgentLive, CHAT_WINDOW, ListModel, PERSONA_ID, PersonaState, ThreadRow, listModel, needsYou, parseLive, readPersona, readThread, threadIds,
  touchesThreads,
} from "../data/agentThreads";
import { agentsBadge } from "../data/badges";
import { AgentsCtx, ListFilter, findRow, renderList, rowKey, teamFold } from "./agents/List";

/** While the tab is showing it re-reads every TICK_MS (ages move on) and asks `aos team list` to sweep killed runs once
 *  SWEEP_EVERY_MS has passed: a dispatcher that died silently is recorded within a minute. */
const TICK_MS = 30_000;
const SWEEP_EVERY_MS = 45_000;
/** `aos agent list --json` (who is running, held or queued) is asked again after a chat changes, at most this often. */
const LIVE_EVERY_MS = 3_000;
/** A torn team file is an append in flight: read again shortly, a few times at most. */
const TORN_RETRY_MS = 400;
const TORN_RETRIES = 5;
/** A stale agents cache asks for `aos agents sync` at most this often. */
const SYNC_EVERY_MS = 60_000;
const TAB = "agent-teams";
/** The busy and error key of + New team's `aos team new`. */
const NEW_KEY = "new";
/** The Chief of Staff's kill switch (D19): the hero reads it. */
const PERSONA_DISABLED = "persona/DISABLED";

/**
 * AGENTS (spec 2026-11-29-agents-chat D1-D5, D16, D17, §4.7) — a chat panel for your agents, the Chief of Staff on top, in
 * place of the Agent Workspace console. Left, the list (agents/List.ts over data/agentThreads.ts listModel): the hero card,
 * the chips, AGENTS, GROUPS, the other teams folded, the plugin agents; beside it the selected agent's chat. It reads the
 * chats under persona/agents/, the teams, brain/_index/agents.json and the persona's files itself, asks `aos agent list
 * --json` who is running, and writes only through the runtime, whose file events re-render it; a periodic `aos team list`
 * sweeps team runs whose dispatcher died. The rail keeps the id "agent-teams" (D2), and its badge counts pending gates
 * plus open cards (D17); WorkbenchView keeps it current, and so does each read here.
 */
export class AgentsTab {
  private host: HTMLElement | null = null;
  private listHost: HTMLElement | null = null;
  private teams: Team[] = [];
  private loaded = false;
  private agents: AgentsCache = emptyAgents();
  private hosts: SessionHost[] = ["claude"];
  private persona: PersonaState = { setUp: false, disabled: false, name: null, about: null };
  /** Each chat's tail, by agent id: its open cards and last line are near the end. */
  private threads = new Map<string, ThreadRow[]>();
  /** `aos agent list --json`, null before its first answer. */
  private live: Map<string, AgentLive> | null = null;
  private runtimeNote: string | null = null;
  private liveNote: string | null = null;
  private readError: string | null = null;
  private busyKeys = new Set<string>();
  private errors = new Map<string, string>();
  private listenersRegistered = false;
  private refreshDebounce: number | null = null;
  /** A file event other than a chat's since the last read: the next scheduled read reads everything. */
  private pendingFull = false;
  private tick: number | null = null;
  private tornRetries = 0;
  private sweepAt = 0;
  private sweeping = false;
  private agentsSyncAt = 0;
  private liveAt = 0;
  private liveBusy = false;
  private liveAgain = false;
  private liveTimer: number | null = null;
  private readGen = 0;
  /** The row whose chat is shown, by its list key: the Chief of Staff's, home (D7), until another is picked. */
  private selected: string = PERSONA_ID;
  private filter: ListFilter = "all";
  /** The folds open: every team and the plugin agents start folded (D4). */
  private open = new Set<string>();
  /** How the tab was last brought up, to settle once the files are read: a rail click keeps the row shown; a link selects
   *  the row it names, or with none the agent that has waited longest on you (D17). */
  private want: { via: "rail" | "link"; node: string | null; pane: string | null } | null = null;

  constructor(private plugin: AgenticOSPlugin, private wb: WorkbenchView) {}

  mount(host: HTMLElement): void {
    this.host = host;
    if (!this.listenersRegistered) {
      this.listenersRegistered = true;
      const hit = (p: string) => touchesTeams(p) || touchesThreads(p) || p === AGENTS_PATH || p === PERSONA_IDENTITY_PATH || p === PERSONA_DISABLED;
      const watch = (f: TAbstractFile, oldPath?: string) => {
        if (!hit(f.path) && !(oldPath !== undefined && hit(oldPath))) return;
        // A chat's row (a turn streams them) reads the chats again, not the teams.
        this.schedule(250, touchesThreads(f.path) && (oldPath === undefined || touchesThreads(oldPath)));
      };
      const vault = this.plugin.app.vault;
      this.wb.registerEvent(vault.on("modify", (f) => watch(f)));
      this.wb.registerEvent(vault.on("create", (f) => watch(f)));
      this.wb.registerEvent(vault.on("delete", (f) => watch(f)));
      this.wb.registerEvent(vault.on("rename", (f, oldPath) => watch(f, oldPath)));
    }
    if (this.tick === null) this.tick = window.setInterval(() => { if (this.wb.isTabActive(TAB)) void this.refresh(); }, TICK_MS);
    // setTab refreshes the tab right after mounting it.
    this.want = { via: "rail", node: null, pane: null };
  }

  unmount(): void {
    if (this.refreshDebounce !== null) { window.clearTimeout(this.refreshDebounce); this.refreshDebounce = null; }
    if (this.tick !== null) { window.clearInterval(this.tick); this.tick = null; }
    if (this.liveTimer !== null) { window.clearTimeout(this.liveTimer); this.liveTimer = null; }
  }

  /** Another tab is shown: the next visit settles its own row. */
  leave(): void { this.want = null; }

  /** What open() hands the tab after mounting it: an agent ("agent:<id>"), a team ("team:<id>": its lead, whose chat
   *  holds its work, D16), "needs" (the Needs you chip), or none; a tour step's pane by kind. */
  reveal(t: RevealTarget): void {
    this.want = { via: "link", node: t.node ?? null, pane: t.pane ?? null };
    if (this.loaded) this.render();
  }

  /** Shows a row's chat. */
  select(key: string): void {
    this.selected = key;
    this.render();
  }

  private schedule(ms = 250, chatsOnly = false): void {
    if (!chatsOnly) this.pendingFull = true;
    if (this.refreshDebounce !== null) window.clearTimeout(this.refreshDebounce);
    this.refreshDebounce = window.setTimeout(() => {
      this.refreshDebounce = null;
      const full = this.pendingFull;
      this.pendingFull = false;
      if (full) void this.refresh(); else this.refreshChats();
    }, ms);
  }

  /** Each chat's tail, by agent id. */
  private readChats(): Map<string, ThreadRow[]> {
    const vault = this.plugin.vaultRoot();
    return new Map(threadIds(vault).map((id) => [id, readThread(vault, id, { last: CHAT_WINDOW }).rows]));
  }

  /** Only chats changed: they are read again, the teams kept as last read. */
  private refreshChats(): void {
    if (!this.loaded) { void this.refresh(); return; }
    const seq = this.wb.nextAgentsRead();
    this.threads = this.readChats();
    if (!this.readError) this.wb.setAgentsBadge(agentsBadge(this.teams, this.threads.values()), seq);
    if (this.wb.isTabActive(TAB)) this.wantLive();
    this.render();
  }

  async refresh(): Promise<void> {
    // Reads overlap (mount, file events, actions, the clock): only the newest one's result is applied.
    const gen = ++this.readGen;
    const seq = this.wb.nextAgentsRead();
    const vault = this.plugin.vaultRoot();
    let teams: Team[] | null = null;
    let err: string | null = null;
    try { teams = await readTeams(diskAdapter(vault)); } catch (e) { err = `${TEAMS_DIR} could not be read: ${e instanceof Error ? e.message : String(e)}`; }
    if (gen !== this.readGen) return;
    if (teams) this.teams = teams;
    this.readError = err;
    this.agents = readAgents(vault);
    this.hosts = sessionHosts(readAgenticosJson(this.plugin.claudeConfigDir()));
    this.persona = readPersona(vault);
    this.threads = this.readChats();
    this.loaded = true;
    if (teams) this.wb.setAgentsBadge(agentsBadge(teams, this.threads.values()), seq);
    if (this.teams.some((t) => t.torn)) { if (this.tornRetries++ < TORN_RETRIES) this.schedule(TORN_RETRY_MS); } else this.tornRetries = 0;
    // The runtime is asked for anything only while the tab is shown: who is running, the agents list when it is old (at
    // most once a minute; its file event re-reads it), and the sweep.
    if (this.wb.isTabActive(TAB)) {
      this.wantLive();
      if (agentsStale(this.agents) && Date.now() - this.agentsSyncAt > SYNC_EVERY_MS) this.syncAgents();
      if (this.teams.length && Date.now() - this.sweepAt > SWEEP_EVERY_MS) void this.sweep();
    }
    this.render();
  }

  // ── the runtime (every write spawns it; its file events re-render) ──

  private runEnv(): { node: string; vault: string; configDir: string; env: Record<string, string> } {
    const configDir = this.plugin.claudeConfigDir();
    // CLAUDE_CONFIG_DIR: the runtime finds agents in the folder this plugin is set to, not only the default one.
    return { node: this.plugin.nodeBin(), vault: this.plugin.vaultRoot(), configDir, env: { CLAUDE_CONFIG_DIR: configDir } };
  }
  private teamCli(): TeamRunner { return teamRunner(this.runEnv()); }
  private agentCli(): AgentRunner { return agentRunner(this.runEnv()); }

  /** `aos agents sync` against this tab's vault and config folder. */
  private syncAgents(): void {
    this.agentsSyncAt = Date.now();
    this.plugin.runBrainScript(AOS_CLI, ["agents", "sync"], () => this.schedule(), {
      env: { AOS_VAULT: this.plugin.vaultRoot(), AOS_CONFIG: path.join(this.plugin.claudeConfigDir(), "agenticos.json"), CLAUDE_CONFIG_DIR: this.plugin.claudeConfigDir() },
    });
  }

  /** `aos team list --json`: records any killed team run (its file events re-render). */
  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    this.sweepAt = Date.now();
    try {
      const r = await this.teamCli().json<ListJson>(TEAM_LIST_ARGS);
      if (r.json) this.runtimeNote = null;
      else {
        const f = teamFailure(r);
        this.runtimeNote = f.upgrade ? f.text : `aos team list failed: ${f.text}`;
      }
    } finally { this.sweeping = false; }
    this.schedule();   // re-read what the sweep recorded, without waiting for its file events
  }

  /** Asks `aos agent list --json` again, at most every LIVE_EVERY_MS, and once more after one in flight when a chat
   *  changed meanwhile: a turn that starts or ends shows within seconds, and the 30 s tick catches the rest. */
  private wantLive(): void {
    if (this.liveBusy) { this.liveAgain = true; return; }
    if (this.liveTimer !== null) return;
    const wait = Math.max(0, this.liveAt + LIVE_EVERY_MS - Date.now());
    this.liveTimer = window.setTimeout(() => { this.liveTimer = null; void this.fetchLive(); }, wait);
  }

  private async fetchLive(): Promise<void> {
    if (!this.wb.isTabActive(TAB)) return;
    this.liveBusy = true;
    this.liveAt = Date.now();
    try {
      const r = await this.agentCli().json<unknown>(AGENT_LIST_ARGS);
      if (r.json) { this.live = parseLive(r.json); this.liveNote = null; }
      else this.liveNote = /Cannot find module/.test(r.stderr) ? "This vault's runtime has no aos agent yet: run aos upgrade" : `aos agent list failed: ${failureText(r)}`;
    } finally { this.liveBusy = false; }
    if (this.liveAgain) { this.liveAgain = false; this.wantLive(); }
    this.render();
  }

  private async act(key: string, args: string[]): Promise<boolean> {
    if (this.busyKeys.has(key)) return false;
    this.busyKeys.add(key);
    this.errors.delete(key);
    this.render();
    let ok = false;
    try {
      const r = await this.teamCli().run(args);
      ok = r.code === 0;
      if (ok) { const line = r.stdout.trim().split("\n")[0]; if (line) new Notice(line); } else this.errors.set(key, teamFailure(r, args[0]).text);
    } finally { this.busyKeys.delete(key); }
    await this.refresh();   // the vault event may lag the CLI's exit
    return ok;
  }

  /** + New team (agent-workspace D14), one `aos team new` through act: the new team shows open under its name. */
  private newTeam(): void {
    new NewTeamModal(this.plugin.app, {
      agents: this.agents.agents, teams: this.teams, hosts: this.hosts, scanned: this.agents.scannedAt !== null,
      // newTeamArgs: ["new", <id>, …]
      onCreate: async (args) => { const ok = await this.act(NEW_KEY, args); if (ok) { this.open.add(teamFold(args[1])); this.render(); } return ok; },
      failure: () => this.errors.get(NEW_KEY) ?? null,
    }).open();
  }

  // ── selection ──

  /** Opens a team's fold and every team above it, so its rows are in view. */
  private unfold(m: ListModel, id: string): void {
    const byId = new Map(m.teams.map((g) => [g.team.id, g.team]));
    const seen = new Set<string>();
    for (let t = byId.get(id); t && !seen.has(t.id); t = t.parent ? byId.get(t.parent) : undefined) { seen.add(t.id); this.open.add(teamFold(t.id)); }
  }

  /** A team's row: the Chief of Staff for its own team (D30), else its lead's seat, its fold opened (D16: a team's work
   *  lives in its lead's panel). */
  private teamRow(m: ListModel, id: string): string | null {
    if (m.hero.team === id) return PERSONA_ID;
    const g = m.teams.find((x) => x.team.id === id);
    if (!g) return null;
    this.unfold(m, id);
    return g.rows.find((r) => r.lead)?.id ?? null;
  }

  /** The row a link asks for, or null to keep the one shown. */
  private asked(m: ListModel, want: { node: string | null; pane: string | null }): string | null {
    const oldest = needsYou(m)[0];
    const { node, pane } = want;
    if (node?.startsWith("agent:")) { const id = node.slice("agent:".length); return findRow(m, id) ? id : null; }
    if (node?.startsWith("team:")) return this.teamRow(m, node.slice("team:".length));
    if (node === "needs" || pane === "needs") { this.filter = "needs"; return oldest ? rowKey(m, oldest) : null; }
    if (pane === "team") return m.teams[0] ? this.teamRow(m, m.teams[0].team.id) : PERSONA_ID;
    if (pane === "agent") return m.agents[0]?.id ?? null;
    // A link that names nothing (a gate in the status bar): the agent that has waited longest on you (D17).
    return !node && !pane && oldest ? rowKey(m, oldest) : null;
  }

  /** Settles the row shown: once per visit, and again when it is gone from the files (the Chief of Staff stands in). */
  private settle(m: ListModel): void {
    const want = this.want;
    this.want = null;
    if (want?.via === "link") {
      const k = this.asked(m, want);
      if (k) this.selected = k;
    }
    if (!findRow(m, this.selected)) this.selected = PERSONA_ID;
  }

  private ctx(m: ListModel): AgentsCtx {
    return {
      model: m, selected: this.selected, filter: this.filter, open: this.open, now: new Date(),
      select: (k) => this.select(k),
      setFilter: (f) => { if (f !== this.filter) { this.filter = f; this.render(); } },
      toggle: (k) => { if (this.open.has(k)) this.open.delete(k); else this.open.add(k); this.render(); },
      newTeam: () => this.newTeam(),
    };
  }

  // ── render ──

  private render(): void {
    if (!this.wb.isTabActive(TAB)) return;
    const host = this.host;
    if (!host) return;
    // A redraw (a chat's row landing, the clock, a pick) keeps the control in the list that had the keyboard and where
    // the list was scrolled to.
    const was = this.listHost && host.contains(this.listHost) ? this.listHost : null;
    const top = was?.scrollTop ?? 0;
    const active = host.ownerDocument.activeElement;
    const focus = was && active instanceof HTMLElement && was.contains(active)
      ? { key: active.closest("[data-walk]")?.getAttribute("data-key") ?? null, filter: active.closest("[data-filter]")?.getAttribute("data-filter") ?? null }
      : null;
    host.empty();
    this.listHost = null;

    const root = host.createDiv({ cls: "aos-ag" });
    this.notes(root);
    if (!this.loaded) return;
    const m = listModel({ agents: this.agents, teams: this.teams, threads: this.threads, live: this.live, persona: this.persona });
    this.settle(m);

    const body = root.createDiv({ cls: "aos-ag-body" });
    const list = body.createEl("nav", { cls: "aos-ag-list", attr: { "aria-label": "Agents", "data-tour": "agents-list" } });
    this.listHost = list;
    renderList(list, this.ctx(m));
    const main = body.createEl("section", { cls: "aos-ag-main", attr: { "data-key": this.selected } });
    this.renderMain(main, m);

    list.scrollTop = top;
    if (focus?.key) Array.from(list.querySelectorAll<HTMLElement>("[data-walk]")).find((e) => e.getAttribute("data-key") === focus.key)?.focus({ preventScroll: true });
    else if (focus?.filter) Array.from(list.querySelectorAll<HTMLElement>("[data-filter]")).find((e) => e.getAttribute("data-filter") === focus.filter)?.focus({ preventScroll: true });
  }

  /** What is wrong, above the panes: a team folder that could not be read, the runtime's refusals, Codex subagents off. */
  private notes(root: HTMLElement): void {
    if (this.loaded && !this.agents.codexAgents.on && this.hosts.includes("codex")) {
      root.createDiv({ cls: "aos-ag-note is-warn", text: `${this.agents.codexAgents.reason ?? "Codex subagents are off"} — Codex will not spawn these agents until it is on` });
    }
    for (const n of [this.runtimeNote, this.liveNote]) if (n) root.createDiv({ cls: "aos-ag-note is-warn", text: n });
    if (this.readError) root.createDiv({ cls: "aos-ag-note is-error", text: `${this.readError}. The teams below are as last read.` });
  }

  /** The selected agent's chat: its name and what it does, above where its thread is drawn. */
  private renderMain(main: HTMLElement, m: ListModel): void {
    const r = findRow(m, this.selected);
    if (!r) return;
    main.setAttr("aria-label", r.name);
    const head = main.createDiv({ cls: "aos-ag-mainhead" });
    head.createEl("h2", { cls: "aos-ag-maintitle", text: r.name });
    if (this.selected === PERSONA_ID) head.createSpan({ cls: "aos-ag-tag", text: "CHIEF OF STAFF" });
    const line = r === m.hero && m.hero.off ? "Chief of Staff is off" : r.about || r.last;
    if (line) main.createDiv({ cls: "aos-ag-mainline", text: line });
  }
}
