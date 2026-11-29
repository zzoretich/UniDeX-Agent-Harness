// termGroups.ts — the Term deck's list (spec 2026-10-08-term-agent-deck T1; code-sidebar-folders). Pure: terminals and
// past conversations grouped by where they run, one group per place, newest activity first; each row's end state; the
// filter; folds, closed and opened folders and hidden conversations; and the scope another tab opens Code with
// (spaces-redesign D12).
import { TERM_HOST_LABEL } from "./terminalLaunch";
import type { Place, TermHost } from "./terminalLaunch";
import type { HistoryRow } from "./sessionHistory";
import { rowStatus, type RowStatusInput } from "./codeChat";
import { PAST_PER_GROUP, PAST_WINDOW_DAYS } from "./codeSidebarState";
import * as path from "path";

export interface TermRowInput {
  id: string;
  host: TermHost;
  title: string;
  place: Place;
  origin: string | null;
  startedAt: number;
  exited: boolean;
  exitCode: number | null;
  /** The conversation the terminal is in, when it knows it (C6: the index lists it once the app's row is not needed). */
  sessionId?: string | null;
  /** The chat's open turn, the TUI's wait for you on its screen, and output in the last 2 s (rowStatus); absent is false. */
  turnOpen?: boolean;
  needsYou?: boolean;
  printing?: boolean;
  /** An agent whose chat is not followed (the Code chat surface off, refused, not yet started): nothing says whether a
   *  turn runs, so its row reads Running rather than Idle (M1). Absent is false. */
  noChat?: boolean;
}

/** What rowInput reads of a pool terminal (TerminalSession). */
export interface RowSession {
  id: string;
  meta: { host: TermHost; origin: string | null; startedAt: number; sessionId: string | null };
  getTitle(): string;
  isExited: boolean;
  exitCode: number | null;
  agentEnded: boolean;
}
/** What rowInput reads of its chat (CodeFeeds' feed), or null for none: `needsYou` and `printing` come from the
 *  terminal's screen (code-chat C10); absent is false. */
export interface RowFeed {
  follow: "pending" | "on" | "off" | "failed";
  state: { sessionId: string | null; turnOpen: boolean };
  needsYou?: boolean;
  printing?: boolean;
}

/**
 * What a terminal's status word is worked out from (rowStatus), the one source its row and the rail badge read: no turn
 * is open, nothing waits on you and nothing prints once its agent ended and the login shell runs (R39: that screen is
 * not the agent's), nor for a shell.
 */
export function statusInput(s: Pick<RowSession, "meta" | "isExited" | "exitCode" | "agentEnded">, feed: RowFeed | null): RowStatusInput {
  const live = s.meta.host !== "shell" && !s.agentEnded;
  return {
    exited: s.isExited, exitCode: s.exitCode,
    turnOpen: live && (feed?.state.turnOpen ?? false), printing: live && !!feed?.printing, needsYou: live && !!feed?.needsYou,
  };
}

/**
 * A terminal's sidebar row from what the pool and its chat know, the one source the chat and the chips read too (code-chat
 * C6): its conversation is the chat's (which follows a /clear, and is the only id a new Codex terminal has), else the one
 * its launch named; no turn is open once its agent ended and the login shell runs (R39); an agent whose chat is not
 * followed reads Running.
 */
export function rowInput(s: RowSession, place: Place, feed: RowFeed | null): TermRowInput {
  const agent = s.meta.host !== "shell";
  const st = statusInput(s, feed);
  return {
    id: s.id, host: s.meta.host, title: s.getTitle(), place, origin: s.meta.origin, startedAt: s.meta.startedAt,
    exited: s.isExited, exitCode: s.exitCode, sessionId: feed?.state.sessionId ?? s.meta.sessionId ?? null,
    turnOpen: st.turnOpen, needsYou: st.needsYou, printing: st.printing,
    noChat: agent && feed?.follow !== "on",
  };
}

export type RowEnd = "running" | "done" | "failed";

export interface TermRow extends TermRowInput { end: RowEnd; endText: string | null }

/** A place's group key: a workspace's name (Scratch included), the vault, home, or the folder itself. */
export function groupKey(p: Place): string {
  if (p.workspace) return `ws:${p.workspace}`;
  if (p.kind === "vault" || p.kind === "home") return p.kind;
  return `dir:${p.dir}`;
}

/**
 * Code scoped to one place (spaces-redesign D12): `reveal({workspace})` from Spaces shows only that workspace's group,
 * matched by its key and never by text (a filter for "site" would also match "site-repo"). `place` is the workspace's
 * own place, which the group's + starts in.
 */
export interface TermScope { key: string; label: string; place: Place }

export function scopeOf(place: Place): TermScope { return { key: groupKey(place), label: place.label, place }; }

/** How a row ended: still running, Done (exit 0), or Exited n. */
export function rowEnd(r: Pick<TermRowInput, "exited" | "exitCode">): { end: RowEnd; endText: string | null } {
  if (!r.exited) return { end: "running", endText: null };
  return r.exitCode ? { end: "failed", endText: `Exited ${r.exitCode}` } : { end: "done", endText: "Done" };
}

/** The next or previous row in list order (⇧⌘] / ⇧⌘[), wrapping; null with no rows. */
export function stepRow(ids: string[], current: string | null, dir: 1 | -1): string | null {
  if (!ids.length) return null;
  const i = current ? ids.indexOf(current) : -1;
  return ids[(i + dir + ids.length) % ids.length] ?? ids[0];
}

// ── the Code sidebar (spec 2026-11-09-code-chat C6) ──

export type SidebarStatus = ReturnType<typeof rowStatus>;
export type SidebarRow =
  /** A terminal of this app; `closed`: it was closed here and the index does not list its conversation yet. */
  | { kind: "open"; row: TermRow; status: SidebarStatus; closed?: boolean }
  | { kind: "past"; history: HistoryRow };
/**
 * One place's group (code-sidebar D4): each workspace, Scratch, the vault, home and every other folder. `folded`: the user
 * folded it and no filter is set (D3); `open` and `needs`: its running terminals of this app and those that need you, which a
 * folded header still shows; `opened`: the user opened this folder (Open folder…, D8), so it shows with nothing in it.
 */
export interface SidebarGroup {
  key: string;
  label: string;
  place: Place;
  rows: SidebarRow[];
  more: number;
  folded: boolean;
  open: number;
  needs: number;
  opened: boolean;
  /** Every closed and past conversation in it, shown or behind Show more, by `<host>:<id lowercased>`: what Hide past
   *  sessions here hides (D6). */
  past: string[];
}

const DAY_MS = 86_400_000;

const convoKey = (host: string, id: string): string => `${host}:${id.toLowerCase()}`;
const stamp = (iso: string | null): number => { const t = iso ? Date.parse(iso) : NaN; return Number.isNaN(t) ? 0 : t; };

/** How long ago, in one unit: now, 5m, 3h, 2d. */
export function ageText(now: number, then: number): string {
  const d = Math.max(0, now - then);
  if (d < 60_000) return "now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m`;
  if (d < DAY_MS) return `${Math.floor(d / 3_600_000)}h`;
  return `${Math.floor(d / DAY_MS)}d`;
}

export interface SidebarOptions {
  now: number;
  filter: string;
  /** Conversations closed in this app (newest activity = their start), kept until `history` has their id. */
  closed: TermRowInput[];
  /** Past conversations count when they are at most this many days old (default PAST_WINDOW_DAYS, 7). */
  windowDays?: number;
  /** Past (and closed) rows a group shows before Show more (default PAST_PER_GROUP, 5). */
  perGroup?: number;
  /** Rows Show more added, by group key. */
  extra?: Record<string, number>;
  /** Group keys the user folded (D3). */
  folded?: ReadonlySet<string>;
  /** Group keys the user closed (D7): left out unless a terminal of this app is in one. */
  closedGroups?: ReadonlySet<string>;
  /** Places the user opened (D8): shown even with nothing in them. */
  opened?: readonly Place[];
  /** Whether a conversation (`<host>:<id lowercased>`, its last activity or null) is hidden (D6). */
  hidden?: (key: string, lastAt: string | null) => boolean;
}

/** A folder's name in the list: the place's own, and for a folder that shares it with another group, its parent's too. */
function folderLabels(groups: SidebarGroup[]): void {
  const count = new Map<string, number>();
  for (const g of groups) count.set(g.label, (count.get(g.label) ?? 0) + 1);
  for (const g of groups) {
    if (g.place.kind !== "other" || (count.get(g.label) ?? 0) < 2) continue;
    const parent = path.basename(path.dirname(g.place.dir)) || path.dirname(g.place.dir);
    g.label = `${g.label} · ${parent}`;
  }
}

/**
 * The Code sidebar's groups: where each conversation runs, one group per place (code-sidebar D4). A group is shown when a
 * terminal of this app is open there, a past conversation is within the window, or the user opened it; a closed one only
 * while a terminal of this app is in it. Groups are ordered by their newest activity, opened groups with nothing in them
 * last by name; a group lists its open terminals first (they never count against the cut), then the closed and past
 * conversations newest first, `perGroup` of them and `more` left, leaving out hidden ones. A past conversation's activity
 * is when it last moved (the index's lastAt), else its start. A conversation an open terminal is in, or a closed one the
 * index already lists, shows once. The filter matches the title, the host, the place and what started a terminal or where
 * a past one ran; while it is set, no group is folded and no empty opened group shows.
 */
export function groupSidebar(open: TermRowInput[], history: HistoryRow[], o: SidebarOptions): SidebarGroup[] {
  const q = o.filter.trim().toLowerCase();
  const per = o.perGroup ?? PAST_PER_GROUP;
  const windowMs = (o.windowDays ?? PAST_WINDOW_DAYS) * DAY_MS;
  const hit = (...fields: Array<string | null | undefined>): boolean => !q || fields.filter(Boolean).join("\n").toLowerCase().includes(q);
  const hidden = o.hidden ?? (() => false);

  const taken = new Set<string>();
  for (const r of open) if (r.sessionId) taken.add(convoKey(r.host, r.sessionId));
  const indexed = new Set(history.map((h) => convoKey(h.host, h.id)));

  type Item = { at: number; live: boolean; row: SidebarRow };
  const by = new Map<string, { place: Place; items: Item[]; newest: number; opened: boolean }>();
  const add = (place: Place, at: number, live: boolean, row: SidebarRow): void => {
    const key = groupKey(place);
    let g = by.get(key);
    if (!g) { g = { place, items: [], newest: 0, opened: false }; by.set(key, g); }
    g.items.push({ at, live, row });
    if (at > g.newest) g.newest = at;
  };

  for (const r of open) {
    if (!hit(r.title, r.host, TERM_HOST_LABEL[r.host], r.place.label, r.origin)) continue;
    const known = rowStatus({ exited: r.exited, exitCode: r.exitCode, turnOpen: !!r.turnOpen, printing: !!r.printing, needsYou: !!r.needsYou });
    const status: SidebarStatus = r.noChat && known.status === "idle" ? { status: "idle", text: "Running" } : known;
    add(r.place, r.startedAt, true, { kind: "open", row: { ...r, ...rowEnd(r) }, status });
  }
  for (const r of o.closed) {
    if (r.sessionId && (indexed.has(convoKey(r.host, r.sessionId)) || taken.has(convoKey(r.host, r.sessionId)))) continue;
    if (r.sessionId && hidden(convoKey(r.host, r.sessionId), null)) continue;
    if (!hit(r.title, r.host, TERM_HOST_LABEL[r.host], r.place.label, r.origin)) continue;
    add(r.place, r.startedAt, false, { kind: "open", closed: true, row: { ...r, ...rowEnd(r) }, status: { status: "exited", text: "Closed" } });
  }
  for (const h of history) {
    const at = stamp(h.lastAt ?? h.at);
    if (o.now - at > windowMs || taken.has(convoKey(h.host, h.id))) continue;
    if (hidden(h.key, h.lastAt ?? h.at)) continue;
    if (!hit(h.title, h.host, h.hostLabel, h.place.label, h.where)) continue;
    add(h.place, at, false, { kind: "past", history: h });
  }
  for (const p of o.opened ?? []) {
    const key = groupKey(p);
    const g = by.get(key);
    if (g) { g.opened = true; continue; }
    if (!q) by.set(key, { place: p, items: [], newest: -1, opened: true });
  }

  const out: SidebarGroup[] = [];
  for (const [key, g] of by) {
    const live = g.items.filter((i) => i.live).sort((a, b) => b.at - a.at);
    const closed = !!o.closedGroups?.has(key);
    if (closed && !live.length) continue;
    // A closed folder a running terminal keeps in the list shows that terminal only, not its past (D7).
    const rest = closed ? [] : g.items.filter((i) => !i.live).sort((a, b) => b.at - a.at);
    const shown = per + (o.extra?.[key] ?? 0);
    out.push({
      key, label: g.place.label, place: g.place,
      rows: [...live, ...rest.slice(0, shown)].map((i) => i.row), more: Math.max(0, rest.length - shown),
      folded: !q && !!o.folded?.has(key),
      open: live.filter((i) => i.row.kind === "open" && i.row.row.end === "running").length,
      needs: live.filter((i) => i.row.kind === "open" && i.row.status.status === "needs").length,
      opened: g.opened,
      past: rest.flatMap((i) => (i.row.kind === "past" ? [i.row.history.key] : i.row.row.sessionId ? [convoKey(i.row.row.host, i.row.row.sessionId)] : [])),
    });
  }
  folderLabels(out);
  const newest = (g: SidebarGroup): number => by.get(g.key)?.newest ?? 0;
  return out.sort((a, b) => newest(b) - newest(a) || a.label.localeCompare(b.label) || (a.key < b.key ? -1 : 1));
}

/** The ids of the sidebar's open terminals in list order (⇧⌘] / ⇧⌘[ step through them). */
export function sidebarOrder(groups: SidebarGroup[]): string[] {
  return groups.flatMap((g) => g.rows.flatMap((r) => (r.kind === "open" && !r.closed ? [r.row.id] : [])));
}
