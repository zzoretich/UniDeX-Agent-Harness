// GroupChat.ts — a group chat, the Agents tab's middle pane when a group is selected (spec 2026-11-29-agents-chat §4.6, D5,
// D14, D19, D28; rulings H2, H6). Its head (the group's name, GROUP, who leads it and who is in it), then its thread's last
// rows in order, each naming its speaker beside the speaker's avatar: your messages as a direct chat draws them, the lead's
// and the members' replies, a member's steps folded under its name, the lead's handoff to a member (who asked whom, and
// what: the exchange is in this thread, so there is no pill to another chat), the member's answer folded (its words are
// the member's message just above; the fold records how it ended), a member's cards answered through the member's id
// (Cards.ts, as in its own chat), and the runtime's notices (no lead, a chain past agents.maxHops, a member moved on from
// a card elsewhere, a member that could not take a message) as notices, never as a turn that failed. Then who is working,
// the group's inputs waiting and Stop (`stop <id>` for each agent running in it), and the composer (Composer.ts) with the
// group's argv (`send --group <g> --from user`), its state, and an @ that completes the members and @everyone. Thread text
// is untrusted: every name and line is a text node, an agent's reply text unless the tab hands `md` (as Chat.ts). No
// runtime import of obsidian here, so it is unit-tested in a fake DOM.
import { ThreadRow, ListRow, AgentLive, GroupLive, PERSONA_ID, decisions, openCards } from "../../data/agentThreads";
import type { SessionHost } from "../../data/aosConfig";
import { groupSendArgs, stopArgs } from "../../data/agentWriter";
import { errorLine, postTime } from "../teams/ui";
import { ChatCtx, agentOf, chatItems, drawEarlier, drawRow, drawSteps, stalledText, who } from "./Chat";
import { AgentRun, CardCtx, renderCard } from "./Cards";
import { ComposerState, Mention, MentionUi, renderComposer } from "./Composer";
import { avatar, initial } from "./List";

/** What the tab hands a group's chat: the group, its rows, and how to ask for a change. */
export interface GroupChatCtx {
  /** `aos agent list --json`'s group: its name, members, who runs in it now, and why its GROUP.md would not parse. */
  group: GroupLive;
  /** Its row in the list (its name, its status). */
  row: ListRow;
  /** Its thread's rows as ChatTails last read them, oldest first; `more` when older ones exist. */
  rows: readonly ThreadRow[];
  more: boolean;
  /** Cards from before `rows` that no decision answers yet (ChatTails.earlier), oldest first (T5). */
  earlier?: readonly ThreadRow[];
  /** The hosts that are on (aosConfig sessionHosts). */
  hosts: SessionHost[];
  /** The Chief of Staff, its lead, is off (D19), and whether it was ever set up (off and never set up says so). */
  personaOff: boolean;
  personaSetUp?: boolean;
  /** The composer's @ list state, which the tab keeps across redraws (Composer.ts MentionUi). */
  mentionUi?: MentionUi;
  now: Date;
  /** What the tab calls an agent by its id (the Chief of Staff's name for `persona`), and its avatar's colour (D5). */
  name(id: string): string;
  colour(id: string): string;
  /** `aos agent list --json`'s row for an agent: a member's card answered here needs its session's host. */
  liveOf(id: string): AgentLive | null;
  /** The step runs and answers shown open (`steps:<id>`, `answer:<id>`). */
  expanded: ReadonlySet<string>;
  /** The unsent text, kept by the tab per chat. */
  draft: string;
  setDraft(text: string): void;
  busy(key: string): boolean;
  error(key: string): string | null;
  run: AgentRun;
  fail(key: string, text: string): void;
  term(command: string, host: SessionHost): void;
  vault: string;
  node: string;
  hostEnv: Record<SessionHost, string>;
  older(): void;
  toggle(key: string): void;
  md?(el: HTMLElement, text: string): void;
}

/** What a group says with the Chief of Staff off (D19): off, or never set up (final review F12), a message naming nobody
 *  gets no answer, and an @name still reaches a member. */
export const chiefOffNote = (setUp?: boolean): string => (setUp === false
  ? "The Chief of Staff is not set up yet: a message naming nobody gets no answer until it is (Set up… on its card). @name still reaches a member."
  : "The Chief of Staff is off: a message naming nobody gets no answer until it is back. @name still reaches a member.");

/** "a", "a and b", "a, b and c". */
const and = (list: readonly string[]): string => (list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`);

/** Whether the group's composer takes a message, and what it says (H2, D19): off for a GROUP.md that would not parse or
 *  with no host on; with the Chief of Staff off it stays on and says a message naming nobody gets no answer until it is
 *  back, since an @member still reaches that member. Its hint says how a message routes (D14). */
export function groupComposerState(ctx: Pick<GroupChatCtx, "group" | "hosts" | "personaOff" | "personaSetUp" | "name">): ComposerState {
  const g = ctx.group;
  if (g.error) return { why: `GROUP.md could not be read: ${g.error}. Repair it (Open GROUP.md in the panel) to chat here`, note: null, hint: null };
  if (!ctx.hosts.length) return { why: "No host is on. Turn on Claude Code or Codex (aos hosts add) to chat", note: null, hint: null };
  if (ctx.personaOff) return { why: null, note: chiefOffNote(ctx.personaSetUp), hint: null };
  return { why: null, note: null, hint: `A message naming nobody goes to ${ctx.name(PERSONA_ID)}; @name goes to that member only, @everyone to all.` };
}

export function renderGroupChat(host: HTMLElement, ctx: GroupChatCtx): void {
  const g = ctx.group;
  const key = `group:${g.id}`;
  host.setAttr("aria-label", g.name);
  head(host, ctx);
  // A speaker's avatar (D5): the agent's colour and initial, the Chief of Staff's ink and star.
  const speaker = (el: HTMLElement, from: string): void => {
    if (from === "user" || from.startsWith("routine:") || from === "aos") return;
    const id = agentOf(from);
    avatar(el, ctx.colour(id), id === PERSONA_ID ? "★" : initial(ctx.name(id)), "idle", id === PERSONA_ID);
  };
  const chat: ChatCtx = {
    id: key, row: ctx.row, rows: ctx.rows, more: ctx.more, gates: [], live: null, hosts: ctx.hosts, personaOff: ctx.personaOff, now: ctx.now,
    expanded: ctx.expanded, focusRef: null, name: ctx.name, draft: ctx.draft, setDraft: ctx.setDraft,
    busy: ctx.busy, error: ctx.error, run: ctx.run, fail: ctx.fail, term: ctx.term, vault: ctx.vault, node: ctx.node, hostEnv: ctx.hostEnv,
    older: ctx.older, toggle: ctx.toggle, md: ctx.md, speaker,
    // A group's thread holds no gate and no pill to another chat (its handoffs are drawn here, below).
    open: () => {}, teamsCtx: () => { throw new Error("a group chat draws no team gate"); },
  };
  // Redrawn whole, so no live region: the tab's persistent one announces each new reply (final review F11).
  const log = host.createDiv({ cls: "aos-ag-log", attr: { role: "region", "aria-label": `Group chat ${g.name}`, tabindex: "-1" } });
  if (ctx.more) {
    const b = log.createEl("button", { cls: "aos-ag-older", text: "Show older messages", attr: { type: "button", "data-focus": "older" } });
    b.addEventListener("click", () => ctx.older());
  }
  const items = chatItems(ctx.rows, []);
  if (!items.length) {
    log.createDiv({ cls: "aos-ag-chatempty", text: `No messages yet. A message naming nobody goes to ${ctx.name(PERSONA_ID)}, which leads the group; @name goes to that member only.` });
  }
  const earlier = ctx.earlier ?? [];
  const open = new Set(openCards([...earlier, ...ctx.rows], ctx.now.getTime()).map((c) => c.card ?? c.id));
  const decided = decisions(ctx.rows);
  /** A card is its member's: answered with that member's id (the row's `agent`, else its sender), as in its own chat. */
  const cardsOf = (owner: string): CardCtx => ({ ...chat, id: owner, live: ctx.liveOf(owner), openCards: open, decided, inGroup: ctx.name(owner) });
  const own = (r: ThreadRow): void => renderCard(log.createDiv({ cls: "aos-ag-carditem", attr: { "data-item": "card", "data-row": r.id } }), r, cardsOf(r.agent ?? agentOf(r.from)));
  drawEarlier(log, earlier, { openCards: open }, own);
  for (const it of items) {
    if (it.kind === "steps") { drawSteps(log, chat, it.rows); continue; }
    if (it.kind !== "row") continue;
    const r = it.row;
    if (r.kind === "ask") ask(log, ctx, r, speaker);
    else if (r.kind === "answer") answer(log, ctx, r);
    else if (r.kind === "card") {
      own(r);
    } else drawRow(log, chat, r, cardsOf(agentOf(r.from)));
  }
  working(host, ctx);
  renderComposer(host.createDiv({ cls: "aos-ag-foot" }), {
    ...chat, state: groupComposerState(ctx), argsFor: (text) => groupSendArgs(g.id, text),
    placeholder: `Message ${g.name}. @ names a member; Enter sends, Shift+Enter adds a line.`,
    mentions: mentionsOf(ctx), mentionUi: ctx.mentionUi,
  });
}

/** The names the composer's @ completes (H2): the members, then @everyone (the lead and every member). */
function mentionsOf(ctx: GroupChatCtx): Mention[] {
  return [...ctx.group.members.map((id) => ({ id, label: ctx.name(id) })), { id: "everyone", label: "everyone", hint: `the whole group, ${ctx.name(PERSONA_ID)} too` }];
}

/** The head: the group's name and GROUP, who leads it and who is in it (or why its GROUP.md would not parse). */
function head(host: HTMLElement, ctx: GroupChatCtx): void {
  const g = ctx.group;
  const h = host.createDiv({ cls: "aos-ag-chathead" });
  const titles = h.createDiv({ cls: "aos-ag-chattitles" });
  const line = titles.createDiv({ cls: "aos-ag-chatline" });
  line.createEl("h2", { cls: "aos-ag-chattitle", text: g.name });
  line.createSpan({ cls: "aos-ag-tag", text: "GROUP" });
  const about = g.error ? `GROUP.md could not be read: ${g.error}` : `Led by ${ctx.name(PERSONA_ID)} · ${g.members.map((m) => ctx.name(m)).join(", ") || "no members yet: add one in the panel"}`;
  titles.createDiv({ cls: `aos-ag-chatabout${g.error ? " is-broken" : ""}`, text: about });
}

/** The lead's handoff to a member (D8, §4.6): who asked whom, and what. The member's turn and its answer follow here. */
function ask(log: HTMLElement, ctx: GroupChatCtx, r: ThreadRow, speaker: (el: HTMLElement, from: string) => void): void {
  const el = log.createDiv({ cls: "aos-ag-handoff is-ask", attr: { "data-item": "ask", "data-row": r.id, ...(r.ref ? { "data-ref": r.ref } : {}) } });
  const meta = el.createDiv({ cls: "aos-ag-msgmeta" });
  speaker(meta, r.from);
  meta.createSpan({ cls: "aos-ag-who", text: `${who(ctx, r.from)} asked ${ctx.name(r.to ?? "")}` });
  if (r.ts) meta.createSpan({ cls: "aos-ag-time", text: postTime(r.ts, ctx.now), attr: { title: r.ts } });
  el.createDiv({ cls: "aos-ag-msgtext", text: r.task ?? "" });
}

/** A member's answer to the lead's handoff (the controller's ruling on Task 15): its words repeat the member's message
 *  above, so it is folded to who answered and how it ended (ok, or killed, stopped, failed: the one row that records
 *  that); opened, its words. */
function answer(log: HTMLElement, ctx: GroupChatCtx, r: ThreadRow): void {
  const key = `answer:${r.id}`;
  const open = ctx.expanded.has(key);
  const status = (r.status || "ok").replace(/[^a-z-]/gi, "");
  const el = log.createDiv({ cls: `aos-ag-answer is-${status}${open ? " is-open" : ""}`, attr: { "data-item": "answer", "data-row": r.id, ...(r.ref ? { "data-ref": r.ref } : {}) } });
  const fold = el.createEl("button", { cls: "aos-ag-answerfold", attr: { type: "button", "aria-expanded": String(open), "data-focus": key } });
  fold.createSpan({ cls: "aos-ag-answerwho", text: `${who(ctx, r.from)} answered ${ctx.name(PERSONA_ID)} · ${status}` });
  if (r.ts) fold.createSpan({ cls: "aos-ag-time", text: postTime(r.ts, ctx.now), attr: { title: r.ts } });
  fold.addEventListener("click", () => ctx.toggle(key));
  if (!open) return;
  const text = r.text ?? "";
  if (ctx.md) ctx.md(el.createDiv({ cls: "aos-ag-msgtext is-md" }), text);
  else el.createDiv({ cls: "aos-ag-msgtext", text });
}

/** Who is working in the group now (`aos agent list --json`'s running for it): the group's ring, said in words; its inputs
 *  waiting; and Stop (fix F2), one `stop <id>` per agent running in it, as an agent's own chat's Stop runs it. */
function working(host: HTMLElement, ctx: GroupChatCtx): void {
  const running = ctx.group.running;
  const names = running.map((id) => ctx.name(id));
  const waiting = ctx.group.queued;
  // Its inputs waiting on members with no worker to run them (F9): never Working; Stop drops what waits for them.
  const stalledOn = running.length ? [] : ctx.group.stalledOn ?? [];
  if (!names.length && !waiting) return;
  const el = host.createDiv({ cls: "aos-ag-working", attr: { role: "status" } });
  if (names.length) el.createSpan({ cls: "aos-ag-workingtext", text: `${and(names)} ${names.length === 1 ? "is" : "are"} working…` });
  if (waiting && stalledOn.length) el.createSpan({ cls: "aos-ag-queued is-stalled", text: stalledText(waiting) });
  else if (waiting) el.createSpan({ cls: "aos-ag-queued", text: `${waiting} message${waiting === 1 ? "" : "s"} waiting` });
  const targets = running.length ? running : stalledOn;
  if (!targets.length) return;
  const keys = targets.map((id) => `stop:${id}`);
  const busy = keys.some((k) => ctx.busy(k));
  const tnames = targets.map((id) => ctx.name(id));
  // `stop <member>` drops that member's whole queue: its own chat's and other groups' messages too, not only this group's.
  const all = " (all of its queued messages, from its own chat and other groups too)";
  const allMany = " (all of their queued messages, from their own chats and other groups too)";
  const title = !running.length ? `Drop the messages waiting for ${and(tnames)}${tnames.length === 1 ? all : allMany}`
    : names.length === 1 ? `Stop ${names[0]}'s turn and drop the messages waiting for it${all}` : `Stop the turns of ${and(names)} and drop the messages waiting for them${allMany}`;
  const b = el.createEl("button", { cls: "aos-ag-btn aos-ag-stop", text: busy ? "Stopping…" : "Stop", attr: { type: "button", title, "data-focus": "stop" } });
  b.disabled = busy;
  b.addEventListener("click", () => {
    if (b.disabled) return;
    targets.forEach((id, i) => {
      let args: string[];
      try { args = stopArgs(id); } catch (e) { ctx.fail(keys[i], e instanceof Error ? e.message : String(e)); return; }
      void ctx.run(keys[i], args);
    });
  });
  for (const k of keys) errorLine(el, ctx.error(k));
}
