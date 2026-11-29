import { Notice, setIcon } from "obsidian";
import { TERM_HOST_LABEL } from "../data/terminalLaunch";
import { ageText, type SidebarGroup, type SidebarRow, type TermRow } from "../data/termGroups";
import type { HistoryRow } from "../data/sessionHistory";
import { CodeListMenu, type ListMenuEntry } from "./CodeListMenu";
import { env } from "../host";
import { shortenCwd } from "../data/hostSessions";

export interface TermListActions {
  select(id: string): void;
  close(id: string): void;
  /** The group header's +: start the host ⌘T starts in that group's place. */
  startIn(group: SidebarGroup): void;
  clearEnded(): void;
  /** A workspace group's Open workspace: Spaces, with that workspace selected (spaces-redesign D12). Select only. */
  openWorkspace?(name: string): void;
  /** Show every group again after the list was scoped to one workspace (reveal). */
  clearScope?(): void;
  /** A row's Computer marks (agent-computer D32, D35): a dot while its agent drives a computer off-screen or waits on an
   *  ask, and "waiting" while it waits. */
  mark?(id: string): { dot: boolean; waiting: boolean };
  /** A past conversation: its read-only chat (code-chat C6). */
  openPast?(h: HistoryRow): void;
  /** A conversation closed in this app: its read-only chat, by the id its terminal knew. */
  openClosed?(r: TermRow): void;
  /** Show more (+10) in the group. */
  showMore?(key: string): void;
  /** All history: Code ▸ History (remove-sessions D3). */
  allHistory?(): void;
  /** Fold or unfold a group (code-sidebar D3). */
  toggleFold?(key: string): void;
  /** Hide closed and past conversations, by `<host>:<id lowercased>` (code-sidebar D6). */
  hide?(keys: string[]): void;
  /** A past conversation's Resume, from its row (code-sidebar D10). */
  resumePast?(h: HistoryRow): void;
  /** A conversation closed here: resume it in a new terminal at its place. */
  resumeClosed?(r: TermRow): void;
  /** Close folder (code-sidebar D7): the panel asks when an agent runs there, ends its terminals and closes it. */
  closeFolder?(g: SidebarGroup): void;
  /** How many terminals of this app Close folder would end in a group, whatever the search shows. */
  folderTerminals?(g: SidebarGroup): number;
}

/** The `activePast` render() takes while Code ▸ History shows: no row is selected, and All history is pressed. */
export const HISTORY_KEY = "history";

/** The sidebar's counts: terminals running, those waiting on you, and those ended (Clear ended). */
export interface TermCounts { open: number; needs: number; ended: number }

/** Each group's icon, in the table form the compat scanner reads. */
const GROUP_ICONS: { id: string; icon: string }[] = [
  { id: "workspace", icon: "folder" },
  { id: "scratch", icon: "flask-conical" },
  { id: "vault", icon: "book-open" },
  { id: "home", icon: "house" },
  { id: "other", icon: "folder-open" },
];
const icon = (id: string): string => GROUP_ICONS.find((x) => x.id === id)?.icon ?? "folder";

/** The key that opens a focused row's or group's menu, as a right-click does: Shift-F10 or the Menu key. */
const menuKey = (e: KeyboardEvent): boolean => e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey);

/**
 * The Code sidebar's list (spec 2026-10-08-term-agent-deck T1; code-chat C6; code-sidebar-folders): a search, then one
 * group per place (each workspace, Scratch, the vault, home and every other folder; the newest activity first), each
 * folding from its head, each open terminal a status glyph, its title and "Host · status · age", then the conversations
 * closed here and past ones, which open read-only and carry Resume and Hide. A right-click or the menu key opens a row's
 * or group's menu, and so does a group's ⋯. Open rows keep the panel's tab hooks (aos-term-tab, aos-term-tab-active, data-session) so the rest of
 * the app and its tests find the selected terminal the same way in the deck and in the Pulse strip.
 */
export class TermList {
  private filterEl: HTMLInputElement;
  private scopeEl: HTMLElement;
  private groupsEl: HTMLElement;
  private footEl: HTMLElement;
  private filter = "";
  private now = Date.now();
  private last: { groups: SidebarGroup[]; active: string | null; counts: TermCounts; activePast: string | null } = { groups: [], active: null, counts: { open: 0, needs: 0, ended: 0 }, activePast: null };

  /** The list's menu (code-sidebar D10), which the panel also opens for Open folder…. */
  readonly menu: CodeListMenu;

  constructor(parent: HTMLElement, private actions: TermListActions, private onFilter: (q: string) => void) {
    this.menu = new CodeListMenu(parent);
    const search = parent.createEl("label", { cls: "aos-tl-search" });
    const icon = search.createSpan({ cls: "aos-tl-searchicon", attr: { "aria-hidden": "true" } });
    setIcon(icon, "search");
    this.filterEl = search.createEl("input", { cls: "aos-tl-filter", attr: { type: "text", placeholder: "Search sessions", "aria-label": "Search sessions", spellcheck: "false" } });
    this.filterEl.addEventListener("input", () => { this.filter = this.filterEl.value; this.onFilter(this.filter); });
    this.scopeEl = parent.createDiv({ cls: "aos-tl-scope" });
    this.groupsEl = parent.createDiv({ cls: "aos-tl-groups", attr: { role: "listbox", "aria-label": "Sessions", "data-tour": "code-list" } });
    this.footEl = parent.createDiv({ cls: "aos-tl-foot" });
  }

  query(): string { return this.filter; }

  /** Empties the search (Open folder… shows the folder it opened). */
  clearFilter(): void {
    if (!this.filter) return;
    this.filterEl.value = "";
    this.filter = "";
    this.onFilter("");
  }

  /** `scope`: the workspace the list is scoped to (reveal), which a bar above the groups names with Show all. */
  render(groups: SidebarGroup[], active: string | null, counts: TermCounts, scope: { label: string } | null = null, activePast: string | null = null): void {
    this.last = { groups, active, counts, activePast };
    this.now = Date.now();
    this.renderScope(scope);
    this.groupsEl.empty();
    for (const g of groups) {
      this.groupHead(g);
      // A folded group draws only its head (code-sidebar D3); a filter unfolds it (groupSidebar).
      if (g.folded) continue;
      if (!g.rows.length) this.groupsEl.createDiv({ cls: "aos-tl-empty", text: `No terminal in ${g.label} yet: + starts one.` });
      for (const r of g.rows) {
        if (r.kind === "past") this.pastRow(r.history);
        else if (r.closed) this.closedRow(r);
        else this.openRow(r);
      }
      if (g.more > 0 && this.actions.showMore) {
        const more = this.groupsEl.createEl("button", { cls: "aos-tl-more", text: "Show more", attr: { type: "button", "data-group": g.key, title: `${g.more} older` } });
        more.addEventListener("click", () => this.actions.showMore?.(g.key));
      }
    }
    if (!groups.length) this.groupsEl.createDiv({ cls: "aos-tl-empty", text: this.filter ? "No session matches." : "No sessions yet." });
    this.renderFoot();
  }

  /** A group's head (code-sidebar D3, D4, D10): the fold button (chevron, icon, name; folded, how many are open and a
   *  needs-you dot), Open workspace for a workspace, + and ⋯; a right-click or the menu key opens the group's menu. */
  private groupHead(g: SidebarGroup): void {
    const kind = g.place.kind;
    const filtering = !!this.filter.trim();
    const head = this.groupsEl.createDiv({ cls: `aos-tl-group is-${kind}${g.folded ? " is-folded" : ""}`, attr: { "data-group": g.key } });
    // While a search is set every group draws open (groupSidebar), so folding waits until it is cleared.
    const where = shortenCwd(g.place.dir, env.homedir());
    const fold = head.createEl("button", {
      cls: "aos-tl-fold",
      attr: {
        type: "button", "aria-expanded": String(!g.folded), "aria-label": `${g.label}: ${g.folded ? "unfold" : "fold"}`,
        title: filtering ? `${where} · clear the search to fold` : where, ...(filtering ? { "aria-disabled": "true" } : {}),
      },
    });
    const chevron = fold.createSpan({ cls: "aos-tl-chevron", attr: { "aria-hidden": "true" } });
    setIcon(chevron, g.folded ? "chevron-right" : "chevron-down");
    const placeIcon = fold.createSpan({ cls: "aos-tl-groupicon", attr: { "aria-hidden": "true" } });
    setIcon(placeIcon, icon(kind));
    fold.createSpan({ cls: "aos-tl-grouplabel", text: g.label });
    fold.addEventListener("click", () => { if (!filtering) this.actions.toggleFold?.(g.key); });
    if (g.folded) {
      const pastCount = g.past.length;
      const text = g.open ? `${g.open} open` : pastCount ? `${pastCount} past` : "";
      if (text) head.createSpan({ cls: "aos-tl-folded", text });
      if (g.needs) {
        const why = `${g.needs} need${g.needs === 1 ? "s" : ""} you`;
        head.createSpan({ cls: "aos-tl-needsdot", attr: { role: "img", "aria-label": why, title: why } });
      }
    }
    // A workspace's group links back to it in Spaces (spaces-redesign D12).
    const ws = kind === "workspace" ? g.place.workspace : undefined;
    if (ws && this.actions.openWorkspace) {
      const open = head.createEl("button", {
        cls: "aos-tl-plus aos-tl-openws",
        attr: { type: "button", "data-workspace": ws, "aria-label": `Open workspace ${g.label} in Spaces`, title: "Open workspace" },
      });
      setIcon(open, "arrow-up-right");
      open.addEventListener("click", () => this.actions.openWorkspace?.(ws));
    }
    const plus = head.createEl("button", { cls: "aos-tl-plus", attr: { type: "button", "aria-label": `New terminal in ${g.label}`, title: `New terminal in ${g.label}` } });
    setIcon(plus, "plus");
    plus.addEventListener("click", () => this.actions.startIn(g));
    const more = head.createEl("button", { cls: "aos-tl-plus aos-tl-menu", attr: { type: "button", "aria-label": `More for ${g.label}`, title: "More", "aria-haspopup": "menu" } });
    setIcon(more, "ellipsis");
    const refind = () => this.groupsEl.querySelector<HTMLElement>(`.aos-tl-group[data-group="${CSS.escape(g.key)}"] .aos-tl-fold`);
    more.addEventListener("click", (e) => { e.stopPropagation(); this.menu.open(more, this.groupMenu(g), `${g.label} actions`, refind); });
    head.addEventListener("contextmenu", (e) => { e.preventDefault(); this.menu.open({ x: e.clientX, y: e.clientY }, this.groupMenu(g), `${g.label} actions`, refind); });
    fold.addEventListener("keydown", (e) => { if (menuKey(e)) { e.preventDefault(); this.menu.open(fold, this.groupMenu(g), `${g.label} actions`, refind); } });
  }

  /** A group's menu (code-sidebar D10). */
  private groupMenu(g: SidebarGroup): ListMenuEntry[] {
    const entries: ListMenuEntry[] = [{ id: "new", label: "New terminal here", run: () => this.actions.startIn(g) }];
    if (this.actions.toggleFold && !this.filter.trim()) entries.push({ id: "fold", label: g.folded ? "Unfold" : "Fold", run: () => this.actions.toggleFold?.(g.key) });
    if (this.actions.hide) {
      const n = g.past.length;
      entries.push({ id: "hide-past", label: "Hide past sessions here", disabled: !n, title: n ? `Hides ${n} past session${n === 1 ? "" : "s"}: History keeps them` : "No past session here", run: () => this.actions.hide?.(g.past) });
    }
    const ws = g.place.kind === "workspace" ? g.place.workspace : undefined;
    if (ws && this.actions.openWorkspace) entries.push({ id: "spaces", label: "Open in Spaces", run: () => this.actions.openWorkspace?.(ws) });
    entries.push({ id: "copy", label: "Copy path", run: () => { void navigator.clipboard?.writeText(g.place.dir).then(() => new Notice(`Copied ${g.place.dir}`)); } });
    if (this.actions.closeFolder) {
      entries.push("sep");
      const n = this.actions.folderTerminals?.(g) ?? g.open;
      const label = n ? `Close folder and its ${n} terminal${n === 1 ? "" : "s"}…` : "Close folder";
      entries.push({ id: "close-folder", label, title: "Takes it out of the list; History keeps its sessions", run: () => this.actions.closeFolder?.(g) });
    }
    return entries;
  }

  private openRow(r: Extract<SidebarRow, { kind: "open" }>): void {
    const row = r.row;
    const on = row.id === this.last.active && !this.last.activePast;
    const el = this.groupsEl.createDiv({
      cls: `aos-tl-row aos-term-tab${on ? " aos-term-tab-active is-active" : ""}${row.end !== "running" ? " aos-term-tab-exited" : ""}`,
      attr: { role: "option", "aria-selected": String(on), tabindex: "0", "data-session": row.id, "data-host": row.host, title: `${row.title} · in ${row.place.dir}` },
    });
    el.createSpan({ cls: `aos-tl-glyph is-${row.host === "shell" ? "shell" : r.status.status}`, attr: { "aria-hidden": "true" } });
    const text = el.createSpan({ cls: "aos-tl-text" });
    text.createSpan({ cls: "aos-term-tab-label", text: row.title });
    // An ended row says how it ended once, in its end mark (✓ Done, Exited n), not again in this line.
    const sub = row.host === "shell" ? `Shell · ${row.place.label}`
      : row.endText ? `${TERM_HOST_LABEL[row.host]} · ${ageText(this.now, row.startedAt)}`
      : `${TERM_HOST_LABEL[row.host]} · ${r.status.text} · ${ageText(this.now, row.startedAt)}`;
    text.createSpan({ cls: `aos-tl-sub${r.status.status === "needs" ? " is-needs" : ""}`, text: sub });
    if (row.origin) text.createSpan({ cls: "aos-tl-origin", text: `from ${row.origin}` });
    const m = this.actions.mark?.(row.id);
    if (m?.waiting) el.createSpan({ cls: "aos-tl-waiting", text: "waiting", attr: { title: "Waiting for your answer in the Computer pane" } });
    if (m?.dot) {
      const why = m.waiting ? "Asking in the Computer pane" : "Working in the Computer pane, off-screen";
      el.createSpan({ cls: `aos-tl-cdot${m.waiting ? " is-waiting" : ""}`, attr: { role: "img", "aria-label": why, title: why } });
    }
    if (row.endText) el.createSpan({ cls: `aos-tl-end is-${row.end}`, text: row.end === "done" ? `✓ ${row.endText}` : row.endText });
    const close = el.createEl("button", { cls: "aos-tl-close", text: "×", attr: { type: "button", "aria-label": `Close ${row.title}`, title: "Close (⇧⌘W)" } });
    close.addEventListener("click", (e) => { e.stopPropagation(); this.actions.close(row.id); });
    const menu = (): ListMenuEntry[] => [
      { id: "open", label: "Open", run: () => this.actions.select(row.id) },
      { id: "close", label: "Close", run: () => this.actions.close(row.id) },
    ];
    this.withMenu(el, row.title, menu, () => this.actions.select(row.id));
  }

  /** A conversation closed in this app: not a terminal any more, so it opens read-only like a past one. */
  private closedRow(r: Extract<SidebarRow, { kind: "open" }>): void {
    const row = r.row;
    const key = `closed:${row.host}:${row.sessionId ?? row.id}`;
    const el = this.pastEl(key, row.title, `${row.title} · in ${row.place.dir}`, `${TERM_HOST_LABEL[row.host]} · Closed · ${ageText(this.now, row.startedAt)}`);
    el.addClass("is-closed");
    const hideKey = row.sessionId && row.host !== "shell" ? `${row.host}:${row.sessionId.toLowerCase()}` : null;
    const resume = row.host !== "shell" && row.sessionId && this.actions.resumeClosed ? () => this.actions.resumeClosed?.(row) : null;
    this.pastActions(el, row.title, resume ? { state: "on", hint: `Resume in ${row.place.label}` } : null, hideKey, resume);
    const open = () => this.actions.openClosed?.(row);
    const menu = (): ListMenuEntry[] => [
      { id: "open", label: "Open read-only", run: open },
      ...(resume ? [{ id: "resume", label: "Resume", run: resume }] : []),
      ...(hideKey && this.actions.hide ? [{ id: "hide", label: "Hide", title: "History keeps it", run: () => this.actions.hide?.([hideKey]) }] : []),
    ];
    this.withMenu(el, row.title, menu, open);
  }

  private pastRow(h: HistoryRow): void {
    const where = h.where ? ` · ${h.where}` : "";
    const last = h.lastAt ?? h.at;
    const el = this.pastEl(h.key, h.title, `${h.title}${where}`, `${h.hostLabel} · ${last ? ageText(this.now, Date.parse(last)) : "undated"}`);
    el.setAttr("data-host", h.host);
    const res = h.resume;
    const resume = res.state === "on" && this.actions.resumePast ? () => this.actions.resumePast?.(h) : null;
    const shown = res.state === "none" || !this.actions.resumePast ? null : res.state === "on" ? { state: "on" as const, hint: res.hint } : { state: "off" as const, hint: res.reason };
    this.pastActions(el, h.title, shown, h.key, resume);
    const open = () => this.actions.openPast?.(h);
    const menu = (): ListMenuEntry[] => [
      { id: "open", label: "Open read-only", run: open },
      ...(shown ? [{ id: "resume", label: "Resume", disabled: shown.state === "off", title: shown.hint, run: () => resume?.() }] : []),
      ...(this.actions.hide ? [{ id: "hide", label: "Hide", title: "History keeps it", run: () => this.actions.hide?.([h.key]) }] : []),
    ];
    this.withMenu(el, h.title, menu, open);
  }

  /** A closed or past row's Resume (off with why while its host cannot) and Hide (code-sidebar D6, D10). */
  private pastActions(el: HTMLElement, title: string, resume: { state: "on" | "off"; hint: string } | null, hideKey: string | null, run: (() => void) | null): void {
    if (!resume && !(hideKey && this.actions.hide)) return;
    // Laid over the row's right end on hover or focus, so the title keeps the row's width the rest of the time.
    const box = el.createSpan({ cls: "aos-tl-actions" });
    if (resume) {
      const b = box.createEl("button", { cls: "aos-tl-resume", text: "Resume", attr: { type: "button", title: resume.hint, "aria-label": `Resume ${title}` } });
      if (resume.state === "off" || !run) b.disabled = true;
      else b.addEventListener("click", (e) => { e.stopPropagation(); run(); });
    }
    if (hideKey && this.actions.hide) {
      const x = box.createEl("button", { cls: "aos-tl-close aos-tl-hide", text: "×", attr: { type: "button", "aria-label": `Hide ${title}`, title: "Hide (History keeps it)" } });
      x.addEventListener("click", (e) => { e.stopPropagation(); this.actions.hide?.([hideKey]); });
    }
  }

  private pastEl(key: string, title: string, hover: string, sub: string): HTMLElement {
    const on = key === this.last.activePast;
    const el = this.groupsEl.createDiv({
      cls: `aos-tl-past${on ? " is-active" : ""}`,
      attr: { role: "option", "aria-selected": String(on), tabindex: "0", "data-history": key, title: hover },
    });
    el.createSpan({ cls: "aos-tl-glyph is-past", attr: { "aria-hidden": "true" } });
    const text = el.createSpan({ cls: "aos-tl-text" });
    text.createSpan({ cls: "aos-tl-title", text: title });
    text.createSpan({ cls: "aos-tl-sub", text: sub });
    return el;
  }

  /** A row opens on a click, Enter or Space, and its menu on a right-click or the menu key (code-sidebar D10). */
  private withMenu(el: HTMLElement, title: string, menu: () => ListMenuEntry[], fn: () => void): void {
    // The list redraws while a menu is open (a title changes): the focus goes back to the same row, found again by its key.
    const attr = el.hasAttribute("data-session") ? "data-session" : "data-history";
    const key = el.getAttribute(attr) ?? "";
    const refind = () => this.groupsEl.querySelector<HTMLElement>(`[${attr}="${CSS.escape(key)}"]`);
    el.addEventListener("click", fn);
    el.addEventListener("keydown", (e) => {
      if (e.target !== el) return;
      if (menuKey(e)) { e.preventDefault(); this.menu.open(el, menu(), `${title} actions`, refind); return; }
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fn(); }
    });
    el.addEventListener("contextmenu", (e) => { e.preventDefault(); this.menu.open({ x: e.clientX, y: e.clientY }, menu(), `${title} actions`, refind); });
  }

  /** "Showing <workspace> only · Show all" while another tab scoped the list (spaces-redesign D12). */
  private renderScope(scope: { label: string } | null): void {
    this.scopeEl.empty();
    this.scopeEl.toggleClass("is-on", !!scope);
    if (!scope) return;
    this.scopeEl.createSpan({ cls: "aos-tl-scopetext", text: `Showing ${scope.label} only` });
    const all = this.scopeEl.createEl("button", { cls: "aos-tl-clear aos-tl-scopeall", text: "Show all", attr: { type: "button" } });
    all.addEventListener("click", () => this.actions.clearScope?.());
  }

  private renderFoot(): void {
    this.footEl.empty();
    const c = this.last.counts;
    const count = this.footEl.createSpan({ cls: "aos-tl-count" });
    count.appendText(`${c.open} open · `);
    count.createSpan({ cls: `aos-tl-needs${c.needs ? " is-on" : ""}`, text: `${c.needs} need you` });
    if (c.ended) {
      const b = this.footEl.createEl("button", { cls: "aos-tl-clear", text: "Clear ended", attr: { type: "button", title: `${c.ended} ended` } });
      b.addEventListener("click", () => this.actions.clearEnded());
    }
    if (this.actions.allHistory) {
      const on = this.last.activePast === HISTORY_KEY;
      const all = this.footEl.createEl("button", {
        cls: `aos-tl-allhistory${on ? " is-active" : ""}`, text: "All history",
        attr: { type: "button", title: "Every past Claude Code and Codex session on this Mac", "aria-pressed": String(on) },
      });
      all.addEventListener("click", () => this.actions.allHistory?.());
    }
  }
}
