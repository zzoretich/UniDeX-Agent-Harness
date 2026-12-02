// Composer.ts — the box under an agent's chat (spec 2026-11-29-agents-chat §4.7, §5.3, D19, D28; Review focus 4 and 5).
// Data entry, as the team Channel's box is: Enter sends the text as one `aos agent send <id> -- <text>`, Shift+Enter
// adds a line, and the draft lives in the tab so a redraw (a row a turn streams) never loses it. It is off, and says
// why, when the chat cannot take a message: a plugin agent, a thread whose agent is gone, the Chief of Staff off, no
// host on, or a conversation whose host is off (a session never resumes on the other host). A turn that could not run
// for a reason only the runtime sees (a host signed out) leaves its cap card last; the composer says so and stays on, so
// the next message tries again. No runtime import of obsidian here.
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
}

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
  if (ctx.id === PERSONA_ID && ctx.personaOff) return off("The Chief of Staff is off: turn it on to chat with it here; your other agents still chat");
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
      : live?.running || r.status === "working" ? "It is working: your message runs next"
        : null;
  return { why: null, note, hint };
}

const oneLine = (s: string): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 300 ? `${t.slice(0, 299).trimEnd()}…` : t;
};

export function renderComposer(host: HTMLElement, ctx: ComposerCtx): void {
  const st = composerState(ctx);
  const key = `send:${ctx.id}`;
  const busy = ctx.busy(key);
  const form = host.createEl("form", { cls: `aos-ag-compose${st.why ? " is-off" : ""}`, attr: { "data-tour": "agents-chat" } });
  if (st.why) form.createDiv({ cls: "aos-ag-composewhy", text: st.why, attr: { role: "status" } });
  else if (st.note) form.createDiv({ cls: "aos-ag-composenote", text: st.note, attr: { role: "status" } });
  const line = form.createDiv({ cls: "aos-ag-composerow" });
  const box = line.createEl("textarea", {
    cls: "aos-ag-msgbox",
    attr: {
      rows: "2", maxlength: String(MSG_MAX), "aria-label": `Message to ${ctx.row.name}`,
      placeholder: st.why ? "" : `Message ${ctx.row.name}. Enter sends, Shift+Enter adds a line.`,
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
    try { args = sendArgs(ctx.id, box.value); } catch (e) { ctx.fail(key, e instanceof Error ? e.message : String(e)); return; }
    void ctx.run(key, args, { onDone: (ok) => { if (ok) ctx.setDraft(""); } });
  };
  box.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); submit(); });
  if (!st.why && st.hint) form.createDiv({ cls: "aos-ag-composehint", text: st.hint });
  errorLine(form, ctx.error(key));
}
