import { Component, MarkdownRenderer, Notice } from "obsidian";
import type { TAbstractFile } from "obsidian";
import * as path from "path";
import type AgenticOSPlugin from "../../main";
import type { RevealTarget, WorkbenchView } from "./WorkbenchView";
import { ConfirmModal } from "../ui/ConfirmModal";
import { NewTeamModal } from "../ui/NewTeamModal";
import { PERSONA_IDENTITY_PATH, readAgenticosJson, sessionHosts, SessionHost, claudeConfigDir as envClaudeConfigDir } from "../data/aosConfig";
import { AgentsCache, AGENTS_PATH, emptyAgents, readAgents, agentsStale } from "../data/agents";
import { AOS_CLI, failureText } from "../data/aosRun";
import { Team, TEAMS_DIR, readTeams, diskAdapter, touchesTeams, teamCommand, envPrefix } from "../data/teams";
import { TeamRunner, teamRunner, teamFailure, presetsOf, Presets, ListJson, LIST_ARGS as TEAM_LIST_ARGS } from "../data/teamWriter";
import { AgentRunner, agentRunner, agentFailure, LIST_ARGS as AGENT_LIST_ARGS } from "../data/agentWriter";
import { AgentLive, ListModel, ListRow, PERSONA_ID, PersonaState, gatesFor, listModel, parseLive, readPersona } from "../data/agentThreads";
import { agentsBadge } from "../data/badges";
import { env } from "../host";
import { TeamsCtx, TeamsUiState, Confirm } from "./teams/ui";
import { AgentsCtx, ListFilter, findRow, linkTarget, renderList, teamFold } from "./agents/List";
import { ChatCtx, renderChat } from "./agents/Chat";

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
/** How near its end the chat counts as read to the end, where a new row keeps it there. */
const AT_END_PX = 48;

/**
 * AGENTS (spec 2026-11-29-agents-chat D1-D5, D16, D17, §4.7) — a chat panel for your agents, the Chief of Staff on top, in
 * place of the Agent Workspace console. Left, the list (agents/List.ts over data/agentThreads.ts listModel): the hero card,
 * the chips, AGENTS, GROUPS, the other teams folded, the plugin agents; beside it the selected agent's chat
 * (agents/Chat.ts: its rows, cards, the gates drawn in it and the composer). It reads the teams, brain/_index/agents.json
 * and the persona's files itself; every chat's tail comes from WorkbenchView's one ChatTails, which the view reads when a
 * chat file changes and this tab only listens to (a hidden tab draws nothing). It asks `aos agent list --json` who is
 * running and writes only through the runtime (`aos agent`, `aos team`), whose file events re-render it; a periodic
 * `aos team list` sweeps team runs whose dispatcher died. The rail keeps the id "agent-teams" (D2), and its badge counts
 * pending gates plus open cards (D17); WorkbenchView keeps it current, and so does each read here.
 */
export class AgentsTab {
  private host: HTMLElement | null = null;
  private listHost: HTMLElement | null = null;
  private teams: Team[] = [];
  private loaded = false;
  private agents: AgentsCache = emptyAgents();
  private hosts: SessionHost[] = ["claude"];
  private persona: PersonaState = { setUp: false, disabled: false, name: null, about: null };
  /** `aos agent list --json`, null before its first answer. */
  private live: Map<string, AgentLive> | null = null;
  /** `aos team list --json`'s presets, for the gate cards' team ctx. */
  private presets: Presets | null = null;
  private runtimeNote: string | null = null;
  private liveNote: string | null = null;
  private readError: string | null = null;
  private busyKeys = new Set<string>();
  private errors = new Map<string, string>();
  private listenersRegistered = false;
  private unlisten: (() => void) | null = null;
  /** Set while this tab reads the chats itself (a full read): its own render follows, so the listener stays quiet. */
  private quiet = false;
  private refreshDebounce: number | null = null;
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
  /** Each agent's unsent message, kept across redraws (never carried to another agent). */
  private drafts = new Map<string, string>();
  /** The step runs shown open (`steps:<first step id>`). */
  private expanded = new Set<string>();
  /** A handoff the chat was opened at (D8): that chat's rows with the ref are marked, and scrolled to once. */
  private focus: { id: string; ref: string; scrolled: boolean } | null = null;
  /** The gate cards' place (teams/ui TeamsUiState): the budget picked on each. */
  private ui: TeamsUiState = {
    team: null, view: "items", gateUsd: new Map(), budgetUsd: new Map(), openItem: null, showDone: new Set(), channelItem: null, drafts: new Map(), addPick: new Map(),
  };
  /** The model the last render drew, for the links a card or a gate follows. */
  private model: ListModel | null = null;
  /** The Markdown renderer's lifetime for agents' replies. */
  private md = new Component();

  constructor(private plugin: AgenticOSPlugin, private wb: WorkbenchView) { this.md.load(); }

  mount(host: HTMLElement): void {
    this.host = host;
    if (!this.listenersRegistered) {
      this.listenersRegistered = true;
      // A chat's file is the view's to read (WorkbenchView.agentChats): this tab hears it through onChats.
      const hit = (p: string) => touchesTeams(p) || p === AGENTS_PATH || p === PERSONA_IDENTITY_PATH || p === PERSONA_DISABLED;
      // A hidden tab reads nothing: WorkbenchView recounts the badge for these files, and setTab reads it when shown.
      const watch = (f: TAbstractFile, oldPath?: string) => {
        if (!this.wb.isTabActive(TAB)) return;
        if (!hit(f.path) && !(oldPath !== undefined && hit(oldPath))) return;
        this.schedule(250);
      };
      const vault = this.plugin.app.vault;
      this.wb.registerEvent(vault.on("modify", (f) => watch(f)));
      this.wb.registerEvent(vault.on("create", (f) => watch(f)));
      this.wb.registerEvent(vault.on("delete", (f) => watch(f)));
      this.wb.registerEvent(vault.on("rename", (f, oldPath) => watch(f, oldPath)));
    }
    if (!this.unlisten) this.unlisten = this.wb.agentChats.subscribe(this.onChats);
    if (this.tick === null) this.tick = window.setInterval(() => { if (this.wb.isTabActive(TAB)) void this.refresh(); }, TICK_MS);
    // setTab refreshes the tab right after mounting it.
    this.want = { via: "rail", node: null, pane: null };
  }

  unmount(): void {
    if (this.refreshDebounce !== null) { window.clearTimeout(this.refreshDebounce); this.refreshDebounce = null; }
    if (this.tick !== null) { window.clearInterval(this.tick); this.tick = null; }
    if (this.liveTimer !== null) { window.clearTimeout(this.liveTimer); this.liveTimer = null; }
    if (this.unlisten) { this.unlisten(); this.unlisten = null; }
    this.md.unload();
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
    if (key !== this.selected) this.focus = null;
    this.selected = key;
    this.render();
  }

  /** The chats changed (the view read them): a shown tab asks who is running and draws; a hidden one does nothing. */
  private onChats = (): void => {
    if (!this.wb.isTabActive(TAB)) return;
    if (this.quiet || !this.loaded) return;
    this.wantLive();
    this.render();
  };

  private schedule(ms = 250): void {
    if (this.refreshDebounce !== null) window.clearTimeout(this.refreshDebounce);
    this.refreshDebounce = window.setTimeout(() => { this.refreshDebounce = null; void this.refresh(); }, ms);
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
    // The chats as they are now: one stat each for those already read (ChatTails), nothing for the rows already in.
    this.quiet = true;
    try { this.wb.agentChats.read(); } finally { this.quiet = false; }
    this.loaded = true;
    if (teams) this.wb.setAgentsBadge(agentsBadge(teams, this.wb.agentChats.all().values()), seq);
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

  /** `aos team list --json`: records any killed team run (its file events re-render) and names the presets. */
  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    this.sweepAt = Date.now();
    try {
      const r = await this.teamCli().json<ListJson>(TEAM_LIST_ARGS);
      if (r.json) { this.presets = presetsOf(r.json); this.runtimeNote = null; }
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

  /** `aos team <args>` (after `confirm`, when given): its verdict under `key`, then a full read. True on success. */
  private async act(key: string, args: string[], confirm?: Confirm): Promise<boolean> {
    if (this.busyKeys.has(key)) return false;
    if (confirm && !(await ConfirmModal.ask(this.plugin.app, confirm.title, confirm.message, confirm.cta))) return false;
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

  /** `aos agent <args>` (a message, a card's answer, stop): its verdict under `key`; `onDone` hears it before the redraw.
   *  Then the chats are read (one stat each): the vault event may lag the CLI's exit, or never come for a vault outside
   *  the open one. True on success. */
  private async agentAct(key: string, args: string[], o: { timeoutMs?: number; onDone?: (ok: boolean) => void } = {}): Promise<boolean> {
    if (this.busyKeys.has(key)) return false;
    this.busyKeys.add(key);
    this.errors.delete(key);
    this.render();
    let ok = false;
    try {
      const r = await this.agentCli().run(args, { timeoutMs: o.timeoutMs });
      ok = r.code === 0;
      if (!ok) this.errors.set(key, agentFailure(r));
      else if (args[0] !== "send") { const line = r.stdout.trim().split("\n")[0]; if (line) new Notice(line); }
    } finally { this.busyKeys.delete(key); }
    o.onDone?.(ok);
    this.quiet = true;
    try { this.wb.readAgentChats(); } finally { this.quiet = false; }
    this.wantLive();
    this.render();
    return ok;
  }

  /** No terminal session could start. Open in Code must not vanish, so the command goes to the clipboard and a notice
   *  that stays until dismissed names it. */
  private noTerminal(cmd: string): void {
    const say = (copied: boolean) => new Notice(`No terminal could start, so this did not run. Run it in a terminal${copied ? " (it is on the clipboard)" : ""}:\n${cmd}`, 0);
    const clip = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (!clip) { say(false); return; }
    clip.writeText(cmd).then(() => say(true), () => say(false));
  }

  /** The folder each host's session should use, as the runtime resolves it (lib/host.js), set on a command only when a
   *  new terminal would find another. */
  private hostEnv(): Record<SessionHost, string> {
    const envCodex = path.resolve(env.get("CODEX_HOME") || path.join(env.homedir(), ".codex"));
    const cfgCodex = readAgenticosJson(this.plugin.claudeConfigDir())?.hosts?.codex?.home;
    return {
      claude: envPrefix("CLAUDE_CONFIG_DIR", this.plugin.claudeConfigDir(), envClaudeConfigDir()),
      codex: envPrefix("CODEX_HOME", cfgCodex || envCodex, envCodex),
    };
  }

  /** A terminal running `cmd` in Code (WorkbenchView.runInTerm), its command copied when none could start. */
  private term(cmd: string, host?: SessionHost): void {
    if (!this.wb.runInTerm(cmd, { host: host ?? "shell", origin: "Agents" })) this.noTerminal(cmd);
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

  /** Settles the row shown: once per visit, and again when it is gone from the files (the Chief of Staff stands in). */
  private settle(m: ListModel): void {
    const want = this.want;
    this.want = null;
    if (want?.via === "link") {
      const t = linkTarget(m, want);
      for (const f of t.open) this.open.add(f);
      if (t.filter) this.filter = t.filter;
      if (t.key && t.key !== this.selected) { this.selected = t.key; this.focus = null; }
    }
    if (!findRow(m, this.selected)) { this.selected = PERSONA_ID; this.focus = null; }
  }

  /** Opens another agent's chat (an Asked pill, D8), its folds opened, at a handoff's ref read back to if it must be. */
  private openChat(id: string, ref: string | null): void {
    const m = this.model;
    if (!m) return;
    const t = linkTarget(m, { node: `agent:${id}`, pane: null });
    if (!t.key) { new Notice(`${id} is not in the Agents list`); return; }
    for (const f of t.open) this.open.add(f);
    this.selected = t.key;
    this.focus = ref ? { id: t.key, ref, scrolled: false } : null;
    this.quiet = true;
    try { if (ref) this.wb.agentChats.reveal(t.key, (r) => r.ref === ref); } finally { this.quiet = false; }
    this.render();
  }

  /** What the team panes' gate card is handed (teams/ui.ts TeamsCtx): today's gate actions, through this tab. */
  private teamsCtx(team: Team): TeamsCtx {
    return {
      app: this.plugin.app, teams: this.teams, team, agents: this.agents, hosts: this.hosts, presets: this.presets, now: new Date(), ui: this.ui,
      teamCmd: teamCommand(this.plugin.vaultRoot(), this.plugin.nodeBin()),
      hostEnv: this.hostEnv(),
      busy: (k) => this.busyKeys.has(k), error: (k) => this.errors.get(k) ?? null,
      act: (k, args, confirm) => this.act(k, args, confirm),
      term: (cmd, host) => this.term(cmd, host),
      render: () => this.render(),
      // A gate card's item id: the team's lead, whose panel holds its items (D16).
      select: (id) => { const m = this.model; const t = m ? linkTarget(m, { node: `team:${id}`, pane: null }) : null; if (t?.key) { for (const f of t.open) this.open.add(f); this.select(t.key); } },
      openFile: () => { /* the gate card opens no file */ },
    };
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

  /** What the chat of row `r` is handed. */
  private chatCtx(m: ListModel, r: ListRow): ChatCtx {
    const id = r.id;
    const chats = this.wb.agentChats;
    return {
      id, row: r, rows: chats.rows(id), more: chats.more(id), gates: gatesFor(this.teams, this.persona, id),
      live: this.live?.get(id) ?? null, hosts: this.hosts, personaOff: m.hero.off, now: new Date(),
      name: (a) => (a === PERSONA_ID ? m.hero.name : findRow(m, a)?.name ?? a),
      expanded: this.expanded, draft: this.drafts.get(id) ?? "", focusRef: this.focus?.id === id ? this.focus.ref : null,
      vault: this.plugin.vaultRoot(), node: this.plugin.nodeBin(), hostEnv: this.hostEnv(),
      busy: (k) => this.busyKeys.has(k), error: (k) => this.errors.get(k) ?? null,
      run: (k, args, o) => this.agentAct(k, args, o),
      fail: (k, text) => { this.errors.set(k, text); this.render(); },
      term: (cmd, host) => this.term(cmd, host),
      open: (a, ref) => this.openChat(a, ref ?? null),
      older: () => { this.quiet = true; try { chats.older(id); } finally { this.quiet = false; } this.render(); },
      toggle: (k) => { if (this.expanded.has(k)) this.expanded.delete(k); else this.expanded.add(k); this.render(); },
      setDraft: (t) => { if (t) this.drafts.set(id, t); else this.drafts.delete(id); },
      teamsCtx: (t) => this.teamsCtx(t),
      md: (el, text) => { void MarkdownRenderer.renderMarkdown(text, el, "", this.md); },
    };
  }

  // ── render ──

  private render(): void {
    if (!this.wb.isTabActive(TAB)) return;
    const host = this.host;
    if (!host) return;
    // A redraw (a chat's row landing, the clock, a pick) keeps the control in the list that had the keyboard and where
    // the list was scrolled to; the chat stays where it was read to (or at its end, following new rows), and an unsent
    // message keeps its focus and caret.
    const was = this.listHost && host.contains(this.listHost) ? this.listHost : null;
    const top = was?.scrollTop ?? 0;
    const active = host.ownerDocument.activeElement;
    const focus = was && active instanceof HTMLElement && was.contains(active)
      ? { key: active.closest("[data-walk]")?.getAttribute("data-key") ?? null, filter: active.closest("[data-filter]")?.getAttribute("data-filter") ?? null }
      : null;
    const oldMain = host.querySelector<HTMLElement>(".aos-ag-main");
    const oldLog = oldMain?.querySelector<HTMLElement>(".aos-ag-log") ?? null;
    const chatWas = oldMain && oldLog ? { key: oldMain.getAttribute("data-key"), top: oldLog.scrollTop, atEnd: oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < AT_END_PX } : null;
    const typing = oldMain && active instanceof HTMLTextAreaElement && active.classList.contains("aos-ag-msgbox") && oldMain.contains(active)
      ? { start: active.selectionStart, end: active.selectionEnd } : null;
    host.empty();
    this.listHost = null;

    const root = host.createDiv({ cls: "aos-ag" });
    this.notes(root);
    if (!this.loaded) return;
    const m = listModel({ agents: this.agents, teams: this.teams, threads: this.wb.agentChats.all(), live: this.live, persona: this.persona });
    this.settle(m);
    this.model = m;

    const body = root.createDiv({ cls: "aos-ag-body" });
    const list = body.createEl("nav", { cls: "aos-ag-list", attr: { "aria-label": "Agents", "data-tour": "agents-list" } });
    this.listHost = list;
    renderList(list, this.ctx(m));
    const main = body.createEl("section", { cls: "aos-ag-main", attr: { "data-key": this.selected } });
    this.renderMain(main, m);

    list.scrollTop = top;
    if (focus?.key) Array.from(list.querySelectorAll<HTMLElement>("[data-walk]")).find((e) => e.getAttribute("data-key") === focus.key)?.focus({ preventScroll: true });
    else if (focus?.filter) Array.from(list.querySelectorAll<HTMLElement>("[data-filter]")).find((e) => e.getAttribute("data-filter") === focus.filter)?.focus({ preventScroll: true });
    const log = main.querySelector<HTMLElement>(".aos-ag-log");
    if (log) {
      const f = this.focus;
      // A ref is matched by comparing attributes, never put in a selector: it is thread text.
      const at = f && !f.scrolled ? Array.from(log.querySelectorAll<HTMLElement>("[data-ref]")).find((e) => e.getAttribute("data-ref") === f.ref) : null;
      if (at && f) { at.scrollIntoView({ block: "center" }); f.scrolled = true; }
      else if (chatWas && chatWas.key === this.selected && !chatWas.atEnd) log.scrollTop = chatWas.top;
      else log.scrollTop = log.scrollHeight;
    }
    if (typing) {
      const box = main.querySelector<HTMLTextAreaElement>("textarea.aos-ag-msgbox");
      if (box && !box.disabled) { box.focus({ preventScroll: true }); box.setSelectionRange(typing.start, typing.end); }
    }
  }

  /** What is wrong, above the panes: a team folder that could not be read, the runtime's refusals, Codex subagents off. */
  private notes(root: HTMLElement): void {
    if (this.loaded && !this.agents.codexAgents.on && this.hosts.includes("codex")) {
      root.createDiv({ cls: "aos-ag-note is-warn", text: `${this.agents.codexAgents.reason ?? "Codex subagents are off"} — Codex will not spawn these agents until it is on` });
    }
    for (const n of [this.runtimeNote, this.liveNote]) if (n) root.createDiv({ cls: "aos-ag-note is-warn", text: n });
    if (this.readError) root.createDiv({ cls: "aos-ag-note is-error", text: `${this.readError}. The teams below are as last read.` });
  }

  /** The selected row's chat; a plugin agent or a config.toml role has none (D4), and a group chat is PR 4's. */
  private renderMain(main: HTMLElement, m: ListModel): void {
    const r = findRow(m, this.selected);
    if (!r) return;
    if (r.readOnly || m.groups.includes(r)) {
      main.setAttr("aria-label", r.name);
      const head = main.createDiv({ cls: "aos-ag-chathead" });
      head.createDiv({ cls: "aos-ag-chattitles" }).createEl("h2", { cls: "aos-ag-chattitle", text: r.name });
      main.createDiv({ cls: "aos-ag-chatempty", text: r.readOnly ? "A plugin agent or a config.toml role: listed here, with no chat." : "Group chats come in a later release." });
      return;
    }
    renderChat(main, this.chatCtx(m, r));
  }
}
