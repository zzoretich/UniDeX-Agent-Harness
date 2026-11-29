import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_SIDEBAR, SIDEBAR_LIST_MAX, closeFolderKey, hideSessions, isHidden, openFolderKey, pruneHidden, reopenLive,
  sanitizeCodeSidebar, toggleFold, unfold, unhideSession, unhideSessions,
} from "./codeSidebarState";

const at = (iso: string) => new Date(iso);

test("sanitize keeps good entries and drops junk", () => {
  const c = sanitizeCodeSidebar({
    folded: ["vault", "ws:a", 3, "nope", "vault"],
    closed: ["dir:/x"],
    opened: ["dir:rel"],
    hidden: [{ key: "claude:abc", at: "2026-11-20T00:00:00Z" }, { key: "x", at: "bad" }, { key: "codex:z", at: "bad" }, "claude:loose"],
  });
  assert.deepEqual(c.folded, ["vault", "ws:a"]);
  assert.deepEqual(c.closed, ["dir:/x"]);
  assert.deepEqual(c.opened, []);
  assert.deepEqual(c.hidden, [{ key: "claude:abc", at: "2026-11-20T00:00:00Z" }]);
  assert.deepEqual(sanitizeCodeSidebar(null), EMPTY_SIDEBAR);
  assert.deepEqual(sanitizeCodeSidebar("junk"), EMPTY_SIDEBAR);
  const many = Array.from({ length: 250 }, (_, i) => `dir:/f${i}`);
  assert.equal(sanitizeCodeSidebar({ folded: many }).folded.length, SIDEBAR_LIST_MAX);
});

test("sanitize returns fresh arrays, never the defaults' own", () => {
  const a = sanitizeCodeSidebar(undefined);
  a.folded.push("vault");
  assert.deepEqual(EMPTY_SIDEBAR.folded, []);
});

test("fold toggles and unfold clears", () => {
  const c = toggleFold(EMPTY_SIDEBAR, "vault");
  assert.deepEqual(c.folded, ["vault"]);
  assert.deepEqual(toggleFold(c, "vault").folded, []);
  assert.deepEqual(unfold(c, "vault").folded, []);
  assert.equal(unfold(EMPTY_SIDEBAR, "vault"), EMPTY_SIDEBAR, "unchanged: the same object");
});

test("a hidden session returns when it moves again (code-sidebar D6)", () => {
  const c = hideSessions(EMPTY_SIDEBAR, ["claude:s1"], at("2026-11-20T10:00:00Z"));
  assert.equal(isHidden(c, "claude:s1", "2026-11-20T09:00:00Z"), true);
  assert.equal(isHidden(c, "claude:s1", null), true, "a closed-here row has no lastAt: hidden");
  assert.equal(isHidden(c, "claude:s1", "2026-11-21T00:00:00Z"), false, "it moved after the hide");
  assert.equal(isHidden(c, "claude:other", null), false);
  assert.equal(isHidden(unhideSession(c, "claude:s1"), "claude:s1", null), false);
});

test("hiding again moves the hide time forward, one entry per session", () => {
  const a = hideSessions(EMPTY_SIDEBAR, ["claude:s1"], at("2026-11-20T10:00:00Z"));
  const b = hideSessions(a, ["claude:s1", "codex:t2"], at("2026-11-22T10:00:00Z"));
  assert.deepEqual(b.hidden, [{ key: "claude:s1", at: "2026-11-22T10:00:00.000Z" }, { key: "codex:t2", at: "2026-11-22T10:00:00.000Z" }]);
});

test("close then open (code-sidebar D7, D8)", () => {
  const start = { ...EMPTY_SIDEBAR, folded: ["dir:/x"], opened: ["dir:/x"] };
  const closed = closeFolderKey(start, "dir:/x");
  assert.deepEqual(closed.closed, ["dir:/x"]);
  assert.deepEqual(closed.opened, []);
  assert.deepEqual(closed.folded, []);
  const opened = openFolderKey(closed, "dir:/x");
  assert.deepEqual(opened.closed, []);
  assert.deepEqual(opened.opened, ["dir:/x"]);
});

test("reopenLive drops closed keys that have a live terminal", () => {
  const c = { ...EMPTY_SIDEBAR, closed: ["vault", "home"] };
  assert.deepEqual(reopenLive(c, new Set(["home"])).closed, ["vault"]);
  assert.equal(reopenLive(c, new Set()), c, "unchanged: the same object");
  assert.equal(reopenLive(c, new Set(["ws:other"])), c);
});

test("pruneHidden drops entries hidden more than the window ago", () => {
  const now = at("2026-11-29T12:00:00Z");
  const c = {
    ...EMPTY_SIDEBAR,
    hidden: [{ key: "claude:old", at: "2026-11-21T11:00:00Z" }, { key: "claude:new", at: "2026-11-23T12:00:00Z" }],
  };
  assert.deepEqual(pruneHidden(c, now).hidden.map((h) => h.key), ["claude:new"]);
  const kept = { ...EMPTY_SIDEBAR, hidden: [{ key: "claude:new", at: "2026-11-23T12:00:00Z" }] };
  assert.equal(pruneHidden(kept, now), kept, "unchanged: the same object");
});

test("unhideSessions drops the keys a terminal opened; the same object when none was hidden", () => {
  const c = hideSessions(EMPTY_SIDEBAR, ["claude:a", "codex:b"], at("2026-11-20T10:00:00Z"));
  assert.deepEqual(unhideSessions(c, new Set(["claude:a"])).hidden.map((h) => h.key), ["codex:b"]);
  assert.equal(unhideSessions(c, new Set(["claude:zzz"])), c);
});
