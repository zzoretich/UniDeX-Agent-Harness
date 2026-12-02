'use strict';
/**
 * agent-tools.js — the Agents chat's MCP tools (spec 2026-11-29-agents-chat §4.3, §4.4, D11, D22, D24, D25, D31).
 * Registered by sdk/mcp-server.js beside the computer tools, in the same style: registerAgentTools(server, z, { vault, env }).
 *
 *   approve {tool_name, input, tool_use_id}  →  text JSON {"behavior":"allow","updatedInput":{…}} or
 *     {"behavior":"deny","message":"…"}, Claude Code's permission-prompt-tool contract. A Claude agent turn names it with
 *     --permission-prompt-tool mcp__plugin_agenticos_agenticos__approve (headless.agentArgs), so every call outside the
 *     turn's allowlist comes here: lib/agent-approve.js requestApproval posts an approval card in the agent's chat and
 *     waits for the user's answer, which only `aos agent decide` (the HUD's buttons, refused headless) writes. It answers
 *     only a Claude Code turn: the worker sets AOS_AGENT_HOST on the turn's host, which Claude Code passes on to this server
 *     and a Codex registration does not forward, so anything but `claude` denies.
 *
 *   agent_ask {to, task}  →  the receiver's answer, or "still working on it" past agents.askTimeoutSec (its late answer
 *     then starts a Chief of Staff turn that tells the user, D25). agent_read {id, last}  →  the last rows of an agent's
 *     thread as lines. Both only for the Chief of Staff: its chat turn, or an interactive session while the persona is
 *     on (D22, D31); lib/agent-ask.js.
 *   todo_add {text}  →  a `- [ ] … #agent/<id>` line under ## Open in TODO.md. notify_post {title, body, level}  →  an
 *     item in the Notifications tab from the agent, an alert or breaking one with the OS banner, as `aos notify post`
 *     raises it. Both only in an agent turn (D24: an agent's to-dos and notices go through these, not file writes).
 *   agent_instructions {text, id}  →  an `instructions` card in the caller's chat with the whole text, which the user
 *     approves or denies there (`aos agent decide`); approved, it becomes the agent's instructions and its next turn starts
 *     a new session (D18, D33; lib/agent-approve.js requestInstructions). Its own instructions for an agent turn; the Chief
 *     of Staff (its turn, or a session while it is on) drafts another agent's with `id`, and its own change by proposal.
 *   routine_propose {name, schedule, prompt}  →  a `routine` card in the caller's chat for a prompt routine that runs as
 *     the caller (D13, §4.5; lib/agent-approve.js requestRoutine): its Create (`aos agent decide … allow --expect`, the
 *     user's alone) runs `aos routines new`, then its sync. For any agent's turn, and the Chief of Staff's session.
 *
 * Who calls is agent-ask.js callerOf: AOS_AGENT_ID, which the worker (agent-run.js) sets on its host and so on this
 * server, never the model; any other headless job is nobody. A Codex server whose registration does not forward the
 * agent's identity (no AOS_MCP_IDENTITY=1) has no caller: the six tools below refuse with agent-ask.js identityGap.
 * CODEX_APPROVED are the tools here that are not read-only and that Codex runs: cli/codex-host.js approves them.
 *
 * These tools and wrap_session write the vault; under AOS_HEADLESS=1 (every agent turn is headless) only these do, each in
 * its own place: approve appends a card row (and on expiry a decision row) to its own agent's thread only and writes its
 * request file outside the vault (without AOS_AGENT_ID, as in an interactive session, it denies: "not an agent turn";
 * without AOS_AGENT_HOST=claude, as on Codex, too); agent_ask appends the handoff's rows to the Chief of Staff's thread
 * and the receiver's and starts the receiver's turn; todo_add writes TODO.md under its lock, one line; notify_post writes
 * one notification item; agent_instructions and routine_propose each append one card row to the caller's own thread and
 * write its request outside the vault (the agent file or the routine changes only when the user approves it, through
 * decide, which is refused headless). In a turn of a group chat (AOS_AGENT_GROUP, set by the worker: lib/agent-groups.js)
 * the card rows go to that group's thread instead, and agent_ask's handoff rows too, to the group's members only.
 */
const WRITES_VAULT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/** The tools Codex must approve (approval_mode "approve"), or a headless Codex turn refuses them: the ones that write.
 *  approve is Claude Code's permission prompt, never Codex's. */
const CODEX_APPROVED = ['agent_ask', 'todo_add', 'notify_post', 'agent_instructions', 'routine_propose'];

const said = (text) => ({ content: [{ type: 'text', text: String(text) }] });
function refused(tool, e) {
  const T = require('../../lib/teams.js');
  return { content: [{ type: 'text', text: `${tool} ${e instanceof T.Refusal ? 'refused' : 'failed'}: ${e.message}` }], isError: true };
}

function registerAgentTools(server, z, { vault, env = process.env } = {}) {
  server.registerTool(
    'approve',
    {
      title: 'Ask the user to approve a background agent\'s tool call',
      annotations: WRITES_VAULT,
      description: 'Internal: the permission prompt of background agent turns (aos agent), called by Claude Code itself for a tool call outside '
        + 'the turn\'s allowlist. It posts an approval card in the agent\'s chat and waits for the user\'s answer. Never call it yourself; '
        + 'outside an agent turn it always denies.',
      inputSchema: {
        tool_name: z.string().max(200).describe('The tool the turn wants to call'),
        input: z.record(z.string(), z.unknown()).optional().describe('That call\'s input'),
        tool_use_id: z.string().max(200).optional().describe('That call\'s tool_use id'),
      },
    },
    async (args) => {
      const reply = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
      const T = require('../../lib/teams.js');
      const id = env.AOS_AGENT_ID;
      if (!id || !T.AGENT_RE.test(id) || !env.AOS_AGENT_RUN) {
        return reply({ behavior: 'deny', message: 'not an agent turn: approve answers only for a background agent turn (aos agent), so this call was denied' });
      }
      if (env.AOS_AGENT_HOST !== 'claude') {
        return reply({ behavior: 'deny', message: 'approve is the permission prompt of a Claude Code agent turn only (AOS_AGENT_HOST), so this call was denied' });
      }
      try {
        const AA = require('../../lib/agent-approve.js');
        return reply(await AA.requestApproval({
          vault, id, run: env.AOS_AGENT_RUN, from: env.AOS_AGENT_FROM, env,
          toolName: args.tool_name, input: args.input || {}, toolUseId: args.tool_use_id,
        }));
      } catch (e) {
        return reply({ behavior: 'deny', message: `the approval card could not be posted (${e.message}), so this call was denied` });
      }
    }
  );

  const AK = () => require('../../lib/agent-ask.js');
  const config = () => require('../../lib/config.js').loadConfig();
  /** The caller, or a refusal when this server cannot know it (identityGap). */
  const caller = (cfg) => {
    const gap = AK().identityGap(env);
    if (gap) { const { Refusal } = require('../../lib/teams.js'); throw new Refusal(gap); }
    return AK().callerOf(env, { vault, cfg });
  };

  server.registerTool(
    'agent_ask',
    {
      title: 'Hand a task to one of your agents and wait for its answer',
      annotations: WRITES_VAULT,
      description: 'Chief of Staff only. Hands a task to one of your agents (aos agent list): it runs as a turn in that agent\'s own chat, '
        + 'so the agent remembers it, and this call waits for the answer (up to agents.askTimeoutSec). If the agent takes longer, the call '
        + 'says it is still working, and its answer later starts a new turn of your chat to tell the user. Put everything the agent needs '
        + 'in the task: it cannot ask you back, and puts any question in its answer.',
      inputSchema: {
        to: z.string().max(100).describe('The agent\'s id'),
        task: z.string().min(1).max(4000).describe('What the agent should do, with everything it needs to know'),
      },
    },
    async (args) => {
      try {
        const cfg = config();
        const r = await AK().ask({ vault, caller: caller(cfg), to: args.to, task: args.task, env, cfg });
        if (r.status === 'started') {
          return said(`${args.to} is still working on it (ref ${r.ref}): agent_ask stopped waiting after ${AK().askTimeoutSec(cfg)} s. `
            + 'When the answer arrives, a new turn of the Chief of Staff\'s chat tells the user; tell the user that now.');
        }
        const how = r.result && r.result !== 'ok' ? `${args.to}'s turn ended ${r.result}` : `${args.to} answered`;
        return said(`${how} (ref ${r.ref}):\n\n${r.text}`);
      } catch (e) {
        return refused('agent_ask', e);
      }
    }
  );

  server.registerTool(
    'agent_read',
    {
      title: 'Read an agent\'s chat',
      annotations: READ_ONLY,
      description: 'Chief of Staff only. The last rows of an agent\'s chat thread (at most 50), one line each: time, kind, sender, text.',
      inputSchema: {
        id: z.string().max(100).describe('The agent\'s id'),
        last: z.number().int().min(1).optional().describe('How many rows (default 20, at most 50)'),
      },
    },
    async (args) => {
      try {
        const lines = AK().readThread({ vault, caller: caller(), id: args.id, last: args.last });
        return said(lines.length ? lines.join('\n') : `${args.id} has no chat yet`);
      } catch (e) {
        return refused('agent_read', e);
      }
    }
  );

  server.registerTool(
    'todo_add',
    {
      title: 'Add a to-do to the user\'s list',
      annotations: WRITES_VAULT,
      description: 'In a background agent turn: adds one line to TODO.md (the To-Do tab), tagged with your agent id. Obsidian Tasks syntax '
        + 'works in the text: 📅 YYYY-MM-DD for a due date, ⏫ 🔼 🔽 for priority, #tags.',
      inputSchema: { text: z.string().min(1).max(500).describe('The to-do, one line') },
    },
    async (args) => {
      try {
        return said(`Added to TODO.md: ${AK().addTodo({ vault, caller: caller(), text: args.text }).line}`);
      } catch (e) {
        return refused('todo_add', e);
      }
    }
  );

  server.registerTool(
    'notify_post',
    {
      title: 'Post a notification to the user',
      annotations: WRITES_VAULT,
      description: 'In a background agent turn: posts an item to the Notifications tab from your agent. level: info (default), edition, '
        + 'alert or breaking; keep alert and breaking for what cannot wait.',
      inputSchema: {
        title: z.string().min(1).max(120).describe('One line'),
        body: z.string().max(4000).optional().describe('Markdown'),
        level: z.string().max(20).optional().describe('info, edition, alert or breaking'),
      },
    },
    async (args) => {
      try {
        const cfg = config();
        const r = AK().postNotice({ vault, caller: caller(cfg), title: args.title, body: args.body, level: args.level, cfg });
        return said(`Posted ${r.id} to the Notifications tab${r.downgraded ? ' as info: over notifications.maxPerSenderPerHour' : ''}`);
      } catch (e) {
        return refused('notify_post', e);
      }
    }
  );

  server.registerTool(
    'agent_instructions',
    {
      title: 'Draft an agent\'s instructions for the user to approve',
      annotations: WRITES_VAULT,
      description: 'Drafts your instructions (your agent file\'s prompt) as a card in your chat: the user reads them there and approves or '
        + 'denies them. Approved, they replace your instructions whole, and your next turn starts a new session with them, so write all of '
        + 'them, in the second person ("You are …"), at most 8000 characters. A new message from the user withdraws the card. The Chief of '
        + 'Staff drafts another agent\'s instructions with `id`; its own change through a proposal.',
      inputSchema: {
        text: z.string().max(20000).describe('The whole instructions'),
        id: z.string().max(100).optional().describe('Chief of Staff only: the agent they are for (default: you)'),
      },
    },
    async (args) => {
      try {
        const cfg = config();
        const who = caller(cfg);
        const r = require('../../lib/agent-approve.js').requestInstructions({ vault, caller: who, id: args.id, text: args.text, env, cfg });
        const whose = r.target === who.id ? 'your' : `${r.target}'s`;
        return said(`Posted card ${r.card} in your chat with ${whose} instructions; it waits for the user until ${r.expiresAt}. Tell them it is `
          + `there to approve or deny, and that a new message withdraws it. Once approved, ${whose} next turn starts a new session with them.`);
      } catch (e) {
        return refused('agent_instructions', e);
      }
    }
  );

  server.registerTool(
    'routine_propose',
    {
      title: 'Propose a recurring job for the user to create',
      annotations: WRITES_VAULT,
      description: 'Proposes a routine that runs as you on a schedule, when the user asks for something recurring ("every morning …"): a card '
        + 'in your chat shows its name, schedule and prompt, and the user creates it there or not. Each run is a turn of your chat started '
        + 'by the routine, so write the prompt to stand on its own. schedule is a 5-field cron in local time (minute hour day-of-month month '
        + 'day-of-week): "0 9 * * 1-5" is weekdays at 09:00. A new message from the user withdraws the card.',
      inputSchema: {
        name: z.string().max(500).describe('A short name, e.g. "Morning brief"'),
        schedule: z.string().max(200).describe('A 5-field cron, local time'),
        prompt: z.string().max(20000).describe('What each run does, in full (at most 8000 characters)'),
      },
    },
    async (args) => {
      try {
        const cfg = config();
        const r = require('../../lib/agent-approve.js').requestRoutine({ vault, caller: caller(cfg), name: args.name, schedule: args.schedule, prompt: args.prompt, env, cfg });
        return said(`Posted card ${r.card} in your chat: routine ${r.slug} (${r.cadence}) waits for the user until ${r.expiresAt}. Tell them it is `
          + 'there to create or not, and that a new message withdraws it.');
      } catch (e) {
        return refused('routine_propose', e);
      }
    }
  );
}

module.exports = { registerAgentTools, CODEX_APPROVED };
