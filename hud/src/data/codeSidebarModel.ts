// The Code tab's sidebar model (spec 2026-11-09-code-chat C6): the groups the list shows (the terminals, the conversations
// closed in this app and the past ones), the scope another tab opened Code on, and the facts rows and the top bar read of a
// terminal (its place, its conversation, its model). It touches no DOM; TerminalPanel owns the list and tells the model
// the one thing it needs of it, the filter text.

import type AgenticOSPlugin from "../../main";
import type { TerminalSession } from "./terminalSession";
import { HistoryCache } from "./historyCache";
import type { HistoryRow } from "./sessionHistory";
import { groupKey, groupSidebar, rowInput, sidebarOrder, statusInput, type SidebarGroup, type TermRow, type TermRowInput, type TermScope } from "./termGroups";
import { rowStatus } from "./codeChat";
import { homePlace, placeOf, vaultPlace, workspacePlace, type Place, type PlaceWorld } from "./terminalLaunch";
import {
  closeFolderKey, hideSessions, isHidden, openFolderKey, pruneHidden, reopenLive, sanitizeCodeSidebar, toggleFold, unfold,
  unhideSession, unhideSessions, type CodeSidebarChoice,
} from "./codeSidebarState";

/** A group key back to its place (code-sidebar D8, D11): a workspace's (null once it is gone), the vault, home, or a
 *  folder as placeOf sees it now (one linked to a workspace since groups with it). */
export function placeForKey(key: string, w: PlaceWorld): Place | null {
  if (key === "vault") return vaultPlace(w);
  if (key === "home") return homePlace(w);
  if (key.startsWith("ws:")) {
    const name = key.slice(3);
    return w.workspaces.includes(name) ? workspacePlace(name, w) : null;
  }
  if (key.startsWith("dir:/")) return placeOf(key.slice(4), w);
  return null;
}

export interface SidebarModelHost {
  /** What the list's filter box holds now ("" with no list). */
  filter(): string;
  /** The past conversations changed (the index was read): redraw the list. */
  changed(): void;
}

export class CodeSidebarModel {
  /** The groups as last built. */
  groups: SidebarGroup[] = [];
  /** The "Show more" counts by group. */
  extra: Record<string, number> = {};
  /** The workspace another tab opened Code on (reveal): the deck lists only its group until Show all or a launch
   *  elsewhere (spaces-redesign D12). */
  scope: TermScope | null = null;
  /** The past conversations (the index, digests). */
  private hist: HistoryCache | null = null;
  private lastInputs = new Map<string, TermRowInput>();
  private worldCache: { at: number; w: PlaceWorld } | null = null;

  constructor(private plugin: AgenticOSPlugin, private host: SidebarModelHost) {}

  /** The deck mounted: the past conversations start loading, and hides older than the window are dropped (D6). */
  start(): void {
    const cur = this.state();
    const next = pruneHidden(cur, new Date());
    if (next !== cur) this.save(next, false);
    this.hist = new HistoryCache({ vault: () => this.plugin.vaultRoot(), hosts: () => ({ choices: this.plugin.termLauncher.choices(), world: this.world() }) }, () => this.host.changed());
  }

  dispose(): void {
    this.hist?.dispose();
    this.hist = null;
    this.lastInputs.clear();
  }

  /** Code ▸ History's rows, whether they have loaded and whether a host can resume one (remove-sessions D3): none before
   *  start(). */
  history(): { rows: HistoryRow[]; loaded: boolean; error: string | null; hostReady: boolean } {
    const h = this.hist;
    return h ? { rows: h.rows(), loaded: h.loaded(), error: h.error(), hostReady: h.hostReady() } : { rows: [], loaded: false, error: null, hostReady: false };
  }

  /** The past conversations are looked up again; `force` skips the two-second floor. */
  refreshHistory(force?: boolean): void { this.hist?.refresh(force); }

  /** The workspaces and links, read at most every two seconds: rows without a recorded place need them. */
  world(): PlaceWorld {
    const now = Date.now();
    if (!this.worldCache || now - this.worldCache.at > 2000) this.worldCache = { at: now, w: this.plugin.termLauncher.world() };
    return this.worldCache.w;
  }

  /** A link changed: the next read of the world is a fresh one. */
  forgetWorld(): void { this.worldCache = null; }

  placeOfSession(s: TerminalSession): Place { return s.meta.place ?? placeOf(s.cwd, this.world()); }

  /** Each terminal's row (rowInput): its conversation and turn as its chat has them, the source the chat and chips read. */
  private rowInputs(): TermRowInput[] {
    const feeds = this.plugin.codeFeeds;
    return this.plugin.terminalPool.list().map((s) => rowInput(s, this.placeOfSession(s), feeds?.get(s.id) ?? null));
  }

  /** The terminal's conversation: its chat's (a /clear, a new Codex thread), else the one its launch named. */
  conversationOf(s: TerminalSession): string | null {
    return this.plugin.codeFeeds?.get(s.id)?.state.sessionId ?? s.meta.sessionId ?? null;
  }

  /** The conversation's newest model (the cache's), else the launch's. */
  modelOf(s: TerminalSession): string | null {
    return this.plugin.codeFeeds?.get(s.id)?.state.model ?? s.meta.model ?? null;
  }

  /** What the rows show of each chat: its status word (from the open turn, and Needs you and printing from its screen,
   *  code-chat C10), whether it is followed, and its conversation (which hides its History row). */
  rowsSig(): string {
    const feeds = this.plugin.codeFeeds;
    if (!feeds) return "";
    return this.plugin.terminalPool.list().map((s) => {
      const f = feeds.get(s.id);
      return f ? `${s.id}:${f.follow}:${rowStatus(statusInput(s, f)).status}:${this.conversationOf(s) ?? ""}` : s.id;
    }).join(",");
  }

  // ── what the sidebar remembers (code-sidebar D11) ──

  /** The remembered folds, closed and opened folders and hidden sessions, cleaned. */
  state(): CodeSidebarChoice { return sanitizeCodeSidebar(this.plugin.settings.codeSidebar); }

  /** Stores `next` and, unless the list is drawing now, redraws it. */
  private save(next: CodeSidebarChoice, redraw = true): void {
    this.plugin.settings.codeSidebar = next;
    void this.plugin.saveSettings();
    if (redraw) this.host.changed();
  }

  private change(op: (c: CodeSidebarChoice) => CodeSidebarChoice): void {
    const cur = this.state();
    const next = op(cur);
    if (next !== cur) this.save(next);
  }

  toggleFold(key: string): void { this.change((c) => toggleFold(c, key)); }

  /** A terminal was selected: its group unfolds, so the selected row is never hidden (D3). */
  unfoldFor(s: TerminalSession): void {
    const key = groupKey(this.placeOfSession(s));
    this.change((c) => unfold(c, key));
  }

  hide(keys: string[]): void { this.change((c) => hideSessions(c, keys, new Date())); }

  unhide(key: string): void { this.change((c) => unhideSession(c, key)); }

  /** Whether a past session is hidden from the sidebar (History marks it, D6). */
  isHiddenRow(h: Pick<HistoryRow, "key" | "lastAt" | "at">): boolean { return isHidden(this.state(), h.key, h.lastAt ?? h.at); }

  /** Closes a folder (D7): the panel ended its terminals first. A scope on it goes, so the group leaves the list. */
  closeFolder(key: string): void {
    if (this.scope?.key === key) this.scope = null;
    this.change((c) => closeFolderKey(c, key));
  }

  /** Opens a place's folder (D8), which reopens it when it was closed; returns its group key. A scope to another
   *  workspace goes, so the folder shows. */
  openPlace(p: Place): string {
    const key = groupKey(p);
    if (this.scope && this.scope.key !== key) this.scope = null;
    this.change((c) => openFolderKey(c, key));
    return key;
  }

  /** Reopens a closed folder by its key (Open folder ▸ Closed folders): it stays in the list, as an opened one. */
  reopen(key: string): void {
    if (this.scope && this.scope.key !== key) this.scope = null;
    this.change((c) => openFolderKey(c, key));
  }

  /** The keys of the groups the list holds with no scope and no search: what Open folder… leaves out. */
  listedKeys(): Set<string> { return new Set(this.groupsFor("", null).map((g) => g.key)); }

  /** What History's Hidden marks depend on, so it redraws when they change (D6). */
  hiddenSig(): string { return this.state().hidden.map((h) => `${h.key}@${h.at}`).join(","); }

  /** The closed folders that still have a place, for Open folder ▸ Closed folders. */
  closedPlaces(): Array<{ key: string; label: string; place: Place }> {
    const w = this.world();
    return this.state().closed.flatMap((key) => {
      const place = placeForKey(key, w);
      return place ? [{ key, label: place.label, place }] : [];
    });
  }

  /** The sidebar's groups now: the terminals, and (with the Code chat on) the conversations closed here and past ones,
   *  as the remembered state folds, closes, opens and hides them. A scoped workspace shows even when it is closed. */
  build(): SidebarGroup[] {
    const filter = this.host.filter();
    const scope = this.scope;
    const groups = this.groupsFor(filter, scope);
    if (!scope) return groups;
    const only = groups.filter((g) => g.key === scope.key);
    // A scoped workspace with nothing running keeps its group, so its + and Open workspace still show.
    if (!only.length && !filter.trim()) only.push({ key: scope.key, label: scope.label, place: scope.place, rows: [], more: 0, folded: false, open: 0, needs: 0, opened: false, past: [] });
    return only;
  }

  /** groupSidebar over the terminals, the closed and past conversations and the remembered state, for `filter` and
   *  `scope` (a scoped workspace shows even when it is closed). */
  private groupsFor(filter: string, scope: TermScope | null): SidebarGroup[] {
    const inputs = this.rowInputs();
    this.lastInputs = new Map(inputs.map((r) => [r.id, r]));
    const on = this.plugin.codeFeeds?.on() ?? false;
    const st = this.state();
    const w = this.world();
    return groupSidebar(inputs, on ? this.hist?.rows() ?? [] : [], {
      now: Date.now(), filter, closed: on ? this.plugin.codeFeeds?.closedConvs.list() ?? [] : [], extra: this.extra,
      folded: new Set(st.folded),
      closedGroups: new Set(st.closed.filter((k) => k !== scope?.key)),
      opened: st.opened.flatMap((k) => { const p = placeForKey(k, w); return p ? [p] : []; }),
      hidden: (key, lastAt) => isHidden(st, key, lastAt),
    });
  }

  /** The groups, rebuilt and kept (what the list draws). First, a closed folder a launch started a terminal in is open
   *  again (D7: an empty Code tab's own shell, which has no recorded place, does not count), and a hidden conversation
   *  a terminal of this app is in is shown again (D6). */
  rebuild(): SidebarGroup[] {
    const cur = this.state();
    const pool = this.plugin.terminalPool.list();
    const placed = new Set(pool.flatMap((s) => (s.meta.place ? [groupKey(s.meta.place)] : [])));
    const inConvs = new Set(pool.flatMap((s) => { const id = this.conversationOf(s); return id && s.meta.host !== "shell" ? [`${s.meta.host}:${id.toLowerCase()}`] : []; }));
    const next = unhideSessions(reopenLive(cur, placed), inConvs);
    if (next !== cur) this.save(next, false);
    this.groups = this.build();
    return this.groups;
  }

  /** The terminals in the list, in order (past and closed conversations are not terminals). */
  openRows(): TermRow[] {
    return this.groups.flatMap((g) => g.rows.flatMap((r) => (r.kind === "open" && !r.closed ? [r.row] : [])));
  }

  /** The ids of the terminals in list order (⇧⌘] / ⇧⌘[). */
  order(): string[] { return sidebarOrder(this.groups.length ? this.groups : this.build()); }

  /** The list's header counts. */
  counts(): { open: number; needs: number; ended: number } {
    const open = this.openRows();
    return {
      open: open.filter((r) => r.end === "running").length,
      needs: this.groups.reduce((n, g) => n + g.rows.filter((r) => r.kind === "open" && !r.closed && r.status.status === "needs").length, 0),
      ended: open.filter((r) => r.end !== "running").length,
    };
  }

  /** A terminal closed here keeps a row (when it knew its conversation) until the index lists that conversation (C6). */
  rememberClosed(id: string): void {
    const r = this.lastInputs.get(id);
    this.lastInputs.delete(id);
    if (r) this.plugin.codeFeeds?.closedConvs.add(r);
  }
}
