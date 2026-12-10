import type { AgentConfig } from '../config.ts';

/** `write` may edit the worktree; `review` must be read-only. */
export type AgentMode = 'write' | 'review';

export type AgentEvent =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; text: string }
  /** Output of the most recent tool call (command output, tool result), shown when you click that step. */
  | { kind: 'toolout'; text: string }
  | { kind: 'info'; text: string }
  | { kind: 'error'; text: string };

export interface AgentRunRequest {
  name: string;
  config: AgentConfig;
  mode: AgentMode;
  prompt: string;
  cwd: string;
  /** Raw JSONL output of the agent CLI. */
  logFile: string;
  /** Scratch file the adapter may use for the final message. */
  lastMessageFile: string;
  onEvent: (e: AgentEvent) => void;
  /** Continue this earlier session instead of starting a new one. */
  resumeSessionId?: string;
  /** Called with the agent process's pid once it starts. */
  onSpawn?: (pid: number) => void;
  /** Hard spend cap for this run, where the agent CLI supports one. */
  maxBudgetUsd?: number;
}

export interface AgentRunResult {
  ok: boolean;
  exitCode: number;
  summary: string;
  sessionId?: string;
  rateLimits?: unknown;
  costUsd?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  error?: string;
}

export interface AgentAdapter {
  defaultCommand: string;
  run(req: AgentRunRequest): Promise<AgentRunResult>;
}
