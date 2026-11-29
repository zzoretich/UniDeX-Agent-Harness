# Code sidebar: fold, open and close folders, hide old sessions — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Code's sidebar folds groups, hides past sessions until they move again, splits Other folders per folder, and
gets Open folder… / Close folder, a one-click Resume and right-click menus.

**Architecture:** A pure state module (`codeSidebarState.ts`) holds the remembered lists in HUD settings; `groupSidebar`
takes them as options and stays pure; `CodeSidebarModel` reads and writes them; `TermList` draws; `TerminalPanel` wires
actions; one new bridge call opens the macOS folder dialog.

**Tech Stack:** TypeScript (HUD, compiled into the app), Electron main/preload, zod, node:test + tsx, Playwright e2e.

**Spec:** `docs/design/specs/2026-11-29-code-sidebar-folders-design.md` (D1–D12; cite `code-sidebar D<n>` in comments).

## Global Constraints

- No runtime, plugin, hook or config-key change; `codex-plugin/` must not change.
- Past rows: 5 per group from the last 7 days (D5); Show more still adds 10.
- Hidden key `"<host>:<id lowercased>"` (the same as `HistoryRow.key` and `convoKey`); `at` = when hidden (D6).
- Group keys are `groupKey`'s: `ws:<name>`, `vault`, `home`, `dir:<abs path>` (D11). Lists capped at 200.
- Close folder ends the folder's terminals; asks once only when a running agent is among them (D7).
- HUD: files, processes and the OS only through `hud/src/host.ts`; any new icon must pass `cd app && npm run check:compat`.
- Tour `since` for new steps: `"2.10.0"`. Every CHANGELOG Added/Changed bullet ends with a `<!-- tour: … -->` or
  `<!-- no-tour: … -->` marker.
- Tests never run bare: `npm test` (root) or `cd hud && npm test`; never `node --test` without `--require ../tools/test-env.js`.

## Review Focus

1. **Filtering with folded groups:** typing in Search shows matches inside folded groups (folded groups draw open while
   a filter is set); clearing the filter restores the folds. → Task 2 test, Task 5 e2e.
2. **Closing the folder that holds the selected terminal:** selection moves to the next terminal (or none) and the stage
   shows no dead terminal. → Task 6 e2e.
3. **Same-named folders and odd paths:** two folders named `app` read `app · <parent>`; a folder whose basename is empty
   (`/`) reads its full path. → Task 2 test.
4. **A hidden session that is resumed:** while its terminal runs it shows as an open row; after that terminal closes,
   its newer `lastAt` keeps it visible. → Task 1 and Task 2 tests.
5. **Choose folder… cancelled, or no dialog:** Cancel changes nothing and shows no notice; outside the app (no
   `code.chooseFolder`) the item is absent. → Task 4 unit, Task 6 e2e.

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `hud/src/data/codeSidebarState.ts` (+ `.test.ts`) | create | `CodeSidebarChoice`, sanitizer, pure ops (fold, hide, close, open, prune) |
| `hud/src/settingsDefaults.ts` | modify | `codeSidebar` in `AgenticOSSettings` and `DEFAULT_SETTINGS` |
| `hud/src/data/termGroups.ts` (+ test) | modify | per-folder groups, fold/closed/opened/hidden options, 5/7 defaults |
| `hud/src/data/codeSidebarModel.ts` (+ test) | modify | reads/writes the state, place from key, reopen on a live terminal |
| `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, `app/src/main/ipc/code.ts`, `app/src/main/index.ts`, `app/src/renderer/bridgeHost.ts`, `hud/src/host.ts` | modify | `code.chooseFolder()` (D9) |
| `hud/src/ui/CodeListMenu.ts` | create | the keyboard-navigable popover menu (D10) |
| `hud/src/ui/TermList.ts`, `hud/styles.css` | modify | chevron, folded summary, ⋯, Resume and Hide on past rows, Open folder button |
| `hud/src/ui/TerminalPanel.ts`, `hud/src/ui/CodeHistory.ts` | modify | action wiring, Close folder flow, Open folder menu; History Hidden + Unhide |
| `hud/src/tour/steps.json`, `CHANGELOG.md`, `SECURITY.md`, `docs/app-smoke.md`, `app/tests/e2e/COVERAGE.md` | modify | D12 |
| `app/tests/e2e/term-deck.spec.ts`, `code-chat.spec.ts`, `sandbox.spec.ts` | modify | e2e |

---

### Task 1: Sidebar state and its settings key

**Files:** Create `hud/src/data/codeSidebarState.ts`, `hud/src/data/codeSidebarState.test.ts`. Modify
`hud/src/settingsDefaults.ts` (interface at :66, defaults at :105).

**Interfaces — Produces:**
```ts
export interface HiddenSession { key: string; at: string }
export interface CodeSidebarChoice { folded: string[]; closed: string[]; opened: string[]; hidden: HiddenSession[] }
export const SIDEBAR_LIST_MAX = 200; export const PAST_WINDOW_DAYS = 7; export const PAST_PER_GROUP = 5;
export const EMPTY_SIDEBAR: CodeSidebarChoice;
export function sanitizeCodeSidebar(raw: unknown): CodeSidebarChoice;
export function toggleFold(c: CodeSidebarChoice, key: string): CodeSidebarChoice;
export function unfold(c: CodeSidebarChoice, key: string): CodeSidebarChoice;
export function hideSessions(c: CodeSidebarChoice, keys: readonly string[], now: Date): CodeSidebarChoice;
export function unhideSession(c: CodeSidebarChoice, key: string): CodeSidebarChoice;
export function closeFolderKey(c: CodeSidebarChoice, key: string): CodeSidebarChoice; // + closed, − opened, − folded
export function openFolderKey(c: CodeSidebarChoice, key: string): CodeSidebarChoice;  // − closed, + opened
export function reopenLive(c: CodeSidebarChoice, live: ReadonlySet<string>): CodeSidebarChoice; // same object when unchanged
export function pruneHidden(c: CodeSidebarChoice, now: Date, windowDays?: number): CodeSidebarChoice; // same object when unchanged
export function isHidden(c: CodeSidebarChoice, key: string, lastAt: string | null): boolean;
```
`AgenticOSSettings.codeSidebar: CodeSidebarChoice`; `DEFAULT_SETTINGS.codeSidebar = EMPTY_SIDEBAR` (a fresh copy).

- [ ] **Step 1: Write the failing tests** in `codeSidebarState.test.ts`:
  - `sanitize keeps good entries and drops junk`: input `{ folded: ["vault", "ws:a", 3, "nope", "vault"], closed: ["dir:/x"], opened: ["dir:rel"], hidden: [{ key: "claude:abc", at: "2026-11-20T00:00:00Z" }, { key: "x", at: "bad" }] }` → `folded ["vault","ws:a"]`, `closed ["dir:/x"]`, `opened []`, one hidden entry; `sanitizeCodeSidebar(null)` deep-equals `EMPTY_SIDEBAR`; 250 folded keys → 200.
  - `hidden returns when the session moves again`: hide `claude:s1` at `2026-11-20T10:00Z`; `isHidden(..., "2026-11-20T09:00Z")` true, `(..., null)` true, `(..., "2026-11-21T00:00Z")` false.
  - `close then open`: `closeFolderKey` on a folded, opened key → in `closed` only; `openFolderKey` → in `opened`, not `closed`.
  - `reopenLive drops closed keys with a live terminal`: closed `["vault","home"]`, live `{"home"}` → closed `["vault"]`; no live keys → `toBe` the same object.
  - `pruneHidden drops entries hidden more than 7 days ago`, keeps a 6-day-old one; unchanged → same object.
- [ ] **Step 2: Run** `cd hud && npm test 2>&1 | grep -E "codeSidebarState|fail"` — expect FAIL (module missing).
- [ ] **Step 3: Implement** the module. Group-key pattern `/^(ws:[^/\0]+|vault|home|dir:\/[^\0]*)$/`; hidden key `/^(claude|codex):\S+$/`, `at` must `Date.parse`. Every op returns a new object except where marked. Add `codeSidebar` to settings.
- [ ] **Step 4: Run** `cd hud && npm test` — PASS; `npm run typecheck` (root) clean.
- [ ] **Step 5: Commit** `feat: remember folded, closed, opened and hidden in Code's sidebar`.

### Task 2: Groups per folder, with fold, close, open and hide

**Files:** Modify `hud/src/data/termGroups.ts` (:113-211), `hud/src/data/termGroups.test.ts`.

**Interfaces — Consumes:** `PAST_WINDOW_DAYS`, `PAST_PER_GROUP` (Task 1). **Produces:**
```ts
export interface SidebarOptions { /* existing */ folded?: ReadonlySet<string>; closedGroups?: ReadonlySet<string>;
  opened?: readonly Place[]; hidden?: (key: string, lastAt: string | null) => boolean }
export interface SidebarGroup { key: string; label: string; place: Place; rows: SidebarRow[]; more: number;
  folded: boolean; open: number; needs: number; opened: boolean }
```
`OTHER_KEY` / `OTHER_LABEL` go; `place` is never null.

- [ ] **Step 1: Write the failing tests** (replace the "share Other folders" test at :60, update the 14-day/perGroup tests at :52/:69 to 7/5):
  - `every place is its own group`: rows in the vault, home and `/opt/x` → keys `vault`, `home`, `dir:/opt/x`; labels `Vault`, `Home`, `x`.
  - `same-named folders say their parent`: `/a/app`, `/b/app` → `app · a`, `app · b`; a row at `/` → label `/`.
  - `a closed group is skipped unless a terminal of this app is in it`: closed `{"vault"}` with only past rows there → no `vault` group; add an open row there → group shown.
  - `opened places show empty, after active groups, by name`: opened `[dir:/z, dir:/m]` with no rows → two empty groups last, `m` before `z`, `opened: true`; not shown while a filter is set.
  - `hidden past and closed rows are left out`: `hidden` returns true for `claude:s1` → its past row and a closed row with sessionId `S1` (case) are absent; an open terminal on `s1` is still listed.
  - `folded groups report counts and draw open while filtering`: folded `{"vault"}`, two open rows there, one needs you → `folded: true, open: 2, needs: 1`; same with filter `"x"` → `folded: false`. `sidebarOrder` still lists folded groups' terminals.
- [ ] **Step 2: Run** `cd hud && npm test 2>&1 | grep -E "termGroups|fail"` — expect FAIL.
- [ ] **Step 3: Implement** in `groupSidebar`: key every place by `groupKey`; labels per the tests (disambiguate after all groups are known); skip hidden rows (`h.key` with `h.lastAt ?? h.at`; closed rows `convoKey(host, sessionId)` with `null`); drop closed groups with no live item; append empty opened groups (`newest = -1`, then label order); set `folded = !q && folded.has(key)`. Fix callers' `g.place ?? …` (TypeScript will list them).
- [ ] **Step 4: Run** `cd hud && npm test` and root `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat: one Code group per folder, with fold, close, open and hide`.

### Task 3: The sidebar model keeps the state

**Files:** Modify `hud/src/data/codeSidebarModel.ts`, `hud/src/data/codeSidebarModel.test.ts`.

**Interfaces — Consumes:** Tasks 1–2. **Produces** (methods on `CodeSidebarModel`):
```ts
state(): CodeSidebarChoice;                       // sanitize(plugin.settings.codeSidebar)
toggleFold(key: string): void; unfoldFor(s: TerminalSession): void;
hide(keys: string[]): void; unhide(key: string): void; isHiddenRow(h: HistoryRow): boolean;
closeFolder(key: string): void;                   // state only: the panel ends terminals first
openPlace(p: Place): string;                      // the group key opened
reopen(key: string): void;
closedPlaces(): Array<{ key: string; label: string; place: Place }>;
export function placeForKey(key: string, w: PlaceWorld): Place | null; // ws:<gone> → null
```
Every write: `plugin.settings.codeSidebar = next; void plugin.saveSettings(); host.changed()`.

- [ ] **Step 1: Write the failing tests:** `build passes the state` (a folded key comes back `folded`); `a live terminal reopens its closed folder` (closed `vault`, a pool terminal in the vault → after `rebuild()` the key is gone from settings and `saveSettings` was called once); `a scoped workspace shows even when closed`; `start() prunes old hidden entries`; `placeForKey` for each key form.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement**: `build()` passes `folded`, `closedGroups` (minus `scope.key` while scoped), `opened` (via `placeForKey`, unresolvable keys skipped), `hidden: (k, at) => isHidden(state, k, at)`; `rebuild()` applies `reopenLive` with every pool terminal's `groupKey`; `start()` applies `pruneHidden(state, new Date())`.
- [ ] **Step 4: Run** `cd hud && npm test` — PASS. **Step 5: Commit** `feat: Code's sidebar model reads and writes its folders and hidden sessions`.

### Task 4: `code.chooseFolder()` (D9)

**Files:** Modify `app/src/shared/ipc.ts` (CH :106-112, `AosBridge.code` :697-711), `app/src/preload/index.ts` (:122-128),
`app/src/main/ipc/code.ts`, `app/src/main/index.ts` (:752), `app/src/renderer/bridgeHost.ts` (:270-277),
`hud/src/host.ts` (`HostCode` :263-281), `app/tests/e2e/sandbox.spec.ts` (:64), `SECURITY.md`; test in `app/tests/unit/`
beside the existing code-ipc tests (create `code-choose-folder.test.ts` if none).

**Interfaces — Produces:** `CH.codeChooseFolder = "code:choose-folder"`; `AosBridge.code.chooseFolder(): Promise<Result<{ path: string | null }>>`;
`registerCodeIpc(trust, code, git, images, chooseFolder: () => Promise<string | null>)`, schema `NoArgs`;
`HostCode.chooseFolder?(): Promise<HostResult<{ path: string | null }>>`.

- [ ] **Step 1: Write the failing unit test:** the handler answers `{ ok: true, data: { path: "/tmp/x" } }` from a stub, `{ ok: true, data: { path: null } }` on Cancel, and refuses any argument (`{ p: "/" }`) through `NoArgs`.
- [ ] **Step 2: Run** `cd app && npm run test:unit` — FAIL. **Step 3: Implement**; main's function: `dialog.showOpenDialog(win ?? undefined, { title: "Open a folder in Code", buttonLabel: "Open", defaultPath: os.homedir(), properties: ["openDirectory"] })` → `canceled ? null : filePaths[0] ?? null`. `sandbox.spec.ts:64` expects `["chooseFolder", "follow", "git", "saveImage", "unfollow", "view"]`. One SECURITY.md line: the page can ask main to show a folder dialog and learns only the path the user picked.
- [ ] **Step 4: Run** `cd app && npm run typecheck && npm run test:unit` — PASS. **Step 5: Commit** `feat: a folder dialog the Code sidebar can open`.

### Task 5: The list draws folds, menus, Resume and Hide

**Files:** Create `hud/src/ui/CodeListMenu.ts`. Modify `hud/src/ui/TermList.ts`, `hud/styles.css` (the `.aos-tl-*` block).

**Interfaces — Produces:**
```ts
export interface ListMenuItem { id: string; label: string; disabled?: boolean; title?: string; run(): void }
export class CodeListMenu { open(at: HTMLElement | { x: number; y: number }, items: Array<ListMenuItem | "sep" | { header: string }>): void; close(): void; get isOpen(): boolean }
```
`.aos-lm` (`role="menu"`), items `.aos-lm-item[data-item=<id>]` (`role="menuitem"`); ↑ ↓ Home End move, Enter/Space run,
Esc closes and returns focus, a click outside closes; placed with `popoverFit.keepInside`.
`TermListActions` gains `toggleFold(key)`, `hide(keys: string[])`, `resumePast(h: HistoryRow)`, `resumeClosed(r: TermRow)`,
`closeFolder(g: SidebarGroup)`, `copyPath(g: SidebarGroup)`, `openFolderMenu(anchor: HTMLElement)`.
DOM: header `.aos-tl-group` gets `aria-expanded`; its fold control `.aos-tl-fold` (chevron + label); folded summary
`.aos-tl-folded` ("2 open", needs dot `.aos-tl-needsdot`); hover `.aos-tl-menu` (⋯) on groups and rows; past and closed
rows get `.aos-tl-resume` (History's on/off/none rule) and `.aos-tl-hide` (×, "Hide"). `GROUP_ICONS` adds
`vault: book-open`, `home: house` (`other: folder-open` stays). Right-click and Shift-F10 / ContextMenu open the same
menu items as ⋯ (D10's lists).

- [ ] **Step 1:** Implement `CodeListMenu` and the TermList changes (UI is proven by Task 6's e2e; keep logic in Tasks 1–3).
- [ ] **Step 2: Run** root `npm run typecheck && npm run lint` and `cd app && npm run check:compat` — clean.
- [ ] **Step 3: Commit** `feat: fold, Resume, Hide and right-click menus in Code's list`.

### Task 6: Wire the panel, History, tour, docs and e2e

**Files:** Modify `hud/src/ui/TerminalPanel.ts` (:185-201 actions, :417 `activate`, :551 `closeSession`),
`hud/src/ui/CodeHistory.ts` (`CodeHistoryHost`, `drawRow` :125), `hud/src/tour/steps.json`, `CHANGELOG.md`,
`docs/app-smoke.md` (Code §335, line 343), `app/tests/e2e/COVERAGE.md` (TM6, TM16; new TM28–TM31),
`app/tests/e2e/term-deck.spec.ts`, `app/tests/e2e/code-chat.spec.ts` (:1486-1488).

**Interfaces — Consumes:** Tasks 3–5. `CodeHistoryHost` gains `hidden?(r: HistoryRow): boolean; unhide?(r: HistoryRow): void`
(History draws `.aos-ch-hidden` "Hidden" and `.aos-ch-unhide`). Close folder: the group's open rows; any running agent →
`ConfirmModal("Close <label>?", "It ends <n> terminal(s), <agents> still running.", "Close", …)`; then remove each from
the pool and `model.closeFolder(key)`. `activate(id)` and the pool's `session-select` handler call `model.unfoldFor(s)`
(a launch selects its terminal through the pool, not `activate`). Open folder menu: **Choose folder…**
(only when `hudHost().code?.chooseFolder`; Cancel does nothing; a pick inside the vault or a workspace opens that group
and a `Notice` names it), workspaces not listed, `{ header: "Closed folders" }` with each closed folder.
Tour: reword `code.list` (no Other folders; fold, hide, right-click); add `code.folders` after it, anchor
`[data-tour="code-folders"]` on the Open folder button, `since: "2.10.0"`.

- [ ] **Step 1: Write the failing e2e** in `term-deck.spec.ts`: `a group folds and stays folded after a reload`;
  `a past session hides, stays hidden, and Unhide in History brings it back`; `Close folder with a running shell and agent asks once, ends both, and the selection moves`;
  `Open folder… with the dialog stubbed in main opens a folder group whose + starts there; Cancel changes nothing`
  (stub: `app().app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, dir)`);
  `the row and group menus work by keyboard (Shift-F10, arrows, Enter, Esc)`; `search shows rows inside a folded group`.
  Update `code-chat.spec.ts:1486-1488` to the `vault` group (`Vault`, its + "New terminal in Vault").
- [ ] **Step 2: Run** `cd app && npx playwright test term-deck code-chat` — FAIL. **Step 3: Implement** the wiring, History,
  tour and docs; CHANGELOG `[Unreleased]` **Added** (fold, hide, Open/Close folder, Resume on the row, right-click;
  `<!-- tour: code.list, code.folders -->`) and **Changed** (Other folders split; 5 past sessions from 7 days;
  `<!-- tour: code.list -->`).
- [ ] **Step 4: Run** `cd app && npm run typecheck && npm run test:unit && npm run check:compat && npm run test:e2e`,
  root `npm test`, `npm run lint && npm run lint:sh && npm run typecheck`, `node tools/changelog.js check current` — all PASS.
- [ ] **Step 5: Commit** `feat: Open folder and Close folder in Code; Unhide in History`.
