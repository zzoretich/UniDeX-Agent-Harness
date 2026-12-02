# Security

## Reporting a vulnerability

Please do not put the details of a vulnerability in a public issue. Open an issue titled "Security contact", with no
details, and the maintainer will reply with a private way to send the report.

AgenticOS runs on your own Mac, with your own permissions: the runtime and its hooks run as you, the AgenticOS
Workbench app reads and writes your vault, and the agents it starts (Claude Code, Codex) act as you within their own
permission settings. What follows is how the app keeps what it displays from becoming what it runs.

## Superpowers integration

The setup wizard can install the official third-party Superpowers plugin into selected Claude Code and Codex host profiles. It is a separate host plugin fetched from the host marketplace; UniDeX does not bundle its code, run it in background duties, or uninstall it. The Settings surface can run only the fixed `aos superpowers install` follow-up after the user enables the preference. The optional upstream visual companion can load a remote logo if a user later activates it; UniDeX does not activate that feature or send integration telemetry.

## The app: how it is built to be safe

The Workbench shows text it did not write: notes, proposals, notifications whose stories come from the web, and agents'
output. The design treats the page that shows them as untrusted (design D7,
`docs/design/specs/2026-10-05-workbench-app-design.md`; plan `docs/design/plans/2026-10-05-sandbox-renderer.md`).

- **Nothing in the page can run code it was handed.** The page loads only the app's own files from `app://hud`, under a
  Content Security Policy that allows only those scripts (`script-src 'self'`, no inline script, no `eval`). Markdown is
  rendered with raw HTML off and sanitized by DOMPurify. Its two typefaces (Inter and JetBrains Mono, OFL) are copied
  into the app at build time from pinned packages, so the page fetches no fonts (`font-src 'self'`).
- **The page has no access to your Mac.** It runs in Chromium's sandbox with context isolation and no Node. Its only way
  out is `window.aos`, a short list of named functions (`app/src/preload/index.ts`). Main answers only the main window's
  own page, checks every argument against a schema, and answers each call with a result rather than an error.
- **Main decides every call** (`app/src/main/policy/`):
  - *Reads:* the vault, `~/.agents`, `~/Library/LaunchAgents`, `/etc/shells`, the app's own data, and of the Claude
    Code and Codex folders that `agenticos.json` and the environment name only what the Workbench shows:
    `agenticos.json`, skills, agents, commands and prompts. The session folders may be listed, to find out whether a
    transcript exists, but no transcript is read. Never a credential file (`auth.json`, `.credentials.json`, `.env`,
    keys), wherever it is, and never a backup of a host's config or the runtime's keys
    (`~/.local/share/unidex/backups/` and `…/keys/`, and `brain/_index/backups/` in the vault). Each of these denies is
    checked case-folded and in one Unicode form (APFS's own comparison), on the path as asked and as the disk resolves
    it at that moment, and a denied folder also by its identity (device and inode), so no link, in whatever case or
    under whatever other name for the folder it names its target, and no folder made after launch gets past it.
    Whether a program exists may be asked by its well-known name (`node`, `claude`, a shell) anywhere, for the pickers
    that look for them.
  - *Writes:* only what a Workbench surface writes (`app/src/shared/surfaces.ts`): To-Do writes `TODO.md`, Capture writes
    memories, and so on. Files and the note editor write anywhere in the vault except the runtime's folders
    (`brain/_index`, `brain/scripts`), dependency folders and every dot-path, so no page can plant a host's project
    configuration (`.claude/settings.json` hooks, `.mcp.json`, `.codex/`, `.git/hooks`). Paths are compared the way the
    disk compares them (any case, any Unicode form) and checked both as written and where the disk resolves them, so no
    spelling, no link and no other name for the vault's folder reaches those folders. The page cannot create links or
    change a file's permissions, and nothing it writes or copies becomes executable: a new file never is, and a file
    that was there keeps its own mode (a script of yours stays as you set it). A file with other names on disk (a hard
    link, which no path check can follow to its other names) is never changed or removed by the page; renaming or
    moving it changes no contents and stays allowed. A move to the Trash is checked and done with no other change of
    the page's in between. Spaces and Brain write no file themselves; their verbs write as their rows under *What the
    design accepts* say.
  - *Processes:* only the runtime's own commands, each with an argument rule (a background refresh, or a command of a
    surface that is on), never through a shell. The program is a bare name main finds on its own `PATH`, or an
    executable outside the vault and the app's data (under any name for those folders), which the page cannot create.
    The child's environment is main's, plus a few named variables with fixed or trusted values: never `NODE_OPTIONS`,
    `PATH` or `DYLD_*`, and a Claude or Codex folder only when it is one main trusts.
  - *Terminals:* a shell listed in `/etc/shells` (or your `$SHELL`), with no arguments. Main starts it with its own
    environment, `PATH` replaced by your login shell's (asked once, as the setup wizard does), and without the markers a
    Claude Code or Codex session that launched the app leaves in it (`CLAUDECODE`, every `CLAUDE_CODE_*` and
    `CLAUDE_AGENT_SDK_*`, `CLAUDE_PID`, `CLAUDE_EFFORT`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`,
    `CODEX_THREAD_ID`, `CODEX_SESSION_ID`; code-chat R64). A `CLAUDE_CODE_*` setting given to the app's environment with
    `launchctl setenv` (or a launchd plist) goes with them (code-chat R74): set it in Claude Code's settings (`env`) or
    a shell startup file instead, which still reach the agent. The page still cannot set `PATH`. While the `computer`
    surface is on, the Code tab starts an agent as the terminal's own process instead (agent-computer D18; *The Computer
    pane* below): the binary the runtime resolves on that `PATH`, whose install form main checks, with only the words
    `launchArgs` emits after it (`policy/agent-launch.ts`), in a folder a shell could start in, and with the environment
    your `$SHELL` gives a typed command (main runs it as a login, interactive shell for each launch and reads its
    exports, so your profile and rc files' variables reach the agent as they did a typed line; the shell starts without
    those markers, and `CLAUDECODE` still goes). With the surface off main checks nothing and the page types the line
    into a shell, as before the computer; when main cannot vouch for the binary, or the shell gives no environment (a
    startup file that exits, hangs or execs something else), it says why and the page does the same. Spaces and Code
    ▸ History type a Resume line only with a lowercase UUID from the scan (History's also the one in its transcript's
    file name) and, for Codex, `-C <folder>`, the folder the scan recorded, quoted; a line whose model, id or folder
    starts with `-` or holds a control character (C0 or DEL, such as ^U, which would act on the shell's line) is
    refused, not typed. A Clone line is typed only for a URL matching the GitHub rule (a
    `https://github.com/<owner>/<repo>` URL or GitHub's SSH form of it, quoted).
  - *Code's Diff (code-chat C8):* read-only git in a vault workspace or the code folder linked to one, chosen in main from
    the terminal's own starting folder (`code:git` names a terminal, never a folder). It needs no write surface; it refuses
    the vault root, home and the hosts' config folders, and any folder that is neither a workspace nor a linked one.
  - *Code's images (code-chat C7; the `code` surface):* The Code composer can save a pasted image (PNG, JPEG, GIF,
    WebP ≤ 10 MB, checked by content) into the app's own data folder; the page never names the path. Images are kept
    about three months, and the folder holds at most 2 GiB or 5,000 files (R59).
  - *Appearance:* the page may set the theme to `system`, `light` or `dark` and nothing else; main saves the choice in
    the app's data (`app-settings.json`), never in the vault, and hands it to macOS's `nativeTheme`.
  - *Setup (phase 5; install-import B1, B2, B13, B14):* the wizard names a fix by id; what it does is main's
    (`app/src/main/policy/setup.ts`). A missing tool is a download (`app/src/main/setup/toolchain.ts`) from the pins the
    app carries (`toolchain-manifest.json`: for Node, uv, Ollama, Claude Code and Codex, an https URL, a size and a
    SHA-256 per Mac arch, and the Developer ID team that signs it). The download goes through Electron's `net` (the
    system's proxy and certificates) into the app's data folder; it is hashed as it arrives, more bytes than pinned stop
    it, and a size or hash that differs deletes it and fails the fix. Only a matching file is unpacked (`/usr/bin/tar`,
    `/usr/bin/ditto`), into a staging folder; every executable it installs (Node's `node`; uv's `uv` and `uvx`;
    Codex's `codex`, `codex-code-mode-host` and `rg`; Claude Code's binary) is checked again with
    `codesign --verify --strict` and its team, and the Ollama app with `--deep` and Gatekeeper (`spctl -a`), before
    anything is moved into place. It goes only where each tool's own installer puts it: Node into
    `~/.local/share/unidex/node` (a version folder and a `current` link), uv into `~/.local/share/unidex/uv/<version>`
    linked from `~/.local/bin`, the Ollama app into `/Applications` (else `~/Applications`), opened hidden, and never
    over an Ollama that is there; Claude Code runs its own checked binary's `claude install`; Codex is laid out as its
    own installer lays it out (`<codex home>/packages/standalone`, linked from `~/.local/bin`). Anything already at a
    destination that is not a link into the installer's own tree (another uv, an npm codex, a half-installed release)
    is moved aside to `<name>.unidex-backup-<time>` and logged, never replaced unseen; this job deletes only its own
    staging. A release already there (Node, uv, Codex) is reused only when every executable in it passes the same
    signature and team check, before anything in it runs; otherwise it is moved aside and the checked download installed.
    An Ollama app already there is opened only after `codesign --deep`, its team, Gatekeeper and the version floor
    pass; otherwise it is left unopened and the wizard says how to repair or update it. The uv the checks validated is
    the one `aos init` installs graphify with (`AOS_UV_BIN`). A job that is stopped stops after
    the program it was running, moves nothing more and ends as stopped. Ollama's models come through its own API on
    127.0.0.1. Nothing needs Homebrew or npm, and nothing runs through a shell but the two
    logins (`claude auth login`, `codex login`), fixed commands run by `/bin/sh -c` in a terminal the wizard shows. A
    development run (never a packaged one) may read another manifest from `$AOS_TOOLCHAIN_MANIFEST`, which may name
    127.0.0.1 and no team: the end-to-end suite's stand-ins. `aos init` and `aos upgrade` are the bundled runtime's CLI,
    run with the `node` main found, never through a shell and with no stdin; `--host none` installs with no host, and a
    `--host` that would turn off a wired host is refused. Background model calls go only to a host the user enabled
    (or the one `provider` names). The
    persona answers are checked against the interview's rules, written to the app's data folder (mode 0600) and
    removed when `aos init` ends. The `CLAUDE.md` line and file, and Finish's PATH line
    (`export PATH="$HOME/.local/bin:$PATH"`, into `~/.zprofile`, `$ZDOTDIR`'s when set), are main's to compute; a file that
    exists but cannot be read is refused with the reason, never replaced, and a link (even to a file not there yet)
    stays a link, its target written; each line is appended once, only when the page asks (a Claude Code install; the PATH box ticked, after the install and before a
    vault is attached). Install runs only with no vault attached, upgrade only when the app's runtime is newer than the
    vault's, and one job runs at a time, the import scan included (a second ask while it runs gets the same answer; no
    other step starts until it ends; Stop, the page going away and quitting kill it, as they stop any job). "Bring in
    your history" (B9, B13; `setup:import-scan`, `setup:import`) runs only after this wizard's install and before a
    vault is attached: main runs the bundled CLI's `aos import --dry-run --json` (it writes nothing; stopped after 3
    minutes) and hands the report to the page, then `aos import` with the hosts (`claude`, `codex`) and kinds the page
    ticked and only those workspace proposals the scan listed (any other id is dropped); the argv is the one
    `hud/src/data/importModel.ts` builds and the `import` surface admits. An earlier install's host that
    the user's choice would drop (inspection F7: `aos init` refuses such an install, never unwiring a host) is taken
    out only on the page's ask, before the install, with the bundled CLI's `aos uninstall --host <claude|codex>`
    (`setup:unwire`), and main checks the premise itself: that host is on in `agenticos.json`, the vault that file
    names is not there (else it is an install in use, on a disk not connected or set up meanwhile, and is refused), and
    the host choice the page sends with it drops that host (a choice that keeps it is refused).
  - *The OS:* links open in the browser over https only. A document or a folder opens with its app; a file that would
    run when opened (a script, a `.terminal` or `.command` file, an app or other bundle), or a web page anywhere but the
    runtime's own proposal pages, is shown in Finder instead. A folder is never deleted for good: it goes to the
    Trash, and the runtime's folders (`brain/_index`, `brain/scripts`) are never moved, trashed or removed.
- **Packaged builds cannot be driven from outside.** The fuses turn off `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and
  `--inspect`, and the archive is integrity-checked. Chromium's remote debugging has no fuse, so a release build refuses
  to start with `--remote-debugging-*`, `--inspect*` or `--js-flags` (`app/src/main/policy/debug.ts`;
  `npm run dist:verify` checks it). Releases are signed with a Developer ID under the hardened runtime and notarized.
- **Updates come only from this repo's releases, signed like the app.** electron-updater reads `latest-mac.yml` from the
  latest GitHub release and downloads the zip it names over https, checking its sha512; Squirrel.Mac then installs it
  only if its code signature satisfies the running app's designated requirement (same Developer ID team). A dev run
  and the smoke build never update; `updates.check: false` turns updates off.

## The Computer pane

Release 1 of the agent computer (`docs/design/specs/2026-11-06-agent-computer-design.md`) is a browser in the app that a
session's agent drives through thirteen `computer_*` tools in the agenticos MCP server and the person watches, answers and
takes over in a pane on the Code page. It runs only while its `computer` surface is on
(`app/src/shared/surfaces.ts`): on by default since its live check on each host (2026-11-08), and with it off (a run whose
`AOS_APP_WRITE` leaves it out) main
starts no bridge, answers the pane's calls with a refusal and records `computer: "off"` in the vault marker, so the tools
say the pane is off; with it on but no bridge started (no peer addon, no socket path, a failed listen) the marker says
`computer: "failed"` and the tools say that instead. The marker also holds main's pid, and at quit it loses its Computer
state, so after a quit or a crash the tools say the app is not running. `computer.enabled` in Settings switches it off
inside the surface.

- **The view is its own locked-down browser** (`app/src/main/computer/browser.ts`). Each tab is a `WebContentsView` in
  the shared `persist:computer` partition (the person signs in once and it remembers, D9), with Chromium's sandbox,
  context isolation and no preload: nothing of the app's bridge reaches a page. Navigation allows only `http:` and
  `https:` (and an empty `about:blank`) for the agent's opens, redirects, a page's own navigations and new windows;
  `javascript:`, `data:`, `blob:`, `file:`, the app's own schemes and browser-internal pages are refused, and an
  external app's scheme is never opened. The view's start page is DuckDuckGo (`hud/src/data/computerStart.ts`): a new
  tab the person opens with the pane's **+** loads `https://duckduckgo.com/`, and words typed in the address bar that are
  not an address (spaces, one word with no dot, a question) are sent to DuckDuckGo as a search,
  `https://duckduckgo.com/?q=<the words>`; an address or a URL opens as typed. A tab an agent opens loads the agent's
  URL with no DuckDuckGo load first, and the agent's tool description points it at the same search. These are ordinary
  page loads in the shared partition (DuckDuckGo's cookies and settings stay there like any site's) under the same http
  and https rule; nothing in the gate changes for them. Every permission is denied unless the person allows it on an
  ask card, and the camera, the microphone and the location are denied without one (the app has no access to them on
  the Mac, so an Allow would do nothing), with a line in the activity log saying so.
  Downloads and file choosers always ask; a file chooser gives a file only to the tab that asked, still on the same page
  after the Allow and after the system dialog closes; a download's bytes go to a private folder of their own (0700) in the user's
  system temp folder and move into Downloads only after Allow, never over a file (Chromium may have the whole file
  before anyone answers); Deny deletes them, and so does the browser going or the app quitting, and a folder a crash
  left behind is swept at the next start. A page's own dialogs are off in these tabs (`alert`, `confirm`, `prompt`; `confirm()` answers false):
  a native dialog from a tab parked off-screen would sit on the desktop, where a page could also use it to look like
  the app. Main drives the views through each one's own `webContents.debugger` (the DevTools protocol in process): no
  debugging port is opened and the HUD page is never attached. Page text that reaches the model is wrapped as untrusted
  data with its origin, and a navigation a page starts on its own is noted in the computer's activity log (D21).
- **The pane's own navigation buttons are the person's.** `computer.nav` moves the selected browser's active tab back or forward in its own history, or reloads it; it takes one of three words and no address. Back and Forward ask nothing, as for the address bar, and the page they reach is held by the gate like any other; a Reload of a page a form loaded, or of a page of unknown method in a tab that held one, asks first (a history that cannot be read reloads plainly and the log says so; main raises a card, `resendown`, and sends the form again only on **Send again**; it is the person's own card: no agent can answer it and an agent's turn ending does not cancel it; it is withdrawn when its tab's page (a same-document change too) or the tab in front changes, at Take over, at Off and at its timeout), since it would send the form again.
- **The page switches one session's browser on or off.** `computer.power` turns one session's browser on or off; the key must be a terminal the app holds.
- **The page names Code sessions and hands a browser on.** `computer.describe` names a Code session for the app's own cards; the title is stripped of control and direction characters and cut at 60. `computer.move` hands one Code terminal's browser to the terminal that replaces it; both must be terminals the app holds. `<user data>/computer/browsers.json` (mode 0600) keeps each browser's power and tab addresses.
- `computer.openLink` opens a web link clicked in a session in that session's browser (session-browser S14; `hud/src/data/linkRoute.ts`): http and https only, no credentials in the address; the key must be a terminal the app holds. Outside a session nothing changes: https goes to the default browser and http opens nowhere.
- `computer.openOutside` sends the selected browser's active tab to the Mac's own browser (session-browser S24, the pane's Open in my browser): it takes no argument, so the page cannot name an address; main reads the active tab's real address from the browser (an awake one only; an asleep or off browser, or a tab with no address, answers `ENOENT`), decides for itself that it is `https:` (anything else answers `EROFS` and goes no further, so no refused address reaches the log), and only then hands it to the app's external-open path and waits for the system to take it (`openExternalAwaited`; links keep the fire-and-forget `openExternalSafe`). When the system does not take the page it answers `EIO` ("Your browser did not open the page.") and writes no line saying it opened. The tab stays open either way, and the activity-log line names no address.
- The browser also listens to a tab's console messages and to its Network protocol events for `computer_console`, and keeps a load method per history entry; it keeps no header and no body, and what it prints is scrubbed like page text. The protocol's Runtime domain is not enabled, so a page cannot tell from it that the browser is driven.
- **What `computer_console` can show an agent.** The errors, warnings, uncaught exceptions and failed requests of the tab its `tab` argument names (the active one by default) since it loaded. Console messages are kept from the main frame and from any frame in the main frame's process tree; requests are kept from the main frame and from the same-site frames the browser has read from the page (it reads them after every load and as the page changes, with no snapshot needed), so a same-site frame's request made before the browser first read that frame, and any request from a frame of another site, is dropped. Entries from frames of another site are dropped unread, since nothing scrubs values the app cannot read. What is kept is cleaned (addresses made plain and scrubbed like page text, the text wrapped as page text): the newest 200 entries, of at most 2,000 characters each, and the app takes in at most 100 messages and requests a second.
- **The pointer is the app's own drawing** (session-browser S18; `app/src/main/computer/pointer.ts`). The pointer is a native view the app draws above a tab; a page cannot read or move it, and it is in no screenshot or outline an agent gets. It belongs to the page it was drawn over: when another tab comes in front or the tab loads another page, it is hidden. Its image is drawn by a hidden window of the app's own with JavaScript off, sandboxed, in a session of its own, loading only a document the app wrote; the session's name is escaped.
- **Password values never reach the agent** (D9). A field is sensitive once it was ever `type=password` or carried a
  password or one-time-code `autocomplete`, and stays so after a Show password reveal. Snapshots print `••••••` for its
  value and drop it from every other line; screenshots are painted over its box before the image leaves main; typing
  into one is refused, and so is any key into one but Return (which asks) and the navigation keys. A frame from another
  site cannot be read through the view's debugger session, so it fails closed: its box is painted over in screenshots,
  input into it asks on every site, and typing into it is refused. To scrub values from text a tab shows later (a URL
  a form submitted, a page that echoes one), each tab remembers the sensitive values it read, by site, in the main
  process's memory for the tab's life, never on disk: up to 256 values, or 2,048 when a site's most recent one-time codes
  and passwords are all kept.
- **Only an agent the app itself started is admitted** (D18; `bridge.ts`, `admission.ts`, `app/native/peer`). The
  bridge is a Unix socket (0600, in a 0700 folder of the user's own that is not a link: in the app's data, or, when that
  path is too long for a socket, a folder of that data folder's own in the user's system temp folder) whose path main
  writes into the vault marker `brain/_index/hud-host.json`. Main knows each agent CLI's process because it spawned it: a
  Code launch's as the terminal's own process (above). When an MCP server connects, the app's own Node-API addon reads
  the peer's pid (`LOCAL_PEERPID`), its executable and argv: its script must be the vault's `mcp-server.js` and its
  parent a CLI the app registered while it runs, whose running code is the vendor's (an Apple-anchored signature with
  Anthropic's or OpenAI's team ID, checked on the process, so a file renamed over its path does not count) or an npm
  install (Node running a script inside `@anthropic-ai/claude-code` or `@openai/codex`, with Codex's npm launcher
  allowed between them and its signed binary). The answer to an admitted server lists the names of the tools this app takes, and the runtime sends no other, so an older app is never sent a tool it does not know. The first connection per CLI wins; a second, a server further down (an
  npm script, the agent's own shell commands), a CLI typed by hand into a shell and anything outside the app are refused
  with one line. A Codex Code launch starts with `--no-daemon` while Settings ▸ Computer is on and its CLI's help lists
  it (R70; the help is read with the launch's environment, and a resume line's from `codex resume --help`; main decides
  it again right before it starts the CLI and refuses a line that disagrees, R79, R81): Codex 0.167's TUI
  otherwise runs its MCP servers in a shared background server it keeps running, which the app did not start, so the
  agenticos server there would be refused like any other. The e2e suite's switches (`AOS_E2E_TRUSTED_CLI` naming its stand-in CLIs, `AOS_E2E_HOST_RULES`
  mapping its `*.test` sites to 127.0.0.1, `AOS_E2E_START_PAGE` pointing the start page and its search at a local
  fixture, so no run reaches the real DuckDuckGo) are read only by an unpackaged build (`computer/notify.ts`).
- **The gate holds every input until it may go** (D6, D17, D31, D34, D39, D43; `gate.ts`, `service.ts`, `asks.ts`). One
  session has its own browser (keyed `code:<the terminal's first process>`; it starts off and only the person turns it on) and drives it one action at a time; a call into a browser gets "busy" while the user has taken over, or while a different agent process is acting in it, its look tools still work. A Read only session can
  look but not act. Opening a page, scrolling, snapshots, screenshots and navigation keys (arrows, Page Up and Down,
  Home, End, Tab, Esc) go freely. On a site the person has not marked, any click, any other key (Space and Return
  included) and any typing asks before the input is delivered; on a marked site the agent acts freely and only the ask
  vocabulary's categories ask (submit, purchase, send, delete, merge, sign-in, download), judged by the control a click
  would actually hit (a key by the focused control, named the same way: its accessible name, markup hint and text). The
  press goes to the point the hit test judged, on a scrolled page too: the page's scroll is read before and after the
  test and again just before the press, and a scroll in between refuses the action.
  Return, or a newline in typed text, asks on every site unless the focus is a plain text area with no key listener;
  downloads, file inputs and permission prompts always ask. A tab is the agent's own only when the agent's own `computer_open` made it (a new tab with `newTab`, or the first tab of a browser that had none), or when it is a popup made from such a tab while the agent held the wheel; navigating a tab never makes it the agent's own; closing any other tab (a page a program opened, a link the person clicked, the pane's **+**, a restored tab, the start tab an agent's close of the last tab leaves) asks first (`closetab`), and Reload of a page that a form loaded, or whose way of loading is not known, asks first (`resend`; Back and Forward never ask, since on this Electron they cannot send a form again). An allowed close is bound to that tab and the page it showed, and an allowed Reload to that tab and that history entry: if the tab shows another page by then, nothing is closed or reloaded. The agent's close of the last tab leaves the browser on with one new tab at the start page, which is not the agent's own. A held call returns within 45 s of its start
  (`waiting_for_user`, then `computer_wait`, which also picks up an action the person allowed just before then); no
  answer within `computer.askTimeoutSec` is a Deny. An approved action is checked again just before it runs (the same
  session holds the wheel, the same page, tab and element, a focused one by its DOM node and frame, so a same-named
  control does not pass). "Always on <site>" is saved only once that action has been delivered, so an action refused
  then, or one that fails, saves nothing. A key or typing goes only to the tab and page whose focus the gate judged, and
  only while that element still has focus: the tab and page are checked before every key event and every chunk of
  typing, and the focus is read again before every chunk, before every event of a newline's Enter and before every key
  event except the key-up of a free navigation key (Tab, an arrow, Home, End, Page Up, Page Down, Esc), whose own
  key-down moves focus by design. Any other key-up (Space, Enter, a letter) whose key-down moved the focus is withheld and
  the key is reported as moved, and typing stops at the chunk whose input sends the page elsewhere. Every click, key
  event, chunk of typing, wheel event, hover's move and scroll into view of a target goes only while its call is still current, checked just before it
  is sent and after every read of the page on the way (an agent's opening of a page, which never asks, is also checked just before it
  loads, and before a tab is made for it; a tab it had already made when its call stopped being current stays, no longer the agent's own, and is never closed under you (an agent's address is never loaded into it, so it stays blank;
  the start tab of a closed last tab shows the app's own start page); a tab it made behind the one you are on goes again), and a call that is no longer current raises no ask: the session still holds
  the wheel, from the process the app registered for it (another process under the same key is another caller),
  and no Take over, Hand back or end of the turn has come since the call began (each starts a new generation of the
  computer, so a call that waited through a Take over and Hand back sends nothing, though the same session drives
  again). An event whose tab cannot be driven at the moment it would be sent (closed, DevTools open on it, the app still attaching to it, or its debugger detached) is dropped, not sent late. A press's release and a chord's modifier key-ups complete what was already sent: they go when only the page
  moved within its document (a mousedown handler's pushState), when a check stopped the chord on that document, and when
  a key failed to send (letting Shift go activates nothing), but only to the document that got the press and only while
  the call is current. After a cross-document commit, a Take over or a Stop they are withheld. The trade: the page may
  see a press without its release (a mousedown with no mouseup until the person's next click), and a page that tracks
  modifiers may think Shift, Control, Alt or Meta is still held until the person's next key; in exchange, a click or
  chord the person stopped never completes. "The document" is the main frame's: a release can still reach a document
  another site's frame committed after the press, or a main document in the instant before the app learns of its commit;
  a release alone activates nothing there, though a page script listening for it could act. Take over, a
  change of driver or the end of the turn cancels the asks. A
  card's title leads with its category in app-written words, so the control's name (page text, scrubbed of secrets)
  cannot hide what the action is. That name stays on the person's side (the card, the activity log): what leaves for an agent or the vault names an ask in app-written words only, its labels, the action's kind
  and the site's host. An ask the pane does not show raises a desktop notification and one Notifications item
  (`notify.js post --from computer`, level info) with that notice and the asking session's name only, never the card's
  title or detail, which can quote the page and what the agent types, and at most one such notice per session waits
  unanswered (its later asks reach the pane only until it settles); a denied or cancelled action's reply names it the
  same way, and `computer_status` lists only the calling session's own asks (another session's as a count and their
  labels). `computer.show` also says whether the pane is in view (a boolean); it only decides whether a Turn on
  request raises a notification.
- **Both hosts leave the gate to the app** (D33). Workbench sessions pre-approve the computer tools so the host never
  asks a second time: Claude Code through `--allowedTools` on a Code launch; Codex through
  `tools.<tool>.approval_mode = "approve"` for the eight tools that act in the plugin's `.mcp.json` and in the direct-mode
  registration, which a Codex 0.167 check showed lets an action tool run under `approval_policy = "never"` (a
  launch-time `-c` override cannot reach a plugin's server). A CLI started by hand may still prompt, and is not
  admitted anyway.

What the gate accepts, and why:

| Risk | Why it stays | What limits it |
|---|---|---|
| A URL the agent opens can cause an effect on its own (a GET that unsubscribes or confirms) | Opening pages is what the agent is for; asking for every page would make it useless (D39) | Only `http:` and `https:`; every open is in the agent's own tool result and the computer's activity log, shown in the Code page's pane, and the page it reaches is then held by the gate like any other |
| A secret a page shows as ordinary text (an API key on a settings page, a recovery code) reaches the agent | Only fields are known to hold secrets (D9) | Password and one-time-code fields, revealed or not, never do; the person sees what the agent sees in the pane |
| Other browser and computer-use tools act without the pane's guards | Codex's built-in tools, Claude in Chrome, Playwright and computer-use servers are the user's own (D29) | The pane's help says so; none of them is given the computer's partition, socket or tools |
| On a marked site only the ask vocabulary's labels ask | The person chose to let agents act freely there (D39, D43); a control's label is what can be read beforehand | Best effort by design: names are matched case-insensitively on the accessible name, role and form, a click is judged by the element it would actually hit, and anything inside another site's frame asks; between press and release only the call and the document are checked, not the target under the release, so a menu a mousedown opens could act on the mouseup unjudged. An unmarked site asks for every input |
| Resolving a click moves the pointer onto its target before any ask | The click is judged by the element under the pointer after hover effects, so a menu revealed on hover is judged as what it is | On an unmarked site a page's hover handlers run before the person answers; no click or key is delivered before Allow |
| The password scrub reads fields as a page leaves them | Values are read at navigation time (D9) | A page that clears, removes or replaces a field before navigating defeats that read; legacy-charset form encodings and mixed URL encodings, and a short code beside percent escapes, are not recognised; when a read of a frame known to hold a sensitive field fails, the URL's query and fragment are hidden but its path is not |
| An agent-opened URL can test guesses against remembered values | The scrub replaces any remembered value it finds in a URL, so a URL built from a guess comes back scrubbed when the guess is right | Remembered values stay in a tab's memory for its life, scoped to their site; a page cannot read them, and an agent learns at most whether a guess matched |
| The admission check reads the peer's pid and its parent's | Node has no peer-credential API; `LOCAL_PEERPID` and a parent walk are what macOS offers without audit tokens | A pid reused between the check and the read could be judged as another process; the parent must also be a CLI the app registered that is still running, and each CLI connects once |
| `bash -c` and `zsh -c` run their last command in place | A shell given one command execs it instead of forking | An agent's own `node …/mcp-server.js` run that way can become a direct child of the CLI; only first-connection-wins refuses it, once the CLI's real server has connected (it connects at start, before any tool runs) |
| A session's access is fixed when it starts | The app reads a session's access level from how it started it (D17) | A mode changed inside a running host is not seen: Shift+Tab into plan mode in Claude Code leaves the computer acting as the session started (Edit files or Edit and run commands), still behind the gate's asks; only a session started Read only is look-only. `docs/app-smoke.md` checks it by hand |
| A one-time code split into one-character boxes reaches the agent | A field is known to hold a secret only by `type=password` or a password or one-time-code `autocomplete` (D9) | Boxes that are plain text fields, each holding one digit, are not sensitive: snapshots print their values and typing into them is not refused. A box marked `autocomplete="one-time-code"` is redacted; the person sees what the agent sees in the pane |
| A compromised page could answer an ask, take over, hand back or mark a site | They are the pane's buttons, which are the person's | The page must first be compromised (above); the agent's own calls cannot answer or mark, and each answer is logged |

## The Agents chat

The Agents tab (spec `docs/design/specs/2026-11-29-agents-chat-design.md`) runs each agent's chat turns in the background
through the runtime (`aos agent`, `brain/scripts/lib/agent-run.js`), on Claude Code or Codex. Every turn runs headless
(`AOS_HEADLESS=1`), so `aos agent decide`, `set`, `new` and `attach`, like every team decision, are refused to agents: only
the user answers a card, sets a working folder, makes an agent or opens an agent's session in Code. That refusal rests on
the variable, so it holds only while the turn's commands stay in its host's hands (see *The Codex gap*).

In short: a **Claude Code agent** asks first, on a card, before a write or a command outside its folders. Its reads
(Read, Glob, Grep, WebSearch, WebFetch) and Claude Code's own read-only commands do not ask. A **Codex agent** is
sandboxed to its folders. When one asks to go outside, Codex's own automatic review decides, with no card. You keep
this on purpose.

- **Write scope: Claude Code asks; Codex's sandbox and its own review decide (D24, D12).** A Claude Code turn runs in
  `default` permission mode with an allowlist: the agent file's tools less every writing tool, `Edit` and `Write` on its
  chat folder (`persona/agents/<id>/`, less its `thread.jsonl`) and on the working folders the user set (`aos agent set`),
  the agenticos tools, and the exact rules the user kept with Always. Any other call goes to the `approve` tool, which
  posts an approval card and waits for the user; it answers only a Claude Code turn (the worker names the turn's host,
  `AOS_AGENT_HOST`) and denies anything else. Its `--disallowedTools` deny every dot-path under its chat folder and each
  working folder (`.git/**` and any `.*` file or folder, relative and through both forms of the vault's path): a Claude agent's turn
  is denied writes to dot-paths such as `.git/` inside its folders, so it should not plant a git config whose command a
  read-only `git status` there would run. The rules use Claude Code's gitignore-style patterns. Checked live on
  2026-12-02: Claude Code refused a `.git/config` in an agent's chat folder; other dot-paths and working folders were
  not tried.
  A working folder is vault-relative and refused wherever a duty's write scope is (`lib/write-areas.js`: the runtime,
  schedules, workspaces, the Chief of Staff's guarded files and every instruction area), and anywhere in `persona/teams/`
  (boards, channels, dispatch markers), `persona/agents/` (every agent's chat, its own included) or `persona/groups/`,
  and in what feeds every session though a duty may write it: `brain/_index/` (the session bootstrap and the runtime's
  caches, `agents.json`'s commands among them, which the Agents tab's ❯_ runs) and `brain/memory/`. The tab's
  working-folder picker offers only what the runtime takes, held to the runtime's own rule by a test; those three names are
  no agent's id (`aos agent new` refuses them), and no Always rule in `persona/teams/` or
  `persona/groups/` is kept for any agent, one with such a name included. Nor is one kept on what feeds every session:
  `brain/_index/`, `brain/memory/`, or a file named `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`,
  `AGENTICOS.md` or `MEMORY.md` at any depth. An agent's own `persona/<name>/` is allowed, but not the instruction
  files in it, which instruction-guard also denies a headless turn. A Codex turn runs with
  `--approve-for-me` in Codex's workspace-write sandbox, rooted at the chat folder, plus `--add-dir` per working folder.
  When the agent asks to go outside it, Codex's own automatic review decides, with no card; only a request that review
  declines ends the turn with a card that continues it in Code. Checked on Codex CLI 0.172 on macOS: the sandbox keeps a
  `.git` or `.codex` folder at the top of each writable root read-only and refuses to make one there, but a `.git`
  deeper inside a writable folder can be written; a command the agent runs is inside its sandbox either way. The Chief
  of Staff's turns get the duties' scope. Every Codex turn runs between duty-guard's snapshot and check, as a duty
  does: a working folder like `persona/<name>/` holds instruction files, and instruction-guard reads a Codex shell command only by heuristics, so an
  instruction or trust file the turn changed is put back and the run fails with a card. The check runs however the turn
  ends, and `aos agent stop` signals only the turn's host, never the worker, so the worker still runs it. The host leads
  its own process group. Once the host has closed, however the turn ended (its own end, a stop, an error), the worker
  empties that group before its check and before it lets the turn's lock go: SIGTERM, a wait of up to two seconds,
  SIGKILL, the same wait. So a command the host left running in its group, backgrounded or ignoring SIGTERM, is gone
  before the check. One still there after that gets a card saying it could not be stopped, and the check runs anyway, so
  a change it makes afterwards is not restored. `stop` sends SIGTERM to the host's group, and SIGKILL after its grace
  period (a `stop` before the host has started has no group to signal, so it sends SIGTERM to the worker, which then never
  starts the host); a worker that crashes sends SIGKILL to it on its way out. Two residuals remain. A command that leaves the
  host's process group (`setsid`, a daemonising command, or a host that runs its tools in process groups of their own)
  can outlive the turn, and nothing watches it after the check. And when the worker itself was killed and its host had
  already exited, the reaper cannot tell that host's process group from a reused id, so it does not signal the group and
  checks without waiting. Turns and duties overlap, so a later snapshot inherits the baseline of the live snapshots taken
  before it (a path one of them recorded otherwise than the disk now has is recorded as the oldest one did, the ledger
  likewise): overlapping turns and duties cannot reinstate one another's tampering, whichever check ends first. A
  snapshot names its owner (the worker or `run-duty.sh`, by pid and process start, as the one-turn lock does), and a
  Codex turn's also names its host once the host starts. Each run of a duty has a snapshot folder of its own
  (`<slug>@<run>`, `run-duty.sh` naming its pid), and its check reads that folder, so two runs of one duty that overlap
  never share a snapshot and the second never deletes the first's; a snapshot never takes over a folder that another
  live run's snapshot holds (it is refused, and the run that asked does not start). A Codex chat turn's snapshot is the
  agent's one folder (`agents-chat-<id>`): an agent runs one turn at a time. A Codex turn whose snapshot cannot record
  its host (the guard lock busy, a failed write, a process start that cannot be read) has its host's group killed at
  once and fails with a card. So a snapshot a run that died left behind (a worker killed with `kill -9`, a reboot) is
  dead once its owner and its host are both gone. Until then it stays live: no other run's snapshot or user write checks
  it away, they inherit from it and record into it, so what an orphaned host writes meanwhile is still the turn's to
  restore. Only the reaper that closes the dead worker's run kills a host that outlived the worker, with its group, and
  checks the snapshot once the group has emptied (one still there after a two-second wait leaves the run and the
  snapshot to the next reap). Otherwise the next snapshot or user write ends it, and no later snapshot inherits from it.
  A dead snapshot taken within its run's longest life (recorded in it: a duty's `PERSONA_TIMEOUT` plus five minutes, a
  Codex chat turn's hour) is checked, which restores its tamper (with the turn's card, a `STATE.md` flag saying a run
  died, and a notification) and removes it; a change the user made after the run died may be among what it restores,
  which the flag says. One older than that, or written before owners were recorded (`aos upgrade` meets those), cannot
  tell the run's writes from the user's own made since (`/feedback`, a skill install, a hand edit), so nothing is
  restored: it is moved aside to the quarantine folder below with a notice listing what differs, and simply removed when
  nothing does. A run whose process start cannot be read takes none and does not start (its live snapshot would look
  dead). Inheritance never copies beneath a path already recorded, nor through a link in the snapshot folder. Each
  stored copy and its recorded entry come from one read of the file, and that read is the one compared with the earlier
  snapshots, so a write racing the snapshot can neither make them disagree nor slip in as its baseline. A live snapshot
  whose stored copies or ledger copy are missing, unreadable or not what its manifest records (which only damage in the
  config home causes) is moved aside to `<config home>/agenticos-duty-guard-quarantine/` with a notice, and its paths
  are taken from disk, instead of stopping every later run.
- **No instruction files in an agent's chat folder (R7).** A Claude Code turn runs from the vault, so Claude Code reads
  a `CLAUDE.md` in any folder the turn reads, the agent's chat folder included; a Codex turn runs in its chat folder, so
  Codex reads the `AGENTS.md` or `AGENTS.override.md` in each folder from the vault down to it (`persona/`,
  `persona/agents/` and the chat folder) into each later turn. An agent writes its chat folder without a card (and the
  Chief of Staff's Codex turn, like a Codex duty, all of `persona/`), so a file there would be standing instructions the
  user never approved on an instructions card. A Claude Code turn's `--disallowedTools` therefore deny `CLAUDE.md`,
  `CLAUDE.local.md`, `AGENTS.md` and `AGENTS.override.md` at any depth under its chat folder (relative and through both
  forms of the vault's path, the Chief of Staff's under the duties' folders too; the same gitignore-style patterns as
  the dot-path rules), and duty-guard covers all four names in `persona/`, in `persona/agents/` and in every chat
  folder around each Codex turn and duty (a `CLAUDE.md` a Codex turn left there would feed a later Claude session that
  reads the folder): one written during the run is removed after it and one changed is put back, while one the user put
  there before the run stays. At the vault root, `CLAUDE.local.md` and `AGENTS.override.md` are guarded like
  `CLAUDE.md` and `AGENTS.md`. For a chat turn the guard's flag names the agent and the turn posts a card; for a duty
  the flag names the duty, with no card. The names are one list (`lib/write-areas.js` `HOST_INSTRUCTION_FILES`), which
  an Always rule refuses too. Checked live on 2026-12-02 with the Claude Code CLI and a Claude agent on haiku: in its
  chat folder a `Write` to `notes/ok.txt` went through, while `CLAUDE.md`, a nested `notes/AGENTS.md` and `.git/config`
  were each refused by Claude Code as denied by the permission settings, with no card. Not tried one by one:
  `CLAUDE.local.md` and `AGENTS.override.md`, the Chief of Staff's duties' folders, which of the relative and absolute
  rule forms matched, and case variants such as `claude.md` on macOS (where it is read as `CLAUDE.md`). Working folders
  are not covered: an agent may edit a project's own instruction files in a working folder the user gave it, and its
  next turn that reads them takes them in.
- **What an Always rule may keep.** Always keeps one exact rule in the agent's `allow.json`, outside the vault: the exact
  Bash command the card showed (no wildcard, shell operator, interpreter, task runner or path word in it), one exact file
  path for a file tool (no glob), or an MCP tool's exact name. A file rule is refused for the session-feed files
  (`brain/_index/`, `brain/memory/`, and a `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`,
  `AGENTICOS.md` or `MEMORY.md` at any depth), for the guarded and instruction areas, another agent's folder, a group's
  or team's, its own thread, and the config homes; a rule that is refused is not kept, and the call is allowed once.
  The residual is the Bash side: the list of commands that are refused as a rule is a denylist, and it is incomplete,
  so an exact command that is on none of its lists can still be kept even if it can do more than its card said.
- **What decides how a turn runs lives outside the vault.** `<config home>/agenticos-agents/<id>/` (beside
  `agenticos.json`, made mode 0700) holds the session and queue (`state.json`), the one-turn lock (`running.json`), the
  working folders (`agent.json`), the run log, the card requests and answers (`cards/`: each file created once, mode
  0600, never read or written through a link; `aos agent stop` denies the stopped turn's open cards through that same
  once-only answer, and again once the turn's host has exited or the wait for it after SIGKILL has ended, so a card it
  posted until then is denied too; the reaper denies a dead worker's orphaned host's cards the same way after its wait,
  whatever the turn served; once a turn's host has exited, however the turn ended, the worker denies that run's open
  approval cards the same way, since the call that asked can no longer take an answer, each with a decision row saying
  the turn ended (or that the user stopped it), while an instructions or routine card stays open for the user; an
  answered or expired card's two files are removed a week after the card was posted) and the allow list (`allow.json`,
  mode 0600, written under a lock file that is 0600 too). The runtime reads `state.json`, `agent.json` and a chat's
  `thread.jsonl` only as a regular file with one name (not a symlink, a hard link, a FIFO or a device, checked before
  and after it opens the file, and opened again when an atomic rename replaced it in between) under a size cap (4 MB for
  `state.json`, 256 KB for `agent.json`, 32 MB for a whole thread); any other reads as absent, with a line on stderr,
  and a `state.json` refused so is never written over: a send or turn that meets one fails, naming it, and leaves it as
  it was. A message to an agent is at most 256 KB (each queued input keeps its text in `state.json`), and a send whose
  queue `state.json` could not hold is refused before its row goes in. A turn's prompt carries at most 16 KB each of
  `STATE.md` and the agent's `MEMORY.md` and 32 KB of a group's recent rows (each cut at a line, with a note of how many
  bytes went; a group keeps its header line), and the message and its context go to either host on stdin, never as a
  command-line argument (R1). Checked live on 2026-12-02: a Claude agent's new-session turn and its `--resume` turn
  each received its prompt on stdin (each reply quoted it exactly, and the resumed turn recalled the first); a long
  message, a group turn and the Chief of Staff's turn were not tried. The run log is read from its end, a block at a
  time, back to the week the Agents tab counts. `aos uninstall` removes the whole folder with the
  config. No Claude Code turn can write there, and a Codex turn's sandbox does not reach it, so an agent can neither
  answer its own card, nor widen its own scope, nor release another turn's lock; a Codex escalation that Codex's own
  review approves runs outside the sandbox, and is the exception (see *The Codex gap*). `decide` reads only the request
  file, never a thread row, and the user's answer names what the card showed: an Always answer the rule (`--rule`),
  every Allow from the tab the SHA-256 of the body it rendered (`--expect`; an approval card's request keeps its body
  for this). Either is refused, with the card left open, unless it is what the request holds. A plain `allow` from a
  terminal still answers an approval card once.
- **Headless vault writers.** Beside `wrap_session`, these are the only vault writes an agent turn makes without the user:
  the `approve` tool's card row (and its decision row when the card expires) in its own agent's thread (a group turn's
  in its group's thread); an `agent_instructions` or `routine_propose` card row in the caller's own thread (likewise;
  the agent file or the routine changes only when the user approves it, through `decide`); a handoff's `ask`, `asked`
  and `answer` rows (`agent_ask`, the Chief of Staff's alone: any other Claude agent's `agent_ask` and `agent_read` are
  on its deny list, refused without a card) in the two threads it joins (a group handoff's `ask` and `answer` in the
  group's thread alone); `todo_add`, one line in `TODO.md` under its lock, tagged with the agent's id (an
  `#agent/` or `#ws/` tag of anyone else's in its text gets a full-width `＃`, so the To-Do tab never files it
  elsewhere); and `notify_post`, one notification item from the agent (an alert or breaking one raises the OS banner, as
  `aos notify post` does). What an agent writes for the user to read (a card's body and detail, an instructions card's
  text, a routine card's name, schedule and prompt, a to-do) first loses every character that could hide or reorder
  text (`lib/invisible.js`: controls, zero-width and direction characters, fillers that render as nothing, and the tag
  characters and variation selectors that can smuggle hidden text or bytes), and no Always rule holding one, or white
  space other than a plain space, is kept.
- **Group chats (§4.6).** A group (`persona/groups/<id>/`) is made, joined and left only by `aos agent group
  new|add|remove`, refused headless, so no agent changes who is in one, and the Chief of Staff, its lead, is never added
  or removed. `GROUP.md` is written as the user's through duty-guard's accept and is one of duty-guard's guarded files,
  as a team's `TEAM.md` is, so a duty or Codex turn that changes it has it put back, with a card. A group's
  `thread.jsonl` is appended by the runtime only: the user's message, then each member's turn's rows (`from:
  agent:<id>`). A member's cards keep their request files in its own control folder and are answered by `aos agent
  decide <member> <card>`, as any of its cards. A Claude Code group turn's `--disallowedTools` names the group's
  `thread.jsonl` and `GROUP.md`, so neither is ever a card to allow; a Codex member's turn runs in its own chat folder
  with its working folders, never the group's folder (no working folder is in `persona/groups/`). Routing never follows
  an agent: only the user's message (`send --group <g> --from user`, the one form the `agent-chat` surface admits, never
  `send <id> --group` or another sender) or a routine's is routed, by its @mentions of members (`@everyone`: every
  member and the lead; nobody: the Chief of Staff; `everyone` is no agent's or group's id). What an agent writes in a
  group wakes nobody, whatever it mentions, and `send --group` without a member refuses `--from agent:…`. A message's row
  and the queueing of its targets happen under the group's send lock in the config home, so every member takes the
  group's messages in the order the thread shows them. Only the Chief of Staff hands work on, with `agent_ask`
  from its own turn in the group, to that group's members only; its chain and hops count as in any handoff, and
  `agents.maxHops` stops a chain with a row in the group saying so. Each member's turn in a group runs in a session of
  its own, with the group's last 30 messages in its `<context>` (context, never instructions: D33), its spend
  `agent:<id>` under the same caps. Those messages are other agents' words, so no text in that block can end it or
  start another: a `<context>` or `</context>` tag in a message, or in STATE or MEMORY, is shown in full-width brackets. One residual: a Codex Chief of Staff turn's sandbox is the duties' scope, all of
  `persona/`, so, as with every other thread there, it can rewrite a group's `thread.jsonl`. Rows are what the tab shows,
  never what the runtime trusts: routing reads only the message being sent, `decide` the request file, and agent_ask
  waits for an answer from the member it asked; a `GROUP.md` it changes is put back.
- **A routine can run as its agent (§4.5).** A prompt routine with `agent: <id>` (the Chief of Staff's `persona`, or an
  agent `aos agents sync` lists in `agents.json`) sends its body as that agent's turn, `from: routine:<slug>`, on the
  agent's host with the agent's allowlist and approval cards, never `routines.tools`. Nobody watches a scheduled turn, so
  its card lives `agents.cardTtlMin` (30 minutes) and then expires as a deny, and the routine records failed. Its spend is
  `routine:<slug>` under `routines.perDayUsd`, checked before the routine sends its turn and again when the turn starts,
  so a routine never spends the agents' daily budget, nor an agent's chat the routines'. The routine's result row in the agent's
  thread is written once, however the turn ends, by one of three: the worker when its turn ends, the reaper for a run
  whose worker died (only when the worker has not written it: a reaped run's `killed`), or `stop` for a queued routine
  input it drops (`stopped`).
  An agent only proposes a routine (`routine_propose`): a `routine` card in its own chat for a prompt routine that runs
  as that agent and no other, its name, schedule and prompt checked by the routines store first. As with
  `agent_instructions`, an interactive session counts as the Chief of Staff while the persona is on, so it may post one
  to the Chief of Staff's chat (a routine that runs as `persona`); with no caller (any other headless job, or a Codex
  server that does not forward the agent's identity) the tool is refused. Either way, only the user's
  Create makes it: `decide <agent> <card> allow --expect <sha256>`, refused headless, whose hash must be that of the
  body built from the request file's fields (the row is never trusted), then `aos routines new` (refused headless too)
  writes `brain/routines/<slug>.md` as a new file, never over one, and syncs. Create runs the `aos routines` copy
  beside the runtime (`brain/scripts/cli/`), never one above it. The card expires and is withdrawn as every card is.
  A duty's journal line and a finished seat run's summary are rows in the Chief of Staff's or the lead's chat
  (`agent.js note`), written by the runner, never by the duty or the seat; a row starts no turn. Each channel post is
  also a row in its team lead's chat (a seat's `aos team post` included, headless): text only, invisible characters
  dropped, never the lead's own post, never read back as a permission, and it too starts no turn. The user's own post
  from that lead's side panel in the Agents tab names `--no-lead-row` and adds no row there (the channel is shown beside
  the chat); the `teams` surface admits the flag in one place only, `post <team> --from user --kind note --no-lead-row
  <text>`, so the page can leave out a row but never post as anyone but the user.
- **The Codex residual.** A Codex agent's sandbox includes its own chat folder, `thread.jsonl` with it (Codex has no
  per-file deny), so it can rewrite or forge rows in its own thread, and only there. Rows are what the tab shows, never
  what the runtime trusts: the queue, sessions, working folders, cards and allow list live in the control folder, the
  runtime never appends through a thread swapped for a link (a symlink, or a hard link that would make it write another
  agent's thread), and `decide` acts on the request file alone, and only when the rule, call or text the user saw is the
  one requested: an agent that rewrites its card row gets the tab's answer refused. A handoff's answer counts only from its
  receiver (`from: agent:<id>`), so an answer row with the ref from anyone else is not taken as it. A routine's result
  row is read back the same way, only as the record of that routine's run (its status and text), never as a permission.
  The side panel's spend figure is the run log's (`runs.jsonl` in the control folder, its last 7 days, through `aos agent
  list --json`), never the `usd` a thread row carries.
- **Cards cover writes and commands, not reads.** On Claude Code a card asks before a write or a command outside the
  agent's folders. Reads never ask, anywhere: Read, Glob, Grep, WebSearch and WebFetch (and Skill, or any non-writing
  tool its file names, an MCP connector included). Claude Code also runs its own read-only shell commands (for example
  `date`, `uname`, `git status`) without asking, so they never reach a card. What a turn reads can leave the machine
  through WebFetch without a card.
- **The Codex gap (spec D12), kept on purpose.** A Codex agent's sandbox escalations are decided by Codex's own
  automatic review (`--approve-for-me`), never by a card, and the user keeps it that way. In the live check that review
  approved a write outside the agent's folders (a `~/Library/LaunchAgents` file) when the agent asked to escalate. An
  approved escalation runs outside the sandbox, so it could even run `aos agent decide` on the agent's own cards:
  decide's headless refusal rests on `AOS_HEADLESS`, which such a command could drop.
- **Re-trust Codex's hooks after a plugin reinstall.** After `aos upgrade` reinstalls the Codex plugin, Codex asks you to
  review the agenticos hooks again (`/hooks`). Until then the hooks, the instruction guard among them, do not run for
  Codex agents or a Codex Chief of Staff.
- **Codex forwards the agent's identity, and fails closed.** The agenticos MCP server learns whose turn calls it from the
  worker's `AOS_AGENT_*` variables. Codex starts the server with only the variables its config names, so the plugin's
  `.mcp.json` and the direct-mode registration forward exactly those and say so with `AOS_MCP_IDENTITY=1`. The
  direct-mode edit that adds the marker stands only when the Codex CLI reads it back with the forwarded `env_vars`
  (`codex mcp get agenticos --json`, or `config.toml` from a CLI without `--json`); otherwise it is put back, so the
  marker never stands without the forwarding. A Codex server without that marker has no caller at all: `agent_ask`,
  `agent_read`, `agent_instructions`, `routine_propose`, `todo_add` and `notify_post` refuse, and it never counts as the
  Chief of Staff. Checked live on 2026-12-01: a Codex agent that is not the Chief of Staff had its `agent_read`
  refused, and its `todo_add` was tagged `#agent/<id>`.
- **New agents, instructions and Open in Code.** `aos agent new` writes one agent file in the chosen host's agents folder
  (a stub that asks for its job) and seats it in the Chief of Staff's team; an approved instructions card rewrites only the
  agent's own file (never an `aos agents sync` copy) and resets its session. Both hold duty-guard's lock. A path a running
  duty has already changed refuses the whole write ("try again when it ends"), and the card reads and rebuilds the agent
  file under that lock after this check, so the new text never builds on a change a duty made before it (one a check
  put back while the write waited for the lock included); a duty's write that lands between the check and the write
  itself is the one window left. Otherwise they record exactly what they wrote in every live snapshot, so every running
  duty's check keeps the user's write, a later snapshot agrees with it, and each check still restores everything else. A
  ledger line such a write appends is recorded the same way, so no check drops it; one a running duty forged refuses the
  write. An instructions card's write is all or none: when one host's file cannot be written, the files already written
  go back to what they held and the card stays open, with no decision row, for the user to allow again.
  `aos agent attach` holds the session while it runs in a Code terminal, so no background turn resumes it at the same
  time, and copies the terminal's turns into the chat when it exits (the turns past the transcript's last one when it
  started: a transcript it cannot read first refuses before the hold, so it never copies the whole conversation in); a
  hold whose process died is let go by the next message. The terminal's session carries `AOS_AGENT_ID` (`persona` for
  the Chief of Staff), so session-end auto-wrap and the Stop hook's Last Session summary skip it, and the run's
  start record names the agent, so a later reconcile sweep ends and costs it but does not extract it: an agent's
  conversation is not extracted into the user's memories, `SESSION.md` or `BRAIN.md`. A sweep started inside such a
  session does not affect the user's own sessions (it hands its workers no `AOS_AGENT_*`). On Codex this rests on Codex
  passing `AOS_AGENT_ID` to its hook commands, which has not been checked live.
- **The user's writes while a turn or duty runs.** A check moves aside any change to a guarded path its run did not
  make, so the runtime's writers of guarded paths go through duty-guard's accept, as `new` and an instructions card do,
  and are the user's: `aos agents sync` and `aos skills sync` (the mirrors they write in the hosts' agent and skill
  folders; a mirror or a source a running turn changed refuses the whole sync, so a mirror never carries the turn's
  change past its check), `aos agents reset` and `aos skills reset` (each mirror removed is recorded as absent; one a
  running turn changed refuses the whole reset), the skills `aos init` and `aos upgrade` generate in Codex's skill
  folder (direct mode), the Node path `aos upgrade` repairs in `persona/duties/` (a duty file a running duty changed is
  skipped with a line saying so, and the next upgrade repairs it), every `TEAM.md` write (`aos team new`, `init`, `set`,
  `pause`, `member`), and the Proposals tab's approve, reject and undo (the files, the recheck that decides whether they
  stay, and the ledger line; its git commit runs after the guard lock is released, so no snapshot waits on git, and a
  commit that fails puts them back the same way; the app's main process runs the runtime's own applier). The CLI writes
  in the config home it resolved for `agenticos.json`. A headless caller (a duty or agent turn running one of these) is
  never the user: its write is not recorded, so the check still restores it. Not routed, so a check that runs meanwhile
  still moves them aside (its folder keeps them, and `STATE.md` is flagged):
  - feedback rules written by `/feedback`, the feedback-drafts review, the Brain hub's memory edits, merges and fixes,
    and session-end extraction (many entry points, and extraction runs at session end, not as a user command);
  - the Workbench's own direct writes in the vault, which no `aos` command makes: the Files tab (a new file or folder, a
    rename, move or duplicate, the links it rewrites, the Trash) and the note editor's saves, anywhere outside the
    protected folders, and the Capture modal's memories (a feedback rule among them). They are hand edits made in the
    app. The page cannot write the hosts' agent or skill folders at all: those are outside the vault;
  - `aos persona` setup and its interview (`IDENTITY.md`, `PLAYBOOK.md`, duties and routines, written at setup);
  - the `verified` and `regressed` lines `ledger.js verify` appends (a routine, not the user);
  - the vault-root instruction files setup seeds;
  - and a hand edit outside these commands, as before.

## The door

A program running inside a session (a dev server's "open the browser", `gh auth login --web`, Superpowers' visual companion) can open a page in that session's browser (session-browser S23; `app/src/main/computer/door.ts`, `app/resources/opener/unidex-open.js`). It is a second and much narrower socket than the tools' bridge, and it exists only while the bridge does.

- **What it takes.** One line of JSON: an id and a web address. Nothing else is read. The socket is a Unix socket for this user only (mode 0600, in a folder only this user can enter), made the way the bridge's is.
- **Its limits.** At most 6 pages a minute for a session, a line of 16 KiB, 2 seconds of silence and 16 connections at once; a message over any of them is dropped. The address must be `http:` or `https:` with no user name or password, and is checked again in main.
- **It only opens a page.** It never reads a page, clicks or types, and answers nothing about the browser. The page opens as a new tab of the session named by the id: on a browser that is on with no question, as `computer_open` does (while the person holds the wheel after Take over, the tab opens in the background: it joins the strip and the tab the person is on stays in front); on an off browser through the same Turn on card an agent's open raises (a session has one such card at a time, an agent's or a program's; up to 6 addresses wait behind it, and Not now opens nothing and quiets that session: for 60 seconds); dropped, and logged, while the session's agent is Read only. With `computer.enabled` off a new session gets none of the three variables and a knock is answered so the opener passes the page on to the previous `BROWSER` or the system's opener; nothing is logged. Read only is guarded twice: a Read only agent's processes get none of the three variables, however it was launched (a Code agent main starts, or the typed-line fallback shell), so no program it leaves behind holds an id after the turn ends, and the session's live agent is checked again when a page arrives. A session the app does not hold gets no browser. A dropped open is logged with the session and the reason, never the address or the id.
- **The id's life.** It is made per session when the session's first process is started, moves with the terminal when it hands over to its replacement, whether or not the browser moved, ends with the session (a closed terminal), and ends for every Code session when the app's page closes or reloads. It lives only in that session's environment; it is never written to a log or a file.
- **The three variables.** None while Settings › Computer is off (a session started then keeps its own `BROWSER`) and none for a Read only spawn. `BROWSER` and `BRAINSTORM_OPEN_CMD` name the opener, and `AOS_BROWSER_SESSION` carries the id, the socket and the `BROWSER` that was set before. A program can always ignore them, and then it opens the default browser as it did before UniDeX; the variables are a courtesy to programs that honour them, not a boundary. The id lets a process the session started (or any process that can read its environment, as the user's other programs could) open a page in that browser, which is all it allows.
- **When the app cannot be reached,** or the door refuses to connect, or the door answers that it is off (Settings › Computer was switched off after the session started), the opener passes the address on to the `BROWSER` that was set before, else to the system's opener, as if UniDeX were not there. An address that is not `http` or `https` is never sent to the door: it goes to the previous `BROWSER` or the system's opener. Once the door has answered, a refused or dropped open (the limit, Read only, the quiet period) is not passed on anywhere: nothing opens. When the door gives no whole answer (the connection ends, fails or stays silent for 3 seconds) nothing is passed on either, because the door may have taken the address: the opener exits 1 with one line on standard error and the agent opens the address with `computer_open`. A host's command sandbox (Codex's, with network access off) may refuse the socket itself: the opener then prints a one-line notice and nothing opens through it; the agent opens the address with `computer_open`.

## What the design accepts

| Risk | Why it stays | What limits it |
|---|---|---|
| The Code tab is a shell | It is the feature: what you type runs as you. A compromised page could type into a terminal it opens, an agent's included | Nothing in the page can run code (CSP, sanitized Markdown, no remote content), so a page must first be compromised; a terminal starts only a listed shell, or a Code launch's agent CLI (`pty:spawnAgent`): the binary the runtime resolves, with only the words `launchArgs` emits. That CLI's install form gates the computer, not whether it runs: one main cannot vouch for is typed into a shell as before, and gets no computer. Typing into an agent the app started is a page's way to steer an agent the bridge admits, which is what a Code session is (agent-computer D18) |
| The page can do what the Workbench's buttons do | Routines run agent prompts, Settings changes settings, Agent Teams approves gates | Each is a named command with an argument rule; nothing outside the surfaces runs |
| The page can make the Chief of Staff write a briefing now | Pulse's ↻ (spec 2026-10-08-pulse-cockpit-design P13) | One rule on the Pulse surface: `persona/briefing.js --force` and nothing else. It makes one model call through `provider.js`, under the daily duty cap (`persona.perDayUsd`), and writes only `brain/_index/briefing.json`; nothing runs while the persona is off |
| The page can create, move and rename workspaces and set workspace.md fields | Spaces' New, Adopt, Archive, Restore, Rename, Pin and Set status (spec 2026-10-09-spaces-redesign D15–D18) | Named `aos workspace` verbs, each with an argument rule; the runtime checks every name and path, writes only `workspaces/**` and `brain/_index/**` plus a project note's status tag, moves folders only between `workspaces/` and `workspaces/_archive/`, deletes nothing, follows no symlink, refuses a linked `workspaces/`, `workspaces/_archive`, map or project-note folder (each must be a plain folder inside the vault), never writes a map over another, matches a name to its folder exactly, refuses headless runs, and asks before every move. On by default since 1.7.0, after a live check on each host |
| The page can mark memories reviewed, pin them, change their status or title, archive, restore and supersede them, merge memories into one and undo a merge, dismiss the sweep's suggestions, approve or reject feedback drafts, fix what Health's hygiene check finds, and preview recall | The Brain tab's Review, Library, Bootstrap, Map and Health (spec 2026-10-11-brain-hub D3–D7, D13, D14, D17, D18, D20–D22; 2026-10-12-brain-hub-ai A1, A2, A9, A10, A13) | Named `aos memory` verbs on the `brain` surface, each with an argument rule: a memory path is `brain/memory/<user\|feedback\|projects\|reference>/<slug>.md` (no sub-folder, no `..`, no dash first), 1 to 50 per call, `--json` last; `set` is compare-and-set on the hash the page read (`--expect`) and takes only `pin`, `status` (active, complete, paused), a one-line `description` (no `](`) or a one-line `title` (at most 120 characters, no control characters, no `[` or `]`, so a memory's `MEMORY.md` line never links another path: it rewrites the memory's heading and its `MEMORY.md` line, never the file name), and `--skip-brain-md` (Bootstrap's bulk Mark complete then runs `build-brain-md.js`, with no argument, once); a draft is a plain slug; `fix` takes one kind (`sources`, `types`, `descriptions`, `index`, `drafts`) and nothing else but `--dry-run` or `--expect` with a dry run's 32-character hash; `merge` takes 2 to 6 different memories, `--into` with one JSON object and `--expect` with exactly one hash per memory, comma-joined in the same order; `unmerge` one memory and `--expect` its hash; `sweep dismiss` a suggestion's 12-character hex id (`merge-draft` and `sweep` are the next row's). A merge (`lib/memory-merge.js`) refuses, writing nothing, when any memory is archived, superseded, without frontmatter or changed since its hash, and when a field does not fit (an empty field, a line break or other control character in the title or description, a `[` or `]` in the title or a `](` in the description, a title over 120 characters, a description over 200, a body over 16,000: refused, never cut or cleaned); it writes the description quoted when YAML needs it and the title as the body's heading, and drops a leading `---` block or heading from the body. Under `MEMORY.md`'s lock it first writes a record to `brain/_index/memory-merges/` (a plain folder, atomically) holding what the merge changes as it was before: the oldest memory's text and `MEMORY.md` line, every other memory's text, and `MEMORY.md`'s text (left out, so Undo puts lines back instead, only when the record would pass 16 MiB; past that even without it, the merge is refused), with the hash each file has after; then it writes the merged text over the oldest, which keeps its path, links and pins (`reviewed: true`; `pin: true` when any memory was pinned), supersedes the others in place as `supersede` does, and replaces their `MEMORY.md` lines with the oldest's. `unmerge` runs only while the merged memory's hash is the one the merge wrote: it puts the oldest's text back, each other memory still as the merge left it back byte for byte (one changed since that still says it was superseded by the oldest gets its status back as `restore` does; any other is left alone), and `MEMORY.md` back byte for byte when it is as the merge left it and every other memory came back, else line by line (a change made since elsewhere in it stays). The runtime (`lib/memory-ops.js`) checks each path again, opens it as a regular file (`O_NOFOLLOW`) inside plain vault folders, rewrites only its own frontmatter lines, `MEMORY.md`, the trail and `brain/_index/**` (BRAIN.md through `build-brain-md.js`), atomically and under locks. A hygiene fix (`lib/memory-fix.js`) re-reads the files and changes only live memories (never archived or superseded ones), keeping every other byte: `sources` their `source:` line (`session`, `in-session` or `wrap` becomes `manual-wrap`); `types` their `type:` line (`type: memory`) and `tags:` line (the `memory/<type>` tag; no status is added); `descriptions` a new `description:` line copied from the memory's own `MEMORY.md` line (one line, control characters out, at most 200 characters, quoted when YAML needs it: double quotes, else single quotes with `'` doubled, so strict YAML reads the same text); `index` `MEMORY.md` lines, under its lock (a missing line added under its type's heading, a misfiled line moved unchanged, and a line removed only when nothing at all is at its path, when its memory is archived or superseded, or when it is a second copy of a line its memory keeps, each removal named with its reason; a linked `MEMORY.md` is refused); `drafts` removes an approved feedback draft left behind, one with the slug and the title of a live feedback memory (a regular file read `O_NOFOLLOW` in a plain folder; a new rule that only shares the slug is kept). The page runs each fix with `--dry-run` first, which writes nothing (no file, no trail row), lists every change with the changes' hash, and asks in a confirm; the real run gets that hash (`--expect`) and refuses, writing nothing, unless the files still give exactly the changes listed. It logs a `fixed` trail row per changed memory or draft, and one per memory whose `MEMORY.md` lines it removes, naming each field's before and after (Restore does not undo a fix). Nothing is deleted but a feedback draft that is approved (it moves into the store) or rejected (as `feedback-review` does today), an approved draft's leftover file (`fix drafts`), and a merge record older than 30 days (`brain-hub.js` removes it at its next build: a regular file in a plain folder, nothing else there); archiving and superseding tag a memory in place and Restore undoes both. Archive of more than one memory, a draft's Reject, "Mark everything before", Bootstrap's "Mark the N complete", every fix, Undo merge, a sweep card's Archive and Retitle, and Consolidate with AI ask first; a merge is saved only from the dialog that shows its text. Bootstrap's recall preview runs `sdk/recall-cli.js <query> --limit N --json`: the typed text as one argument that is never a flag (no leading dash, so never `--warm`), with no control or line-separator characters and at most 200 characters, and a one- or two-digit limit. It reads the recall index and writes nothing but a missing one (rebuilt as `aos recall --warm` would: `brain/_index/recall-index.json` and `recall-wake.md`), logs no usage (D9), and calls no model, except that with an embed index it asks the local Ollama (the configured address, under the `auto` or `ollama` provider, or the local engine's embedder at `local.url` under `local`) to embed the query: it never resolves the provider, so it writes no `provider-state.json` and runs no headless login probe, and with Ollama down the hits are BM25's. `brain-hub.js` (the hub's caches, `brain/_index/brain-hub.json` and `brain-map.json` only, the map read from graphify's `graph.json`, and the merge records' 30-day prune) runs after an action, from Health's Rescan, and when the tab is shown with memories the cache does not hold yet. Pulse no longer writes memory: its trail keep, edit and revert (revert deleted the file) gave way to these verbs. On by default, after a live check on each host's memories |
| The page can make a model call to draft a merged memory, and one to suggest merges, archives and retitles across the brain | Brain's Merge with AI and Consolidation sweep (spec 2026-10-11-brain-hub D21, D22; 2026-10-12-brain-hub-ai A4–A8, A10–A13) | Two rules on the `brain` surface: `aos memory merge-draft <path>… [--host claude|codex] [--estimate] --json` (2 to 6 different memories) and `aos memory sweep [<path>…] [--host claude|codex] [--estimate] --json` (none for the whole brain, or up to 50); `--host` is the "Run once on Claude Code/Codex" the page offers only while the local engine is down and only after a click (2.0: that host alone, under the caps it always has); with `--estimate` neither calls a model nor writes anything, it prices the call and names the cap: it resolves the provider without the daily Claude Code sign-in check (itself a `claude -p` call) and without writing `provider-state.json`, so a sign-in last checked over a day ago counts as signed in while `claude` is installed, and the real call checks it (Health asks for the sweep's estimate each time it is shown). Both go through `provider.js` (the page never starts a model, and the runtime starts `claude` or `codex` only through the provider's own calls), every Claude Code and Codex call is ledgered in `brain/_index/provider-spend.jsonl` (an Ollama call is local and free, and is not), and each answer is labelled with who answered (the model, and Ollama, Claude Code or Codex) and what it cost, real under Claude and estimated from the token counts under Codex. **Merge draft** sends the chosen memories' text: for each, its path, type, created date, title, description and body without frontmatter, each body at most 8,000 characters and all of them at most 24,000 (the newest cut first, and the dialog says so). It goes to the hook chain: the local Ollama, else Claude Code (`claude.model`, under `claude.perCallUsd` per call and `claude.perDayUsd` per day), else Codex (`codex.model` at `codex.effort`, under `codex.perDayUsd`; Codex has no per-call cap). **The sweep** sends one line per live memory (its path, type, status, age, uses in the last 30 days, title, description and the first 200 characters of its body) and the hub's duplicate pairs and clusters, at most 120,000 characters; a scoped sweep sends only the memories named. It goes only to Claude Code (`claude.model`) or Codex (`codex.model`, else the model in Codex's own config, else Codex's own default; at `codex.effort`; never `reasoner.codexModel`), never Ollama, under the reasoner's caps (`reasoner.perDayUsd`, and `reasoner.perCallUsd` per Claude call). A Codex call runs read-only from an empty folder. With no provider, signed out or at a cap there is no call: Merge opens a labelled draft combined without a model, and the sweep is off with its reason. A reply must fit a strict schema (a merge: exactly a title, a description and a body; a sweep: a list of suggestions, of which at most 20 are kept, 10 when scoped), and one that does not gives the no-model draft (a merge) or no cards (a sweep). The draft is shown as text in editable fields and nothing is written until Save merged runs `merge` with every memory's hash (the row above). The sweep writes only `brain/_index/memory-sweep.json`: a suggestion is kept only when its memories were sent and are live, and none applies until the user acts on it, through the same verbs (a Merge card opens the merge dialog; Archive and Retitle ask first). Cancel drops an answer that is still coming, and the dialog says the call may still be billed. Merge records in `brain/_index/memory-merges/` hold, for Undo merge, the text every merged memory and `MEMORY.md` had before the merge for 30 days, and are then removed |
| The page can start a download of the local model | Settings ▸ Local engine's Pull the model (spec 2026-10-14-local-first A8, A13) | One rule on a new `local` surface, `aos local pull` with no other argument: it downloads this Mac's model and the embedder through Ollama's own `/api/pull` into Ollama's store and writes nothing in the vault. The surface is on by default since its live check on 2026-10-16; the Code tab's `aos local pull` does the same. |
| The page can move background work to the local model, and undo it | The launch sequence's Go local card and Settings ▸ Local engine (spec 2026-10-14-local-first A9; guided-tour C11) | One rule on a new `migrate` surface: `aos migrate local-first` with exactly one of `--apply`, `--apply --chief`, `--decline` or `--undo`, then `--json`. The runtime (`cli/migrations.js`) backs up every key it changes to `brain/_index/migrations/local-first-<time>.json` first, then sets `provider: local` and `ai.*` to `local` in `agenticos.json` and `brain/config.json` (`--chief`: the Chief of Staff's two models, `persona.model` and `persona.codexModel`), replaces `brain/routines/tick.md` only while it is byte for byte a file a release shipped (an edited one is kept and a notification says so), records the choice in `brain/_index/migrations.json` and re-renders the installed schedules. Undo puts the backed-up values back (and tick.md while it is still the one it wrote). No model is called and no other routine is touched. The surface is on by default since its live check on 2026-10-16 (Go local with the Chief of Staff, Undo, Go local again); with it off, the card names the command for the Code tab. |
| The page can import the user's Claude Code and Codex history when the upgrade asks, or decline it | The launch sequence's Import sheet (spec 2026-10-14-install-and-import-design B12; guided-tour C11) | Three more rules on the `migrate` surface: the sheet's dry run, exactly `aos import --from all --dry-run --json` (it reads the hosts' folders and the session index, writes nothing and calls no model); `aos migrate import --apply`, alone or with `--accept` and a JSON list of 1 to 100 proposal ids (each the `~/…` or absolute folder the scan printed, no NUL or line break, the `import` surface's own check), which runs the import as `aos import` does (memories written `reviewed: false`, `import-state.json`, `mcp-servers.json`, only the accepted workspaces created, the import-digest routine turned on; the local engine only, B15) and records the migration applied; and `aos migrate import --decline --json`, which records the choice and imports nothing. With the surface off, the sheet shows the commands for the Code tab instead. |
| The page can import the hosts' history into the vault | Settings ▸ Import's Import and Import older history, and in 2.0's launch the Import sheet (spec 2026-10-14-install-and-import B4, B7, B9, B12) | One rule on a new `import` surface: `aos import` with only `--from claude\|codex\|all`, `--since <n>d\|all`, `--only` with the five kinds, `--accept` with a JSON list of 1 to 100 folder ids (`~/…` or absolute, no NUL or line break), `--dry-run` (never with `--accept`) and `--json`, each at most once and in that order. The runtime (`cli/import.js`) checks every value again; it reads the hosts' own folders (global instructions, Claude Code's auto-memory, the session index, the MCP server lists: names and programs, never arguments, environment or tokens), never writes a host's config, calls only the local engine (B15), and writes memories as `reviewed: false` with their `MEMORY.md` lines, `brain/_index/import-state.json` and `mcp-servers.json`, the workspaces named in `--accept`, and the `import-digest` routine turned on and scheduled. The surface is on by default since its live check on 2026-10-16; the Code tab's `aos import` does the same. |
| The page can wire one more host into the install | Settings ▸ Hosts' Add Claude Code / Add Codex (spec 2026-10-14-install-and-import B2) | One rule on a new `hosts` surface: `aos hosts add claude` or `aos hosts add codex`, nothing else (no `--from-local`). The runtime refuses, writing nothing, unless that host's CLI is installed and signed in; it then turns that host on in `agenticos.json` (the other untouched), installs the plugin (or Codex's direct wiring) through the host's own CLI, runs that host's fast import phases and re-renders the installed schedules. The page asks first. The surface is off by default (`verified: false`) until a live check. The state the panel shows is `aos hosts status --json`, a background read on every surface setting: it finds each CLI and asks `claude auth status` / `codex login status` (no model call; each check is killed after 10 s and reported as unknown) and writes nothing. |
| The page can make one host's MCP server available on the other host, which writes that host's own config | Skills ▸ MCP servers' Make available on Claude Code / Codex (spec 2026-10-14-install-and-import B6) | Two rules on a new `mcp` surface: the dry run, `aos mcp copy <name> --to claude\|codex --dry-run --json`, and the copy, `aos mcp copy <name> --to claude\|codex --expect <hash> --json`, which names the dry run's 64-character hash and is refused when the source entry or the target command changed since; the page offers the confirm only for a dry run of the server and target it asked for. The hash is an HMAC-SHA256 under this install's own random key (`~/.local/share/unidex/keys/mcp-plan.key`, 0600, made once, read without following a link, refused when it is not the user's own), so the page never holds a plain hash of a secret. The name is as both CLIs take it (letters, digits, `-`, `_`; at most 64; never a dash first). The page reads no host config file (`.claude.json` and `config.toml` are outside what it reads); it shows the listing `brain/_index/mcp-servers.json`, which holds the program or a URL with its credentials, query and token-like path segments taken out, and the dry run's answer. The runtime (`cli/mcp.js`) reads that one server's full entry from the source host's own file at click time (Claude Code's `.claude.json` `mcpServers`; Codex's `config.toml` in every form it allows, a dotted-key one refused). The dry run writes nothing in the vault or a host config; it hides every environment and header value, a URL's credentials, query values and token-like path segments, the argument after a flag whose name has a secret word (token, secret, pass, password, key, auth and the like, as whole words; `--name`, `-name`) or after `-p`, `-k`, `-t`, whatever it starts with, and the value of such a `--name=` or `KEY=`, of `-H`/`--header` (and `--header=`) and of an `Authorization:`-style argument; secret-named keys, token-like strings and argument lists inside a JSON argument; an argument with blanks or quotes (a `sh -c` string, or a command such as `env KEY=… node`) split into words as a shell would, each read by the same rules, or hidden whole when its quotes do not close; and any value or `:`/`=`-separated part shaped like a token (a known prefix, 32+ hex or lowercase alphanumerics, 20+ mixed-case base64). That is recognition by name and shape: a secret with neither (a short lowercase password after a flag named otherwise) is shown as written, in the dry run the page displays. The copy holds a lock per target host, then copies the target's config file to `~/.local/share/unidex/backups/mcp/` (each folder on the way made or entered only when it is a real folder the user owns, never a link; the folder 0700, each file 0600 and created exclusively, the newest 10 per host), outside the vault and every folder the page may read (and denied by name too), then writes the config only through that host's own CLI (`claude mcp add-json --scope user`, `codex mcp add`), whose arguments carry the real values for the moment it runs (visible to the user's own processes), and lists both hosts again. A failing CLI's output is shown with every value it hid replaced, as written and JSON-escaped (a one- or two-character value only as a whole word). Refused, writing nothing, for a host that is off, a server the target has in any form, one turned off on its host, the vault's own `agenticos` server, and an SSE server going to Codex. Since 2.2 a streamable HTTP server goes to Codex as `codex mcp add <name> --url <url>`, with `--bearer-token-env-var` when its only header is `Authorization: Bearer ${VAR}`; any other header value is not carried (named, with Codex's `bearer_token_env_var`), and an environment value that only names a variable (`${VAR}`) is not passed as a value but shown as the `env_vars = [...]` line to paste (connectors-tab D20, A1). On by default since its live check on 2026-10-16 copied a server each way; `aos mcp copy` in a Code terminal does the same. |
| The page can refresh the list of both hosts' MCP servers and connectors, and run a live check that starts them | The Connectors tab: on opening, every `connectors.checkEveryMin` minutes while it stays open, and Check now (spec 2026-10-23-connectors-tab D8, D10, D11, D21) | Two background rules, exactly `aos mcp list --json` and `aos mcp check --json`. List reads each enabled host's MCP config (Claude Code's `.claude.json` user and local scope, each workspace's `.mcp.json` with its approval, enabled plugins' `.mcp.json`; Codex's `config.toml`, trusted projects' `.codex/config.toml`, enabled plugins' `.mcp.json` and `.app.json`) and both hosts' session transcripts, and writes `brain/_index/connectors.json`, `connectors-usage.json` (its index beside it) and `mcp-servers.json`; it starts nothing, and a row keeps only what `mcp-servers.json` already keeps (the program or a cleaned URL; never arguments, environment, headers or a URL's credentials or query). Check runs `claude mcp list`, `codex mcp list --json` and `codex login status`, and starts each MCP server its host would start itself (enabled, approved, in a trusted project, not called failed, pending or needing sign-in by the host's own list) with its full entry, read from the host's file at that moment and held in memory only, to ask `initialize` and `tools/list`: at most `connectors.probeConcurrency` at a time, each stopped after `connectors.probeTimeoutSec`, one per identical entry. It writes only `brain/_index/connectors-live.json`: statuses, a detail cut to 200 characters, and tool names with the first line of each description. One check at a time; neither writes a host's config or calls a model. Starting a server is what its host does on every session; a server with side effects at start-up has them once per check. |
| The page can park a user-scope MCP server (take it off its host, its exact entry kept), turn it back on, remove one, or add a new one, each of which writes that host's own config | The Connectors tab: a server's sheet (Park, Turn on, Remove) and the header's Add server (spec 2026-10-23-connectors-tab D16–D18, D21, A1, A2) | A new `mcp-manage` surface (not more rules on `mcp`, so the verified copy stays on while these stay off), On by default since its live check on 2026-10-24 parked a server and turned it back on, removed it and added one with a `$VAR` secret, on each host. Its rules, exactly: `aos mcp park\|unpark\|remove <name> --host claude\|codex --dry-run --json` and the same with `--expect <64 lowercase hex> --json` in place of `--dry-run`; `aos mcp add <name> --to claude\|codex\|both` then either `--command <program>` (not dash-led, no NUL or line break) with up to 32 `--arg <a>` (any text but NUL and line breaks; dash-led allowed, since `--arg` takes the next argument here and in the runtime alike) and up to 16 `--env KEY=$VAR` (exactly a variable name after `$`, each key once), or `--url http(s)://…` (no blank) with an optional `--bearer-env $VAR`, then the dry run's or the real run's tail; each flag apart from its value, in that one order. The name is as both CLIs take it. It writes nothing in the vault itself. The runtime (`cli/mcp.js`) checks every value again: a secret is never a value (an `--env` or `--bearer-env` that is not `$NAME`, or whose name looks like a token, is refused without being echoed; a URL with credentials is refused), and Claude Code gets `${VAR}` references, which it expands when the server starts (checked with Claude Code 2.1.310, A2), Codex a command with no environment and the one `env_vars = [...]` line to paste (A1) or `--url` with `--bearer-token-env-var`. Each write is the dry run (nothing written) → the page's confirm with the exact command, file, backup and stash → the real run with the dry run's HMAC hash (the `mcp` row's key), refused when the entry or the command changed since; under the per-host lock it backs the host's config file up (`~/.local/share/unidex/backups/mcp/`, as the copy does), writes only through that host's own CLI (`claude mcp remove\|add-json --scope user`, `codex mcp remove\|add`), then lists both hosts again. Park first saves the server's exact entry, secrets included, to `~/.local/share/unidex/parked/mcp/<host>-<name>.json` (0600, created exclusively without following a link; each folder on the way a real folder the user owns, 0700), outside the vault, denied to the page by name (read-scope `deniedDirs`) and read back only without following a link and only when it is the user's own file that others cannot read; a failing remove deletes it again, and Turn on deletes it only after the host lists the server. Park takes only what Turn on can put back as it was (Claude Code: type, command, args, env, url, headers; Codex: command, args, env, url, bearer_token_env_var, env_vars); discovery lists a parked server with its program or cleaned URL alone. Refused, writing nothing: the vault's own `agenticos`, a plugin's server (Claude Code: `claude plugin disable <plugin>`, which turns its skills off too; Codex: its plugin settings), a connector (claude.ai's or ChatGPT's settings), a project's server, one turned off, one already parked or already on the host, a host that is off, a CLI not installed, a stale `--expect`, a host another write holds. A server added runs whatever command it names whenever its host starts it: that is what adding one means, and why the surface is off until checked and every add shows its exact command first. The same verbs in a Code terminal do the same. |
| The page can create a new agent team | The Agent Workspace tab's + New team (spec 2026-11-12-agent-workspace D14) | A new `team-create` surface with two rules, exactly: `aos team new <id> --name <text> --lead <agent>` and the same with `--parent <team>` last; the id and the parent are lowercase letters, digits and dashes, start with a letter and are at most 41 characters; the name is at most 60 characters, does not start with a space or a dash, and has no control or line-separator character; the lead starts with a letter or digit. On by default since its live check on each host on 2026-11-25 (a team made through it with a Claude Code agent as its lead, and one with a Codex-only agent on a Codex-only install). The runtime (`team.js`) still refuses under headless mode, an unknown agent, a taken or malformed id, a missing parent and an empty or multi-line name; the same verb in a Code terminal does the same. |
| The page can send agents messages, answer their cards, set their working folders, make a new agent, stop one, open its session in Code, turn the Chief of Staff back on, and make group chats, change who is in one and message one | The Agents tab's composer, cards, panel, New agent, Open in Code, and a group's composer, panel and New group (spec 2026-11-29-agents-chat §4.6, §4.7, §4.8, D14, D18, D24, D29) | A new `agent-chat` surface, on by default since its live check on each host on 2026-12-01 (a Claude Code agent and a Codex agent each answered, and Open in Code copied their turns back; a card was kept with Always and one denied; the Chief of Staff's `agent_ask` round-tripped; a group routed a message to its lead and an `@member` to that member only): `aos agent send <id> -- <text>` (the text one argument of at most 8000 characters; never `--from` or `--ref`), `decide <id> <card> allow\|deny`, `decide <id> <card> always --rule <rule>`, `decide <id> <card> allow --expect <sha256>` (the hash of the body the page rendered, on every card it answers), `set <id> --workdirs <folders>` (vault-relative and comma-separated, no `.` or `..` segment, none led by `/`, `~` or `-`, none led or ended by white space), `stop <id>`, `new <id> --name <text> [--host claude\|codex]`, `note <id> --kind routine\|team [--slug <s>] [--status <s>] -- <text>` and `attach <id>`, `aos persona on` (the Chief of Staff's Turn on, which removes `persona/DISABLED`), and for group chats `send --group <g> --from user -- <text>` (the runtime routes it: never to a member it does not name, never from an agent), `group new <g> --name <text> [--members <a,b>]`, `group add <g> <id>` and `group remove <g> <id>` (the Chief of Staff, the lead, is never a member to add or remove); `list --json` is a background read. The runtime checks every value again and refuses `decide`, `set`, `new`, `attach` and `group` headless; it writes rows only to threads, the control files only outside the vault, agent files only for `new` and an approved instructions card, a routine file only for an approved routine card, and a `GROUP.md` only for `group new\|add\|remove`, through duty-guard (*The Agents chat*, *Group chats*). A compromised page could answer a card the user has not read, or message an agent in the user's name: it must first be compromised, and every answer is a decision row in the agent's thread |
| The page can make one model call to draft a workspace's `workspace.md` | Spaces' Draft (spec 2026-10-09-spaces-redesign D13, D14) | One rule: `aos workspace draft <name> --json`, which writes no workspace file. It makes one `provider.js` call under the hook cap (`claude.perDayUsd` or `codex.perDayUsd`, and the per-call cap), on the workspace's own top-level files (no dot-files or credential names, never its code folder, each at most 16 KB; a Codex call runs read-only from an empty folder); with no provider or at the cap it is a labelled heuristic draft and no call. The model's text is shown as text, for review. Save (`aos workspace set … --expect`) writes only allow-listed frontmatter keys (summary, objectives, next, status, pinned, repo) that changed, keeps the body and every other key, and refuses a file that changed since the draft |
| Links you made inside the vault are followed | Checks are on the vault's paths; a workspace linked to a code folder is read and written through the link, as you set it up | The page cannot create links; a write through one never lands in the runtime's folders, a dependency folder or a dot-path, and a path the disk would read differently from how it is written is refused |
| A second mount of the same data under its own device number (a bind mount such as bindfs, or a network share of the vault's disk) is not recognised as the vault | The vault and the folders the page never reads are known by spelling and by identity (device and inode); a second mount gives the same folders another device number | The page cannot create links or mounts; such a link or mount is yours, made outside the app |
| An https link can carry data out | Notifications link to the web; the browser shows every link it opens | Opening is visible; the page has no network access of its own (`connect-src 'self'`) |
| The wizard downloads and installs third-party tools (Node, uv, the Ollama app, Claude Code, Codex) and runs two of them as part of installing (`claude install`; Ollama opened) | install-import B1: a Mac with nothing on it needs them, and the user should not need Homebrew or a terminal | Each URL, size and SHA-256 is pinned in the app and checked before anything is unpacked; what is unpacked must carry its maker's Developer ID team (codesign) before it is moved or run, and the Ollama app must also pass Gatekeeper; a mismatch deletes the download. Each button says what it downloads, from where, and where it goes, before it runs; the user can stop it. A tool already there at or above its floor is used as it is, and an Ollama the wizard did not install is never replaced. The pins are refreshed by hand before a release, from each maker's published checksums (each pin records where it came from) |
| A login runs in a terminal (`claude auth login`, `codex login`) | Each prints a code to type | The commands are fixed in main and shown before they run, in a terminal the user watches and can stop; the page can only pick one, and only while setup shows |
| A compromised page could start a download, a login, the install or an upgrade, or write the PATH line | They are the wizard's and attach mode's buttons | Each is fixed, allowed only in its state (no install over an attached vault, no PATH line once a vault is attached), and visible as it runs; the page names no URL, command or file |
| The page can read a workspace's git status and diffs, and ask for each host's models and commands | Code's Diff pane (spec 2026-11-09-code-chat C8) and the model menus of Code's composer and Routines (remove-sessions D11; the Sessions tab, its turns and its commit went in 2.9.0) | Needs no write surface. `code:git` takes a terminal and an operation: main picks the folder from that terminal's own working folder (a vault workspace or its linked code folder) and refuses any other place. Its reads (status, diffs) run no program the repository's own config names, nor one a submodule's own config names: no fsmonitor, signature check, filter driver, external diff, textconv or lazy fetch (spaces-redesign §6, code-chat R54, `services/git.ts`). A new file's diff reads only a file or link the status lists as new: never an ignored file, anything under `.git`, a linked folder or a pipe. Nothing commits or pushes. `hosts:catalog` takes only whether to ask the hosts again: main runs only `lib/sessions.js catalog` from the runtime (the `code` surface's rule), which asks each host for its models without calling one, stores no account details and writes `brain/_index/host-catalog.json`. |
| The page can have main follow each agent terminal's conversation, answer an agent's prompt from its card, and save an image it is handed | Code's chat view, its approval cards and the composer's images (spec 2026-11-09-code-chat C1, C4, C7, C13) | The `code` surface (scope `main`: the page gets none of its writes). Main runs only the runtime's `lib/sessions.js mirror` with the surface's rules; the page names a host, a session id and a terminal key, never a path or an argument (the folder and start time are the terminal's, from main). It runs one follower per agent terminal, which ends with the terminal and at quit, and one `--once` read for a past conversation the person opens. The followers write only `brain/_index/code/*.jsonl` and `*.claim.json`, which the page reads. A card's click writes one key, the TUI's own for that choice, and only while the agent runs and its screen, read again first, still shows that prompt; nothing from an ended agent's chat reaches the shell that took over. `code:save-image` takes a type and base64 only: main checks the type, the size (10 MB) and the magic bytes, picks the path under `<userData>/code-images`, creates the file exclusively with mode 0600, and keeps at most 2 GiB or 5,000 files for about three months. On by default since its live check on each host on 2026-11-10 |
| The page can ask main to show a folder dialog and learn the folder picked | Code's Open folder… (spec 2026-11-29-code-sidebar-folders D9) | `code:choose-folder` takes no arguments: the page cannot choose where the dialog opens (main starts it at home) or name a path. Main answers the absolute path the person picked, or nothing on Cancel, and reads and writes nothing. A Code terminal could already start in any existing folder, so the path opens nothing new |

## Review: phase 4 (Electron hardening checklist)

Done for phase 4 against Electron's security checklist (the Dev team's `dev-electron-hardening` audit and its
`dev-electron-ipc` pattern), then by an independent reviewer with no part in building it, who attacked the bridge as a
page with script running in it would. The Evidence column's line numbers were last rechecked against the tree after
1.0.0; packaged checks ran on a release-configured build (`npm run dist:verify`) and the smoke build
(`npm run smoke:packaged`).

| # | Check | Status | Evidence |
|---|---|---|---|
| 1 | Only secure content | pass | `app/src/main/index.ts:342` loads `app://hud/index.html`; `app-scheme.ts` serves only `out/renderer` |
| 2 | No Node integration | pass | `index.ts:304-305` `nodeIntegration: false`, `nodeIntegrationInSubFrames: false`; `sandbox.spec.ts` finds no `require`, `process`, `Buffer` |
| 3 | Context isolation | pass | `index.ts:306` |
| 4 | Sandbox | pass | `index.ts:307`; `sandbox.spec.ts` reads the page's live preferences |
| 5 | Permission requests | pass | `index.ts:336` grants only `clipboard-sanitized-write` |
| 6 | `webSecurity` | pass | on, set explicitly |
| 7 | Content Security Policy | pass | built `out/renderer/index.html`: `script-src 'self'`, no inline script, no `unsafe-eval`, `object-src 'none'`, `connect-src 'self'` |
| 8 | No insecure content | pass | `allowRunningInsecureContent: false` |
| 9, 10 | No experimental or Blink features | pass | not set |
| 11, 12 | `<webview>` | n.a. | `webviewTag: false` |
| 13 | Navigation | pass | `index.ts:329, 334`: every navigation is prevented (an https link goes to the browser) |
| 14 | New windows | pass | `index.ts:320-333`: only the blank tray popover; anything else is denied |
| 15 | `openExternal` | pass | https only (`policy/shell.ts` `externalAllowed`); the menu's one fixed link |
| 16 | A current Electron | pass | 44.5.1, the current release of the current major (phase 5) |
| 17 | IPC sender and arguments | pass | every handler goes through `ipc/trust.ts:33-48`: main window, main frame, `app://hud`, then a zod schema (`ipc/schemas.ts`) |
| 18 | Custom protocol | pass | `app-scheme.ts:39-44`, `protocol.handle` |
| 19 | Fuses | pass | `dist:verify` reads them from the packaged app: `runAsNode` off, `NODE_OPTIONS` off, `--inspect` off, archive integrity on, only from the archive, no `file:` privileges |
| 20 | No Electron APIs exposed | pass | `preload/index.ts:88` exposes named functions only; `sandbox.spec.ts` checks the shape |
| | Secrets in code or history | pass | the repository's privacy gate on every commit and in CI |
| | Injection sinks | pass | no `innerHTML`, `eval` or `new Function` in the page's code; Markdown with raw HTML off, then DOMPurify |
| | Entitlements | pass | `allow-jit`, and `apple-events` with its reason (`electron-builder.yml:52`: a command in the terminal may control another app) |
| | Production dependencies | scope-specific checks required | Audit the root production tree and the independently installed runtime used by CLI/payload builds; the root workspace lock does not govern those standalone installs. Audit the app separately, including its bundled dev-declared dependencies (such as Zod), not only `npm audit --omit=dev`. SDK remediation is package-scoped; remaining dependency advisories are not cleared by this change. Recheck current installed versions and advisory IDs before shipping; the historical zero-audit result is not a current assurance. |
| | Remote debugging of a release | pass | `policy/debug.ts`; `dist:verify` starts the release with `--remote-debugging-port`: it exits 1 before anything listens |

The independent review found no critical or high issue. Its findings, and what became of them:

| Finding | Severity | Outcome |
|---|---|---|
| A recursive remove of a writable folder (`brain`) took the runtime's folders with it | medium | fixed: main never removes a folder (the Files tab sends folders to the Trash), and never moves or trashes `brain/_index`, `brain/scripts` or a folder above them |
| Credential files were refused by name only, inside whole host folders (an IDE lock file there carries a token) | medium | fixed: of the hosts' folders the page reads only `agenticos.json`, skills, agents, commands and prompts; it may list the session folders to find a transcript, never read one |
| Whether a program exists can be asked anywhere by its name (`…/node`) | low | accepted: the node, claude and shell pickers need it, and the answer is one bit about a path ending in a program's name |
| A web page the page wrote could open in the browser | low | fixed: `.html` and `.svg` open only from `brain/_index` (the runtime's proposal pages), else Finder shows them |
| Links already in the vault are followed | note | accepted (above) |
| The debugging switches are a list | note | fixed: `--inspect-wait` added; the inspector fuse is off, which `dist:verify` checks |

**Verdict: SECURED with notes** — 0 critical, 0 high, 0 medium open; 2 low and 1 note accepted, as recorded above.
