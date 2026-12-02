import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire } from "module";
import {
  AGENT_CLI, LIST_ARGS, RESERVED_IDS, BUILT_IN_NAMES, agentRunner, sendArgs, decideArgs, setWorkdirsArgs, stopArgs, newAgentArgs, attachArgs,
  attachCommand, agentIdFrom, GROUP_ID_RE, groupSendArgs, newGroupArgs, groupAddArgs, groupRemoveArgs, groupIdFrom,
  agentFailure, surfaceOffLine, NO_AGENT_NEW, NO_GROUP_NEW,
} from "./agentWriter";
import { parseLive } from "./agentThreads";

// What the Agents tab runs (spec 2026-11-29-agents-chat §4.7): `aos agent` through the agent-chat surface, which admits
// each verb in one form and order (app/src/shared/surfaces.ts; its own test checks these builders against the rules).
const REPO = path.resolve(__dirname, "../../..");
const req = createRequire(__filename);
const AR = req(path.join(REPO, "brain/scripts/lib/agent-run.js"));
const AX = req(path.join(REPO, "brain/scripts/lib/agent-translate.js"));
const ST = req(path.join(REPO, "brain/scripts/lib/skill-translate.js"));
const FIXTURE = path.resolve(__dirname, "fixtures/agents-vault");
const LF = String.fromCharCode(10);
const HEX = "0f".repeat(32);

test("argv builders deep-equal the surface's shapes (agent-chat, Task 7)", () => {
  assert.equal(AGENT_CLI, "brain/scripts/agent.js");
  assert.deepEqual(LIST_ARGS, ["list", "--json"]);
  assert.deepEqual(sendArgs("assistant", `Two lines:${LF}- one${LF}- two`), ["send", "assistant", "--", `Two lines:${LF}- one${LF}- two`]);
  assert.deepEqual(sendArgs("persona", "--not a flag"), ["send", "persona", "--", "--not a flag"]);
  assert.deepEqual(sendArgs("assistant", "x".repeat(8000)), ["send", "assistant", "--", "x".repeat(8000)]);
  assert.deepEqual(sendArgs("assistant", `  hello${LF}  `), ["send", "assistant", "--", "hello"], "the box's surrounding white space is not the message");
  assert.deepEqual(decideArgs("assistant", "c_abc123", "allow"), ["decide", "assistant", "c_abc123", "allow"]);
  assert.deepEqual(decideArgs("persona", "c_mi3k0a1b2c3d", "deny"), ["decide", "persona", "c_mi3k0a1b2c3d", "deny"]);
  assert.deepEqual(decideArgs("assistant", "c_abc123", "always", { rule: "Bash(git status --short)" }), ["decide", "assistant", "c_abc123", "always", "--rule", "Bash(git status --short)"]);
  assert.deepEqual(decideArgs("assistant", "c_abc123", "always", { rule: "mcp__mail__search" }), ["decide", "assistant", "c_abc123", "always", "--rule", "mcp__mail__search"]);
  // an instructions or routine card's Allow names the SHA-256 of the text the card rendered
  assert.deepEqual(decideArgs("assistant", "c_abc123", "allow", { expect: HEX }), ["decide", "assistant", "c_abc123", "allow", "--expect", HEX]);
  assert.deepEqual(setWorkdirsArgs("assistant", ["persona/assistant"]), ["set", "assistant", "--workdirs", "persona/assistant"]);
  assert.deepEqual(setWorkdirsArgs("assistant", ["notes/reading list", "persona/assistant/drafts"]), ["set", "assistant", "--workdirs", "notes/reading list,persona/assistant/drafts"]);
  assert.deepEqual(setWorkdirsArgs("assistant", []), ["set", "assistant", "--workdirs", ""]);
  assert.deepEqual(setWorkdirsArgs("assistant", [" notes ", "", "notes", "drafts/", "\u00A0inbox\t"]), ["set", "assistant", "--workdirs", "notes,drafts,inbox"], "trimmed as the runtime trims, each once, no trailing slash");
  assert.deepEqual(stopArgs("assistant"), ["stop", "assistant"]);
  assert.deepEqual(newAgentArgs("penny", "Penny", "codex"), ["new", "penny", "--name", "Penny", "--host", "codex"]);
  assert.deepEqual(newAgentArgs("penny", "Penny Lane"), ["new", "penny", "--name", "Penny Lane"]);
  assert.deepEqual(newAgentArgs("penny", "  Penny  ", null), ["new", "penny", "--name", "Penny"]);
  assert.deepEqual(attachArgs("assistant"), ["attach", "assistant"]);
});

test("argv builders never build what the surface refuses: they throw instead", () => {
  const no: [string, () => unknown][] = [
    // send: one message of 1 to 8000 characters, for an agent id
    ["empty", () => sendArgs("assistant", "")], ["blank", () => sendArgs("assistant", ` ${LF}\t`)], ["8001", () => sendArgs("assistant", "x".repeat(8001))],
    ["dash id", () => sendArgs("-x", "hi")], ["path id", () => sendArgs("../x", "hi")], ["empty id", () => sendArgs("", "hi")],
    // decide: a card id, allow or deny, always only with its rule, --expect only with allow
    ["maybe", () => decideArgs("assistant", "c_abc123", "maybe" as never)], ["always, no rule", () => decideArgs("assistant", "c_abc123", "always")],
    ["allow with a rule", () => decideArgs("assistant", "c_abc123", "allow", { rule: "Read" })],
    ["a rule on two lines", () => decideArgs("assistant", "c_abc123", "always", { rule: `Bash(ls${LF}rm -rf x)` })],
    ["a dash rule", () => decideArgs("assistant", "c_abc123", "always", { rule: "-x" })],
    ["path card", () => decideArgs("assistant", "../../x", "allow")], ["upper card", () => decideArgs("assistant", "c_ABC123", "allow")],
    ["short card", () => decideArgs("assistant", "c_abc", "allow")], ["long card", () => decideArgs("assistant", `c_${"a".repeat(33)}`, "allow")],
    ["upper hex", () => decideArgs("assistant", "c_abc123", "allow", { expect: "0F".repeat(32) })], ["63 hex", () => decideArgs("assistant", "c_abc123", "allow", { expect: "0".repeat(63) })],
    ["deny with expect", () => decideArgs("assistant", "c_abc123", "deny", { expect: HEX })],
    ["always with expect", () => decideArgs("assistant", "c_abc123", "always", { rule: "Read", expect: HEX })],
    // set: vault-relative folders, no . or .. segment, none led by / ~ or -, no comma or line break in a name
    ["..", () => setWorkdirsArgs("assistant", ["../x"])], ["inner ..", () => setWorkdirsArgs("assistant", ["notes/../../x"])], ["bare ..", () => setWorkdirsArgs("assistant", [".."])],
    ["absolute", () => setWorkdirsArgs("assistant", ["/abs/x"])], ["home", () => setWorkdirsArgs("assistant", ["~/x"])], ["dot", () => setWorkdirsArgs("assistant", ["./notes"])],
    ["dash", () => setWorkdirsArgs("assistant", ["-notes"])], ["comma", () => setWorkdirsArgs("assistant", ["a,b"])], ["line break", () => setWorkdirsArgs("assistant", [`notes${LF}x`])],
    ["only a slash", () => setWorkdirsArgs("assistant", ["/"])],
    // new: an id new accepts, a name on one line, the host one of the two
    ["name on two lines", () => newAgentArgs("penny", `Pen${LF}ny`)], ["dash name", () => newAgentArgs("penny", "-dash")], ["no name", () => newAgentArgs("penny", "  ")],
    ["61 chars", () => newAgentArgs("penny", "x".repeat(61))], ["cursor", () => newAgentArgs("penny", "Penny", "cursor" as never)],
    ["dash id", () => newAgentArgs("-penny", "Penny")], ["upper id", () => newAgentArgs("Penny", "Penny")], ["reserved", () => newAgentArgs("persona", "Chief")],
    ["runtime folder", () => newAgentArgs("teams", "Teams")], ["built-in", () => newAgentArgs("explore", "Explore")],
    // the rest
    ["stop", () => stopArgs("../x")], ["attach", () => attachArgs("-x")],
  ];
  for (const [why, f] of no) assert.throws(f, Error, why);
});

test("agentIdFrom: a name gives an id new accepts, never a reserved, built-in or empty one (the runtime's rules)", () => {
  assert.equal(agentIdFrom("Penny"), "penny");
  assert.equal(agentIdFrom("Penny Lane"), "penny-lane");
  assert.equal(agentIdFrom("  --My_Agent!! "), "my-agent");
  assert.equal(agentIdFrom("Ünïcode Ünit"), "unicode-unit");
  assert.equal(agentIdFrom("Research 2"), "research-2");
  assert.equal(agentIdFrom("IDENTITY.md"), "identity-md");
  for (const n of ["", "   ", "日本", "!!!", "Persona", "Teams", "agents", "Groups", "Duties", "skills", "Routines", "Plan", "Explorer", "general purpose", "Default"]) {
    assert.equal(agentIdFrom(n), null, n);
  }
  assert.ok((agentIdFrom("a".repeat(100)) ?? "").length <= 64);
  // the runtime's lists, and its id rule, hold for every id it gives
  assert.deepEqual([...RESERVED_IDS].sort(), [...AR.RESERVED_IDS].sort());
  assert.deepEqual([...BUILT_IN_NAMES].sort(), [...AX.RESERVED.claude, ...AX.RESERVED.codex].sort());
  for (const n of ["Penny", "Penny Lane", "My_Agent", "a.b.c", "x-", "-x", "Ünïcode", "Research 2", "a".repeat(100), "IDENTITY.md", "playbook md"]) {
    const id = agentIdFrom(n);
    assert.ok(id, n);
    assert.equal(ST.codexName(id), id, `${n}: lowercase letters, digits and hyphens`);
    assert.doesNotThrow(() => AR.checkId(id), n);
    assert.equal(AR.RESERVED_IDS.includes(id), false, n);
    assert.doesNotThrow(() => newAgentArgs(id, "Agent"), n);
  }
});

test("attachCommand: agent.js attach in the vault this tab shows, never the terminal's own aos config", () => {
  assert.equal(attachCommand("assistant", "/v/two", "/opt/node"), "AOS_VAULT='/v/two' '/opt/node' '/v/two/brain/scripts/agent.js' 'attach' 'assistant'");
  assert.equal(attachCommand("persona", "/v/it's", "/opt/node"), "AOS_VAULT='/v/it'\\''s' '/opt/node' '/v/it'\\''s/brain/scripts/agent.js' 'attach' 'persona'");
  assert.throws(() => attachCommand("-x", "/v", "/opt/node"));
});

test("the runner drives the real agent.js: list --json reads into the list's live state", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aos-agent-writer-"));
  const vault = path.join(base, "vault");
  fs.cpSync(FIXTURE, vault, { recursive: true });
  const configDir = path.join(base, "config");
  // a queued input behind no lock: the control folder outside the vault (agent-threads.js approvalDir)
  const ctl = path.join(configDir, "agenticos-agents", "assistant");
  fs.mkdirSync(ctl, { recursive: true });
  fs.writeFileSync(path.join(ctl, "state.json"), JSON.stringify({ schema: 1, sessions: { direct: { host: "claude", id: "s_a1" } }, queue: [{ kind: "user", from: "user", row: "r_a9" }], held: null }));
  fs.writeFileSync(path.join(ctl, "agent.json"), JSON.stringify({ schema: 1, workdirs: ["notes"] }));
  // Its last 7 days of turns come from runs.jsonl, beside agent.json (Task 13 F3): one end row today, one long ago.
  fs.writeFileSync(path.join(ctl, "runs.jsonl"), [
    JSON.stringify({ schema: 1, ts: new Date().toISOString(), run: "run_1", agent: "assistant", host: "claude", usd: 0.3, status: "ok" }),
    JSON.stringify({ schema: 1, ts: "2020-01-01T00:00:00.000Z", run: "run_0", agent: "assistant", host: "claude", usd: 5, status: "ok" }),
  ].join("\n") + "\n");
  const runner = agentRunner({ node: process.execPath, vault, configDir, cli: path.join(REPO, AGENT_CLI), env: { CLAUDE_CONFIG_DIR: path.join(base, "claude"), CODEX_HOME: path.join(base, "codex") } });
  const r = await runner.json<unknown>(LIST_ARGS);
  assert.equal(r.code, 0, r.stderr);
  const live = parseLive(r.json);
  assert.deepEqual([...live.keys()], ["assistant", "dev-lead", "gone", "persona", "researcher"]);
  assert.deepEqual(live.get("assistant"), {
    id: "assistant", running: false, run: null, held: false, queued: 1, queuedBy: { direct: 1 }, queuedDirect: 1, workdirs: ["notes"], sessionHost: "claude", last: { id: "c_mi3k0a1b2c", kind: "card", ts: "2026-11-27T08:00:00.000Z" },
    // behind no lock and no spawn marker, nothing runs it: the runtime says stalled (final review F9), and reaps nothing
    starting: false, stalled: true,
    weekUsd: 0.3, weekRuns: 1,
  });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctl, "state.json"), "utf8")).queue.length, 1, "list --json drained nothing");
  assert.deepEqual(live.get("dev-lead")?.last, { id: "r_d1", kind: "team", ts: "2026-11-27T14:30:00.000Z" });
  assert.equal(live.get("gone")?.sessionHost, null);
});

test("group chats' argv (rulings H2-H4) deep-equal the surface's forms: send --group from the user, group new [--members], add and remove; anything else throws", () => {
  assert.deepEqual(groupSendArgs("crew", `  @assistant two lines:${LF}here  `), ["send", "--group", "crew", "--from", "user", "--", `@assistant two lines:${LF}here`]);
  assert.deepEqual(groupSendArgs("crew-2", "--not a flag"), ["send", "--group", "crew-2", "--from", "user", "--", "--not a flag"]);
  assert.deepEqual(newGroupArgs("crew", " The crew ", []), ["group", "new", "crew", "--name", "The crew"]);
  assert.deepEqual(newGroupArgs("crew", "The crew", ["assistant", "researcher", "assistant"]), ["group", "new", "crew", "--name", "The crew", "--members", "assistant,researcher"]);
  assert.deepEqual(groupAddArgs("crew", "penny"), ["group", "add", "crew", "penny"]);
  assert.deepEqual(groupRemoveArgs("crew", "assistant"), ["group", "remove", "crew", "assistant"]);
  assert.ok(GROUP_ID_RE.test("crew-2") && !GROUP_ID_RE.test("Crew") && !GROUP_ID_RE.test("-crew") && !GROUP_ID_RE.test(`c${"x".repeat(64)}`));
  const no: [string, () => unknown][] = [
    ["empty", () => groupSendArgs("crew", " ")], ["8001", () => groupSendArgs("crew", "x".repeat(8001))], ["upper group", () => groupSendArgs("Crew", "hi")],
    ["dash group", () => groupSendArgs("-crew", "hi")], ["path group", () => groupSendArgs("../crew", "hi")],
    ["no name", () => newGroupArgs("crew", " ", [])], ["two-line name", () => newGroupArgs("crew", `Two${LF}lines`, [])], ["dash name", () => newGroupArgs("crew", "-x", [])],
    ["61 chars", () => newGroupArgs("crew", "x".repeat(61), [])], ["dash member", () => newGroupArgs("crew", "Crew", ["-a"])], ["comma member", () => newGroupArgs("crew", "Crew", ["a,b"])],
    ["the lead as a member", () => newGroupArgs("crew", "Crew", ["persona"])], ["everyone as a member", () => groupAddArgs("crew", "everyone")],
    ["add the lead", () => groupAddArgs("crew", "persona")], ["remove the lead", () => groupRemoveArgs("crew", "persona")], ["add a,b", () => groupAddArgs("crew", "a,b")],
    ["reserved group", () => newGroupArgs("everyone", "Everyone", [])], ["persona group", () => newGroupArgs("persona", "P", [])],
  ];
  for (const [what, f] of no) assert.throws(f, /./, what);
});

test("groupIdFrom: a group's name gives an id group new takes (lowercase words joined by -), never a reserved or empty one", () => {
  assert.equal(groupIdFrom("The Crew"), "the-crew");
  assert.equal(groupIdFrom("  Café  Crew! "), "cafe-crew");
  assert.equal(groupIdFrom("x".repeat(80)), "x".repeat(64));
  for (const n of ["", "   ", "🚀", "Everyone", "persona", "Groups", "agents"]) assert.equal(groupIdFrom(n), null, n);
  for (const id of RESERVED_IDS.filter((r) => GROUP_ID_RE.test(r))) assert.equal(groupIdFrom(id), null, `reserved ${id}`);
  // the runtime's own rules: lowercase letters, digits and hyphens, an agent id's shape
  for (const n of ["The Crew", "ops 2", "Field-Research"]) {
    const id = groupIdFrom(n)!;
    assert.equal(ST.codexName(id), id);
    assert.ok(!AR.RESERVED_IDS.includes(id));
  }
});

test("a refusal by the app's surface is one line naming the command for a terminal, for every verb (T8)", () => {
  const off = { code: 1, stdout: "", stderr: "", error: "refused: no write surface that allows it is on" } as never;
  const line = (args: string[], verb?: string) => agentFailure(off, verb, args);
  assert.equal(line(["stop", "assistant"]), "Agent chat is off in this app. In a terminal: aos agent stop assistant");
  assert.equal(line(["decide", "assistant", "c_mi3k0a1b2c", "deny"]), "Agent chat is off in this app. In a terminal: aos agent decide assistant c_mi3k0a1b2c deny");
  assert.equal(line(["decide", "assistant", "c_mi3k0a1b2c", "always", "--rule", "Bash(git status)"]), "Agent chat is off in this app. In a terminal: aos agent decide assistant c_mi3k0a1b2c always --rule 'Bash(git status)'");
  assert.equal(line(["decide", "assistant", "c_mi3k0a1b2c", "allow", "--expect", HEX]), `Agent chat is off in this app. In a terminal: aos agent decide assistant c_mi3k0a1b2c allow --expect ${HEX}`);
  assert.equal(line(["set", "assistant", "--workdirs", "workspaces/my app,docs"]), "Agent chat is off in this app. In a terminal: aos agent set assistant --workdirs 'workspaces/my app,docs'");
  assert.equal(line(["group", "add", "crew", "researcher"]), "Agent chat is off in this app. In a terminal: aos agent group add crew researcher");
  // A message is quoted, on one line, and a body past 40 characters is cut with "…" (never the whole text).
  assert.equal(line(["send", "assistant", "--", "Archive the newsletters"]), "Agent chat is off in this app. In a terminal: aos agent send assistant -- 'Archive the newsletters'");
  const long = "Please archive every newsletter from last week and then summarise what is left in my inbox";
  const cut = line(["send", "--group", "crew", "--from", "user", "--", long]);
  assert.equal(cut, "Agent chat is off in this app. In a terminal: aos agent send --group crew --from user -- 'Please archive every newsletter from la…'");
  assert.ok(!cut.includes("summarise"));
  assert.equal(surfaceOffLine(["send", "assistant", "--", `a${LF}b${LF}${"x".repeat(60)}`]).split(LF).length, 1, "one line");
  assert.equal(surfaceOffLine(["send", "assistant", "--", "x".repeat(40)]).endsWith(` -- ${"x".repeat(40)}`), true, "40 characters are kept whole");
  assert.equal(surfaceOffLine(["send", "assistant", "--", "x".repeat(41)]).endsWith(` -- '${"x".repeat(39)}…'`), true, "41 are cut to 39 and …");
  // new and group keep their own forms (placeholders, never the name typed); anything that is not a surface refusal is as before.
  assert.equal(line(["new", "penny", "--name", "Penny"], "new"), NO_AGENT_NEW);
  assert.equal(line(["group", "new", "crew", "--name", "Crew"], "group"), NO_GROUP_NEW);
  assert.equal(agentFailure({ code: 1, stdout: "", stderr: "agent: refused: not now\n" } as never, undefined, ["stop", "assistant"]), "not now");
  assert.equal(agentFailure(off), "could not run aos agent: refused: no write surface that allows it is on");
});
