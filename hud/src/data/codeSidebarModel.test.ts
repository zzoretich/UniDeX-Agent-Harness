import { test } from "node:test";
import assert from "node:assert/strict";
import { CodeSidebarModel, placeForKey } from "./codeSidebarModel";
import { scopeOf } from "./termGroups";
import type { Place } from "./terminalLaunch";
import type { CodeSidebarChoice } from "./codeSidebarState";

const ws = (n: string): Place => ({ kind: "workspace", label: n, dir: `/v/workspaces/${n}`, workspace: n });

const WORLD = { vault: "/v", home: "/h", workspaces: ["kite", "harbor"], links: {} };

// A pool of terminals started in the given workspaces; the chat feeds are off, so only the terminals make groups.
// `side`: the remembered sidebar state (code-sidebar D11); `saves` counts saveSettings calls.
function model(places: Place[], side: Partial<CodeSidebarChoice> = {}) {
  const sessions = places.map((place, i) => ({
    id: String(i + 1), cwd: place.dir, meta: { host: "shell", origin: null, startedAt: 1_000 + i, sessionId: null, place },
    getTitle: () => `t${i + 1}`, isExited: false, exitCode: null, agentEnded: false,
  }));
  const plugin = {
    terminalPool: { list: () => sessions },
    termLauncher: { world: () => WORLD, choices: () => [] },
    codeFeeds: null,
    vaultRoot: () => "/v",
    settings: { codeSidebar: { folded: [], closed: [], opened: [], hidden: [], ...side } as CodeSidebarChoice },
    saves: 0,
    saveSettings() { this.saves++; return Promise.resolve(); },
  };
  const m = new CodeSidebarModel(plugin as never, { filter: () => "", changed: () => {} });
  return Object.assign(m, { fake: plugin });
}

test("scope keeps only its workspace's group", () => {
  const m = model([ws("kite"), ws("harbor"), ws("kite")]);
  assert.deepEqual(m.build().map((g) => g.label).sort(), ["harbor", "kite"]);
  m.scope = scopeOf(ws("kite"));
  const groups = m.build();
  assert.deepEqual(groups.map((g) => g.label), ["kite"]);
  assert.equal(groups[0].rows.length, 2);
});

test("a scoped workspace with nothing running still shows its (empty) group", () => {
  const m = model([ws("harbor")]);
  m.scope = scopeOf(ws("kite"));
  const groups = m.build();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "ws:kite");
  assert.deepEqual(groups[0].rows, []);
});

test("build passes the remembered folds (code-sidebar D3)", () => {
  const m = model([ws("kite"), ws("harbor")], { folded: ["ws:kite"] });
  const g = m.build();
  assert.deepEqual(g.map((x) => [x.key, x.folded]).sort(), [["ws:harbor", false], ["ws:kite", true]]);
  m.toggleFold("ws:kite");
  assert.deepEqual(m.fake.settings.codeSidebar.folded, []);
  assert.equal(m.fake.saves, 1);
});

test("a terminal of this app in a closed folder reopens it (code-sidebar D7)", () => {
  const m = model([ws("kite")], { closed: ["ws:kite", "ws:harbor"] });
  const g = m.rebuild();
  assert.deepEqual(g.map((x) => x.key), ["ws:kite"]);
  assert.deepEqual(m.fake.settings.codeSidebar.closed, ["ws:harbor"]);
  assert.equal(m.fake.saves, 1);
  m.rebuild();
  assert.equal(m.fake.saves, 1, "nothing changed: no save");
});

test("Close folder leaves the group out and drops the scope on it; Open brings it back with nothing in it", () => {
  const m = model([]);
  m.scope = scopeOf(ws("kite"));
  m.closeFolder("ws:kite");
  assert.equal(m.scope, null);
  assert.deepEqual(m.fake.settings.codeSidebar.closed, ["ws:kite"]);
  assert.deepEqual(m.closedPlaces().map((c) => [c.key, c.label]), [["ws:kite", "kite"]]);
  m.reopen("ws:kite");
  assert.deepEqual(m.fake.settings.codeSidebar.closed, []);
  m.closeFolder("ws:kite");
  assert.equal(m.openPlace(ws("kite")), "ws:kite");
  assert.deepEqual(m.build().map((x) => [x.key, x.opened, x.rows.length]), [["ws:kite", true, 0]]);
});

test("a scoped workspace shows even when it is closed", () => {
  const m = model([], { closed: ["ws:kite"] });
  m.scope = scopeOf(ws("kite"));
  assert.deepEqual(m.build().map((x) => x.key), ["ws:kite"]);
});

test("unfoldFor unfolds the group a selected terminal is in (code-sidebar D3)", () => {
  const m = model([ws("kite")], { folded: ["ws:kite", "ws:harbor"] });
  m.unfoldFor(m.fake.terminalPool.list()[0] as never);
  assert.deepEqual(m.fake.settings.codeSidebar.folded, ["ws:harbor"]);
});

test("hide and unhide; start drops entries hidden longer ago than the window (code-sidebar D6)", () => {
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const m = model([], { hidden: [{ key: "claude:gone", at: old }] });
  m.start();
  assert.deepEqual(m.fake.settings.codeSidebar.hidden, []);
  const before = m.hiddenSig();
  m.hide(["claude:s1"]);
  assert.notEqual(m.hiddenSig(), before);
  const row = { key: "claude:s1", lastAt: null, at: new Date(Date.now() - 60_000).toISOString() };
  assert.equal(m.isHiddenRow(row as never), true);
  m.unhide("claude:s1");
  assert.equal(m.isHiddenRow(row as never), false);
  m.dispose();
});

test("placeForKey turns each key form back into its place; a workspace that is gone is null", () => {
  assert.equal(placeForKey("vault", WORLD)?.kind, "vault");
  assert.equal(placeForKey("home", WORLD)?.dir, "/h");
  assert.equal(placeForKey("ws:kite", WORLD)?.workspace, "kite");
  assert.equal(placeForKey("ws:gone", WORLD), null);
  assert.deepEqual(placeForKey("dir:/opt/app", WORLD), { kind: "other", label: "app", dir: "/opt/app" });
  assert.equal(placeForKey("junk", WORLD), null);
});

test("a terminal with no recorded place (an empty Code tab's own shell) does not reopen its closed folder (code-sidebar D7)", () => {
  const m = model([ws("kite")], { closed: ["ws:kite"] });
  (m.fake.terminalPool.list()[0] as { meta: { place: Place | null } }).meta.place = null;
  m.rebuild();
  assert.deepEqual(m.fake.settings.codeSidebar.closed, ["ws:kite"]);
  assert.equal(m.fake.saves, 0);
});

test("a hidden conversation a terminal of this app is in is shown again (code-sidebar D6)", () => {
  const m = model([ws("kite")], { hidden: [{ key: "claude:abc", at: new Date().toISOString() }, { key: "codex:keep", at: new Date().toISOString() }] });
  const s = m.fake.terminalPool.list()[0] as { meta: { host: string; sessionId: string | null } };
  s.meta.host = "claude";
  s.meta.sessionId = "ABC";
  m.rebuild();
  assert.deepEqual(m.fake.settings.codeSidebar.hidden.map((h) => h.key), ["codex:keep"]);
});

test("Open folder drops a scope on another workspace; listedKeys ignores the scope and the search", () => {
  const m = model([ws("kite"), ws("harbor")]);
  m.scope = scopeOf(ws("kite"));
  assert.deepEqual(m.build().map((g) => g.key), ["ws:kite"]);
  assert.deepEqual([...m.listedKeys()].sort(), ["ws:harbor", "ws:kite"]);
  m.openPlace({ kind: "other", label: "x", dir: "/opt/x" });
  assert.equal(m.scope, null);
  assert.deepEqual(m.build().map((g) => g.key).sort(), ["dir:/opt/x", "ws:harbor", "ws:kite"]);
});
