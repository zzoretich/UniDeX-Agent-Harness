// agentThreads.ts — the Agents tab's read side (spec 2026-11-29-agents-chat §4.1, §4.7, D4, D5, D16, D17, D19, D30, D32).
// The runtime writes every chat (`aos agent`, brain/scripts/lib/agent-threads.js): persona/agents/<id>/thread.jsonl, one
// row per line, append-only, the Chief of Staff's under the reserved id `persona`. This module reads those rows by the
// runtime's rules (a line that does not parse is an append cut short: skipped and counted), windows a long chat, and builds
// the list: the Chief of Staff's hero card, AGENTS (its team's members and agents seated nowhere), GROUPS, every other team
// folded lead first, plugin agents read-only, each row with its colour, its status and what it needs from you. Live state
// (running, held, queued) is `aos agent list --json`'s, never the control files outside the vault. Pure over its inputs;
// only scanOpenCards and readPersona touch the filesystem.
import * as path from "path";
import { fs, utf8 } from "../host";
import type { HostFs } from "../host";
import { AgentRow, AgentHost, AgentsCache, isYours } from "./agents";
import { Team, Member, GateCard, gateCards, orderTeams } from "./teams";
import { PERSONA_IDENTITY_PATH, personaName } from "./aosConfig";
import { DONUT_COLORS } from "./donut";

export const AGENTS_DIR = "persona/agents";
export const GROUPS_DIR = "persona/groups";
export const THREAD_FILE = "thread.jsonl";
/** The Chief of Staff's id: its chat folder and its `agent:` in a TEAM.md (D21, D30). */
export const PERSONA_ID = "persona";
/** The chat shows the last rows of a thread, then "older" (the plan's global constraints). */
export const CHAT_WINDOW = 200;
/** An agent id as the runtime takes one (lib/teams.js AGENT_RE; agent-threads.js checkId refuses "." and "..", which
 *  the first character already rules out). */
export const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export const ROW_KINDS = ["user", "text", "step", "ask", "asked", "answer", "card", "decision", "routine", "team", "run"] as const;
export type RowKind = typeof ROW_KINDS[number];
export const CARD_TYPES = ["approval", "codex-blocked", "routine", "instructions", "agent", "cap"] as const;
export type CardType = typeof CARD_TYPES[number];
export const CHOICES = ["allow", "always", "deny"] as const;
export type Choice = typeof CHOICES[number];
/** `ended`: the runtime closed an approval card whose turn's host had exited, so its call could take no answer (R2). */
export const DECIDED_BY = ["user", "expired", "moved-on", "stopped", "ended"] as const;
export type DecidedBy = typeof DECIDED_BY[number];

/** One row of a chat (§4.1): `{schema: 1, id, ts, kind, from, …}` with the fields its kind carries, as the runtime writes them. */
export interface ThreadRow {
  id: string; ts: string; kind: RowKind; from: string;
  /** user, text, asked, answer, routine, team: what was said. */
  text?: string;
  /** step: a tool call summarised (drawn folded); a Codex patch names its files. */
  tool?: string; toolKind?: string; summary?: string; filePath?: string | null; files?: string[];
  /** ask: whom and what; ask, asked and answer join by `ref`; answer, routine, team and a run's end say how it ended. */
  to?: string; task?: string; ref?: string; via?: string; status?: string;
  /** card: its id and type, what it shows, its buttons and expiry; an approval's rule; a routine card's slug, name,
   *  schedule and agent; an instructions card's target; a codex-blocked card's session. */
  card?: string; type?: CardType; title?: string; body?: string; detail?: string; actions?: Choice[]; expiresAt?: string;
  rule?: string | null; target?: string; slug?: string; name?: string; schedule?: string; agent?: string;
  /** decision: the card it answers (by card id), the choice, and who made it; `note` says what did not go as asked (an
   *  Always whose rule was not kept, a routine written but not scheduled). */
  choice?: Choice; by?: DecidedBy; note?: string;
  /** run: its start or end, id, host, model and session; at its end the spend, status, error and duration. A start names
   *  the row id of the input it runs (`input`: a user or asked row), which says what started the turn. */
  phase?: "start" | "end"; run?: string | null; host?: string; model?: string; session?: string | null; input?: string;
  usd?: number | null; error?: string | null; ms?: number | null;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const among = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);
const TEXT_FIELDS = ["text", "tool", "toolKind", "summary", "to", "task", "ref", "via", "status", "title", "body", "detail", "expiresAt", "target", "slug", "name", "schedule", "agent", "host", "model", "note", "input"] as const;
const NULLABLE_TEXT = ["filePath", "rule", "run", "session", "error"] as const;
const NUMBERS = ["usd", "ms"] as const;

/** A row from one parsed line: null for anything that is not a row of a known kind (a newer runtime's, a hand edit). */
export function rowFrom(v: unknown): ThreadRow | null {
  const o = obj(v);
  if (!o || !among(ROW_KINDS, o.kind)) return null;
  const r: ThreadRow = { id: str(o.id) ?? "", ts: str(o.ts) ?? "", kind: o.kind, from: str(o.from) ?? "" };
  const w = r as unknown as Record<string, unknown>;
  for (const k of TEXT_FIELDS) if (typeof o[k] === "string") w[k] = o[k];
  for (const k of NULLABLE_TEXT) if (typeof o[k] === "string" || o[k] === null) w[k] = o[k];
  for (const k of NUMBERS) if ((typeof o[k] === "number" && Number.isFinite(o[k])) || o[k] === null) w[k] = o[k];
  if (Array.isArray(o.files)) r.files = o.files.map((f) => str(obj(f)?.path) ?? str(f)).filter((f): f is string => !!f);
  if (r.kind === "card") {
    r.card = str(o.card) ?? str(o.id);
    if (among(CARD_TYPES, o.type)) r.type = o.type;
    if (Array.isArray(o.actions)) r.actions = o.actions.filter((a): a is Choice => among(CHOICES, a));
  } else if (r.kind === "decision") {
    r.card = str(o.card);
    if (among(CHOICES, o.choice)) r.choice = o.choice;
    if (among(DECIDED_BY, o.by)) r.by = o.by;
  } else if (r.kind === "run" && (o.phase === "start" || o.phase === "end")) r.phase = o.phase;
  return r;
}

export interface ParsedThread {
  rows: ThreadRow[];
  /** Lines that did not parse: an append cut short, the last line most often (Review focus 3). */
  torn: number;
  /** Lines that parsed but are no row this module knows. */
  skipped: number;
}

/** A thread's text as rows, in file order. */
export function parseThread(text: string | null): ParsedThread {
  const out: ParsedThread = { rows: [], torn: 0, skipped: 0 };
  if (!text) return out;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let v: unknown;
    try { v = JSON.parse(line); } catch { out.torn++; continue; }
    const r = rowFrom(v);
    if (r) out.rows.push(r); else out.skipped++;
  }
  return out;
}

/** persona/agents/<id>/thread.jsonl (persona/groups/<id>/ for a group), vault-relative. Throws on a bad id. */
export function threadPath(id: string, o: { group?: boolean } = {}): string {
  if (!AGENT_ID_RE.test(id)) throw new Error(`bad agent id: ${id}`);
  return `${o.group ? GROUPS_DIR : AGENTS_DIR}/${id}/${THREAD_FILE}`;
}

const BLOCK = 64 * 1024;
const NL = 0x0a;
const EMPTY = (): ParsedThread => ({ rows: [], torn: 0, skipped: 0 });

/** A thread's last rows, and where that read stopped: `end` is the byte offset just past its last complete line (where a
 *  CacheTail picks up what is appended next), `more` that rows came before the ones kept. */
export interface ThreadTail extends ParsedThread { end: number; more: boolean }

/**
 * The last `last` rows of the thread file at `file`, read backwards from its end in blocks (the tail of a 50,000-row
 * chat), through `hfs`. With `complete`, a last line with no newline yet (an append in flight, which the runtime ends
 * with one) is left for the next read rather than parsed; without it, it is parsed and counted torn when it does not
 * parse, as readThread always did. A missing file is an empty tail at 0; a read that fails throws.
 */
export function tailThread(hfs: HostFs, file: string, last: number, o: { complete?: boolean } = {}): ThreadTail {
  let size: number;
  try { size = hfs.statSync(file).size; } catch { return { ...EMPTY(), end: 0, more: false }; }
  const want = Math.max(1, Math.floor(last));
  let pos = size;
  const chunks: Uint8Array[] = [];
  let newlines = 0;
  while (pos > 0 && newlines <= want) {
    const len = Math.min(BLOCK, pos);
    pos -= len;
    const b = hfs.readBytesSync(file, pos, len);
    for (let i = 0; i < b.length; i++) if (b[i] === NL) newlines++;
    chunks.unshift(b);
  }
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  // Read from inside the file: its first piece is the end of a line, cut on the byte before any character is decoded.
  const start = pos > 0 ? bytes.indexOf(NL) + 1 : 0;
  const stop = bytes.lastIndexOf(NL) + 1;
  const p = parseThread(utf8(bytes.subarray(start, o.complete ? Math.max(start, stop) : bytes.length)));
  return { ...p, rows: p.rows.slice(-want), end: pos + Math.max(start, stop), more: pos > 0 || p.rows.length > want };
}

/** Whether a vault event on `p` can change a chat: persona/agents/ or persona/groups/, or anything under either. */
export function touchesThreads(p: string): boolean {
  return p === AGENTS_DIR || p === GROUPS_DIR || p.startsWith(`${AGENTS_DIR}/`) || p.startsWith(`${GROUPS_DIR}/`);
}

/** At most this many open cards from before the chat's window are kept (scanOpenCards). */
export const EARLIER_CARDS_MAX = 50;
const CARD_OR_DECISION = /"kind"\s*:\s*"(?:card|decision)"/;

/** A card row that can still wait for the user (openCards' tests that need no other row): not a cap card, one with a type
 *  or buttons, and not past its expiry. */
export const waitable = (r: ThreadRow, now: number): boolean => {
  if (r.kind !== "card" || !r.card || r.type === "cap") return false;
  if (!r.type && !r.actions?.length) return false;
  const exp = r.expiresAt ? Date.parse(r.expiresAt) : NaN;
  return !(Number.isFinite(exp) && exp <= now);
};

/**
 * The cards of a whole thread that no decision row answers (T5): the thread file read backwards in blocks to its first byte
 * (or, with `end`, from that offset: the byte a tail read stopped at), and only card and decision lines parsed. It goes
 * newest first and stops at `max` open cards; they are returned oldest first. A card past its expiry or a cap card is not one.
 * `end` is where a tail read stopped, just past a newline, so no append in flight is read. A missing file is none.
 */
export function scanOpenCards(hfs: HostFs, file: string, o: { end?: number; now?: number; max?: number } = {}): ThreadRow[] {
  const now = o.now ?? Date.now();
  const max = Math.max(1, Math.floor(o.max ?? EARLIER_CARDS_MAX));
  let size: number;
  try { size = hfs.statSync(file).size; } catch { return []; }
  let pos = o.end !== undefined ? Math.min(size, o.end) : size;
  const decided = new Set<string>();
  const open: ThreadRow[] = [];
  let rest = new Uint8Array(0);
  const line = (b: Uint8Array): boolean => {
    if (!b.length) return true;
    const t = utf8(b);
    if (!CARD_OR_DECISION.test(t)) return true;
    let v: unknown;
    try { v = JSON.parse(t); } catch { return true; }
    const r = rowFrom(v);
    if (!r) return true;
    if (r.kind === "decision") { if (r.card) decided.add(r.card); return true; }
    if (r.kind === "card" && r.card && !decided.has(r.card) && waitable(r, now)) { open.push(r); if (open.length >= max) return false; }
    return true;
  };
  while (pos > 0) {
    const len = Math.min(BLOCK, pos);
    pos -= len;
    const b = hfs.readBytesSync(file, pos, len);
    // What the later block cut off the front of a line joins this block's end, which that line completes.
    const buf = new Uint8Array(b.length + rest.length);
    buf.set(b, 0); buf.set(rest, b.length);
    let end = buf.length;
    for (;;) {
      const nl = end > 0 ? buf.lastIndexOf(NL, end - 1) : -1;
      if (nl < 0) break;
      if (!line(buf.subarray(nl + 1, end))) return open.reverse();
      end = nl;
    }
    rest = buf.slice(0, end);
  }
  if (rest.length) line(rest);
  return open.reverse();
}

/** Each answered card's decision row, by card id. */
export function decisions(rows: readonly ThreadRow[]): Map<string, ThreadRow> {
  const out = new Map<string, ThreadRow>();
  for (const r of rows) if (r.kind === "decision" && r.card && !out.has(r.card)) out.set(r.card, r);
  return out;
}

/** The cards that wait for the user, oldest first (D17). A card is open until its decision row (paired by card id) or
 *  its expiry (D28); a codex-blocked card (Continue in Code, D12) until the next turn or message; a cap card never (it
 *  says why a turn could not run, and statusOf reads it as an error). */
export function openCards(rows: readonly ThreadRow[], now = Date.now()): ThreadRow[] {
  const decided = decisions(rows);
  let lastTurn = -1;
  rows.forEach((r, i) => { if (r.kind === "user" || (r.kind === "run" && r.phase === "start")) lastTurn = i; });
  return rows.filter((r, i) => {
    if (r.kind !== "card" || !r.card || decided.has(r.card) || r.type === "cap") return false;
    if (r.type === "codex-blocked") return i > lastTurn;
    if (!r.type && !r.actions?.length) return false;
    const exp = r.expiresAt ? Date.parse(r.expiresAt) : NaN;
    return !(Number.isFinite(exp) && exp <= now);
  });
}

export type AgentStatus = "working" | "needs" | "idle" | "error";

/** A run's end the user should hear about: failed, or killed by anything but the user's stop (a reaped worker's). */
const failedRun = (r: ThreadRow): boolean => r.status === "failed" || (r.status === "killed" && !/^stopped\b/.test(r.error ?? ""));

/**
 * An agent's ring (D5): `needs` with a card open (or a gate shown in its chat), else `working` while `running` (from
 * `aos agent list --json`, which judges the lock by its process: a run row with no end never reads as working on its own,
 * Review focus 1), else `error` when its last turn failed or could not start (a cap card no turn or message has followed),
 * else `idle`.
 */
export function statusOf(tail: readonly ThreadRow[], running: boolean, cards: number): AgentStatus {
  if (cards > 0) return "needs";
  if (running) return "working";
  for (let i = tail.length - 1; i >= 0; i--) {
    const r = tail[i];
    if (r.kind === "run") return r.phase === "end" && failedRun(r) ? "error" : "idle";
    if (r.kind === "card" && r.type === "cap") return "error";
    if (r.kind === "user" || r.kind === "asked") return "idle";
  }
  return "idle";
}

// ── aos agent list --json ──

/** One agent's live state (lib/agent-run.js listThreads): its turn running, its session held in Code (D29), inputs
 *  queued (all of them, and by the session each runs in: `direct`, `group:<g>`; `queuedDirect` its own chat's, the total
 *  on a runtime that does not split them), whether a worker is starting and whether its queue is stalled (inputs waiting
 *  with no live or starting worker: nothing runs them until a message or Stop, final review F9; null from a runtime that
 *  does not say), its working folders, its session's host, its last row, and its last 7 days of turns from runs.jsonl
 *  (weekSpend: their usd summed and their count), which no turn can write. */
export interface AgentLive {
  id: string; running: boolean; run: string | null; held: boolean; queued: number; queuedBy: Record<string, number>; queuedDirect: number; workdirs: string[];
  starting: boolean | null; stalled: boolean | null;
  sessionHost: AgentHost | null; last: { id: string; kind: string; ts: string } | null;
  weekUsd: number; weekRuns: number;
}

/** What the tab says when `aos agent list --json` answers in a schema newer than this app reads (T2): parseLive and
 *  parseGroups read it as no live state, which would show every agent idle. */
export const RUNTIME_NEWER_NOTE = "This vault's runtime is newer than the app. Update the app to see who is working.";

/** The note an answer of `aos agent list --json` calls for: its schema is a newer one than 1, or null. */
export function liveAnswerNote(raw: unknown): string | null {
  const o = obj(raw);
  return o && typeof o.schema === "number" && o.schema > 1 ? RUNTIME_NEWER_NOTE : null;
}

/** `aos agent list --json` by agent id; anything else is no live state. */
export function parseLive(raw: unknown): Map<string, AgentLive> {
  const out = new Map<string, AgentLive>();
  const o = obj(raw);
  if (!o || o.schema !== 1 || !Array.isArray(o.agents)) return out;
  for (const v of o.agents) {
    const a = obj(v);
    const id = a && str(a.id);
    if (!a || !id || !AGENT_ID_RE.test(id)) continue;
    const last = obj(a.last);
    const count = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0);
    const by = obj(a.queuedBy);
    const queuedBy: Record<string, number> = {};
    for (const [k, v] of Object.entries(by ?? {})) if (count(v)) queuedBy[k] = count(v);
    const queued = count(a.queued);
    out.set(id, {
      id, running: a.running === true, run: str(a.run) ?? null, held: a.held === true,
      queued, queuedBy, queuedDirect: by ? queuedBy.direct ?? 0 : queued,
      starting: typeof a.starting === "boolean" ? a.starting : null, stalled: typeof a.stalled === "boolean" ? a.stalled : null,
      workdirs: Array.isArray(a.workdirs) ? a.workdirs.filter((w): w is string => typeof w === "string") : [],
      sessionHost: a.sessionHost === "claude" || a.sessionHost === "codex" ? a.sessionHost : null,
      last: last ? { id: str(last.id) ?? "", kind: str(last.kind) ?? "", ts: str(last.ts) ?? "" } : null,
      weekUsd: typeof a.weekUsd === "number" && Number.isFinite(a.weekUsd) && a.weekUsd >= 0 ? a.weekUsd : 0,
      weekRuns: typeof a.weekRuns === "number" && Number.isInteger(a.weekRuns) && a.weekRuns > 0 ? a.weekRuns : 0,
    });
  }
  return out;
}

/** One group's live state (lib/agent-groups.js listGroups, spec §4.6, G8): its name and members as GROUP.md has them (the
 *  lead, the Chief of Staff, is implicit), its last row, the lead and members whose live turn serves it now (their lock's
 *  input names this group), and why its GROUP.md would not parse. */
export interface GroupLive {
  id: string; name: string; members: string[]; last: { id: string; kind: string; ts: string } | null; running: string[];
  /** Its inputs waiting in its lead's and members' queues. */
  queued: number;
  /** The lead and members whose inputs for it wait with no live or starting worker (final review F9; none from a runtime
   *  that does not say): nothing runs them until a message or Stop. */
  stalledOn: string[];
  error: string | null;
}

/** A group id as `aos agent group new` takes one (lib/agent-groups.js checkGroupId; the agent-chat surface's GROUP). */
export const GROUP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** `aos agent list --json`'s groups by id, in its order; an older runtime's answer (no groups) or anything else is none. */
export function parseGroups(raw: unknown): Map<string, GroupLive> {
  const out = new Map<string, GroupLive>();
  const o = obj(raw);
  if (!o || o.schema !== 1 || !Array.isArray(o.groups)) return out;
  const ids = (v: unknown, lead: boolean): string[] => {
    const list: string[] = [];
    for (const x of Array.isArray(v) ? v : []) if (typeof x === "string" && AGENT_ID_RE.test(x) && (lead || x !== PERSONA_ID) && !list.includes(x)) list.push(x);
    return list;
  };
  for (const v of o.groups) {
    const g = obj(v);
    const id = g && str(g.id);
    if (!g || !id || !GROUP_ID_RE.test(id)) continue;
    const last = obj(g.last);
    out.set(id, {
      id, name: str(g.name)?.trim() || id, members: ids(g.members, false),
      last: last ? { id: str(last.id) ?? "", kind: str(last.kind) ?? "", ts: str(last.ts) ?? "" } : null,
      running: ids(g.running, true), queued: typeof g.queued === "number" && Number.isInteger(g.queued) && g.queued > 0 ? g.queued : 0,
      stalledOn: ids(g.stalledOn, true), error: str(g.error) ?? null,
    });
  }
  return out;
}

// ── the Chief of Staff ──

/** Whether the Chief of Staff is set up (persona/IDENTITY.md), off (persona/DISABLED), its name (IDENTITY's H1) and what
 *  it does (identityLead: the hero card's one line, D4). */
export interface PersonaState { setUp: boolean; disabled: boolean; name: string | null; about: string | null }

export function readPersona(vaultRoot: string): PersonaState {
  const name = personaName(vaultRoot);
  let text: string | null = null;
  try { text = fs.readFileSync(path.join(vaultRoot, PERSONA_IDENTITY_PATH), "utf8"); } catch { /* not set up */ }
  return {
    setUp: fs.existsSync(path.join(vaultRoot, PERSONA_IDENTITY_PATH)), disabled: fs.existsSync(path.join(vaultRoot, "persona", "DISABLED")),
    name, about: identityLead(text, name),
  };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What the Chief of Staff does, as its hero card says it (D4): the lead of its description, which for the Chief of Staff
 * is IDENTITY.md's first paragraph under the H1. Its first sentence, its lines joined and Markdown emphasis dropped, on
 * one line; aos init's template speaks to the agent ("You are <name>, the persistent chief of staff…"), so that address
 * is dropped and the rest read as what it is. null when there is no file, no H1 or no paragraph under it.
 */
export function identityLead(text: string | null, name: string | null): string | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  const h1 = lines.findIndex((l) => /^#[ \t]+\S/.test(l));
  if (h1 < 0) return null;
  const para: string[] = [];
  for (const l of lines.slice(h1 + 1)) {
    if (!l.trim()) { if (para.length) break; continue; }
    if (/^#/.test(l)) break;
    para.push(l.trim());
  }
  let t = para.join(" ").replace(/\*\*|__|`/g, "").replace(/\*([^*\s][^*]*)\*/g, "$1").replace(/\s+/g, " ").trim();
  t = /^(.*?[.!?])(?=\s|$)/.exec(t)?.[1] ?? t;
  if (name) t = t.replace(new RegExp(`^you are ${escapeRe(name)}\\s*[,:\u2014\u2013-]\\s*`, "i"), "");
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return t ? oneLine(t) : null;
}

/** Off, or never set up: the runtime's personaOff (lib/agent-run.js), D19. */
export function personaOff(p: PersonaState): boolean { return !p.setUp || p.disabled; }

/** The Chief of Staff's team (D30), as lib/teams.js chiefTeam picks it: the first top-level team, by id, whose lead
 *  member's agent is `persona`. Top-level: no parent, its own, or one that is no team. A team that could not be read is
 *  never it. */
export function chiefTeamOf(teams: readonly Team[]): Team | null {
  const ids = new Set(teams.map((t) => t.id));
  for (const t of [...teams].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (t.error) continue;
    const top = !t.parent || t.parent === t.id || !ids.has(t.parent);
    if (top && t.members.find((m) => m.id === t.lead)?.agent === PERSONA_ID) return t;
  }
  return null;
}

// ── names and colours ──

/** A New agent's description: its name, then this (lib/agent-manage.js newAgent; its file's `name` must be the id). */
const NEW_AGENT_DESC = /^(.{1,60}), an agent you chat with\b/;

/** What the tab calls an agent: a New agent's name leads its description, any other agent goes by its name. */
export function displayName(a: AgentRow): string {
  const m = NEW_AGENT_DESC.exec(a.description);
  return m ? m[1].trim() : a.name;
}

/** The avatar accents (styles.css --udx-chart-1…6, the categorical tokens; the seventh is the charts' grey "other"). */
export const ACCENTS: readonly string[] = DONUT_COLORS.slice(0, 6);
/** The Chief of Staff's avatar: ink, with a star (D5). */
export const INK = "var(--udx-inv)";
/** The `color` names agent files use (Claude Code's eight, and a few kin), by accent. */
const NAMED = new Map<string, number>([
  ["blue", 0], ["purple", 1], ["violet", 1], ["magenta", 1], ["indigo", 1], ["green", 2], ["yellow", 3], ["orange", 3], ["amber", 3],
  ["pink", 4], ["red", 4], ["rose", 4], ["cyan", 5], ["teal", 5],
]);

/** An agent's colour wherever it appears (D5): the agent file's `color` as its accent, else a stable pick by id (FNV-1a
 *  over the id) from the same accents; the Chief of Staff is always ink. A CSS value: `var(--udx-…)`. */
export function colourOf(a: { id: string; color?: string | null }): string {
  if (a.id === PERSONA_ID) return INK;
  const named = a.color ? NAMED.get(a.color.toLowerCase()) : undefined;
  if (named !== undefined) return ACCENTS[named];
  let h = 0x811c9dc5;
  for (let i = 0; i < a.id.length; i++) { h ^= a.id.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return ACCENTS[h % ACCENTS.length];
}

// ── the list (D4) ──

/** One row of the list: an agent, a group, a team seat or a plugin agent. */
export interface ListRow {
  id: string;
  name: string;
  /** What it does: its description (empty for a New agent, whose description is only its name); the Chief of Staff's is
   *  the lead of IDENTITY.md (identityLead). */
  about: string;
  colour: string;
  status: AgentStatus;
  /** Needs you · <what> (D17): the oldest open card's title, or the oldest pending gate shown in its chat; null when
   *  nothing waits. `since` is when that began: the Needs you chip lists the oldest first. */
  needs: string | null;
  since: string | null;
  /** Its last line (whitespace collapsed), that row's kind and time. */
  last: string | null; lastKind: RowKind | null; lastTs: string | null;
  /** Open cards in its thread, and pending team gates drawn in its chat (D16; D32 with the Chief of Staff off). */
  cards: number; gates: number;
  /** Where its next turn runs, as far as the list knows: its session's host, else its agent file's. */
  host: AgentHost | null;
  /** Its session is open in Code (D29); inputs waiting; and whether they wait with no worker to run them (final review
   *  F9: a queue behind a worker that died never reads Working). */
  held: boolean; queued: number; stalled: boolean;
  /** A plugin agent or a config.toml role: listed, no chat (D4). */
  readOnly: boolean;
  /** A thread whose agent is gone (no agents.json row): dim, its thread readable, the composer off (Review focus 5). */
  noAgent: boolean;
  /** Its team's lead (a team's rows). */
  lead: boolean;
  /** A group's faces (D5): the Chief of Staff, its lead, first, then its members in GROUP.md order. */
  faces?: Face[];
  /** A group whose GROUP.md would not parse: why (H1, a dim row). */
  broken?: string | null;
}

/** An agent as a group shows it: its id, its name and its colour. */
export interface Face { id: string; name: string; colour: string }

/** The Chief of Staff's hero card (D4, D19): off when persona/DISABLED or never set up; `team` is its team (D30). */
export interface HeroModel extends ListRow { off: boolean; setUp: boolean; team: string | null }

/** A team other than the Chief of Staff's, folded under its name: its lead's row first, then its seats in TEAM.md order.
 *  A team that could not be read has no rows (the view says why from `team.error`). */
export interface TeamGroup { team: Team; depth: number; rows: ListRow[] }

export interface ListModel { hero: HeroModel; agents: ListRow[]; groups: ListRow[]; teams: TeamGroup[]; plugins: ListRow[] }

/** A group chat (spec §4.6): persona/groups/<id>/, its name and members, its rows, who runs in it now, and why its
 *  GROUP.md would not parse. */
export interface GroupInput {
  id: string; name: string; members?: readonly string[]; rows: readonly ThreadRow[]; running?: readonly string[]; queued?: number; stalledOn?: readonly string[]; error?: string | null;
}

/** The list's groups (listModel's `groups`): `aos agent list --json`'s, in its order, each with its chat's rows by group id. */
export function groupInputs(groups: ReadonlyMap<string, GroupLive>, threads: ReadonlyMap<string, readonly ThreadRow[]>): GroupInput[] {
  return [...groups.values()].map((g) => ({ id: g.id, name: g.name, members: g.members, rows: threads.get(g.id) ?? [], running: g.running, queued: g.queued, stalledOn: g.stalledOn, error: g.error }));
}

export interface ListInput {
  agents: AgentsCache;
  teams: Team[];
  /** Each chat's rows by agent id (its tail is enough: open cards and the last line are near the end). */
  threads: ReadonlyMap<string, readonly ThreadRow[]>;
  /** `aos agent list --json` (parseLive); null before its first answer. */
  live: ReadonlyMap<string, AgentLive> | null;
  persona: PersonaState;
  groups?: readonly GroupInput[];
  now?: number;
}

const LINE_MAX = 200;
const oneLine = (s: string): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > LINE_MAX ? `${t.slice(0, LINE_MAX - 1).trimEnd()}…` : t;
};

/** The last row that says something: a message, an answer, a routine's or team's note, a handoff's task, a card's title.
 *  `speaker`, for a group's row (H1): who said it, leading the line ("assistant: …"). */
function lastLine(tail: readonly ThreadRow[], speaker?: (r: ThreadRow) => string): { text: string; kind: RowKind; ts: string } | null {
  for (let i = tail.length - 1; i >= 0; i--) {
    const r = tail[i];
    const t = r.kind === "ask" ? r.task : r.kind === "card" ? r.title : r.kind === "step" || r.kind === "run" || r.kind === "decision" ? undefined : r.text;
    if (t && t.trim()) return { text: oneLine(speaker ? `${speaker(r)}: ${t}` : t), kind: r.kind, ts: r.ts };
  }
  return null;
}

const CARD_WHAT: Record<CardType, string> = {
  approval: "an approval", "codex-blocked": "Continue in Code", routine: "a new routine", instructions: "its instructions", agent: "a new agent", cap: "a stopped turn",
};

interface Gates { n: number; since: string | null; what: string }

/** The chat a pending team gate is drawn in (D16): the Chief of Staff's, or with it off its team's lead agent's (D32); a
 *  team the Chief of Staff leads keeps it on the Chief of Staff. */
export function gateHome(g: GateCard, off: boolean): string {
  const lead = g.team.members.find((m) => m.id === g.team.lead)?.agent ?? null;
  return off && lead ? lead : PERSONA_ID;
}

/** The pending gates drawn in `id`'s chat, the longest-waiting first: shown there at their open time, never written to
 *  its thread (§4.7), and acted on with today's gate actions. */
export function gatesFor(teams: Team[], persona: PersonaState, id: string): GateCard[] {
  const off = personaOff(persona);
  return gateCards(teams).filter((g) => gateHome(g, off) === id);
}

/** Where each pending team gate is drawn (D16): the Chief of Staff's chat, or with it off its team's lead's (D32). */
function gateHomes(teams: Team[], off: boolean): Map<string, Gates> {
  const out = new Map<string, Gates>();
  for (const g of gateCards(teams)) { // the longest-waiting first
    const home = gateHome(g, off);
    const cur = out.get(home);
    if (cur) cur.n++;
    else out.set(home, { n: 1, since: g.since, what: `${g.team.name}: ${g.item.title || g.item.id} (${g.item.gate?.name ?? "a"} gate)` });
  }
  return out;
}

/** An agent's row. `inGroup`: its live turn serves a group (a group's `running` names it), so its own chat is not working
 *  (H6): the group's row says so instead. */
function rowOf(id: string, agent: AgentRow | null, tail: readonly ThreadRow[], live: AgentLive | null, gates: Gates | null, now: number, inGroup = false): ListRow {
  const cards = openCards(tail, now);
  const card = cards[0] ?? null;
  const cardFirst = !!card && (!gates || gates.since === null || card.ts <= gates.since);
  const last = lastLine(tail);
  // its own inputs queued with no hold: its worker is starting (a group's inputs are the group's row's, fix F1), unless
  // the runtime says nothing will run them (F9: stalled, or no worker starting); an older runtime's queue reads as starting
  const waiting = !!live && live.queuedDirect > 0 && !live.held && !live.running;
  const stalled = waiting && (live.stalled === true || live.starting === false);
  const running = !!live && !inGroup && (live.running || (waiting && !stalled));
  return {
    id, name: agent ? displayName(agent) : id, about: agent && !NEW_AGENT_DESC.test(agent.description) ? agent.description : "",
    colour: colourOf({ id, color: agent?.color }), status: statusOf(tail, running, cards.length + (gates?.n ?? 0)),
    needs: card && cardFirst ? card.title?.trim() || (card.type ? CARD_WHAT[card.type] : "a card") : gates ? gates.what : null,
    since: card && cardFirst ? card.ts || null : gates ? gates.since : null,
    last: last?.text ?? null, lastKind: last?.kind ?? null, lastTs: last?.ts ?? null,
    cards: cards.length, gates: gates?.n ?? 0,
    host: live?.sessionHost ?? agent?.origin.host ?? null, held: live?.held ?? false, queued: live?.queuedDirect ?? 0, stalled: stalled && !inGroup,
    readOnly: false, noAgent: !agent && id !== PERSONA_ID, lead: false,
  };
}

/** Who said a row of a group's chat, in words (H1, H2): You, a routine, the Chief of Staff by its name, a member by its. */
export function speakerOf(from: string, name: (id: string) => string): string {
  if (from === "user" || !from) return "You";
  if (from.startsWith("routine:")) return `Routine ${from.slice("routine:".length)}`;
  return name(from.startsWith("agent:") ? from.slice("agent:".length) : from);
}

/** A group's row (H1): its faces (the lead first), its last line as speaker: text, Working while one of them runs in it,
 *  Needs you with a card open in its thread; a GROUP.md that would not parse dim, with why. */
function groupRow(g: GroupInput, byId: ReadonlyMap<string, AgentRow>, heroName: string, now: number): ListRow {
  const name = (id: string): string => (id === PERSONA_ID ? heroName : byId.get(id) ? displayName(byId.get(id)!) : id);
  const cards = openCards(g.rows, now);
  const card = cards[0] ?? null;
  const last = lastLine(g.rows, (r) => speakerOf(r.from, name));
  const members = g.members ?? [];
  return {
    id: g.id, name: g.name, about: "", colour: INK,
    status: g.error ? "idle" : statusOf(g.rows, (g.running ?? []).length > 0, cards.length),
    needs: card ? card.title?.trim() || (card.type ? CARD_WHAT[card.type] : "a card") : null, since: card ? card.ts || null : null,
    last: last?.text ?? null, lastKind: last?.kind ?? null, lastTs: last?.ts ?? null,
    cards: cards.length, gates: 0, host: null, held: false, queued: g.queued ?? 0, stalled: (g.stalledOn ?? []).length > 0 && !(g.running ?? []).length,
    readOnly: false, noAgent: false, lead: false,
    faces: [PERSONA_ID, ...members].map((id) => ({ id, name: name(id), colour: colourOf({ id, color: byId.get(id)?.color }) })),
    broken: g.error ?? null,
  };
}

/**
 * The list (D4): the hero (the Chief of Staff, its team's pending gates in its chat, D16), AGENTS (the Chief of Staff's
 * team's members, D30, then the agents seated in no team, then any thread whose agent is gone), GROUPS, every other team
 * in tree order with its lead first, and the plugin agents and config.toml roles, read-only.
 */
export function listModel(input: ListInput): ListModel {
  const now = input.now ?? Date.now();
  const off = personaOff(input.persona);
  const yours = input.agents.agents.filter(isYours);
  const byId = new Map(yours.map((a) => [a.id, a]));
  const gates = gateHomes(input.teams, off);
  const heroName = input.persona.name ?? "Chief of Staff";
  // The agents whose live turn serves a group now: their own chats are not working (H6).
  const inGroups = new Set((input.groups ?? []).flatMap((g) => g.running ?? []));
  const of = (id: string, agent: AgentRow | null): ListRow =>
    rowOf(id, agent, input.threads.get(id) ?? [], input.live?.get(id) ?? null, gates.get(id) ?? null, now, inGroups.has(id));
  const persona = (): ListRow => ({ ...of(PERSONA_ID, null), name: heroName, about: input.persona.about ?? "" });
  /** A seat: its agent's row, or the Chief of Staff's; a seat whose agent file is gone goes by the seat's name. */
  const seat = (m: Member & { agent: string }): ListRow => {
    if (m.agent === PERSONA_ID) return persona();
    const a = byId.get(m.agent) ?? null;
    return { ...of(m.agent, a), ...(a ? {} : { name: m.name || m.agent }) };
  };
  const seated = (m: Member): m is Member & { agent: string } => !!m.agent;

  const chief = chiefTeamOf(input.teams);
  const hero: HeroModel = { ...persona(), off, setUp: input.persona.setUp, team: chief?.id ?? null };

  const inTeams = new Set(input.teams.filter((t) => !t.error).flatMap((t) => t.members.filter(seated).map((m) => m.agent)));
  const agents: ListRow[] = [];
  const shown = new Set<string>([PERSONA_ID]);
  for (const m of chief ? chief.members.filter(seated) : []) if (!shown.has(m.agent)) { shown.add(m.agent); agents.push(seat(m)); }
  for (const a of yours) if (!inTeams.has(a.id) && !shown.has(a.id)) { shown.add(a.id); agents.push(of(a.id, a)); }

  const teams: TeamGroup[] = [];
  for (const { team, depth } of orderTeams(input.teams)) {
    if (chief && team.id === chief.id) continue;
    const lead = team.members.find((m) => m.id === team.lead);
    const members = team.error ? [] : [...(lead ? [lead] : []), ...team.members.filter((m) => m !== lead)].filter(seated);
    const rows = members.map((m) => ({ ...seat(m), lead: m === lead }));
    for (const r of rows) shown.add(r.id);
    teams.push({ team, depth, rows });
  }

  const gone = [...new Set([...input.threads.keys(), ...(input.live?.keys() ?? [])])].filter((id) => !shown.has(id)).sort();
  for (const id of gone) agents.push(of(id, null));

  const groups = (input.groups ?? []).map((g) => groupRow(g, byId, heroName, now));
  const plugins = input.agents.agents.filter((a) => !isYours(a)).map((a) => ({ ...rowOf(a.id, a, [], null, null, now), readOnly: true }));
  return { hero, agents, groups, teams, plugins };
}

/** The Needs you chip (D17): every agent with an open card, or a gate drawn in its chat, the longest-waiting first; an
 *  agent shown twice (AGENTS and a team) once. */
export function needsYou(m: ListModel): ListRow[] {
  const seen = new Set<string>();
  const out: ListRow[] = [];
  const take = (r: ListRow, key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    if (r.cards + r.gates > 0) out.push(r);
  };
  for (const r of [m.hero, ...m.agents, ...m.teams.flatMap((t) => t.rows)]) take(r, r.id);
  for (const r of m.groups) take(r, `group:${r.id}`);
  const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
  return out.sort((a, b) => cmp(a.since ?? "~", b.since ?? "~") || cmp(a.id, b.id));
}
