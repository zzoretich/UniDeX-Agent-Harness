// agentWriter.ts — what the Agents tab runs (spec 2026-11-29-agents-chat §4.2, §4.7, §4.8): `aos agent`, the vendored
// brain/scripts/agent.js, through runAos with its `cli` override, behind the agent-chat write surface
// (app/src/shared/surfaces.ts), which admits each verb in one form and one order. The tab never writes a thread or a
// control file itself: the runtime appends the rows, and the file event re-renders. Pure argument builders, each throwing
// on a value the surface would refuse (so what the runtime refuses is a real refusal, never a line the app would not
// run; the runtime checks every value again), plus one runner, so tests drive the real agent.js against a fixture vault.
import * as path from "path";
import { failureText, runAos, runAosJson } from "./aosRun";
import type { AosRunOptions, AosResult, AosJsonResult, SpawnFn } from "./aosRun";
import type { AgentHost } from "./agents";
import { AGENT_ID_RE, CHOICES, GROUP_ID_RE, PERSONA_ID, type Choice } from "./agentThreads";
import { shq } from "./teams";

/** The vendored agent CLI, relative to the vault (`aos upgrade` copies brain/scripts). */
export const AGENT_CLI = "brain/scripts/agent.js";

export interface AgentRunner {
  /** `o.timeoutMs`: how long to wait before the child is stopped, when not runAos's 60 s (decide's DECIDE_TIMEOUT_MS). */
  run(args: string[], o?: { timeoutMs?: number }): Promise<AosResult>;
  json<T>(args: string[]): Promise<AosJsonResult<T>>;
}

/** Runs agent.js in the vault (or `o.cli`, for tests) with AOS_VAULT and AOS_CONFIG pinned, as runAos does. */
export function agentRunner(o: AosRunOptions, spawnFn?: SpawnFn): AgentRunner {
  const opts = { ...o, cli: o.cli ?? path.join(o.vault, AGENT_CLI) };
  return {
    run: (args, ro) => runAos(args, ro?.timeoutMs ? { ...opts, timeoutMs: ro.timeoutMs } : opts, spawnFn),
    json: <T>(args: string[]) => runAosJson<T>(args, opts, spawnFn),
  };
}

/**
 * How long a card's answer may take before the page stops waiting (and stops the child). A routine card's Create runs
 * `aos routines new` and then a whole `aos routines sync` inside `decide` (lib/agent-approve.js decideRoutine), whose
 * launchctl or crontab calls have no time limit of their own, and an instructions card's waits for duty-guard's lock
 * (applyInstructions): runAos's 60 s could stop either half-way, after the card is answered. The app's main process sets
 * no limit on a spawn, so this is the one that counts.
 */
export const DECIDE_TIMEOUT_MS = 10 * 60_000;

/** The app's refusal of a spawn no enabled write surface admits (main/policy, through the bridge). */
const SURFACE_OFF = /no write surface that allows it is on/;
/** New agent with the Agents chat surface off (a read-only app, or AOS_APP_WRITE without agent-chat): the command for a
 *  terminal, never the name typed. */
export const NO_AGENT_NEW = "Making agents is off in this app. In a terminal, run aos agent new <id> --name <text> [--host claude|codex].";
/** New group with the Agents chat surface off: the command for a terminal, never the name typed. */
export const NO_GROUP_NEW = "Changing groups is off in this app. In a terminal, run aos agent group new <g> --name <text> [--members <a,b>].";
/** Turn on with the Agents chat surface off. */
export const NO_PERSONA_ON = "Turning the Chief of Staff on is off in this app. In a terminal, run aos persona on.";

/** A message body longer than this is cut, with "…", in the line that names the command for a terminal. */
const BODY_SHOWN = 40;
/** What a terminal's shell takes as one word without quotes. */
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** The line for a refused `aos agent` verb with the Agents chat surface off (T8): the command as the tab built it, for a
 *  terminal. The text of a message (what follows `--`) is one line and at most BODY_SHOWN characters, cut with "…". */
export function surfaceOffLine(args: readonly string[]): string {
  const dashes = args.indexOf("--");
  const words = args.map((a, i) => {
    if (dashes < 0 || i <= dashes) return a;
    const one = a.replace(/\s+/g, " ").trim();
    return one.length > BODY_SHOWN ? `${one.slice(0, BODY_SHOWN - 1).trimEnd()}…` : one;
  });
  return `Agent chat is off in this app. In a terminal: aos agent ${words.map((w) => (PLAIN_WORD.test(w) ? w : shq(w))).join(" ")}`;
}

/** The one line to show for a failed `aos agent` run: its own `agent: …` message (a refusal's reason), else why it did
 *  not run; a vault whose runtime has no agent.js yet asks for aos upgrade. When the app's surface refuses the spawn, the
 *  line says so and names the command for a terminal: for `verb` "new" (or "group", New group) a form with placeholders,
 *  for any other verb the command as the tab built it (`args`; surfaceOffLine). */
export function agentFailure(r: AosResult, verb?: string, args?: readonly string[]): string {
  if (r.timedOut) return "aos agent did not answer in time";
  const off = SURFACE_OFF.test(`${r.error ?? ""}\n${r.stderr}`);
  if (verb === "new" && off) return NO_AGENT_NEW;
  if (verb === "group" && off) return NO_GROUP_NEW;
  if (off && args?.length) return surfaceOffLine(args);
  if (r.error) return `could not run aos agent: ${r.error}`;
  if (/Cannot find module|MODULE_NOT_FOUND/.test(r.stderr)) return "This vault's runtime has no aos agent yet: run aos upgrade";
  const lines = r.stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  const own = lines.find((l) => /^agent: /.test(l));
  return (own ?? lines[0] ?? `aos agent exited ${r.code}`).replace(/^agent: (refused: )?/, "");
}

/** The lowercase hex SHA-256 of a card's body exactly as the row holds it and the card renders it: its UTF-8 bytes, no
 *  trimming or normalising (Web Crypto). What an instructions or routine card's Allow names as --expect. */
export async function bodyHash(body: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ── the surface's argument kinds (surfaces.ts AGENT, MSG, CARD, RULE, HEX64, NAME, WORKDIR) ──

/** A message: one argument after `--`, at most this many characters. */
export const MSG_MAX = 8000;
/** A card id as lib/agent-approve.js mints one (`c_` and lowercase base 36). */
export const CARD_ID_RE = /^c_[0-9a-z]{6,32}$/;
/** The rule an Always card shows (agent-approve.js RULE_RE), on one line. */
export const RULE_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,199}(?:\([^\0\n\r\u2028\u2029]*\))?$/;
/** The lowercase hex SHA-256 of the text an instructions or routine card rendered, which its Allow names. */
export const HEX64_RE = /^[0-9a-f]{64}$/;
/** A New agent's name is at most this many characters (lib/agent-run.js NAME_MAX; the surface's NAME rule shares it). */
export const NAME_MAX = 60;
/** The characters a name never holds: control characters and the line separators, as one regex class body. */
const CONTROL = String.raw`\0-\x1f\x7f-\x9f\u2028\u2029`;
/** A character a name never holds (CONTROL). */
export const NAME_CONTROL_RE = new RegExp(`[${CONTROL}]`);
/** A New agent's name: one line of 1 to NAME_MAX characters, no control or line separator, no space or dash first. */
export const NAME_RE = new RegExp(`^[^\\s\\-${CONTROL}][^${CONTROL}]{0,${NAME_MAX - 1}}$`);
/** A working folder: vault-relative, no "." or ".." segment, not led by "/", "~" or "-", no comma, NUL or line break, not
 *  led or ended by white space. */
const WORKDIR = String.raw`(?![~\s-])(?!\.\.?(?:[/,]|$))[^/,\0\n\r\u2028\u2029]+(?:/(?!\.\.?(?:[/,]|$))[^/,\0\n\r\u2028\u2029]+)*(?<!\s)`;
export const WORKDIR_RE = new RegExp(`^(?:${WORKDIR})$`);

/** Ids `aos agent new` never makes (lib/agent-run.js RESERVED_IDS): the Chief of Staff's, the names the vault reads as
 *  instructions under persona/agents/, the runtime's folders under persona/, and `everyone` (a group's @everyone). */
export const RESERVED_IDS: readonly string[] = ["persona", "duties", "routines", "skills", "identity.md", "playbook.md", "teams", "agents", "groups", "everyone"];
/** Each host's built-in agents (lib/agent-translate.js RESERVED), which `new` refuses too. */
export const BUILT_IN_NAMES: readonly string[] = [
  "general-purpose", "explore", "plan", "statusline-setup", "claude-code-guide", "output-style-setup", // Claude Code
  "default", "worker", "explorer", // Codex
];

function arg(re: RegExp, v: unknown, what: string): string {
  if (typeof v !== "string" || !re.test(v)) throw new Error(`Not ${what} the Agents tab can pass to aos agent: ${JSON.stringify(String(v ?? "").slice(0, 60))}`);
  return v;
}
const agentArg = (id: string): string => arg(AGENT_ID_RE, id, "an agent id");

/** lib/skill-translate.js codexName: lowercase letters, digits and hyphens, at most 64 ("" when nothing is left). */
function codexName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
}
/** An id `new` takes (lib/agent-manage.js newAgent): both hosts load an agent by its name, so lowercase letters, digits
 *  and hyphens; never reserved or a host's built-in agent's. */
const newIdOk = (id: string): boolean =>
  AGENT_ID_RE.test(id) && codexName(id) === id && !RESERVED_IDS.includes(id) && !BUILT_IN_NAMES.includes(id);

// ── the verbs ──

/** `list --json`: the live state of every chat (agentThreads parseLive); a background read, whatever surface is on. */
export const LIST_ARGS = ["list", "--json"];

/** A message from the user: the box's surrounding white space dropped, one argument after `--`, never --from or --ref. */
export function sendArgs(id: string, text: string): string[] {
  const t = String(text ?? "").trim();
  if (!t) throw new Error("Nothing to send");
  if (t.length > MSG_MAX) throw new Error(`A message is at most ${MSG_MAX} characters`);
  return ["send", agentArg(id), "--", t];
}

/**
 * A card's answer: allow or deny; always with the rule the card showed (`rule`); an instructions or routine card's
 * allow with the SHA-256 of the text the card rendered (`expect`, computed by the view).
 */
export function decideArgs(id: string, card: string, choice: Choice, o: { rule?: string | null; expect?: string | null } = {}): string[] {
  const head = ["decide", agentArg(id), arg(CARD_ID_RE, card, "a card id")];
  if (!(CHOICES as readonly string[]).includes(choice)) throw new Error(`A card is answered allow, always or deny, not ${String(choice)}`);
  if (choice === "always") {
    if (o.expect != null) throw new Error("Always keeps a rule; only an instructions or routine card's Allow names a hash");
    return [...head, "always", "--rule", arg(RULE_RE, o.rule, "the rule an Always card shows")];
  }
  if (o.rule) throw new Error("Only Always names a rule");
  if (o.expect != null) {
    if (choice !== "allow") throw new Error("Only Allow names the hash of the text it approves");
    return [...head, "allow", "--expect", arg(HEX64_RE, o.expect, "a lowercase hex SHA-256")];
  }
  return [...head, choice];
}

/** The agent's working folders (D24): each trimmed, without a trailing slash, once; none clears them. */
export function setWorkdirsArgs(id: string, dirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of dirs) {
    const d = String(raw ?? "").trim().replace(/(.)\/+$/, "$1");
    if (!d) continue;
    arg(WORKDIR_RE, d, "a working folder");
    if (!out.includes(d)) out.push(d);
  }
  return ["set", agentArg(id), "--workdirs", out.join(",")];
}

export function stopArgs(id: string): string[] { return ["stop", agentArg(id)]; }

/** New agent (§4.8, D18): an id `new` takes (agentIdFrom), the name as typed, trimmed, and the host only when given. */
export function newAgentArgs(id: string, name: string, host?: AgentHost | null): string[] {
  if (!newIdOk(id)) throw new Error(`Not an id aos agent new takes: ${JSON.stringify(String(id).slice(0, 60))}`);
  const n = arg(NAME_RE, String(name ?? "").trim(), "an agent's name");
  if (host != null && host !== "claude" && host !== "codex") throw new Error(`An agent runs on claude or codex, not ${String(host)}`);
  return ["new", id, "--name", n, ...(host ? ["--host", host] : [])];
}

/** Open in Code (D29): the agent's session in a Code terminal, its turns copied into the chat when it closes. */
export function attachArgs(id: string): string[] { return ["attach", agentArg(id)]; }

/**
 * What Open in Code (and a codex-blocked card's Continue in Code) types into a Code terminal: this vault's own agent.js
 * attach with AOS_VAULT set, as teams.ts teamCommand does; the `aos` launcher is not used, since it takes the vault from
 * whichever agenticos.json the terminal's environment finds.
 */
export function attachCommand(id: string, vaultRoot: string, node: string): string {
  return `AOS_VAULT=${shq(vaultRoot)} ${shq(node)} ${shq(path.join(vaultRoot, AGENT_CLI))} ${attachArgs(id).map(shq).join(" ")}`;
}

/** The id a New agent's name makes before `new`'s own refusals: ASCII lowercase words joined by `-`, at most 64
 *  characters, "" when nothing is left (an emoji-only name). */
export function idFromName(name: string): string {
  return codexName(String(name ?? "").normalize("NFKD").replace(/[^\x00-\x7f]/g, ""));
}

/** What a New agent's or a New group's name makes, and the first thing in it the runtime would refuse: the name trimmed,
 *  the id made from it (idFromName; null when none is left or it is reserved), and why Create is off, or null. One rule
 *  for both dialogs (fix F3), as `aos agent new` and `aos agent group new` share NAME_MAX, the NAME rule and the reserved
 *  ids; each dialog adds only its own tail (a host's built-in names and the hosts; the ids agents and groups hold). */
export function nameRule(raw: string, noun: "agent" | "group"): { name: string; id: string | null; reason: string | null } {
  const name = String(raw ?? "").trim();
  const made = idFromName(name);
  const off = (reason: string, id: string | null = made || null) => ({ name, id, reason });
  if (!name) return off(`Name the ${noun}: its id is made from the name.`, null);
  if (name.length > NAME_MAX) return off(`A name is at most ${NAME_MAX} characters.`);
  if (NAME_CONTROL_RE.test(name)) return off("A name is one line, with no control character.");
  if (name.startsWith("-")) return off("A name cannot start with -.");
  if (!NAME_RE.test(name)) return off("This name cannot be used: start it with a letter or a digit.");
  if (!made) return off(`No ${noun} id can be made from this name: put a letter (a–z) in it.`, null);
  if (RESERVED_IDS.includes(made)) return off(`${made} is a name the runtime keeps for itself: pick another.`, null);
  return { name, id: made, reason: null };
}

/** A New agent's id from its name (idFromName); null when nothing is left or the id is one `new` refuses by name
 *  (reserved, or a host's built-in agent's). */
export function agentIdFrom(name: string): string | null {
  const id = idFromName(name);
  return id && newIdOk(id) ? id : null;
}

/** What a New agent says first, sent once `new` has made it (D18, §4.8): `new` starts no turn, and the agent's stub
 *  answers its first message by asking for its job. */
export const NEW_AGENT_HELLO = "Hello. I just made you in the Agents tab: ask me what your job is.";

// ── group chats (spec §4.6, D14; rulings H2-H4): the agent-chat surface's group forms, one each ──

export { GROUP_ID_RE };
const groupArg = (g: string): string => arg(GROUP_ID_RE, g, "a group id");
/** A group's member: an agent id, never the lead (the Chief of Staff leads every group, never a member) nor `everyone`
 *  (which @everyone means), and no comma (a member list is comma-separated). */
function memberArg(id: string): string {
  const m = agentArg(id);
  if (m === PERSONA_ID) throw new Error("The Chief of Staff leads every group: it is never a member to add or remove");
  if (m.toLowerCase() === "everyone") throw new Error("everyone is reserved: @everyone means the whole group");
  return m;
}

/** The composer's message to a group (H2): always from the user; the runtime routes it (an @mention to that member, else
 *  the lead). The box's surrounding white space dropped, one argument after `--`. */
export function groupSendArgs(g: string, text: string): string[] {
  const t = String(text ?? "").trim();
  if (!t) throw new Error("Nothing to send");
  if (t.length > MSG_MAX) throw new Error(`A message is at most ${MSG_MAX} characters`);
  return ["send", "--group", groupArg(g), "--from", "user", "--", t];
}

/** New group (H4): an id `group new` takes (groupIdFrom), the name as typed, trimmed, and its members, each once, only
 *  when there are some. */
export function newGroupArgs(g: string, name: string, members: readonly string[]): string[] {
  if (!groupIdOk(g)) throw new Error(`Not an id aos agent group new takes: ${JSON.stringify(String(g).slice(0, 60))}`);
  const n = arg(NAME_RE, String(name ?? "").trim(), "a group's name");
  const list: string[] = [];
  for (const m of members) if (!list.includes(memberArg(m))) list.push(m);
  return ["group", "new", g, "--name", n, ...(list.length ? ["--members", list.join(",")] : [])];
}

/** The group panel's Add and Remove (H3): one member each; the lead is never either. */
export function groupAddArgs(g: string, id: string): string[] { return ["group", "add", groupArg(g), memberArg(id)]; }
export function groupRemoveArgs(g: string, id: string): string[] { return ["group", "remove", groupArg(g), memberArg(id)]; }

/** An id `group new` takes by name (lib/agent-groups.js newGroup): a group id's shape, never reserved. Whether an agent or
 *  another group has it is the dialog's to say (it knows them) and the runtime's to refuse. */
const groupIdOk = (g: string): boolean => GROUP_ID_RE.test(g) && !RESERVED_IDS.includes(g);

/** A New group's id from its name, as a New agent's (idFromName); null when nothing is left or the id is reserved. */
export function groupIdFrom(name: string): string | null {
  const id = idFromName(name);
  return id && groupIdOk(id) ? id : null;
}


// ── the Chief of Staff off (D19, §4.8): the hero's Turn on and Set up… ──

/** Turn on: `aos persona on` (the vendored aos CLI through runAos), which removes persona/DISABLED. */
export const PERSONA_ON_ARGS: readonly string[] = ["persona", "on"];
/** Set up…: the interview, typed into a Code terminal (WorkbenchView.runInTerm), as Proposals' setup line names it. */
export const PERSONA_SETUP_COMMAND = "aos persona";

/** The one line to show for a failed Turn on: the app's surface refusal says how to run it in a terminal, anything
 *  else is the aos CLI's own words (aosRun failureText). */
export function personaOnFailure(r: AosResult): string {
  if (!r.timedOut && SURFACE_OFF.test(`${r.error ?? ""}\n${r.stderr}`)) return NO_PERSONA_ON;
  return failureText(r);
}
