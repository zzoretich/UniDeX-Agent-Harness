import { ItemView, TAbstractFile, WorkspaceLeaf, setIcon } from "obsidian";
import type AgenticOSPlugin from "../../main";
import { PulseTab } from "./PulseTab";
import { SpacesTab } from "./SpacesTab";
import { BrainTab } from "./BrainTab";
import { FilesTab } from "./files/FilesTab";
import { RunsTab } from "./RunsTab";
import { RoutinesTab } from "./RoutinesTab";
import { SkillsTab } from "./SkillsTab";
import { ConnectorsTab } from "./ConnectorsTab";
import { TermTab } from "./TermTab";
import { ProposalsTab } from "./ProposalsTab";
import { TodoTab } from "./TodoTab";
import { SettingsTab } from "./SettingsTab";
import { NotificationsTab } from "./NotificationsTab";
import { AgentsTab } from "./AgentsTab";
import { PROPOSALS_DIR } from "../data/proposals";
import { gatherPulseInputs, pulseFacts } from "../data/pulseFacts";
import { touchesPulse } from "./pulse/meta";
import { NOTIFICATIONS_DIR, STATE_PATH, notificationId, parseNotification, parseState, unreadBadge, Level } from "../data/notifications";
import { agentsBadge, badgeText, needsYouBadge, proposalBadge, todoBadge, touchesBadges } from "../data/badges";
import { statusInput } from "../data/termGroups";
import { listen } from "../data/listen";
import { TODO_PATH, localDay } from "../data/todos";
import { readTeams, diskAdapter, type Team } from "../data/teams";
import { touchesThreads } from "../data/agentThreads";
import { ChatTails } from "../data/agentChats";
import { fs as hostFs } from "../host";
import { TRAIL_PATH } from "../data/promoteTrail";
import { pendingReview, readTrailRows, touchesBrain, trailSince, type BrainMode, type ReviewQueue } from "../data/brainModel";
import { readAgenticosJson, sessionHosts } from "../data/aosConfig";
import { CONNECTORS_LIVE_PATH, CONNECTORS_PATH, CONNECTORS_USAGE_PATH, buildBoard, connectorsBadge, parseCaches } from "../data/connectorsModel";
import { CaptureModal } from "../ui/CaptureModal";
import { HOST_APP_SETTINGS, HOST_TOGGLE_THEME, runHostCommand } from "../ui/hostCommands";
import { currentTheme, onThemeChange } from "../ui/theme";
import type { NewTerminalActions } from "../ui/NewTerminalMenu";
import { TERM_HOST_LABEL, isContextPlace, placeOf, termRunLine, workspacePlace, type Place, type TermHost } from "../data/terminalLaunch";
import type { SpacesPane } from "../data/statusline";
import type { WorkspacePane } from "../data/workspace";
import { codeSession, computerStore } from "../data/computerStore";

export const VIEW_TYPE_WORKBENCH = "agentic-os-workbench";

/** A rail button: its tab id, its lucide icon, and the name its tooltip and screen readers give. */
interface RailTab { id: string; icon: string; label: string }

/** The rail in three sections with a line between them (spec 2026-10-09-rail-sections-code D1): what reaches you and
 *  where you work, then what you keep and do, then the brain and its tools. Pulse is still Home (D4) though
 *  Notifications heads the rail. Code keeps the id "term" it had as Term (D7), so links and commands that name it still
 *  open it; Sessions' "chat" is an alias of it (remove-sessions D4). */
const RAIL_SECTIONS: RailTab[][] = [
  [
    { id: "notifications", icon: "bell", label: "Notifications" },
    { id: "pulse", icon: "activity", label: "Pulse" },
    { id: "term", icon: "terminal", label: "Code" },
    // Agents, a chat panel for your agents with the Chief of Staff on top (spec 2026-11-29-agents-chat D2): the bot icon,
    // right after Code (where Sessions was, remove-sessions D1), its badge gates plus open cards (D17); the id stays
    // "agent-teams" and "agents" is an alias (TAB_ALIASES).
    { id: "agent-teams", icon: "bot", label: "Agents" },
  ],
  [
    { id: "todo", icon: "square-check", label: "To-Do" },
    { id: "spaces", icon: "folder", label: "Spaces" },
    { id: "files", icon: "file-text", label: "Files" },
    { id: "routines", icon: "repeat", label: "Routines" },
    { id: "proposals", icon: "inbox", label: "Proposals" },
  ],
  [
    // The Brain hub (spec 2026-10-11-brain-hub D16): the label is Brain, the id stays "memory" so links and commands hold.
    { id: "memory", icon: "brain", label: "Brain" },
    { id: "skills", icon: "sparkles", label: "Skills" },
    // Every MCP server and connector both hosts can use (spec 2026-10-23-connectors-tab D2), right after Skills.
    { id: "connectors", icon: "plug", label: "Connectors" },
    { id: "runs", icon: "list", label: "Runs" },
  ],
];
const RAIL: RailTab[] = RAIL_SECTIONS.flat();
/** Pinned to the rail's foot, below the scrolling tab list (spec 2026-09-24-settings-tab D1). */
const SETTINGS_TAB: RailTab = { id: "settings", icon: "settings", label: "Settings" };

/** The Line UDX mark (UniDeX D10): one stroke weight with round ends, drawn in the text colour. */
const MARK_PATH = "M6 6V26a14 14 0 0 0 28 0V6 M48 6V40H60a17 17 0 0 0 0-34H48Z M92 6L124 40 M124 6L92 40";
/** A retired tab id and the tab that now shows its content (agent-workspace D3, agents-chat D2): links from older
 *  runtimes' statuslines, Settings' agents.exclude button (editIn "agents") and the palette's Agents command land on Agents.
 *  Sessions' "chat" lands on Code (remove-sessions D4): `pane: "history"` opens Code ▸ History, a thread is ignored.
 *  Resolved first in setTab and open. */
export const TAB_ALIASES: Record<string, string> = { agents: "agent-teams", chat: "term" };
/** Every tab id setTab() can build: what an agenticos://workbench?tab=<id> link may name (statusline spec D10), the
 *  aliases included. */
export const WORKBENCH_TAB_IDS: readonly string[] = [...RAIL.map((t) => t.id), ...Object.keys(TAB_ALIASES), SETTINGS_TAB.id];

/**
 * Where open() lands (spaces-redesign D12): a tab, and for Spaces and Code what to show in it. Every field
 * only selects; none starts anything.
 */
export interface WorkbenchTarget {
  /** A tab id (WORKBENCH_TAB_IDS); Code keeps the id "term", and Sessions' "chat" is an alias of it. */
  tab: string;
  /** A workspace name: Spaces selects it; Code scopes its list to it. */
  workspace?: string | null;
  /** Spaces: the pane to show for the workspace (statusline.ts SPACES_PANES); Code: "history" shows Code ▸ History
   *  (remove-sessions D3; the tour routes there); Agents: a pane by kind (workspace.ts WORKSPACE_PANES, and "chief"):
   *  "needs" shows the Needs you chip, "team" the first team's lead, "agent" the first agent, "chief" the Chief of Staff
   *  (home, D7; the tour's chat, cards and panel steps). */
  pane?: SpacesPane | WorkspacePane | "chief" | null;
  /** A thread id: Spaces shows it in the workspace's history (Code ignores it, remove-sessions D4). */
  thread?: string | null;
  /** Brain only (brain-hub D15): the mode to show, Review's queue, a memory path to show in Library. */
  mode?: BrainMode | null;
  queue?: ReviewQueue | null;
  memory?: string | null;
  /** Agents only: the row to show, "agent:<id>", "team:<id>" (its lead, whose chat holds its work, agents-chat D16),
   *  "group:<id>" (a group's chat, §4.6) or "needs" (the Needs you chip, D17). */
  node?: string;
}
/** What a tab's reveal() is handed: the target without its tab, only the fields that were set. */
export type RevealTarget = Omit<WorkbenchTarget, "tab">;

/** A built tab. */
interface WorkbenchTab {
  mount(h: HTMLElement): void;
  refresh(): Promise<void>;
  unmount(): void;
  /** Another tab is being shown. A tab is never unmounted on the way out (setTab only empties the content area). */
  leave?(): void;
}

/**
 * A tab's public reveal(target: RevealTarget), when it has one (Spaces, Code, Agents): what open() hands the rest of
 * its target to, after setTab() has mounted the tab (spaces-redesign D12). Read by name so each tab owns its signature.
 */
function revealOf(tab: unknown): ((target: RevealTarget) => void) | null {
  const fn = (tab as { reveal?: unknown } | null | undefined)?.reveal;
  return typeof fn === "function" ? (target: RevealTarget) => { (fn as (t: RevealTarget) => void).call(tab, target); } : null;
}

export class WorkbenchView extends ItemView {
  private plugin: AgenticOSPlugin;
  private contentHost!: HTMLElement;
  private drawerHost!: HTMLElement;
  /** Where the tour's first-visit chip shows (tour C6): over the content's foot, outside what a tab redraws. */
  private chipHost!: HTMLElement;
  private railEl!: HTMLElement;
  private railTabsEl: HTMLElement | null = null;
  private badgeEls: Record<string, HTMLElement> = {};
  private badgeTimer: number | null = null;
  private agentsBadgeTimer: number | null = null;
  private agentsReads = 0;
  private agentsShown = 0;
  /** The teams' boards as the Agents badge last read them: a chat's write recounts with these (they did not change). */
  private agentsTeams: { root: string; teams: Team[] } | null = null;
  /** The chat files vault events named since the Agents badge last counted. */
  private agentsPaths = new Set<string>();
  /**
   * Every chat's tail (agents-chat D17), read once per chat write and shared: the Agents badge counts its open cards
   * whichever tab is shown, and the Agents tab draws from the same rows and only listens (a hidden tab draws nothing).
   */
  readonly agentChats = new ChatTails(hostFs, () => this.plugin.vaultRoot());
  private tabs: Partial<Record<string, WorkbenchTab>> = {};
  private activeTab = "pulse";
  private unwatchTheme: (() => void) | null = null;
  /** The Brain badge's answer per memory (still live and unreviewed), kept until a vault event touches the file (D16). */
  private brainPending = new Map<string, boolean>();
  /** Bumped by every event on a brain path: an answer read across one is not kept. */
  private brainEpoch = 0;
  /** The Computer store's subscriptions (badges and reveals), and the Code chats' and terminals' (Code's badge), let go
   *  in onClose. */
  private computerOff: Array<() => void> = [];

  constructor(leaf: WorkspaceLeaf, plugin: AgenticOSPlugin) { super(leaf); this.plugin = plugin; }
  getViewType(): string { return VIEW_TYPE_WORKBENCH; }
  getDisplayText(): string { return "Workbench"; }
  getIcon(): string { return "layout-dashboard"; }

  getContentHost(): HTMLElement { return this.contentHost; }
  getDrawerHost(): HTMLElement { return this.drawerHost; }
  isTabActive(id: string): boolean { return this.activeTab === id; }
  /** The tab in front (Help ▸ Tour this tab). */
  activeTabId(): string { return this.activeTab; }
  getChipHost(): HTMLElement { return this.chipHost; }
  getTab(id: string) { return this.tabs[id] ?? null; }

  openDrawer(title: string, build: (host: HTMLElement) => void, popOut?: () => void): void {
    this.drawerHost.empty();
    this.drawerHost.addClass("is-open");
    const head = this.drawerHost.createDiv({ cls: "aos-wb-drawerhead" });
    head.createSpan({ text: title, cls: "aos-wb-drawertitle" });
    const actions = head.createDiv({ cls: "aos-wb-draweractions" });
    if (popOut) {
      const pop = actions.createEl("a", { text: "⧉", cls: "aos-link", href: "#", attr: { "aria-label": "Open in split" } });
      pop.addEventListener("click", (e) => { e.preventDefault(); popOut(); this.closeDrawer(); });
    }
    const close = actions.createEl("a", { text: "✕", cls: "aos-link", href: "#" });
    close.addEventListener("click", (e) => { e.preventDefault(); this.closeDrawer(); });
    build(this.drawerHost.createDiv({ cls: "aos-wb-drawerbody" }));
  }
  closeDrawer(): void { this.drawerHost.removeClass("is-open"); this.drawerHost.empty(); }

  async onOpen(): Promise<void> {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("aos-root", "aos-wb");

    // body: rail | content | drawer. No top bar (UniDeX D3): the mark, search and capture head the rail.
    const body = root.createDiv({ cls: "aos-wb-body" });
    this.railEl = body.createDiv({ cls: "aos-wb-rail" });
    const head = this.railEl.createDiv({ cls: "aos-wb-railhead" });
    this.railMark(head);
    this.railAction(head, { action: "search", icon: "search", label: "Search (⌘K)" }, () => { void this.plugin.openOmni(); });
    this.railAction(head, { action: "capture", icon: "plus", label: "Quick Capture" }, () => { new CaptureModal(this.app).open(); });
    // The tab buttons scroll inside .aos-wb-railtabs so a short pane never pushes the ⚙ footer out of reach (D1).
    this.railTabsEl = this.railEl.createDiv({ cls: "aos-wb-railtabs" });
    this.renderRailTabs();
    const foot = this.railEl.createDiv({ cls: "aos-wb-railfoot" });
    // Getting started n/m (tour C9) comes and goes in its slot; Help (C12) opens the tour's menu beside the rail.
    const checklistSlot = foot.createDiv({ cls: "aos-wb-railslot" });
    const help = this.railAction(foot, { action: "help", icon: "circle-help", label: "Help" }, () => { this.plugin.tour.toggleMenu(help); });
    help.setAttr("aria-haspopup", "menu");
    help.setAttr("aria-expanded", "false");
    const theme = this.railAction(foot, { action: "theme", icon: "moon", label: "Switch to dark" }, () => { runHostCommand(this.app, HOST_TOGGLE_THEME); });
    const showTheme = (): void => {
      const dark = currentTheme(theme.ownerDocument) === "dark";
      setIcon(theme, dark ? "sun" : "moon");
      const label = dark ? "Switch to light" : "Switch to dark";
      theme.setAttr("aria-label", label);
      theme.setAttr("title", label);
    };
    showTheme();
    this.unwatchTheme = onThemeChange(showTheme, theme.ownerDocument);
    this.railAction(foot, { action: "app-settings", icon: "monitor-cog", label: "App settings" }, () => { runHostCommand(this.app, HOST_APP_SETTINGS); });
    this.railButton(foot, SETTINGS_TAB);
    this.contentHost = body.createDiv({ cls: "aos-wb-content" });
    this.drawerHost = body.createDiv({ cls: "aos-wb-drawer" });
    this.chipHost = body.createDiv({ cls: "aos-tour-chiphost" });
    this.plugin.tour.mountRail(checklistSlot);

    this.setTab(this.homeTab());

    // rail badges (spec 2026-09-22-todo-and-proposals-tabs D7): recomputed on any vault event under a watched
    // path, whichever tab is active — tabs are built lazily, so they cannot own this.
    const onPath = (f: TAbstractFile, oldPath?: string) => {
      // A chat's row (a turn streams them) can change Agents' badge alone: it recounts that one (agents-chat D17).
      const hit = (p: string) => (touchesBadges(p) && !touchesThreads(p)) || touchesPulse(p) || touchesBrain(p);
      if (touchesBrain(f.path) || (oldPath !== undefined && touchesBrain(oldPath))) {
        this.brainPending.delete(f.path);
        if (oldPath !== undefined) this.brainPending.delete(oldPath);
        this.brainEpoch++;
      }
      if (hit(f.path) || (oldPath !== undefined && hit(oldPath))) this.scheduleBadges();
      else if (touchesThreads(f.path) || (oldPath !== undefined && touchesThreads(oldPath))) {
        this.agentsPaths.add(f.path);
        if (oldPath !== undefined) this.agentsPaths.add(oldPath);
        this.scheduleAgentsBadge();
      }
    };
    this.registerEvent(this.app.vault.on("create", (f) => onPath(f)));
    this.registerEvent(this.app.vault.on("modify", (f) => onPath(f)));
    this.registerEvent(this.app.vault.on("delete", (f) => onPath(f)));
    this.registerEvent(this.app.vault.on("rename", (f, oldPath) => onPath(f, oldPath)));
    // A vault root outside Obsidian sends no vault events, so Agents' badge is also recounted once a minute (a card also
    // expires on its own, D28). Connectors' badge goes once its check is a day old (D5), which no vault event marks:
    // recounted on the same clock.
    this.registerInterval(window.setInterval(() => { void this.refreshAgentsBadge(); void this.refreshConnectorsBadge(); }, 60_000));
    // The Computer's asks badge Code, and a notification's click opens the pane on its ask (agent-computer D27): main
    // tells the one store, whichever tab is shown.
    const store = computerStore();
    if (store) {
      this.computerOff.push(store.subscribe(() => this.refreshComputerBadges()));
      this.computerOff.push(store.onReveal((askId) => this.revealAsk(askId)));
    }
    // Code's badge also counts the agent terminals whose TUI waits on you (code-chat C10), whichever tab is shown: their
    // chats say when a card comes or goes, the pool when a terminal closes.
    const feeds = this.plugin.codeFeeds;
    if (feeds) this.computerOff.push(feeds.subscribe(() => this.refreshComputerBadges()));
    this.computerOff.push(listen(this.plugin.terminalPool, { "session-remove": () => this.refreshComputerBadges() }));
    void this.refreshBadges();
  }

  /** The rail's tab buttons, in their sections. */
  private renderRailTabs(): void {
    const tabsEl = this.railTabsEl;
    if (!tabsEl) return;
    tabsEl.empty();
    RAIL_SECTIONS.forEach((section, i) => {
      // The line between sections (D5) scrolls with the buttons.
      if (i > 0) tabsEl.createDiv({ cls: "aos-wb-railsep", attr: { role: "separator", "aria-orientation": "horizontal" } });
      for (const tab of section) this.railButton(tabsEl, tab);
    });
    tabsEl.querySelectorAll(".aos-wb-railbtn").forEach((el) => el.toggleClass("is-active", (el as HTMLElement).dataset.tab === this.activeTab));
  }

  /** Home is Pulse (spec 2026-10-08-pulse-cockpit-design P5; it was Sessions under UniDeX D5). */
  homeTab(): string { return "pulse"; }

  /** The mark at the rail's head: it opens Home. */
  private railMark(parent: HTMLElement): void {
    const b = parent.createDiv({ cls: "aos-wb-mark", attr: { "aria-label": "Home", title: "Home", role: "button", tabindex: "0" } });
    const NS = "http://www.w3.org/2000/svg";
    const svg = b.ownerDocument.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 130 46");
    svg.setAttribute("aria-hidden", "true");
    const path = b.ownerDocument.createElementNS(NS, "path");
    path.setAttribute("d", MARK_PATH);
    svg.appendChild(path);
    b.appendChild(svg);
    const go = (): void => this.setTab(this.homeTab());
    b.addEventListener("click", go);
    b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
  }

  /** A rail button that runs something rather than opening a tab. */
  private railAction(parent: HTMLElement, a: { action: string; icon: string; label: string }, run: () => void): HTMLElement {
    const b = parent.createDiv({ cls: "aos-wb-railact", attr: { "data-action": a.action, "aria-label": a.label, title: a.label, role: "button", tabindex: "0" } });
    setIcon(b, a.icon);
    b.addEventListener("click", run);
    b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); run(); } });
    return b;
  }

  private railButton(parent: HTMLElement, tab: RailTab): void {
    const b = parent.createDiv({ cls: "aos-wb-railbtn", attr: { "data-tab": tab.id, "aria-label": tab.label, title: tab.label, role: "button", tabindex: "0" } });
    const icon = b.createDiv({ cls: "aos-wb-railicon" });
    setIcon(icon, tab.icon);
    b.createDiv({ text: tab.label, cls: "aos-wb-raillabel" });
    this.badgeEls[tab.id] = b.createDiv({ cls: "aos-wb-railbadge is-empty" });
    b.addEventListener("click", () => this.onRailClick(tab));
    b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.onRailClick(tab); } });
  }

  /** Shows `n` on a rail button; 0 hides the badge. `urgent` paints it rose (an unread breaking notification). */
  setBadge(id: string, n: number, urgent = false): void {
    const el = this.badgeEls[id];
    if (!el) return;
    el.textContent = badgeText(n);
    el.toggleClass("is-empty", el.textContent === "");
    el.toggleClass("is-urgent", urgent && el.textContent !== "");
  }

  private scheduleBadges(): void {
    if (this.badgeTimer !== null) window.clearTimeout(this.badgeTimer);
    this.badgeTimer = window.setTimeout(() => { this.badgeTimer = null; void this.refreshBadges(); }, 250);
  }

  /** A chat's write: the chats it named are read once (ChatTails, which tells the Agents tab) and the badge recounted. */
  private scheduleAgentsBadge(): void {
    if (this.agentsBadgeTimer !== null) window.clearTimeout(this.agentsBadgeTimer);
    this.agentsBadgeTimer = window.setTimeout(() => {
      this.agentsBadgeTimer = null;
      const paths = [...this.agentsPaths];
      this.agentsPaths.clear();
      void this.refreshAgentsBadge(paths);
    }, 250);
  }

  async refreshBadges(): Promise<void> {
    let files: string[] = [];
    try { files = (await this.app.vault.adapter.list(PROPOSALS_DIR)).files; } catch { /* no persona/ yet */ }
    this.setBadge("proposals", proposalBadge(files));
    let todo: string | null = null;
    try { if (await this.app.vault.adapter.exists(TODO_PATH)) todo = await this.app.vault.adapter.read(TODO_PATH); } catch { /* unreadable: no badge */ }
    this.setBadge("todo", todoBadge(todo, localDay(new Date())));
    const n = await this.notificationBadge();
    this.setBadge("notifications", n.count, n.breaking);
    await this.refreshAgentsBadge();
    await this.refreshPulseBadge();
    await this.refreshBrainBadge();
    await this.refreshConnectorsBadge();
    this.refreshComputerBadges();
  }

  /** Code's badge (agent-computer D27, ruling R51): its sessions' pending Computer asks, wherever the computer is, rose (main denies an ask nobody answers in time). Code's also counts its agent terminals whose row
   *  reads Needs you (code-chat C10: a prompt on the TUI's screen), rose only while a Computer ask is among them. */
  private refreshComputerBadges(): void {
    const store = computerStore();
    const asks = store?.badge("code") ?? 0;
    const feeds = this.plugin.codeFeeds;
    const needs = feeds ? needsYouBadge(this.plugin.terminalPool.list().map((s) => statusInput(s, feeds.get(s.id)))) : 0;
    this.setBadge("term", asks + needs, asks > 0);
  }

  /**
   * Opens the Computer pane on an ask (agent-computer D27): Code, the terminal whose agent the computer names
   * `code:<id>`, and the pane, which scrolls to the card. Select only.
   */
  revealAsk(askId: string): void {
    const store = computerStore();
    const ask = store?.ask(askId);
    // M5: by its route, so a page's own ask (no agent at the wheel) goes where its computer was driven or is shown.
    const route = ask ? store?.route(ask) : null;
    if (!route) return;
    const { session } = route;
    const s = session ? this.plugin.terminalPool.list().find((x) => x.originPty !== null && codeSession(x.originPty) === session) : undefined;
    if (this.activeTab !== "term") this.setTab("term");
    if (s) (this.tabs.term as TermTab | undefined)?.showSession(s.id);
  }

  /** A Computer notification's Open the Computer pane (ruling R50): Code, on its oldest ask when one waits
   *  (remove-sessions D8: the one page with a pane). */
  openComputerPane(): void {
    const store = computerStore();
    const oldest = store?.asks("code")[0];
    if (store && oldest) { store.revealAsk(oldest.id); return; }
    this.setTab("term");
  }

  /** Connectors' badge (spec 2026-10-23-connectors-tab D5): what needs attention after the last check, rose, for the
   *  enabled hosts only; none when that check is over a day old or never ran. Reads the three caches alone. */
  private async refreshConnectorsBadge(): Promise<void> {
    try {
      const a = this.app.vault.adapter;
      const read = async (p: string): Promise<string | null> => ((await a.exists(p)) ? await a.read(p) : null);
      const [found, live, usage] = [await read(CONNECTORS_PATH), await read(CONNECTORS_LIVE_PATH), await read(CONNECTORS_USAGE_PATH)];
      const board = buildBoard(parseCaches(found, live, usage), sessionHosts(readAgenticosJson(this.plugin.claudeConfigDir())));
      this.setBadge("connectors", connectorsBadge(board, Date.now()), true);
    } catch { /* unreadable: no badge */ }
  }

  /**
   * Brain's badge (brain-hub D16): memories written since Review was last open on this machine, still live and
   * unreviewed, so it reaches zero. The trail names what was written after the marker; only those files are read, by
   * their frontmatter, and each answer is kept until a vault event touches that file (every badge refresh runs this, and
   * the list grows while Review stays closed). The first count sets the marker, so the backlog never becomes the badge.
   */
  private async refreshBrainBadge(): Promise<void> {
    const s = this.plugin.settings;
    if (!s.brainReviewSeenAt) { s.brainReviewSeenAt = new Date().toISOString(); void this.plugin.saveSettings(); }
    const marker = s.brainReviewSeenAt;
    try {
      const a = this.app.vault.adapter;
      const trail = readTrailRows((await a.exists(TRAIL_PATH)) ? await a.read(TRAIL_PATH) : null);
      const paths = trailSince(trail, marker);
      let n = 0;
      for (const p of paths) {
        let v = this.brainPending.get(p);
        if (v === undefined) {
          const epoch = this.brainEpoch;
          try { v = pendingReview(await a.read(p)); } catch { v = false; /* gone */ }
          if (epoch === this.brainEpoch) this.brainPending.set(p, v);
        }
        if (v) n++;
      }
      const named = new Set(paths);
      for (const p of [...this.brainPending.keys()]) if (!named.has(p)) this.brainPending.delete(p);
      // Review was shown while this counted: markBrainSeen has already put its zero up, from a later marker.
      if (s.brainReviewSeenAt !== marker) return;
      this.setBadge("memory", n);
    } catch { /* unreadable: no badge */ }
  }

  /** Review was shown (or left): the badge counts from now (brain-hub D16). */
  markBrainSeen(): void {
    this.plugin.settings.brainReviewSeenAt = new Date().toISOString();
    void this.plugin.saveSettings();
    this.setBadge("memory", 0);
  }

  /** Pulse's badge (P5): how many items need the user; rose while one of them is an error. */
  private async refreshPulseBadge(): Promise<void> {
    try {
      const f = pulseFacts(await gatherPulseInputs(this.app, this.plugin.vaultRoot(), new Date()));
      this.setBadge("pulse", f.needsYou.length, f.needsYou.some((x) => x.tone === "danger"));
    } catch { /* unreadable: no badge */ }
  }

  /** What waits on the user in Agents (spec 2026-11-29-agents-chat D17): the pending gates across every team (agent-teams
   *  D12, read from boards only) plus the cards open in every chat (each thread's tail, agentChats), in the vault
   *  `aos team` and `aos agent` write: the plugin's vault root, which need not be the open Obsidian vault. With `paths`
   *  (a chat's write), only those chats are read and the boards are kept as last read; with none, everything. */
  private async refreshAgentsBadge(paths?: string[]): Promise<void> {
    const seq = this.nextAgentsRead();
    try {
      const root = this.plugin.vaultRoot();
      if (!paths || this.agentsTeams?.root !== root) this.agentsTeams = { root, teams: await readTeams(diskAdapter(root), { boardOnly: true }) };
      this.agentChats.read(paths ?? null);
      this.setAgentsBadge(agentsBadge(this.agentsTeams.teams, this.agentChats.every()), seq);
    } catch { /* unreadable: no badge */ }
  }

  /** The Agents tab wrote through `aos agent`: the chats are read (one stat each for those unchanged) and the badge
   *  recounted, without waiting for a vault event that may lag, or never come for a vault outside the open one. */
  readAgentChats(): void {
    const seq = this.nextAgentsRead();
    try {
      this.agentChats.read();
      if (this.agentsTeams?.root === this.plugin.vaultRoot()) this.setAgentsBadge(agentsBadge(this.agentsTeams.teams, this.agentChats.every()), seq);
    } catch { /* unreadable: no badge */ }
  }

  /** Agents reads (this view's and the tab's) overlap: each takes a number when it starts, and a count from a read that
   *  started before the one already shown is dropped, so the badge never goes back to an older count. */
  nextAgentsRead(): number { return ++this.agentsReads; }
  setAgentsBadge(n: number, seq: number): void {
    if (seq < this.agentsShown) return;
    this.agentsShown = seq;
    this.setBadge("agent-teams", n);
  }

  /** Unread notifications (spec 2026-09-24-notifications-design §4.3). Reads state.json and only the unread item files,
   *  newest first and at most 200, for the breaking flag; the count itself needs file names alone. */
  private async notificationBadge(): Promise<{ count: number; breaking: boolean }> {
    const a = this.app.vault.adapter;
    try {
      const state = parseState((await a.exists(STATE_PATH)) ? await a.read(STATE_PATH) : null);
      const years = (await a.list(NOTIFICATIONS_DIR)).folders.filter((f) => /\/\d{4}$/.test(f));
      const unread: string[] = [];
      for (const y of years) {
        for (const f of (await a.list(y)).files) {
          const id = notificationId(f);
          if (id && !state[id]?.read && !state[id]?.archived) unread.push(f);
        }
      }
      unread.sort().reverse();
      const rows: { level: Level; read: boolean; archived: boolean }[] = [];
      for (const f of unread.slice(0, 200)) {
        try { const n = parseNotification(f, await a.read(f)); if (n) rows.push({ level: n.level, read: false, archived: false }); } catch { /* gone */ }
      }
      const b = unreadBadge(rows);
      return { count: b.count + Math.max(0, unread.length - 200), breaking: b.breaking };
    } catch { return { count: 0, breaking: false }; }   // no brain/notifications yet
  }

  /** Runs `command` in a new Term session in the vault and shows it (Skills, Proposals, Notifications, Agents,
   *  Settings). `host` is the agent the command starts, for its dot in the list; `origin` is the row's subtitle.
   *  False when no session could start (the Term tab then shows its install hint), so a caller whose command must not
   *  be lost can say so. An agent's command is typed as `exec <agent>` (R40): the terminal ends with the agent, never
   *  leaving a login shell behind the chat's composer. `chat: false` marks a command that is not a conversation
   *  (Connectors' `codex mcp login`): it is typed as it is, and its terminal has no chat view. */
  runInTerm(command: string, o: { host?: TermHost; origin?: string; chat?: boolean } = {}): boolean {
    let id: string | null = null;
    try {
      const vault = this.plugin.vaultRoot();
      const sess = this.plugin.terminalPool.create({
        cwd: vault,
        meta: { host: o.host ?? "shell", origin: o.origin ?? null, place: placeOf(vault, this.plugin.termLauncher.world()), label: o.host && o.host !== "shell" ? null : command, ...(o.chat === false ? { chat: false } : {}) },
      });
      sess.write(`${termRunLine(o, command)}\r`);
      id = sess.id;
      this.plugin.terminalPool.select(id);
    } catch { /* no terminal support: the Term tab renders its install hint */ }
    this.setTab("term");
    if (id) (this.tabs.term as TermTab | undefined)?.showSession(id);
    return id !== null;
  }

  // ── starting terminals from the deck (spec 2026-10-08-term-agent-deck T2–T6) ──

  /** What the New button, its menu and the shortcuts start through. */
  termActions(): NewTerminalActions {
    return {
      start: (req) => this.launchTerminal(req.host, { picked: req.picked ?? null, resume: req.resume ?? null }),
      create: (name, host, gitInit) => this.createWorkspaceAndLaunch(name, host, gitInit),
      context: () => this.termContext(),
    };
  }

  /** What you are looking at, for a launch (T4): the selected terminal's workspace or Scratch while Term is shown, or
   *  the workspace open in Spaces. Anything else (the vault, home, another folder, another tab) is no context. */
  termContext(): Place | null {
    const launcher = this.plugin.termLauncher;
    if (this.activeTab === "term") {
      const pool = this.plugin.terminalPool;
      const s = pool.get(pool.selectedId() ?? "");
      if (!s) return null;
      const p = s.meta.place ?? placeOf(s.cwd, launcher.world());
      return isContextPlace(p) ? p : null;
    }
    if (this.activeTab === "spaces") {
      const name = (this.tabs.spaces as SpacesTab | undefined)?.selectedWorkspace() ?? null;
      const w = launcher.world();
      return name && w.workspaces.includes(name) ? workspacePlace(name, w) : null;
    }
    return null;
  }

  /**
   * Starts `host` ("quick": the one ⌘T starts) and shows it. A host that is not ready opens the menu with why; one that
   * is off throws. `origin` names what started it when it was not the deck ("Spaces"): the row's "from …" subtitle, and
   * the remembered host and workspace stay as they were. A resume by id (`resume: { id }`) types `claude --resume <id>`
   * or `codex resume -C <folder> <id>` in `picked`'s folder, and the terminal keeps the id for its end bar.
   */
  async launchTerminal(host: TermHost | "quick", o: { picked?: Place | null; resume?: "last" | { id: string } | null; origin?: string | null } = {}): Promise<void> {
    const launcher = this.plugin.termLauncher;
    const context = this.termContext();
    let h: TermHost;
    if (host === "quick") {
      const q = launcher.quickHost();
      if (!q.host) { this.openTermMenu("menu", q.reason); return; }
      h = q.host;
    } else h = host;
    const choice = launcher.choices().find((c) => c.host === h);
    if (!choice || choice.hidden) throw new Error(`${TERM_HOST_LABEL[h]} is off on this Mac: run aos hosts add ${h}`);
    if (!choice.ready) { this.openTermMenu("menu", choice.reason); return; }
    await launcher.launch({ host: h, picked: o.picked ?? null, context, resume: o.resume ?? null, origin: o.origin ?? null });
    if (this.activeTab !== "term") this.setTab("term");
  }

  /** Makes a workspace and starts `host` there (T6), then shows it. */
  async createWorkspaceAndLaunch(name: string, host: TermHost, gitInit: boolean): Promise<void> {
    await this.plugin.termLauncher.createAndLaunch(name, host, gitInit);
    if (this.activeTab !== "term") this.setTab("term");
  }

  /** Shows Term and opens its New menu (⇧⌘T), or the New workspace sheet (⇧⌘N). */
  openTermMenu(mode: "menu" | "create", reason: string | null = null): void {
    if (this.activeTab !== "term") this.setTab("term");
    (this.tabs.term as TermTab | undefined)?.openNewMenu(mode, reason);
  }

  /**
   * The one way into a tab from another tab or a link (spaces-redesign D12): shows `target.tab` (left as it is when it
   * is already shown), then hands the rest to that tab's reveal(): Spaces selects the workspace, its pane and thread;
   * Code scopes its list to the workspace's group, or shows History (pane "history"), else shows its terminals;
   * Agents shows the row, or with none the agent that has waited longest on you. A retired id (TAB_ALIASES) opens the
   * tab that took its place (Sessions' "chat" opens Code, remove-sessions D4). Select only: it never resumes, opens a
   * terminal, drafts or runs a verb. False when the tab is not a tab id.
   */
  open(target: WorkbenchTarget): boolean {
    if (!WORKBENCH_TAB_IDS.includes(target.tab)) return false;
    const tab = TAB_ALIASES[target.tab] ?? target.tab;
    if (this.activeTab !== tab || !this.tabs[tab]) this.setTab(tab);
    const reveal: RevealTarget = {};
    if (target.workspace) reveal.workspace = target.workspace;
    if (target.pane) reveal.pane = target.pane;
    if (target.thread) reveal.thread = target.thread;
    if (target.mode) reveal.mode = target.mode;
    if (target.queue) reveal.queue = target.queue;
    if (target.memory) reveal.memory = target.memory;
    if (target.node) reveal.node = target.node;
    // Agents hears every link, a bare one too: a link that names no row shows the agent that has waited longest on you
    // (a gate in the status bar), where a rail click keeps the row shown. Code does too: a link to Code shows its terminals,
    // so History over the stage gives way (remove-sessions D3), as a rail click does (it mounts Code afresh).
    if (Object.keys(reveal).length || tab === "agent-teams" || tab === "term") revealOf(this.tabs[tab])?.(reveal);
    return true;
  }

  private onRailClick(tab: RailTab): void {
    this.setTab(tab.id);
  }

  private makeTab(id: string) {
    if (id === "pulse") return new PulseTab(this.plugin, this);
    if (id === "files") return new FilesTab(this.plugin, this);
    if (id === "todo") return new TodoTab(this.plugin, this);
    if (id === "proposals") return new ProposalsTab(this.plugin, this);
    if (id === "notifications") return new NotificationsTab(this.plugin, this);
    if (id === "spaces") return new SpacesTab(this.plugin, this);
    if (id === "memory") return new BrainTab(this.plugin, this);
    if (id === "runs") return new RunsTab(this.plugin, this);
    if (id === "routines") return new RoutinesTab(this.plugin, this);
    if (id === "skills") return new SkillsTab(this.plugin, this);
    if (id === "connectors") return new ConnectorsTab(this.plugin, this);
    if (id === "agent-teams") return new AgentsTab(this.plugin, this);
    if (id === "term") return new TermTab(this.plugin, this);
    if (id === "settings") return new SettingsTab(this.plugin, this);
    return null;
  }

  setTab(tabId: string): void {
    const id = TAB_ALIASES[tabId] ?? tabId;
    // The tab on its way out is told (it stays mounted in memory): Brain moves its badge marker when Review was shown (D16).
    if (id !== this.activeTab) this.tabs[this.activeTab]?.leave?.();
    this.activeTab = id;
    this.railEl?.querySelectorAll(".aos-wb-railbtn").forEach((el) => {
      el.toggleClass("is-active", (el as HTMLElement).dataset.tab === id);
    });
    const tab = (this.tabs[id] ??= this.makeTab(id) ?? undefined);
    if (!tab) return;
    // Each tab starts on a bare content area: a class one tab put on it (Term's deck lays it out as a row) must never
    // shape the next one. 1.4.0 kept them, and every tab after a visit to Term was drawn in a row.
    this.contentHost.empty();
    this.contentHost.className = "aos-wb-content";
    tab.mount(this.contentHost);
    void tab.refresh();
    this.plugin.tour.tabShown(id);
  }

  async onClose(): Promise<void> {
    for (const off of this.computerOff.splice(0)) off();
    this.plugin.tour.unmountRail();
    this.unwatchTheme?.();
    this.unwatchTheme = null;
    if (this.badgeTimer !== null) window.clearTimeout(this.badgeTimer);
    if (this.agentsBadgeTimer !== null) window.clearTimeout(this.agentsBadgeTimer);
    for (const tab of Object.values(this.tabs)) tab?.unmount();
    this.tabs = {};
  }
}
