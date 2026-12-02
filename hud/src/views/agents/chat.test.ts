import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import {
  CHAT_WINDOW, PERSONA_ID, ListInput, ListModel, ThreadRow, gatesFor, listModel, needsYou, parseLive, parseThread, readPersona, scanOpenCards, tailThread } from "../../data/agentThreads";
import { readThread, threadIds } from "../../data/fixtures/threads";
import { readAgents } from "../../data/agents";
import { readTeams, diskAdapter, expectOf } from "../../data/teams";
import { agentsBadge } from "../../data/badges";
import { attachCommand, bodyHash, DECIDE_TIMEOUT_MS } from "../../data/agentWriter";
import { ChatTails } from "../../data/agentChats";
import { fs as hostFs, HostFs } from "../../host";
import type { SessionHost } from "../../data/aosConfig";
import type { TeamsCtx } from "../teams/ui";
import { findRow, linkTarget, withMade } from "./List";
import { renderChat, ChatCtx } from "./Chat";

// The Agents chat (spec 2026-11-29-agents-chat §4.1, §4.7, D8, D9, D11, D12, D16, D17, D28; Review focus 4): a chat's rows
// in order with its steps folded, the Asked pill, the cards (approval, instructions, routine, codex-blocked, cap) and
// their buttons, the pending gates drawn at their open time, Open in Code and the composer; drawn into a small fake of
// Obsidian's DOM helpers against the fixture vault Task 10's models read. Then the store every chat's tail is read
// through (one read per chat write, shared by the rail's badge and the tab) and the link that opens a folded team.
const VAULT = path.resolve(__dirname, "../../data/fixtures/agents-vault");
const NODE = "/usr/local/bin/node";
/** The fixture's clock: assistant's approval card (24 h) is open, the Dev team's discuss gate is pending. */
const NOW = Date.parse("2026-11-27T20:00:00.000Z");

type Opts = { cls?: string; text?: string; attr?: Record<string, string>; href?: string; value?: string };
type Ev = { key?: string; shiftKey?: boolean; isComposing?: boolean; target?: El };
class El {
  kids: El[] = [];
  cls = new Set<string>();
  attrs = new Map<string, string>();
  own: string;
  disabled = false;
  value = "";
  focused = false;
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
  addClass(c: string): void { this.cls.add(c); }
  toggleClass(c: string, on: boolean): void { if (on) this.cls.add(c); else this.cls.delete(c); }
  empty(): void { this.kids = []; }
  setText(s: string): void { this.own = s; this.kids = []; }
  appendText(s: string): void { this.kids.push(new El("#text", { text: s })); }
  focus(): void { this.focused = true; }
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
  fire(ev: string, e: Ev = {}): void {
    const evt = { preventDefault() {}, stopPropagation() {}, target: this, ...e };
    for (const fn of this.on.get(ev) ?? []) fn(evt);
    if (ev === "keydown") this.onkeydown?.(evt);
  }
}
const html = (e: El) => e as unknown as HTMLElement;

async function input(over: Partial<ListInput> = {}): Promise<ListInput> {
  return {
    agents: readAgents(VAULT), teams: await readTeams(diskAdapter(VAULT)),
    threads: new Map(threadIds(VAULT).map((id) => [id, readThread(VAULT, id, { last: CHAT_WINDOW }).rows])),
    live: new Map(), persona: readPersona(VAULT), now: NOW, ...over,
  };
}
const rowsOf = (id: string): ThreadRow[] => readThread(VAULT, id).rows;
/** Rows from JSON lines, as a thread file holds them. */
const rows = (...lines: Record<string, unknown>[]): ThreadRow[] => parseThread(lines.map((l) => JSON.stringify({ schema: 1, ...l })).join("\n")).rows;

interface Calls {
  runs: { key: string; args: string[]; timeoutMs?: number }[];
  terms: { cmd: string; host: string }[];
  opens: { id: string; ref: string | null }[];
  toggles: string[];
  older: number;
  drafts: string[];
  fails: { key: string; text: string }[];
  teamActs: { key: string; args: string[] }[];
  md: string[];
  /** Resolves when the next run is called (a card's Allow hashes its text first, which is async). */
  next: Promise<void>;
  /** The last run's answer: awaited after the caller's own handler on it, which was attached first. */
  last: Promise<boolean>;
}

/** The ctx the tab hands renderChat, recording what the chat asks of it. */
async function harness(id: string, o: Partial<ChatCtx> & { model?: ListModel; teams?: Awaited<ReturnType<typeof readTeams>>; withMd?: boolean } = {}) {
  const inp = await input();
  const model = o.model ?? listModel(inp);
  const teams = o.teams ?? inp.teams;
  // `next` resolves on a run not yet awaited (one may have run already, synchronously, inside the click), else on the next.
  let unseen = 0;
  let waiter: (() => void) | null = null;
  const calls = { runs: [], terms: [], opens: [], toggles: [], older: 0, drafts: [], fails: [], teamActs: [], md: [], last: Promise.resolve(true) } as unknown as Calls;
  Object.defineProperty(calls, "next", {
    get: (): Promise<void> => {
      if (unseen > 0) { unseen--; return Promise.resolve(); }
      return new Promise<void>((r) => { waiter = r; });
    },
  });
  const ran = () => { if (waiter) { const w = waiter; waiter = null; w(); } else unseen++; };
  const row = findRow(model, id);
  assert.ok(row, `no row ${id}`);
  const teamsCtx = (t: (typeof teams)[number]): TeamsCtx => ({
    app: {} as TeamsCtx["app"], teams, team: t, agents: inp.agents, hosts: ["claude", "codex"], presets: null, teamCmd: "aos team", hostEnv: { claude: "", codex: "" },
    now: new Date(NOW), ui: { team: null, view: "items", gateUsd: new Map(), budgetUsd: new Map(), openItem: null, showDone: new Set(), channelItem: null, drafts: new Map(), addPick: new Map() },
    busy: () => false, error: () => null,
    act: async (key, args) => { calls.teamActs.push({ key, args }); return true; },
    term: (cmd, host) => { calls.terms.push({ cmd, host: host ?? "shell" }); }, render: () => {}, select: () => {}, openFile: () => {},
  });
  const ctx: ChatCtx = {
    id, row, rows: rowsOf(id), more: false, gates: gatesFor(teams, inp.persona, id), live: null, hosts: ["claude", "codex"] as SessionHost[],
    personaOff: model.hero.off, now: new Date(NOW), name: (a) => (a === PERSONA_ID ? model.hero.name : findRow(model, a)?.name ?? a),
    expanded: new Set(), draft: "", focusRef: null, vault: VAULT, node: NODE, hostEnv: { claude: "", codex: "" },
    busy: () => false, error: () => null,
    run: (key, args, ro) => {
      calls.runs.push({ key, args, ...(ro?.timeoutMs ? { timeoutMs: ro.timeoutMs } : {}) });
      const p = Promise.resolve(true);
      calls.last = p;
      ro?.onDone?.(true);
      ran();
      return p;
    },
    fail: (key, text) => { calls.fails.push({ key, text }); },
    term: (cmd, host) => { calls.terms.push({ cmd, host }); },
    open: (a, ref) => { calls.opens.push({ id: a, ref: ref ?? null }); },
    older: () => { calls.older++; },
    toggle: (k) => { calls.toggles.push(k); },
    setDraft: (t) => { calls.drafts.push(t); },
    teamsCtx,
    ...(o.withMd ? { md: (el: HTMLElement, text: string) => { calls.md.push(text); (el as unknown as El).createDiv({ cls: "md", text }); } } : {}),
    ...o,
  };
  return { ctx, calls, model, teams };
}
function draw(ctx: ChatCtx): El {
  const main = new El("section");
  renderChat(html(main), ctx);
  return main;
}
/** What the chat's log shows, in order: each item's kind and its words. */
const logItems = (main: El) => main.one("aos-ag-log").kids.filter((k) => k.attrs.has("data-item")).map((k) => `${k.attrs.get("data-item")}: ${k.text}`);
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

test("user, text and folded step rows render in order", async () => {
  // assistant: the user's message, a run start (not drawn), one step (folded), then its approval card.
  const { ctx, calls } = await harness("assistant");
  const main = draw(ctx);
  assert.equal(main.one("aos-ag-chattitle").text, "assistant");
  const items = logItems(main);
  assert.equal(items.length, 3, JSON.stringify(items));
  assert.match(items[0], /^user: You.*Archive last week's newsletters$/);
  assert.match(items[1], /^steps: 1 step/);
  assert.match(items[2], /^card: /);
  // Folded: the step's tool and summary are not drawn until the fold opens.
  assert.equal(main.find("aos-ag-step").length, 0);
  main.one("aos-ag-stepfold").fire("click");
  assert.deepEqual(calls.toggles, ["steps:r_a3"]);
  const open = draw({ ...ctx, expanded: new Set(["steps:r_a3"]) });
  assert.equal(open.find("aos-ag-step").length, 1);
  assert.match(open.one("aos-ag-step").text, /mcp__mail__search.*newsletters from the last week/);

  // A longer turn: consecutive steps fold into one; text between them breaks the fold; a hidden run row breaks nothing.
  const t = rows(
    { id: "u1", ts: "2026-11-27T09:00:00.000Z", kind: "user", from: "user", text: "<b>bold?</b> & more" },
    { id: "s0", ts: "2026-11-27T09:00:01.000Z", kind: "run", from: "assistant", phase: "start", run: "run_1" },
    { id: "s1", ts: "2026-11-27T09:00:02.000Z", kind: "step", from: "assistant", tool: "Read", summary: "notes/a.md" },
    { id: "s2", ts: "2026-11-27T09:00:03.000Z", kind: "step", from: "assistant", tool: "Grep", summary: "TODO" },
    { id: "t1", ts: "2026-11-27T09:00:04.000Z", kind: "text", from: "assistant", text: "Found **two**." },
    { id: "s3", ts: "2026-11-27T09:00:05.000Z", kind: "step", from: "assistant", tool: "Edit", filePath: "notes/a.md" },
    { id: "t2", ts: "2026-11-27T09:00:06.000Z", kind: "text", from: "assistant", text: "Done." },
    { id: "e1", ts: "2026-11-27T09:00:07.000Z", kind: "run", from: "assistant", phase: "end", run: "run_1", status: "ok", usd: 0.01 },
    { id: "u2", ts: "2026-11-27T09:01:00.000Z", kind: "user", from: "routine:weekly", text: "Weekly sweep" },
    { id: "e2", ts: "2026-11-27T09:01:30.000Z", kind: "run", from: "assistant", phase: "end", run: "run_2", status: "failed", error: "the host exited 1" },
  );
  const m2 = draw({ ...ctx, rows: t });
  assert.deepEqual(logItems(m2).map((s) => s.split(":")[0]), ["user", "steps", "text", "steps", "text", "user", "run"]);
  assert.match(logItems(m2)[1], /2 steps/);
  // Thread text is text: a user's markup is shown as typed, never parsed into elements.
  const user = m2.find("aos-ag-msg")[0];
  assert.equal(user.one("aos-ag-msgtext").text, "<b>bold?</b> & more");
  assert.equal(user.one("aos-ag-msgtext").kids.length, 0);
  // A routine's input says so; a failed turn says why.
  assert.match(logItems(m2)[5], /Routine weekly/);
  assert.match(logItems(m2)[6], /failed.*the host exited 1/);
  // The agent's text goes through the safe Markdown renderer when the tab gives one (MarkdownRenderer: markdown-it with
  // html off, DOMPurify), else it is text; the user's never does.
  const withMd = await harness("assistant", { rows: t, withMd: true });
  draw(withMd.ctx);
  assert.deepEqual(withMd.calls.md, ["Found **two**.", "Done."]);
  assert.equal(m2.find("aos-ag-msgtext")[1].text, "Found **two**.");

  // More rows than the window: "older" asks for the next ones.
  const older = draw({ ...ctx, more: true });
  older.button(/older/i).fire("click");
  assert.equal(calls.older, 1);
});

test("an Asked pill opens the receiver's thread at its ref", async () => {
  // The Chief of Staff asked the researcher (D8): its thread shows the pill and the answer; both open the exchange.
  const { ctx, calls } = await harness(PERSONA_ID, { gates: [] });
  const main = draw(ctx);
  const items = logItems(main);
  assert.deepEqual(items.map((s) => s.split(":")[0]), ["user", "ask", "answer", "text"]);
  const pill = main.one("aos-ag-pill");
  assert.match(pill.text, /Asked researcher/);
  assert.match(main.one("aos-ag-handoff").text, /A short brief on this week's releases/);
  pill.fire("click");
  assert.deepEqual(calls.opens, [{ id: "researcher", ref: "h_p1" }]);
  main.find("aos-ag-handoff")[1].one("aos-ag-pill").fire("click");
  assert.deepEqual(calls.opens[1], { id: "researcher", ref: "h_p1" }, "the answer opens the receiver's side too");
  assert.match(items[2], /researcher answered.*Three releases this week/);

  // The receiver's side: who asked, opening the sender's thread at the same ref; opened at the ref, that row is marked.
  const r = await harness("researcher", { focusRef: "h_p1" });
  const rm = draw(r.ctx);
  const asked = rm.find("aos-ag-handoff")[0];
  assert.equal(asked.attrs.get("data-ref"), "h_p1");
  assert.ok(asked.cls.has("is-focus"));
  assert.match(asked.text, /Chief asked/);
  asked.one("aos-ag-pill").fire("click");
  assert.deepEqual(r.calls.opens, [{ id: PERSONA_ID, ref: "h_p1" }]);
});

test("an approval card's buttons run decide with the card id; an expired card shows expired, no buttons", async () => {
  const { ctx, calls } = await harness("assistant");
  const main = draw(ctx);
  const card = main.one("aos-ag-card");
  assert.equal(card.attrs.get("data-card"), "c_mi3k0a1b2c");
  assert.equal(card.one("aos-ag-cardtitle").text, "assistant wants to use mcp__mail__archive");
  assert.equal(card.one("aos-ag-cardbody").text, "mcp__mail__archive {\"ids\":[12,13]}");
  assert.equal(card.one("aos-ag-carddetail").text, "Archive the two newsletters");
  assert.deepEqual(card.buttons().map((b) => b.text), ["Allow once", "Always allow", "Deny"]);
  assert.match(card.one("aos-ag-cardrule").text, /mcp__mail__archive/);
  card.button("Allow once").fire("click");
  await calls.next;
  card.button("Deny").fire("click");
  await calls.next;
  // final review F1: Allow once names the body it showed (--expect), as an instructions card's Allow does
  assert.deepEqual(calls.runs.map((r) => r.args), [
    ["decide", "assistant", "c_mi3k0a1b2c", "allow", "--expect", sha256("mcp__mail__archive {\"ids\":[12,13]}")],
    ["decide", "assistant", "c_mi3k0a1b2c", "deny"],
  ]);
  // final review F11: each button has its data-focus key, and the card takes the keyboard when its button is gone
  assert.deepEqual(card.buttons().map((b) => b.attrs.get("data-focus")), ["card:c_mi3k0a1b2c:allow", "card:c_mi3k0a1b2c:always", "card:c_mi3k0a1b2c:deny"]);
  assert.equal(card.attrs.get("tabindex"), "-1");
  assert.equal(calls.runs[0].key, "card:c_mi3k0a1b2c");
  assert.equal(calls.runs[0].timeoutMs, DECIDE_TIMEOUT_MS);
  // Busy: its buttons wait for the verdict.
  const busy = draw({ ...ctx, busy: (k) => k === "card:c_mi3k0a1b2c" }).one("aos-ag-card");
  assert.ok(busy.buttons().every((b) => b.disabled));

  // Past its expiry with no decision row: "Expired", no buttons (D28).
  const late = draw({ ...ctx, now: new Date(Date.parse("2026-11-28T08:00:01.000Z")) }).one("aos-ag-card");
  assert.equal(late.buttons().length, 0);
  assert.match(late.one("aos-ag-cardout").text, /^Expired/);
  // A decided card shows its outcome, paired by card id, and no buttons.
  const r = await harness("researcher");
  const decided = draw(r.ctx).one("aos-ag-card");
  assert.equal(decided.buttons().length, 0);
  assert.match(decided.one("aos-ag-cardout").text, /^Allowed once/);
  // The runtime's own expiry and a later message's moved-on read as such.
  const by = (choice: string, who: string, extra: Record<string, unknown> = {}) => draw({
    ...ctx, rows: [...rowsOf("assistant"), ...rows({ id: "d1", ts: "2026-11-27T09:00:00.000Z", kind: "decision", from: "user", card: "c_mi3k0a1b2c", choice, by: who, ...extra })],
  }).one("aos-ag-card");
  assert.match(by("deny", "expired").one("aos-ag-cardout").text, /^Expired/);
  assert.match(by("deny", "moved-on").one("aos-ag-cardout").text, /^Moved on/);
  // R2: a card its turn's end closed (the host that asked was gone) reads as closed, never as the user's deny
  assert.equal(by("deny", "ended", { note: "The turn ended before it was answered." }).one("aos-ag-cardout").text, "Closed · the turn ended");
  assert.match(by("always", "user", { rule: "mcp__mail__archive", note: "The rule was not kept: no. This call was allowed once." }).one("aos-ag-cardout").text,
    /^Always allowed: mcp__mail__archive.*The rule was not kept/);
  assert.equal(by("deny", "user").buttons().length, 0);
});

test("an approval card's Always sends the rule the card proposes, never one from the thread's text", async () => {
  const { ctx, calls } = await harness("assistant");
  draw(ctx).one("aos-ag-card").button("Always allow").fire("click");
  await calls.next;
  assert.deepEqual(calls.runs[0].args, ["decide", "assistant", "c_mi3k0a1b2c", "always", "--rule", "mcp__mail__archive"]);
  // The card's own words name another rule: Always still sends the card's rule field, as one argument after --rule.
  const card = (rule: unknown, extra: Record<string, unknown> = {}) => rows({
    id: "c_zz11yy22xx", card: "c_zz11yy22xx", ts: "2026-11-27T19:00:00.000Z", kind: "card", type: "approval", from: "assistant",
    title: "assistant wants to use Bash --rule Bash(rm -rf /)", body: "--rule Bash(rm -rf /)", detail: "always --rule Bash(*)", rule,
    actions: ["allow", "always", "deny"], expiresAt: "2026-11-28T19:00:00.000Z", ...extra,
  });
  draw({ ...ctx, rows: card("Bash(git status)") }).one("aos-ag-card").button("Always allow").fire("click");
  await calls.next;
  assert.deepEqual(calls.runs[1].args, ["decide", "assistant", "c_zz11yy22xx", "always", "--rule", "Bash(git status)"]);
  // No rule, or one the surface would not pass (a dash first, a line break): no Always button at all.
  for (const bad of [null, "-rf", "Bash(a\nb)", 42]) {
    const c = draw({ ...ctx, rows: card(bad) }).one("aos-ag-card");
    assert.deepEqual(c.buttons().map((b) => b.text), ["Allow once", "Deny"], `rule ${JSON.stringify(bad)}`);
  }
  // A card that offers allow and deny only has no Always, whatever its rule.
  assert.deepEqual(draw({ ...ctx, rows: card("Read", { actions: ["allow", "deny"] }) }).one("aos-ag-card").buttons().map((b) => b.text), ["Allow once", "Deny"]);
});

test("an instructions or routine card's Allow sends the SHA-256 of the exact body it renders", async () => {
  // Leading and trailing white space and non-ASCII: hashed byte for byte, never trimmed or normalised.
  const body = "  You keep the reading list.\n\tCafé — naïve ✓ 日本語 \n\n";
  const { ctx, calls } = await harness("assistant", {
    rows: rows({
      id: "c_in5tr0001", card: "c_in5tr0001", ts: "2026-11-27T19:00:00.000Z", kind: "card", type: "instructions", from: "assistant", target: "assistant",
      title: "assistant drafted its instructions", body, actions: ["allow", "deny"], expiresAt: "2026-11-28T19:00:00.000Z",
    }),
  });
  const card = draw(ctx).one("aos-ag-card");
  assert.equal(card.one("aos-ag-cardbody").text, body, "what is shown is the row's body, as it is");
  assert.equal(card.one("aos-ag-cardbody").tag, "pre");
  assert.deepEqual(card.buttons().map((b) => b.text), ["Allow", "Deny"]);
  card.button("Allow").fire("click");
  await calls.next;
  assert.deepEqual(calls.runs[0].args, ["decide", "assistant", "c_in5tr0001", "allow", "--expect", sha256(body)]);
  assert.notEqual(sha256(body), sha256(body.trim()));
  assert.equal(await bodyHash(body), sha256(body), "bodyHash (Web Crypto) is node's SHA-256 of the UTF-8 bytes");
  card.button("Deny").fire("click");
  await calls.next;
  assert.deepEqual(calls.runs[1].args, ["decide", "assistant", "c_in5tr0001", "deny"]);

  // A routine card (D13): Create hashes its body the same way.
  const rbody = "Name: Morning mail\nSchedule: 0 7 * * * (every day at 07:00)\nRuns as: assistant\nFile: brain/routines/morning-mail.md\n\nSort the mail. ";
  const r = await harness("assistant", {
    rows: rows({
      id: "c_r0ut1ne01", card: "c_r0ut1ne01", ts: "2026-11-27T19:00:00.000Z", kind: "card", type: "routine", from: "assistant", slug: "morning-mail",
      name: "Morning mail", schedule: "0 7 * * *", agent: "assistant", title: "assistant proposed a routine: Morning mail", body: rbody,
      actions: ["allow", "deny"], expiresAt: "2026-11-28T19:00:00.000Z",
    }),
  });
  const rc = draw(r.ctx).one("aos-ag-card");
  assert.equal(rc.one("aos-ag-cardbody").text, rbody);
  assert.deepEqual(rc.buttons().map((b) => b.text), ["Create", "Deny"]);
  rc.button("Create").fire("click");
  await r.calls.next;
  assert.deepEqual(r.calls.runs[0].args, ["decide", "assistant", "c_r0ut1ne01", "allow", "--expect", sha256(rbody)]);
  assert.equal(r.calls.runs[0].timeoutMs, DECIDE_TIMEOUT_MS, "Create runs a routines sync inside decide: it gets the long wait");
  // A card with no body to show offers no Allow: nothing is approved unseen.
  const bare = draw({ ...r.ctx, rows: rows({ id: "c_r0ut1ne02", card: "c_r0ut1ne02", ts: "2026-11-27T19:00:00.000Z", kind: "card", type: "routine", from: "assistant", title: "t", actions: ["allow", "deny"], expiresAt: "2026-11-28T19:00:00.000Z" }) }).one("aos-ag-card");
  assert.deepEqual(bare.buttons().map((b) => b.text), ["Deny"]);
});

test("pending gates draw in persona's chat at their open time and act through today's gate actions", async () => {
  const { ctx, calls, teams } = await harness(PERSONA_ID);
  assert.equal(ctx.gates.length, 1);
  const main = draw(ctx);
  // The Dev team's discuss gate opened at 15:00, after every row in the Chief of Staff's chat: drawn last.
  assert.deepEqual(logItems(main).map((s) => s.split(":")[0]), ["user", "ask", "answer", "text", "gate"]);
  const gate = main.one("aos-at-gate");
  assert.match(gate.text, /site-01/);
  assert.match(gate.text, /Landing page/);
  // A row after it: the gate sits where it opened, not at the end.
  const later = rows({ id: "r_p7", ts: "2026-11-27T16:00:00.000Z", kind: "text", from: "persona", text: "Later." });
  assert.deepEqual(logItems(draw({ ...ctx, rows: [...rowsOf(PERSONA_ID), ...later] })).map((s) => s.split(":")[0]), ["user", "ask", "answer", "text", "gate", "text"]);
  // Approve is today's: `aos team gate approve` with the item as read (--expect), through the team's ctx.
  gate.button(/^Approve/).fire("click");
  assert.equal(calls.teamActs.length, 1);
  const item = teams.find((t) => t.id === "dev")!.board.find((i) => i.id === "site-01")!;
  assert.equal(calls.teamActs[0].key, "gate:dev:site-01");
  assert.deepEqual(calls.teamActs[0].args.slice(0, 6), ["gate", "approve", "dev", "site-01", "--expect", expectOf(item)]);
  // Not written to the thread: the chat's own rows are unchanged.
  assert.equal(ctx.rows.length, rowsOf(PERSONA_ID).length);

  // The Chief of Staff off (D32): the gate goes to its lead's chat, at its open time after the lead's team row.
  const offInput = await input({ persona: { setUp: true, disabled: true, name: "Chief", about: null } });
  const off = await harness("dev-lead", { model: listModel(offInput) });
  const offGates = gatesFor(teams, offInput.persona, "dev-lead");
  assert.equal(gatesFor(teams, offInput.persona, PERSONA_ID).length, 0);
  assert.equal(offGates.length, 1);
  assert.deepEqual(logItems(draw({ ...off.ctx, gates: offGates })).map((s) => s.split(":")[0]), ["team", "gate"]);
});

test("a codex-blocked card's Continue in Code runs attachCommand", async () => {
  const blocked = rows(
    { id: "u1", ts: "2026-11-27T11:00:00.000Z", kind: "user", from: "user", text: "Fetch the releases page" },
    { id: "s1", ts: "2026-11-27T11:00:01.000Z", kind: "run", from: "researcher", phase: "start", run: "run_9", host: "codex", session: "s_r1" },
    { id: "c_c0dexb10c", card: "c_c0dexb10c", ts: "2026-11-27T11:00:30.000Z", kind: "card", type: "codex-blocked", from: "researcher", session: "s_r1",
      title: "Codex stopped at an action that needs you", body: "Codex's automatic review declined: curl. Continue in Code (codex resume s_r1) to run it with your approval." },
    { id: "e1", ts: "2026-11-27T11:00:31.000Z", kind: "run", from: "researcher", phase: "end", run: "run_9", status: "ok" },
  );
  const live = parseLive({ schema: 1, agents: [{ id: "researcher", running: false, held: false, queued: 0, workdirs: [], sessionHost: "codex", last: null }] }).get("researcher")!;
  const { ctx, calls } = await harness("researcher", { rows: blocked, live });
  const card = draw(ctx).one("aos-ag-card");
  assert.ok(card.cls.has("is-codex-blocked"));
  assert.deepEqual(card.buttons().map((b) => b.text), ["Continue in Code"]);
  card.button("Continue in Code").fire("click");
  assert.deepEqual(calls.terms, [{ cmd: attachCommand("researcher", VAULT, NODE), host: "codex" }]);
  assert.equal(calls.runs.length, 0, "nothing is decided: the terminal resumes the session");
  // A later message moved on: the card stays, with no button.
  const past = draw({ ...ctx, rows: [...blocked, ...rows({ id: "u2", ts: "2026-11-27T12:00:00.000Z", kind: "user", from: "user", text: "Never mind" })] }).one("aos-ag-card");
  assert.equal(past.buttons().length, 0);
  // A cap card says why a turn did not run, with no button.
  const cap = draw({ ...ctx, rows: rows({ id: "c_cap0000001", card: "c_cap0000001", ts: "2026-11-27T12:00:00.000Z", kind: "card", type: "cap", from: "researcher", title: "researcher cannot run", body: "Codex is off" }) }).one("aos-ag-card");
  assert.ok(cap.cls.has("is-cap"));
  assert.equal(cap.buttons().length, 0);
  assert.equal(cap.one("aos-ag-cardbody").text, "Codex is off");
});

test("the composer runs send; with the agent's host off it is disabled and says why", async () => {
  const { ctx, calls } = await harness("assistant", { draft: "Archive the rest too" });
  const main = draw(ctx);
  const box = main.one("aos-ag-msgbox");
  assert.equal(box.tag, "textarea");
  assert.equal(box.value, "Archive the rest too");
  assert.equal(box.disabled, false);
  // Shift+Enter adds a line; Enter sends, one `aos agent send` with the text as the one argument after --.
  box.fire("keydown", { key: "Enter", shiftKey: true });
  assert.equal(calls.runs.length, 0);
  box.fire("keydown", { key: "Enter" });
  await calls.next;
  await calls.last;
  assert.deepEqual(calls.runs[0], { key: "send:assistant", args: ["send", "assistant", "--", "Archive the rest too"] });
  assert.deepEqual(calls.drafts, [""], "cleared once sent");
  // Typing keeps the draft in the tab, so a redraw (a row landing) never loses it.
  box.value = "x";
  box.fire("input");
  assert.deepEqual(calls.drafts, ["", "x"]);
  // An open card: sending moves on from it (D28), and the composer says so.
  assert.match(main.one("aos-ag-composehint").text, /open card/);
  // Nothing typed: Send waits.
  assert.equal(draw({ ...ctx, draft: "  " }).one("aos-ag-send").disabled, true);

  // Review focus 4: its conversation is a Claude Code session and Claude Code is off.
  const claudeLive = parseLive({ schema: 1, agents: [{ id: "assistant", running: false, held: false, queued: 0, workdirs: [], sessionHost: "claude", last: null }] }).get("assistant")!;
  const off = draw({ ...ctx, live: claudeLive, hosts: ["codex"] });
  assert.equal(off.one("aos-ag-msgbox").disabled, true);
  assert.equal(off.one("aos-ag-send").disabled, true);
  assert.match(off.one("aos-ag-composewhy").text, /Claude Code session, and Claude Code is off/);
  assert.match(off.one("aos-ag-composewhy").text, /never resumes on Codex/);
  // No host at all; a thread whose agent is gone (Review focus 5); the Chief of Staff off (D19).
  assert.match(draw({ ...ctx, hosts: [] }).one("aos-ag-composewhy").text, /Turn on Claude Code or Codex/);
  const gone = await harness("gone");
  const g = draw(gone.ctx);
  assert.equal(g.one("aos-ag-msgbox").disabled, true);
  assert.match(g.one("aos-ag-composewhy").text, /no agent/i);
  const offModel = listModel(await input({ persona: { setUp: true, disabled: true, name: "Chief", about: null } }));
  const p = await harness(PERSONA_ID, { model: offModel, personaOff: true });
  assert.match(draw(p.ctx).one("aos-ag-composewhy").text, /Chief of Staff is off/);
  // Signed out, which only the turn finds: its cap card is the last word, and the composer says so but stays on.
  const capped = draw({ ...ctx, rows: rows({ id: "c_cap0000002", card: "c_cap0000002", ts: "2026-11-27T19:00:00.000Z", kind: "card", type: "cap", from: "assistant", title: "assistant's conversation is on Claude Code", body: "… Turn Claude Code back on (or sign in) to go on." }) });
  assert.equal(capped.one("aos-ag-msgbox").disabled, false);
  assert.match(capped.one("aos-ag-composenote").text, /conversation is on Claude Code/);
});

test("an agent's own chat never reads group work as its own: Working in <group>…, Stop titled for that group, the hint to match, its own inputs waiting only (fix F1)", async () => {
  // researcher's live turn serves the crew (the tab finds it in the group's running), one of its own inputs and two of the
  // crew's wait in its queue.
  const live = parseLive({ schema: 1, agents: [{ id: "researcher", running: true, run: "run_g", held: false, queued: 3, queuedBy: { direct: 1, "group:crew": 2 }, workdirs: [], sessionHost: "codex", last: null }] }).get("researcher")!;
  const { ctx, calls } = await harness("researcher", { live, workingIn: "The crew" });
  const main = draw(ctx);
  const line = main.one("aos-ag-working");
  assert.equal(line.one("aos-ag-workingtext").text, "Working in The crew…");
  assert.equal(line.one("aos-ag-queued").text, "1 message waiting", "only its own input; the crew's wait in the group's chat");
  const stop = line.one("aos-ag-stop");
  assert.equal(stop.text, "Stop");
  assert.equal(stop.attrs.get("title"), "Stop researcher's turn in The crew and drop the messages waiting for it");
  stop.fire("click");
  await calls.next;
  assert.deepEqual(calls.runs.at(-1), { key: "stop:researcher", args: ["stop", "researcher"] });
  assert.equal(main.one("aos-ag-composehint").text, "It is working in The crew: your message runs next");
  // Its own turn: Working… and the hint as before.
  const own = draw({ ...ctx, workingIn: null });
  assert.equal(own.one("aos-ag-workingtext").text, "Working…");
  assert.equal(own.one("aos-ag-stop").attrs.get("title"), "Stop this turn and drop the messages waiting");
  assert.equal(own.one("aos-ag-composehint").text, "It is working: your message runs next");
  // Only group inputs waiting and no turn: no working line, no waiting count, no hint.
  const queuedOnly = parseLive({ schema: 1, agents: [{ id: "researcher", running: false, held: false, queued: 2, queuedBy: { "group:crew": 2 }, workdirs: [], sessionHost: "codex", last: null }] }).get("researcher")!;
  const quiet = draw({ ...ctx, live: queuedOnly, workingIn: null });
  assert.equal(quiet.find("aos-ag-working").length, 0);
  assert.equal(quiet.find("aos-ag-composehint").length, 0);
});

test("the composer keeps keyboard focus after a send: busy, the box is read-only (never disabled), and Send's click focuses it", async () => {
  // The tab puts the caret back on a redraw only into a box that is not disabled (AgentsTab render): while the send runs
  // the box stays enabled and read-only, so the redraws during and after it keep the keyboard there.
  const { ctx, calls } = await harness("assistant", { draft: "Archive the rest too" });
  const busy = draw({ ...ctx, busy: (k) => k === "send:assistant" });
  const box = busy.one("aos-ag-msgbox") as El & { readOnly?: boolean };
  assert.equal(box.disabled, false);
  assert.equal(box.readOnly, true);
  assert.equal(busy.one("aos-ag-send").text, "Sending…");
  assert.equal(busy.one("aos-ag-send").disabled, true);
  // A send started from the Send button leaves the keyboard in the box, where the next message is typed.
  const main = draw(ctx);
  const b = main.one("aos-ag-msgbox");
  assert.equal(b.focused, false);
  main.all().find((e) => e.tag === "form")!.fire("submit");
  await calls.next;
  assert.equal(b.focused, true);
  assert.deepEqual(calls.runs.map((r) => r.args), [["send", "assistant", "--", "Archive the rest too"]]);
  // Off, the box is disabled as before (it takes nothing).
  assert.equal(draw({ ...ctx, hosts: [] }).one("aos-ag-msgbox").disabled, true);
  const src = fs.readFileSync(path.join(__dirname, "..", "AgentsTab.ts"), "utf8");
  assert.match(src, /if \(box && !box\.disabled\) \{ box\.focus\(/, "the tab restores the caret into an enabled box");
});

test("Open in Code runs attach through runInTerm", async () => {
  const live = (o: Record<string, unknown>) => parseLive({ schema: 1, agents: [{ id: "assistant", running: false, held: false, queued: 0, workdirs: [], sessionHost: "claude", last: null, ...o }] }).get("assistant")!;
  const { ctx, calls } = await harness("assistant", { live: live({}), hostEnv: { claude: "CLAUDE_CONFIG_DIR='/tmp/cfg' ", codex: "" } });
  const b = draw(ctx).button("Open in Code");
  assert.equal(b.disabled, false);
  b.fire("click");
  // This vault's agent.js attach (AOS_VAULT pinned), led by the folder this app uses for Claude Code, in a Code terminal.
  assert.deepEqual(calls.terms, [{ cmd: `CLAUDE_CONFIG_DIR='/tmp/cfg' ${attachCommand("assistant", VAULT, NODE)}`, host: "claude" }]);
  // No session yet, a turn running, or already open in Code: the button says why and does nothing.
  for (const [o, why] of [[null, /message first/], [{ running: true }, /working/], [{ held: true }, /open in Code/]] as const) {
    const d = draw({ ...ctx, live: o ? live(o) : null }).button("Open in Code");
    assert.equal(d.disabled, true);
    assert.match(d.attrs.get("title") ?? "", why);
  }
  // A thread whose agent is gone has no Open in Code.
  const gone = await harness("gone");
  assert.equal(draw(gone.ctx).buttons().filter((x) => x.text === "Open in Code").length, 0);
});

// ── the two carried items (Task 11's review) ──

/** A temp copy of the fixture's chats, and a host fs that counts what each file is read for. */
function countedVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-chats-"));
  fs.cpSync(path.join(VAULT, "persona"), path.join(dir, "persona"), { recursive: true });
  const reads = new Map<string, number>();
  const count = (p: string) => reads.set(path.relative(dir, p), (reads.get(path.relative(dir, p)) ?? 0) + 1);
  const counted: HostFs = {
    ...hostFs,
    statSync: (p) => { count(p); return hostFs.statSync(p); },
    readBytesSync: (p, pos, len) => { count(p); return hostFs.readBytesSync(p, pos, len); },
    readFileSync: ((p: string, e: "utf8") => { count(p); return hostFs.readFileSync(p, e); }) as HostFs["readFileSync"],
  };
  return { dir, reads, counted };
}

test("one tail read per chat write, shared by the rail's badge and the tab; none for a hidden tab", async () => {
  const { dir, reads, counted } = countedVault();
  try {
    const chats = new ChatTails(counted, () => dir);
    let heard = 0;
    chats.subscribe(() => { heard++; });
    chats.read();
    assert.deepEqual([...chats.all().keys()], ["assistant", "dev-lead", "gone", "persona", "researcher"]);
    assert.deepEqual(chats.rows("researcher").map((r) => r.id), rowsOf("researcher").map((r) => r.id), "the torn last line is no row");
    assert.equal(heard, 1);
    // A turn appends a row to one chat: the read that follows touches that chat's file alone, once from where it stopped.
    const file = path.join(dir, "persona/agents/assistant/thread.jsonl");
    fs.appendFileSync(file, `${JSON.stringify({ schema: 1, id: "r_a4", ts: "2026-11-27T08:00:05.000Z", kind: "step", from: "assistant", tool: "Read", summary: "x" })}\n`);
    reads.clear();
    chats.read(["persona/agents/assistant/thread.jsonl"]);
    assert.deepEqual([...reads.keys()], ["persona/agents/assistant/thread.jsonl"]);
    assert.equal(heard, 2, "listeners hear it once");
    assert.equal(chats.rows("assistant").at(-1)?.id, "r_a4");
    // Both readers take that one read: the badge and the list model read no file.
    reads.clear();
    const teams = await readTeams(diskAdapter(VAULT));
    assert.equal(agentsBadge(teams, chats.all().values(), NOW), 2, "the gate plus assistant's open card");
    listModel({ ...(await input()), threads: chats.all() });
    assert.equal([...reads.keys()].filter((k) => k.startsWith("persona/agents")).length, 0);
    // A file in an agent's folder that is not its chat reads nothing; a write mid-line waits for its newline, then counts once.
    reads.clear();
    chats.read(["persona/agents/assistant/MEMORY.md"]);
    assert.equal(reads.size, 0);
    const line = JSON.stringify({ schema: 1, id: "r_a5", ts: "2026-11-27T08:00:06.000Z", kind: "text", from: "assistant", text: "Done." });
    fs.appendFileSync(file, line.slice(0, 20));
    chats.read(["persona/agents/assistant/thread.jsonl"]);
    assert.equal(chats.rows("assistant").at(-1)?.id, "r_a4");
    fs.appendFileSync(file, `${line.slice(20)}\n`);
    chats.read(["persona/agents/assistant/thread.jsonl"]);
    assert.deepEqual(chats.rows("assistant").slice(-2).map((r) => r.id), ["r_a4", "r_a5"]);
    // A chat that is gone leaves; a new one comes in on its folder's event.
    fs.rmSync(path.join(dir, "persona/agents/gone"), { recursive: true });
    chats.read(["persona/agents/gone"]);
    assert.equal(chats.all().has("gone"), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // The tab reads no chat itself and keeps no watcher on them: the view's read tells it, and a hidden tab draws nothing.
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
  for (const rel of ["AgentsTab.ts", "WorkbenchView.ts"]) {
    assert.ok(!/\breadThread\(|\bthreadIds\(/.test(src(rel)), `${rel} reads chats only through ChatTails`);
  }
  assert.match(src("AgentsTab.ts"), /private onChats = \(\): void => \{\s*if \(!this\.wb\.isTabActive\(TAB\)\) return;/);
  assert.ok(!/touchesThreads/.test(src("AgentsTab.ts")), "the tab's own watcher leaves chat files to the view");
  // T10: `aos agent list --json` is read only through the one scheduler (data/singleFlight.ts): New group waits on it too.
  assert.ok(!/(?:await|void)\s+this\.fetchLive\b/.test(src("AgentsTab.ts")), "no direct read of the live list outside the scheduler");
  assert.match(src("AgentsTab.ts"), /await this\.wantLive\(\{ soon: true \}\)/);
  // T11: a group link made at mount waits for the first answer.
  assert.match(src("AgentsTab.ts"), /settleWant\(m, this\.want, /);
  assert.match(src("AgentsTab.ts"), /this\.want = cancelPending\(this\.want\)/);
});

test("a long chat loads its last rows only; older reads the next ones; a file rewritten shorter is read again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-chats-"));
  try {
    const file = path.join(dir, "persona/agents/assistant/thread.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (i: number) => JSON.stringify({ schema: 1, id: `r_${i}`, ts: "2026-11-27T08:00:00.000Z", kind: "text", from: "assistant", text: `row ${i}` });
    fs.writeFileSync(file, `${Array.from({ length: 50_000 }, (_, i) => line(i)).join("\n")}\n`);
    let bytes = 0;
    const counted: HostFs = { ...hostFs, readBytesSync: (p, pos, len) => { const b = hostFs.readBytesSync(p, pos, len); bytes += b.length; return b; } };
    const chats = new ChatTails(counted, () => dir);
    chats.read();
    assert.equal(chats.rows("assistant").length, CHAT_WINDOW);
    assert.equal(chats.rows("assistant").at(-1)?.id, "r_49999");
    assert.equal(chats.more("assistant"), true);
    // The window is read backwards from the end, a tenth of the file at most; the cards outside it (T5) are found by one scan
    // of the whole thread, once, never again for a row that lands or an older read.
    const size = fs.statSync(file).size;
    const read = bytes;
    bytes = 0;
    tailThread(counted, file, CHAT_WINDOW, { complete: true });
    assert.ok(bytes < size / 10, `the window read ${bytes} bytes of ${size}`);
    assert.ok(read < size + 3 * 64 * 1024, `the first read took ${read} bytes of ${size}: the window and one scan`);
    bytes = 0;
    chats.older("assistant");
    assert.ok(bytes < size / 10, `older read ${bytes} bytes: no second scan`);
    assert.equal(chats.rows("assistant").length, CHAT_WINDOW * 2);
    assert.equal(chats.rows("assistant")[0].id, `r_${50_000 - CHAT_WINDOW * 2}`);
    // A handoff's ref further back: reveal reads back until its row is in.
    assert.equal(chats.reveal("assistant", (r) => r.id === "r_100"), true);
    assert.ok(chats.rows("assistant").some((r) => r.id === "r_100"));
    fs.writeFileSync(file, `${line(1)}\n`);
    chats.read(["persona/agents/assistant/thread.jsonl"]);
    assert.deepEqual(chats.rows("assistant").map((r) => r.id), ["r_1"]);
    assert.equal(chats.more("assistant"), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("an agent:<id> link to an agent seated only in a folded team opens that team's fold", async () => {
  const m = listModel(await input());
  // dev-builder sits only in the Dev team, which starts folded: the link selects it and opens the Dev fold.
  assert.deepEqual(linkTarget(m, { node: "agent:dev-builder", pane: null }), { key: "dev-builder", open: ["team:dev"] });
  // An agent listed in AGENTS opens no fold; one the list does not have selects nothing.
  assert.deepEqual(linkTarget(m, { node: "agent:assistant", pane: null }), { key: "assistant", open: [] });
  assert.deepEqual(linkTarget(m, { node: "agent:nobody", pane: null }), { key: null, open: [] });
  // A team's link: its lead, its fold open; the Chief of Staff's own team is the hero.
  assert.deepEqual(linkTarget(m, { node: "team:dev", pane: null }), { key: "dev-lead", open: ["team:dev"] });
  assert.deepEqual(linkTarget(m, { node: "team:office", pane: null }), { key: PERSONA_ID, open: [] });
  // A sub-team's seat opens every fold above it too.
  const teams = await readTeams(diskAdapter(VAULT));
  const dev = teams.find((t) => t.id === "dev")!;
  const sub = { ...dev, id: "dev-web", name: "Web", parent: "dev", lead: "lead", members: [{ ...dev.members[1], id: "lead", agent: "researcher" }] };
  const m2 = listModel({ ...(await input()), teams: [...teams, sub] });
  assert.deepEqual(linkTarget(m2, { node: "team:dev-web", pane: null }).open.sort(), ["team:dev", "team:dev-web"]);
  // "needs": the Needs you chip and the agent that has waited longest.
  assert.deepEqual(linkTarget(m, { node: "needs", pane: null }), { key: "assistant", open: [], filter: "needs" });
});

test("the tour's chapter finds its places: the composer (agents-chat), the log its cards land in (agents-cards); a chief pane shows the Chief of Staff", async () => {
  const { ctx } = await harness("assistant");
  const main = draw(ctx);
  assert.equal(main.one("aos-ag-compose").attrs.get("data-tour"), "agents-chat");
  assert.equal(main.one("aos-ag-log").attrs.get("data-tour"), "agents-cards");
  // An agent with no chat yet still has both: an empty log and its composer.
  const empty = draw({ ...ctx, rows: [], gates: [] });
  assert.equal(empty.one("aos-ag-log").attrs.get("data-tour"), "agents-cards");
  assert.equal(empty.one("aos-ag-compose").attrs.get("data-tour"), "agents-chat");
  // A tour step's pane "chief" selects the Chief of Staff, whatever waits (its chat is home, D7).
  const m = listModel(await input());
  assert.deepEqual(linkTarget(m, { node: null, pane: "chief" }), { key: PERSONA_ID, open: [] });
});

test("New agent's chat before agents.json lists it: on, its composer takes a message, and a refused first send shows under it (C4)", async () => {
  const m = listModel(await input());
  withMade(m, new Set(["penny"]));
  const row = findRow(m, "penny")!;
  const { ctx } = await harness("assistant");
  const main = draw({
    ...ctx, id: "penny", row, rows: [], gates: [], live: null, draft: "",
    error: (k) => (k === "send:penny" ? "could not run aos agent: refused" : null),
  });
  assert.equal(main.one("aos-ag-chattitle").text, "penny");
  assert.equal(main.find("aos-ag-composewhy").length, 0, "not called gone: the box is on");
  assert.equal(main.one("aos-ag-compose").one("aos-at-error").text, "could not run aos agent: refused");
});

// Final review F10: an instructions or routine card's Allow approves the whole body it hashes, so that body is drawn
// whole: no height cap and no inner scroll (an overlay scrollbar hides the tail); every other card keeps its cap.
test("an instructions or routine card's body has no height cap and no inner scroll; other cards keep the cap (F10)", () => {
  const css = fs.readFileSync(path.resolve(__dirname, "../../../styles.css"), "utf8");
  assert.match(css, /pre\.aos-ag-cardbody \{[^}]*max-height: 320px; overflow: auto;/, "the cap every other card keeps");
  assert.match(css, /\.aos-ag-card\.is-instructions pre\.aos-ag-cardbody,\s*\.aos-ag-card\.is-routine pre\.aos-ag-cardbody\s*\{\s*max-height: none; overflow: visible;\s*\}/);
});

// Final review F9: a queue with no worker to run it (stalled) never reads Working: it says how many wait and how to run
// them, with Stop to drop them; the composer says sending starts the worker again.
test("a stalled queue reads N waiting: send a message to run them, or Stop; never Working (F9)", async () => {
  const live = parseLive({ schema: 1, agents: [{ id: "assistant", running: false, held: false, queued: 2, queuedBy: { direct: 2 }, starting: false, stalled: true, workdirs: [], sessionHost: "claude", last: null }] });
  const model = listModel(await input({ live }));
  const row = findRow(model, "assistant")!;
  assert.deepEqual([row.stalled, row.status === "working"], [true, false]);
  const { ctx, calls } = await harness("assistant", { model, live: live.get("assistant")! });
  const main = draw({ ...ctx, rows: [], row: { ...row, status: "idle" } });
  const line = main.one("aos-ag-working");
  assert.equal(line.find("aos-ag-workingtext").length, 0, "no Working…");
  assert.equal(line.one("aos-ag-queued").text, "2 waiting: send a message to run them, or Stop");
  const stop = line.one("aos-ag-stop");
  assert.deepEqual([stop.text, stop.attrs.get("title"), stop.attrs.get("data-focus")], ["Stop", "Drop the messages waiting", "stop"]);
  stop.fire("click");
  await calls.next;
  assert.deepEqual(calls.runs.at(-1)!.args, ["stop", "assistant"]);
  assert.equal(main.one("aos-ag-composehint").text, "Its worker stopped with messages waiting: sending starts it again, and those run first");
  const one = draw({ ...ctx, rows: [], row: { ...row, status: "idle" }, live: { ...live.get("assistant")!, queuedDirect: 1 } });
  assert.equal(one.one("aos-ag-queued").text, "1 waiting: send a message to run it, or Stop");
});

// Final review F11: the chat pane's controls carry stable data-focus keys (the tab puts the keyboard back by them after a
// redraw), and its log is no live region that a redraw rebuilds (the tab's one persistent region speaks new replies).
test("the chat's controls carry data-focus keys, and its log is no live region (F11)", async () => {
  const { ctx } = await harness("assistant", { more: true, live: parseLive({ schema: 1, agents: [{ id: "assistant", running: false, held: false, queued: 0, workdirs: [], sessionHost: "claude", last: null }] }).get("assistant")! });
  const main = draw(ctx);
  const log = main.one("aos-ag-log");
  assert.notEqual(log.attrs.get("role"), "log");
  assert.equal(log.attrs.has("aria-live"), false);
  assert.equal(log.attrs.get("tabindex"), "-1", "the keyboard's last place to land");
  assert.equal(main.one("aos-ag-older").attrs.get("data-focus"), "older");
  assert.equal(main.one("aos-ag-opencode").attrs.get("data-focus"), "opencode");
  assert.match(main.one("aos-ag-stepfold").attrs.get("data-focus") ?? "", /^steps:r_/);
  const p = await harness(PERSONA_ID, {});
  const chief = draw(p.ctx);
  assert.match(chief.find("aos-ag-pill")[0].attrs.get("data-focus") ?? "", /^pill:/);
  const gate = chief.one("aos-ag-gate");
  assert.equal(gate.attrs.get("tabindex"), "-1");
  assert.match(gate.attrs.get("data-gate") ?? "", /^[a-z0-9-]+:[A-Za-z0-9-]+$/);
  assert.ok(gate.buttons().every((b) => /^gate:/.test(b.attrs.get("data-focus") ?? "")), "every gate button has its key");
});

// Final review F12: a Chief of Staff that was never set up has nothing to turn on: its composer says to set it up.
test("the composer of a Chief of Staff never set up says Set up…, not turn it on (F12)", async () => {
  const off = await harness(PERSONA_ID, { personaOff: true, personaSetUp: false });
  assert.equal(draw(off.ctx).one("aos-ag-composewhy").text, "The Chief of Staff is not set up yet: Set up… on its card starts it; your other agents still chat");
  const was = await harness(PERSONA_ID, { personaOff: true, personaSetUp: true });
  assert.equal(draw(was.ctx).one("aos-ag-composewhy").text, "The Chief of Staff is off: turn it on to chat with it here; your other agents still chat");
});

// ── T5: an open card outside the chat's window ──

test("a card outside the 200-row window still waits: counted, listed, drawn under 'Waiting from earlier' and answerable; a decided one is not", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-chats-"));
  try {
    const file = path.join(dir, "persona/agents/assistant/thread.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const base = { schema: 1, from: "assistant" };
    const ts = (i: number) => new Date(Date.parse("2026-11-20T00:00:00.000Z") + i * 1000).toISOString();
    const lines: string[] = [];
    // 600 rows of 150 bytes or more with multi-byte text (a block of the backward scan ends mid-character), a card 250 rows
    // from the end that nothing answers, and one earlier that a decision row answers.
    for (let i = 0; i < 600; i++) {
      if (i === 350) lines.push(JSON.stringify({ ...base, id: "r_open", ts: ts(i), kind: "card", card: "c_open00001", type: "approval", title: "wants to use Tool", body: "Tool {\"x\":1}", rule: "Tool", actions: ["allow", "always", "deny"] }));
      else if (i === 100) lines.push(JSON.stringify({ ...base, id: "r_dec", ts: ts(i), kind: "card", card: "c_dec000001", type: "approval", title: "wants to use Other", body: "Other {}", actions: ["allow", "deny"] }));
      else if (i === 120) lines.push(JSON.stringify({ ...base, id: "r_decision", ts: ts(i), kind: "decision", from: "user", card: "c_dec000001", choice: "deny", by: "user" }));
      else lines.push(JSON.stringify({ ...base, id: `r_${i}`, ts: ts(i), kind: "text", text: `row ${i} ${"é".repeat(70)}` }));
    }
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    const chats = new ChatTails(hostFs, () => dir);
    chats.read();
    assert.equal(chats.rows("assistant").length, CHAT_WINDOW);
    assert.ok(!chats.rows("assistant").some((r) => r.card === "c_open00001"), "the card is outside the window");
    assert.deepEqual(chats.earlier("assistant").map((r) => r.card), ["c_open00001"], "the decided card is not waiting");
    // The same source counts it everywhere: the row's card count, the Needs you chip, the rail's badge.
    const m = listModel({ ...(await input()), threads: chats.all(), now: NOW });
    const row = findRow(m, "assistant")!;
    assert.equal(row.cards, 1);
    assert.equal(row.status, "needs");
    assert.ok(needsYou(m).some((r) => r.id === "assistant"));
    assert.equal(agentsBadge([], chats.every(), NOW), 1);
    // Drawn at the top of the window under its dim label, with the buttons of any card; Allow names the body's hash.
    const h = await harness("assistant");
    const main = draw({ ...h.ctx, rows: chats.rows("assistant"), earlier: chats.earlier("assistant") });
    const items = main.one("aos-ag-log").kids.filter((k) => k.attrs.has("data-item"));
    assert.equal(items[0].attrs.get("data-item"), "earlier");
    assert.equal(items[0].text, "Waiting from earlier");
    assert.equal(items[1].attrs.get("data-item"), "card");
    const card = items[1].one("aos-ag-card");
    assert.deepEqual(card.buttons().map((b) => b.text), ["Allow once", "Always allow", "Deny"]);
    card.button("Allow once").fire("click");
    await h.calls.next;
    assert.deepEqual(h.calls.runs[0].args, ["decide", "assistant", "c_open00001", "allow", "--expect", sha256("Tool {\"x\":1}")]);
    // Nothing to wait for, no label.
    assert.equal(draw({ ...h.ctx, rows: chats.rows("assistant"), earlier: [] }).find("aos-ag-earlier").length, 0);
    // Its decision row lands: nothing waits any more.
    fs.appendFileSync(file, `${JSON.stringify({ ...base, id: "r_d2", ts: ts(700), kind: "decision", from: "user", card: "c_open00001", choice: "allow", by: "user" })}\n`);
    chats.read(["persona/agents/assistant/thread.jsonl"]);
    assert.deepEqual(chats.earlier("assistant"), []);
    assert.equal(agentsBadge([], chats.every(), NOW), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a card that slides out of the window as rows land keeps waiting; scanOpenCards stops at 50", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-chats-"));
  try {
    const file = path.join(dir, "persona/agents/assistant/thread.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = (o: Record<string, unknown>) => `${JSON.stringify({ schema: 1, from: "assistant", ts: "2026-11-27T08:00:00.000Z", ...o })}\n`;
    let text = row({ id: "r_card", kind: "card", card: "c_slide", type: "approval", title: "t", actions: ["allow", "deny"] });
    for (let i = 0; i < CHAT_WINDOW - 1; i++) text += row({ id: `r_${i}`, kind: "text", text: "x" });
    fs.writeFileSync(file, text);
    const chats = new ChatTails(hostFs, () => dir);
    chats.read();
    assert.ok(chats.rows("assistant").some((r) => r.card === "c_slide"), "in the window");
    assert.deepEqual(chats.earlier("assistant"), []);
    fs.appendFileSync(file, row({ id: "r_next", kind: "text", text: "y" }));
    chats.read(["persona/agents/assistant/thread.jsonl"]);
    assert.ok(!chats.rows("assistant").some((r) => r.card === "c_slide"), "slid out");
    assert.deepEqual(chats.earlier("assistant").map((r) => r.card), ["c_slide"]);
    // Newest first, at most 50: of 60 open cards the newest 50 are kept, oldest first; a cap card is none.
    let many = row({ id: "r_cap", kind: "card", card: "c_cap", type: "cap", title: "cap" });
    for (let i = 0; i < 60; i++) many += row({ id: `r_c${i}`, kind: "card", card: `c_${i}`, type: "approval", title: "t", actions: ["allow", "deny"] });
    fs.writeFileSync(file, many);
    const scanned = scanOpenCards(hostFs, file);
    assert.deepEqual(scanned.map((r) => r.card), Array.from({ length: 50 }, (_, i) => `c_${i + 10}`));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
