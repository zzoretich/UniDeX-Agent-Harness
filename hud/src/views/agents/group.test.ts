import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import { PERSONA_ID, INK, ThreadRow, GroupLive, AgentLive, ListRow, parseThread, parseGroups, parseLive, colourOf } from "../../data/agentThreads";
import { ChatTails } from "../../data/agentChats";
import { agentsBadge } from "../../data/badges";
import { groupRoutines } from "../../data/agentPanel";
import { buildRows, parseState } from "../../data/routines";
import type { Routine } from "../../data/routines";
import { fs as hostFs } from "../../host";
import type { SessionHost } from "../../data/aosConfig";
import { renderGroupChat, GroupChatCtx, groupComposerState } from "./GroupChat";
import { renderGroupPanel, GroupPanelCtx } from "./GroupPanel";
import { mentionAt, mentionMatches } from "./Composer";

// Group chats in the Agents tab (spec 2026-11-29-agents-chat D4, D5, D14, D19, §4.6; rulings H2, H3, H6): the group's chat
// names each speaker with its avatar, answers a member's card through the member's id, draws the runtime's notices as
// notices and a handoff's answer folded, and its composer completes @members and sends to the group; the group's panel
// holds its members with the lead fixed, how it routes and its members' routines. Drawn into a small fake of Obsidian's
// DOM helpers. Then the store every chat's tail is read through, which reads the group chats too.
const NOW = Date.parse("2026-11-27T20:00:00.000Z");
const VAULT = path.resolve(__dirname, "../../data/fixtures/agents-vault");
const NODE = "/usr/local/bin/node";

type Opts = { cls?: string; text?: string; attr?: Record<string, string>; href?: string; value?: string };
type Ev = { key?: string; shiftKey?: boolean; isComposing?: boolean; target?: El };
class El {
  kids: El[] = [];
  cls = new Set<string>();
  attrs = new Map<string, string>();
  own: string;
  disabled = false;
  readOnly = false;
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  focused = false;
  defaulted = 0;
  props = new Map<string, string>();
  style = { setProperty: (k: string, v: string) => { this.props.set(k, v); } };
  onkeydown: ((e: unknown) => void) | null = null;
  private on = new Map<string, ((e: unknown) => void)[]>();
  constructor(public tag: string, o: Opts = {}) {
    for (const c of (o.cls ?? "").split(/\s+/).filter(Boolean)) this.cls.add(c);
    for (const [k, v] of Object.entries(o.attr ?? {})) this.attrs.set(k, v);
    if (o.href !== undefined) this.attrs.set("href", o.href);
    if (o.value !== undefined) this.value = o.value;
    this.own = o.text ?? "";
  }
  createEl(tag: string, o?: Opts): El { const e = new El(tag, o); this.kids.push(e); return e; }
  createDiv(o?: Opts): El { return this.createEl("div", o); }
  createSpan(o?: Opts): El { return this.createEl("span", o); }
  setAttr(k: string, v: string): void { this.attrs.set(k, v); }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string): void { this.attrs.delete(k); }
  addClass(c: string): void { this.cls.add(c); }
  removeClass(c: string): void { this.cls.delete(c); }
  toggleClass(c: string, on: boolean): void { if (on) this.cls.add(c); else this.cls.delete(c); }
  empty(): void { this.kids = []; }
  setText(s: string): void { this.own = s; this.kids = []; }
  focus(): void { this.focused = true; }
  setSelectionRange(a: number, b: number): void { this.selectionStart = a; this.selectionEnd = b; }
  addEventListener(ev: string, fn: (e: unknown) => void): void { this.on.set(ev, [...(this.on.get(ev) ?? []), fn]); }
  get text(): string { return this.own + this.kids.map((k) => k.text).join(""); }
  all(): El[] { return [this, ...this.kids.flatMap((k) => k.all())]; }
  find(cls: string): El[] { return this.all().filter((e) => e.cls.has(cls)); }
  one(cls: string): El { const e = this.find(cls)[0]; assert.ok(e, `no .${cls}`); return e; }
  buttons(): El[] { return this.all().filter((e) => e.tag === "button"); }
  button(label: string | RegExp): El {
    const b = this.buttons().find((e) => (typeof label === "string" ? e.text === label : label.test(e.text)));
    assert.ok(b, `no button ${String(label)} among ${JSON.stringify(this.buttons().map((x) => x.text))}`);
    return b;
  }
  fire(ev: string, e: Ev = {}): El {
    const evt = { preventDefault: () => { this.defaulted++; }, stopPropagation() {}, target: this, ...e };
    for (const fn of this.on.get(ev) ?? []) fn(evt);
    if (ev === "keydown") this.onkeydown?.(evt);
    return this;
  }
  /** Types into a text box as a person does: the new value, the caret at its end, then input. */
  type(v: string): void { this.value = v; this.selectionStart = this.selectionEnd = v.length; this.fire("input"); this.fire("keyup", { key: v.slice(-1) }); }
}
const html = (e: El) => e as unknown as HTMLElement;
const rows = (...lines: Record<string, unknown>[]): ThreadRow[] => parseThread(lines.map((l) => JSON.stringify({ schema: 1, ...l })).join("\n")).rows;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

const CREW: GroupLive = { id: "crew", name: "The crew", members: ["assistant", "researcher"], last: null, running: [], queued: 0, stalledOn: [], error: null };
const NAMES: Record<string, string> = { persona: "Chief", assistant: "Assistant", researcher: "researcher" };
const groupRow = (over: Partial<ListRow> = {}): ListRow => ({
  id: "crew", name: "The crew", about: "", colour: INK, status: "idle", needs: null, since: null, last: null, lastKind: null, lastTs: null, cards: 0, gates: 0,
  host: null, held: false, queued: 0, stalled: false, readOnly: false, noAgent: false, lead: false, faces: [], broken: null, ...over,
});

/** A group's thread as the runtime writes one (Task 15): the user's message, the lead's reply, its handoff to a member and
 *  the member's answer (repeated as its message, then the answer row), a step run, a member's card, the notices. */
const THREAD = rows(
  { id: "g1", ts: "2026-11-27T10:00:00.000Z", kind: "user", from: "user", text: "What is due this week?" },
  { id: "g2", ts: "2026-11-27T10:00:02.000Z", kind: "run", from: "agent:persona", phase: "start", run: "run_p1", input: "g1" },
  { id: "g3", ts: "2026-11-27T10:00:04.000Z", kind: "ask", from: "agent:persona", to: "assistant", task: "List this week's invoices", ref: "h_g1", via: "turn" },
  { id: "g4", ts: "2026-11-27T10:00:06.000Z", kind: "step", from: "agent:assistant", tool: "Read", summary: "notes/invoices.md" },
  { id: "g5", ts: "2026-11-27T10:00:07.000Z", kind: "step", from: "agent:assistant", tool: "Grep", summary: "due" },
  { id: "g6", ts: "2026-11-27T10:00:08.000Z", kind: "text", from: "agent:assistant", text: "Two invoices, both due Friday." },
  { id: "g7", ts: "2026-11-27T10:00:09.000Z", kind: "answer", from: "agent:assistant", ref: "h_g1", status: "ok", text: "Two invoices, both due Friday.", via: "turn" },
  { id: "g8", ts: "2026-11-27T10:00:12.000Z", kind: "text", from: "agent:persona", text: "Two invoices, both **Friday**." },
  { id: "g9", ts: "2026-11-27T10:00:13.000Z", kind: "run", from: "agent:persona", phase: "end", run: "run_p1", status: "ok", usd: 0.02 },
  { id: "g10", ts: "2026-11-27T10:05:00.000Z", kind: "user", from: "user", text: "@researcher any releases?" },
  { id: "g11", ts: "2026-11-27T10:05:04.000Z", kind: "card", from: "agent:researcher", agent: "researcher", type: "approval", card: "c_grp00001", title: "researcher wants to use WebFetch", body: "https://example.com/releases", actions: ["allow", "always", "deny"], rule: "WebFetch(domain:example.com)", expiresAt: "2026-11-28T10:05:04.000Z" },
  { id: "g12", ts: "2026-11-27T10:06:00.000Z", kind: "run", from: "aos", phase: "end", run: null, status: "no-lead", error: "No lead took this message: the Chief of Staff is off (persona/DISABLED). @-mention a member to reach it." },
  { id: "g13", ts: "2026-11-27T10:07:00.000Z", kind: "run", from: "aos", phase: "end", run: null, status: "max-hops", error: "The chain stopped after 8 hops (agents.maxHops)." },
  { id: "g14", ts: "2026-11-27T10:08:00.000Z", kind: "run", from: "aos", phase: "end", run: null, status: "moved-on", agent: "assistant", error: "Assistant moved on from a card in its chat" },
  { id: "g15", ts: "2026-11-27T10:09:00.000Z", kind: "run", from: "agent:researcher", phase: "end", run: "run_r1", status: "failed", error: "the host exited 1" },
);

interface Calls { runs: { key: string; args: string[]; timeoutMs?: number }[]; drafts: string[]; fails: { key: string; text: string }[]; toggles: string[]; terms: string[] }

function harness(o: Partial<GroupChatCtx> = {}) {
  const calls: Calls = { runs: [], drafts: [], fails: [], toggles: [], terms: [] };
  let next: (() => void) | null = null;
  const ran = new Promise<void>((r) => { next = r; });
  const ctx: GroupChatCtx = {
    group: CREW, row: groupRow(), rows: THREAD, more: false, hosts: ["claude"] as SessionHost[], personaOff: false, now: new Date(NOW),
    name: (id) => NAMES[id] ?? id, colour: (id) => colourOf({ id }),
    liveOf: () => null, expanded: new Set(), draft: "", setDraft: (t) => { calls.drafts.push(t); },
    busy: () => false, error: () => null,
    run: (key, args, ro) => { calls.runs.push({ key, args, ...(ro?.timeoutMs ? { timeoutMs: ro.timeoutMs } : {}) }); ro?.onDone?.(true); next?.(); return Promise.resolve(true); },
    fail: (key, text) => { calls.fails.push({ key, text }); },
    term: (cmd) => { calls.terms.push(cmd); },
    vault: VAULT, node: NODE, hostEnv: { claude: "", codex: "" },
    older: () => {}, toggle: (k) => { calls.toggles.push(k); },
    ...o,
  };
  return { ctx, calls, ran };
}
function draw(ctx: GroupChatCtx): El {
  const main = new El("section");
  renderGroupChat(html(main), ctx);
  return main;
}
const logItems = (main: El) => main.one("aos-ag-log").kids.filter((k) => k.attrs.has("data-item")).map((k) => `${k.attrs.get("data-item")}: ${k.text}`);

test("the group chat names each speaker; the composer's @ completes members", async () => {
  const { ctx, calls } = harness();
  const main = draw(ctx);
  assert.equal(main.one("aos-ag-chattitle").text, "The crew");
  assert.equal(main.one("aos-ag-chathead").one("aos-ag-tag").text, "GROUP");
  assert.equal(main.one("aos-ag-chatabout").text, "Led by Chief · Assistant, researcher");
  const items = logItems(main);
  assert.deepEqual(items.map((s) => s.split(":")[0]), ["user", "ask", "steps", "text", "answer", "text", "user", "card", "notice", "notice", "notice", "run"]);
  // Each row names its speaker: you, the lead by its name, a member by its name, each beside its avatar (D5).
  const msgs = main.find("aos-ag-msg");
  assert.deepEqual(msgs.map((m) => m.one("aos-ag-who").text), ["You", "Assistant", "Chief", "You"]);
  const who = (i: number) => msgs[i].one("aos-ag-avatar");
  assert.deepEqual([who(1).props.get("--aos-ag-colour"), who(1).text, who(1).attrs.get("aria-hidden")], [colourOf({ id: "assistant" }), "A", "true"]);
  assert.deepEqual([who(2).props.get("--aos-ag-colour"), who(2).text], [INK, "★"]);
  assert.ok(who(2).cls.has("is-chief"));
  assert.equal(msgs[0].find("aos-ag-avatar").length, 0, "your own rows stay as a direct chat draws them");
  assert.ok(msgs[0].cls.has("is-you"));
  // The lead's handoff: who asked whom and what, in the group's own thread (no pill to another chat: the exchange is here).
  const ask = main.find("aos-ag-handoff").find((e) => e.cls.has("is-ask"))!;
  assert.match(ask.text, /Chief asked Assistant/);
  assert.match(ask.text, /List this week's invoices/);
  assert.equal(ask.buttons().length, 0);
  // A member's steps fold under its name.
  assert.match(items[2], /^steps: Assistant · 2 steps/);

  // The composer: placeholder and hint say how a message routes; Enter sends one `send --group … --from user`.
  const box = main.one("aos-ag-msgbox");
  assert.equal(box.attrs.get("aria-label"), "Message to The crew");
  assert.equal(box.attrs.get("aria-autocomplete"), "list");
  assert.match(main.one("aos-ag-composehint").text, /naming nobody goes to Chief; @name goes to that member only/);
  box.type("hello all");
  box.fire("keydown", { key: "Enter" });
  assert.deepEqual(calls.runs.at(-1), { key: "send:group:crew", args: ["send", "--group", "crew", "--from", "user", "--", "hello all"] });

  // @ opens the members (ids, plus @everyone), narrowed as you type; ↓ ↑ walk them, Enter puts one in, never sends.
  const second = harness();
  const fresh = draw(second.ctx);
  const b2 = fresh.one("aos-ag-msgbox");
  b2.type("Thanks @");
  let list = fresh.one("aos-ag-mentions");
  assert.equal(list.attrs.get("role"), "listbox");
  const opts = () => fresh.one("aos-ag-mentions").find("aos-ag-mention");
  assert.deepEqual(opts().map((e) => e.attrs.get("data-id")), ["assistant", "researcher", "everyone"]);
  assert.deepEqual(opts().map((e) => e.attrs.get("role")), ["option", "option", "option"]);
  assert.equal(b2.attrs.get("aria-controls"), list.attrs.get("id"));
  assert.equal(b2.attrs.get("aria-activedescendant"), opts()[0].attrs.get("id"));
  assert.equal(opts()[0].attrs.get("aria-selected"), "true");
  b2.fire("keydown", { key: "ArrowDown" });
  assert.equal(b2.attrs.get("aria-activedescendant"), opts()[1].attrs.get("id"));
  b2.fire("keydown", { key: "ArrowUp" });
  b2.fire("keydown", { key: "ArrowUp" });
  assert.equal(b2.attrs.get("aria-activedescendant"), opts()[2].attrs.get("id"), "↑ from the first wraps to the last");
  b2.type("Thanks @re");
  assert.deepEqual(opts().map((e) => e.attrs.get("data-id")), ["researcher"]);
  const before = second.calls.runs.length;
  b2.fire("keydown", { key: "Enter" });
  assert.equal(b2.value, "Thanks @researcher ");
  assert.equal(b2.selectionStart, "Thanks @researcher ".length);
  assert.equal(fresh.find("aos-ag-mentions").filter((e) => !e.cls.has("is-hidden")).length, 0, "closed once one is in");
  assert.equal(b2.attrs.has("aria-activedescendant"), false);
  // Tab takes one too; Escape closes the list and leaves the text.
  b2.type("@ev");
  b2.fire("keydown", { key: "Tab" });
  assert.equal(b2.value, "@everyone ");
  b2.type("@as");
  b2.fire("keydown", { key: "Escape" });
  assert.equal(fresh.find("aos-ag-mentions").filter((e) => !e.cls.has("is-hidden")).length, 0);
  assert.equal(b2.value, "@as");
  // The mouse: a press on an option puts it in (the box keeps the keyboard: the press does not take focus).
  b2.type("cc @");
  const press = opts()[0].fire("mousedown");
  assert.ok(press.defaulted > 0, "the press keeps the focus in the box");
  assert.equal(b2.value, "cc @assistant ");
  assert.equal(second.calls.runs.length, before, "picking a member sent nothing");
  assert.ok(second.calls.drafts.includes("cc @assistant "), "the draft follows");
  // T12: a pick with the caret in the middle of the word replaces the whole mention, not only up to the caret.
  const midWord = (text: string, caret: number): string => {
    b2.value = text; b2.setSelectionRange(caret, caret); b2.fire("input");
    b2.fire("keydown", { key: "Enter" });
    return b2.value;
  };
  assert.equal(midWord("hi @assi", 6), "hi @assistant ", "@as|si");
  assert.equal(b2.selectionStart, "hi @assistant ".length);
  assert.equal(midWord("hi @assi there", 6), "hi @assistant there");
  assert.equal(b2.selectionStart, "hi @assistant there".length - "there".length);
  assert.equal(midWord("@researcher", 3), "@researcher ", "the whole id is the mention, caret inside or not");
  // An @ inside a word (mail@example) or after a name already finished is no mention.
  b2.type("mail@ex");
  assert.equal(fresh.find("aos-ag-mentions").filter((e) => !e.cls.has("is-hidden")).length, 0);
  list = fresh.one("aos-ag-mentions");
  assert.ok(list.cls.has("is-hidden"));
});

test("mentionAt and mentionMatches: an @ at the start or after a non-word character, its query to the caret; members whose id or name starts with it", () => {
  assert.deepEqual(mentionAt("@", 1), { start: 0, query: "" });
  assert.deepEqual(mentionAt("hi @as", 6), { start: 3, query: "as" });
  assert.deepEqual(mentionAt("hi (@as", 7), { start: 4, query: "as" });
  assert.deepEqual(mentionAt("hi @as there", 6), { start: 3, query: "as" }, "the caret ends the query");
  assert.equal(mentionAt("mail@ex", 7), null);
  assert.equal(mentionAt("@assistant done", 15), null);
  assert.equal(mentionAt("hi @as", 2), null);
  const list = [{ id: "assistant", label: "Assistant" }, { id: "researcher", label: "Field Researcher" }, { id: "everyone", label: "everyone in the group" }];
  assert.deepEqual(mentionMatches("", list).map((m) => m.id), ["assistant", "researcher", "everyone"]);
  assert.deepEqual(mentionMatches("AS", list).map((m) => m.id), ["assistant"]);
  assert.deepEqual(mentionMatches("fie", list).map((m) => m.id), ["researcher"], "a word of its name");
  assert.deepEqual(mentionMatches("zz", list), []);
});

test("a run row from aos (no run) is a notice, never a failed turn; a handoff's answer is folded, its outcome shown; a member's failed turn names it", async () => {
  const { ctx, calls } = harness();
  const main = draw(ctx);
  const notices = main.find("aos-ag-notice");
  assert.deepEqual(notices.map((n) => n.attrs.get("data-status")), ["no-lead", "max-hops", "moved-on"]);
  assert.match(notices[0].text, /^No lead took this message: the Chief of Staff is off/);
  assert.match(notices[1].text, /stopped after 8 hops/);
  assert.match(notices[2].text, /Assistant moved on from a card in its chat/);
  assert.ok(notices.every((n) => !n.cls.has("aos-ag-runend")), "no notice reads as a turn that failed");
  // A member's own failed turn names it.
  assert.equal(main.one("aos-ag-runend").text, "researcher: This turn failed: the host exited 1");
  // The answer row repeats the member's message: folded to who answered and how it ended, its words drawn when opened.
  const ans = main.one("aos-ag-answer");
  assert.match(ans.text, /Assistant answered Chief · ok/);
  assert.equal(ans.find("aos-ag-msgtext").length, 0);
  ans.one("aos-ag-answerfold").fire("click");
  assert.deepEqual(calls.toggles, ["answer:g7"]);
  const open = draw({ ...ctx, expanded: new Set(["answer:g7"]) }).one("aos-ag-answer");
  assert.equal(open.one("aos-ag-msgtext").text, "Two invoices, both due Friday.");
  // An answer that did not end ok says so folded (it records killed, stopped or failed outcomes).
  const killed = draw({ ...ctx, rows: rows({ id: "k1", ts: "2026-11-27T11:00:00.000Z", kind: "answer", from: "agent:assistant", ref: "h_k", status: "killed", text: "The turn was killed." }) });
  assert.match(killed.one("aos-ag-answer").text, /Assistant answered Chief · killed/);
  assert.ok(killed.one("aos-ag-answer").cls.has("is-killed"));
});

test("a member's card in the group is answered through the member's id: Allow once runs decide <member> <card> allow", async () => {
  const { ctx, calls, ran } = harness();
  const main = draw(ctx);
  const card = main.find("aos-ag-card").find((c) => c.attrs.get("data-card") === "c_grp00001")!;
  assert.ok(card.cls.has("is-open"));
  assert.deepEqual(card.buttons().map((b) => b.text), ["Allow once", "Always allow", "Deny"]);
  card.button("Allow once").fire("click");
  await ran;
  assert.deepEqual(calls.runs.at(-1)!.args, ["decide", "researcher", "c_grp00001", "allow", "--expect", sha256("https://example.com/releases")], "Allow names the body it showed (F1)");
  assert.equal(calls.runs.at(-1)!.key, "card:c_grp00001");
  // Answered (its decision row in the group's thread): the outcome, no buttons.
  const done = draw({ ...ctx, rows: [...THREAD, ...rows({ id: "d1", ts: "2026-11-27T10:05:30.000Z", kind: "decision", from: "user", agent: "researcher", card: "c_grp00001", choice: "allow", by: "user" })] });
  const c2 = done.find("aos-ag-card").find((c) => c.attrs.get("data-card") === "c_grp00001")!;
  assert.equal(c2.buttons().length, 0);
  assert.equal(c2.one("aos-ag-cardout").text, "Allowed once");
  // A member's routine card: Create sends the hash of the body it shows, with the member's id.
  const body = "Name: Release digest\nSchedule: 0 9 * * 1\nRuns as: researcher\nFile: brain/routines/release-digest.md\n\nList the releases.";
  const h2 = harness({ rows: rows({ id: "r1", ts: "2026-11-27T12:00:00.000Z", kind: "card", from: "agent:researcher", agent: "researcher", type: "routine", card: "c_grp00002", title: "researcher proposed a routine: Release digest", body, actions: ["allow", "deny"], expiresAt: "2026-11-28T12:00:00.000Z" }) });
  draw(h2.ctx).button("Create").fire("click");
  await h2.ran;
  assert.deepEqual(h2.calls.runs.at(-1)!.args, ["decide", "researcher", "c_grp00002", "allow", "--expect", sha256(body)]);
  // A codex-blocked card from a member's group turn: its group session is no chat Open in Code can resume, so no button.
  const h3 = harness({ rows: rows({ id: "x1", ts: "2026-11-27T12:00:00.000Z", kind: "card", from: "agent:researcher", agent: "researcher", type: "codex-blocked", card: "c_grp00003", title: "Codex stopped at an action that needs you", body: "Continue in Code (codex resume s1)" }) });
  const blocked = draw(h3.ctx).find("aos-ag-card")[0];
  assert.equal(blocked.buttons().length, 0);
  assert.match(blocked.one("aos-ag-cardout").text, /researcher's own chat/);
});

test("the group chat's Stop runs stop <id> for each running member through the tab's runner; Stopping… while busy; the group's own waiting count (fix F2)", async () => {
  const h = harness({ group: { ...CREW, running: ["persona", "assistant"], queued: 2 }, row: groupRow({ status: "working" }) });
  const main = draw(h.ctx);
  const line = main.one("aos-ag-working");
  assert.equal(line.one("aos-ag-workingtext").text, "Chief and Assistant are working…");
  assert.equal(line.one("aos-ag-queued").text, "2 messages waiting");
  const stop = line.one("aos-ag-stop");
  assert.equal(stop.text, "Stop");
  assert.equal(stop.attrs.get("title"), "Stop the turns of Chief and Assistant and drop the messages waiting for them (all of their queued messages, from their own chats and other groups too)");
  stop.fire("click");
  await h.ran;
  assert.deepEqual(h.calls.runs.map((r) => [r.key, r.args]), [["stop:persona", ["stop", "persona"]], ["stop:assistant", ["stop", "assistant"]]]);
  // Busy: one of those stops still running.
  const busy = draw({ ...h.ctx, busy: (k) => k === "stop:assistant" }).one("aos-ag-stop");
  assert.deepEqual([busy.text, busy.disabled], ["Stopping…", true]);
  // Nobody running but inputs waiting (a member's worker starting): the count, no Stop.
  const waiting = draw(harness({ group: { ...CREW, running: [], queued: 1 } }).ctx).one("aos-ag-working");
  assert.equal(waiting.one("aos-ag-queued").text, "1 message waiting");
  assert.equal(waiting.find("aos-ag-stop").length, 0);
  // Quiet: no working line.
  assert.equal(draw(harness().ctx).find("aos-ag-working").length, 0);
});

test("the group composer: Working names who runs; the Chief of Staff off says a message naming nobody gets no answer until it is back, and @member still works (D19); a broken GROUP.md takes no message", async () => {
  const running = draw(harness({ group: { ...CREW, running: ["persona", "assistant"] }, row: groupRow({ status: "working" }) }).ctx);
  assert.equal(running.one("aos-ag-working").one("aos-ag-workingtext").text, "Chief and Assistant are working…");
  // Off: the composer stays on and says so; a message to @researcher still sends.
  const off = harness({ personaOff: true });
  const st = groupComposerState(off.ctx);
  assert.equal(st.why, null);
  assert.equal(st.note, "The Chief of Staff is off: a message naming nobody gets no answer until it is back. @name still reaches a member.");
  const main = draw(off.ctx);
  assert.equal(main.one("aos-ag-composenote").text, st.note);
  const box = main.one("aos-ag-msgbox");
  assert.equal(box.disabled, false);
  box.type("@researcher any news?");
  box.fire("keydown", { key: "Enter" });
  assert.deepEqual(off.calls.runs.at(-1)!.args, ["send", "--group", "crew", "--from", "user", "--", "@researcher any news?"]);
  // No host on, or GROUP.md that does not parse: off, saying why.
  assert.match(groupComposerState(harness({ hosts: [] }).ctx).why ?? "", /No host is on/);
  const broken = harness({ group: { ...CREW, error: "group crew's GROUP.md does not parse (bad line 2)" }, row: groupRow({ broken: "group crew's GROUP.md does not parse (bad line 2)" }) });
  assert.match(groupComposerState(broken.ctx).why ?? "", /GROUP\.md does not parse/);
  assert.equal(draw(broken.ctx).one("aos-ag-msgbox").disabled, true);
});

// Final review F9: a group's inputs waiting on members with no worker (stalledOn) never read Working: the count says how
// to run them, and Stop drops what waits for those members.
test("a group's stalled inputs read N waiting: send a message to run them, or Stop; Stop names the members they wait on (F9)", async () => {
  const h = harness({ group: { ...CREW, running: [], queued: 2, stalledOn: ["researcher"] } });
  const line = draw(h.ctx).one("aos-ag-working");
  assert.equal(line.find("aos-ag-workingtext").length, 0);
  assert.equal(line.one("aos-ag-queued").text, "2 waiting: send a message to run them, or Stop");
  const stop = line.one("aos-ag-stop");
  assert.equal(stop.attrs.get("title"), "Drop the messages waiting for researcher (all of its queued messages, from its own chat and other groups too)");
  stop.fire("click");
  await h.ran;
  assert.deepEqual(h.calls.runs.map((r) => r.args), [["stop", "researcher"]]);
  // a member running in it: Working, as before, whatever else waits
  const busy = draw(harness({ group: { ...CREW, running: ["assistant"], queued: 1, stalledOn: ["researcher"] } }).ctx).one("aos-ag-working");
  assert.equal(busy.one("aos-ag-workingtext").text, "Assistant is working…");
  assert.equal(busy.one("aos-ag-queued").text, "1 message waiting");
});

// Final review F12: the @ list closed with Escape stays closed across a redraw (the tab keeps its state per chat, as the
// draft), and a Chief of Staff never set up is named so in the group's note.
test("the @ list closed with Escape stays closed across a redraw; a Chief of Staff never set up is named so (F12)", async () => {
  const ui = { dismissed: null, open: null };
  const h = harness({ mentionUi: ui });
  const one = draw(h.ctx);
  const box = one.one("aos-ag-msgbox");
  box.type("hi @as");
  assert.equal(one.find("aos-ag-mentions").filter((e) => !e.cls.has("is-hidden")).length, 1, "open");
  box.fire("keydown", { key: "Escape" });
  // a row lands: the tab draws the chat again, puts the caret back and tells the box (aos-ag-caret)
  const two = draw({ ...h.ctx, draft: "hi @as" });
  const again = two.one("aos-ag-msgbox");
  again.setSelectionRange(6, 6);
  again.fire("aos-ag-caret");
  assert.equal(two.find("aos-ag-mentions").filter((e) => !e.cls.has("is-hidden")).length, 0, "still closed");
  // a new @ opens it again
  again.type("hi @as @re");
  assert.equal(two.find("aos-ag-mentions").filter((e) => !e.cls.has("is-hidden")).length, 1);
  assert.equal(groupComposerState(harness({ personaOff: true, personaSetUp: false }).ctx).note,
    "The Chief of Staff is not set up yet: a message naming nobody gets no answer until it is (Set up… on its card). @name still reaches a member.");
});

// ── the group panel (H3) ──

const ROUTINES: Routine[] = [
  { slug: "release-digest", name: "Release digest", kind: "prompt", schedule: "0 9 * * 1", enabled: true, agent: "researcher" },
  { slug: "inbox-sweep", name: "Inbox sweep", kind: "prompt", schedule: "0 8 * * *", enabled: true, agent: "assistant" },
  { slug: "weekly-brief", name: "Weekly brief", kind: "duty", schedule: "0 7 * * 1", enabled: true, agent: "persona" },
  { slug: "penny-only", name: "Penny's", kind: "prompt", schedule: "0 6 * * *", enabled: true, agent: "penny" },
].map((r) => ({ ...r, errors: [] }) as unknown as Routine);

function panelHarness(o: Partial<GroupPanelCtx> = {}) {
  const calls = { runs: [] as { key: string; args: string[] }[], fails: [] as string[], tabs: [] as string[], files: [] as string[], renders: 0 };
  const ctx: GroupPanelCtx = {
    group: CREW, leadName: "Chief", personaOff: false, maxHops: 8,
    agents: [{ id: "assistant", name: "Assistant" }, { id: "researcher", name: "researcher" }, { id: "penny", name: "Penny" }],
    name: (id) => NAMES[id] ?? id, colour: (id) => colourOf({ id }),
    routines: groupRoutines(ROUTINES, parseState(null), ["assistant", "researcher"], new Date(NOW)), now: new Date(NOW),
    ui: { addPick: new Map() },
    busy: () => false, error: () => null,
    run: (key, args) => { calls.runs.push({ key, args }); return Promise.resolve(true); },
    fail: (_k, text) => { calls.fails.push(text); },
    openTab: (t) => { calls.tabs.push(t); }, openFile: (p) => { calls.files.push(p); }, render: () => { calls.renders++; },
    ...o,
  };
  return { ctx, calls };
}
function drawPanel(ctx: GroupPanelCtx): El {
  const host = new El("div");
  renderGroupPanel(html(host), ctx);
  return host;
}

test("the group panel: members with LEAD fixed, add and remove, how it routes, its routines", async () => {
  const { ctx, calls } = panelHarness();
  const p = drawPanel(ctx);
  assert.deepEqual(p.find("aos-ag-psec").map((s) => s.attrs.get("data-sec")), ["members", "routing", "routines"]);
  // Members: the Chief of Staff first, LEAD, never removable; each member with its avatar and Remove.
  const rowsOf = p.one("aos-ag-psec").find("aos-ag-member");
  assert.deepEqual(rowsOf.map((r) => r.attrs.get("data-member")), [PERSONA_ID, "assistant", "researcher"]);
  assert.equal(rowsOf[0].one("aos-ag-memberlead").text, "LEAD");
  assert.equal(rowsOf[0].buttons().length, 0, "the lead is never removed");
  assert.equal(rowsOf[0].one("aos-ag-avatar").text, "★");
  assert.equal(rowsOf[1].one("aos-ag-membername").text, "Assistant");
  assert.equal(rowsOf[1].one("aos-ag-avatar").props.get("--aos-ag-colour"), colourOf({ id: "assistant" }));
  rowsOf[1].button("Remove").fire("click");
  assert.deepEqual(calls.runs.at(-1), { key: "group-remove:crew:assistant", args: ["group", "remove", "crew", "assistant"] });
  // Add: a picker of your agents not in the group, and Add, off until one is picked.
  const add = p.one("aos-ag-memberadd");
  const pick = add.all().find((e) => e.tag === "select")!;
  assert.deepEqual(pick.kids.map((o) => o.attrs.get("value") ?? o.value), ["", "penny"]);
  assert.equal(add.button("Add").disabled, true);
  pick.value = "penny";
  pick.fire("change");
  assert.equal(ctx.ui.addPick.get("crew"), "penny");
  const again = drawPanel(ctx);
  again.one("aos-ag-memberadd").button("Add").fire("click");
  assert.deepEqual(calls.runs.at(-1), { key: "group-add:crew", args: ["group", "add", "crew", "penny"] });
  // Every agent already in: no picker, a line says so.
  const full = drawPanel(panelHarness({ agents: [{ id: "assistant", name: "Assistant" }, { id: "researcher", name: "researcher" }] }).ctx);
  assert.equal(full.find("aos-ag-memberadd").length, 0);
  assert.match(full.one("aos-ag-psec").text, /Every one of your agents is in this group/);
  // How it routes: D14 in one paragraph; with the Chief of Staff off, D19 too.
  const route = p.find("aos-ag-psec")[1].one("aos-ag-ptext").text;
  assert.match(route, /A message naming nobody goes to Chief/);
  assert.match(route, /@name goes to that member only, and @everyone to all/);
  assert.match(route, /replies wake nobody/);
  assert.match(route, /after 8 handoffs/);
  const offRoute = drawPanel(panelHarness({ personaOff: true }).ctx).find("aos-ag-psec")[1].text;
  assert.match(offRoute, /The Chief of Staff is off: a message naming nobody gets no answer until it is back/);
  // Routines: the members' agent routines, grouped by member, read-only, each a link to the Routines tab; never a duty of
  // the Chief of Staff's nor another agent's.
  const r = p.find("aos-ag-psec")[2];
  assert.deepEqual(r.find("aos-ag-psub").map((s) => s.text), ["Assistant", "researcher"]);
  assert.deepEqual(r.find("aos-ag-routinename").map((s) => s.text), ["Inbox sweep", "Release digest"]);
  assert.equal(r.buttons().length, 0, "read-only");
  const links = r.all().filter((e) => e.tag === "a");
  assert.equal(links.length, 2);
  links[0].fire("click");
  assert.deepEqual(calls.tabs, ["routines"]);
  assert.match(r.text, /A routine posts to its agent's own chat/);
  // No routine: one line.
  const none = drawPanel(panelHarness({ routines: [] }).ctx).find("aos-ag-psec")[2];
  assert.match(none.one("aos-ag-pempty").text, /No routine runs as a member of this group/);
  // A GROUP.md that does not parse: why, and Open GROUP.md; no member is changed from here.
  const bh = panelHarness({ group: { ...CREW, members: [], error: "group crew's GROUP.md does not parse (bad line 2)" } });
  const broken = drawPanel(bh.ctx);
  assert.match(broken.one("aos-ag-psec").text, /GROUP\.md does not parse/);
  assert.equal(broken.find("aos-ag-memberadd").length, 0);
  broken.all().find((e) => e.tag === "a" && /Open GROUP\.md/.test(e.text))!.fire("click");
  assert.deepEqual(bh.calls.files, ["persona/groups/crew/GROUP.md"]);
});

test("groupRoutines: each id's prompt routines (agent: <id>), in the order given, ids with none left out; never a duty", () => {
  const out = groupRoutines(ROUTINES, parseState(null), ["researcher", "assistant", "persona", "nobody"], new Date(NOW));
  assert.deepEqual(out.map((g) => [g.id, g.rows.map((r) => r.routine.slug)]), [["researcher", ["release-digest"]], ["assistant", ["inbox-sweep"]]]);
  assert.deepEqual(out[0].rows[0], buildRows([ROUTINES[0]], parseState(null), new Date(NOW))[0]);
});

// ── the store (agentChats): group chats too ──

test("ChatTails reads the group chats too, keyed group:<id>; the badge counts their open cards; a group's write reads that chat alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-groups-"));
  try {
    const put = (rel: string, list: Record<string, unknown>[]) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), list.map((l) => `${JSON.stringify({ schema: 1, ...l })}\n`).join(""));
    };
    put("persona/agents/assistant/thread.jsonl", [{ id: "a1", ts: "2026-11-27T09:00:00.000Z", kind: "text", from: "assistant", text: "hi" }]);
    put("persona/groups/crew/thread.jsonl", [
      { id: "g1", ts: "2026-11-27T10:00:00.000Z", kind: "user", from: "user", text: "@assistant run it" },
      { id: "c1", ts: "2026-11-27T10:00:05.000Z", kind: "card", from: "agent:assistant", agent: "assistant", type: "approval", card: "c_grp00001", title: "t", actions: ["allow", "deny"], expiresAt: "2026-11-28T10:00:05.000Z" },
    ]);
    fs.writeFileSync(path.join(dir, "persona/groups/crew/GROUP.md"), "---\nname: The crew\nmembers: [assistant]\n---\n");
    const reads: string[] = [];
    const counted = { ...hostFs, readBytesSync: (p: string, pos: number, len: number) => { reads.push(path.relative(dir, p)); return hostFs.readBytesSync(p, pos, len); } };
    const chats = new ChatTails(counted, () => dir);
    chats.read();
    assert.deepEqual([...chats.all().keys()], ["assistant"], "all(): the agents' chats, as before");
    assert.deepEqual([...chats.groups().keys()], ["crew"]);
    assert.deepEqual(chats.rows("group:crew").map((r) => r.id), ["g1", "c1"]);
    assert.equal(agentsBadge([], chats.every(), NOW), 1, "the group's open card counts on the rail");
    fs.appendFileSync(path.join(dir, "persona/groups/crew/thread.jsonl"), `${JSON.stringify({ schema: 1, id: "g2", ts: "2026-11-27T10:01:00.000Z", kind: "text", from: "agent:persona", text: "ok" })}\n`);
    reads.length = 0;
    chats.read(["persona/groups/crew/thread.jsonl"]);
    assert.deepEqual([...new Set(reads)], ["persona/groups/crew/thread.jsonl"]);
    assert.equal(chats.rows("group:crew").at(-1)?.id, "g2");
    // GROUP.md is no chat: its event reads nothing (the tab asks aos agent list for the members).
    reads.length = 0;
    chats.read(["persona/groups/crew/GROUP.md"]);
    assert.equal(reads.length, 0);
    // A group that is gone leaves.
    fs.rmSync(path.join(dir, "persona/groups/crew"), { recursive: true });
    chats.read(["persona/groups/crew"]);
    assert.equal(chats.groups().has("crew"), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("parseGroups and parseLive read one list --json answer; a live turn's group is what the group's running says", () => {
  const raw = { schema: 1, agents: [{ id: "assistant", running: true, run: "r1", held: false, queued: 0, workdirs: [], sessionHost: "claude", last: null }], groups: [{ id: "crew", name: "The crew", members: ["assistant"], last: null, running: ["assistant"] }] };
  const live: Map<string, AgentLive> = parseLive(raw);
  assert.equal(live.get("assistant")!.running, true);
  assert.deepEqual(parseGroups(raw).get("crew")!.running, ["assistant"]);
});
