import { agentEnv } from '../config.ts';
import { resolveCommand, runProc } from '../proc.ts';
import { oneLine } from '../ui.ts';
import type { AgentAdapter, AgentRunRequest, AgentRunResult } from './types.ts';

const REVIEW_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git status:*)',
];

/**
 * Claude Code on Windows runs commands through its PowerShell tool, so every Bash(...) rule
 * also needs a PowerShell(...) twin there.
 */
export function withShellTwins(tools: string[]): string[] {
  if (process.platform !== 'win32') return tools;
  const out = [...tools];
  for (const t of tools) {
    const m = /^Bash\((.*)\)$/.exec(t);
    if (m && !out.includes(`PowerShell(${m[1]})`)) out.push(`PowerShell(${m[1]})`);
  }
  return out;
}

/**
 * Drives Claude Code headlessly (`claude -p --output-format stream-json`).
 * Also used for any Anthropic-compatible model (DeepSeek, etc.) by overriding env.
 */
export const claudeCode: AgentAdapter = {
  defaultCommand: 'claude',

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const { config } = req;
    const cmd = resolveCommand(config.command ?? this.defaultCommand);
    if (!cmd) throw new Error(`Cannot find "${config.command ?? this.defaultCommand}" on PATH`);

    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (config.model) args.push('--model', config.model);
    if (config.effort) args.push('--effort', config.effort);
    if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
    if (req.maxBudgetUsd !== undefined) args.push('--max-budget-usd', req.maxBudgetUsd.toFixed(2));
    args.push(...(config.extraArgs ?? []));
    if (req.mode === 'review') {
      args.push('--permission-mode', 'dontAsk', '--allowedTools', ...withShellTwins(REVIEW_TOOLS));
    } else {
      args.push('--permission-mode', config.permissionMode ?? 'acceptEdits');
      if (config.allowedTools?.length) args.push('--allowedTools', ...withShellTwins(config.allowedTools));
    }

    const started = Date.now();
    let result: Record<string, any> | undefined;
    let sessionId: string | undefined;
    let lastText = '';

    const proc = await runProc(cmd, {
      cwd: req.cwd,
      args,
      stdin: req.prompt,
      env: agentEnv(config).env,
      unsetEnv: [...inheritedSessionVars(), ...agentEnv(config).unset],
      timeoutMs: (config.timeoutMinutes ?? 45) * 60_000,
      logFile: req.logFile,
      onSpawn: req.onSpawn,
      onStdoutLine(line) {
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          req.onEvent({ kind: 'info', text: oneLine(line) });
          return;
        }
        if (ev.type === 'system' && ev.subtype === 'init') {
          sessionId = ev.session_id;
          req.onEvent({ kind: 'info', text: `session ${ev.session_id ?? '?'} · model ${ev.model ?? '?'}` });
        } else if (ev.type === 'assistant') {
          for (const part of ev.message?.content ?? []) {
            if (part.type === 'text' && part.text?.trim()) {
              lastText = part.text;
              req.onEvent({ kind: 'text', text: part.text });
            } else if (part.type === 'tool_use') {
              req.onEvent({ kind: 'tool', text: describeTool(part.name, part.input) });
            }
          }
        } else if (ev.type === 'user') {
          // Tool results come back as user turns; keep their text so the UI can show what a step produced.
          for (const part of ev.message?.content ?? []) {
            if (part.type !== 'tool_result') continue;
            const text = Array.isArray(part.content) ? part.content.map((c: any) => c.text ?? '').join('\n') : String(part.content ?? '');
            if (text.trim()) req.onEvent({ kind: 'toolout', text: text.slice(-6000) });
          }
        } else if (ev.type === 'result') {
          result = ev;
          sessionId = ev.session_id ?? sessionId;
        }
      },
    });

    const isError = !result || result.is_error === true || proc.code !== 0;
    const summary = typeof result?.result === 'string' && result.result.trim() ? result.result : lastText;
    return {
      ok: !isError,
      exitCode: proc.code,
      summary,
      sessionId,
      costUsd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : undefined,
      inputTokens: result?.usage?.input_tokens,
      cachedInputTokens: (result?.usage?.cache_read_input_tokens ?? 0) + (result?.usage?.cache_creation_input_tokens ?? 0) || undefined,
      outputTokens: result?.usage?.output_tokens,
      durationMs: Date.now() - started,
      error: isError
        ? proc.timedOut
          ? 'timed out'
          : oneLine(result?.result ?? (proc.stderr || `exit code ${proc.code}`), 400)
        : undefined,
    };
  },
};

/**
 * When Foundry itself runs inside a Claude Code session (e.g. Claude is orchestrating),
 * the child would inherit that session's wiring. Strip it so the agent starts like a clean terminal.
 */
export function inheritedSessionVars(): string[] {
  if (!process.env.CLAUDECODE) return [];
  return Object.keys(process.env).filter(
    (k) => k === 'CLAUDECODE' || k === 'ANTHROPIC_BASE_URL' || k.startsWith('CLAUDE_CODE_') || k.startsWith('CLAUDE_AGENT_SDK_') || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT',
  );
}

function describeTool(name: string, input: any): string {
  const arg =
    input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.url ?? input?.description ?? '';
  return `${name}${arg ? ' ' + oneLine(String(arg), 120) : ''}`;
}
