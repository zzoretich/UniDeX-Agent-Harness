#!/bin/sh
# Codex-host rehearsal: a fresh HOME, Claude config dir and Codex home, the fake codex CLI and NO claude.
#   1. `aos init --host codex` on a Codex CLI without plugins → the direct wiring; its hook commands run for real
#      (SessionStart conventions, Stop `{}`, UserPromptSubmit context), doctor shows the direct rows.
#   2. The CLI gains plugins; `aos upgrade` moves the host to the agenticos plugin (design 2026-09-23-codex-plugin)
#      and removes every piece of the direct wiring. The plugin's own hooks/hooks.json commands then run for real the
#      way Codex runs them (${PLUGIN_ROOT} set, no AOS_CONFIG: the launcher finds the config itself), and its MCP
#      server answers `initialize` from the plugin folder. Doctor shows the plugin rows.
#   3. uninstall --keep-vault removes the plugin and its marketplace.
# Needs: node >= 20 and npm on PATH, network for `npm install` inside the vendored runtime.
# Run from anywhere: sh cli/rehearsal/codex-host.sh
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
export HOME="$TMP/home" CLAUDE_CONFIG_DIR="$TMP/cfg" CODEX_HOME="$TMP/codex"
mkdir -p "$HOME" "$CLAUDE_CONFIG_DIR" "$CODEX_HOME"
printf 'model = "fake-model"\n' > "$CODEX_HOME/config.toml"
export AOS_NO_CLAUDE=1 AOS_CODEX_BIN="$ROOT/cli/fixtures/fake-codex.sh" FAKE_CODEX_LOG="$TMP/codex.log" FAKE_CODEX_STATE="$TMP/codex-mcp.state"
unset AOS_VAULT BRAIN_VAULT AOS_CONFIG CLAUDE_PROJECT_DIR AOS_HOST AOS_NO_CODEX PLUGIN_ROOT || true
# mandatory-prereqs D6: the install gate needs Ollama present; same seam as first-run.sh. No Obsidian (workbench-app D1).
export AOS_OLLAMA_BIN="$ROOT/cli/fixtures/fake-ollama.sh"
# graphify spec D1: uv is a prerequisite too; the fake installs a fake graphify under the temp HOME.
export AOS_UV_BIN="$ROOT/cli/fixtures/fake-uv.sh"
unset XDG_DATA_HOME || true
VAULT="$TMP/aos"
SKILLS="$HOME/.agents/skills"
PLUGIN="$ROOT/codex-plugin"

# hook_cmd <hooks.json> <event> <name-suffix> — the command of the first entry of <event> ending in <suffix>
hook_cmd() {
  node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const h=d.hooks[process.argv[2]].flatMap(g=>g.hooks).find(h=>h.command.endsWith(process.argv[3])); if(!h) throw new Error("no "+process.argv[3]); process.stdout.write(h.command)' "$1" "$2" "$3"
}
# run_hooks <hooks.json> <tag> — SessionStart conventions, Stop prints exactly {}, UserPromptSubmit injects <brain-context>.
# <tag> keeps the session ids apart: <brain-context> goes only into the first prompt of a session.
run_hooks() {
  echo "{\"session_id\":\"reh-$2-1\",\"hook_event_name\":\"SessionStart\",\"source\":\"startup\"}" | sh -c "$(hook_cmd "$1" SessionStart inject-conventions)" | grep -q '<agenticos-conventions>'
  OUT=$(echo "{\"session_id\":\"reh-$2-1\",\"hook_event_name\":\"Stop\",\"stop_hook_active\":false}" | sh -c "$(hook_cmd "$1" Stop update-session)")
  [ "$OUT" = "{}" ] || { echo "Stop hook printed [$OUT], expected {}"; exit 1; }
  echo "{\"session_id\":\"reh-$2-2\",\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"hi\"}" | sh -c "$(hook_cmd "$1" UserPromptSubmit inject-context)" | grep -q '<brain-context>'
}

echo "== 1. init --host codex, a Codex CLI without plugins (no claude on this machine)"
FAKE_CODEX_NO_PLUGINS=1 node "$ROOT/cli/aos.js" init --host codex --vault "$VAULT" --provider none --persona-json "$ROOT/cli/fixtures/persona.json" --yes

echo "== what init wrote: the direct wiring"
[ -f "$CODEX_HOME/hooks.json" ]
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const ev = Object.keys(d.hooks);
if (ev.join(",") !== "SessionStart,UserPromptSubmit,PreToolUse,PostToolUse,Stop,SessionEnd") throw new Error("events: " + ev);
for (const e of ev) for (const g of d.hooks[e]) for (const h of g.hooks) if (!/^env AOS_HOST=codex /.test(h.command)) throw new Error("foreign command: " + h.command);
for (const g of d.hooks.SessionEnd) for (const h of g.hooks) if (h.timeout !== 3) throw new Error("SessionEnd timeout " + h.timeout);
' "$CODEX_HOME/hooks.json"
grep -q '^mcp add agenticos --env AOS_CONFIG=' "$FAKE_CODEX_LOG"
[ -f "$FAKE_CODEX_STATE" ]
echo "== the direct registration approves the eight acting computer tools in config.toml (agent-computer D33), and the agent tools, identity forwarding, timeout and marker are all there (agents-chat)"
for t in open click type key scroll tab nav hover; do
  grep -A1 "^\[mcp_servers\.agenticos\.tools\.computer_$t\]\$" "$CODEX_HOME/config.toml" | grep -q '^approval_mode = "approve"$' ||
    { echo "config.toml does not approve computer_$t"; cat "$CODEX_HOME/config.toml"; exit 1; }
done
if grep -q 'computer_\(status\|snapshot\|screenshot\|wait\|console\)\]' "$CODEX_HOME/config.toml"; then echo "a look tool got an approval table"; exit 1; fi
grep -q '^model = "fake-model"$' "$CODEX_HOME/config.toml"
node -e '
const gaps = require(process.argv[2]).mcpGaps(require("fs").readFileSync(process.argv[1], "utf8"));
if (gaps.length) throw new Error("config.toml lacks " + gaps.join("; "));
' "$CODEX_HOME/config.toml" "$ROOT/cli/codex-host.js"
[ -f "$SKILLS/wrap/SKILL.md" ] && [ -f "$SKILLS/remember/SKILL.md" ] && [ -f "$SKILLS/recall/SKILL.md" ]
! grep -q 'CLAUDE_PLUGIN_ROOT' "$SKILLS/wrap/SKILL.md"
grep -q 'mcp__agenticos__wrap_session' "$SKILLS/wrap/SKILL.md"
grep -q 'generated by `aos init --host codex`' "$SKILLS/remember/SKILL.md"
node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (!c.hosts || c.hosts.codex.enabled !== true || c.hosts.claude.enabled !== false) throw new Error("hosts: " + JSON.stringify(c.hosts));
if (!c.hosts.codex.bin) throw new Error("codex bin not recorded");
if (c.hosts.codex.install !== "direct") throw new Error("install: " + c.hosts.codex.install);
' "$CLAUDE_CONFIG_DIR/agenticos.json"
[ ! -e "$CLAUDE_CONFIG_DIR/plugins" ] || { echo "the Claude plugin path was touched on a codex-only install"; exit 1; }

echo "== the direct hook commands run for real"
run_hooks "$CODEX_HOME/hooks.json" direct
echo "== the injection logged the memories it carried, tagged codex (brain-hub D9)"
INJ='"host":"codex","how":"injected","path":"brain/memory/user/profile.md"'
grep -q "$INJ" "$VAULT/brain/_index/memory-usage.jsonl"

echo "== doctor (direct codex rows, no claude rows)"
DOC=$(FAKE_CODEX_NO_PLUGINS=1 node "$ROOT/cli/aos.js" doctor)
echo "$DOC"
echo "$DOC" | grep -q '^ok    codex CLI'
echo "$DOC" | grep -q '^ok    codex login'
echo "$DOC" | grep -q '^ok    codex hooks'
echo "$DOC" | grep -q '^ok    codex MCP declared'
echo "$DOC" | grep -q '^ok    codex skills'
echo "$DOC" | grep -q 'all checks passed'
! echo "$DOC" | grep -q 'claude CLI'
! echo "$DOC" | grep -q 'plugin installed'

echo "== 2. the Codex CLI now installs plugins: aos upgrade moves the host to the agenticos plugin"
UP=$(node "$ROOT/cli/aos.js" upgrade --from-local "$ROOT")
echo "$UP"
echo "$UP" | grep -q 'direct wiring removed (6 hook entries, the MCP registration, 29 skills)'
echo "$UP" | grep -q 'open codex, run /hooks'
grep -q "^plugin marketplace add $ROOT --json\$" "$FAKE_CODEX_LOG"
grep -q '^plugin add agenticos@agenticos-workbench --json$' "$FAKE_CODEX_LOG"
[ ! -e "$CODEX_HOME/hooks.json" ]
[ ! -e "$SKILLS/wrap" ] && [ ! -e "$SKILLS/remember" ]
[ ! -e "$FAKE_CODEX_STATE" ]
node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if (c.hosts.codex.install !== "plugin") throw new Error("install: " + c.hosts.codex.install)' "$CLAUDE_CONFIG_DIR/agenticos.json"
echo "== the direct registration left with its approvals; the plugin's own server entry approves the acting computer tools and the agent tools that write, and forwards the agent's identity (agent-computer D33, agents-chat)"
if grep -q 'mcp_servers\.agenticos' "$CODEX_HOME/config.toml"; then echo "config.toml still has the direct registration's tables"; cat "$CODEX_HOME/config.toml"; exit 1; fi
node -e '
const [file, root] = process.argv.slice(1);
const s = JSON.parse(require("fs").readFileSync(file, "utf8")).mcpServers.agenticos;
// The lists cli/codex-host.js approves and forwards, read from the runtime it reads them from: never a second copy here.
const rt = (rel) => require(require("path").join(root, "brain", "scripts", rel));
const { COMPUTER_TOOLS, COMPUTER_LOOK } = rt("sdk/computer-tools.js");
const want = [...COMPUTER_TOOLS.filter((t) => !COMPUTER_LOOK.includes(t)), ...rt("sdk/lib/agent-tools.js").CODEX_APPROVED];
if (JSON.stringify(s.tools) !== JSON.stringify(Object.fromEntries(want.map((t) => [t, { approval_mode: "approve" }])))) throw new Error("plugin tools: " + Object.keys(s.tools || {}).join(","));
if (!s.env || s.env.AOS_MCP_IDENTITY !== "1") throw new Error("plugin env: " + JSON.stringify(s.env));
const unforwarded = rt("lib/agent-ask.js").AGENT_ENV_VARS.filter((v) => !(s.env_vars || []).includes(v));
if (unforwarded.length) throw new Error("plugin env_vars lacks " + unforwarded.join(","));
if (s.tool_timeout_sec !== 3660) throw new Error("plugin tool_timeout_sec: " + s.tool_timeout_sec);
console.log("plugin entry ok: " + want.length + " approved tools (" + want.join(",") + "), marker, " + s.env_vars.length + " env_vars, tool_timeout_sec " + s.tool_timeout_sec);
' "$PLUGIN/.mcp.json" "$ROOT"

echo "== the plugin's hook commands run for real, the way Codex runs them (\${PLUGIN_ROOT}, no AOS_CONFIG)"
PLUGIN_ROOT="$PLUGIN" run_hooks "$PLUGIN/hooks/hooks.json" plugin
[ "$(grep -c "$INJ" "$VAULT/brain/_index/memory-usage.jsonl")" -ge 2 ] || { echo "the plugin's injection logged no codex row"; exit 1; }

echo "== the plugin's MCP server answers initialize from the plugin folder"
node -e '
const { spawn } = require("child_process");
const env = { ...process.env, AOS_HOST: "codex" }; delete env.AOS_CONFIG;
const child = spawn("sh", ["./bin/aos", "mcp-server"], { cwd: process.argv[1], env, stdio: ["pipe", "pipe", "inherit"] });
const fail = (m) => { try { child.kill(); } catch {} console.error(m); process.exit(1); };
const timer = setTimeout(() => fail("no initialize reply within 20 s"), 20000);
let buf = "";
child.stdout.on("data", (d) => {
  buf += d; const i = buf.indexOf("\n"); if (i < 0) return;
  const name = ((JSON.parse(buf.slice(0, i)).result || {}).serverInfo || {}).name;
  clearTimeout(timer); child.kill();
  if (name !== "agenticos") fail("serverInfo.name=" + name); else process.exit(0);
});
child.on("exit", (c) => fail("mcp-server exited " + c + " before answering"));
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rehearsal", version: "0" } } }) + "\n");
' "$PLUGIN"

echo "== doctor (plugin rows)"
DOC=$(node "$ROOT/cli/aos.js" doctor)
echo "$DOC"
echo "$DOC" | grep -q '^ok    codex plugin *agenticos@agenticos-workbench'
echo "$DOC" | grep -q '^warn  codex hooks trusted *0 of 18'
echo "$DOC" | grep -q '^ok    codex MCP declared *agenticos from the plugin'
echo "$DOC" | grep -q '^ok    persona runner *codex'
echo "$DOC" | grep -q '^ok    routines runner *codex'
echo "$DOC" | grep -q 'all checks passed'
! echo "$DOC" | grep -q 'codex direct wiring'
! echo "$DOC" | grep -q 'claude CLI'

echo "== a persona duty runs through codex exec (dry-run)"
if [ -f "$VAULT/persona/duties/sitrep.md" ]; then
  DRY=$(sh "$VAULT/brain/scripts/persona/run-duty.sh" sitrep --dry-run)
  echo "$DRY" | head -1 | grep -q 'fake-codex.sh$'
  echo "$DRY" | grep -q '^workspace-write$'
  ! echo "$DRY" | grep -q -- '--max-budget-usd'
else
  echo "   (no sitrep duty in this vault; skipped)"
fi

echo "== status names the codex host and its install"
STATUS=$(node "$ROOT/cli/aos.js" status)
echo "$STATUS" | grep -q '^codex .* install=plugin$'
echo "$STATUS" | grep -q '^hosts      codex$'

echo "== the graph's semantic pass runs through codex exec behind the claude shim (no claude on this machine)"
# This vault runs with provider none (no model calls); an explicit `semantic on` is the documented override.
node "$ROOT/cli/aos.js" graph semantic on > /dev/null
GS=$(FAKE_CODEX_REPLY='{"nodes":[],"edges":[]}' node "$ROOT/cli/aos.js" graph build --semantic --yes)
echo "$GS"
echo "$GS" | grep -q "notes' text to Codex ("
grep -q '"feature":"graph:semantic","provider":"codex"' "$VAULT/brain/_index/provider-spend.jsonl"
node "$ROOT/cli/aos.js" graph semantic auto > /dev/null

echo "== a plain upgrade from the vault's own launcher (no claude, no --from-local) finds the checkout through the Codex marketplace"
UP2=$(node "$VAULT/brain/scripts/cli/aos.js" upgrade)
echo "$UP2" | grep -q "from $ROOT (v"
grep -q '^plugin marketplace list --json$' "$FAKE_CODEX_LOG"

echo "== status line on Codex: a built-in footer preset, what needs you at session start, uninstall restores config.toml"
cp "$CODEX_HOME/config.toml" "$TMP/config.before"
sh "$VAULT/brain/scripts/bin/aos" statusline install | tee "$TMP/statusline.txt"
grep -q '^codex   footer preset written to .*config.toml' "$TMP/statusline.txt"
! grep -q '^claude' "$TMP/statusline.txt"
grep -q '^status_line = \["model-with-reasoning", ' "$CODEX_HOME/config.toml"
mkdir -p "$VAULT/persona/teams/reh"
printf -- '---\nid: reh\nmembers:\n  - id: lead\n---\n' > "$VAULT/persona/teams/reh/TEAM.md"
printf '{"schema":1,"ts":"2026-09-28T10:00:00Z","id":"reh-01","stage":"ship","status":"gate","gate":{"name":"ship","state":"pending"}}\n' > "$VAULT/persona/teams/reh/board.jsonl"
rm -f "$VAULT/brain/_index/statusline.json"
# The plugin's own SessionStart hook, the way Codex runs it.
PLUGIN_ROOT="$PLUGIN" AOS_NO_SPAWN=1 sh -c "$(hook_cmd "$PLUGIN/hooks/hooks.json" SessionStart update-notice)" | tee "$TMP/notice.txt"
grep -q '^AgenticOS: 1 gate needs you (reh-01 ship)' "$TMP/notice.txt" || { echo "no needs-you line at session start"; exit 1; }
node "$ROOT/cli/aos.js" doctor | grep -q '^ok    codex footer *built-in items'
sh "$VAULT/brain/scripts/bin/aos" statusline uninstall | grep -q '^codex   removed$'
cmp -s "$CODEX_HOME/config.toml" "$TMP/config.before" || { echo "config.toml was not restored byte for byte"; exit 1; }
rm -rf "$VAULT/persona/teams/reh"

echo "== Spaces counts a Codex session started in a workspace, titled from session_index.jsonl (spaces-redesign D20, D25)"
# A rollout as Codex writes it (sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, session_meta first), and the thread name
# Codex appends to session_index.jsonl when a thread is named.
AOS="$VAULT/brain/scripts/bin/aos"
sh "$AOS" workspace new reh-codex > /dev/null
WS=$(cd "$VAULT/workspaces/reh-codex" && pwd -P)
SID=0199a1b2-0000-4000-8000-0000000000aa
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
DAYDIR="$CODEX_HOME/sessions/$(date -u +%Y/%m/%d)"
ROLLOUT="$DAYDIR/rollout-$(date -u +%Y-%m-%dT%H-%M-%S)-$SID.jsonl"
mkdir -p "$DAYDIR"
printf '{"timestamp":"%s","type":"session_meta","payload":{"id":"%s","timestamp":"%s","cwd":"%s","originator":"codex_cli_rs","source":"cli"}}\n' \
  "$NOW" "$SID" "$NOW" "$WS" > "$ROLLOUT"
printf '{"timestamp":"%s","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Plan the rehearsal workspace"}]}}\n' \
  "$NOW" >> "$ROLLOUT"
printf '{"id":"%s","thread_name":"Rehearsal thread","updated_at":"%s"}\n' "$SID" "$NOW" >> "$CODEX_HOME/session_index.jsonl"
AOS_DETACHED=1 sh "$AOS" scan-vault --quiet
sh "$AOS" workspace list --json > "$TMP/workspaces.json"
node -e '
const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const w = j.workspaces.find((x) => x.name === "reh-codex");
const s = w && w.sessions;
if (!s || !(s.codex >= 1)) throw new Error("reh-codex sessions: " + JSON.stringify(s));
const r = (s.recent || []).find((x) => x.id === process.argv[2] && x.host === "codex");
if (!r || r.title !== "Rehearsal thread" || r.titleSource !== "index") throw new Error("recent row: " + JSON.stringify(r));
' "$TMP/workspaces.json" "$SID"

echo "== PR 3's verbs through the launcher the Codex skills fall back to (spaces-redesign D27, D17, D18)"
# `which` names the workspace from its folder, and none at the vault root; it writes nothing.
(cd "$WS" && sh "$PLUGIN/bin/aos" workspace which --json) | grep -q '"name": "reh-codex"'
(cd "$VAULT" && sh "$PLUGIN/bin/aos" workspace which --json) | grep -q '"name": null'
sh "$PLUGIN/bin/aos" workspace set reh-codex --set '{"pinned":true}' --expect none --json | grep -q '"written": true'
grep -q '^pinned: true$' "$WS/workspace.md"
sh "$PLUGIN/bin/aos" workspace new reh-throwaway --json > /dev/null
sh "$PLUGIN/bin/aos" workspace archive reh-throwaway --json | grep -q '"archivedAs": "_archive/reh-throwaway"'
[ -d "$VAULT/workspaces/_archive/reh-throwaway" ] && [ ! -e "$VAULT/workspaces/reh-throwaway" ]
sh "$PLUGIN/bin/aos" workspace restore reh-throwaway --json | grep -q '"path": "workspaces/reh-throwaway"'
[ -d "$VAULT/workspaces/reh-throwaway" ]

echo "== 3. uninstall --keep-vault removes the plugin and its marketplace"
OUT=$(node "$ROOT/cli/aos.js" uninstall --keep-vault --yes)
echo "$OUT"
echo "$OUT" | grep -q '^codex plugin removed: plugin removed · marketplace removed$'
grep -q '^plugin remove agenticos@agenticos-workbench$' "$FAKE_CODEX_LOG"
grep -q '^plugin marketplace remove agenticos-workbench$' "$FAKE_CODEX_LOG"
[ ! -e "$FAKE_CODEX_STATE.plugin" ] && [ ! -e "$FAKE_CODEX_STATE.mkt" ]
[ ! -e "$CODEX_HOME/hooks.json" ]
[ -f "$VAULT/MEMORY.md" ]
[ ! -e "$CLAUDE_CONFIG_DIR/agenticos.json" ]
[ ! -e "$HOME/.local/share/agenticos/graphify" ] || { echo "graphify tool dir left behind"; exit 1; }
echo REHEARSAL-OK
