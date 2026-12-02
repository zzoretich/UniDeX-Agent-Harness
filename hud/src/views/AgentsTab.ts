import { Component, MarkdownRenderer, Notice, TFile } from "obsidian";
import type { TAbstractFile } from "obsidian";
import * as path from "path";
import type AgenticOSPlugin from "../../main";
import type { RevealTarget, WorkbenchView } from "./WorkbenchView";
import { ConfirmModal } from "../ui/ConfirmModal";
import { NewTeamModal } from "../ui/NewTeamModal";
import { NewAgentModal, afterNewAgent } from "../ui/NewAgentModal";
import { NewGroupModal } from "../ui/NewGroupModal";
import { PERSONA_IDENTITY_PATH, defaultAgentHost, readAgenticosJson, readVaultConfig, sessionHosts, SessionHost, claudeConfigDir as envClaudeConfigDir } from "../data/aosConfig";
import { AgentsCache, AGENTS_PATH, emptyAgents, readAgents, agentsStale, isYours } from "../data/agents";
import type { AgentRow } from "../data/agents";
import { AOS_CLI, failureText, runAos } from "../data/aosRun";
import { Team, TEAMS_DIR, readTeams, diskAdapter, touchesTeams, teamCommand, envPrefix } from "../data/teams";
import { TeamRunner, teamRunner, teamFailure, presetsOf, Presets, ListJson, LIST_ARGS as TEAM_LIST_ARGS } from "../data/teamWriter";
import {
  AgentRunner, agentRunner, agentFailure, sendArgs, personaOnFailure, LIST_ARGS as AGENT_LIST_ARGS, NEW_AGENT_HELLO, PERSONA_ON_ARGS, PERSONA_SETUP_COMMAND,
} from "../data/agentWriter";
import {
  AgentLive, GroupLive, ListModel, ListRow, PERSONA_ID, PersonaState, ThreadRow, colourOf, displayName, gatesFor, groupInputs, listModel, liveAnswerNote, parseGroups, parseLive, readPersona,
} from "../data/agentThreads";
import { PanelData, groupRoutines, readPanel, readRoutines, vaultFolders, walkable } from "../data/agentPanel";
import type { Routine, RoutinesState } from "../data/routines";
import { agentsBadge } from "../data/badges";
import { ROUTINES_DIR, ROUTINES_STATE_PATH } from "../data/routines";
import { TODO_PATH } from "../data/todos";
import { NOTIFICATIONS_DIR } from "../data/notifications";
import { SingleFlight } from "../data/singleFlight";
import { env, fs as hostFs, shell } from "../host";
import { TeamsCtx, TeamsUiState, Confirm } from "./teams/ui";
import { AgentsCtx, ListFilter, findRow, groupKey, linkPending, linkTarget, renderList, teamFold, withMade } from "./agents/List";
import { ChatCtx, agentOf, openWhy, renderChat } from "./agents/Chat";
import type { MentionUi } from "./agents/Composer";
import { openInCode } from "./agents/Cards";
import { PanelCtx, PanelUi, renderPanel } from "./agents/Panel";
import { GroupChatCtx, renderGroupChat } from "./agents/GroupChat";
import { GroupPanelCtx, GroupPanelUi, renderGroupPanel } from "./agents/GroupPanel";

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
/** The busy and error key of + New agent's `aos agent new`. */
const NEW_AGENT_KEY = "new-agent";
/** The busy and error key of + New group's `aos agent group new`. */
const NEW_GROUP_KEY = "new-group";
/** The busy and error key of the hero's Turn on (`aos persona on`). */
const PERSONA_ON_KEY = "persona-on";
/** The Chief of Staff's kill switch (D19): the hero reads it. */
const PERSONA_DISABLED = "persona/DISABLED";
/** How near its end the chat counts as read to the end, where a new row keeps it there. */
const AT_END_PX = 48;
/** What a plugin agent's panel is handed: it draws its Settings only. */
const NO_PANEL: PanelData = { routines: [], todos: [], pages: [], file: null, memory: { path: "", exists: false } };
/** The vault's folders (the side panel's working-folder picker) are walked again at most this often. */
const FOLDERS_EVERY_MS = 60_000;
/** Files the side panel shows (agents-chat D13, §4.7): the to-dos, the routines and their state, the notifications. A
 *  chat folder's own files (MEMORY.md) are the view's to hear (ChatTails), and the panel checks those when it draws. */
const touchesPanel = (p: string): boolean => p === TODO_PATH || p === ROUTINES_STATE_PATH || p === ROUTINES_DIR || p.startsWith(`${ROUTINES_DIR}/`)
  || p === NOTIFICATIONS_DIR || p.startsWith(`${NOTIFICATIONS_DIR}/`);

/**
 * AGENTS (spec 2026-11-29-agents-chat D1-D5, D16, D17, §4.7) — a chat panel for your agents, the Chief of Staff on top, in
 * place of the Agent Workspace console. Left, the list (agents/List.ts over data/agentThreads.ts listModel): the hero card,
 * the chips, AGENTS, GROUPS, the other teams folded, the plugin agents; beside it the selected agent's chat
 * (agents/Chat.ts: its rows, cards, the gates drawn in it and the composer), and on the right its side panel (agents/
 * Panel.ts, foldable, D3, D15: settings, a lead's team, working folders, routines and runs, memory, connectors, open work
 * and pages, read for the agent shown, agentPanel.ts readPanel). It reads the teams, brain/_index/agents.json
 * and the persona's files itself; every chat's tail comes from WorkbenchView's one ChatTails, which the view reads when a
 * chat file changes and this tab only listens to (a hidden tab draws nothing). It asks `aos agent list --json` who is
 * running and writes only through the runtime (`aos agent`, `aos team`), whose file events re-render it; a periodic
 * `aos team list` sweeps team runs whose dispatcher died. + New agent (ui/NewAgentModal.ts, D18) runs `aos agent new` and
 * then sends the new agent its first message; with the Chief of Staff off, the hero's Turn on runs `aos persona on` and
 * Set up… opens `aos persona` in a Code terminal (D19). A group (spec §4.6, rulings H1-H5) is a row under GROUPS, from
 * `aos agent list --json`'s groups and its chat's tail: selected, its chat (agents/GroupChat.ts) and its panel (agents/
 * GroupPanel.ts: members, how it routes, its members' routines); + New group (ui/NewGroupModal.ts) runs `aos agent group
 * new` and selects it. The rail keeps the id "agent-teams" (D2), and its badge counts pending gates plus open cards, a
 * group's too (D17); WorkbenchView keeps it current, and so does each read here.
 */
export class AgentsTab {
  private host: HTMLElement | null = null;
  private listHost: HTMLElement | null = null;
  private teams: Team[] = [];
  private loaded = false;
  private agents: AgentsCache = emptyAgents();
  private hosts: SessionHost[] = ["claude"];
  private persona: PersonaState = { setUp: false, disabled: false, name: null, about: null };
  /** `aos agent list --json`, null before its first answer: the agents' live state, and the groups (spec §4.6). */
  private live: Map<string, AgentLive> | null = null;
  private groups: Map<string, GroupLive> | null = null;
  /** agents.maxHops (the group panel's How it routes), read with the rest. */
  private maxHops = 8;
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
  /** The one scheduler of `aos agent list --json` (data/singleFlight.ts): at most one in flight, LIVE_EVERY_MS apart. */
  private liveReads = new SingleFlight({ every: LIVE_EVERY_MS, read: () => this.fetchLive() });
  /** `aos agent list --json` reads counted as they start, and the number of the newest one whose answer is in: a working
   *  folder list the panel just set stands until a read that started after it is in (Task 13 F1). */
  private liveStarts = 0;
  private liveSeen = 0;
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
  /** Each chat's @ list state (Composer.ts): a list closed with Escape stays closed across redraws (final review F12). */
  private mentionUi = new Map<string, MentionUi>();
  /** The one live region (final review F11): outside what render() redraws, so each new reply is announced once. */
  private announcer: HTMLElement | null = null;
  /** The newest reply announced, per chat key; a chat seen for the first time takes its mark without a word. */
  private announced = new Map<string, string>();
  /** The step runs shown open (`steps:<first step id>`). */
  private expanded = new Set<string>();
  /** A handoff the chat was opened at (D8): that chat's rows with the ref are marked, and scrolled to once. */
  private focus: { id: string; ref: string; scrolled: boolean } | null = null;
  /** The gate cards' place (teams/ui TeamsUiState): the budget picked on each. */
  private ui: TeamsUiState = {
    team: null, view: "items", gateUsd: new Map(), budgetUsd: new Map(), openItem: null, showDone: new Set(), channelItem: null, drafts: new Map(), addPick: new Map(),
    seatPick: new Map(),
  };
  /** The side panel shown (D3: foldable), its place between redraws, and its reads for the agent shown: read again after
   *  each full read (panelGen), never on a redraw a chat row causes. */
  private panelOpen = true;
  private panelUi: PanelUi = { workdirPick: new Map(), workdirHold: new Map() };
  private groupUi: GroupPanelUi = { addPick: new Map() };
  /** The routines a group's panel lists, read once per full read (panelGen), as an agent's panel reads its own. */
  private routinesRead: { gen: number; routines: Routine[]; state: RoutinesState } | null = null;
  private panelGen = 0;
  private panelRead: { id: string; gen: number; data: PanelData } | null = null;
  private folders: { root: string; at: number; list: string[] } | null = null;
  /** The model the last render drew, for the links a card or a gate follows. */
  private model: ListModel | null = null;
  /** Agents New agent made that agents.json does not list yet: the background `aos agents sync` lists them, and until it
   *  does their row is not called gone ("no agent"), so the chat and its composer stay on. */
  private made = new Set<string>();
  /** The Markdown renderer's lifetime for agents' replies. */
  private md = new Component();

  constructor(private plugin: AgenticOSPlugin, private wb: WorkbenchView) { this.md.load(); }

  mount(host: HTMLElement): void {
    this.host = host;
    if (!this.listenersRegistered) {
      this.listenersRegistered = true;
      // A chat's file is the view's to read (WorkbenchView.agentChats): this tab hears it through onChats.
      const hit = (p: string) => touchesTeams(p) || p === AGENTS_PATH || p === PERSONA_IDENTITY_PATH || p === PERSONA_DISABLED || touchesPanel(p);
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
    this.liveReads.stop();
    if (this.unlisten) { this.unlisten(); this.unlisten = null; }
    this.md.unload();
  }

  /** Another tab is shown: the next visit settles its own row. */
  leave(): void { this.want = null; }

  /** What open() hands the tab after mounting it: an agent ("agent:<id>"), a team ("team:<id>": its lead, whose chat
   *  holds its work, D16), a group ("group:<id>", H5), "needs" (the Needs you chip), or none; a tour step's pane by kind. */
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
    void this.wantLive();
    this.render();
  };

  private schedule(ms = 250): void {
    if (this.refreshDebounce !== null) window.clearTimeout(this.refreshDebounce);
    this.refreshDebounce = window.setTimeout(() => { this.refreshDebounce = null; void this.refresh(); }, ms);
  }

  async refresh(): Promise<void> {
    // A hidden tab reads nothing (a sweep or a sync that ends after another tab is shown asks for a read): setTab reads it
    // when it is shown again, and WorkbenchView keeps the rail's count meanwhile.
    if (!this.wb.isTabActive(TAB)) return;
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
    this.maxHops = readVaultConfig(vault, this.plugin.claudeConfigDir()).agents.maxHops;
    this.panelGen++;
    // The chats as they are now: one stat each for those already read (ChatTails), nothing for the rows already in.
    this.quiet = true;
    try { this.wb.agentChats.read(); } finally { this.quiet = false; }
    this.loaded = true;
    if (teams) this.wb.setAgentsBadge(agentsBadge(teams, this.wb.agentChats.every()), seq);
    if (this.teams.some((t) => t.torn)) { if (this.tornRetries++ < TORN_RETRIES) this.schedule(TORN_RETRY_MS); } else this.tornRetries = 0;
    // The runtime is asked for anything only while the tab is shown: who is running, the agents list when it is old (at
    // most once a minute; its file event re-reads it), and the sweep.
    if (this.wb.isTabActive(TAB)) {
      void this.wantLive();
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

  /** `aos agents <args>` (sync, and the panel's share / unshare) against this tab's vault and config folder. */
  private agentsCli(args: string[]): void {
    this.plugin.runBrainScript(AOS_CLI, ["agents", ...args], () => this.schedule(), {
      env: { AOS_VAULT: this.plugin.vaultRoot(), AOS_CONFIG: path.join(this.plugin.claudeConfigDir(), "agenticos.json"), CLAUDE_CONFIG_DIR: this.plugin.claudeConfigDir() },
    });
  }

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
   *  changed meanwhile: a turn that starts or ends shows within seconds, and the 30 s tick catches the rest. Resolves when
   *  the read it scheduled or joined has finished (T10); `soon` skips the wait between reads, never the single flight. */
  private wantLive(o: { soon?: boolean } = {}): Promise<void> { return this.liveReads.want(o); }

  /** One read; only the scheduler (wantLive) starts it. */
  private async fetchLive(): Promise<void> {
    if (!this.wb.isTabActive(TAB)) return;
    const seq = ++this.liveStarts;
    // An answer that changes nothing shown (the same live state, the same note) draws nothing: a thread write is one read
    // and one redraw, not a second redraw when the list answers.
    const was = this.liveKey();
    try {
      const r = await this.agentCli().json<unknown>(AGENT_LIST_ARGS);
      // Reads overlap (the clock, a chat write, New group's own read): an answer older than the one shown is dropped.
      if (r.json) {
        if (seq > this.liveSeen) { this.live = parseLive(r.json); this.groups = parseGroups(r.json); this.liveSeen = seq; }
        this.liveNote = liveAnswerNote(r.json);
      }
      else this.liveNote = /Cannot find module/.test(r.stderr) ? "This vault's runtime has no aos agent yet: run aos upgrade" : `aos agent list failed: ${failureText(r)}`;
    } finally { /* the scheduler ends the flight */ }
    if (this.liveKey() !== was || this.panelUi.workdirHold.size) this.render();
  }

  /** What `aos agent list --json` last said that the tab draws, as one string: its rows less their last row (which moves
   *  with every write, and the chat draws from the thread itself) and its note. */
  private liveKey(): string {
    return JSON.stringify([
      this.live ? [...this.live.values()].map(({ last: _last, ...shown }) => shown) : null,
      this.groups ? [...this.groups.values()].map(({ last: _last, ...shown }) => shown) : null,
      this.liveNote,
    ]);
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
  private async agentAct(key: string, args: string[], o: { timeoutMs?: number; onDone?: (ok: boolean) => void; verb?: string } = {}): Promise<boolean> {
    if (this.busyKeys.has(key)) return false;
    this.busyKeys.add(key);
    this.errors.delete(key);
    this.render();
    let ok = false;
    try {
      const r = await this.agentCli().run(args, { timeoutMs: o.timeoutMs });
      ok = r.code === 0;
      if (!ok) this.errors.set(key, agentFailure(r, o.verb, args));
      else if (args[0] !== "send") { const line = r.stdout.trim().split("\n")[0]; if (line) new Notice(line); }
    } finally { this.busyKeys.delete(key); }
    o.onDone?.(ok);
    this.quiet = true;
    try { this.wb.readAgentChats(); } finally { this.quiet = false; }
    void this.wantLive();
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

  /** A vault-relative file of the tab's vault: in Obsidian when that is the open vault, else with the system's app. */
  private openFile(p: string): void {
    const base = (this.plugin.app.vault.adapter as unknown as { getBasePath?: () => string }).getBasePath?.();
    const f = base && path.resolve(base) === path.resolve(this.plugin.vaultRoot()) ? this.plugin.app.vault.getAbstractFileByPath(p) : null;
    if (f instanceof TFile) { void this.plugin.app.workspace.getLeaf("tab").openFile(f); return; }
    const abs = path.join(this.plugin.vaultRoot(), p);
    try {
      void shell.openPath(abs).then((err: string) => { if (err) new Notice(`Cannot open ${abs}: ${err}`); });
    } catch { new Notice(`Cannot open ${abs}`); }
  }

  /** The vault's folders for the panel's picker, walked again at most every FOLDERS_EVERY_MS (or for another vault). */
  private vaultFolderList(): string[] {
    const root = this.plugin.vaultRoot();
    const f = this.folders;
    if (f && f.root === root && Date.now() - f.at < FOLDERS_EVERY_MS) return f.list;
    const list = vaultFolders(hostFs, root, { descend: walkable });
    this.folders = { root, at: Date.now(), list };
    return list;
  }

  /** The panel's reads for agent `id`, once per full read (a chat row's redraw reuses them); whether its MEMORY.md is there
   *  (a file of its chat folder, which the view hears) is looked at on every draw, one stat. */
  private panelData(id: string, agent: AgentRow | null): PanelData {
    const p = this.panelRead;
    const data = p && p.id === id && p.gen === this.panelGen ? p.data : readPanel(hostFs, this.plugin.vaultRoot(), id, agent, new Date());
    this.panelRead = { id, gen: this.panelGen, data };
    const mem = data.memory.path;
    return { ...data, memory: { path: mem, exists: hostFs.existsSync(path.join(this.plugin.vaultRoot(), mem)) } };
  }

  /** + New team (agent-workspace D14), one `aos team new` through act: the new team shows open under its name (and every
   *  team above it), its lead's chat and panel selected, as a team: link shows a team (D16). */
  private newTeam(): void {
    new NewTeamModal(this.plugin.app, {
      agents: this.agents.agents, teams: this.teams, hosts: this.hosts, scanned: this.agents.scannedAt !== null,
      // newTeamArgs: ["new", <id>, …]
      onCreate: async (args) => {
        const ok = await this.act(NEW_KEY, args);
        if (ok) {
          this.open.add(teamFold(args[1]));
          const t = this.model ? linkTarget(this.model, { node: `team:${args[1]}`, pane: null }) : null;
          for (const f of t?.open ?? []) this.open.add(f);
          if (t?.key) this.select(t.key); else this.render();
        }
        return ok;
      },
      failure: () => this.errors.get(NEW_KEY) ?? null,
    }).open();
  }

  /** + New agent (D18, §4.8): one `aos agent new` through agentAct. `new` starts no turn, so once it has made the agent
   *  its first message is sent (the agent's stub answers it by asking for its job), its chat is selected, and a
   *  background `aos agents sync` lists it. */
  private newAgent(): void {
    const taken = new Set([...this.agents.agents.map((a) => a.id), ...this.wb.agentChats.all().keys(), ...(this.live?.keys() ?? [])]);
    new NewAgentModal(this.plugin.app, {
      // `aos agent new` refuses a group's id too (lib/agent-manage.js newAgent): the dialog says a group holds it.
      hosts: this.hosts, defaultHost: defaultAgentHost(readAgenticosJson(this.plugin.claudeConfigDir())), taken, groups: new Set(this.groupIds()), chief: this.persona.setUp,
      onCreate: async (args, id) => {
        const ok = await this.agentAct(NEW_AGENT_KEY, args, { verb: "new" });
        if (ok) {
          void afterNewAgent(id, {
            made: (a) => { this.made.add(a); },
            select: (a) => this.select(a),
            sync: () => this.syncAgents(),
            send: (a) => {
              let sa: string[];
              try { sa = sendArgs(a, NEW_AGENT_HELLO); } catch (e) { this.errors.set(`send:${a}`, e instanceof Error ? e.message : String(e)); this.render(); return Promise.resolve(false); }
              return this.agentAct(`send:${a}`, sa);
            },
          });
        }
        return ok;
      },
      failure: () => this.errors.get(NEW_AGENT_KEY) ?? null,
      notice: (text) => { new Notice(text); },
    }).open();
  }

  /** Every group id known: `aos agent list --json`'s and every group chat's. */
  private groupIds(): string[] { return [...new Set([...(this.groups?.keys() ?? []), ...this.wb.agentChats.groups().keys()])]; }

  /** + New group (H4): one `aos agent group new` through agentAct; once made, `aos agent list --json` is read (the group is
   *  listed from it) and the new group's chat is selected. */
  private newGroup(): void {
    new NewGroupModal(this.plugin.app, {
      chief: this.persona.setUp ? (this.persona.name ?? "your Chief of Staff") : null,
      agents: this.agents.agents.filter(isYours).map((a) => ({ id: a.id, name: displayName(a) })),
      taken: new Set([...this.agents.agents.map((a) => a.id), ...this.wb.agentChats.all().keys(), ...(this.live?.keys() ?? []), PERSONA_ID]),
      groups: new Set(this.groupIds()),
      onCreate: async (args, id) => {
        const ok = await this.agentAct(NEW_GROUP_KEY, args, { verb: "group" });
        if (ok) {
          await this.wantLive({ soon: true });   // the group is listed from this read
          this.select(groupKey(id));
        }
        return ok;
      },
      failure: () => this.errors.get(NEW_GROUP_KEY) ?? null,
      notice: (text) => { new Notice(text); },
    }).open();
  }

  /** The hero's Turn on (D19): `aos persona on`, its verdict under PERSONA_ON_KEY, then a full read. */
  private async personaOn(): Promise<void> {
    if (this.busyKeys.has(PERSONA_ON_KEY)) return;
    this.busyKeys.add(PERSONA_ON_KEY);
    this.errors.delete(PERSONA_ON_KEY);
    this.render();
    try {
      const r = await runAos([...PERSONA_ON_ARGS], this.runEnv());
      if (r.code === 0) { const line = r.stdout.trim().split("\n")[0]; if (line) new Notice(line); } else this.errors.set(PERSONA_ON_KEY, personaOnFailure(r));
    } finally { this.busyKeys.delete(PERSONA_ON_KEY); }
    await this.refresh();   // the vault event may lag the CLI's exit
  }

  // ── selection ──

  /** Settles the row shown: once per visit, and again when it is gone from the files (the Chief of Staff stands in). */
  private settle(m: ListModel): void {
    const want = this.want;
    // A group link waits for the first `aos agent list --json` answer (or its failure): the groups come from it (T11).
    const answered = this.groups !== null || this.liveNote !== null;
    if (!(want?.via === "link" && linkPending(want, answered))) this.want = null;
    if (want?.via === "link" && !this.want) {
      const t = linkTarget(m, want, { answered });
      for (const f of t.open) this.open.add(f);
      if (t.filter) this.filter = t.filter;
      if (t.key && t.key !== this.selected) { this.selected = t.key; this.focus = null; }
    }
    if (!findRow(m, this.selected)) { this.selected = PERSONA_ID; this.focus = null; }
  }

  /** An agent New agent just made is listed and not gone while agents.json does not list it yet (List.ts withMade); once
   *  it does, it is forgotten. */
  private unmade(m: ListModel): void {
    for (const id of [...this.made]) if (this.agents.agents.some((a) => a.id === id)) this.made.delete(id);
    withMade(m, this.made);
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
      // A team's link (a gate card's item id, a seat's team, an item's posts): the team's lead, whose panel holds its items
      // and channel (D16), with the item named open there.
      select: (id, _view, item) => {
        if (item !== undefined) this.ui.openItem = item;
        const m = this.model;
        const t = m ? linkTarget(m, { node: `team:${id}`, pane: null }) : null;
        if (t?.key) { for (const f of t.open) this.open.add(f); this.panelOpen = true; this.select(t.key); } else this.render();
      },
      openFile: (p) => this.openFile(p),
    };
  }

  private ctx(m: ListModel): AgentsCtx {
    return {
      model: m, selected: this.selected, filter: this.filter, open: this.open, now: new Date(),
      select: (k) => this.select(k),
      setFilter: (f) => { if (f !== this.filter) { this.filter = f; this.render(); } },
      toggle: (k) => { if (this.open.has(k)) this.open.delete(k); else this.open.add(k); this.render(); },
      newTeam: () => this.newTeam(),
      newAgent: () => this.newAgent(),
      newGroup: () => this.newGroup(),
      openFile: (p) => this.openFile(p),
      persona: {
        busy: this.busyKeys.has(PERSONA_ON_KEY), error: this.errors.get(PERSONA_ON_KEY) ?? null,
        on: () => void this.personaOn(),
        setUp: () => this.term(PERSONA_SETUP_COMMAND),
      },
    };
  }

  /** What the chat of row `r` is handed. */
  private chatCtx(m: ListModel, r: ListRow): ChatCtx {
    const id = r.id;
    const chats = this.wb.agentChats;
    return {
      id, row: r, rows: chats.rows(id), earlier: chats.earlier(id), more: chats.more(id), gates: gatesFor(this.teams, this.persona, id),
      live: this.live?.get(id) ?? null, hosts: this.hosts, personaOff: m.hero.off, personaSetUp: m.hero.setUp, now: new Date(),
      mentionUi: this.mentionOf(id),
      // Its live turn a group's (the lock's input.group, as a group's running names it): its chat says so (fix F1).
      workingIn: [...(this.groups?.values() ?? [])].find((g) => g.running.includes(id))?.name ?? null,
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

  /** A chat's @ list state, kept by the tab as its draft is. */
  private mentionOf(key: string): MentionUi {
    let ui = this.mentionUi.get(key);
    if (!ui) { ui = { dismissed: null, open: null }; this.mentionUi.set(key, ui); }
    return ui;
  }

  /** Speaks the newest reply in the chat shown (`key`) through the persistent live region (F11): once per reply, never a
   *  chat's last reply when it is first shown. */
  private announce(key: string, rows: readonly ThreadRow[], name: (id: string) => string): void {
    let last: ThreadRow | null = null;
    for (let i = rows.length - 1; i >= 0 && !last; i--) {
      const r = rows[i];
      if ((r.kind === "text" || r.kind === "answer") && r.from && r.from !== "user" && (r.text ?? "").trim()) last = r;
    }
    const seen = this.announced.get(key);
    const mark = last ? last.id : "";
    this.announced.set(key, mark);
    if (seen === undefined || seen === mark || !last || !this.announcer) return;
    const line = (last.text ?? "").replace(/\s+/g, " ").trim();
    this.announcer.setText(`${name(agentOf(last.from))}: ${line.length > 200 ? `${line.slice(0, 199)}…` : line}`);
  }

  /** What the tab calls an agent (the Chief of Staff by its name), and its avatar's colour (D5), for a group's speakers. */
  private nameIn(m: ListModel): (id: string) => string { return (a) => (a === PERSONA_ID ? m.hero.name : findRow(m, a)?.name ?? a); }
  private colourIn(m: ListModel): (id: string) => string {
    const byId = new Map(this.agents.agents.map((a) => [a.id, a]));
    return (a) => (a === PERSONA_ID ? m.hero.colour : findRow(m, a)?.colour ?? colourOf({ id: a, color: byId.get(a)?.color }));
  }

  /** What a group's chat is handed (H2): its rows under its key, `group:<id>`, and its draft. */
  private groupChatCtx(m: ListModel, r: ListRow, g: GroupLive): GroupChatCtx {
    const key = groupKey(g.id);
    const chats = this.wb.agentChats;
    return {
      group: g, row: r, rows: chats.rows(key), earlier: chats.earlier(key), more: chats.more(key), hosts: this.hosts, personaOff: m.hero.off, personaSetUp: m.hero.setUp, now: new Date(),
      mentionUi: this.mentionOf(key),
      name: this.nameIn(m), colour: this.colourIn(m), liveOf: (id) => this.live?.get(id) ?? null,
      expanded: this.expanded, draft: this.drafts.get(key) ?? "",
      setDraft: (t) => { if (t) this.drafts.set(key, t); else this.drafts.delete(key); },
      busy: (k) => this.busyKeys.has(k), error: (k) => this.errors.get(k) ?? null,
      run: (k, args, o) => this.agentAct(k, args, o),
      fail: (k, text) => { this.errors.set(k, text); this.render(); },
      term: (cmd, host) => this.term(cmd, host),
      vault: this.plugin.vaultRoot(), node: this.plugin.nodeBin(), hostEnv: this.hostEnv(),
      older: () => { this.quiet = true; try { chats.older(key); } finally { this.quiet = false; } this.render(); },
      toggle: (k) => { if (this.expanded.has(k)) this.expanded.delete(k); else this.expanded.add(k); this.render(); },
      md: (el, text) => { void MarkdownRenderer.renderMarkdown(text, el, "", this.md); },
    };
  }

  /** The routines, read once per full read (a routine's file event asks for one). */
  private routinesNow(): { routines: Routine[]; state: RoutinesState } {
    const r = this.routinesRead;
    if (r && r.gen === this.panelGen) return r;
    const read = readRoutines(hostFs, this.plugin.vaultRoot());
    this.routinesRead = { gen: this.panelGen, ...read };
    return read;
  }

  /** What a group's panel is handed (H3). */
  private groupPanelCtx(m: ListModel, g: GroupLive): GroupPanelCtx {
    const { routines, state } = this.routinesNow();
    const now = new Date();
    return {
      group: g, agents: this.agents.agents.filter(isYours).map((a) => ({ id: a.id, name: displayName(a) })),
      leadName: m.hero.name, personaOff: m.hero.off, personaSetUp: m.hero.setUp, maxHops: this.maxHops,
      name: this.nameIn(m), colour: this.colourIn(m), routines: groupRoutines(routines, state, g.members, now), now, ui: this.groupUi,
      busy: (k) => this.busyKeys.has(k), error: (k) => this.errors.get(k) ?? null,
      run: (k, args, o) => this.agentAct(k, args, o),
      fail: (k, text) => { this.errors.set(k, text); this.render(); },
      openTab: (tab) => this.wb.setTab(tab), openFile: (p) => this.openFile(p), render: () => this.render(),
    };
  }

  /** What the side panel of row `r` is handed. */
  private panelCtx(m: ListModel, r: ListRow): PanelCtx {
    const id = r.id;
    const agent = this.agents.agents.find((a) => a.id === id) ?? null;
    const live = this.live?.get(id) ?? null;
    const hostEnv = this.hostEnv();
    const term = (cmd: string, host?: SessionHost) => this.term(cmd, host);
    return {
      id, row: r, agent, agents: this.agents, teams: this.teams, hosts: this.hosts, live,
      // `aos agent list --json` lists every agent with a chat or control folder: one it does not list has no folders yet,
      // and nothing spent.
      workdirs: this.live ? live?.workdirs ?? [] : null,
      liveSeen: this.liveSeen, liveMark: () => this.liveStarts,
      spend: this.live ? { usd: live?.weekUsd ?? 0, runs: live?.weekRuns ?? 0 } : null,
      // A plugin agent's panel is its Settings only: nothing else is read for it.
      personaOff: m.hero.off, rows: this.wb.agentChats.rows(id), data: r.readOnly ? NO_PANEL : this.panelData(id, agent),
      folders: r.readOnly || r.noAgent || id === PERSONA_ID ? [] : this.vaultFolderList(), now: new Date(), ui: this.panelUi,
      openWhy: openWhy({ id, live, hosts: this.hosts, personaOff: m.hero.off }),
      name: (a) => (a === PERSONA_ID ? m.hero.name : findRow(m, a)?.name ?? a),
      ctxFor: (t) => this.teamsCtx(t),
      busy: (k) => this.busyKeys.has(k), error: (k) => this.errors.get(k) ?? null,
      run: (k, args, o) => this.agentAct(k, args, o),
      fail: (k, text) => { this.errors.set(k, text); this.render(); },
      share: (a, on) => this.agentsCli([on ? "include" : "exclude", a.id]),
      start: (cmd, host) => term(`${hostEnv[host]}${cmd}`, host),
      openCode: () => {
        const h = live?.sessionHost;
        if (h) openInCode({ id, vault: this.plugin.vaultRoot(), node: this.plugin.nodeBin(), hostEnv, term, fail: (k, text) => { this.errors.set(k, text); this.render(); } }, h, `attach:${id}`);
      },
      openFile: (p) => this.openFile(p),
      openPath: (p) => shell.openPath(p),
      openTab: (tab) => this.wb.setTab(tab),
      render: () => this.render(),
      settingUp: this.made.has(id) && !agent,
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
    // The side panel keeps where it was scrolled to and the control that had the keyboard (by its data-focus), for the
    // same agent; the channel's box keeps its caret.
    const oldPanel = host.querySelector<HTMLElement>(".aos-ag-panelbody");
    const toggleFocused = active instanceof HTMLElement && active.classList.contains("aos-ag-paneltoggle") && host.contains(active);
    // The chat pane keeps the control that had the keyboard (by its data-focus: a card's button, a fold, Stop, a gate's
    // button…), for the same chat; one gone or disabled hands it to its card or gate, else to the chat's log (F11).
    const mainFocus = oldMain && active instanceof HTMLElement && oldMain.contains(active) && !typing && oldMain.getAttribute("data-key") === this.selected ? {
      key: active.closest("[data-focus]")?.getAttribute("data-focus") ?? null,
      card: active.closest("[data-card]")?.getAttribute("data-card") ?? null,
      gate: active.closest("[data-gate]")?.getAttribute("data-gate") ?? null,
    } : null;
    const panelWas = oldPanel ? {
      key: oldPanel.getAttribute("data-key"), top: oldPanel.scrollTop,
      focus: active instanceof HTMLElement && oldPanel.contains(active) ? active.closest("[data-focus]")?.getAttribute("data-focus") ?? null : null,
      box: active instanceof HTMLTextAreaElement && oldPanel.contains(active) ? { team: active.closest("[data-team]")?.getAttribute("data-team") ?? null, start: active.selectionStart, end: active.selectionEnd } : null,
    } : null;
    // Everything but the live region is redrawn: a region made again with its words in place announces nothing (F11).
    for (const c of Array.from(host.childNodes)) if (c !== this.announcer) host.removeChild(c);
    if (!this.announcer || this.announcer.parentElement !== host) {
      this.announcer = host.createDiv({ cls: "aos-ag-sr", attr: { "aria-live": "polite", "aria-atomic": "true", "data-announce": "" } });
    }
    this.listHost = null;

    const root = host.createDiv({ cls: "aos-ag" });
    this.notes(root);
    if (!this.loaded) return;
    const m = listModel({
      agents: this.agents, teams: this.teams, threads: this.wb.agentChats.all(), live: this.live, persona: this.persona,
      groups: groupInputs(this.groups ?? new Map(), this.wb.agentChats.groups()),
    });
    this.unmade(m);
    this.settle(m);
    this.model = m;

    const body = root.createDiv({ cls: "aos-ag-body" });
    const list = body.createEl("nav", { cls: "aos-ag-list", attr: { "aria-label": "Agents", "data-tour": "agents-list" } });
    this.listHost = list;
    renderList(list, this.ctx(m));
    const main = body.createEl("section", { cls: "aos-ag-main", attr: { "data-key": this.selected } });
    this.renderMain(main, m);
    const panel = this.renderSide(body, m);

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
    if (mainFocus) {
      // A control is matched by comparing attributes, never put in a selector: a key can hold a card or row id.
      const find = (attr: string, v: string | null): HTMLElement | null => (v === null ? null : Array.from(main.querySelectorAll<HTMLElement>(`[${attr}]`)).find((e) => e.getAttribute(attr) === v) ?? null);
      const el = find("data-focus", mainFocus.key);
      const usable = el && !(el as HTMLButtonElement).disabled ? el : null;
      (usable ?? find("data-card", mainFocus.card) ?? find("data-gate", mainFocus.gate) ?? log)?.focus({ preventScroll: true });
    }
    const shown = findRow(m, this.selected);
    if (shown && !shown.readOnly) {
      const isGroup = m.groups.includes(shown);
      const key = isGroup ? groupKey(shown.id) : shown.id;
      this.announce(key, this.wb.agentChats.rows(key), this.nameIn(m));
    }
    if (typing) {
      const box = main.querySelector<HTMLTextAreaElement>("textarea.aos-ag-msgbox");
      if (box && !box.disabled) {
        box.focus({ preventScroll: true });
        box.setSelectionRange(typing.start, typing.end);
        // A group's @ list follows the caret put back (Composer.ts): a row landing mid-mention keeps the list open.
        box.dispatchEvent(new Event("aos-ag-caret"));
      }
    }
    if (toggleFocused) host.querySelector<HTMLElement>(".aos-ag-paneltoggle")?.focus({ preventScroll: true });
    if (panel && panelWas && panelWas.key === this.selected) {
      panel.scrollTop = panelWas.top;
      // A control is matched by comparing attributes, never put in a selector: a data-focus can hold a folder's name.
      const f = panelWas.focus;
      const b = panelWas.box;
      const el = f ? Array.from(panel.querySelectorAll<HTMLElement>("[data-focus]")).find((e) => e.getAttribute("data-focus") === f) : null;
      if (el && !(el as HTMLButtonElement).disabled) el.focus({ preventScroll: true });
      else if (b) {
        const box = Array.from(panel.querySelectorAll<HTMLTextAreaElement>("textarea")).find((e) => e.closest("[data-team]")?.getAttribute("data-team") === b.team);
        if (box && !box.disabled) { box.focus({ preventScroll: true }); box.setSelectionRange(b.start, b.end); }
      }
    }
  }

  /** The side panel (D3, D15), foldable: an agent's or a plugin agent's, or a group's (H3: members, how it routes, its
   *  routines), folded and placed as an agent's. Returns its body. */
  private renderSide(body: HTMLElement, m: ListModel): HTMLElement | null {
    const r = findRow(m, this.selected);
    if (!r) return null;
    const group = m.groups.includes(r) ? this.groups?.get(r.id) ?? null : null;
    if (m.groups.includes(r) && !group) return null;
    const side = body.createEl("aside", {
      cls: `aos-ag-panel${this.panelOpen ? "" : " is-folded"}`,
      attr: { "aria-label": group ? `${r.name}: members, routing and routines` : `${r.name}: settings, work and pages`, "data-tour": "agents-panel" },
    });
    const head = side.createDiv({ cls: "aos-ag-panelhead" });
    const tog = head.createEl("button", {
      cls: "aos-ag-btn aos-ag-paneltoggle", text: this.panelOpen ? "Hide panel" : "Panel",
      attr: {
        type: "button", "aria-expanded": String(this.panelOpen),
        title: this.panelOpen ? "Fold the side panel away" : group ? `Show ${r.name}'s members, routing and routines` : `Show ${r.name}'s settings, routines, memory and work`,
      },
    });
    tog.addEventListener("click", () => { this.panelOpen = !this.panelOpen; this.render(); });
    if (!this.panelOpen) return null;
    const inner = side.createDiv({ cls: "aos-ag-panelbody", attr: { "data-key": this.selected } });
    if (group) renderGroupPanel(inner, this.groupPanelCtx(m, group));
    else renderPanel(inner, this.panelCtx(m, r));
    return inner;
  }

  /** What is wrong, above the panes: a team folder that could not be read, the runtime's refusals, Codex subagents off. */
  private notes(root: HTMLElement): void {
    if (this.loaded && !this.agents.codexAgents.on && this.hosts.includes("codex")) {
      // Chats here run each agent's own turn (codex exec), never a Codex subagent: only spawning one in a Codex session waits.
      root.createDiv({ cls: "aos-ag-note is-warn", text: `${this.agents.codexAgents.reason ?? "Codex subagents are off"}: a Codex session will not spawn these agents as subagents until it is on. Their chats here still work.` });
    }
    for (const n of [this.runtimeNote, this.liveNote]) if (n) root.createDiv({ cls: "aos-ag-note is-warn", text: n });
    if (this.readError) root.createDiv({ cls: "aos-ag-note is-error", text: `${this.readError}. The teams below are as last read.` });
  }

  /** The selected row's chat: an agent's, or a group's (H2); a plugin agent or a config.toml role has none (D4). */
  private renderMain(main: HTMLElement, m: ListModel): void {
    const r = findRow(m, this.selected);
    if (!r) return;
    const group = m.groups.includes(r) ? this.groups?.get(r.id) ?? null : null;
    if (group) { renderGroupChat(main, this.groupChatCtx(m, r, group)); return; }
    if (r.readOnly) {
      main.setAttr("aria-label", r.name);
      const head = main.createDiv({ cls: "aos-ag-chathead" });
      head.createDiv({ cls: "aos-ag-chattitles" }).createEl("h2", { cls: "aos-ag-chattitle", text: r.name });
      main.createDiv({ cls: "aos-ag-chatempty", text: "A plugin agent or a config.toml role: listed here, with no chat." });
      return;
    }
    renderChat(main, this.chatCtx(m, r));
  }
}
