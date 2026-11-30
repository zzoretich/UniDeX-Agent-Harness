'use strict';
/**
 * agent-tools.js — the Agents chat's MCP tools (spec 2026-11-29-agents-chat §4.3, D11). Registered by sdk/mcp-server.js
 * beside the computer tools, in the same style: registerAgentTools(server, z, { vault, env }).
 *
 *   approve {tool_name, input, tool_use_id}  →  text JSON {"behavior":"allow","updatedInput":{…}} or
 *     {"behavior":"deny","message":"…"}, Claude Code's permission-prompt-tool contract. A Claude agent turn names it with
 *     --permission-prompt-tool mcp__plugin_agenticos_agenticos__approve (headless.agentArgs), so every call outside the
 *     turn's allowlist comes here: lib/agent-approve.js requestApproval posts an approval card in the agent's chat and
 *     waits for the user's answer, which only `aos agent decide` (the HUD's buttons, refused headless) writes.
 *
 * approve is the second tool that writes the vault, beside wrap_session, and the only one that does so under
 * AOS_HEADLESS=1 (every agent turn is headless): it appends a card row (and on expiry a decision row) to its own agent's
 * thread only, the one AOS_AGENT_ID names (set by the worker, agent-run.js, never by the model), and writes its request
 * file outside the vault. Without AOS_AGENT_ID (an interactive session, Codex) it denies: "not an agent turn".
 */
const WRITES_THREAD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function registerAgentTools(server, z, { vault, env = process.env } = {}) {
  server.registerTool(
    'approve',
    {
      title: 'Ask the user to approve a background agent\'s tool call',
      annotations: WRITES_THREAD,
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
}

module.exports = { registerAgentTools };
