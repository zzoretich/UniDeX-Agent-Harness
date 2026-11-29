// codeSidebarState.ts — what Code's sidebar remembers (spec 2026-11-29-code-sidebar-folders D11): the groups folded, the
// folders closed and opened (group keys, termGroups.groupKey: `ws:<name>`, `vault`, `home`, `dir:<abs path>`), and the
// past sessions hidden (`<host>:<id lowercased>`, as HistoryRow.key, with when). It lives in the HUD's settings, so per
// Mac and never in the vault. Pure: settings hold any shape a hand edit left, so every read goes through
// sanitizeCodeSidebar, and every change returns a new object; the ops marked so return the same one when nothing changed,
// which callers use to skip a save.

export interface HiddenSession {
  /** `<host>:<id lowercased>`. */
  key: string;
  /** When it was hidden (code-sidebar D6): it comes back once its session moves after this. */
  at: string;
}

export interface CodeSidebarChoice {
  folded: string[];
  closed: string[];
  opened: string[];
  hidden: HiddenSession[];
}

/** Each list keeps at most this many entries. */
export const SIDEBAR_LIST_MAX = 200;
/** Past sessions count in the sidebar when they moved in the last this many days (code-sidebar D5). */
export const PAST_WINDOW_DAYS = 7;
/** Past sessions a group shows before Show more (code-sidebar D5). */
export const PAST_PER_GROUP = 5;

export const EMPTY_SIDEBAR: CodeSidebarChoice = Object.freeze({ folded: [], closed: [], opened: [], hidden: [] }) as unknown as CodeSidebarChoice;

const GROUP_KEY_RE = /^(ws:[^/\0]+|vault|home|dir:\/[^\0]*)$/;
const HIDDEN_KEY_RE = /^(claude|codex):\S+$/;
const DAY_MS = 86_400_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const keyList = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((k): k is string => typeof k === "string" && GROUP_KEY_RE.test(k)))].slice(0, SIDEBAR_LIST_MAX) : [];
const stamp = (iso: string): number => { const t = Date.parse(iso); return Number.isNaN(t) ? NaN : t; };

/** A clean copy of a stored choice: anything malformed is dropped, each list deduplicated and capped. */
export function sanitizeCodeSidebar(raw: unknown): CodeSidebarChoice {
  const r = isRecord(raw) ? raw : {};
  const hidden: HiddenSession[] = [];
  const seen = new Set<string>();
  for (const h of Array.isArray(r.hidden) ? r.hidden : []) {
    if (!isRecord(h) || typeof h.key !== "string" || typeof h.at !== "string") continue;
    if (!HIDDEN_KEY_RE.test(h.key) || Number.isNaN(stamp(h.at)) || seen.has(h.key)) continue;
    seen.add(h.key);
    hidden.push({ key: h.key, at: h.at });
    if (hidden.length >= SIDEBAR_LIST_MAX) break;
  }
  return { folded: keyList(r.folded), closed: keyList(r.closed), opened: keyList(r.opened), hidden };
}

const without = (list: readonly string[], key: string): string[] => list.filter((k) => k !== key);
const withKey = (list: readonly string[], key: string): string[] => [key, ...without(list, key)].slice(0, SIDEBAR_LIST_MAX);

/** Folds a group, or unfolds it when it was folded. */
export function toggleFold(c: CodeSidebarChoice, key: string): CodeSidebarChoice {
  return { ...c, folded: c.folded.includes(key) ? without(c.folded, key) : withKey(c.folded, key) };
}

/** Unfolds a group (a terminal in it was selected, code-sidebar D3); the same object when it was not folded. */
export function unfold(c: CodeSidebarChoice, key: string): CodeSidebarChoice {
  return c.folded.includes(key) ? { ...c, folded: without(c.folded, key) } : c;
}

/** Hides sessions as of `now`; one already hidden takes the new time. */
export function hideSessions(c: CodeSidebarChoice, keys: readonly string[], now: Date): CodeSidebarChoice {
  const at = now.toISOString();
  const fresh = [...new Set(keys.filter((k) => HIDDEN_KEY_RE.test(k)))];
  if (!fresh.length) return c;
  const kept = c.hidden.filter((h) => !fresh.includes(h.key));
  return { ...c, hidden: [...fresh.map((key) => ({ key, at })), ...kept].slice(0, SIDEBAR_LIST_MAX) };
}

/** The same object when it was not hidden. */
export function unhideSession(c: CodeSidebarChoice, key: string): CodeSidebarChoice {
  return c.hidden.some((h) => h.key === key) ? { ...c, hidden: c.hidden.filter((h) => h.key !== key) } : c;
}

/** Unhides every session in `keys` (a terminal of this app opened them, code-sidebar D6); the same object when none was
 *  hidden. */
export function unhideSessions(c: CodeSidebarChoice, keys: ReadonlySet<string>): CodeSidebarChoice {
  const hidden = c.hidden.filter((h) => !keys.has(h.key));
  return hidden.length === c.hidden.length ? c : { ...c, hidden };
}

/** Closes a folder (code-sidebar D7): it is no longer opened or folded. */
export function closeFolderKey(c: CodeSidebarChoice, key: string): CodeSidebarChoice {
  return { ...c, closed: withKey(c.closed, key), opened: without(c.opened, key), folded: without(c.folded, key) };
}

/** Opens a folder (code-sidebar D8), which reopens it when it was closed. */
export function openFolderKey(c: CodeSidebarChoice, key: string): CodeSidebarChoice {
  return { ...c, closed: without(c.closed, key), opened: c.opened.includes(key) ? c.opened : withKey(c.opened, key) };
}

/** A terminal of this app runs in a closed folder: Close folder ended every terminal there, so it started after the close
 *  and the folder is open again (code-sidebar D7). The same object when no closed key has one. */
export function reopenLive(c: CodeSidebarChoice, live: ReadonlySet<string>): CodeSidebarChoice {
  const closed = c.closed.filter((k) => !live.has(k));
  return closed.length === c.closed.length ? c : { ...c, closed };
}

/** Drops entries hidden longer ago than the window: their session is out of the sidebar's window unless it moved, which
 *  brings it back anyway (code-sidebar D6). The same object when none is that old. */
export function pruneHidden(c: CodeSidebarChoice, now: Date, windowDays = PAST_WINDOW_DAYS): CodeSidebarChoice {
  const floor = now.getTime() - windowDays * DAY_MS;
  const hidden = c.hidden.filter((h) => stamp(h.at) >= floor);
  return hidden.length === c.hidden.length ? c : { ...c, hidden };
}

/** Whether a session is hidden: hidden, and it has not moved since (`lastAt` null counts as not moved). */
export function isHidden(c: CodeSidebarChoice, key: string, lastAt: string | null): boolean {
  const h = c.hidden.find((x) => x.key === key);
  if (!h) return false;
  const moved = lastAt ? stamp(lastAt) : NaN;
  return Number.isNaN(moved) || moved <= stamp(h.at);
}
