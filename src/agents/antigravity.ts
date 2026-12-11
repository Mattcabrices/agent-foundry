import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { agentEnv } from '../config.ts';
import { resolveCommand, runProc } from '../proc.ts';
import { oneLine } from '../ui.ts';
import type { AgentAdapter, AgentRunRequest, AgentRunResult } from './types.ts';

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

/** "gemini-4-neon" + effort "medium" -> "gemini-4-neon-medium" (Antigravity encodes effort in the model id). */
function modelId(model: string | undefined, effort: string | undefined): string | undefined {
  if (!model) return undefined;
  if (EFFORTS.some((e) => model.endsWith(`-${e}`)) || !effort) return model;
  return `${model}-${effort === 'max' ? 'xhigh' : effort}`;
}

/**
 * Drives Google's Antigravity CLI (`agy -p ... --output-format stream-json`), e.g. Gemini 4 Neon on a Google AI plan.
 * agy doesn't read prompts from stdin, so the prompt goes in a file the agent is told to read.
 */
export const antigravity: AgentAdapter = {
  defaultCommand: 'agy',

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const { config } = req;
    const cmd = resolveCommand(config.command ?? this.defaultCommand);
    if (!cmd) throw new Error(`Cannot find "${config.command ?? this.defaultCommand}" on PATH`);

    const promptFile = req.logFile.replace(/\.jsonl$/, '') + '.agy-prompt.md';
    writeFileSync(promptFile, req.prompt);
    const args = ['--output-format', 'stream-json', '--add-dir', dirname(promptFile)];
    const model = modelId(config.model, config.effort);
    if (model) args.push('--model', model);
    if (req.mode === 'review') args.push('--sandbox');
    // Writers: commands auto-approved inside agy's sandbox (headless runs cannot prompt, so accept-edits/auto deny
    // every command). Set permissionMode to 'accept-edits' to go back to edits only.
    else if (!config.permissionMode || config.permissionMode === 'sandboxed-auto') args.push('--sandbox', '--dangerously-skip-permissions');
    else args.push('--mode', config.permissionMode);
    if (req.resumeSessionId) args.push('--conversation', req.resumeSessionId);
    args.push(...(config.extraArgs ?? []));
    args.push(`-p=Your full instructions are in the file ${promptFile}. Read that file first and follow it exactly. Do not modify that file.`);

    const started = Date.now();
    let sessionId: string | undefined;
    let result: any;
    let text = '';
    let partialAt = 0;

    const { env, unset } = agentEnv(config);
    const proc = await runProc(cmd, {
      cwd: req.cwd,
      args,
      env,
      unsetEnv: unset,
      timeoutMs: (config.timeoutMinutes ?? 45) * 60_000,
      logFile: req.logFile,
      onSpawn: req.onSpawn,
      onStdoutLine(line) {
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.event === 'init') {
          sessionId = ev.conversation_id;
          req.onEvent({ kind: 'info', text: `session ${sessionId} · model ${ev.init?.model ?? '?'}` });
        } else if (ev.event === 'step_update') {
          const s = ev.step_update ?? {};
          if (s.text_delta) {
            text += s.text_delta;
            // Stream the reply as it is written (throttled), like the Claude adapter.
            if (req.onPartial && s.step_type === 'agent_response' && Date.now() - partialAt > 120) {
              partialAt = Date.now();
              req.onPartial(text);
            }
          }
          if (s.state === 'DONE') {
            if (s.step_type === 'agent_response' && text.trim()) {
              req.onPartial?.('');
              req.onEvent({ kind: 'text', text });
              text = '';
            } else if (s.step_type && s.step_type !== 'user_input' && s.step_type !== 'agent_response') {
              const p = s.tool_info?.parameters ?? {};
              const arg = p.Path ?? p.CommandLine ?? p.Command ?? p.Query ?? p.SearchPath ?? Object.values(p)[0] ?? '';
              req.onEvent({ kind: 'tool', text: oneLine(`${s.tool_name ?? s.step_type} ${String(arg).split(/[\\/]/).pop()}`, 120) });
            }
          }
        } else if (ev.event === 'result') {
          result = ev.result;
        }
      },
    });

    const ok = proc.code === 0 && result?.status === 'SUCCESS';
    const u = result?.usage ?? {};
    return {
      ok,
      exitCode: proc.code,
      summary: result?.response ?? text,
      sessionId: result?.conversation_id ?? sessionId,
      inputTokens: u.input_tokens != null ? u.input_tokens - (u.cache_read_tokens ?? 0) : undefined,
      cachedInputTokens: u.cache_read_tokens || undefined,
      outputTokens: u.output_tokens != null ? u.output_tokens + (u.thinking_tokens ?? 0) : undefined,
      durationMs: Date.now() - started,
      error: ok ? undefined : proc.timedOut ? 'timed out' : oneLine(result?.status ?? (proc.stderr || `exit code ${proc.code}`), 400),
    };
  },
};
