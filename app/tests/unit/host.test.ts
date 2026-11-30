import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAppUrl } from "../../src/main/app-scheme";
import { parseAgenticosUrl, urlFromArgv } from "../../src/main/protocol";
import { trayTitle } from "../../src/main/tray";
import { accelerator } from "../../src/main/menu";
import { loadWriteSettings } from "../../src/main/write-settings";
import { SURFACES } from "../../src/main/policy/write-policy";
import * as os from "node:os";
import * as path from "node:path";
import { isIgnored } from "../../obsidian-compat/src/ignore";
import { fuzzyScore } from "../../obsidian-compat/src/modal";
import { normalizePath } from "../../obsidian-compat/src/files";
import { blockAtLine, opensOutside, renderHtml } from "../../obsidian-compat/src/markdown";
import { canRun, canSave, canWrite, setWriteGuard } from "../../obsidian-compat/src/guard";
import { PagePolicy } from "../../src/renderer/pagePolicy";

test("agenticos:// links parse into an action and safe params", () => {
  assert.deepEqual(parseAgenticosUrl("agenticos://workbench?tab=proposals"), { action: "workbench", params: { tab: "proposals" } });
  assert.deepEqual(parseAgenticosUrl("agenticos://note?file=brain%2Fmemory%2Fuser%2Fprofile.md"), { action: "note", params: { file: "brain/memory/user/profile.md" } });
  assert.deepEqual(parseAgenticosUrl("agenticos:/workbench?tab=runs"), { action: "workbench", params: { tab: "runs" } });
  assert.equal(parseAgenticosUrl("obsidian://agenticos?tab=pulse"), null, "other scheme");
  assert.equal(parseAgenticosUrl("agenticos://%3Cscript%3E"), null, "bad action");
  assert.equal(parseAgenticosUrl("not a url"), null);
  assert.deepEqual(parseAgenticosUrl("agenticos://workbench?tab=x&bad%20key=1")?.params, { tab: "x" }, "odd keys dropped");
});

test("a link reaches a second instance through argv", () => {
  assert.equal(urlFromArgv(["/Applications/AgenticOS.app/Contents/MacOS/AgenticOS", "agenticos://workbench?tab=todo"]), "agenticos://workbench?tab=todo");
  assert.equal(urlFromArgv(["electron", "."]), null);
});

test("app://hud serves only the files under the renderer folder", () => {
  const root = path.join(os.tmpdir(), "out", "renderer");
  assert.equal(resolveAppUrl(root, "app://hud/index.html"), path.join(root, "index.html"));
  assert.equal(resolveAppUrl(root, "app://hud/hud.js?v=1#x"), path.join(root, "hud.js"), "query and hash ignored");
  assert.equal(resolveAppUrl(root, "app://hud/a%20b.css"), path.join(root, "a b.css"));
  assert.equal(resolveAppUrl(root, "app://hud/../main/index.js"), path.join(root, "main", "index.js"), "the URL parser drops the dot segment");
  assert.equal(resolveAppUrl(root, "app://hud/..%2Fmain%2Findex.js"), null, "an encoded way out of the folder");
  assert.equal(resolveAppUrl(root, "app://hud/%2e%2e/%2e%2e/secret"), path.join(root, "secret"));
  assert.equal(resolveAppUrl(root, "app://hud/x%00.js"), null, "NUL");
  assert.equal(resolveAppUrl(root, "app://hud/%E0%A4%A"), null, "bad escape");
  assert.equal(resolveAppUrl(root, "app://hud/"), null, "the folder itself");
  assert.equal(resolveAppUrl(root, "app://other/index.html"), null, "another host");
  assert.equal(resolveAppUrl(root, "file:///etc/passwd"), null, "another scheme");
  assert.equal(resolveAppUrl(root, "not a url"), null);
});

test("the tray title shows the two most important segments", () => {
  const seg = (text: string, tone: "violet" | "rose" | "amber" | "cyan" | "dim") => ({ text, tone, title: text });
  assert.equal(trayTitle([]), "", "the mark alone");
  assert.equal(trayTitle([seg("◆ gate site-02", "violet"), seg("1 alert", "amber"), seg("▶ builder", "cyan")]), " ◆ gate site-02 · 1 alert");
  assert.equal(trayTitle([seg("14 drafts", "dim")]), "", "dim segments stay in the menu");
  assert.equal(trayTitle([seg("◆ gate a-very-long-item-name-that-goes-on", "violet")]).length <= 30, true);
  // A build without the mark's image: a glyph stands in for it.
  assert.equal(trayTitle([], false), "◉");
  assert.equal(trayTitle([seg("1 alert", "amber")], false), "◉ 1 alert");
});

test("Obsidian hotkeys become Electron accelerators", () => {
  assert.equal(accelerator({ id: "a", name: "A", hotkeys: [{ modifiers: ["Mod", "Shift"], key: "m" }] }), "CmdOrCtrl+Shift+M");
  assert.equal(accelerator({ id: "a", name: "A" }), undefined);
});

test("the index and watchers skip what Obsidian skips", () => {
  assert.equal(isIgnored(".obsidian/app.json"), true);
  assert.equal(isIgnored("brain/scripts/node_modules/x/README.md"), true);
  assert.equal(isIgnored("workspaces/_worktrees/item/member/file.md"), true);
  assert.equal(isIgnored("brain/_index/.graph.lock.json"), true);
  assert.equal(isIgnored("brain/_index/statusline.json"), false);
  assert.equal(isIgnored("TODO.md"), false);
});

test("fuzzy search matches in order and prefers runs", () => {
  assert.equal(fuzzyScore("xyz", "Open Workbench"), null);
  const tight = fuzzyScore("work", "Open Workbench")!.score;
  const loose = fuzzyScore("work", "Open Worker Bench kit")!.score;
  assert.ok(tight >= loose);
  assert.ok(fuzzyScore("owb", "Open Workbench"));
});

test("a vault link to a page, PDF or image opens with its default app; notes and text open in a note", () => {
  assert.equal(opensOutside("brain/_index/daily-brief/2026-10-06.html"), true);
  assert.equal(opensOutside("brain/_index/proposals/x.HTM#top"), true, "case and a heading anchor");
  assert.equal(opensOutside("docs/spec.pdf|the spec"), true, "a wiki-link alias");
  assert.equal(opensOutside("assets/diagram.png"), true);
  assert.equal(opensOutside("brain/memory/user/profile.md"), false);
  assert.equal(opensOutside("brain/memory/user/profile"), false, "no extension is a note");
  assert.equal(opensOutside("brain/_index/routines.json"), false, "text shows in a note");
  assert.equal(opensOutside("notes/v1.2 plan"), false, "a dot inside a note name");
});

test("rendered blocks carry the note line they start on, frontmatter counted, so a note opens at a search hit's line", () => {
  const note = "---\ntags: [a]\n---\n# Title\n\nA paragraph\nthat wraps.\n\n- one\n- two\n\n```js\nx()\n```\n";
  const html = renderHtml(note);
  const lines = [...html.matchAll(/<(\w+)[^>]*data-line="(\d+)"/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.deepEqual(lines, ["h1:4", "p:6", "ul:9", "li:9", "li:10", "code:12"]);
  assert.deepEqual([...renderHtml("plain\n").matchAll(/data-line="(\d+)"/g)].map((m) => m[1]), ["1"], "no frontmatter: from line 1");
  // The block a line falls in: the last that starts at or before it, the innermost when several start on it.
  const starts = [4, 6, 9, 9, 10, 12];
  assert.equal(blockAtLine(starts, 7), 1, "the paragraph's second line");
  assert.equal(blockAtLine(starts, 9), 3, "the list item, not the list");
  assert.equal(blockAtLine(starts, 13), 5, "inside the code block");
  assert.equal(blockAtLine(starts, 2), null, "in the frontmatter, above every block");
});

test("normalizePath matches Obsidian's", () => {
  assert.equal(normalizePath("/brain//memory\\\\user/"), "brain/memory/user");
  assert.equal(normalizePath(""), "/");
});

test("write surfaces: every verified surface by default; AOS_APP_WRITE narrows or widens a run", () => {
  const verified = SURFACES.filter((s) => s.verified).map((s) => s.id);
  assert.deepEqual(loadWriteSettings({}), { surfaces: verified, source: "default" });
  // Two surfaces are unverified today: Hosts waits for a host added live through it (install-import B2), and the Agents
  // chat for its live check on each host (agents-chat §4.7). Everything else is verified, including MCP server changes
  // (connectors-tab D21), the Computer pane since its live check on each host (agent-computer D26, 2026-11-08), Code chat
  // since its live check on each host (code-chat T15, 2026-11-10) and New agent teams since its live check on each host
  // (agent-workspace D14, 2026-11-25).
  assert.deepEqual(SURFACES.filter((s) => !s.verified).map((s) => s.id).sort(), ["agent-chat", "hosts"]);
  assert.ok(verified.length > 0 && verified.length === SURFACES.length - 2);
  assert.deepEqual(loadWriteSettings({ AOS_APP_WRITE: "todo,notifications" }), { surfaces: ["todo", "notifications"], source: "AOS_APP_WRITE" });
  assert.deepEqual(loadWriteSettings({ AOS_APP_WRITE: "" }), { surfaces: [], source: "AOS_APP_WRITE" });
  // A surface not verified yet (a new one starts this way) stays off by default; AOS_APP_WRITE can still turn it on
  // for its own tests.
  const fresh = SURFACES.map((s) => (s.id === "todo" ? { ...s, verified: false } : s));
  assert.deepEqual(loadWriteSettings({}, fresh).surfaces, verified.filter((id) => id !== "todo"));
  assert.deepEqual(loadWriteSettings({ AOS_APP_WRITE: "todo" }, fresh).surfaces, ["todo"]);
});

test("compat's write guard answers canWrite beside canSave, so the HUD can show why a button's writes are off (spaces-redesign D35)", () => {
  const g = globalThis as { __aosGuard?: unknown };
  const saved = g.__aosGuard;
  delete g.__aosGuard;
  const vault = "/vaults/demo";
  try {
    assert.equal(canWrite(`${vault}/TODO.md`), false, "nothing is writable before the host installs its policy");
    assert.equal(canSave(`${vault}/notes/a.md`), false);
    // Spaces on and To-Do off: + to-do and Link to-dos… are disabled with the reason.
    setWriteGuard(new PagePolicy(vault, ["spaces"]));
    assert.equal(canWrite(`${vault}/TODO.md`), false);
    assert.equal(canWrite(`${vault}/workspaces/harbor/workspace.md`), false, "Spaces' verbs write through the runtime, never the page");
    setWriteGuard(new PagePolicy(vault, ["spaces", "todo"]));
    assert.equal(canWrite(`${vault}/TODO.md`), true);
    assert.equal(canSave(`${vault}/TODO.md`), false, "a HUD surface never answers for the note editor");
    for (const target of ["TODO.md", `${vault}/../elsewhere/TODO.md`, "/elsewhere/TODO.md", `${vault}/TODO.md\0`, 42, null]) {
      assert.equal(canWrite(target), false, String(target));
    }
    // The note editor's surface (Notes) never makes a path writable for the HUD.
    setWriteGuard(new PagePolicy(vault, ["notes"]));
    assert.equal(canSave(`${vault}/notes/a.md`), true);
    assert.equal(canWrite(`${vault}/notes/a.md`), false);
    // No vault attached (the setup wizard): nothing.
    setWriteGuard(new PagePolicy(null, ["todo"]));
    assert.equal(canWrite(`${vault}/TODO.md`), false);
    // canRun: whether a surface runs a runtime script with these arguments (the Go-local card, local-first A9).
    const go = ["migrate", "local-first", "--apply", "--chief", "--json"];
    setWriteGuard(new PagePolicy(vault, ["settings"]));
    assert.equal(canRun("cli/aos.js", go), false, "Go local is off");
    assert.equal(canRun("cli/aos.js", ["config", "list", "--json"]), true, "a background refresh runs whatever is on");
    setWriteGuard(new PagePolicy(vault, ["migrate"]));
    assert.equal(canRun("cli/aos.js", go), true);
    assert.equal(canRun("cli/aos.js", ["migrate", "local-first", "--status", "--json"]), false);
    setWriteGuard(new PagePolicy(null, ["migrate"]));
    assert.equal(canRun("cli/aos.js", go), false);
  } finally {
    g.__aosGuard = saved;
  }
});
