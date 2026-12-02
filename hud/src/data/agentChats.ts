// agentChats.ts — every chat's tail, read once per change and shared (spec 2026-11-29-agents-chat §4.7, D17): the rail's
// Agents badge counts the open cards in each tail whichever tab is shown, and the Agents tab draws the list and the chat
// from the same rows. WorkbenchView owns the one store and reads it when a chat file changes; the tab only listens, so a
// row a turn streams is read once, and a hidden tab reads nothing. A chat is read backwards for its last rows the first
// time (tailThread), then from where that read stopped with a CacheTail, so a new row costs the bytes it adds; a file
// that shrank (rewritten) is read backwards again. A group's chat (persona/groups/<id>/, spec §4.6) is read the same way and
// kept under its list key, `group:<id>` (views/agents/List.ts groupKey). Pure over an injected HostFs.
import * as path from "path";
import type { HostFs } from "../host";
import { CacheTail } from "./codeChat";
import { AGENTS_DIR, AGENT_ID_RE, CHAT_WINDOW, EARLIER_CARDS_MAX, GROUPS_DIR, GROUP_ID_RE, THREAD_FILE, ThreadRow, rowFrom, scanOpenCards, tailThread, threadPath, waitable } from "./agentThreads";

/** A group chat's key in the store (and in the list): `group:<id>`. An agent's key is its id, which never holds a colon. */
const GROUP_PREFIX = "group:";
const isGroup = (key: string): boolean => key.startsWith(GROUP_PREFIX);

/** What a vault event on `p` asks of the chats: every chat (the agents or groups folder itself), one chat's (its folder or
 *  its thread file: an agent's by id, a group's as `group:<id>`), or nothing (any other file in a chat's folder, such as a
 *  group's GROUP.md, or outside them). */
export function threadOf(p: string): "all" | { id: string } | null {
  for (const [dir, re, key] of [[AGENTS_DIR, AGENT_ID_RE, ""], [GROUPS_DIR, GROUP_ID_RE, GROUP_PREFIX]] as const) {
    if (p === dir || p === `${dir}/`) return "all";
    if (!p.startsWith(`${dir}/`)) continue;
    const rest = p.slice(dir.length + 1).split("/");
    const id = rest[0];
    if (!re.test(id)) return null;
    if (rest.length === 1 || (rest.length === 2 && rest[1] === THREAD_FILE)) return { id: `${key}${id}` };
    return null;
  }
  return null;
}

/** A chat's thread file, vault-relative, by its key. */
const fileOf = (key: string): string => (isGroup(key) ? threadPath(key.slice(GROUP_PREFIX.length), { group: true }) : threadPath(key));
/** A chat's folder, vault-relative, by its key. */
const folderOf = (key: string): string => (isGroup(key) ? `${GROUPS_DIR}/${key.slice(GROUP_PREFIX.length)}` : `${AGENTS_DIR}/${key}`);

/** `waiting`: the cards of the whole thread that no decision row answers, newest 50 at most, oldest first (T5): the window
 *  is 200 rows, and a card outside it still waits for the user. Kept as rows are added; read again with the tail. */
interface Tail { rows: ThreadRow[]; more: boolean; keep: number; tail: CacheTail; waiting: ThreadRow[] }

export class ChatTails {
  private tails = new Map<string, Tail>();
  private listeners = new Set<() => void>();
  private root: string | null = null;

  constructor(private readonly hfs: HostFs, private readonly vaultRoot: () => string, private readonly window = CHAT_WINDOW) {}

  /**
   * Reads what changed and tells every listener once: with `paths` (vault-relative, from vault events), only the chats
   * they name; with none, every chat folder (new ones read, gone ones dropped). A chat already read costs one stat when
   * nothing was added.
   */
  read(paths?: readonly string[] | null): void {
    const root = this.vaultRoot();
    if (root !== this.root) { this.root = root; this.tails.clear(); paths = null; }
    const ids = paths ? this.named(paths) : "all";
    if (ids === "all") {
      const now = new Set(this.folders(root));
      for (const id of [...this.tails.keys()]) if (!now.has(id)) this.tails.delete(id);
      for (const id of now) this.update(root, id);
    } else {
      for (const id of ids) this.update(root, id);
    }
    this.tell();
  }

  /** A chat's rows as last read, oldest first (at most its window), by its key (`group:<id>` for a group's). */
  rows(id: string): readonly ThreadRow[] { return this.tails.get(id)?.rows ?? []; }
  /** Whether rows came before the ones kept ("older"). */
  more(id: string): boolean { return this.tails.get(id)?.more ?? false; }
  /** The cards from before a chat's window that no decision answers yet, oldest first (T5): drawn above the window. */
  earlier(id: string): readonly ThreadRow[] {
    const t = this.tails.get(id);
    if (!t || !t.waiting.length) return [];
    const inWindow = new Set(t.rows.map((r) => r.id));
    return t.waiting.filter((c) => !inWindow.has(c.id));
  }
  /** Every agent's chat rows by agent id, in id order (no group's), the cards waiting from before the window first: what
   *  openCards counts. */
  all(): ReadonlyMap<string, readonly ThreadRow[]> { return this.sorted((k) => !isGroup(k), (k) => k); }
  /** Every group's chat rows by group id, in id order, as all() has them. */
  groups(): ReadonlyMap<string, readonly ThreadRow[]> { return this.sorted(isGroup, (k) => k.slice(GROUP_PREFIX.length)); }
  /** Every chat's rows, agents' and groups' (the rail's badge counts the cards open in each, D17), as all() has them. */
  every(): Iterable<readonly ThreadRow[]> { return [...this.tails.keys()].map((k) => this.counted(k)); }

  private counted(key: string): readonly ThreadRow[] {
    const e = this.earlier(key);
    return e.length ? [...e, ...this.rows(key)] : this.rows(key);
  }

  private sorted(take: (key: string) => boolean, id: (key: string) => string): ReadonlyMap<string, readonly ThreadRow[]> {
    return new Map([...this.tails.keys()].filter(take).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((k) => [id(k), this.counted(k)]));
  }

  /** Older: keeps `by` more of a chat's rows, read backwards again, and tells the listeners. */
  older(id: string, by = this.window): void {
    const t = this.tails.get(id);
    if (!t || !t.more || !this.root) return;
    this.tails.set(id, this.load(this.root, id, t.keep + Math.max(1, by), t.waiting));
    this.tell();
  }

  /** Reads further back in a chat until a row `match` names is in (a handoff opened at its ref), or nothing is left;
   *  true when it is in. Tells the listeners when it read. */
  reveal(id: string, match: (r: ThreadRow) => boolean): boolean {
    let t = this.tails.get(id);
    if (!t || !this.root) return false;
    let grew = false;
    while (!t.rows.some(match) && t.more) {
      t = this.load(this.root, id, t.keep * 2, t.waiting);
      this.tails.set(id, t);
      grew = true;
    }
    if (grew) this.tell();
    return t.rows.some(match);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private tell(): void { for (const fn of [...this.listeners]) fn(); }

  /** The agent ids a batch of vault paths names, or "all". */
  private named(paths: readonly string[]): string[] | "all" {
    const out = new Set<string>();
    for (const p of paths) {
      const t = threadOf(p);
      if (t === "all") return "all";
      if (t) out.add(t.id);
    }
    return [...out];
  }

  /** Every chat folder's key: each agent's id, and `group:<id>` for each group's. */
  private folders(root: string): string[] {
    const list = (dir: string, re: RegExp, key: string): string[] => {
      try {
        return this.hfs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter((e) => e.isDirectory() && re.test(e.name)).map((e) => `${key}${e.name}`);
      } catch { return []; }
    };
    return [...list(AGENTS_DIR, AGENT_ID_RE, ""), ...list(GROUPS_DIR, GROUP_ID_RE, GROUP_PREFIX)];
  }

  private folderThere(root: string, id: string): boolean {
    try { return this.hfs.statSync(path.join(root, folderOf(id))).isDirectory(); } catch { return false; }
  }

  /** New rows of a chat already read, or its tail when it is new or its file shrank; a folder with no chat file yet reads
   *  empty, and one that is gone leaves. */
  private update(root: string, id: string): void {
    let there = true;
    try { this.hfs.statSync(path.join(root, fileOf(id))); } catch { there = false; }
    if (!there) {
      if (this.folderThere(root, id)) this.tails.set(id, this.load(root, id, this.tails.get(id)?.keep ?? this.window));
      else this.tails.delete(id);
      return;
    }
    const t = this.tails.get(id);
    if (!t) { this.tails.set(id, this.load(root, id, this.window)); return; }
    let added: unknown[];
    try { added = t.tail.read(); } catch { return; }
    if (t.tail.truncated) { this.tails.set(id, this.load(root, id, t.keep)); return; }
    if (!added.length) return;
    for (const e of added) {
      const r = rowFrom(e);
      if (!r) continue;
      t.rows.push(r);
      if (r.kind === "decision" && r.card) t.waiting = t.waiting.filter((c) => c.card !== r.card);
      else if (waitable(r, Date.now()) && !t.waiting.some((c) => c.id === r.id)) t.waiting.push(r);
    }
    if (t.waiting.length > EARLIER_CARDS_MAX) t.waiting = t.waiting.slice(-EARLIER_CARDS_MAX);
    if (t.rows.length > t.keep) { t.rows = t.rows.slice(-t.keep); t.more = true; }
  }

  /** A chat's last `keep` rows, read backwards, and a CacheTail from just past its last complete line. */
  private load(root: string, id: string, keep: number, reuse?: ThreadRow[]): Tail {
    const file = path.join(root, fileOf(id));
    let tail = { rows: [] as ThreadRow[], more: false, end: 0 };
    try { tail = tailThread(this.hfs, file, keep, { complete: true }); } catch { /* unreadable now: empty until it reads */ }
    // A chat longer than its window can hold a card outside it: the whole thread is scanned for those, once (a deeper read of
    // the same chat has them already).
    let waiting = reuse;
    if (!waiting) { try { waiting = scanOpenCards(this.hfs, file, { end: tail.end }); } catch { waiting = []; } }
    return { rows: tail.rows, more: tail.more, keep, tail: new CacheTail(this.hfs, file, tail.end), waiting };
  }
}
