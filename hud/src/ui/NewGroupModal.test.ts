import { test } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import type * as NewGroup from "./NewGroupModal";

// New group (spec 2026-11-29-agents-chat D14, §4.6; ruling H4): what Create would make of the fields, and the dialog itself
// drawn into a small fake of Obsidian's Modal and DOM helpers. A name gives the id (as New agent's does), refused with a
// reason when it is reserved or an agent's or a group's already; the members are picked from your agents; Create builds
// `aos agent group new`'s argv and hands it to the tab's runner (`onCreate`), waits for the verdict, closes on success and
// shows a refusal in place.
type Opts = { cls?: string; text?: string; attr?: Record<string, string>; value?: string };
type Ev = { key?: string; isComposing?: boolean };
const doc: { activeElement: El | null } = { activeElement: null };
class El {
  kids: El[] = [];
  cls = new Set<string>();
  attrs = new Map<string, string>();
  own: string;
  value: string;
  checked = false;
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

const STUB = "obsidian-stub-newgroup";
const M = Module as unknown as { _resolveFilename(request: string, ...rest: unknown[]): string };
const resolve = M._resolveFilename;
M._resolveFilename = function (request: string, ...rest: unknown[]) {
  return request === "obsidian" ? STUB : resolve.call(this, request, ...rest);
};
class Stub {}
require.cache[STUB] = { id: STUB, filename: STUB, loaded: true, exports: { Modal: FakeModal, FuzzySuggestModal: Stub, App: Stub } } as unknown as NodeJS.Module;

const { NewGroupModal, newGroupCheck } = require("./NewGroupModal") as typeof NewGroup;

const flush = async (): Promise<void> => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
const AGENTS = [{ id: "assistant", name: "Assistant" }, { id: "researcher", name: "researcher" }];

/** Opens the dialog; `verdicts` answers each Create in turn. */
function open(verdicts: boolean[], o: { failure?: string | null; taken?: string[]; groups?: string[]; agents?: { id: string; name: string }[] } = {}) {
  body.kids = [];
  doc.activeElement = null;
  const calls: { args: string[]; id: string }[] = [];
  const notices: string[] = [];
  let release: (() => void) | null = null;
  const m = new NewGroupModal({} as never, {
    agents: o.agents ?? AGENTS, taken: new Set(o.taken ?? ["assistant", "researcher", "persona"]), groups: new Set(o.groups ?? ["crew"]),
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
  const name = modal.all().find((e) => e.tag === "input" && e.getAttribute("type") === "text")!;
  const boxes = modal.all().filter((e) => e.tag === "input" && e.getAttribute("type") === "checkbox");
  const create = modal.all().find((e) => e.tag === "button" && e.text.startsWith("Creat"))!;
  const type = (v: string) => { name.value = v; name.fire("input"); };
  const tick = (i: number) => { boxes[i].checked = !boxes[i].checked; boxes[i].fire("change"); };
  const answer = async () => { await flush(); release?.(); await flush(); };
  return { m: m as unknown as FakeModal, modal, name, boxes, create, type, tick, calls, notices, answer };
}

test("New group: a name gives an id; reserved ids and an agent's or a group's are refused with a reason; members from your agents; Create runs group new, waits, closes", async () => {
  const check = (name: string) => newGroupCheck(name, new Set(["assistant", "researcher", "persona"]), new Set(["crew"]));
  assert.deepEqual(check("  Field Team  "), { id: "field-team", reason: null });
  assert.deepEqual(check("Café 2"), { id: "cafe-2", reason: null });
  assert.equal(check("").reason, "Name the group: its id is made from the name.");
  assert.deepEqual(check("🚢"), { id: null, reason: "No group id can be made from this name: put a letter (a–z) in it." });
  assert.equal(check("-crew").reason, "A name cannot start with -.");
  assert.equal(check("x".repeat(61)).reason, "A name is at most 60 characters.");
  assert.equal(check("tab\there").reason, "A name is one line, with no control character.");
  assert.deepEqual(check("Everyone"), { id: null, reason: "everyone is a name the runtime keeps for itself: pick another." });
  assert.deepEqual(check("Groups"), { id: null, reason: "groups is a name the runtime keeps for itself: pick another." });
  assert.deepEqual(check("Assistant"), { id: "assistant", reason: "assistant is an agent's id: a group needs a name no agent has." });
  assert.deepEqual(check("Crew"), { id: "crew", reason: "A group with the id crew already exists." });

  const d = open([true]);
  assert.equal(d.modal.getAttribute("role"), "dialog");
  assert.equal(d.modal.getAttribute("aria-modal"), "true");
  const title = d.modal.all().find((e) => e.tag === "h3")!;
  assert.equal(title.text, "New group");
  assert.equal(d.modal.getAttribute("aria-labelledby"), title.getAttribute("id"));
  assert.match(d.modal.one("aos-ag-newsub").text, /Chief of Staff leads it/);
  assert.equal(doc.activeElement, d.name, "the name field has the keyboard");
  assert.equal(d.name.getAttribute("maxlength"), "60");
  assert.equal(d.create.disabled, true);
  // The members: one checkbox per agent of yours, in a labelled group, none ticked.
  const fieldset = d.modal.one("aos-ag-newmembers");
  assert.equal(fieldset.getAttribute("role"), "group");
  assert.deepEqual(d.boxes.map((b) => [b.value, b.checked]), [["assistant", false], ["researcher", false]]);
  assert.match(fieldset.text, /Assistant/);
  d.type("Crew");
  assert.equal(d.modal.one("aos-ag-newwhy").text, "A group with the id crew already exists.");
  assert.equal(d.name.getAttribute("aria-invalid"), "true");
  d.type("Field team");
  assert.equal(d.modal.one("aos-ag-newid").text, "id field-team · persona/groups/field-team/");
  assert.equal(d.create.disabled, false, "no member is needed: the Chief of Staff leads it alone until you add some");
  d.tick(1);
  d.tick(0);
  d.name.fire("keydown", { key: "Enter", isComposing: true });
  assert.deepEqual(d.calls, [], "an IME's Enter is not a submit");
  d.create.fire("click");
  assert.deepEqual(d.calls, [{ args: ["group", "new", "field-team", "--name", "Field team", "--members", "assistant,researcher"], id: "field-team" }]);
  assert.equal(d.create.text, "Creating…");
  assert.equal(d.create.disabled, true);
  assert.ok(d.boxes.every((b) => b.disabled) && d.name.disabled);
  await d.answer();
  assert.equal(d.m.closed, 1, "closed once the group is made");

  // No member picked: no --members.
  const none = open([true]);
  none.type("Solo");
  none.name.fire("keydown", { key: "Enter" });
  assert.deepEqual(none.calls, [{ args: ["group", "new", "solo", "--name", "Solo"], id: "solo" }]);
  await none.answer();

  // A refusal stays open with the tab's words, the name and the members kept, Create on again; typing clears it.
  const refused = open([false], { failure: "Changing groups is off in this app. In a terminal, run aos agent group new <g> --name <text> [--members <a,b>]." });
  refused.type("Field team");
  refused.tick(0);
  refused.create.fire("click");
  await refused.answer();
  assert.equal(refused.m.closed, 0);
  assert.match(refused.modal.one("aos-ag-newerror").text, /^Changing groups is off in this app/);
  assert.equal(refused.boxes[0].checked, true);
  assert.equal(refused.create.disabled, false);
  refused.type("Field team 2");
  assert.equal(refused.modal.one("aos-ag-newerror").text, "");

  // No agent of yours yet: the members say so, and a group can still be made (the Chief of Staff alone).
  const empty = open([true], { agents: [] });
  assert.equal(empty.boxes.length, 0);
  assert.match(empty.modal.one("aos-ag-newmembers").text, /No agents of yours yet/);
});

test("a refusal that comes back after Escape closed the dialog is shown as the tab's notice, not lost (T7)", async () => {
  const failure = "The group was not made: the runtime said no.";
  // Closed while Creating…: no dialog to show the refusal in, so the notice carries it.
  const d = open([false], { failure });
  d.type("Crew Two");
  d.create.fire("click");
  d.m.close();
  await d.answer();
  assert.deepEqual(d.notices, [failure]);
  assert.equal(d.m.closed, 1, "closed once, by the Escape");
  // Closed and made: nothing to say, and it is not closed a second time.
  const ok = open([true], { failure });
  ok.type("Crew Two");
  ok.create.fire("click");
  ok.m.close();
  await ok.answer();
  assert.deepEqual(ok.notices, []);
  assert.equal(ok.m.closed, 1);
  // Still open: the refusal stays in the dialog and the notice stays quiet.
  const still = open([false], { failure });
  still.type("Crew Two");
  still.create.fire("click");
  await still.answer();
  assert.deepEqual(still.notices, []);
  assert.equal(still.modal.one("aos-ag-newerror").text, failure);
});
