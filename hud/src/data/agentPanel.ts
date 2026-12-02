// agentPanel.ts — what an agent's side panel reads (spec 2026-11-29-agents-chat D13, D15, D23-D26, §4.7). The folders its
// working-folder picker may offer (the runtime's own rule, lib/agent-run.js workdirRefusal over lib/write-areas.js, which
// this imports as it is), a bounded walk of the vault's folders, its agent file's tools and the connectors they name, its
// open to-dos (TODO.md lines tagged #agent/<id>, which todo_add writes), its pages (notifications from its sender slug,
// as notify_post posts them), the routines that run as it (`agent: <id>`; the Chief of Staff's duties are its own, D13),
// and its turns' ends from its thread (their spend is `aos agent list --json`'s, never the thread's). Every file is read through the HudHost; only readPanel and the
// read* helpers touch it. File text (a to-do, a title, a server's name) is data the view draws as text.
import * as path from "path";
import type { HostFs } from "../host";
import { LOCAL_DENY, fold, instructionKind, refusal } from "../../../brain/scripts/lib/write-areas";
import type { AgentHost, AgentRow } from "./agents";
import { WORKDIR_RE } from "./agentWriter";
import { AGENTS_DIR, PERSONA_ID, ThreadRow } from "./agentThreads";
import { asStringList, extractFrontmatterBlock, parseFrontmatter } from "./frontmatter";
import { Notification, NOTIFICATIONS_DIR, notificationId, parseNotification } from "./notifications";
import { Routine, RoutineRow, RoutinesState, ROUTINES_DIR, ROUTINES_STATE_PATH, buildRows, parseState, routineFromFile } from "./routines";
import { Todo, TODO_PATH, parseTodos } from "./todos";

// ── working folders (D24; Task 13 ruling 3) ──

/** What no working folder may be or sit in: the runtime's own folders (lib/agent-run.js RUNTIME_FOLDERS). */
export const WORKDIR_RUNTIME: readonly string[] = ["persona/teams", "persona/agents", "persona/groups"];
/** What no working folder may be or sit in though a duty may write there: what feeds every session (lib/agent-run.js
 *  SESSION_FEEDS, in write-areas.js LOCAL_DENY's words). */
export const WORKDIR_FEEDS: readonly string[] = ["brain/_index", "brain/memory"];
/** persona/ folders that are no agent's own folder, though write-areas.js reads persona/<name>/ as one. */
const NOT_AGENT_FOLDERS = ["agents", "groups", "teams"];

/**
 * Why a vault-relative folder may not be an agent's working folder, or null: the runtime's rule (lib/agent-run.js
 * workdirRefusal, which `aos agent set` applies). One equal to or under a runtime folder, or what feeds every session
 * (brain/_index/, brain/memory/); else what write-areas.js refuses (the vault, a dot path, the guarded persona files, the
 * executable areas, every instruction area), except an agent's own persona/<name>/.
 */
export function workdirRefusal(rel: string): string | null {
  const f = fold(rel);
  const under = (g: string) => f === g || f.startsWith(`${g}/`);
  const area = WORKDIR_RUNTIME.find(under);
  if (area) return `the runtime's (${area}/)`;
  const feed = WORKDIR_FEEDS.find(under);
  if (feed) return `it feeds every session (${feed}/: ${LOCAL_DENY.find((d) => d.label === `${feed}/`)?.why ?? "it feeds every session"})`;
  const why = refusal(rel);
  const p = f.split("/");
  const agentFolder = p.length === 2 && p[0] === "persona" && !NOT_AGENT_FOLDERS.includes(p[1]) && instructionKind(rel) === "agent";
  return why && !agentFolder ? why : null;
}

/** The folders the picker offers: those the runtime takes as a working folder and `set` can name (agentWriter
 *  WORKDIR_RE: no comma, no lead dash, tilde or space, no trailing space), less the ones it has. */
export function workdirChoices(folders: readonly string[], current: readonly string[]): string[] {
  return folders.filter((f) => WORKDIR_RE.test(f) && !current.includes(f) && !workdirRefusal(f));
}

/** Folders no walk enters: graphify's output and a package's modules. */
const SKIPPED = new Set(["graphify-out", "node_modules"]);

/** Whether the picker's walk goes into a folder: not one the runtime refuses with everything under it (its own folders,
 *  what feeds every session, a guarded or executable area); a folder that only holds a guarded path (the vault's brain/,
 *  persona/) is walked. */
export function walkable(rel: string): boolean {
  return !/^(guarded \(|the runtime's \(|it feeds every session \()/.test(workdirRefusal(rel) ?? "");
}

/** The vault's folders, vault-relative and sorted, breadth first to `depth` levels and at most `max` of them; dot-folders
 *  and SKIPPED are not entered, nor one `descend` says no to (it is still listed). A folder that cannot be read is left
 *  out. */
export function vaultFolders(hfs: HostFs, root: string, o: { depth?: number; max?: number; descend?: (rel: string) => boolean } = {}): string[] {
  const depth = o.depth ?? 3;
  const max = o.max ?? 400;
  const descend = o.descend ?? (() => true);
  const out: string[] = [];
  let level = [""];
  for (let d = 0; d < depth && level.length && out.length < max; d++) {
    const next: string[] = [];
    for (const rel of level) {
      let names: string[] = [];
      try {
        names = hfs.readdirSync(path.join(root, rel), { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIPPED.has(e.name)).map((e) => e.name).sort();
      } catch { continue; }
      for (const n of names) {
        if (out.length >= max) break;
        const p = rel ? `${rel}/${n}` : n;
        out.push(p);
        if (descend(p)) next.push(p);
      }
    }
    level = next;
  }
  return out.sort();
}

// ── the agent file (D26: Computer & connectors) ──

/** An agent file's tools (a Claude Code file's `tools:` line; null when it has none) and the MCP servers it names: each
 *  `mcp__<server>__<tool>` tool's server and its `mcpServers:` entries; a Codex file's `[mcp_servers.<name>]` tables. */
export interface AgentFileFacts { host: AgentHost; tools: string[] | null; servers: string[] }

const MCP_TOOL = /^mcp__(.+?)__/;
const TOML_SERVER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?$/;

/** The names under a frontmatter block's `mcpServers:` key: a list's items, or a mapping's keys. */
function mcpServersOf(block: string): string[] {
  const lines = block.split(/\r?\n/);
  const at = lines.findIndex((l) => /^mcpServers\s*:/.test(l));
  if (at < 0) return [];
  const inline = lines[at].replace(/^mcpServers\s*:\s*/, "").trim();
  if (inline) return asStringList(inline.replace(/^\[|\]$/g, "")).map((s) => s.replace(/^["']|["']$/g, ""));
  const out: string[] = [];
  let indent: number | null = null;
  for (const l of lines.slice(at + 1)) {
    if (!/^\s/.test(l) || !l.trim()) { if (l.trim()) break; continue; }
    const lead = l.length - l.trimStart().length;
    if (indent === null) indent = lead;
    if (lead !== indent) continue;
    const item = /^\s*-\s*(.+)$/.exec(l);
    const key = /^\s*([^\s:#][^:#]*?)\s*:/.exec(l);
    const name = (item ? item[1] : key ? key[1] : "").trim().replace(/^["']|["']$/g, "");
    if (name) out.push(name);
  }
  return out;
}

/** An agent file's facts from its text, as the host that reads it parses it. */
export function agentFileFacts(text: string, host: AgentHost): AgentFileFacts {
  const servers: string[] = [];
  const add = (s: string) => { if (s && !servers.includes(s)) servers.push(s); };
  if (host === "codex") {
    for (const l of text.split(/\r?\n/)) { const m = TOML_SERVER.exec(l); if (m) add(m[1] ?? m[2] ?? m[3] ?? ""); }
    return { host, tools: null, servers };
  }
  const fm = parseFrontmatter(text);
  const tools = fm.tools === undefined ? null
    : (Array.isArray(fm.tools) ? fm.tools : asStringList(String(fm.tools).replace(/^\[|\]$/g, ""))).map((t) => t.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  for (const t of tools ?? []) { const m = MCP_TOOL.exec(t); if (m) add(m[1]); }
  for (const s of mcpServersOf(extractFrontmatterBlock(text) ?? "")) add(s);
  return { host, tools, servers };
}

/** The agent file at `file` (a .toml is Codex's, anything else Claude Code's), or null when there is none to read. */
export function readAgentFile(hfs: HostFs, file: string): AgentFileFacts | null {
  if (!file) return null;
  try { return agentFileFacts(hfs.readFileSync(file, "utf8"), file.endsWith(".toml") ? "codex" : "claude"); } catch { return null; }
}

// ── memory (D23) ──

/** What the agent keeps between turns, vault-relative: its chat folder's MEMORY.md; the Chief of Staff's STATE.md. */
export function memoryPath(id: string): string {
  return id === PERSONA_ID ? "persona/STATE.md" : `${AGENTS_DIR}/${id}/MEMORY.md`;
}

// ── open work and pages ──

/** TODO.md's open tasks tagged #agent/<id> (todo_add's tag; any case, as the runtime compares it), in file order. */
export function agentTodos(text: string | null, id: string): Todo[] {
  if (!text) return [];
  const tag = `agent/${id}`.toLowerCase();
  return parseTodos(text).filter((t) => !t.done && t.tags.some((x) => x.toLowerCase() === tag));
}

/** lib/notifications.js SENDER_RE and slugify: the sender a notify_post from `id` carries (lib/agent-ask.js postNotice). */
const SENDER_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export function senderOf(id: string): string {
  if (SENDER_RE.test(id)) return id;
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "item";
}

/** How many pages the panel shows. */
export const PAGES_SHOWN = 5;
/** An item id's sender and title part starts after its `YYYY-MM-DDTHHMM-`. */
const ID_HEAD = "YYYY-MM-DDTHHMM-".length;

/** The newest notifications from `id`'s sender, at most `max`: the files whose id names that sender are read, newest first,
 *  and each kept only when its own `from` says so. */
export function readPages(hfs: HostFs, root: string, id: string, max = PAGES_SHOWN): Notification[] {
  const from = senderOf(id);
  const dir = path.join(root, NOTIFICATIONS_DIR);
  let years: string[] = [];
  try { years = hfs.readdirSync(dir).filter((y) => /^\d{4}$/.test(y)).sort().reverse(); } catch { return []; }
  const out: Notification[] = [];
  for (const y of years) {
    let files: string[] = [];
    try { files = hfs.readdirSync(path.join(dir, y)); } catch { continue; }
    const rel = files.map((f) => `${NOTIFICATIONS_DIR}/${y}/${f}`).filter((f) => {
      const nid = notificationId(f);
      return !!nid && nid.slice(ID_HEAD).startsWith(`${from}-`);
    }).sort().reverse();
    for (const f of rel) {
      if (out.length >= max) return out;
      try {
        const n = parseNotification(f, hfs.readFileSync(path.join(root, f), "utf8"));
        if (n && n.from === from) out.push(n);
      } catch { /* removed between list and read */ }
    }
  }
  return out;
}

// ── routines (D13) ──

/** Every routine file and the routines' state (brain/routines/*.md, brain/_index/routines.json); none when unreadable. */
export function readRoutines(hfs: HostFs, root: string): { routines: Routine[]; state: RoutinesState } {
  const routines: Routine[] = [];
  let files: string[] = [];
  try { files = hfs.readdirSync(path.join(root, ROUTINES_DIR)); } catch { files = []; }
  for (const f of files.filter((x) => x.endsWith(".md") && !x.startsWith(".") && x.toLowerCase() !== "readme.md").sort()) {
    const slug = f.replace(/\.md$/, "");
    try { routines.push(routineFromFile(slug, hfs.readFileSync(path.join(root, ROUTINES_DIR, f), "utf8"))); } catch { /* removed */ }
  }
  let raw: string | null = null;
  try { raw = hfs.readFileSync(path.join(root, ROUTINES_STATE_PATH), "utf8"); } catch { raw = null; }
  return { routines, state: parseState(raw) };
}

/** The routines that run as `id`, as the Routines tab shows them (cadence, last run, health): the prompt routines with
 *  `agent: <id>`, and for the Chief of Staff its duties too (D13: they are its routines). */
export function agentRoutines(routines: readonly Routine[], state: RoutinesState, id: string, now: Date): RoutineRow[] {
  const mine = routines.filter((r) => r.agent === id || (id === PERSONA_ID && r.kind === "duty"));
  return buildRows(mine, state, now);
}

/** A group's routines (ruling H3): for each of `ids` in that order, the prompt routines that run as it (`agent: <id>`),
 *  as the Routines tab shows them; never a duty (the Chief of Staff's own), and an id with none is left out. A routine
 *  posts to its agent's own chat: no routine belongs to a group. */
export function groupRoutines(routines: readonly Routine[], state: RoutinesState, ids: readonly string[], now: Date): { id: string; rows: RoutineRow[] }[] {
  return ids.map((id) => ({ id, rows: buildRows(routines.filter((r) => r.agent === id && r.kind !== "duty"), state, now) })).filter((g) => g.rows.length > 0);
}

// ── its turns' runs ──

/** What started a turn: you, a routine, another agent (a handoff, or a message it sent), or nothing the tail still holds. */
export type TurnBy = { kind: "user" } | { kind: "routine"; id: string } | { kind: "agent"; id: string } | { kind: "unknown" };
/** A turn's end as its thread says: never its spend, which on Codex the agent could write (the panel's spend is `aos agent
 *  list --json`'s, from runs.jsonl, Task 13 F3). */
export interface TurnRun { ts: string; run: string | null; host: string | null; status: string; error: string | null; by: TurnBy }

/** Who sent an input row. */
function byOf(r: ThreadRow | undefined): TurnBy {
  if (!r) return { kind: "unknown" };
  const from = r.from || "";
  if (from === "user") return { kind: "user" };
  if (from.startsWith("routine:")) return { kind: "routine", id: from.slice("routine:".length) };
  if (from.startsWith("agent:")) return { kind: "agent", id: from.slice("agent:".length) };
  return { kind: "unknown" };
}

/** Each turn's end in `rows`, newest first: its host and status, and what started it (its start row's input). */
export function turnRuns(rows: readonly ThreadRow[]): TurnRun[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const starts = new Map<string, ThreadRow>();
  for (const r of rows) if (r.kind === "run" && r.phase === "start" && r.run) starts.set(r.run, r);
  const out: TurnRun[] = [];
  for (const r of rows) {
    if (r.kind !== "run" || r.phase !== "end") continue;
    const start = r.run ? starts.get(r.run) : undefined;
    out.push({
      ts: r.ts, run: r.run ?? null, host: r.host ?? null, status: r.status ?? "?", error: r.error ?? null,
      by: byOf(start?.input ? byId.get(start.input) : undefined),
    });
  }
  return out.reverse();
}

// ── the panel's reads, for one agent ──

/** What the panel shows that is not the tab's own state: its routines, open to-dos, pages, agent file and memory file. */
export interface PanelData {
  routines: RoutineRow[];
  todos: Todo[];
  pages: Notification[];
  /** Its agent file's facts; null with no agent file, or one that could not be read. */
  file: AgentFileFacts | null;
  memory: { path: string; exists: boolean };
}

/** The panel's reads for agent `id` (its agents.json row `agent`, none for the Chief of Staff or a thread whose agent is
 *  gone) from the vault at `root`. */
export function readPanel(hfs: HostFs, root: string, id: string, agent: AgentRow | null, now: Date): PanelData {
  const { routines, state } = readRoutines(hfs, root);
  let todo: string | null = null;
  try { todo = hfs.readFileSync(path.join(root, TODO_PATH), "utf8"); } catch { todo = null; }
  const mem = memoryPath(id);
  return {
    routines: agentRoutines(routines, state, id, now),
    todos: agentTodos(todo, id),
    pages: readPages(hfs, root, id),
    file: agent ? readAgentFile(hfs, agent.origin.path) : null,
    memory: { path: mem, exists: hfs.existsSync(path.join(root, mem)) },
  };
}
