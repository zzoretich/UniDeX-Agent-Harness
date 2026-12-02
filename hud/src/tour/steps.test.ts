import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { BOOK, TOUR_TABS, chapterById, chapterForTab, resolveRefs, showable, stepRef, validateBook } from "./steps";
import { WHATS_NEW } from "./whatsnew";
import type { TourContext } from "./predicates";
import { BRAIN_MODES } from "../data/brainModel";

const VIEW = fs.readFileSync(path.join(__dirname, "..", "views", "WorkbenchView.ts"), "utf8");

test("steps.json passes its schema check (tour C5)", () => {
  assert.deepEqual(validateBook(BOOK), []);
});

test("the schema check catches what a hand edit gets wrong", () => {
  const bad = {
    schema: 1, core: "nope",
    chapters: [{
      id: "x", title: "X", summary: "s", tab: "nowhere", steps: [
        { id: "a", anchor: "", title: "T", body: "<b>hi</b>", advance: "hover", since: "2.0" },
        { id: "a", tab: "pulse", mode: "review", anchor: ".x", title: "T", body: "B", advance: "next", when: "sometimes", since: "2.0.0" },
      ],
    }],
    actions: [{ id: "x", title: "T", body: "B", detect: "magic" }],
  };
  const p = validateBook(bad).join("\n");
  for (const want of ["unknown tab nowhere", "no anchor", "holds HTML", "advance must be click or next", "since must be x.y.z", "listed twice",
    "needs tab memory", "unknown predicate sometimes", "core names no chapter", "id is taken", "unknown detector magic"]) {
    assert.ok(p.includes(want), `expected "${want}" in:\n${p}`);
  }
});

test("the tabs a step may route to are exactly the rail's (WorkbenchView RAIL_SECTIONS and Settings)", () => {
  const rail = [...VIEW.matchAll(/\{ id: "([a-z-]+)", icon: "[a-z-]+", label: "[^"]+" \}/g)].map((m) => m[1]);
  assert.deepEqual([...rail].sort(), [...TOUR_TABS].sort());
});

test("a chapter for every surface: each rail tab, each Brain mode, the status bar, capture and search, Help (tour C6)", () => {
  for (const tab of TOUR_TABS) assert.ok(chapterForTab(BOOK, tab), `no chapter for the ${tab} tab`);
  for (const mode of BRAIN_MODES) assert.ok(BOOK.chapters.some((c) => c.tab === "memory" && c.mode === mode), `no chapter for Brain ▸ ${mode}`);
  for (const id of ["status-bar", "capture-search", "help"]) assert.ok(chapterById(BOOK, id), `no ${id} chapter`);
});

test("remove-sessions D13: the welcome tour has nine stops, rail to Help, none on Sessions, routing only by the user's clicks on the rail", () => {
  const core = chapterById(BOOK, BOOK.core);
  assert.ok(core);
  assert.deepEqual(core.steps.map((s) => s.id), ["rail", "pulse", "code", "brain", "spaces", "routines", "chief-of-staff", "search", "help"]);
  assert.match(core.summary, /^Nine stops/);
  for (const s of core.steps) assert.equal(s.tab, undefined, `${s.id} routes by the click, not by open()`);
  for (const s of core.steps.filter((x) => x.advance === "click")) assert.match(s.anchor, /^\.aos-wb-railbtn\[data-tab="[a-z-]+"\]$/, s.id);
});

test("step text stays generic product copy: no paths, no addresses, only the placeholders the HUD fills", () => {
  for (const c of BOOK.chapters) {
    for (const s of c.steps) {
      const text = `${s.title}\n${s.body}`;
      assert.doesNotMatch(text, /\/Users\/|\/home\/|@[a-z0-9-]+\.[a-z]{2,}/i, stepRef(c.id, s.id));
      for (const m of text.matchAll(/\{([^}]*)\}/g)) assert.match(m[1], /^(host|cmd:[a-z0-9-]+)$/, `${stepRef(c.id, s.id)} has {${m[1]}}`);
    }
  }
});

test("anchors are stable attributes or classes, never positional", () => {
  for (const c of BOOK.chapters) {
    for (const s of c.steps) {
      assert.doesNotMatch(s.anchor, /:nth-|:first-|:last-|>\s*\w+\s*>/, `${stepRef(c.id, s.id)}: ${s.anchor}`);
      assert.match(s.anchor, /\[data-[a-z-]+|\.aos-|#aos-/, `${stepRef(c.id, s.id)}: ${s.anchor}`);
    }
  }
});

test("a step's pane: a Spaces pane on Spaces, History on Code (remove-sessions D13), a pane by kind on Agents (D18), nothing else", () => {
  const book = (tab: string, pane: string) => ({
    schema: 1, core: "c", actions: [],
    chapters: [{ id: "c", title: "C", summary: "s", steps: [{ id: "a", tab, pane, anchor: ".x", title: "T", body: "B", advance: "next", since: "2.0.0" }] }],
  });
  assert.deepEqual(validateBook(book("spaces", "history")), []);
  assert.deepEqual(validateBook(book("term", "history")), []);
  for (const pane of ["needs", "team", "agent", "chief"]) assert.deepEqual(validateBook(book("agent-teams", pane)), [], pane);
  for (const [tab, pane] of [["term", "overview"], ["pulse", "history"], ["spaces", "nowhere"], ["agent-teams", "history"], ["spaces", "team"], ["spaces", "chief"]]) {
    assert.match(validateBook(book(tab, pane)).join("\n"), /needs tab spaces and a Spaces pane, tab term and history, or tab agent-teams and needs, team, agent or chief/, `${tab} ${pane}`);
  }
  // remove-sessions D13: a pane on chat is refused, as the tab itself is.
  assert.match(validateBook(book("chat", "history")).join("\n"), /unknown tab chat/);
  assert.equal(chapterForTab(BOOK, "chat"), null);
  assert.equal(chapterById(BOOK, "sessions"), null);
  assert.equal(chapterById(BOOK, "sessions-history"), null);
});

test("agents-chat §4.7: chapter agents replaces agent-workspace: list, hero, chat, cards, panel, new agent, groups, each since 2.11.0", () => {
  assert.equal(chapterById(BOOK, "agent-workspace"), null, "the console's chapter is gone with its panes (D16)");
  const c = chapterById(BOOK, "agents");
  assert.ok(c);
  assert.equal(c.tab, "agent-teams");
  assert.equal(chapterForTab(BOOK, "agent-teams")?.id, "agents");
  assert.deepEqual(c.steps.map((s) => s.id), ["list", "hero", "chat", "cards", "panel", "new", "groups"]);
  assert.deepEqual(c.steps.map((s) => s.anchor), ["agents-list", "agents-hero", "agents-chat", "agents-cards", "agents-panel", "agents-new", "agents-groups"].map((a) => `[data-tour="${a}"]`));
  // Group chats (H5): + New group at the list's foot, there whatever is selected and with no group yet.
  assert.match(c.steps.find((s) => s.id === "groups")!.body, /\+ New group/);
  for (const s of c.steps) {
    assert.equal(s.since, "2.11.0", s.id);
    assert.equal(s.tab, "agent-teams", s.id);
  }
  // The chat, its cards and its panel are the Chief of Staff's (home, D7), whatever was selected before the tour.
  assert.deepEqual(c.steps.filter((s) => s.pane === "chief").map((s) => s.id), ["hero", "chat", "cards", "panel"]);
  // No step anywhere names the retired console's anchors.
  assert.deepEqual(BOOK.chapters.flatMap((ch) => ch.steps).filter((s) => s.anchor.includes("agent-workspace")).map((s) => s.anchor), []);
});

// Final review F13: no card is promised for everything outside an agent's folders. On Claude Code, writes and commands
// ask and reads do not; on Codex, Codex's own review decides with no card. The tour and What's new say so.
test("the Agents copy never promises a card for everything outside an agent's folders (F13)", () => {
  const cards = chapterById(BOOK, "agents")!.steps.find((s) => s.id === "cards")!.body;
  assert.match(cards, /Claude Code agent's write or command outside its folders waits on a card/);
  assert.match(cards, /reads do not ask/);
  assert.match(cards, /Codex agent's own review decides/);
  const news = JSON.stringify(WHATS_NEW);
  assert.doesNotMatch(`${cards} ${news}`, /Anything outside an agent's own folders/);
  assert.match(news, /on Codex, Codex's own review decides/);
});

test("remove-sessions D13: code.history routes to Code with pane history and anchors on Code ▸ History", () => {
  const code = chapterById(BOOK, "code")!;
  const h = code.steps.find((s) => s.id === "history");
  assert.ok(h);
  assert.deepEqual([h.tab, h.pane, h.anchor], ["term", "history", '[data-tour="code-history"]']);
  assert.equal(code.steps[code.steps.findIndex((s) => s.id === "foot") + 1]?.id, "history", "right after the foot that opens it");
  assert.match(code.steps.find((s) => s.id === "foot")!.body, /All history\*\* opens every past session here/);
});

test("Tour this tab picks the Brain mode's chapter when it has one, else the tab's", () => {
  assert.equal(chapterForTab(BOOK, "memory", "health")?.id, "brain-health");
  assert.equal(chapterForTab(BOOK, "memory", null)?.id, "brain");
  assert.equal(chapterForTab(BOOK, "spaces", "health")?.id, "spaces");
  assert.equal(chapterForTab(BOOK, "nowhere"), null);
});

test("a What's new entry's refs resolve to steps: a chapter id is all of it, chapter.step one step", () => {
  const core = chapterById(BOOK, "core")!;
  assert.equal(resolveRefs(BOOK, ["core"]).length, core.steps.length);
  assert.deepEqual(resolveRefs(BOOK, ["pulse.needs", "nope.x", "core.help"]).map((i) => stepRef(i.chapter.id, i.step.id)), ["pulse.needs", "core.help"]);
});

test("a What's new entry offers Show me only when one of its steps holds here (Task 16 minor 9)", () => {
  const both: TourContext = { hosts: ["claude", "codex"], checklist: true };
  const computer = WHATS_NEW.releases.find((r) => r.version === "2.5.0")!.entries.find((e) => e.id === "computer-pane")!;
  assert.equal(showable(BOOK, computer.steps, { ...both, computer: false }), false, "the Computer pane's steps are all gated while its surface is off");
  assert.equal(showable(BOOK, computer.steps, both), false, "unsaid is off");
  assert.equal(showable(BOOK, computer.steps, { ...both, computer: true }), true);
  assert.equal(showable(BOOK, ["code.chat-view"], { ...both, code: false }), false, "a step whose own when fails");
  assert.equal(showable(BOOK, ["code.computer", "core.rail"], { ...both, computer: false }), true, "one step that holds is enough");
  assert.equal(showable(BOOK, [], both), false);
  assert.equal(showable(BOOK, ["no-such.step"], both), false);
});
