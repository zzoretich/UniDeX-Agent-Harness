// The write surfaces. The HUD writes only through named surfaces. Each surface lists the vault files it may write
// (vault-relative globs) and the runtime commands it may run (a script under <vault>/brain/scripts run by node, or a
// program by name, each with an argument rule), and cites the HUD modules that do it. A surface is off until it is
// enabled; with none enabled the app is read-only. The background refreshes the HUD starts on its own run whatever is
// enabled. Everything else is refused.
//
// One surface is the app's own rather than the HUD's: Notes, the note editor's saves. Its files are checked only when
// the editor saves (canSave), never for the HUD's writes, so switching it on cannot widen what the HUD may write.
//
// This file is data and pure matching over vault-relative paths, with no imports: the main process enforces it
// (main/policy/write-policy.ts, behind the IPC bridge) and the sandboxed page reads it to show what writes are on and
// whether a note may be edited. Sources below are relative to ../hud/src.

export type ArgRule = RegExp | ((argv: readonly string[]) => boolean);

export interface SpawnRule {
  /** A runtime script, relative to <vault>/brain/scripts, that must be run by `node`. */
  script?: string;
  /** Or a program, by file name (the HUD finds it on PATH or through a setting). */
  bin?: string;
  /**
   * The arguments after the script (or program). A RegExp is tested against them joined with single spaces, for
   * fixed words; `argv(…)` checks them one by one, for rules with free text (a question, a message, a JSON value),
   * so a flag inside a message can never stand in for the flag itself.
   */
  args: ArgRule;
}

export interface Surface {
  id: string;
  /** How the status bar and the menu name it. */
  label: string;
  /** The HUD modules whose writes and spawns this entry admits. */
  source: string;
  /**
   * Vault-relative globs: `*` stays within one path segment, `**` spans any number of them. The folders an allowed
   * file could live in may be created (never removed) too.
   */
  writes: readonly string[];
  /** Folders it may create (never remove) that no file it writes would imply, as vault-relative globs. */
  folders?: readonly string[];
  /** Vault-relative globs it never writes or creates, even where `writes` or `folders` match. */
  except?: readonly string[];
  /**
   * Whose writes it admits: the HUD's (the default), checked by the guarded fs and the vault adapter; the app's note
   * editor's, checked only by the editor's save (canSave); or a service of main's own (the Computer's notices, the Code
   * chat's mirror), which main runs only while the surface is on and whose writes and commands are never the page's: the
   * HUD's rules leave it out.
   */
  scope?: "hud" | "editor" | "main";
  spawns: readonly SpawnRule[];
  /**
   * Its writes were checked on a live vault with the Obsidian HUD open (phase 2's per-surface step). Only these are on
   * by default; `AOS_APP_WRITE` can enable any surface, which is how a surface's tests run before that check.
   */
  verified: boolean;
}

/** An argument rule that checks each argument on its own: a literal, or a pattern the whole argument must match. */
export function argv(...parts: ReadonlyArray<string | RegExp>): (a: readonly string[]) => boolean {
  return (a) => a.length === parts.length && parts.every((p, i) => (typeof p === "string" ? a[i] === p : new RegExp(`^(?:${p.source})$`, p.flags).test(a[i])));
}

// One argument of a given kind. None may start with "-", so a value can never be read as a flag.
const ID = /[A-Za-z0-9][\w.:@-]*/;          // a team, item, member, agent or skill id; a config key
const WORD = /[^\s-][^\s]*/;                // a preset, a model name
const NAME = /[^\s\-\0-\x1f\x7f-\x9f\u2028\u2029][^\0-\x1f\x7f-\x9f\u2028\u2029]{0,59}/; // a new team's display name: one line, no control or line separator, no space or dash first
const TEAM_ID = /[a-z][a-z0-9-]{0,40}/;     // a team id, as the runtime's ID_RE
const TEXT = /[^-][\s\S]*/;                 // free text: a todo, a post, a path
// A workspace (spaces-redesign §6): an existing folder's name, which the runtime checks again. Not ".", "..", ".x" or "_x"
// (hidden and archived folders), no path separator, no NUL or line break (U+2028 and U+2029 included), at most 128
// characters. collectors/util.js WS_NAME is its twin.
const WS = /[^\s\0._\/\\-][^\/\\\0\n\r\u2028\u2029]{0,127}/;
// A file inside a workspace (map-workspace.js --file), which the runtime checks again: relative, no "." or ".." segment,
// no NUL or line break. The segment check spans any character, so no line separator can hide a "..".
const REL = /(?![-\/])(?!(?:[\s\S]*\/)?\.\.?(?:\/|$))[^\0\n\r\u2028\u2029]+/;
// The page's workspace verbs (spaces-redesign D15–D18, D29; the plan's Mechanics › PR 3 › Security). cli/workspace.js
// checks each again: a name against the folders under workspaces/, a path against the scan's outside rows.
// A new workspace's name (new, rename): kebab-case, at most 64 characters, no dash at either end.
const KEBAB = /[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?/;
// workspace.md's hash as `draft` read it (set --expect), or `none` when the workspace has no workspace.md yet.
const HASH = /none|[0-9a-f]{16,64}/;
// An outside folder (adopt, hide, unhide): absolute or under ~/, no NUL or line break (U+2028 and U+2029 included).
const PATH = /(?:\/|~\/)[^\0\n\r\u2028\u2029]+/;
const ANY = /[\s\S]*/;                      // a value the runtime parses itself (aos config set)
// The Code chat's mirror (code-chat R13): a host session id as lib/sessions.js takes it (not dash-led, no ".."), a terminal's
// key (a v4 UUID, the AOS_TERMINAL a Code launch's agent carries), the epoch milliseconds a terminal started, and an
// absolute folder. lib/code-mirror.js checks each again.
const MIRROR_ID = /(?!-)(?!.*\.\.)[A-Za-z0-9._-]{1,128}/;
const TERMINAL_KEY = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;
const MIRROR_SINCE = /\d{1,16}/;
const MIRROR_CWD = /\/[^\0\n\r\u2028\u2029]*/;
const USD = /\d+(\.\d+)?/;
const JSON_OBJ = /\{[\s\S]*\}/;
const SLUG = /[a-z0-9][a-z0-9-]{1,40}/;     // RoutinesTab's routine slug
// A computer ask notice's title (agent-computer D27; lib/notifications.js validate), which main/services/hosts.ts checks
// against this rule before it runs notify.js: one line of 1-160 characters, not dash-led, so it can never read as a flag.
const NOTICE_TITLE = /[^\s-][^\r\n\u2028\u2029]{0,159}/;
// An MCP server's name as both host CLIs take it (cli/mcp.js NAME_RE, hud/src/data/mcpServers.ts MCP_NAME_RE).
const MCP_NAME = /[A-Za-z0-9_][A-Za-z0-9_-]{0,63}/;
// `aos mcp add`'s values (connectors-tab D18; cli/mcp.js parseMcpArgs checks each again). A secret is a variable's name,
// never a value: an environment entry is exactly KEY=$VAR and the bearer token's variable $VAR. The program is not dash-led;
// an argument may be (`-y`), since `--arg` takes the next argument whatever it is, here and in the runtime; neither may
// hold a NUL or a line break, nor a URL a blank. At most MCP_MAX_ARGS arguments and MCP_MAX_ENV variables.
const MCP_VAR = /\$[A-Za-z_][A-Za-z0-9_]*/;
const MCP_ENV = /[A-Za-z_][A-Za-z0-9_]*=\$[A-Za-z_][A-Za-z0-9_]*/;
const MCP_URL = /https?:\/\/[^\s\0\u2028\u2029]+/;
const MCP_CMD = /[^\s\0-][^\0\n\r\u2028\u2029]{0,1023}/;
const MCP_ARG = /[^\0\n\r\u2028\u2029]{1,1024}/;
// The Agents chat's values (spec 2026-11-29-agents-chat §4.7; agent.js and lib/agent-run.js, lib/agent-approve.js check each
// again). An agent id as lib/teams.js AGENT_RE takes it; a message, one argument after `--`, which agent.js never reads as a
// flag; a card id as lib/agent-approve.js mints it; the rule an Always card shows (agent-approve.js RULE_RE, on one line); the
// lowercase hex SHA-256 of the text an instructions card shows, which its Allow names (agent-approve.js textHash); a
// note's slug and status (agent-run.js SLUG_RE, STATUS_RE); and a working-folder list: vault-relative folders,
// comma-separated, none led by "/", "~" or "-", none led or ended by white space (the runtime trims each), no "." or ".."
// segment, no comma, NUL or line break in a name (empty clears). A group id as agent.js group new takes it
// (lib/agent-groups.js checkGroupId: an agent id's rule, lowercase letters, digits and hyphens, no dash first), and a
// member list: agent ids, comma-separated, none empty.
const AGENT = /[A-Za-z0-9][A-Za-z0-9._-]{0,80}/;
const GROUP = /[a-z0-9][a-z0-9-]{0,63}/;
const AGENT_IDS = new RegExp(`${AGENT.source}(?:,${AGENT.source})*`);
const MSG = /[\s\S]{1,8000}/;
const CARD = /c_[a-z0-9]{6,32}/;
const RULE = /[A-Za-z0-9_][A-Za-z0-9_-]{0,199}(?:\([^\0\n\r\u2028\u2029]*\))?/;
const HEX64 = /[0-9a-f]{64}/;
const NOTE_SLUG = /[A-Za-z0-9][A-Za-z0-9._-]{0,80}/;
const NOTE_STATUS = /[a-z][a-z-]{0,30}/;
const WORKDIR = String.raw`(?![~\s-])(?!\.\.?(?:[/,]|$))[^/,\0\n\r\u2028\u2029]+(?:/(?!\.\.?(?:[/,]|$))[^/,\0\n\r\u2028\u2029]+)*(?<!\s)`;
const REL_LIST = new RegExp(`(?:${WORKDIR}(?:,${WORKDIR})*)?`);
export const MCP_MAX_ARGS = 32;
export const MCP_MAX_ENV = 16;
const whole = (re: RegExp, v: string | undefined): boolean => v !== undefined && new RegExp(`^(?:${re.source})$`).test(v);
/** A dry run (`--dry-run --json`) or the real run with its hash (`--expect <64 hex> --json`), from `a[i]` to the end. */
const dryOrExpect = (a: readonly string[], i: number): boolean =>
  (a.length === i + 2 && a[i] === "--dry-run" && a[i + 1] === "--json") ||
  (a.length === i + 3 && a[i] === "--expect" && /^[0-9a-f]{64}$/.test(a[i + 1]) && a[i + 2] === "--json");
/**
 * `mcp add <name> --to claude|codex|both` with `--command <cmd> (--arg <a>)* (--env KEY=$VAR)*` or `--url <url>
 * [--bearer-env $VAR]`, then the dry run's or the real run's tail: in that one order, each flag apart from its value
 * (hud/src/data/mcpManage.ts addArgs builds it so).
 */
const mcpAdd = (a: readonly string[]): boolean => {
  if (a[0] !== "mcp" || a[1] !== "add" || !whole(MCP_NAME, a[2]) || a[3] !== "--to" || !/^(?:claude|codex|both)$/.test(a[4] ?? "")) return false;
  let i = 5;
  if (a[i] === "--command" && whole(MCP_CMD, a[i + 1])) {
    i += 2;
    let n = 0;
    while (a[i] === "--arg" && whole(MCP_ARG, a[i + 1])) { i += 2; if (++n > MCP_MAX_ARGS) return false; }
    const keys = new Set<string>();
    let e = 0;
    while (a[i] === "--env" && whole(MCP_ENV, a[i + 1])) { keys.add(a[i + 1].split("=")[0]); i += 2; if (++e > MCP_MAX_ENV) return false; }
    if (keys.size !== e) return false;
  } else if (a[i] === "--url" && whole(MCP_URL, a[i + 1])) {
    i += 2;
    if (a[i] === "--bearer-env") { if (!whole(MCP_VAR, a[i + 1])) return false; i += 2; }
  } else return false;
  return dryOrExpect(a, i);
};

/** The refreshes the HUD starts by itself on load and on timers; they write only runtime-owned caches under the runtime's locks.
 *  `aos hosts status --json` (Settings ▸ Hosts, install-import B2) writes nothing: it finds each host's CLI and asks it
 *  whether it is signed in (`claude auth status`, `codex login status`), no model call.
 *  `aos mcp list --json` and `aos mcp check --json` (the Connectors tab, spec 2026-10-23-connectors-tab D8, D10, D21):
 *  list reads both hosts' MCP config and transcripts into brain/_index/connectors*.json and mcp-servers.json, starting
 *  nothing; check runs `claude mcp list`, `codex mcp list --json` and `codex login status`, and starts each MCP server
 *  its host would start itself to list its tools (never one the host keeps pending, off or untrusted), writing only
 *  brain/_index/connectors-live.json; one at a time, no model call. Neither writes a host's config.
 *  `agent.js list --json` (the Agents tab, agents-chat §4.7) reads each agent's chat and control folder and writes nothing. */
export const BACKGROUND: readonly SpawnRule[] = [
  { script: "cli/aos.js", args: /^(config (list|get)( .*)?|routines hosts --refresh|skills sync|agents sync|hosts status --json|mcp (list|check) --json)$/ },
  { script: "reconcile-sessions.js", args: /^$/ },
  { script: "statusline.js", args: /^refresh$/ },
  { script: "scan-vault.js", args: /^(--quiet)?$/ },
  { script: "team.js", args: /^list( --json)?$/ },
  { script: "agent.js", args: /^list --json$/ },
];

/** Every subset of `flags`, each keeping the order given: a command's optional flags as data, in one fixed order. */
const inOrder = (flags: readonly string[]): string[][] => flags.reduce<string[][]>((all, f) => [...all, ...all.map((s) => [...s, f])], [[]]);

/**
 * The `aos workspace` verbs Spaces runs (spaces-redesign D28, D29; spec §4 PR 3), each with --json last. Never `list`,
 * `which`, `stubs` or adopt's move form (adopt without --into): only a terminal or a session types those.
 */
const WORKSPACE_VERBS: readonly SpawnRule[] = [
  ...inOrder(["--git", "--pin", "--empty"]).map((flags): SpawnRule => ({ script: "cli/aos.js", args: argv("workspace", "new", KEBAB, ...flags, "--json") })),
  { script: "cli/aos.js", args: argv("workspace", "draft", WS, "--json") },
  // The Draft dialog's Save: only the keys that changed, compare-and-set on the hash the draft read.
  ...inOrder(["--dry-run"]).map((flags): SpawnRule => ({ script: "cli/aos.js", args: argv("workspace", "set", WS, "--set", JSON_OBJ, "--expect", HASH, ...flags, "--json") })),
  { script: "cli/aos.js", args: argv("workspace", /archive|restore/, WS, "--json") },
  { script: "cli/aos.js", args: argv("workspace", "rename", WS, KEBAB, "--json") },
  // An alias only: the folder stays where it is.
  { script: "cli/aos.js", args: argv("workspace", "adopt", PATH, "--into", WS, "--json") },
  { script: "cli/aos.js", args: argv("workspace", /hide|unhide/, PATH, "--json") },
];

// The Brain hub's verbs (brain-hub D13, D14; spec §6). lib/memory-ops.js checks each again: a memory path against the four
// type folders as a regular file inside the vault, a draft name against the drafts folder, set's hash against the file.
// A memory: brain/memory/<type>/<slug>.md, a direct child of one of the four type folders (memory-ops.js PATH_RE).
const MEMORY = /brain\/memory\/(?:user|feedback|projects|reference)\/[a-z0-9][a-z0-9.-]{0,120}\.md/;
// A feedback draft's name (memory-ops.js SLUG_RE).
const DRAFT = /[a-z0-9][a-z0-9.-]{0,120}/;
// A hygiene fix's kind (lib/memory-fix.js KINDS).
const FIX_KIND = /sources|types|descriptions|index|drafts/;
/** At most this many memories per keep, archive or restore (hud/src/data/brainModel.ts MAX_PATHS_PER_CALL). */
export const MAX_MEMORY_PATHS = 50;
const MEMORY_WHOLE = new RegExp(`^(?:${MEMORY.source})$`);
/** A merge's memories (brain-ai A8): 2 to MERGE_MAX_PATHS (hud/src/data/brainModel.ts MERGE_MAX). */
export const MERGE_MAX_PATHS = 6;
// One memory's sha256 (memory-ops.js sha256): merge's --expect holds one per path, comma-joined, in path order (A9).
const MEMORY_HASH = /[0-9a-f]{16,64}/;
const MEMORY_HASH_WHOLE = new RegExp(`^(?:${MEMORY_HASH.source})$`);
/**
 * `memory <verb> <path>… [--host claude|codex] [--estimate] --json`: `min`–`max` different memory paths, then "Run once
 * on Claude/Codex" while the local engine is down (local-first A3: that host only, under its caps), then an optional
 * --estimate.
 */
const memoryPathsEstimate = (verb: string, min: number, max: number) => (a: readonly string[]): boolean => {
  if (a[0] !== "memory" || a[1] !== verb || a[a.length - 1] !== "--json") return false;
  let end = a.length - 1;
  if (a[end - 1] === "--estimate") end--;
  if (a[end - 2] === "--host") {
    if (a[end - 1] !== "claude" && a[end - 1] !== "codex") return false;
    end -= 2;
  }
  const paths = a.slice(2, end);
  return paths.length >= min && paths.length <= max && paths.every((p) => MEMORY_WHOLE.test(p)) && new Set(paths).size === paths.length;
};
/** `memory merge <path>… --into <json> --expect <hash>,… --json`: 2–MERGE_MAX_PATHS paths and exactly one hash per path. */
const memoryMerge = (a: readonly string[]): boolean => {
  const n = a.length - 7;
  if (a[0] !== "memory" || a[1] !== "merge" || n < 2 || n > MERGE_MAX_PATHS) return false;
  const paths = a.slice(2, 2 + n);
  const [into, json, expect, hashes, last] = a.slice(2 + n);
  return paths.every((p) => MEMORY_WHOLE.test(p)) && new Set(paths).size === n && into === "--into" && /^\{[\s\S]*\}$/.test(json) &&
    expect === "--expect" && hashes.split(",").length === n && hashes.split(",").every((h) => MEMORY_HASH_WHOLE.test(h)) && last === "--json";
};
/** `memory <verb> <path>… --json` with 1 to MAX_MEMORY_PATHS memory paths. */
const memoryPaths = (verb: string) => (a: readonly string[]): boolean => {
  const paths = a.slice(2, -1);
  return a[0] === "memory" && a[1] === verb && a[a.length - 1] === "--json" && paths.length >= 1 && paths.length <= MAX_MEMORY_PATHS && paths.every((p) => MEMORY_WHOLE.test(p));
};
/**
 * The `aos memory` verbs the Brain tab runs, each with --json last: Review's keep, archive and supersede, Library's pin
 * and status (compare-and-set on the hash the page read), restore, a draft's approve or reject, and "not duplicates".
 * Never `list`: the page reads the memory files itself (data/brainModel.ts parses them as lib/memory-ops.js does).
 */
const MEMORY_VERBS: readonly SpawnRule[] = [
  ...["keep", "archive", "restore"].map((verb): SpawnRule => ({ script: "cli/aos.js", args: memoryPaths(verb) })),
  // --skip-brain-md: Bootstrap's bulk Mark complete leaves each set's BRAIN.md rebuild out and runs build-brain-md once.
  ...inOrder(["--dry-run", "--skip-brain-md"]).map((flags): SpawnRule => ({ script: "cli/aos.js", args: argv("memory", "set", MEMORY, "--set", JSON_OBJ, "--expect", HASH, ...flags, "--json") })),
  { script: "cli/aos.js", args: argv("memory", "supersede", MEMORY, "--by", MEMORY, "--json") },
  { script: "cli/aos.js", args: argv("memory", "draft", /approve|reject/, DRAFT, "--json") },
  { script: "cli/aos.js", args: argv("memory", "notdup", MEMORY, MEMORY, "--json") },
  // Health's hygiene fixes (brain-hub D20; PR 3): a dry run first, shown before the confirm, then the real run pinned to
  // it (--expect: the dry run's hash; the runtime refuses, writing nothing, when the files no longer give those changes).
  { script: "cli/aos.js", args: argv("memory", "fix", FIX_KIND, "--dry-run", "--json") },
  { script: "cli/aos.js", args: argv("memory", "fix", FIX_KIND, "--json") },
  { script: "cli/aos.js", args: argv("memory", "fix", FIX_KIND, "--expect", /[0-9a-f]{32}/, "--json") },
  // Merge with AI (brain-hub D21; brain-ai A1–A9): the draft (one model call, or none with --estimate; nothing written),
  // the save pinned to every source's hash, and its undo pinned to the merged memory's hash.
  { script: "cli/aos.js", args: memoryPathsEstimate("merge-draft", 2, MERGE_MAX_PATHS) },
  { script: "cli/aos.js", args: memoryMerge },
  { script: "cli/aos.js", args: argv("memory", "unmerge", MEMORY, "--expect", MEMORY_HASH, "--json") },
  // The consolidation sweep (D22; A3, A10, A11): the whole brain (no path) or a community's or a cluster's (≤ 50), with
  // or without its estimate; a card dismissed by its id (12 hex). Both AI verbs take `--host claude|codex`, the "Run once"
  // the page offers while the local engine is down (local-first A3; added in 2.0, e2e local.spec.ts drives it).
  { script: "cli/aos.js", args: memoryPathsEstimate("sweep", 0, MAX_MEMORY_PATHS) },
  { script: "cli/aos.js", args: argv("memory", "sweep", "dismiss", /[0-9a-f]{12}/, "--json") },
];

// Bootstrap's recall preview (brain-hub D18; PR 3): the typed text as one query, exactly as data/brainModel.ts recallArgs
// builds it. Never a flag (no leading "-", so never --warm), no control characters or line separators, at most 200
// characters; then --limit with one or two digits and --json. recall-cli.js writes nothing but a missing recall index
// (rebuilt as `aos recall --warm` would), logs no usage (D9) and calls no model but the local Ollama, asked directly to
// embed the query when an embed index exists: it never resolves the provider, so no provider-state.json write and no
// headless login probe.
const RECALL_QUERY = /[^\s\-\0-\x1f\x7f\u2028\u2029][^\0-\x1f\x7f\u2028\u2029]{0,199}/;
const RECALL_PREVIEW: SpawnRule = { script: "sdk/recall-cli.js", args: argv(RECALL_QUERY, "--limit", /\d{1,2}/, "--json") };

// `aos import` as hud/src/data/importModel.ts importArgs builds it (install-import B7): optional flags, each at
// most once and in one order (--from, --since, --only, --accept, then --dry-run, then --json); --accept never with
// --dry-run, and only a JSON list of 1 to MAX_IMPORT_ACCEPT proposal ids (the `~/…` or absolute folder the scan printed,
// no NUL or line break). cli/import.js checks every value again and refuses anything else, writing nothing.
/** At most this many workspace proposals per `--accept` (importModel.ts MAX_ACCEPT). */
export const MAX_IMPORT_ACCEPT = 100;
const IMPORT_FROM = /^(?:claude|codex|all)$/;
const IMPORT_SINCE = /^(?:\d{1,5}d|all)$/;
const IMPORT_KIND = "(?:instructions|memories|projects|mcp|sessions)";
const IMPORT_ONLY = new RegExp(`^${IMPORT_KIND}(?:,${IMPORT_KIND}){0,4}$`);
const IMPORT_ID = /^(?:~\/|\/)[^\0\n\r\u2028\u2029]{0,1023}$/;
const acceptList = (v: string): boolean => {
  if (v.length > 128 * 1024) return false;
  let j: unknown;
  try { j = JSON.parse(v); } catch { return false; }
  return Array.isArray(j) && j.length >= 1 && j.length <= MAX_IMPORT_ACCEPT && j.every((x) => typeof x === "string" && IMPORT_ID.test(x));
};
const importArgv = (a: readonly string[]): boolean => {
  if (a[0] !== "import") return false;
  let i = 1;
  let accepted = false;
  for (const [flag, ok] of [["--from", (v: string) => IMPORT_FROM.test(v)], ["--since", (v: string) => IMPORT_SINCE.test(v)], ["--only", (v: string) => IMPORT_ONLY.test(v)], ["--accept", acceptList]] as const) {
    if (a[i] !== flag) continue;
    const v = a[i + 1];
    if (v === undefined || !ok(v)) return false;
    if (flag === "--accept") accepted = true;
    i += 2;
  }
  let dry = false;
  if (a[i] === "--dry-run") { dry = true; i++; }
  if (a[i] === "--json") i++;
  return i === a.length && !(dry && accepted);
};

/**
 * The launch sequence's Import sheet on the `migrate` surface (install-import B12), as hud/src/data/importModel.ts
 * migrateImportArgs builds it: `migrate import --apply`, alone or with `--accept` and a JSON list of 1 to
 * MAX_IMPORT_ACCEPT proposal ids (the import surface's own check). cli/migrations.js runs the import and records it.
 */
const migrateImportApply = (a: readonly string[]): boolean =>
  a[0] === "migrate" && a[1] === "import" && a[2] === "--apply"
  && (a.length === 3 || (a.length === 5 && a[3] === "--accept" && acceptList(a[4])));

// What the Files tab and the note editor never touch: the runtime's caches and vendored scripts, dependency folders, and
// every dot-path. The Files tree and the vault index never show a dot-path; refusing them also keeps a compromised page
// from planting a host's project config in the vault (.claude/settings.json hooks, .mcp.json, .codex/, .git/hooks).
// Like every exception, matched in any spelling the disk opens as the same path (foldPath); and no link (the user's: the
// page cannot make one) leads a write of any surface into them.
const PROTECTED = ["brain/_index/**", "brain/scripts/**", "**/node_modules/**", "**/.*", "**/.*/**"];

/** The runtime's own folders (its caches and vendored scripts): never moved, trashed or removed, nor any folder above them. */
export const RUNTIME_FOLDERS: readonly string[] = ["brain/_index", "brain/scripts"];

export const SURFACES: readonly Surface[] = [
  {
    id: "todo",
    label: "To-Do",
    source: "data/todoWriter.ts; views/TodoTab.ts (open TODO.md creates it from the template)",
    writes: ["TODO.md"],
    spawns: [],
    verified: true,
  },
  {
    id: "notifications",
    label: "Notifications",
    source: "data/notificationWriter.ts (views/NotificationsTab.ts: read, unread, archive, mark all read, reactions)",
    writes: ["brain/notifications/state.json", "brain/notifications/reactions.jsonl"],
    spawns: [],
    verified: true,
  },
  {
    id: "capture",
    label: "Capture",
    source: "data/memoryWriter.ts (ui/CaptureModal.ts), ui/RememberModal.ts, ui/PatternModal.ts",
    writes: ["brain/memory/**/*.md", "MEMORY.md", "brain/_index/SESSION.md", "brain/patterns/*.md"],
    spawns: [],
    verified: true,
  },
  {
    id: "settings",
    label: "Settings",
    source: "views/SettingsTab.ts, ui/pluginSettingRows.ts (aos config set|unset, the follow-ups data/settingsModel.ts accepts, the node probe of data/nodeResolver.ts); data/liveRuns.ts, which main.ts rebindLiveSources restarts after telemetry.enabled changes",
    // With telemetry on, the live-runs watcher makes sure its folder and summary log exist.
    writes: ["brain/_index/agent-runs/runs.jsonl"],
    folders: ["brain/_index/agent-runs/live"],
    spawns: [
      { script: "cli/aos.js", args: argv("config", "set", ID, ANY, "--json") },
      { script: "cli/aos.js", args: argv("config", "unset", ID, "--json") },
      // The follow-ups `aos config set` prints (brain/scripts/lib/settings-schema.js); skills and agents sync are background.
      { script: "cli/aos.js", args: /^(routines sync|statusline install|superpowers install)$/ },
      ...["zsh", "bash", "sh", "fish"].map((bin): SpawnRule => ({ bin, args: argv("-lic", "command -v node") })),
    ],
    verified: true,
  },
  {
    id: "routines",
    label: "Routines",
    source: "data/routineWriter.ts (views/RoutinesTab.ts: editor, on/off, delete, apply schedules, run now)",
    writes: ["brain/routines/*.md"],
    spawns: [
      { script: "cli/aos.js", args: /^routines sync$/ },
      { script: "routines/run-routine.js", args: argv(SLUG, "--manual") },
    ],
    verified: true,
  },
  {
    id: "sharing",
    label: "Skills & Agents",
    source: "views/SkillsTab.ts, views/agents/Panel.ts (share, unshare)",
    writes: [],
    spawns: [{ script: "cli/aos.js", args: argv(/skills|agents/, /include|exclude/, ID) }],
    verified: true,
  },
  {
    id: "pulse",
    label: "Pulse",
    // Pulse summarises the brain and the Brain tab acts on it (brain-hub D14, D15): the trail's keep, edit and revert and
    // their writes to brain/memory, MEMORY.md and the trail gave way to the brain surface's verbs.
    source: "views/PulseTab.ts and ui/PulsePopup.ts with data/fixQueue.ts and data/pipelines.ts (Fix Queue), ui/AnchorModal.ts (cost anchor), data/commandRegistry.ts (/scan, /reflect-week), the briefing band's ↻ (persona/briefing.js --force)",
    writes: [],
    spawns: [
      { script: "auto-cost.js", args: /^--backfill$/ },
      { script: "heartbeat-writer.js", args: /^$/ },
      { script: "graph-build.js", args: /^--quiet$/ },
      { script: "build-brain-md.js", args: /^$/ },
      { script: "map-workspace.js", args: argv(WS) },
      { script: "cost-budget.js", args: argv("--anchor", USD) },
      { script: "sdk/reflect-week.js", args: /^--local$/ },
      // The ↻ on the briefing band (spec 2026-10-08-pulse-cockpit-design P13): one paragraph now, under the daily duty cap.
      { script: "persona/briefing.js", args: /^--force$/ },
    ],
    verified: true,
  },
  {
    id: "spaces",
    label: "Spaces",
    source: "views/SpacesTab.ts and views/spaces/* (map now, ↻ one file, regen; New, Adopt, Hide, Archive, Restore, Rename, Pin, status), ui/spaces/{DraftModal,NewSpaceModal}.ts, data/terminalLauncher.ts (createAndLaunch, linkRepo), main.ts regenWorkspaceInsight",
    // The verbs write through the runtime (cli/workspace.js), never the page: workspaces/** and brain/_index/**, plus a
    // linked project note's status tag (spaces-redesign §6).
    writes: [],
    spawns: [
      { script: "map-workspace.js", args: argv(WS) },
      { script: "map-workspace.js", args: argv(WS, "--file", REL) },
      { script: "regen-workspace-insight.js", args: argv(WS) },
      ...WORKSPACE_VERBS,
    ],
    // Live check of the workspace verbs (spaces-redesign D29), 2026-10-10 on a real vault with both hosts enabled: new
    // (--pin), which, one draft with the provider pinned to Claude and one pinned to Codex (each labelled by who answered),
    // set --dry-run, set --expect and its refusal of a stale hash, archive, restore, archive again.
    verified: true,
  },
  {
    id: "brain",
    label: "Brain",
    source: "views/BrainTab.ts and views/brain/* (Review: keep, keep the batch, archive, keep the older one, not duplicates, a draft's approve or reject, Mark everything before; Library: pin, status, archive, restore; Bootstrap: unpin, mark complete, the recall preview; Health: each hygiene fix with its dry run, not duplicates, Rescan, archive; Merge with AI and its undo, the consolidation sweep and its cards: merge, archive, retitle, dismiss), data/brainModel.ts (memoryArgs, recallArgs)",
    // The verbs write through the runtime (cli/memory.js → lib/memory-ops.js), never the page: a memory's own frontmatter
    // lines, MEMORY.md, the trail and brain/_index/**, and BRAIN.md through build-brain-md.js; a merge also rewrites the
    // oldest memory's title, description and body (brain-ai A1). Nothing is deleted but a draft that is approved or
    // rejected (brain-hub D6) and a merge record older than 30 days (A2). merge-draft and sweep make one model call each
    // through the runtime's provider chain (provider.js, its caps and ledger): the page never spawns a model itself.
    writes: [],
    spawns: [
      ...MEMORY_VERBS,
      RECALL_PREVIEW,
      // After a verb the hub's caches follow the files at once (else the next scan rebuilds them): brain/_index/brain-hub.json
      // and brain-map.json (PR 3). Health's Rescan runs the same.
      { script: "brain-hub.js", args: /^$/ },
      // BRAIN.md once after Bootstrap's bulk Mark complete, whose sets skip their own rebuild (Pulse runs the same).
      { script: "build-brain-md.js", args: /^$/ },
    ],
    // Live check (brain-hub D14), 2026-10-11, on a copy of a real vault's brain with memories from both hosts' sessions:
    // the page's argv (brainModel memoryArgs) through this policy, run by the vault's vendored runtime: for a memory from
    // a Claude Code session and one from a Codex session, pin, a stale hash refused, unpin (the file back byte for byte),
    // archive, restore and keep; notdup, supersede and restore on a real duplicate pair; a draft approved and one
    // rejected; then brain-hub.js. Each was admitted with the surface on and refused with it off.
    // PR 3's rules, 2026-10-11, on a fresh copy of the same vault with this runtime vendored into it: every fix kind's
    // dry run left the copy byte for byte, its real run changed exactly the files the dry run listed with one `fixed`
    // trail row each, and a second dry run found nothing (descriptions touched memories from Claude Code and Codex
    // sessions alike; every frontmatter still parses as strict YAML); set pin, a stale hash refused and unpin back to the
    // same bytes on a Claude Code session's memory and a Codex session's; Mark complete and back; the recall preview
    // answered and wrote nothing (no usage row); brain-hub.js wrote a brain-map.json the page parses. 62 checks.
    // PR 4's rules (brain-ai A13), 2026-10-12, on a fresh copy of the same vault with this runtime vendored into it and
    // REAL model calls: a pair from Claude Code sessions drafted by Claude, a Codex session's memory and its partner
    // drafted by Codex, and a pair drafted by the local Ollama; for each, merge-draft --estimate and the draft wrote no
    // memory, merge left the oldest with the merged text, the other superseded by it and one MEMORY.md line, a second
    // Save on the old hashes was refused, and unmerge put both files and MEMORY.md back byte for byte. A Map
    // community's scoped sweep answered by Claude and by Codex wrote only memory-sweep.json, cards only for the scope,
    // the page parsed it, and a dismissal stuck; provider none gave the by-hand draft and refused the sweep. Every argv
    // was admitted with the surface on and refused with it off. 67 checks, $0.12 in all.
    verified: true,
  },
  {
    id: "teams",
    label: "Agent Teams",
    source: "data/teamWriter.ts (views/AgentsTab.ts, views/agents/Panel.ts, views/teams/BoardPane.ts, InteractPane.ts)",
    writes: [],
    spawns: [
      { script: "team.js", args: /^init$/ },
      // Board writes are compare-and-set: the item as the tab last read it.
      { script: "team.js", args: argv("gate", "approve", ID, ID, "--expect", JSON_OBJ) },
      { script: "team.js", args: argv("gate", "approve", ID, ID, "--expect", JSON_OBJ, "--usd", USD) },
      { script: "team.js", args: argv("budget", ID, ID, USD, "--expect", JSON_OBJ) },
      { script: "team.js", args: argv(/pause|resume/, ID) },
      { script: "team.js", args: argv(/pause|resume/, ID, ID) },
      { script: "team.js", args: argv("set", ID, ID, /provider|model|effort/, WORD) },
      { script: "team.js", args: argv("member", /add|remove/, ID, ID) },
      { script: "team.js", args: argv("post", ID, "--from", "user", "--kind", "note", TEXT) },
      // From the lead's own side panel (the Agents tab, agents-chat Task 13): the post adds no row to that lead's chat.
      { script: "team.js", args: argv("post", ID, "--from", "user", "--kind", "note", "--no-lead-row", TEXT) },
    ],
    verified: true,
  },
  {
    id: "team-create",
    label: "New agent teams",
    source: "ui/NewTeamModal.ts (views/AgentsTab.ts): + New team, spec 2026-11-12-agent-workspace D14",
    writes: [],
    spawns: [
      { script: "team.js", args: argv("new", TEAM_ID, "--name", NAME, "--lead", ID) },
      { script: "team.js", args: argv("new", TEAM_ID, "--name", NAME, "--lead", ID, "--parent", TEAM_ID) },
    ],
    // On since its live check on each host (2026-11-25): a team created through it with a Claude Code agent as its lead,
    // and one with a Codex-only agent on a Codex-only install.
    verified: true,
  },
  {
    id: "agent-chat",
    label: "Agents chat",
    source: "data/agentWriter.ts (views/AgentsTab.ts, views/agents/List.ts, Composer.ts, Cards.ts, Panel.ts, GroupChat.ts, GroupPanel.ts, ui/NewAgentModal.ts, ui/NewGroupModal.ts): the Agents tab's messages, card answers, working folders, New agent, stop, Open in Code and the Chief of Staff's Turn on, and group chats' messages and members (spec 2026-11-29-agents-chat §4.6, §4.7, §4.8)",
    // The runtime writes, never the page: agent.js appends rows to persona/agents/<id>/thread.jsonl and keeps each agent's
    // control files (state, lock, workdirs, cards, allow list) in <config home>/agenticos-agents/<id>/, outside the vault;
    // `new` writes one agent file in a host's agents folder and a seat in the Chief of Staff's TEAM.md; an approved
    // instructions card rewrites an agent file; `group` writes persona/groups/<g>/GROUP.md, and a group's thread is the
    // runtime's too. decide, new, set, attach and group are refused headless, so no agent answers its own card, widens its
    // own scope or changes a group. Each verb has one form, in one order: never send's --from or --ref (agents' and
    // routines'), never the worker.
    writes: [],
    spawns: [
      { script: "agent.js", args: argv("send", AGENT, "--", MSG) },
      { script: "agent.js", args: argv("decide", AGENT, CARD, /allow|deny/) },
      // Always names the rule the card showed: the runtime refuses it unless it is the rule the request holds.
      { script: "agent.js", args: argv("decide", AGENT, CARD, "always", "--rule", RULE) },
      // Every Allow names the SHA-256 of the body the page rendered (an approval card's too, final review F1): the runtime
      // refuses it unless that is the body the request holds, since an agent can rewrite the row the page shows.
      // The page waits up to agentWriter DECIDE_TIMEOUT_MS (10 min) for any decide: a routine card's Create runs aos routines
      // sync inside it (launchctl or crontab, no limit of their own), and main sets no limit on a spawn.
      { script: "agent.js", args: argv("decide", AGENT, CARD, "allow", "--expect", HEX64) },
      { script: "agent.js", args: argv("set", AGENT, "--workdirs", REL_LIST) },
      { script: "agent.js", args: argv("stop", AGENT) },
      { script: "agent.js", args: argv("new", AGENT, "--name", NAME) },
      { script: "agent.js", args: argv("new", AGENT, "--name", NAME, "--host", /claude|codex/) },
      ...[[], ["--slug", NOTE_SLUG], ["--status", NOTE_STATUS], ["--slug", NOTE_SLUG, "--status", NOTE_STATUS]].map((flags): SpawnRule => ({
        script: "agent.js", args: argv("note", AGENT, "--kind", /routine|team/, ...flags, "--", MSG),
      })),
      // Open in Code (D29), in a Code terminal: the agent's session there; its turns come into the chat when it closes.
      { script: "agent.js", args: argv("attach", AGENT) },
      // The Chief of Staff off (D19, §4.8): the hero's Turn on, which removes persona/DISABLED. Its Set up… types `aos
      // persona` into a Code terminal, which spawns nothing through the page.
      { script: "cli/aos.js", args: /^persona on$/ },
      // Group chats (§4.6, D14): the composer's message to a group, which the runtime routes (an @mention to that member,
      // else the Chief of Staff), always from the user; and the group panel's new, add and remove. Never the per-member
      // form (`send <id> --group`, the runtime's own for the lead's handoffs).
      { script: "agent.js", args: argv("send", "--group", GROUP, "--from", "user", "--", MSG) },
      { script: "agent.js", args: argv("group", "new", GROUP, "--name", NAME) },
      { script: "agent.js", args: argv("group", "new", GROUP, "--name", NAME, "--members", AGENT_IDS) },
      { script: "agent.js", args: argv("group", "add", GROUP, AGENT) },
      { script: "agent.js", args: argv("group", "remove", GROUP, AGENT) },
    ],
    // On since its live check on each host (2026-12-01, spec §4.7), through the exact argv the page builds. Claude Code: an
    // agent made with New agent answered a message; one card was answered Always (its exact rule kept, and it applied from
    // the next turn) and one was denied; the Chief of Staff's agent_ask round-tripped, and a late answer, sent after the
    // 600 s wait ran out, reported back to its chat; Open in Code resumed the session in a terminal and its turn was copied
    // into the chat on exit. Codex: an agent made with --host codex answered a message, and Open in Code resumed `codex
    // resume <session>` and copied its turn on exit. Groups: one made with --members; with the Chief of Staff off, a message
    // naming nobody got the no-lead notice, and with it back on, the lead's answer in the group's own session; an @member
    // message reached that member only. Not checked live: a codex-blocked card (Codex's own automatic review approved the
    // action, so no card came), set --workdirs and stop.
    verified: true,
  },
  {
    id: "files",
    label: "Files",
    source:
      "views/files/ (FilesTab.ts, chores.ts) and data/vaultFiles.ts, data/vaultIndex.ts: a new note or a new folder (and the folders above it), " +
      "a rename or move of a file or folder (both ends), a duplicate (a file copied beside itself, a folder with what is in it), " +
      "the links in other notes rewritten to follow a rename or move, its undo, and a file or folder to the Trash",
    writes: ["**/*"],
    folders: ["**"],
    // data/vaultFiles.ts PROTECTED_PREFIXES, and every dot-path.
    except: PROTECTED,
    spawns: [],
    // files-finder D25: the acts of 2.1 (a new folder, a duplicate, rename in place, a drag of several items, Move to…,
    // the link rewrites and their undo) go through this same rule. Checked live on 2026-10-17 on a copy of a real vault
    // (6,431 files): a rename rewrote 7 links in 5 notes and left the one in brain/_index alone; ⌘Z put the name and
    // every note back byte for byte; a new folder, a file and a folder duplicated, a drag of two items and Move to…, each
    // undone with its links; both copies to the Trash. The guard refused nothing.
    verified: true,
  },
  {
    id: "notes",
    label: "Notes",
    source: "the app's own note editor (obsidian-compat/src/noteEditor.ts), not the HUD: saves of a Markdown note open in the note pane",
    scope: "editor",
    writes: ["**/*.md"],
    // Written only by the runtime's scripts (brain/_index), vendored (brain/scripts), or not notes at all.
    except: PROTECTED,
    spawns: [],
    verified: true,
  },
  {
    id: "local",
    label: "Local engine",
    source: "views/SettingsTab.ts (Settings ▸ Local engine: Pull the model), data/localEngine.ts (local-first A8, A13, A18)",
    // `aos local pull` downloads this Mac's model and the embedder through Ollama (its /api/pull): it writes nothing in
    // the vault; the models land in Ollama's own store.
    writes: [],
    spawns: [{ script: "cli/aos.js", args: /^local pull$/ }],
    // Added in 2.0. Checked live on 2026-10-16: Settings ▸ Local engine ▸ Pull the model on a real 1.9 vault pulled the
    // model and the embedder through this rule.
    verified: true,
  },
  {
    id: "migrate",
    label: "Go local",
    source: "ui/GoLocalCard.ts (the launch sequence's Go local card, ui/launchSequence.ts) and views/SettingsTab.ts (Settings ▸ Local engine: Go local…, Undo) (local-first A9, tour C11); ui/ImportSheet.ts with data/importer.ts (the launch sequence's Import sheet: its dry run, Import, Not now; install-import B12)",
    // `aos migrate local-first` (cli/migrations.js) writes through the runtime, never the page: provider and ai.* in
    // agenticos.json and brain/config.json (persona.model and persona.codexModel too with --chief), brain/routines/tick.md
    // only while it is a file a release shipped, its backup under brain/_index/migrations/, brain/_index/migrations.json,
    // a notification when tick.md was kept, and the installed schedules re-rendered. `aos migrate import --apply` runs
    // the import as the `import` surface's `aos import` does (the same writes, the proposals in --accept created) and
    // records it; `--decline` records the choice; the sheet's dry run writes nothing.
    writes: [],
    spawns: [
      { script: "cli/aos.js", args: /^migrate local-first (--apply( --chief)?|--decline|--undo) --json$/ },
      { script: "cli/aos.js", args: migrateImportApply },
      { script: "cli/aos.js", args: /^migrate import --decline --json$/ },
      { script: "cli/aos.js", args: /^import --from all --dry-run --json$/ },
    ],
    // Added in 2.0. Checked live on 2026-10-16 on a real 1.9 vault: the launch sequence's Go local (with the Chief of
    // Staff) and Import sheet, then Settings ▸ Local engine ▸ Undo and Go local again, each backed up and recorded. With
    // the surface off (an AOS_APP_WRITE run without it), the card names the commands for the Code tab.
    verified: true,
  },
  {
    id: "import",
    label: "Import",
    source: "data/importer.ts (views/settings/ImportPanel.ts: Settings ▸ Import's Import again and Import older history; the launch sequence's Import sheet runs through the migrate surface instead), data/importModel.ts importArgs (install-import B4, B7, B9)",
    // The runtime writes, never the page (cli/import.js → brain/scripts/lib/import/): memories with `reviewed: false` and
    // their MEMORY.md lines, brain/_index/import-state.json and mcp-servers.json, the workspaces named in --accept, and the
    // import-digest routine turned on and scheduled. It reads the hosts' own folders and never writes a host's config;
    // its model calls are the local engine's alone (B15).
    writes: [],
    spawns: [{ script: "cli/aos.js", args: importArgv }],
    // Added in 2.0. Checked live on 2026-10-16: Settings ▸ Import ▸ Import again on a real vault, per host, nothing
    // written twice. (The setup wizard's step runs main's own job, not this surface.)
    verified: true,
  },
  {
    id: "hosts",
    label: "Hosts",
    source: "views/settings/HostsPanel.ts (Settings ▸ Hosts: Add Claude Code, Add Codex), data/hostsState.ts (install-import B2)",
    // `aos hosts add <host>` (cli/hosts.js) writes through the runtime: agenticos.json's host on, that host's plugin (or
    // Codex's direct wiring) through its own CLI, its fast import phases, for the first host the Chief of Staff (persona/
    // and its routines, from the vault template) with its duties scheduled, the installed schedules re-rendered. It refuses,
    // writing nothing, when the CLI is missing or signed out. The status check it follows is a background read (above).
    writes: [],
    spawns: [{ script: "cli/aos.js", args: argv("hosts", "add", /claude|codex/) }],
    // Added in 2.0; off by default until a live check adds a host through it.
    verified: false,
  },
  {
    id: "mcp",
    label: "MCP servers",
    source: "views/ConnectorsTab.ts (a server's sheet: Copy to <host>; Skills had it before 2.2), data/mcpServers.ts (copyArgs)",
    // `aos mcp copy` (cli/mcp.js, install-import B6): the dry run writes nothing and the page shows its command before the
    // confirm; the copy names the dry run's hash, reads the server's config from the source host's own file, backs the
    // target host's config file up outside the vault (~/.local/share/unidex/backups/mcp/, which the page never reads),
    // writes it only through that host's CLI (`claude mcp add-json --scope user`, `codex mcp add`), and lists both hosts
    // again into brain/_index/mcp-servers.json. The page writes nothing itself.
    writes: [],
    spawns: [
      { script: "cli/aos.js", args: argv("mcp", "copy", MCP_NAME, "--to", /claude|codex/, "--dry-run", "--json") },
      // The copy itself only with the dry run's hash (cli/mcp.js planHash), so it runs what the confirm showed.
      { script: "cli/aos.js", args: argv("mcp", "copy", MCP_NAME, "--to", /claude|codex/, "--expect", /[0-9a-f]{64}/, "--json") },
    ],
    // Added in 2.0. Checked live on 2026-10-16 on a real install with both hosts: a server copied each way (Claude Code
    // to Codex, Codex to Claude Code), each target file backed up first and changed only by that one server.
    verified: true,
  },
  {
    id: "mcp-manage",
    label: "MCP server changes",
    source: "views/ConnectorsTab.ts (a server's sheet: Park, Turn on, Remove; the header's Add server), views/connectors/addSheet.ts, data/mcpManage.ts (hostArgs, addArgs)",
    // `aos mcp park|unpark|remove|add` (cli/mcp.js, connectors-tab D16–D18, D21). A surface of its own rather than more
    // rules on `mcp`, so the copy, on by default since its live check, stays on while these stay off until theirs. Each
    // is the dry run, which writes nothing and whose command, file, backup and stash the confirm shows, then the real
    // run naming the dry run's hash: under the per-host lock, the host's config file backed up outside the vault, park's
    // exact entry saved 0600 in ~/.local/share/unidex/parked/mcp/ (which the page never reads), the config written only
    // through the host's own CLI (`claude mcp remove|add-json --scope user`, `codex mcp remove|add`), then listed again.
    // Add takes secrets as variables' names alone. The page writes nothing itself.
    writes: [],
    spawns: [
      { script: "cli/aos.js", args: argv("mcp", /park|unpark|remove/, MCP_NAME, "--host", /claude|codex/, "--dry-run", "--json") },
      { script: "cli/aos.js", args: argv("mcp", /park|unpark|remove/, MCP_NAME, "--host", /claude|codex/, "--expect", /[0-9a-f]{64}/, "--json") },
      { script: "cli/aos.js", args: mcpAdd },
    ],
    // Added in 2.2; on by default since its live check on 2026-10-24 parked and turned on, removed and added a server on each host.
    verified: true,
  },
  {
    id: "proposals",
    label: "Instruction proposals",
    source: "main/ipc/proposals.ts for views/ProposalsTab.ts: the app-bundled applier accepts a reviewed digest and one-use token, validates exact paths and hashes, and applies or restores an instruction change",
    scope: "main",
    writes: ["persona/ledger.jsonl", "persona/proposals/*.md", "persona/IDENTITY.md", "persona/PLAYBOOK.md", "persona/duties/**", "persona/routines/**", "persona/*/IDENTITY.md", "persona/*/PLAYBOOK.md", "persona/*/duties/**", "persona/*/routines/**", "persona/*/skills/**", "persona/teams/*/TEAM.md", "brain/memory/feedback/*.md", "CLAUDE.md", "AGENTS.md", "AGENTICOS.md"],
    spawns: [],
    // Checked by the Proposals Electron fixture: preview, apply, and Undo run through the real main bridge.
    verified: true,
  },
  {
    id: "computer",
    label: "Computer",
    source: "main/computer (the bridge socket; notify.ts's ask notices, posted by main/services/hosts.ts postComputerNotice)",
    // agent-computer D26: main runs the computer only while this surface is on: the bridge (D18) starts with it and stops
    // without it, and so do the ask notices' posts. `computer.enabled` is the person's switch inside it (D25). On by
    // default since its live check per host (2026-11-08: a Chat turn and a Code session each on Claude Code 2.1.318 and
    // Codex 0.167.0 opened a page, snapshotted it, met the ask card, and Deny and Allow once held). D27: an ask raised while the pane does not show its
    // computer posts one Notifications item, `notify.js post` from computer at level info (the app shows its own desktop
    // notification, so the runtime raises none). The title is the ask's notice, wholly app-written (its labels, the
    // action's kind, the site's host: I1), never the card's title, which can quote the page's name for the control; the
    // body is app-written and comes on stdin; the ask's detail is never posted. The page writes nothing.
    writes: ["brain/notifications/*/*.md"],
    folders: ["brain/notifications", "brain/notifications/*"],
    scope: "main",
    spawns: [
      { script: "notify.js", args: argv("post", "--from", "computer", "--level", "info", "--title", NOTICE_TITLE, "--body-file", "-") },
    ],
    verified: true,
  },
  {
    id: "code",
    label: "Code chat",
    source: "main/services/code-mirror.ts and code-images.ts (the code:* calls, for the Code tab's chat view; spec 2026-11-09-code-chat): main runs the runtime's lib/sessions.js mirror, one follower per agent terminal and one run for a past conversation the person opens; the page names a host, a session id and a terminal key, never a path or an argument. The composer's images (code:save-image, C7) are saved by main into the app's own data folder, at a path main picks",
    // code-chat R13: main runs the mirror only while this surface is on (followers start with a terminal and die with it,
    // at unfollow and at quit); the page reads the caches it writes through the vault's read scope and writes nothing.
    // C13: code:save-image is this surface's too; it writes outside the vault (<userData>/code-images), so no vault write
    // is listed for it. On by default since its live check on each host, 2026-11-10, with Claude Code 2.1.322 and
    // codex-cli 0.167.0 in the dev app: the chat followed turns (a Codex session that starts after its startup dialogs
    // too), /clear and /new re-targeted it, approval cards answered No and Yes, Send held under a card and after a /model
    // sent a moment before, the status line matched the terminal, Resume reopened a closed conversation, ⌘J kept the
    // process, the model chip restarted the same conversation, Diff showed the branch and kept its scroll, and pasted images
    // reached each TUI as [Image #N]. The fixes it found are in the same release (code-chat R61–R73).
    scope: "main",
    // remove-sessions D11: the catalog of each host's models and commands (hosts:catalog, for the composer and Routines),
    // which main answers whichever surfaces are on (services/hosts.ts); it was the Sessions surface's until that went.
    writes: ["brain/_index/code/*.jsonl", "brain/_index/code/*.claim.json", "brain/_index/host-catalog.json"],
    folders: ["brain/_index/code"],
    spawns: [
      { script: "lib/sessions.js", args: argv("catalog") },
      { script: "lib/sessions.js", args: argv("catalog", "--refresh") },
      { script: "lib/sessions.js", args: argv("mirror", "--host", /claude|codex/, "--id", MIRROR_ID, "--terminal", TERMINAL_KEY, "--follow") },
      { script: "lib/sessions.js", args: argv("mirror", "--host", /claude|codex/, "--cwd", MIRROR_CWD, "--since", MIRROR_SINCE, "--terminal", TERMINAL_KEY, "--follow") },
      // R18: a Codex terminal whose conversation the deck knows starts on that rollout, then follows its folder.
      { script: "lib/sessions.js", args: argv("mirror", "--host", /codex/, "--id", MIRROR_ID, "--cwd", MIRROR_CWD, "--since", MIRROR_SINCE, "--terminal", TERMINAL_KEY, "--follow") },
      { script: "lib/sessions.js", args: argv("mirror", "--host", /claude|codex/, "--id", MIRROR_ID, "--once") },
    ],
    verified: true,
  },
];

export const SURFACE_IDS: readonly string[] = SURFACES.map((s) => s.id);

/** `AOS_APP_WRITE` or the saved setting → the surfaces it names (`all` names every one) and the ids it did not recognise. */
export function parseSurfaces(spec: string | readonly string[] | null | undefined): { ids: string[]; unknown: string[] } {
  const parts = (typeof spec === "string" ? spec.split(",") : [...(spec ?? [])]).map((s) => String(s).trim()).filter(Boolean);
  const unknown = parts.filter((p) => p !== "all" && !SURFACE_IDS.includes(p));
  const ids = parts.includes("all") ? [...SURFACE_IDS] : SURFACE_IDS.filter((id) => parts.includes(id));
  return { ids, unknown };
}

/**
 * A path as macOS's default disk (APFS: case-insensitive, normalization-insensitive) compares names: decomposed, case
 * folded (lower, upper, lower, so U+017F LONG S, the Kelvin sign, ß and the ﬁ ligature fold as they do there), then
 * recomposed. Where it differs from the disk it is coarser (dotless ı folds to i), so a check that refuses a folded path
 * refuses every spelling the disk opens as that path. hud/src/data/vaultFiles.ts foldPath is its twin.
 */
export function foldPath(p: string): string {
  return p.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

/** Compiles a vault-relative glob to an anchored, case-sensitive RegExp over `/`-separated paths. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith("/**", i) && i + 3 === glob.length) { re += "(?:/.*)?"; i += 2; }
    else if (glob.startsWith("**/", i)) { re += "(?:.*/)?"; i += 2; }
    else if (glob.startsWith("**", i)) { re += ".*"; i += 1; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** The folders a file matching `glob` could live in: one pattern per leading run of its segments. */
function folderPatterns(glob: string): RegExp[] {
  const segs = glob.split("/");
  const out: RegExp[] = [];
  for (let i = 1; i < segs.length; i++) {
    out.push(globToRegExp(segs.slice(0, i).join("/")));
    if (segs[i - 1] === "**") break; // its pattern already spans every depth below
  }
  return out;
}

/**
 * An exception, matched against folded paths (foldPath) and across any character but `/`, line breaks included: it fails
 * closed, refusing every spelling of the paths it names. An allowance stays exact (globToRegExp): the page names files
 * as the disk spells them, and on a case-sensitive disk another spelling is another file.
 */
function exceptRegExp(glob: string): RegExp {
  return new RegExp(globToRegExp(foldPath(glob)).source, "s");
}

const PROTECTED_RE = PROTECTED.map(exceptRegExp);
const RUNTIME_FOLDED = RUNTIME_FOLDERS.map(foldPath);

/** A surface's rules, compiled: what it may write, the folders it may create, less what it never touches. */
interface Compiled { files: RegExp[]; folders: RegExp[]; except: RegExp[] }
const compile = (s: Surface): Compiled => ({
  files: s.writes.map(globToRegExp),
  folders: [...s.writes.flatMap(folderPatterns), ...(s.folders ?? []).map(globToRegExp)],
  except: (s.except ?? []).map(exceptRegExp),
});

/**
 * Whether a write `r` admits at `rel` stays clear of what `r` never touches, at `rel` and at every other place the disk
 * puts it (`real`: where main resolves it, links followed). A place other than `rel` itself is also kept out of the
 * protected folders whatever `r` allows: a link may lead into a normal folder, never into those.
 */
function clear(r: Compiled, rel: string, real: readonly string[]): boolean {
  const f = foldPath(rel);
  if (r.except.some((re) => re.test(f))) return false;
  return real.map(foldPath).every((g) => !r.except.some((re) => re.test(g)) && (g === f || !PROTECTED_RE.some((re) => re.test(g))));
}
const writesFile = (rules: readonly Compiled[], rel: string, real: readonly string[]): boolean =>
  rules.some((r) => r.files.some((re) => re.test(rel)) && clear(r, rel, real));
/** Whether a vault path is, or holds, a runtime folder, in any spelling. */
const holdsRuntime = (rel: string): boolean => { const f = foldPath(rel); return RUNTIME_FOLDED.some((r) => r === f || r.startsWith(`${f}/`)); };

function matches(rule: ArgRule, list: readonly string[]): boolean {
  return typeof rule === "function" ? rule(list) : rule.test(list.join(" "));
}

/**
 * The enabled surfaces' rules over vault-relative, `/`-separated paths (no leading `/`, no `..`). Each check takes the
 * path as asked for and, from main, `real`: the vault paths the disk resolves it to (empty where nothing can be resolved,
 * as in the page).
 */
export class SurfaceRules {
  /** The enabled surfaces, in table order. */
  readonly surfaces: readonly Surface[];
  private readonly hud: Compiled[];
  private readonly editor: Compiled[];
  private readonly spawns: readonly SpawnRule[];

  constructor(enabled: readonly string[] = [], table: readonly Surface[] = SURFACES) {
    this.surfaces = table.filter((s) => enabled.includes(s.id));
    const hud = this.surfaces.filter((s) => (s.scope ?? "hud") === "hud");
    this.hud = hud.map(compile);
    this.editor = this.surfaces.filter((s) => s.scope === "editor").map(compile);
    this.spawns = [...BACKGROUND, ...hud.flatMap((s) => s.spawns)];
  }

  get ids(): string[] { return this.surfaces.map((s) => s.id); }

  /** Whether an enabled HUD surface may create, change or remove this vault path. */
  canWrite(rel: string, real: readonly string[] = []): boolean { return writesFile(this.hud, rel, real); }

  /** Whether this folder may be created: a HUD surface may write it, or a file it may write could live in it. */
  canMakeFolder(rel: string, real: readonly string[] = []): boolean {
    return this.canWrite(rel, real) || this.hud.some((r) => r.folders.some((re) => re.test(rel)) && clear(r, rel, real));
  }

  /** Whether the app's note editor may save this vault path (an enabled editor surface, Notes). */
  canSave(rel: string, real: readonly string[] = []): boolean { return writesFile(this.editor, rel, real); }

  /**
   * Whether this path may be moved or sent to the Trash with everything under it: a HUD surface may write it, and it
   * is not, and holds no, runtime folder (moving `brain` would take brain/scripts with it), however it is spelled or
   * wherever the disk resolves it.
   */
  canMoveTree(rel: string, real: readonly string[] = []): boolean {
    return this.canWrite(rel, real) && ![rel, ...real].some(holdsRuntime);
  }

  /** Whether `node <vault>/brain/scripts/<script> args…` is a background refresh or an enabled surface's command. */
  canRunScript(script: string, args: readonly string[]): boolean {
    return this.spawns.some((r) => r.script === script && matches(r.args, args));
  }

  /** Whether the program `bin` (a file name) with these arguments is an enabled surface's command. */
  canRunProgram(bin: string, args: readonly string[]): boolean {
    return this.spawns.some((r) => r.bin !== undefined && r.bin === bin && matches(r.args, args));
  }
}
