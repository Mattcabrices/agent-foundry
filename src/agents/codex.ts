import { existsSync, readFileSync } from 'node:fs';
import { agentEnv } from '../config.ts';
import { resolveCommand, runProc } from '../proc.ts';
import { oneLine } from '../ui.ts';
import type { AgentAdapter, AgentRunRequest, AgentRunResult } from './types.ts';

/** Drives the OpenAI Codex CLI headlessly (`codex exec --json`). */
export const codex: AgentAdapter = {
  defaultCommand: 'codex',

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const { config } = req;
    const cmd = resolveCommand(config.command ?? this.defaultCommand);
    if (!cmd) throw new Error(`Cannot find "${config.command ?? this.defaultCommand}" on PATH`);

    const sandbox = req.mode === 'review' ? 'read-only' : (config.sandbox ?? 'workspace-write');
    // `exec resume` has no --sandbox flag, so the sandbox is set through config there.
    const args = req.resumeSessionId
      ? ['exec', 'resume', '--json', '-o', req.lastMessageFile, '-c', `sandbox_mode=${sandbox}`]
      : ['exec', '--json', '--sandbox', sandbox, '-o', req.lastMessageFile];
    args.push('-c', 'features.multi_agent=false');
    if (config.model) args.push('-m', config.model);
    if (config.effort) args.push('-c', `model_reasoning_effort=${config.effort === 'max' ? 'xhigh' : config.effort}`);
    args.push(...(config.extraArgs ?? []));
    if (req.resumeSessionId) args.push(req.resumeSessionId);
    args.push('-'); // prompt comes on stdin

    const started = Date.now();
    let sessionId: string | undefined;
    let lastText = '';
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let failure: string | undefined;
    let rateLimits: unknown;

    const proc = await runProc(cmd, {
      cwd: req.cwd,
      args,
      stdin: req.prompt,
      env: agentEnv(config).env,
      unsetEnv: agentEnv(config).unset,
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
        if (ev.rate_limits) rateLimits = ev.rate_limits;
        else if (ev.type === 'rate_limits.updated' || ev.type === 'rate_limits') rateLimits = ev.rateLimits ?? ev;
        switch (ev.type) {
          case 'thread.started':
            sessionId = ev.thread_id;
            req.onEvent({ kind: 'info', text: `thread ${ev.thread_id}` });
            break;
          case 'item.completed': {
            const item = ev.item ?? {};
            if (item.type === 'agent_message' && item.text) {
              lastText = item.text;
              req.onEvent({ kind: 'text', text: item.text });
            } else if (item.type === 'command_execution') {
              const status = item.exit_code === undefined || item.exit_code === null ? '' : ` → ${item.exit_code}`;
              req.onEvent({ kind: 'tool', text: `$ ${oneLine(item.command ?? '', 120)}${status}` });
              if (typeof item.aggregated_output === 'string' && item.aggregated_output.trim()) {
                req.onEvent({ kind: 'toolout', text: item.aggregated_output.slice(-6000) });
              }
            } else if (item.type === 'file_change') {
              const files = (item.changes ?? []).map((ch: any) => `${ch.kind ?? ''} ${ch.path ?? ''}`.trim());
              req.onEvent({ kind: 'tool', text: `edit ${oneLine(files.join(', '), 140)}` });
            } else if (item.type === 'mcp_tool_call') {
              req.onEvent({ kind: 'tool', text: `mcp ${item.server ?? ''}.${item.tool ?? ''}` });
            } else if (item.type === 'web_search') {
              req.onEvent({ kind: 'tool', text: `search ${oneLine(item.query ?? '', 120)}` });
            } else if (item.type === 'error') {
              req.onEvent({ kind: 'error', text: oneLine(item.message ?? 'error') });
            }
            break;
          }
          case 'turn.completed':
            inputTokens += ev.usage?.input_tokens ?? 0;
            cachedInputTokens += ev.usage?.cached_input_tokens ?? 0;
            outputTokens += ev.usage?.output_tokens ?? 0;
            break;
          case 'turn.failed':
            failure = ev.error?.message ?? 'turn failed';
            req.onEvent({ kind: 'error', text: oneLine(failure!) });
            break;
          case 'error':
            failure = ev.message ?? 'error';
            req.onEvent({ kind: 'error', text: oneLine(failure!) });
            break;
        }
      },
    });

    let summary = lastText;
    if (existsSync(req.lastMessageFile)) {
      const fromFile = readFileSync(req.lastMessageFile, 'utf8').trim();
      if (fromFile) summary = fromFile;
    }
    const ok = proc.code === 0 && !failure;
    return {
      ok,
      exitCode: proc.code,
      summary,
      sessionId,
      rateLimits,
      // Codex counts cached tokens inside input_tokens; report them separately (Anthropic convention).
      inputTokens: inputTokens - cachedInputTokens || undefined,
      cachedInputTokens: cachedInputTokens || undefined,
      outputTokens: outputTokens || undefined,
      durationMs: Date.now() - started,
      error: ok ? undefined : proc.timedOut ? 'timed out' : oneLine(failure ?? (proc.stderr || `exit code ${proc.code}`), 400),
    };
  },
};
