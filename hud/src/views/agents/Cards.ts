// Cards.ts — a card in an agent's chat (spec 2026-11-29-agents-chat §4.1, §4.3, D11, D12, D13, D18, D28): an approval
// (Allow once · Always · Deny), an agent's drafted instructions (Allow · Deny), a proposed routine (Create · Deny), a
// Codex refusal (Continue in Code), or a cap that says why a turn did not run. A card is paired with its decision row by
// card id: decided, expired or moved on, it shows that outcome and no buttons. Every answer is one `aos agent decide`
// with the chat's agent id and the card's id; Always sends the rule field the card proposes, never text from the
// thread, and every Allow sends --expect with the SHA-256 of the exact body this card renders (as text, so what is seen
// is what is hashed), which the runtime checks against the body the request holds (an approval card's too: final review
// F1, so a row rewritten to show another call never gets the real one allowed). Thread text is untrusted: every title,
// body and detail is a text node. Each button carries a data-focus key (card:<id>:<choice>), and the card itself takes
// the keyboard (tabindex -1), so the tab puts focus back on it after a redraw. No runtime import of obsidian here.
import { ThreadRow, Choice } from "../../data/agentThreads";
import type { AgentLive } from "../../data/agentThreads";
import type { SessionHost } from "../../data/aosConfig";
import { RULE_RE, DECIDE_TIMEOUT_MS, attachCommand, bodyHash, decideArgs } from "../../data/agentWriter";
import { errorLine, postTime } from "../teams/ui";

/** How the chat runs `aos agent <args>`: the busy and error key, the argv, and how long to wait; `onDone` hears the
 *  verdict before the tab draws again (the composer clears its draft there). True on success. */
export type AgentRun = (key: string, args: string[], o?: { timeoutMs?: number; onDone?: (ok: boolean) => void }) => Promise<boolean>;

/** What a card needs from its chat. */
export interface CardCtx {
  /** The chat's agent id: every card in its thread is answered as its own (`decide <id> <card> …`). */
  id: string;
  now: Date;
  /** The open cards' ids (agentThreads openCards) and each answered card's decision row, by card id. */
  openCards: ReadonlySet<string>;
  decided: ReadonlyMap<string, ThreadRow>;
  /** `aos agent list --json`'s row for this agent: its session's host. */
  live: AgentLive | null;
  busy(key: string): boolean;
  error(key: string): string | null;
  run: AgentRun;
  /** Shows a refusal the page found itself (a card id the surface would not pass) under `key`. */
  fail(key: string, text: string): void;
  /** Opens a Code terminal running `command` (WorkbenchView.runInTerm); `host` is the agent it starts. */
  term(command: string, host: SessionHost): void;
  /** What attachCommand pins: this vault and the node that runs its agent.js. */
  vault: string;
  node: string;
  /** Leads a host's command so a new terminal uses the folders this app uses (teams envPrefix); usually empty. */
  hostEnv: Record<SessionHost, string>;
  /** A card in a group's chat (H2): the name of the member whose card it is (`id`). Its codex-blocked card offers no
   *  Continue in Code: Open in Code resumes an agent's own chat, never its group session. */
  inGroup?: string;
}

const KIND: Record<string, string> = {
  approval: "Approval", instructions: "Instructions", routine: "New routine", "codex-blocked": "Needs you", cap: "Did not run", agent: "New agent",
};

/** The card's answer in the order its buttons are drawn. */
const ORDER: readonly Choice[] = ["allow", "always", "deny"];

/** An instructions or routine card: its Allow approves the text it shows, so it names that text's hash. */
const hashed = (r: ThreadRow): boolean => r.type === "instructions" || r.type === "routine";

/** The rule an approval card's Always would keep: its own `rule` field, when the surface would pass it as one argument. */
function alwaysRule(r: ThreadRow): string | null {
  return typeof r.rule === "string" && RULE_RE.test(r.rule) ? r.rule : null;
}

/** The line a card shows once it is answered: who decided, what, and any note the runtime added. */
function outcome(r: ThreadRow, d: ThreadRow): string {
  const by = d.by ?? "user";
  if (by === "ended") return "Closed · the turn ended"; // its note says the same: no one denied it
  let text: string;
  if (by === "expired") text = "Expired: nothing was decided in time, so it was denied";
  else if (by === "moved-on") text = "Moved on: a new message came, so it was denied";
  else if (by === "stopped") text = "Stopped: the turn was stopped, so it was denied";
  else if (d.choice === "deny") text = "Denied";
  else if (d.choice === "always") text = `Always allowed: ${d.rule ?? r.rule ?? ""}`.trimEnd();
  else text = r.type === "instructions" ? "Allowed: the instructions are written" : r.type === "routine" ? "Created" : "Allowed once";
  return d.note ? `${text} · ${d.note}` : text;
}

/** Opens the agent's session in a Code terminal (D9, D29): this vault's agent.js attach, led by the host's folders. */
export function openInCode(ctx: Pick<CardCtx, "id" | "vault" | "node" | "hostEnv" | "term" | "fail">, host: SessionHost, key: string): void {
  let cmd: string;
  try { cmd = attachCommand(ctx.id, ctx.vault, ctx.node); } catch (e) { ctx.fail(key, e instanceof Error ? e.message : String(e)); return; }
  ctx.term(`${ctx.hostEnv.claude}${host === "codex" ? ctx.hostEnv.codex : ""}${cmd}`, host);
}

/** Answers a card: one `aos agent decide`, waited on for DECIDE_TIMEOUT_MS (a routine's Create syncs schedules). */
async function answer(r: ThreadRow, choice: Choice, ctx: CardCtx): Promise<void> {
  const card = r.card ?? "";
  const key = `card:${card}`;
  let args: string[];
  try {
    // Allow names the body it showed, on every card that shows one (the runtime refuses a body it did not request).
    if (choice === "allow" && typeof r.body === "string") args = decideArgs(ctx.id, card, "allow", { expect: await bodyHash(r.body) });
    else if (choice === "always") args = decideArgs(ctx.id, card, "always", { rule: alwaysRule(r) });
    else args = decideArgs(ctx.id, card, choice);
  } catch (e) {
    ctx.fail(key, e instanceof Error ? e.message : String(e));
    return;
  }
  await ctx.run(key, args, { timeoutMs: DECIDE_TIMEOUT_MS });
}

/** A `card` row of the chat's thread, with its outcome or its buttons. */
export function renderCard(host: HTMLElement, r: ThreadRow, ctx: CardCtx): void {
  const id = r.card ?? r.id;
  const key = `card:${id}`;
  const open = ctx.openCards.has(id);
  const d = ctx.decided.get(id) ?? null;
  const type = r.type ?? "card";
  const el = host.createDiv({
    cls: `aos-ag-card is-${type}${open ? " is-open" : ""}${d ? " is-decided" : ""}`,
    attr: { "data-card": id, role: "group", "aria-label": r.title || KIND[type] || "A card", tabindex: "-1" },
  });
  const head = el.createDiv({ cls: "aos-ag-cardhead" });
  head.createSpan({ cls: "aos-ag-cardkind", text: KIND[type] ?? "Card" });
  if (r.ts) head.createSpan({ cls: "aos-ag-time", text: postTime(r.ts, ctx.now), attr: { title: r.ts } });
  if (r.title) el.createDiv({ cls: "aos-ag-cardtitle", text: r.title });
  // The body as the row holds it, byte for byte: an instructions or routine card's Allow hashes exactly this string.
  if (typeof r.body === "string") el.createEl("pre", { cls: "aos-ag-cardbody", text: r.body });
  if (r.detail) el.createDiv({ cls: "aos-ag-carddetail", text: r.detail });
  if (r.type === "cap") return;
  if (d) { el.createDiv({ cls: "aos-ag-cardout", text: outcome(r, d) }); return; }
  if (!open) {
    if (r.type === "codex-blocked") el.createDiv({ cls: "aos-ag-cardout", text: "A later message moved on from it" });
    else if (r.type || r.actions?.length) el.createDiv({ cls: "aos-ag-cardout", text: "Expired: nothing was decided in time, so it was denied" });
    return;
  }

  const busy = ctx.busy(key);
  const acts = el.createDiv({ cls: "aos-ag-cardacts" });
  const button = (label: string, cls: string, title: string, run: () => void, focus: string): void => {
    const b = acts.createEl("button", { cls: `aos-ag-btn ${cls}`, text: label, attr: { type: "button", title, "data-focus": `card:${id}:${focus}` } });
    b.disabled = busy;
    b.addEventListener("click", () => { if (!busy) run(); });
  };
  if (r.type === "codex-blocked" && ctx.inGroup !== undefined) {
    el.createDiv({ cls: "aos-ag-cardout", text: `Codex stopped in this group's session, which Open in Code cannot resume: ask again in ${ctx.inGroup}'s own chat to go on there.` });
    return;
  }
  if (r.type === "codex-blocked") {
    const host = ctx.live?.sessionHost ?? "codex";
    button("Continue in Code", "mod-cta aos-ag-cardcta", "Resume this Codex session in a Code terminal to run the action with your approval; its turns come into this chat when the terminal closes",
      () => openInCode(ctx, host, key), "code");
    errorLine(el, ctx.error(key));
    return;
  }
  const actions = r.actions ?? [];
  const rule = hashed(r) ? null : alwaysRule(r);
  for (const choice of ORDER) {
    if (!actions.includes(choice)) continue;
    if (choice === "allow") {
      if (hashed(r) && typeof r.body !== "string") continue; // nothing is approved unseen
      const label = r.type === "routine" ? "Create" : hashed(r) ? "Allow" : "Allow once";
      const title = r.type === "routine" ? "Write this routine and schedule it, exactly as shown" : hashed(r) ? "Write these instructions, exactly as shown; the agent's next turn starts a new session" : "Allow this one call";
      button(label, "mod-cta aos-ag-cardcta", title, () => void answer(r, "allow", ctx), "allow");
    } else if (choice === "always") {
      if (!rule) continue;
      button("Always allow", "aos-ag-cardalways", `Allow this call and add ${rule} to the agent's allow list`, () => void answer(r, "always", ctx), "always");
    } else button("Deny", "aos-ag-carddeny", "Deny it: the agent hears that you said no", () => void answer(r, "deny", ctx), "deny");
  }
  if (rule && actions.includes("always")) el.createDiv({ cls: "aos-ag-cardrule", text: `Always adds ${rule} to its allow list` });
  if (busy) el.createDiv({ cls: "aos-ag-cardbusy", attr: { role: "status" }, text: r.type === "routine" ? "Creating the routine and its schedule…" : "Recording your answer…" });
  errorLine(el, ctx.error(key));
}
