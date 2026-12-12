/**
 * Launch settings for a lead session: Claude Code with Foundry's MCP tools and a team brief.
 * Shared by `foundry lead` (CLI) and the desktop app's lead chat.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { billingOf } from './billing.ts';
import { inheritedSessionVars } from './agents/claude.ts';
import { agentEnv, getAgent, type AgentConfig, type AgentKind } from './config.ts';
import type { Foundry } from './foundry.ts';
import { resolveCommand, type Resolved } from './proc.ts';

export const MODEL_ALIASES: Record<string, string> = { opus: 'claude-opus-5-5', fable: 'claude-fable-5-2', sonnet: 'claude-sonnet-5-5' };

/** How to start `foundry mcp` from inside the lead's Claude Code process. */
export interface McpCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface LeadLaunch {
  bin: Resolved;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  lead: AgentConfig;
  leadName: string;
}

export function leadPrompt(f: Foundry, leadName: string): string {
  const workers = f
    .agentNames()
    .map((n) => {
      const a = f.cfg.agents[n];
      const s = f.agentStatus(n);
      return `- ${n}${n === leadName ? ' (a separate worker session, not you)' : ''}: ${a.model ?? agentEnv(a).env.ANTHROPIC_MODEL ?? 'default model'}${
        a.effort ? `, effort ${a.effort}` : ''
      } · ${billingOf(a).label}${s.usable ? '' : ` [unavailable: ${s.reason}]`}`;
    })
    .join('\n');
  const routes = Object.entries(f.cfg.routing).map(([k, v]) => `${k}→${v}`).join(', ');
  return [
    `You are the lead engineer of an Agent Foundry team in the repository ${f.repo}.`,
    'You coordinate worker agents through the `foundry` MCP tools. Results come back as tool output, so never write handoff files.',
    '',
    'Workers:',
    workers,
    `Suggested routing by kind: ${routes}. Codex is strong at implementation and tests; DeepSeek is cheap and good for docs and mechanical bulk edits; Gemini is a strong independent reviewer; use your own judgment.`,
    '',
    'How to work:',
    '- Understand the request and the code first (read files yourself). Then split the work into self-contained tasks and delegate them with `delegate`, giving each worker complete instructions and acceptance criteria. Start independent tasks in parallel, then `wait`.',
    '- Every delegate call is a proposal requiring explicit GUI approval before launch. Check status for the approved child task id. Never interpret a request id as a task id. Continue independent work while approval is pending. A task that builds on another should pass dependsOn; after approval it waits for those tasks.',
    '- Each task runs in its own git worktree and branch; Foundry runs the tests and a review, and may do a fix round. Check results with `wait`/`diff`; if something is off, send precise instructions with `fix`.',
    '- Do small, quick changes yourself when delegating would cost more than it saves. Avoid delegating work you would then redo.',
    '- You cannot merge. When work is ready, tell the user which task ids to approve and in what order, with one line each on what it does and how it was verified. Mention anything you are unsure about.',
    '- Save durable conventions or decisions with `memory_add`.',
    '- Delegate through Foundry tools so every child is visible in the GUI. Workers may request further children through the GUI approval queue; never bypass that queue with nested CLI processes or invisible native sub-agents.',
    ...teamGuidance(f),
  ].join('\n');
}

export function teamGuidance(f: Foundry): string[] {
  const level = Math.max(0, Math.min(3, f.cfg.team?.delegationLevel ?? 2));
  const guidance = [
    'Do the work yourself. Do not delegate implementation tasks; use Foundry only to inspect existing work.',
    'Do most work yourself; delegate only a clearly separate, worthwhile specialist task.',
    'Delegate self-contained tasks where useful; retain planning, integration and final verification.',
    'Delegate almost all implementation, tests and docs; focus your own work on coordination and checking results.',
  ][level];
  const lines = [`Delegation level ${level}/3: ${guidance}`];
  if (f.cfg.team?.maximizePlanCredits) lines.push('Maximize plan credits: prefer usable subscription-billed agents. Avoid API-billed helpers unless a plan agent cannot reasonably do the job; explain the need when using an API agent.');
  for (const [name, job] of Object.entries(f.cfg.team?.helperJobs ?? {})) if (job.trim()) lines.push(`Helper ${name}: use only for this specific job: ${job}.`);
  return lines;
}

/** Session-local MCP wiring; no persistent user configuration is changed. */
export function leadMcpArgs(kind: AgentKind, mcp: McpCommand): string[] {
  if (kind === 'codex') {
    const args = ['-c', `mcp_servers.foundry.command=${JSON.stringify(mcp.command)}`,
      '-c', `mcp_servers.foundry.args=${JSON.stringify(mcp.args)}`,
      '-c', 'features.multi_agent=false', '-c', 'mcp_servers.foundry.required=true', '-c', 'mcp_servers.foundry.tool_timeout_sec=1800',
      // A background run cannot answer Codex's approval prompts, so the lead's own Foundry tools are pre-approved.
      '-c', 'mcp_servers.foundry.default_tools_approval_mode="approve"'];
    for (const [key, value] of Object.entries(mcp.env ?? {})) args.push('-c', `mcp_servers.foundry.env.${key}=${JSON.stringify(value)}`);
    return args;
  }
  if (kind === 'antigravity') return ['--settings', JSON.stringify({ mcpServers: { foundry: { command: mcp.command, args: mcp.args, env: mcp.env ?? {} } } })];
  return [];
}

/**
 * Everything needed to start the lead's Claude Code process. `headless` adds the flags for a non-interactive
 * session (`-p`); the caller adds the prompt or stream-json input flags.
 */
export function buildLeadLaunch(
  f: Foundry,
  opts: { agent?: string; model?: string; effort?: string; mcp: McpCommand; headless?: boolean },
): LeadLaunch {
  f.sessionKey ??= opts.mcp.env?.FOUNDRY_LEAD_SESSION ?? randomUUID();
  opts.mcp.env = { ...opts.mcp.env, FOUNDRY_LEAD_SESSION: f.sessionKey };
  const leadName = opts.agent ?? f.cfg.planner;
  const base = getAgent(f.cfg, leadName);
  const lead: AgentConfig = { ...base, model: opts.model ? (MODEL_ALIASES[opts.model] ?? opts.model) : base.model, effort: opts.effort ?? base.effort };
  const status = f.agentStatus(leadName);
  if (!status.usable) throw new Error(`Lead agent "${leadName}" is not usable: ${status.reason}`);
  const bin = resolveCommand(lead.command ?? (lead.kind === 'codex' ? 'codex' : lead.kind === 'antigravity' ? 'agy' : 'claude'));
  if (!bin) throw new Error(`Cannot find the ${lead.kind} CLI on PATH.`);

  const mcpConfig = join(f.store.dir, 'lead-mcp.json');
  writeFileSync(
    mcpConfig,
    JSON.stringify({ mcpServers: { foundry: { type: 'stdio', command: opts.mcp.command, args: opts.mcp.args, ...(opts.mcp.env ? { env: opts.mcp.env } : {}) } } }, null, 2),
  );

  let args = ['--mcp-config', mcpConfig, '--append-system-prompt', leadPrompt(f, leadName), '--allowedTools', 'mcp__foundry', 'Read', 'Glob', 'Grep'];
  if (lead.kind === 'claude-code') {
    if (lead.model) args.push('--model', lead.model);
    if (lead.effort) args.push('--effort', lead.effort);
    if (opts.headless) args.push('-p', '--permission-mode', 'acceptEdits');
  } else if (lead.kind === 'codex') {
    args = [...(opts.headless ? ['exec', '--json'] : []), '--sandbox', lead.sandbox ?? 'workspace-write', ...leadMcpArgs(lead.kind, opts.mcp), '-c', `developer_instructions=${JSON.stringify(leadPrompt(f, leadName))}`];
    if (lead.model) args.push('-m', lead.model);
    if (lead.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(lead.effort === 'max' ? 'xhigh' : lead.effort)}`);
  } else {
    args = leadMcpArgs(lead.kind, opts.mcp);
    if (lead.model) args.push('--model', lead.model);
    if (lead.effort) args.push('--effort', lead.effort);
  }
  args.push(...(lead.extraArgs ?? []));

  const { env, unset } = agentEnv(lead);
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of [...unset, ...inheritedSessionVars()]) delete childEnv[k];
  Object.assign(childEnv, env, { MCP_TOOL_TIMEOUT: '1800000' });
  return { bin, args, env: childEnv, cwd: f.repo, lead, leadName };
}
