// The README's screenshots: the app on the synthetic fixture vault (scripts/make-fixture-vault.mjs, where every name,
// note and run is made up), never a real one. The fixture's deliberate error cases, there for the e2e suite (a TEAM.md
// the reader refuses, a notification with no frontmatter, one edited by hand to carry a command), are taken out first,
// so each picture shows the Workbench as a user meets it. The app runs read-only. Pictures land in
// ../docs/assets/screens/<name>.png, or in $AOS_SCREENS_OUT. Look at every one before committing it.

import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { FX, REPO, SETUP, appEnv, content, expected, installSetupStubs, launchApp, openTab, restoreFixture, type AppHandle } from "../e2e/harness";

const OUT = path.resolve(process.env.AOS_SCREENS_OUT ?? path.join(REPO, "..", "docs", "assets", "screens"));
const SIZE = { width: 1440, height: 900 };
const VERSION = (JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { version: string }).version;

/**
 * Takes out the fixture's test-only edge cases, which would read as bugs in a picture, and finishes the install the way
 * a user's is: the CLAUDE.md line (the health scan's one error without it), then the caches rebuilt by the runtime.
 */
function demoVault(): void {
  fs.writeFileSync(path.join(FX.claude, "CLAUDE.md"), `@${FX.v("AGENTICOS.md")}\n`);
  // The terminal's prompt: the folder it is in, not the fixture's own marker.
  const zshrc = path.join(FX.home, ".zshrc");
  fs.writeFileSync(zshrc, fs.readFileSync(zshrc, "utf8").replace(/^PROMPT=.*$/m, "PROMPT='%1~ %# '"));
  fs.rmSync(FX.v("persona/teams/broken"), { recursive: true, force: true });
  const root = FX.v("brain/notifications");
  for (const year of fs.readdirSync(root).filter((d) => /^\d{4}$/.test(d))) {
    for (const f of fs.readdirSync(path.join(root, year))) {
      const file = path.join(root, year, f);
      const text = fs.readFileSync(file, "utf8");
      if (!text.startsWith("---") || /^actions: \[\{"kind":"run"/m.test(text)) fs.rmSync(file);
    }
  }
  // MEMORY.md's line to a deleted file (Health's index fix acts on it in the e2e suite) is the health scan's error and
  // would lead Pulse's briefing.
  const index = FX.v("MEMORY.md");
  fs.writeFileSync(index, fs.readFileSync(index, "utf8").split("\n").filter((l) => {
    const m = /^- \[[^\]]*\]\((brain\/[^)]+\.md)\)/.exec(l);
    return !m || fs.existsSync(FX.v(m[1]));
  }).join("\n"));
  for (const script of ["scan-vault.js", "build-brain-md.js"]) {
    execFileSync(process.execPath, [FX.v(`brain/scripts/${script}`)], { cwd: FX.vault, env: appEnv(), stdio: "ignore" });
  }
}

const shot = (win: Page, name: string) => win.screenshot({ path: path.join(OUT, `${name}.png`), scale: "css" });

/** The pictures are light whatever this Mac's appearance (UniDeX D6); one Pulse is taken dark. */
async function theme(h: AppHandle, source: "light" | "dark"): Promise<void> {
  await h.app.evaluate((_e, s) => { (globalThis as unknown as { __aosMain: { setTheme(s: string): unknown } }).__aosMain.setTheme(s); }, source);
  await expect(h.win.locator("body")).toHaveClass(new RegExp(`\\btheme-${source}\\b`));
}

test.describe.configure({ mode: "serial" });
test.beforeAll(() => { fs.mkdirSync(OUT, { recursive: true }); });

test.describe("the Workbench", () => {
  let h: AppHandle;
  test.beforeAll(async () => {
    restoreFixture();
    // The app's own default: every surface may write (to this throwaway vault), and no READ-ONLY marker shows.
    h = await launchApp({ prepare: demoVault, size: SIZE, env: { AOS_APP_WRITE: undefined } });
    await theme(h, "light");
  });
  test.afterAll(async () => { await h?.close(); });

  // Each tab as it first draws, after its reads settle.
  for (const tab of ["pulse", "todo", "proposals", "routines", "skills", "settings"]) {
    test(tab, async () => {
      await openTab(h.win, tab);
      await h.win.waitForTimeout(1500);
      await shot(h.win, tab);
    });
  }

  test("agents, the Chief of Staff's chat with the team gates waiting in it", async () => {
    // One agent of yours in AGENTS (its file, listed by the vault's own `aos agents sync`), and a short exchange in the
    // Chief of Staff's chat as the runtime writes one (spec 2026-11-29-agents-chat §4.1): its turn, its Claude Code
    // session (state.json) and its run log (runs.jsonl) in the control folder outside the vault, so every line on the
    // page is true. The fixture's teams' two pending gates are drawn after it. The tab's id stays agent-teams.
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    const jsonl = (rows: object[]) => rows.map((r) => `${JSON.stringify({ schema: 1, ...r })}\n`).join("");
    write(path.join(FX.claude, "agents", "assistant.md"),
      "---\nname: assistant\ndescription: Keeps the reading list and drafts the weekly digest.\ntools: Read, Grep, Glob\ncolor: green\n---\n\nYou are assistant. Keep the reading list in notes/.\n");
    execFileSync("/bin/sh", [FX.v("brain/scripts/bin/aos"), "agents", "sync"], { env: appEnv({ AOS_HEADLESS: undefined }), stdio: "ignore" });
    write(FX.v("persona/agents/assistant/thread.jsonl"), jsonl([
      { id: "r_a1", ts: at(180), kind: "user", from: "user", text: "Add the tide almanac to the reading list." },
      { id: "r_a2", ts: at(179), kind: "text", from: "assistant", text: "Added: the tide almanac, first on the list." },
    ]));
    const session = "0199c0de-0000-4000-8000-00000000d3a0";
    write(FX.v("persona/agents/persona/thread.jsonl"), jsonl([
      { id: "r_s1", ts: at(42), kind: "user", from: "user", text: "What needs me today?" },
      { id: "r_s2", ts: at(42), kind: "run", from: "persona", phase: "start", run: "run_s1", host: "claude", model: "claude-sonnet-5", session, input: "r_s1" },
      { id: "r_s3", ts: at(41), kind: "text", from: "persona", text: "Two gates wait on you: the tide table parser's discuss gate on Example, and the survey sites' plan gate. The tile cache is with the builder, and the offline sync is blocked on a guard for an empty cache." },
      { id: "r_s4", ts: at(41), kind: "run", from: "persona", phase: "end", run: "run_s1", host: "claude", model: "claude-sonnet-5", session, usd: 0.04, status: "ok", error: null, ms: 38_000 },
    ]));
    const ctl = path.join(FX.claude, "agenticos-agents", "persona");
    write(path.join(ctl, "state.json"), `${JSON.stringify({ schema: 1, sessions: { direct: { host: "claude", id: session } }, queue: [], held: null }, null, 2)}\n`);
    write(path.join(ctl, "runs.jsonl"), jsonl([{ ts: at(41), run: "run_s1", host: "claude", model: "claude-sonnet-5", session, usd: 0.04, status: "ok", ms: 38_000 }]));
    // One group chat, as `aos agent group new` makes it (the Chief of Staff leads it), so GROUPS lists a real row.
    execFileSync("/bin/sh", [FX.v("brain/scripts/bin/aos"), "agent", "group", "new", "crew", "--name", "The crew", "--members", "assistant"], { env: appEnv({ AOS_HEADLESS: undefined }), stdio: "ignore" });
    await openTab(h.win, "agent-teams");
    await content(h.win).locator(".aos-ag-hero").click();
    await expect(content(h.win).locator(".aos-ag-list .aos-ag-row[data-key='assistant'] .aos-ag-name")).toHaveText("assistant");
    await expect(content(h.win).locator(".aos-ag-list .aos-ag-row[data-key='group:crew']")).toHaveCount(1);
    await expect(content(h.win).locator(".aos-ag-main .aos-ag-gate")).toHaveCount(2);
    await expect(content(h.win).locator(".aos-ag-panel .aos-ag-convo")).toHaveText(/^Its conversation is a Claude Code session/);
    await h.win.waitForTimeout(1500);
    await shot(h.win, "agents");
  });

  test("spaces, on a workspace with a thread to pick up, a history and linked work", async () => {
    // Selected by name, not left to the list's first row: the picture does not move with the fixture's sort order.
    await openTab(h.win, "spaces");
    await content(h.win).locator('.aos-spc-row[data-workspace="harbor-map"]').click();
    await expect(content(h.win).locator(".aos-spc-h1")).toHaveText("harbor-map");
    await expect(content(h.win).locator(".aos-spc-history .aos-spc-hrow").first()).toBeVisible();
    await h.win.waitForTimeout(800);
    await shot(h.win, "spaces");
  });

  test("notifications, with the morning edition open", async () => {
    await openTab(h.win, "notifications");
    // In the Unread view an opened item leaves the list (it is read now): open it from All.
    await content(h.win).getByText("All", { exact: true }).click();
    await content(h.win).locator(".aos-nt-row", { hasText: "The Morning Edition" }).click();
    await h.win.waitForTimeout(800);
    await shot(h.win, "notifications");
  });

  test("brain, reviewing a session's memories", async () => {
    // Review, By session, on the Claude Code session's batch (its key is the session id), with M pressed on the card the
    // hub flags: the near-duplicate beside the kept memory it looks like.
    const { sessions, duplicate: [dup] } = expected().brain;
    await openTab(h.win, "memory");
    await content(h.win).locator('.aos-brain-modes [role="tab"][data-mode="review"]').click();
    await content(h.win).locator('.aos-brain-rv-queues button.aos-brain-chip[data-queue="session"]').click();
    const batch = content(h.win).locator(`.aos-brain-rv-left button.aos-brain-rv-batch[data-key="${sessions.claude}"]`);
    await batch.click();
    await expect(batch).toHaveAttribute("aria-selected", "true");
    const card = content(h.win).locator(`.aos-brain-rv-main article.aos-brain-rv-card[data-path="${dup}"]`);
    await card.locator(".aos-brain-rv-sum").click();
    await expect(card).toBeFocused();
    await h.win.keyboard.press("m");
    await expect(card.locator(".aos-brain-rv-compare")).toBeVisible();
    await h.win.waitForTimeout(800);
    await shot(h.win, "brain");
  });

  // Brain's other modes, each as it first draws (spec 2026-10-11-brain-hub D17-D20): the fixture's full BRAIN.md, its
  // looks-shipped projects and recall-wake; its three communities, the largest selected; its hygiene and usage log.
  for (const [mode, name] of [["bootstrap", "brain-bootstrap"], ["health", "brain-health"]] as const) {
    test(name, async () => {
      await openTab(h.win, "memory");
      await content(h.win).locator(`.aos-brain-modes [role="tab"][data-mode="${mode}"]`).click();
      await h.win.waitForTimeout(1200);
      await shot(h.win, name);
    });
  }

  test("brain-map, on its largest community", async () => {
    await openTab(h.win, "memory");
    await content(h.win).locator('.aos-brain-modes [role="tab"][data-mode="map"]').click();
    await content(h.win).locator("button.aos-brain-bubble[data-community]").first().click();
    await h.win.waitForTimeout(1200);
    await shot(h.win, "brain-map");
  });

  test("files, a workspace in Icons with a note previewed", async () => {
    await openTab(h.win, "files");
    const C = content(h.win);
    for (const p of ["workspaces", "workspaces/harbor-map"]) await C.locator(`.aos-fx-view [data-path="${p}"]`).dblclick();
    await C.locator('.aos-fx-view [data-path="workspaces/harbor-map/README.md"]').click();
    await h.win.keyboard.press("Shift+Meta+P");
    await h.win.waitForTimeout(800);
    await shot(h.win, "files");
  });

  test("pulse, in the dark theme", async () => {
    await theme(h, "dark");
    await openTab(h.win, "pulse");
    await h.win.waitForTimeout(1500);
    await shot(h.win, "pulse-dark");
    await theme(h, "light");
  });
});

test.describe("the setup wizard, with no install", () => {
  let h: AppHandle;
  test.beforeAll(async () => {
    restoreFixture();
    h = await launchApp({
      ready: ".aos-setup",
      noted: false,
      size: SIZE,
      // No agenticos.json; the wizard's PATH holds stand-ins (claude logged in, codex not, uv missing) and the app a
      // stand-in payload, as in tests/e2e/setup.spec.ts.
      prepare: () => { installSetupStubs(VERSION); fs.rmSync(path.join(FX.claude, "agenticos.json"), { force: true }); },
      env: { AOS_APP_VAULT: undefined, AOS_APP_PAYLOAD: SETUP.payload, AOS_SETUP_PATH: SETUP.bin },
    });
    await theme(h, "light");
  });
  test.afterAll(async () => { await h?.close(); });

  test("check: what aos init needs, with a fix for each missing piece", async () => {
    await expect(h.win.locator('.aos-setup-check[data-check="uv"]')).toBeVisible();
    await h.win.waitForTimeout(800);
    await shot(h.win, "wizard");
  });
});
