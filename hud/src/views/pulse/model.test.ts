// The Pulse model's pure parts (views/pulse/model.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { FAMILIES, chiefWaiting, lastWaitingSkip, liveRows, mapPendingRows, spendFamilies, writtenRows } from "./model";
import { FAMILY_OF, familyOf } from "../../../../brain/scripts/lib/statusline-model.js";
import { setHudHost } from "../../host";
import { createNodeHost } from "../../nodeHost";
import type { WorkspaceEntry } from "../../data/snapshot";
import type { WorkspaceMap } from "../../data/workspaceMaps";

const map = (workspace: string, pending: number): WorkspaceMap => ({
  workspace, generatedAt: null, pending,
  files: Array.from({ length: pending + 1 }, (_, i) => ({ path: `f${i}`, desc: i < pending ? null : "described", descAt: null, mtime: 0, size: 1, status: "fresh" as const })),
});

test("mapPendingRows: a hidden entry's stale map gives no Fix Queue row, a visible one's does (spaces-redesign D22)", () => {
  const ws = [
    { name: "harbor-map" },
    { name: "_spikes", hidden: true, hiddenReason: "underscore" },
    { name: "_archive/pier-repairs", hidden: true, hiddenReason: "archived" },
    { name: "field-notes" },
  ] as WorkspaceEntry[];
  const maps = { "harbor-map": map("harbor-map", 3), _spikes: map("_spikes", 5), "_archive/pier-repairs": map("pier-repairs", 2), "field-notes": map("field-notes", 0) };
  assert.deepEqual(mapPendingRows(ws, maps), [{ workspace: "harbor-map", pending: 3 }]);
  assert.deepEqual(mapPendingRows(undefined, maps), []);
});

test("writtenRows: today's writes newest first, one per memory, each as its file is now (brain-hub D15)", () => {
  const row = (ts: string, type: string, slug: string, title = "") => ({ ts, action: "written", slug, type, title, pending: false });
  const trail = [
    row("2026-10-08T08:00:00", "reference", "release-checklist", "Release checklist"),
    row("2026-10-08T09:00:00", "feedback", "prefer-small-diffs", "Prefer small diffs"),
    row("2026-10-08T10:00:00", "projects", "harbor-map", "Harbor Map"),
    row("2026-10-08T11:00:00", "user", "old-note"),
    row("2026-10-08T12:00:00", "reference", "release-checklist", "Release checklist"),   // written again: one row, the newest
    row("2026-10-08T12:30:00", "projects", "tide-parser"),
  ];
  const fm = (lines: string) => `---\ntype: memory\n${lines}\n---\n\n# Title\n\nBody.\n`;
  const texts = new Map<string, string | null>([
    ["brain/memory/reference/release-checklist.md", fm("tags: [memory/reference]\nreviewed: false")],
    ["brain/memory/feedback/prefer-small-diffs.md", fm("tags: [memory/feedback]\nreviewed: true")],
    ["brain/memory/projects/harbor-map.md", fm("tags: [memory/projects, status/archived]\nreviewed: false")],
    ["brain/memory/user/old-note.md", null],
    ["brain/memory/projects/tide-parser.md", fm("tags: [memory/projects, status/superseded]\nsuperseded_by: brain/memory/projects/harbor-map.md")],
  ]);
  assert.deepEqual(writtenRows(trail, texts).map((w) => [w.path, w.title, w.state, w.at]), [
    ["brain/memory/projects/tide-parser.md", "tide-parser", "superseded", "2026-10-08T12:30:00"],
    ["brain/memory/reference/release-checklist.md", "Release checklist", "written", "2026-10-08T12:00:00"],
    ["brain/memory/user/old-note.md", "old-note", "gone", "2026-10-08T11:00:00"],
    ["brain/memory/projects/harbor-map.md", "Harbor Map", "archived", "2026-10-08T10:00:00"],
    ["brain/memory/feedback/prefer-small-diffs.md", "Prefer small diffs", "kept", "2026-10-08T09:00:00"],
  ]);
  // Only `written` rows count; a file never read reads as gone.
  assert.deepEqual(writtenRows([{ ...row("2026-10-08T08:00:00", "user", "a"), action: "kept" }], new Map()), []);
  assert.deepEqual(writtenRows([row("2026-10-08T08:00:00", "user", "a")], new Map()).map((w) => w.state), ["gone"]);
});

test("chiefWaiting: with no host, add one; otherwise only today's last duty run, worded from its skip, cleared once a host signs in or a run goes ahead", () => {
  const skipped = (t: string, d: string, why: string) => `## ${t} — duty: ${d}\n- status: SKIPPED waiting-for-host\n- did: nothing — no host can start it (${why}); sign in to Claude Code or Codex, or add one with aos hosts add claude|codex\n`;
  assert.deepEqual(chiefWaiting(null, [], []), { kind: "no-host", text: "Add Claude Code or Codex to start your Chief of Staff." });
  const out = `# Journal\n\n${skipped("07:45", "sitrep", "claude: signed out; codex: CLI not found")}`;
  assert.deepEqual(chiefWaiting(out, ["claude", "codex"], []), { kind: "skipped", text: "Your Chief of Staff is waiting for a host: sign in to Claude Code; Codex's CLI was not found." });
  assert.deepEqual(chiefWaiting(out, ["claude"], []), { kind: "skipped", text: "Your Chief of Staff is waiting for a host: sign in to Claude Code." }, "a host turned off is not named");
  assert.equal(chiefWaiting(out, ["claude", "codex"], ["claude"]), null, "signed in again: the next duty starts");
  assert.equal(chiefWaiting(`${out}\n## 09:00 — duty: tick\n- status: ok\n- did: triaged\n`, ["claude", "codex"], []), null, "a later run went ahead");
  assert.equal(chiefWaiting(`${out}\n## 08:00 — duty: monitor\n- status: SKIPPED daily-cap\n`, ["claude"], []), null, "capped, not waiting");
  assert.equal(chiefWaiting("## 10:00 — a note\n- status: SKIPPED waiting-for-host\n", ["claude"], []), null, "not a duty entry");
  assert.deepEqual(chiefWaiting("## 10:00 — duty: sitrep\n- status: SKIPPED waiting-for-host\n", ["claude"], []), { kind: "skipped", text: "Your Chief of Staff is waiting for a host: today's duties were skipped." });
  assert.equal(chiefWaiting("", ["claude"], []), null);
  assert.equal(lastWaitingSkip(out), "claude: signed out; codex: CLI not found");
});

test("remove-sessions D6: the live rows are Code's agent terminals only; a running Sessions thread adds no row", async () => {
  // A host whose Sessions list still answers a running thread, as main did before PR 2.
  const node = createNodeHost();
  setHudHost({ ...node, sessions: { list: async () => ({ ok: true, data: [{ id: "t1", workspace: "site", title: "Old thread", host: "claude", running: true }] }) } } as never);
  try {
    const term = (host: string, title: string, exited = false) => ({ meta: { host, place: { label: "site", workspace: "site" } }, cwd: "/tmp/site", isExited: exited, getTitle: () => title });
    const plugin = { terminalPool: { list: () => [term("claude", "Fix the tiles"), term("shell", "zsh"), term("codex", "Done", true)] }, termLauncher: { world: () => ({ vault: "/v", home: "/h", workspaces: ["site"], links: {} }) } };
    const live = await liveRows(plugin as never);
    assert.deepEqual(live.rows, [{ title: "Fix the tiles", sub: "Claude Code · site · Code", host: "claude" }]);
    assert.ok(live.rows.every((r) => r.sub.endsWith("· Code")), "Show → opens Code for every row");
    assert.equal(live.byWorkspace.get("site")?.total, 2, "the shell counts for the live dot, as Spaces' does");
  } finally {
    // The next test in this process reads files through the host: it gets the plain Node one back.
    setHudHost(node);
  }
});

test("spendFamilies: an agent chat turn's agent:<id> rows are Agent chats; the families match the runtime's statusline familyOf", () => {
  const now = new Date(2026, 11, 1, 12, 0, 0);
  const at = (h: number) => new Date(2026, 11, 1, h, 0, 0).toISOString();
  const row = (feature: string, usd: number, ts = at(9)) => JSON.stringify({ ts, feature, usd });
  const ledger = [
    row("agent:assistant", 0.25), row("agent:persona", 0.5), row("routine:daily-brief", 1), row("team:seat", 0.1), row("summary", 0.02),
    row("agent:assistant", 9, new Date(2026, 10, 30, 9).toISOString()), "not json",
  ].join("\n");
  assert.deepEqual(spendFamilies(ledger, now), [
    { family: "Routines", usd: 1, calls: 1 }, { family: "Agent chats", usd: 0.75, calls: 2 },
    { family: "Agent teams", usd: 0.1, calls: 1 }, { family: "Background hooks", usd: 0.02, calls: 1 },
  ]);
  // Parity (statusline-model.js FAMILY_OF): the same feature prefixes make a family on both sides, nothing else does.
  const sources = (list: ReadonlyArray<readonly [RegExp, string]>) => list.map(([re]) => re.source).sort();
  assert.deepEqual(sources(FAMILIES), sources(FAMILY_OF as [RegExp, string][]));
  assert.equal(familyOf("agent:assistant"), "agents");
});
