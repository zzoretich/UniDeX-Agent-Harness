import { test } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import type * as NewAgent from "./NewAgentModal";

// New agent (spec 2026-11-29-agents-chat D18, §4.8): what Create would make of the fields, and the dialog itself drawn into
// a small fake of Obsidian's Modal and DOM helpers. A name gives the id; a host is asked for only when both hosts are on;
// Create builds `aos agent new`'s argv and hands it to the tab's runner (`onCreate`), waits for the verdict, closes on
// success and shows a refusal in place.
type Opts = { cls?: string; text?: string; attr?: Record<string, string>; value?: string };
type Ev = { key?: string; isComposing?: boolean };
const doc: { activeElement: El | null } = { activeElement: null };
class El {
  kids: El[] = [];
  cls = new Set<string>();
  attrs = new Map<string, string>();
  own: string;
  value: string;
  disabled = false;
  parent: El | null = null;
  private on = new Map<string, ((e: unknown) => void)[]>();
  constructor(public tag: string, o: Opts = {}) {
    for (const c of (o.cls ?? "").split(/\s+/).filter(Boolean)) this.cls.add(c);
    for (const [k, v] of Object.entries(o.attr ?? {})) this.attrs.set(k, v);
    this.own = o.text ?? "";
    this.value = o.value ?? "";
  }
  createEl(tag: string, o?: Opts): El { const e = new El(tag, o); e.parent = this; this.kids.push(e); return e; }
  createDiv(o?: Opts): El { return this.createEl("div", o); }
  createSpan(o?: Opts): El { return this.createEl("span", o); }
  setAttr(k: string, v: string): void { this.attrs.set(k, v); }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string): void { this.attrs.delete(k); }
  addClass(c: string): void { this.cls.add(c); }
  empty(): void { this.kids = []; }
  setText(s: string): void { this.own = s; this.kids = []; }
  remove(): void { if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this); this.parent = null; }
  focus(): void { doc.activeElement = this; }
  addEventListener(ev: string, fn: (e: unknown) => void): void { this.on.set(ev, [...(this.on.get(ev) ?? []), fn]); }
  fire(ev: string, e: Ev = {}): void { for (const fn of this.on.get(ev) ?? []) fn({ preventDefault() {}, stopPropagation() {}, target: this, ...e }); }
  get text(): string { return this.own + this.kids.map((k) => k.text).join(""); }
  all(): El[] { return [this, ...this.kids.flatMap((k) => k.all())]; }
  one(cls: string): El { const e = this.all().find((x) => x.cls.has(cls)); assert.ok(e, `no .${cls}`); return e; }
  get options(): El[] { return this.kids.filter((k) => k.tag === "option"); }
}

const body = new El("body");
class FakeModal {
  modalEl: El;
  contentEl: El;
  closed = 0;
  constructor(public app: unknown) {
    this.modalEl = body.createDiv({ cls: "modal" });
    this.contentEl = this.modalEl.createDiv({ cls: "modal-content" });
  }
  open(): void { void (this as unknown as { onOpen(): void }).onOpen(); }
  close(): void { this.closed++; void (this as unknown as { onClose(): void }).onClose(); this.modalEl.remove(); }
}

const STUB = "obsidian-stub-newagent";
const M = Module as unknown as { _resolveFilename(request: string, ...rest: unknown[]): string };
const resolve = M._resolveFilename;
M._resolveFilename = function (request: string, ...rest: unknown[]) {
  return request === "obsidian" ? STUB : resolve.call(this, request, ...rest);
};
class Stub {}
require.cache[STUB] = { id: STUB, filename: STUB, loaded: true, exports: { Modal: FakeModal, FuzzySuggestModal: Stub, App: Stub } } as unknown as NodeJS.Module;

const { NewAgentModal, newAgentCheck, afterNewAgent } = require("./NewAgentModal") as typeof NewAgent;

const flush = async (): Promise<void> => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
type Host = "claude" | "codex";

/** Opens the dialog; `verdicts` answers each Create in turn. */
function open(verdicts: boolean[], o: { failure?: string | null; hosts?: Host[]; taken?: string[]; groups?: string[]; chief?: boolean; defaultHost?: Host | null } = {}) {
  body.kids = [];
  doc.activeElement = null;
  const calls: { args: string[]; id: string }[] = [];
  const notices: string[] = [];
  let release: (() => void) | null = null;
  const m = new NewAgentModal({} as never, {
    hosts: o.hosts ?? ["claude"], defaultHost: o.defaultHost, taken: new Set(o.taken ?? ["assistant"]), groups: new Set(o.groups ?? []), chief: o.chief,
    onCreate: async (args, id) => {
      calls.push({ args, id });
      await new Promise<void>((r) => { release = r; });
      return verdicts.shift() ?? false;
    },
    failure: () => o.failure ?? null,
    notice: (t) => { notices.push(t); },
  });
  m.open();
  const modal = body.kids[0];
  const name = modal.all().find((e) => e.tag === "input")!;
  const host = modal.all().find((e) => e.tag === "select") ?? null;
  const create = modal.all().find((e) => e.tag === "button" && e.text.startsWith("Creat"))!;
  const type = (v: string) => { name.value = v; name.fire("input"); };
  const answer = async () => { await flush(); release?.(); await flush(); };
  return { m: m as unknown as FakeModal, modal, name, host, create, type, calls, notices, answer };
}

test("New agent: a name gives an id; Create runs new (with a host only when both are on)", async () => {
  // What Create makes of the fields: the id from the name, and the first thing that keeps Create off.
  const taken = new Set(["assistant"]);
  const check = (name: string, hosts: Host[] = ["claude"]) => newAgentCheck(name, taken, hosts);
  assert.deepEqual(check("  Penny  "), { id: "penny", reason: null });
  assert.deepEqual(check("Penny Lane"), { id: "penny-lane", reason: null });
  assert.deepEqual(check("Café Bot 2"), { id: "cafe-bot-2", reason: null });
  assert.equal(check("").reason, "Name the agent: its id is made from the name.");
  assert.equal(check("   ").id, null);
  assert.deepEqual(check("🚢🌊"), { id: null, reason: "No agent id can be made from this name: put a letter (a–z) in it." });
  assert.equal(check("-penny").reason, "A name cannot start with -.");
  assert.equal(check("tab\there").reason, "A name is one line, with no control character.");
  assert.equal(check("x".repeat(61)).reason, "A name is at most 60 characters.");
  assert.deepEqual(check("Assistant"), { id: "assistant", reason: "An agent with the id assistant already exists." });
  assert.deepEqual(check("Persona"), { id: null, reason: "persona is a name the runtime keeps for itself: pick another." });
  assert.deepEqual(check("Explore"), { id: null, reason: "explore is a host's built-in agent: pick another name." });
  assert.equal(check("Penny", []).reason, "No host is on: turn Claude Code or Codex on in Settings, then make an agent.");

  // One host on: no host picker, and Create runs `new <id> --name <name>`, the host left to the runtime's default.
  const one = open([true]);
  assert.equal(one.modal.getAttribute("role"), "dialog");
  assert.equal(one.modal.getAttribute("aria-modal"), "true");
  const title = one.modal.all().find((e) => e.tag === "h3")!;
  assert.equal(title.text, "New agent");
  assert.equal(one.modal.getAttribute("aria-labelledby"), title.getAttribute("id"));
  assert.equal(doc.activeElement, one.name, "the name field has the keyboard");
  assert.equal(one.name.getAttribute("maxlength"), "60");
  assert.equal(one.host, null, "no host picker with one host on");
  assert.equal(one.create.disabled, true);
  assert.equal(one.modal.one("aos-ag-newwhy").text, "Name the agent: its id is made from the name.");
  one.type("Assistant");
  assert.equal(one.modal.one("aos-ag-newwhy").text, "An agent with the id assistant already exists.");
  assert.equal(one.name.getAttribute("aria-invalid"), "true");
  one.name.fire("keydown", { key: "Enter" });
  assert.deepEqual(one.calls, [], "Enter does nothing while Create is off");
  one.type("Penny");
  assert.equal(one.modal.one("aos-ag-newid").text, "id penny · persona/agents/penny/");
  assert.equal(one.modal.one("aos-ag-newwhy").text, "");
  assert.equal(one.name.getAttribute("aria-invalid"), null);
  assert.equal(one.create.disabled, false);
  one.name.fire("keydown", { key: "Enter", isComposing: true });
  assert.deepEqual(one.calls, [], "an IME's Enter is not a submit");
  one.name.fire("keydown", { key: "Enter" });
  assert.deepEqual(one.calls, [{ args: ["new", "penny", "--name", "Penny"], id: "penny" }]);
  assert.equal(one.create.text, "Creating…");
  assert.equal(one.create.disabled, true);
  assert.equal(one.name.disabled, true);
  await one.answer();
  assert.equal(one.m.closed, 1, "closed once the agent is made");

  // Both hosts on: a host picker, Claude Code first; Codex picked sends --host codex.
  const both = open([true], { hosts: ["claude", "codex"] });
  assert.ok(both.host, "a host picker with both hosts on");
  assert.deepEqual(both.host.options.map((x) => [x.value, x.text]), [["claude", "Claude Code"], ["codex", "Codex"]]);
  assert.equal(both.host.value, "claude");
  both.type("Penny");
  both.host.value = "codex";
  both.host.fire("change");
  both.create.fire("click");
  assert.deepEqual(both.calls, [{ args: ["new", "penny", "--name", "Penny", "--host", "codex"], id: "penny" }]);
  await both.answer();
  assert.equal(both.m.closed, 1);

  // A refusal: the dialog stays open with the tab's words, the name kept and Create on again.
  const refused = open([false], { failure: "Making agents is off in this app. In a terminal, run aos agent new <id> --name <text> [--host claude|codex]." });
  refused.type("Penny");
  refused.create.fire("click");
  await refused.answer();
  assert.equal(refused.m.closed, 0);
  assert.equal(refused.modal.one("aos-ag-newerror").text, "Making agents is off in this app. In a terminal, run aos agent new <id> --name <text> [--host claude|codex].");
  assert.equal(refused.name.value, "Penny");
  assert.equal(refused.create.disabled, false);
  assert.equal(refused.create.text, "Create");
  // Typing again clears the refusal.
  refused.type("Penny Lane");
  assert.equal(refused.modal.one("aos-ag-newerror").text, "");
});

test("after Create: the new agent is selected before its first message is sent, and a refused send leaves it selected (C4)", async () => {
  const run = async (sent: boolean) => {
    const order: string[] = [];
    let release: ((ok: boolean) => void) | null = null;
    const done = afterNewAgent("penny", {
      made: (id) => { order.push(`made ${id}`); },
      sync: () => { order.push("sync"); },
      select: (id) => { order.push(`select ${id}`); },
      send: (id) => { order.push(`send ${id}`); return new Promise<boolean>((r) => { release = r; }); },
    });
    // While the hello is on its way, the new agent's chat is already the one shown.
    assert.deepEqual(order, ["made penny", "select penny", "sync", "send penny"]);
    release!(sent);
    assert.equal(await done, sent);
    return order;
  };
  // A refused send selects nothing else: the refusal shows under the new agent's composer (the tab's send:<id> error).
  assert.deepEqual(await run(false), ["made penny", "select penny", "sync", "send penny"]);
  assert.deepEqual(await run(true), ["made penny", "select penny", "sync", "send penny"]);
});

test("New agent and New group share one name rule; a collision names what it collides with: a group's id in New agent says a group holds it (fix F3)", () => {
  const { nameRule } = require("../data/agentWriter") as typeof import("../data/agentWriter");
  // The shared rule: the noun in each reason, the same checks in the same order.
  for (const noun of ["agent", "group"] as const) {
    assert.deepEqual(nameRule("  Penny Lane ", noun), { name: "Penny Lane", id: "penny-lane", reason: null });
    assert.equal(nameRule("", noun).reason, `Name the ${noun}: its id is made from the name.`);
    assert.equal(nameRule("x".repeat(61), noun).reason, "A name is at most 60 characters.");
    assert.equal(nameRule("-x", noun).reason, "A name cannot start with -.");
    assert.equal(nameRule("tab\there", noun).reason, "A name is one line, with no control character.");
    assert.deepEqual(nameRule("🚢", noun), { name: "🚢", id: null, reason: `No ${noun} id can be made from this name: put a letter (a–z) in it.` });
    assert.deepEqual(nameRule("Everyone", noun), { name: "Everyone", id: null, reason: "everyone is a name the runtime keeps for itself: pick another." });
  }
  // aos agent new refuses an id a group holds (lib/agent-manage.js newAgent): New agent says so, in its own words.
  assert.deepEqual(newAgentCheck("Crew", new Set(["assistant"]), ["claude"], new Set(["crew"])), { id: "crew", reason: "crew is a group's id: an agent needs a name no group has." });
  assert.deepEqual(newAgentCheck("Assistant", new Set(["assistant"]), ["claude"], new Set(["crew"])).reason, "An agent with the id assistant already exists.");
  // The dialog shows it.
  const d = open([], { groups: ["crew"] });
  d.type("Crew");
  assert.equal(d.modal.one("aos-ag-newwhy").text, "crew is a group's id: an agent needs a name no group has.");
  assert.equal(d.create.disabled, true);
});

test("New agent's line says it reports to the Chief of Staff only when there is one set up (review M5)", () => {
  const sub = (chief?: boolean) => open([], { chief }).modal.one("aos-ag-newsub").text;
  assert.match(sub(true), /It reports to your Chief of Staff\.$/);
  assert.doesNotMatch(sub(false), /Chief of Staff/);
  assert.doesNotMatch(sub(undefined), /Chief of Staff/);
});

test("New agent's host picker starts on the host `aos agent new` takes unasked, when it is on; else the first (T6)", () => {
  const { defaultAgentHost } = require("../data/aosConfig") as typeof import("../data/aosConfig");
  const cfg = (claude: boolean | null, codex: boolean | null) => ({ hosts: { ...(claude === null ? {} : { claude: { enabled: claude } }), ...(codex === null ? {} : { codex: { enabled: codex } }) } }) as never;
  // lib/host.js resolveHost with no AOS_HOST or Claude session: the one enabled host, else Claude Code.
  assert.equal(defaultAgentHost(cfg(false, true)), "codex");
  assert.equal(defaultAgentHost(cfg(true, true)), "claude");
  assert.equal(defaultAgentHost(cfg(true, false)), "claude");
  assert.equal(defaultAgentHost(null), "claude");
  // A default that is on: the picker starts there, and Create sends it.
  const codex = open([true], { hosts: ["claude", "codex"], defaultHost: "codex" });
  assert.equal(codex.host!.value, "codex");
  codex.type("Penny");
  codex.create.fire("click");
  assert.deepEqual(codex.calls[0].args, ["new", "penny", "--name", "Penny", "--host", "codex"]);
  // A default that is not among the hosts shown (or none): the first.
  assert.equal(open([], { hosts: ["codex", "claude"], defaultHost: null }).host!.value, "codex");
  assert.equal(open([], { hosts: ["codex"], defaultHost: "claude" }).host, null);
  assert.equal(open([], { hosts: ["claude", "codex"] }).host!.value, "claude");
});

test("a refusal that comes back after Escape closed the dialog is shown as the tab's notice, not lost (T7)", async () => {
  const failure = "The agent was not made: the runtime said no.";
  // Closed while Creating…: no dialog to show the refusal in, so the notice carries it.
  const d = open([false], { failure });
  d.type("Penny");
  d.create.fire("click");
  d.m.close();
  await d.answer();
  assert.deepEqual(d.notices, [failure]);
  assert.equal(d.m.closed, 1, "closed once, by the Escape");
  // Closed and made: nothing to say, and it is not closed a second time.
  const ok = open([true], { failure });
  ok.type("Penny");
  ok.create.fire("click");
  ok.m.close();
  await ok.answer();
  assert.deepEqual(ok.notices, []);
  assert.equal(ok.m.closed, 1);
  // Still open: the refusal stays in the dialog and the notice stays quiet.
  const still = open([false], { failure });
  still.type("Penny");
  still.create.fire("click");
  await still.answer();
  assert.deepEqual(still.notices, []);
  assert.equal(still.modal.one("aos-ag-newerror").text, failure);
});
