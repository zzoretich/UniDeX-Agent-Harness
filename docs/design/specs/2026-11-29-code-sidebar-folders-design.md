# UniDeX: fold, open and close folders, and hide old sessions, in Code's sidebar — design

**Date:** 2026-11-29
**Status:** approved 2026-11-29 (builder check done 2026-11-29), on `feat/code-sidebar-folders`. *(user)* rows are the
user's answers in the brainstorm; the rest are technical calls, and *(builder check)* marks the parts settled after the
builder check. Code comments cite `code-sidebar D<n>`.
**Base:** `main` at `1ad03d90` (2.9.1 + #226). The HUD and the app (one new bridge call). No runtime, plugin or hook
change, so `codex-plugin/` does not change.

---

## 1. Problem

1. **The list is too long to manage** *(user)*. On a real vault, 21 of the 22 past sessions from the last 14 days fall
   into one **Other folders** group (13 in the vault, 5 in one Documents folder, the rest in `~/.claude` and home), so
   the live terminals sit under ten past rows and a Show more.
2. **Nothing in the list can be put away.** Only an open terminal has a × (`TermList.ts:136`). A past or closed row stays
   until it is 14 days old (`termGroups.ts:161`); a group shows whenever anything ran there; nothing folds.
3. **Other folders is one bucket** (`termGroups.ts:170-177`): the vault, home and every other folder share it, so any
   per-folder action would hit all of them.
4. **Getting back into a past session takes two clicks**: the row opens read-only, then Resume (`CodeStage.ts:118`).

## 2. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | *(user)* **Fold and hide in place, plus explicit Open folder and Close folder** (brainstorm approaches A + C). | B: live terminals on top, one flat Recent list below (loses a folder's live and past work in one place). |
| D2 | *(user)* **Old sessions hide; nothing is deleted.** Hiding is a filter in the app; nothing under the hosts' own folders changes, and History still lists every session. | Deleting transcripts: host data outside the vault, a new write surface, and History, Resume and recall would lose them. |
| D3 | **Fold:** clicking a group's header (a chevron leads it) folds or unfolds it; remembered per group. A folded header still says `n open` and shows the needs-you dot. Selecting, starting or stepping to (⇧⌘] / ⇧⌘[) a terminal in a folded group unfolds it: the selected row is never hidden. | Folding groups with nothing running by default: hides what the user did not choose to hide. |
| D4 | **Other folders splits** into one group per folder: **Vault** (`book-open`), **Home** (`house`), and each other folder (`folder-open`, its name; hover shows the `~`-shortened path; two folders with one name add their parent's name). `groupKey` (`termGroups.ts:82`) already gives `vault`, `home` and `dir:<path>`; `groupSidebar` stops mapping them to `OTHER_KEY`. | Keeping one bucket: Fold and Close would act on every folder at once. |
| D5 | *(user: "old sessions should just hide")* **Fewer past rows by default:** 5 per group (was 10) from the last 7 days (was 14). Show more still adds 10. | A Settings control now: a later change if the defaults are wrong. |
| D6 | **Hide a past session:** past and closed rows get a hover **×** ("Hide"); a group's menu has **Hide past sessions here**. Stored as `{ key: "<host>:<id>", at: <when it was hidden> }`. A hidden session **comes back by itself when it moves again** (its `lastAt` is later than `at`), and History marks hidden rows with **Unhide**. A hidden session a terminal of this app opens is unhidden. *(builder check)* `at` is the hide time, not the row's `lastAt`, so a closed-here row (no `lastAt`; always a session id, `closedRecord.ts` keeps no other) stays hidden when the index later lists it. Entries hidden longer ago than the window are dropped when settings load: by then the session is outside the window unless it moved, which brings it back anyway. | Hidden forever: a session resumed in another terminal app would stay invisible. A Hidden section in the sidebar: History is the archive. |
| D7 | **Close folder** (group menu): the group leaves the sidebar; its sessions stay in History. *(builder check)* **Closing ends the folder's terminals:** with terminals there, the item reads **Close folder and its n terminals…**; when any of them is a running agent it asks once (as × does, `TerminalPanel.ts:551`), and shells and ended terminals close without asking, as × closes them. Since nothing keeps running, `closed` is plain group keys. A closed folder comes back when it is reopened (Open folder ▸ Closed folders) or a launch starts a terminal there (+, ⌘T, Resume, Spaces' Resume in Code: the launch removes the key; an empty Code tab's own shell, which has no recorded place, does not). The list never hides a running terminal: a closed group with one shows that terminal only, while its key stays closed. Spaces opening Code scoped to a closed workspace shows it while scoped without reopening it. Workspaces and Scratch can be closed too; Spaces does not change. | Closing only the past rows while terminals run unseen. Disabling Close while anything runs. |
| D8 | **Open folder…:** a `folder-plus` button in the sidebar head opens a menu: **Choose folder…** (the macOS folder picker), the workspaces not in the list now, and **Closed folders** with Reopen. An opened folder stays in the list with nothing in it ("No terminal here yet: + starts one."); its + starts in that folder (a PTY already accepts any existing folder, `pty.ts:149`, as History's Resume uses). *(builder check)* A picked folder inside the vault or a workspace opens the group it belongs to (`placeOf`, `terminalLaunch.ts:201`: Vault, or that workspace), where its sessions already land, and a notice says which; only a folder outside both gets a group of its own. So `opened` holds `groupKey`s (`ws:<name>`, `vault`, `home`, `dir:<path>`), from which each place is rebuilt. Order: newest activity first, opened folders with no activity last, by name. | Workspaces only (most folders in the problem are not workspaces). Typing a path. |
| D9 | **One new bridge call, `code.chooseFolder()`:** main shows the folder dialog on the app window and returns the absolute path, or null on Cancel. It takes no arguments (no default path from the page) and reads nothing. Channel in `shared/ipc.ts`, preload function, handler in `ipc/code.ts` through `trust`, an empty zod schema; `sandbox.spec.ts:64` pins `aos.code`; `SECURITY.md` gets one line (the page learns a path the user picked; nothing new can start there). | Reusing the wizard's `setup` choose-folder (its own channel and vault wording). |
| D10 | **Row actions and right-click.** A past row shows a one-click **Resume** on hover (History's rule: disabled with its reason while the host is signed out, absent while it is off, `sessionHistory.ts` `resumeFor`); clicking the row still opens it read-only. Right-click, a group's hover **⋯** and Shift-F10 / the Menu key open a menu. Open row: Open, Close. Past row: Open read-only, Resume, Hide. Group: New terminal here, Fold/Unfold, Hide past sessions here, Open in Spaces (workspaces), Copy path, Close folder. A new `CodeListMenu` built on `popoverFit` (`role="menu"`, arrow keys, Esc). | An Obsidian `Menu` in obsidian-compat: a new compat surface for one list. |
| D11 | **State lives in HUD settings**, per Mac: `codeSidebar: { folded: string[]; closed: string[]; opened: string[]; hidden: { key: string; at: string }[] }` in `AgenticOSSettings`, saved in the app's data folder (`fs.ts:263`), cleaned on load like `computerPane` (bad entries dropped, lists capped at 200). Group keys are `groupKey`'s. | A vault file written through an `aos` verb, as Spaces' hidden folders are: a runtime verb and both plugins for state that is per-Mac UI. |
| D12 | **Tour and docs:** `code.list` reworded (no Other folders; fold, hide, right-click); a new step `code.folders` on the Open folder button, `since` the next version; a What's new entry at release. `docs/app-smoke.md` items and `COVERAGE.md` rows. | — |

## 3. What already exists (verified at 1ad03d90)

- **Grouping:** `groupSidebar` (`termGroups.ts:158`) builds groups from open terminals, closed-here rows and History rows
  (window `windowDays ?? 14`, `perGroup ?? 10`, :160-161); non-workspace places map to `OTHER_KEY` (:120, :170-177);
  `sidebarOrder` (:209) gives ⇧⌘] / ⇧⌘[ their order. `CodeSidebarModel.build` (`codeSidebarModel.ts:97`) applies the
  Spaces scope; `rememberClosed` (:136) feeds `closedConvs`.
- **List:** `TermList` (`TermList.ts`): `GROUP_ICONS` (:36), group header with Open workspace and + (:78-98), open row
  × (:136), past and closed rows (:143-170), footer counts, Clear ended, All history (:187-205). Wired in
  `TerminalPanel.ts:185-201`; `closeSession` (:551) confirms before closing a running agent; `startIn` (:560).
- **History:** `CodeHistory.ts` rows with Resume (:125-140); `HistoryRow.resume` from `resumeFor` (`sessionHistory.ts`).
- **Settings:** `AgenticOSSettings` (`settingsDefaults.ts:66`), `DEAD_SETTINGS_KEYS` (:103), the Files favorites list
  precedent (:53). Saved to `<userData>/plugins/<id>.json` (`app/src/main/services/fs.ts:263`).
- **Folder dialog:** only the wizard's (`app/src/main/index.ts:723`). **Popovers:** `popoverFit.ts`, `HostModelMenu.ts`.
  **Bridge pin:** `sandbox.spec.ts:64` (`code`: follow, git, saveImage, unfollow, view).
- **Precedent for hide/unhide:** Spaces' outside folders (`SpacesTab.ts:940-960`, `workspaces-hidden.json`).
- **Tests on the list:** e2e `term-deck.spec.ts`, `code-chat.spec.ts` (3 "Other folders" asserts), `history-mcp.spec.ts`,
  `variants.spec.ts`; unit `termGroups.test.ts`, `codeSidebarModel.test.ts`.

## 4. Design

- **Data (`termGroups.ts`):** `SidebarOptions` gains `folded`, `closed`, `opened` (group keys / places) and `hidden`
  (D6). `groupSidebar` keys every place by `groupKey` (D4), skips closed groups unless a terminal of this app runs there
  (D7), adds empty groups for opened folders (D8), drops hidden past rows unless
  they moved (D6), and marks each group `folded` with its `open` and `needs` counts. A folded group's terminals still
  count in `sidebarOrder`; stepping to one unfolds it (D3). Defaults 5 / 7 days (D5).
- **Model (`codeSidebarModel.ts`):** reads and writes `settings.codeSidebar`; methods `fold`, `hide`, `unhide`,
  `closeFolder`, `openFolder`, `reopen`; a terminal launched in a closed place removes it from `closed` (D7).
- **UI:** `TermList` draws the chevron, the folded summary, the hover ⋯, past rows' Resume and Hide; `CodeListMenu`
  (D10); the head's Open folder button and its menu (D8). `CodeHistory` shows Hidden and Unhide (D6).
- **App:** D9's channel; `hud/src/host.ts` gains `code.chooseFolder?()` (absent outside the app: Choose folder… is not
  offered there).
- **Tests:** unit for the split, fold, close/reopen, opened groups, hide that returns on new activity, pruning and the
  settings sanitizer; an app unit for the handler (Cancel → null); e2e in `term-deck.spec.ts`: fold survives a reload,
  hide then Unhide from History, Close folder with a running terminal asks, Open folder with the dialog stubbed in main,
  right-click menus by keyboard; `code-chat.spec.ts`'s Other folders asserts updated; `variants.spec.ts` (Codex-only)
  renders the list; `sandbox.spec.ts:64`; `tour.spec.ts` resolves `code.folders`.
- **One PR**, released when asked (the next minor). CHANGELOG **Added** (fold, hide, Open/Close folder, right-click,
  `<!-- tour: code.list, code.folders -->`) and **Changed** (Other folders split; 5 rows from 7 days).

## 5. Host parity

1. **Entry:** the Code tab, the same on both hosts; no command or skill. 2. **Hooks:** none.
3. **Model calls:** none. 4. **Session data:** past rows come from the scan's session index and digests as today
   (`sessionHistory.ts`), both hosts' sessions; never a transcript. 5. **MCP:** none.
6. **Degradation:** a past row's Resume follows `resumeFor` per host (disabled with its reason while signed out, absent
   while the host is off); fold, hide and Open/Close folder need no host. Outside the app there is no folder dialog, so
   Choose folder… is not offered. 7. **Docs:** README's Code paragraph, `docs/app-smoke.md` items per host, COVERAGE rows.

| Mode | How the user invokes it | What runs | What they see if it can't |
|---|---|---|---|
| Claude Code only | Code sidebar: header click, ×, ⋯ / right-click, Open folder… | the HUD's list and settings; Resume types `claude --resume <id>` in a new terminal | Codex rows: no Resume (Codex off); fold, hide, close still work |
| Codex only (plugin · direct) | the same | the same; Resume types `codex resume -C <folder> <id>` (`variants.spec.ts`) | Claude rows: no Resume (Claude off) |
| Both | the same | each row resumes on its own host | a signed-out host's rows: Resume disabled with its reason |

## 6. Out of scope

Deleting or archiving transcripts; syncing with Spaces' hidden outside folders; reordering groups by drag; renaming or
pinning single sessions; a Settings control for the 5 / 7-day defaults.
