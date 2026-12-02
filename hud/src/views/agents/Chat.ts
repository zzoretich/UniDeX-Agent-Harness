// Chat.ts — an agent's chat, the Agents tab's middle pane (spec 2026-11-29-agents-chat §4.1, §4.7, D6-D9, D12, D16, D17,
// D28, D29). Its head (name, what it does, Open in Code), then its thread's last rows in order (ChatTails keeps them):
// your messages, the agent's replies, its tool steps folded in runs, a handoff as an Asked pill that opens the
// receiver's thread at its ref (the receiver's side and the answer open the other end), routine and team notes, a turn
// that failed, and the cards (Cards.ts). The pending team gates shown in this chat (D16; the lead's with the Chief of
// Staff off, D32) are drawn among the rows at the time they opened, never written to the thread, and act through today's
// gate card (teams/BoardPane renderGateCard: Approve asks first and opens the lead, Redirect ❯_). Then the working line
// with Stop, and the composer (Composer.ts). Thread text is untrusted: your messages and every name are text nodes; an
// agent's reply is text too unless the tab hands `md`, the app's Markdown renderer (raw HTML escaped, DOMPurify), which
// the Code chat uses for agent output. No runtime import of obsidian here, so the chat is unit-tested in a fake DOM.
import { ThreadRow, ListRow, AgentLive, PERSONA_ID, decisions, openCards } from "../../data/agentThreads";
import type { GateCard, Team } from "../../data/teams";
import { stopArgs } from "../../data/agentWriter";
import { TeamsCtx, HOST_LABEL, errorLine, postTime } from "../teams/ui";
import { renderGateCard } from "../teams/BoardPane";
import { CardCtx, openInCode, renderCard } from "./Cards";
import { ComposerCtx, renderComposer } from "./Composer";

/** What the tab hands the chat: the agent, its rows and live state, and how to ask for a change. */
export interface ChatCtx extends Omit<CardCtx, "openCards" | "decided">, ComposerCtx {
  /** Its thread's rows as ChatTails last read them, oldest first; `more` when older ones exist. */
  rows: readonly ThreadRow[];
  more: boolean;
  /** Cards from before `rows` that no decision answers yet (ChatTails.earlier), oldest first: drawn above them (T5). */
  earlier?: readonly ThreadRow[];
  /** The pending gates drawn in this chat (agentThreads gatesFor). */
  gates: GateCard[];
  live: AgentLive | null;
  /** The step runs shown open, by their first step's row id (`steps:<id>`). */
  expanded: ReadonlySet<string>;
  /** A handoff's ref this chat was opened at: its rows are marked, and the tab scrolls to them. */
  focusRef: string | null;
  /** What the tab calls an agent by its id (its display name; the Chief of Staff's name). */
  name(id: string): string;
  /** Opens another agent's chat, at a handoff's ref. */
  open(id: string, ref?: string | null): void;
  /** Reads older rows of this chat. */
  older(): void;
  /** Opens or folds a run of steps. */
  toggle(key: string): void;
  /** The team gate card's ctx: today's gate actions for that team. */
  teamsCtx(team: Team): TeamsCtx;
  /** The app's Markdown renderer for an agent's reply; without it a reply is text. */
  md?(el: HTMLElement, text: string): void;
  /** A group's chat (GroupChat.ts): draws a speaker's avatar before its name, and its steps fold under its name. */
  speaker?(host: HTMLElement, from: string): void;
}

export type Item = { kind: "row"; row: ThreadRow } | { kind: "steps"; rows: ThreadRow[] } | { kind: "gate"; card: GateCard };

/** A `run` row the runtime wrote with no run (`from: aos`, `run: null`; a group's no-lead, max-hops, moved-on or failed
 *  note, lib/agent-groups.js aosRow): a notice, never a turn that failed. */
export const noticeRow = (r: ThreadRow): boolean => r.kind === "run" && r.phase === "end" && r.run === null && r.from === "aos";
/** A run's end the chat says something about: one that failed, or was stopped or cut short. */
const loudRun = (r: ThreadRow): boolean => r.phase === "end" && (r.status === "failed" || r.status === "killed");
/** Rows the chat draws: not decisions (their card shows them), nor a run's start or quiet end; the runtime's notices. */
const drawn = (r: ThreadRow): boolean => r.kind !== "decision" && (r.kind !== "run" || loudRun(r) || noticeRow(r));
const at = (iso: string | null): number => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : Infinity; };

/** The chat's items in order: rows, consecutive steps of one speaker as one run, and each gate before the first row after
 *  it opened. */
export function chatItems(rows: readonly ThreadRow[], gates: readonly GateCard[]): Item[] {
  const out: Item[] = [];
  const pending = [...gates].sort((a, b) => at(a.since) - at(b.since));
  let g = 0;
  for (const r of rows) {
    if (!drawn(r)) continue;
    const t = at(r.ts);
    while (g < pending.length && t !== Infinity && at(pending[g].since) <= t) out.push({ kind: "gate", card: pending[g++] });
    const last = out[out.length - 1];
    if (r.kind === "step" && last?.kind === "steps" && last.rows[0].from === r.from) last.rows.push(r);
    else out.push(r.kind === "step" ? { kind: "steps", rows: [r] } : { kind: "row", row: r });
  }
  while (g < pending.length) out.push({ kind: "gate", card: pending[g++] });
  return out;
}

/** An agent id from a row's `from`: `agent:<id>` or the id itself. */
export const agentOf = (from: string): string => (from.startsWith("agent:") ? from.slice("agent:".length) : from);

/** Who a message is from, in words: you, a routine, or an agent by its name. */
export function who(ctx: Pick<ChatCtx, "name">, from: string): string {
  if (from === "user" || !from) return "You";
  if (from.startsWith("routine:")) return `Routine ${from.slice("routine:".length)}`;
  return ctx.name(agentOf(from));
}

/** Why Open in Code cannot run now, or null (the side panel's Open in Code asks the same). */
export function openWhy(ctx: Pick<ChatCtx, "id" | "live" | "hosts" | "personaOff">): string | null {
  const l = ctx.live;
  if (ctx.id === PERSONA_ID && ctx.personaOff) return "The Chief of Staff is off";
  if (!l?.sessionHost) return "Open in Code needs its session: send it a message first";
  if (l.held) return "Its session is open in Code already";
  if (l.running) return "It is working on a turn: Open in Code once it ends, or stop it first";
  if (!ctx.hosts.includes(l.sessionHost)) return `Its conversation is a ${HOST_LABEL[l.sessionHost]} session, and ${HOST_LABEL[l.sessionHost]} is off`;
  return null;
}

export function renderChat(host: HTMLElement, ctx: ChatCtx): void {
  const r = ctx.row;
  host.setAttr("aria-label", r.name);
  head(host, ctx);
  // The tour's cards step spotlights the log the cards land in (agents-chat §4.7). It is redrawn whole, so it is no live
  // region: the tab's one persistent region announces each new reply (final review F11), and takes the keyboard last.
  const log = host.createDiv({ cls: "aos-ag-log", attr: { role: "region", "aria-label": `Chat with ${r.name}`, "data-tour": "agents-cards", tabindex: "-1" } });
  if (ctx.more) {
    const b = log.createEl("button", { cls: "aos-ag-older", text: "Show older messages", attr: { type: "button", "data-focus": "older" } });
    b.addEventListener("click", () => ctx.older());
  }
  const items = chatItems(ctx.rows, ctx.gates);
  if (!items.length) {
    log.createDiv({
      cls: "aos-ag-chatempty",
      text: ctx.id === PERSONA_ID ? "No messages yet. Ask the Chief of Staff anything: it hands work to your agents and reports back here."
        : "No messages yet. Say what you need: it works in the background, and its results come back here.",
    });
  }
  const earlier = ctx.earlier ?? [];
  const cards: CardCtx = { ...ctx, openCards: new Set(openCards([...earlier, ...ctx.rows], ctx.now.getTime()).map((c) => c.card ?? c.id)), decided: decisions(ctx.rows) };
  drawEarlier(log, earlier, cards, (r) => renderCard(log.createDiv({ cls: "aos-ag-carditem", attr: { "data-item": "card", "data-row": r.id } }), r, cards));
  for (const it of items) {
    if (it.kind === "gate") {
      const box = log.createDiv({ cls: "aos-ag-gate", attr: { "data-item": "gate", "data-gate": `${it.card.team.id}:${it.card.item.id}`, tabindex: "-1" } });
      renderGateCard(box, ctx.teamsCtx(it.card.team), it.card, { showTeam: true });
    } else if (it.kind === "steps") drawSteps(log, ctx, it.rows);
    else drawRow(log, ctx, it.row, cards);
  }
  working(host, ctx);
  renderComposer(host.createDiv({ cls: "aos-ag-foot" }), ctx);
}

/** The cards that wait from before the window (T5), under a dim label at the top of it: those still open (not expired,
 *  not moved on from), each with its normal buttons (`draw`). */
export function drawEarlier(log: HTMLElement, earlier: readonly ThreadRow[], cards: Pick<CardCtx, "openCards">, draw: (r: ThreadRow) => void): void {
  const waiting = earlier.filter((c) => cards.openCards.has(c.card ?? c.id));
  if (!waiting.length) return;
  log.createDiv({ cls: "aos-ag-earlier", text: "Waiting from earlier", attr: { "data-item": "earlier" } });
  for (const r of waiting) draw(r);
}

/** The chat's head: its name (and tag), what it does, and Open in Code. */
function head(host: HTMLElement, ctx: ChatCtx): void {
  const r = ctx.row;
  const h = host.createDiv({ cls: "aos-ag-chathead" });
  const titles = h.createDiv({ cls: "aos-ag-chattitles" });
  const line = titles.createDiv({ cls: "aos-ag-chatline" });
  line.createEl("h2", { cls: "aos-ag-chattitle", text: r.name });
  if (ctx.id === PERSONA_ID) line.createSpan({ cls: "aos-ag-tag", text: "CHIEF OF STAFF" });
  if (r.noAgent) line.createSpan({ cls: "aos-ag-noagent", text: "no agent", attr: { title: "No agent file has this name any more: its chat stays readable" } });
  const about = ctx.id === PERSONA_ID && ctx.personaOff ? "Chief of Staff is off" : r.about;
  if (about) titles.createDiv({ cls: "aos-ag-chatabout", text: about });
  if (r.noAgent || r.readOnly) return;
  const acts = h.createDiv({ cls: "aos-ag-chatacts" });
  const why = openWhy(ctx);
  const b = acts.createEl("button", {
    cls: "aos-ag-btn aos-ag-opencode", text: "Open in Code",
    attr: { type: "button", title: why ?? "Its session in a Code terminal: its turns come into this chat when the terminal closes, and messages sent meanwhile wait", "data-focus": "opencode" },
  });
  b.disabled = !!why;
  b.addEventListener("click", () => { if (!why && ctx.live?.sessionHost) openInCode(ctx, ctx.live.sessionHost, `attach:${ctx.id}`); });
  errorLine(h, ctx.error(`attach:${ctx.id}`));
}

/** A message: who and when, then its words (a reply through `md` when the tab gave it, else text). */
function message(log: HTMLElement, ctx: ChatCtx, r: ThreadRow, kind: "user" | "text", md: boolean): void {
  const el = log.createDiv({ cls: `aos-ag-msg is-${kind === "user" && r.from === "user" ? "you" : kind === "user" ? "input" : "agent"}`, attr: { "data-item": kind, "data-row": r.id } });
  const meta = el.createDiv({ cls: "aos-ag-msgmeta" });
  if (ctx.speaker && r.from !== "user" && r.from) ctx.speaker(meta, r.from);
  meta.createSpan({ cls: "aos-ag-who", text: who(ctx, r.from) });
  if (r.ts) meta.createSpan({ cls: "aos-ag-time", text: postTime(r.ts, ctx.now), attr: { title: r.ts } });
  const text = r.text ?? "";
  if (md && ctx.md) ctx.md(el.createDiv({ cls: "aos-ag-msgtext is-md" }), text);
  else el.createDiv({ cls: "aos-ag-msgtext", text });
}

/** A handoff row (D8): the pill that opens the other end at the shared ref, and what was asked or answered. */
function handoff(log: HTMLElement, ctx: ChatCtx, r: ThreadRow): void {
  const other = r.kind === "ask" ? (r.to ?? "") : agentOf(r.from);
  const focus = !!ctx.focusRef && r.ref === ctx.focusRef;
  const el = log.createDiv({
    cls: `aos-ag-handoff is-${r.kind}${focus ? " is-focus" : ""}`,
    attr: { "data-item": r.kind, "data-row": r.id, ...(r.ref ? { "data-ref": r.ref } : {}) },
  });
  const meta = el.createDiv({ cls: "aos-ag-msgmeta" });
  const label = r.kind === "ask" ? `Asked ${ctx.name(other)}` : r.kind === "asked" ? `${ctx.name(other)} asked` : `${ctx.name(other)} answered`;
  const pill = meta.createEl("button", {
    cls: "aos-ag-pill", text: label,
    attr: { type: "button", title: other ? `Open ${ctx.name(other)}'s chat at this exchange` : "The other side is unknown", "data-focus": `pill:${r.id}` },
  });
  pill.disabled = !other;
  pill.addEventListener("click", () => { if (other) ctx.open(other, r.ref ?? null); });
  if (r.kind === "answer" && r.status && r.status !== "ok") meta.createSpan({ cls: "aos-ag-handoffstatus", text: r.status });
  if (r.ts) meta.createSpan({ cls: "aos-ag-time", text: postTime(r.ts, ctx.now), attr: { title: r.ts } });
  const text = (r.kind === "ask" ? r.task : r.text) ?? "";
  if (r.kind === "answer" && ctx.md) ctx.md(el.createDiv({ cls: "aos-ag-msgtext is-md" }), text);
  else el.createDiv({ cls: "aos-ag-msgtext", text });
}

/** A routine's result or a team's note (D13, D22): what ran, how it went, what it said. */
function note(log: HTMLElement, ctx: ChatCtx, r: ThreadRow): void {
  const el = log.createDiv({ cls: `aos-ag-event is-${r.kind}${r.status ? ` is-${r.status.replace(/[^a-z-]/gi, "")}` : ""}`, attr: { "data-item": r.kind, "data-row": r.id } });
  const meta = el.createDiv({ cls: "aos-ag-msgmeta" });
  const name = r.kind === "routine" ? `Routine ${r.slug ?? ""}`.trim() : `Team ${r.slug ?? r.from.replace(/^team:/, "")}`.trim();
  meta.createSpan({ cls: "aos-ag-who", text: name });
  if (r.status) meta.createSpan({ cls: "aos-ag-notestatus", text: r.status });
  if (r.ts) meta.createSpan({ cls: "aos-ag-time", text: postTime(r.ts, ctx.now), attr: { title: r.ts } });
  if (r.text) el.createDiv({ cls: "aos-ag-msgtext", text: r.text });
}

/** A notice the runtime wrote (noticeRow): its words, as one quiet line. */
function notice(log: HTMLElement, r: ThreadRow): void {
  const status = (r.status ?? "").replace(/[^a-z-]/gi, "");
  log.createDiv({
    cls: `aos-ag-notice${status ? ` is-${status}` : ""}`, text: r.error || r.text || "",
    attr: { "data-item": "notice", "data-row": r.id, ...(status ? { "data-status": status } : {}) },
  });
}

/** One row of a chat (any kind but a step: drawSteps draws those in runs); a card's buttons answer through `cards`. */
export function drawRow(log: HTMLElement, ctx: ChatCtx, r: ThreadRow, cards: CardCtx): void {
  if (noticeRow(r)) { notice(log, r); return; }
  switch (r.kind) {
    case "user": message(log, ctx, r, "user", false); break;
    case "text": message(log, ctx, r, "text", true); break;
    case "ask": case "asked": case "answer": handoff(log, ctx, r); break;
    case "routine": case "team": note(log, ctx, r); break;
    case "card": renderCard(log.createDiv({ cls: "aos-ag-carditem", attr: { "data-item": "card", "data-row": r.id } }), r, cards); break;
    case "run": {
      const stopped = r.status === "killed" && /^stopped\b/.test(r.error ?? "");
      const text = r.status === "failed" ? `This turn failed: ${r.error || "no reason was given"}`
        : stopped ? "Stopped" : `This turn was cut short: ${r.error || "its worker ended"}`;
      // In a group, whose turn it was.
      const by = ctx.speaker && r.from ? `${who(ctx, r.from)}: ` : "";
      log.createDiv({ cls: `aos-ag-runend${stopped ? " is-stopped" : ""}`, text: `${by}${text}`, attr: { "data-item": "run", "data-row": r.id } });
      break;
    }
    default: break;
  }
}

/** A run of tool steps, folded to a count and the last one's tool (in a group, under whose they are); opened, each step's
 *  tool and what it touched. */
export function drawSteps(log: HTMLElement, ctx: ChatCtx, list: ThreadRow[]): void {
  const key = `steps:${list[0].id}`;
  const open = ctx.expanded.has(key);
  const el = log.createDiv({ cls: `aos-ag-steps${open ? " is-open" : ""}`, attr: { "data-item": "steps", "data-row": list[0].id } });
  const last = list[list.length - 1];
  const fold = el.createEl("button", { cls: "aos-ag-stepfold", attr: { type: "button", "aria-expanded": String(open), "data-focus": key } });
  if (ctx.speaker) fold.createSpan({ cls: "aos-ag-stepwho", text: `${who(ctx, list[0].from)} · ` });
  fold.createSpan({ cls: "aos-ag-stepcount", text: `${list.length} step${list.length === 1 ? "" : "s"}` });
  if (!open && last.tool) fold.createSpan({ cls: "aos-ag-steplast", text: ` · ${last.tool}` });
  fold.addEventListener("click", () => ctx.toggle(key));
  if (!open) return;
  for (const s of list) {
    const line = el.createDiv({ cls: "aos-ag-step" });
    line.createSpan({ cls: "aos-ag-steptool", text: s.tool ?? s.toolKind ?? "step" });
    const what = s.summary ?? s.filePath ?? (s.files?.length ? s.files.join(", ") : "");
    if (what) line.createSpan({ cls: "aos-ag-stepwhat", text: what });
  }
}

/** What a queue with no worker to run it says (final review F9: never Working), in an agent's chat and a group's. */
export const stalledText = (n: number): string => `${n} waiting: send a message to run ${n === 1 ? "it" : "them"}, or Stop`;

/** While a turn runs: Working… with Stop (Working in <group>… when the turn is a group's: fix F1, never as its own); its
 *  own inputs waiting (a group's wait in the group's chat), or with no worker to run them (stalled, F9) how to get them
 *  going, with Stop to drop them; its session held in Code (D29). */
function working(host: HTMLElement, ctx: ChatCtx): void {
  const l = ctx.live;
  const waiting = l?.queuedDirect ?? 0;
  const stalled = !!ctx.row.stalled && waiting > 0;
  const running = !stalled && (!!l?.running || ctx.row.status === "working");
  if (!running && !l?.held && !waiting) return;
  const el = host.createDiv({ cls: "aos-ag-working", attr: { role: "status" } });
  if (l?.held) el.createSpan({ cls: "aos-ag-workingtext", text: "Open in Code: its turns come into this chat when that terminal closes" });
  else if (running) el.createSpan({ cls: "aos-ag-workingtext", text: ctx.workingIn ? `Working in ${ctx.workingIn}…` : "Working…" });
  if (stalled) el.createSpan({ cls: "aos-ag-queued is-stalled", text: stalledText(waiting) });
  else if (waiting) el.createSpan({ cls: "aos-ag-queued", text: `${waiting} message${waiting === 1 ? "" : "s"} waiting` });
  if ((running || stalled) && !l?.held) {
    const key = `stop:${ctx.id}`;
    const title = stalled ? "Drop the messages waiting" : ctx.workingIn ? `Stop ${ctx.row.name}'s turn in ${ctx.workingIn} and drop the messages waiting for it` : "Stop this turn and drop the messages waiting";
    const b = el.createEl("button", { cls: "aos-ag-btn aos-ag-stop", text: ctx.busy(key) ? "Stopping…" : "Stop", attr: { type: "button", title, "data-focus": "stop" } });
    b.disabled = ctx.busy(key);
    b.addEventListener("click", () => {
      let args: string[];
      try { args = stopArgs(ctx.id); } catch (e) { ctx.fail(key, e instanceof Error ? e.message : String(e)); return; }
      void ctx.run(key, args);
    });
    errorLine(el, ctx.error(key));
  }
}
