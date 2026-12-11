import type { AgentConfig } from '../config.ts';

/** `write` may edit the worktree; `review` must be read-only. */
export type AgentMode = 'write' | 'review';

export type AgentEvent =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; text: string }
  /** Output of the most recent tool call (command output, tool result), shown when you click that step. */
  | { kind: 'toolout'; text: string }
  /** A file change as unified-diff lines (`-old` / `+new`), attached to the tool call that made it. */
  | { kind: 'diff'; text: string }
  /** The agent's to-do list as JSON `[{text, status}]` (status: pending | in_progress | completed). */
  | { kind: 'todos'; text: string }
  /** The model's visible reasoning (Claude's thinking blocks), shown collapsed. */
  | { kind: 'thinking'; text: string }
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
  /** Give the agent a browser for this run (Playwright MCP); screenshots go to outputDir. */
  browser?: import('./browser.ts').BrowserOptions;
  /** The reply being written so far, as it streams ('' once the message is complete). Adapters that cannot stream ignore it. */
  onPartial?: (text: string) => void;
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
  /** Size of the context on the last model call (input incl. cache), i.e. how full the conversation is. */
  contextTokens?: number;
  durationMs: number;
  error?: string;
}

export interface AgentAdapter {
  defaultCommand: string;
  run(req: AgentRunRequest): Promise<AgentRunResult>;
}
