import { mkdirSync, writeFileSync } from 'node:fs';
import { agentEnv } from '../config.ts';
import { browserServer } from './browser.ts';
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
    // Stream the reply token by token for the live view, as Claude Code shows it.
    if (req.onPartial) args.push('--include-partial-messages');
    args.push(...(config.extraArgs ?? []));
    // Browser for agents: the run gets a Playwright MCP server and permission to use its tools.
    const browserTools: string[] = [];
    if (req.browser) {
      const server = browserServer(req.browser);
      if (server) {
        mkdirSync(req.browser.outputDir, { recursive: true });
        const mcpFile = req.logFile.replace(/\.jsonl$/, '') + '.mcp.json';
        writeFileSync(mcpFile, JSON.stringify({ mcpServers: { browser: server } }));
        args.push('--mcp-config', mcpFile);
        browserTools.push('mcp__browser');
      } else {
        req.onEvent({ kind: 'info', text: 'Browser for agents is on, but @playwright/mcp is not installed (npm install -g @playwright/mcp).' });
      }
    }
    if (req.mode === 'review') {
      args.push('--permission-mode', 'dontAsk', '--allowedTools', ...withShellTwins(REVIEW_TOOLS), ...browserTools);
    } else {
      args.push('--permission-mode', config.permissionMode ?? 'acceptEdits');
      if (config.allowedTools?.length) args.push('--allowedTools', ...withShellTwins(config.allowedTools), ...browserTools);
    }

    const started = Date.now();
    let result: Record<string, any> | undefined;
    let sessionId: string | undefined;
    let lastText = '';
    let partial = '';
    let contextTokens: number | undefined;
    let lastPartialAt = 0;

    const proc = await runProc(cmd, {
      cwd: req.cwd,
      args,
      stdin: req.prompt,
      env: agentEnv(config).env,
      unsetEnv: [...inheritedSessionVars(), ...agentEnv(config).unset],
      timeoutMs: (config.timeoutMinutes ?? 45) * 60_000,
      logFile: req.logFile,
      onSpawn: req.onSpawn,
      skipLogLine: req.onPartial ? (line) => line.startsWith('{"type":"stream_event"') : undefined,
      onStdoutLine(line) {
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          req.onEvent({ kind: 'info', text: oneLine(line) });
          return;
        }
        if (ev.type === 'stream_event') {
          const e = ev.event ?? {};
          if (e.type === 'message_start') partial = '';
          else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') {
            partial += e.delta.text;
            // At most ~8 updates a second; the UI polls anyway.
            if (Date.now() - lastPartialAt > 120) {
              lastPartialAt = Date.now();
              req.onPartial?.(partial);
            }
          }
          return;
        }
        if (ev.type === 'system' && ev.subtype === 'init') {
          sessionId = ev.session_id;
          req.onEvent({ kind: 'info', text: `session ${ev.session_id ?? '?'} · model ${ev.model ?? '?'}` });
        } else if (ev.type === 'assistant') {
          const u = ev.message?.usage;
          if (u) contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) || contextTokens;
          for (const part of ev.message?.content ?? []) {
            if (part.type === 'text' && part.text?.trim()) {
              partial = '';
              req.onPartial?.('');
              lastText = part.text;
              req.onEvent({ kind: 'text', text: part.text });
            } else if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
              req.onEvent({ kind: 'thinking', text: part.thinking });
            } else if (part.type === 'tool_use') {
              req.onEvent({ kind: 'tool', text: describeTool(part.name, part.input) });
              const diff = editDiff(part.name, part.input);
              if (diff) req.onEvent({ kind: 'diff', text: diff });
              if (part.name === 'TodoWrite' && Array.isArray(part.input?.todos)) {
                const todos = part.input.todos.map((t: any) => ({ text: String(t.status === 'in_progress' ? (t.activeForm ?? t.content) : t.content ?? ''), status: t.status ?? 'pending' }));
                req.onEvent({ kind: 'todos', text: JSON.stringify(todos) });
              }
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
      contextTokens,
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

/** `-`/`+` lines for Edit, MultiEdit and Write calls, so the transcript can show the change inline like Claude Code. */
export function editDiff(name: string, input: any): string | null {
  const NL = String.fromCharCode(10);
  const lines = (s: unknown) => String(s ?? '').split(NL);
  const cap = (out: string[]) => (out.length > 400 ? [...out.slice(0, 400), `… ${out.length - 400} more lines`] : out).join(NL);
  if (name === 'Edit' && input?.old_string !== undefined) {
    return cap([...lines(input.old_string).map((l) => `-${l}`), ...lines(input.new_string).map((l) => `+${l}`)]);
  }
  if (name === 'MultiEdit' && Array.isArray(input?.edits)) {
    const out: string[] = [];
    input.edits.forEach((e: any, i: number) => {
      if (i) out.push('@@');
      out.push(...lines(e.old_string).map((l) => `-${l}`), ...lines(e.new_string).map((l) => `+${l}`));
    });
    return cap(out);
  }
  if (name === 'Write' && typeof input?.content === 'string') return cap(lines(input.content).map((l) => `+${l}`));
  return null;
}

function describeTool(name: string, input: any): string {
  const arg =
    input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.url ?? input?.description ?? '';
  return `${name}${arg ? ' ' + oneLine(String(arg), 120) : ''}`;
}
