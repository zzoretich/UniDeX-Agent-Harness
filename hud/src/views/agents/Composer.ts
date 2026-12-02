// Composer.ts — the box under an agent's chat (spec 2026-11-29-agents-chat §4.7, §5.3, D19, D28; Review focus 4 and 5).
// Data entry, as the team Channel's box is: Enter sends the text as one `aos agent send <id> -- <text>`, Shift+Enter
// adds a line, and the draft lives in the tab so a redraw (a row a turn streams) never loses it. It is off, and says
// why, when the chat cannot take a message: a plugin agent, a thread whose agent is gone, the Chief of Staff off, no
// host on, or a conversation whose host is off (a session never resumes on the other host). A turn that could not run
// for a reason only the runtime sees (a host signed out) leaves its cap card last; the composer says so and stays on, so
// the next message tries again. A group's composer (GroupChat.ts, spec §4.6, ruling H2) is this box with the group's own
// argv and state, and an @ that completes its members: typing @ opens a list of them narrowed as you type (role=listbox,
// each a role=option the box names with aria-activedescendant), ↓ ↑ walk it, Enter or Tab puts the one picked in, Escape
// closes it, and a press on one puts it in without taking the keyboard from the box. No runtime import of obsidian here.
import { ListRow, ThreadRow, PERSONA_ID, openCards } from "../../data/agentThreads";
import type { AgentLive } from "../../data/agentThreads";
import type { SessionHost } from "../../data/aosConfig";
import { MSG_MAX, sendArgs } from "../../data/agentWriter";
import { HOST_LABEL, errorLine } from "../teams/ui";
import type { AgentRun } from "./Cards";

/** What the composer needs from its chat. */
export interface ComposerCtx {
  id: string;
  row: ListRow;
  rows: readonly ThreadRow[];
  live: AgentLive | null;
  /** The hosts that are on (aosConfig sessionHosts). */
  hosts: SessionHost[];
  personaOff: boolean;
  now: Date;
  /** The unsent text, kept by the tab per agent. */
  draft: string;
  setDraft(text: string): void;
  busy(key: string): boolean;
  error(key: string): string | null;
  run: AgentRun;
  fail(key: string, text: string): void;
  /** A group's composer (GroupChat.ts): its argv (groupSendArgs) in place of `send <id>`, its state in place of
   *  composerState's, what its empty box says, and the names its @ completes (H2). A direct chat leaves them out. */
  argsFor?(text: string): string[];
  state?: ComposerState;
  placeholder?: string;
  mentions?: readonly Mention[];
  /** The group whose turn this agent's live turn is (fix F1): its own chat says it works there, never as its own. */
  workingIn?: string | null;
  /** Whether the Chief of Staff was ever set up (persona/IDENTITY.md): off and never set up, there is nothing to turn on. */
  personaSetUp?: boolean;
  /** The @ list's state, kept by the tab per chat as the draft is: a list closed with Escape stays closed, and the option
   *  picked stays picked, across redraws (final review F12). */
  mentionUi?: MentionUi;
}

/** A chat's @ list across redraws: the @ the user closed (its position in the text), and the option picked for a query. */
export interface MentionUi { dismissed: number | null; open: { start: number; query: string; index: number } | null }

/** A name the composer's @ completes: the id it puts in, the name it shows and matches, and a word on it (not matched). */
export interface Mention { id: string; label: string; hint?: string }

/** A character of a mentioned id (lib/agent-groups.js MENTION_RE). */
const MENTION_CHAR = /[A-Za-z0-9._-]/;

/**
 * The mention the caret is in, or null (lib/agent-groups.js routeGroup's rule): an @ at the start of the text or after a
 * character that is no part of an id (nor @), then id characters up to the caret. `query` is what was typed after the @.
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  let i = Math.max(0, Math.min(caret, text.length));
  const end = i;
  while (i > 0 && MENTION_CHAR.test(text[i - 1])) i--;
  if (i === 0 || text[i - 1] !== "@") return null;
  const at = i - 1;
  if (at > 0 && /[A-Za-z0-9._@-]/.test(text[at - 1])) return null;
  return { start: at, query: text.slice(i, end) };
}

/** The names a query completes, in their order: those whose id, or a word of whose name, starts with it (any case). */
export function mentionMatches(query: string, list: readonly Mention[]): Mention[] {
  const q = query.toLowerCase();
  return list.filter((m) => m.id.toLowerCase().startsWith(q) || m.label.toLowerCase().split(/[\s._-]+/).some((w) => w.startsWith(q)));
}

let mentionSeq = 0;

export interface ComposerState {
  /** Why it is off; null when it takes a message. */
  why: string | null;
  /** What the last turn could not do (its cap card), when nothing has followed it. */
  note: string | null;
  /** What sending now does: it waits (held, working) or moves on from an open card (D28). */
  hint: string | null;
}

const other = (h: SessionHost): SessionHost => (h === "claude" ? "codex" : "claude");

/** The last cap card in the chat that no message or turn has followed: why its last turn did not run. */
function lastCap(rows: readonly ThreadRow[]): ThreadRow | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.kind === "card" && r.type === "cap") return r;
    if (r.kind === "user" || r.kind === "asked" || (r.kind === "run" && r.phase === "start")) return null;
  }
  return null;
}

/** Whether the chat takes a message now, and what to say about it. */
export function composerState(ctx: ComposerCtx): ComposerState {
  const r = ctx.row;
  const off = (why: string): ComposerState => ({ why, note: null, hint: null });
  if (r.readOnly) return off("A plugin agent or a config.toml role: listed here, with no chat");
  if (r.noAgent) return off("No agent file has this name any more: its chat stays readable, and it takes no messages");
  if (ctx.id === PERSONA_ID && ctx.personaOff) {
    return off(ctx.personaSetUp === false ? "The Chief of Staff is not set up yet: Set up… on its card starts it; your other agents still chat"
      : "The Chief of Staff is off: turn it on to chat with it here; your other agents still chat");
  }
  if (!ctx.hosts.length) return off("No host is on. Turn on Claude Code or Codex (aos hosts add) to chat");
  const h = ctx.live?.sessionHost ?? null;
  if (h && !ctx.hosts.includes(h)) {
    return off(`This conversation is a ${HOST_LABEL[h]} session, and ${HOST_LABEL[h]} is off: turn it back on to go on (a ${HOST_LABEL[h]} session never resumes on ${HOST_LABEL[other(h)]})`);
  }
  const cap = lastCap(ctx.rows);
  const note = cap ? oneLine(`Its last turn did not run: ${[cap.title, cap.body].filter(Boolean).join(". ")}`) : null;
  const live = ctx.live;
  const hint = live?.held ? "Its session is open in Code: your message waits until that terminal closes"
    : openCards(ctx.rows, ctx.now.getTime()).length ? "Sending moves on from its open card, which is then denied"
      : live?.running || r.status === "working" ? (ctx.workingIn ? `It is working in ${ctx.workingIn}: your message runs next` : "It is working: your message runs next")
        : r.stalled ? "Its worker stopped with messages waiting: sending starts it again, and those run first"
          : null;
  return { why: null, note, hint };
}

const oneLine = (s: string): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 300 ? `${t.slice(0, 299).trimEnd()}…` : t;
};

export function renderComposer(host: HTMLElement, ctx: ComposerCtx): void {
  const st = ctx.state ?? composerState(ctx);
  const key = `send:${ctx.id}`;
  const busy = ctx.busy(key);
  const form = host.createEl("form", { cls: `aos-ag-compose${st.why ? " is-off" : ""}`, attr: { "data-tour": "agents-chat" } });
  if (st.why) form.createDiv({ cls: "aos-ag-composewhy", text: st.why, attr: { role: "status" } });
  else if (st.note) form.createDiv({ cls: "aos-ag-composenote", text: st.note, attr: { role: "status" } });
  // A group's @ list, above the box (the composer is the chat's foot).
  const pop = ctx.mentions && !st.why ? form.createDiv({ cls: "aos-ag-mentions is-hidden", attr: { role: "listbox", id: `aos-ag-mentions-${++mentionSeq}`, "aria-label": "Members to mention" } }) : null;
  const line = form.createDiv({ cls: "aos-ag-composerow" });
  const box = line.createEl("textarea", {
    cls: "aos-ag-msgbox",
    attr: {
      rows: "2", maxlength: String(MSG_MAX), "aria-label": `Message to ${ctx.row.name}`,
      placeholder: st.why ? "" : ctx.placeholder ?? `Message ${ctx.row.name}. Enter sends, Shift+Enter adds a line.`,
    },
  });
  box.value = ctx.draft;
  // Off, it takes nothing. While a send runs it stays enabled and read-only, so it keeps the keyboard: the tab puts the
  // caret back after a redraw only into a box that is not disabled.
  box.disabled = !!st.why;
  box.readOnly = busy;
  const send = line.createEl("button", { cls: "mod-cta aos-ag-send", text: busy ? "Sending…" : "Send", attr: { type: "submit" } });
  const ready = (text: string): boolean => !st.why && !busy && !!text.trim();
  send.disabled = !ready(ctx.draft);
  box.addEventListener("input", () => { ctx.setDraft(box.value); send.disabled = !ready(box.value); });
  const submit = (): void => {
    if (!ready(box.value)) return;
    // Sent with the Send button, the keyboard goes back to the box, where the next message is typed.
    box.focus();
    let args: string[];
    try { args = ctx.argsFor ? ctx.argsFor(box.value) : sendArgs(ctx.id, box.value); } catch (e) { ctx.fail(key, e instanceof Error ? e.message : String(e)); return; }
    void ctx.run(key, args, { onDone: (ok) => { if (ok) ctx.setDraft(""); } });
  };
  const mention = pop && ctx.mentions ? mentions(pop, box, ctx.mentions, (v) => { ctx.setDraft(v); send.disabled = !ready(v); }, ctx.mentionUi) : null;
  box.addEventListener("keydown", (e: KeyboardEvent) => {
    if (mention?.key(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); submit(); });
  if (!st.why && st.hint) form.createDiv({ cls: "aos-ag-composehint", text: st.hint });
  errorLine(form, ctx.error(key));
}

/** The @ list of a group's composer (`pop`, the listbox above the box): what the caret's mention completes, kept in step
 *  with the box (its input, its caret moving, a redraw putting the caret back: the tab's `aos-ag-caret`). `key` takes the
 *  keys the open list answers and says whether it took one; `changed` hears the box's new text after a pick. */
function mentions(pop: HTMLElement, box: HTMLTextAreaElement, list: readonly Mention[], changed: (text: string) => void, ui: MentionUi = { dismissed: null, open: null }): { key(e: KeyboardEvent): boolean } {
  const id = pop.getAttribute("id") ?? "";
  box.setAttr("aria-autocomplete", "list");
  let open: { start: number; query: string; matches: Mention[]; index: number } | null = null;
  // The @ the user closed with Escape stays closed while the caret is in that mention, and the option picked stays
  // picked: both live in `ui`, which the tab keeps across redraws.
  const remember = (): void => { ui.open = open ? { start: open.start, query: open.query, index: open.index } : null; };
  // A press anywhere in the list (its scrollbar too) keeps the keyboard in the box.
  pop.addEventListener("mousedown", (e: MouseEvent) => e.preventDefault());

  const close = (): void => {
    open = null;
    remember();
    pop.empty();
    pop.toggleClass("is-hidden", true);
    box.removeAttribute("aria-controls");
    box.removeAttribute("aria-activedescendant");
  };
  const draw = (): void => {
    const o = open;
    if (!o) return;
    pop.empty();
    pop.toggleClass("is-hidden", false);
    o.matches.forEach((m, i) => {
      const on = i === o.index;
      const opt = pop.createDiv({ cls: `aos-ag-mention${on ? " is-active" : ""}`, attr: { role: "option", id: `${id}-${i}`, "aria-selected": String(on), "data-id": m.id } });
      opt.createSpan({ cls: "aos-ag-mentionid", text: `@${m.id}` });
      if (m.label && m.label !== m.id) opt.createSpan({ cls: "aos-ag-mentionname", text: m.label });
      if (m.hint) opt.createSpan({ cls: "aos-ag-mentionhint", text: m.hint });
      // A press picks it and keeps the keyboard in the box.
      opt.addEventListener("mousedown", (e: MouseEvent) => { e.preventDefault(); pick(i); });
    });
    box.setAttr("aria-controls", id);
    box.setAttr("aria-activedescendant", `${id}-${o.index}`);
    remember();
  };
  const refresh = (): void => {
    const caret = box.selectionStart ?? box.value.length;
    const at = box.selectionStart === box.selectionEnd ? mentionAt(box.value, caret) : null;
    if (!at) { ui.dismissed = null; close(); return; }
    if (ui.dismissed === at.start) { close(); return; }
    ui.dismissed = null;
    const matches = mentionMatches(at.query, list);
    if (!matches.length) { close(); return; }
    const was = open ?? ui.open;
    const index = was && was.start === at.start && was.query === at.query ? Math.min(was.index, matches.length - 1) : 0;
    open = { ...at, matches, index };
    draw();
  };
  const pick = (i: number): void => {
    const o = open;
    const m = o?.matches[i];
    if (!o || !m) return;
    // The mention is replaced whole, its id characters past the caret too (`@as|si` is `@assistant`, not `@assistant si`).
    let end = o.start + 1;
    while (end < box.value.length && MENTION_CHAR.test(box.value[end])) end++;
    const after = box.value.slice(end);
    const put = after.startsWith(" ") ? `@${m.id}` : `@${m.id} `;
    box.value = `${box.value.slice(0, o.start)}${put}${after}`;
    const to = o.start + put.length + (after.startsWith(" ") ? 1 : 0);
    box.setSelectionRange(to, to);
    close();
    box.focus();
    changed(box.value);
  };
  box.addEventListener("input", refresh);
  box.addEventListener("click", refresh);
  box.addEventListener("aos-ag-caret", refresh);
  box.addEventListener("blur", close);
  box.addEventListener("keyup", (e: KeyboardEvent) => { if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) refresh(); });
  return {
    key: (e: KeyboardEvent): boolean => {
      const o = open;
      if (!o || e.isComposing) return false;
      const n = o.matches.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { o.index = (o.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n; draw(); }
      else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") pick(o.index);
      else if (e.key === "Escape") { ui.dismissed = o.start; close(); e.stopPropagation(); }
      else return false;
      e.preventDefault();
      return true;
    },
  };
}
