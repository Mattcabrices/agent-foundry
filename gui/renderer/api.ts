/** Typed access to the main process (exposed by gui/preload.ts). */

export interface FoundryBridge {
  call<T = any>(name: string, payload?: unknown): Promise<T>;
  on(channel: 'foundry:notify' | 'foundry:ops' | 'foundry:task-created' | 'foundry:lead' | 'foundry:lead-partial' | 'foundry:find', cb: (payload: any) => void): () => void;
}

declare global {
  interface Window {
    foundry: FoundryBridge;
  }
}

export const api = {
  call: <T = any>(name: string, payload?: unknown) => window.foundry.call<T>(name, payload),
  on: (channel: Parameters<FoundryBridge['on']>[0], cb: (payload: any) => void) => window.foundry.on(channel, cb),
};

export interface Project {
  path: string;
  name: string;
  initialized: boolean;
  branch: string;
  exists: boolean;
}

export interface RunInfo {
  n: number;
  kind: string;
  agent: string;
  model?: string;
  effort?: string;
  startedAt: string;
  endedAt?: string;
  ok?: boolean;
  summary?: string;
  error?: string;
  costUsd?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  contextTokens?: number;
  resumed?: boolean;
  logFile: string;
}

export interface TaskInfo {
  id: number;
  parentTaskId: number | null;
  archived: boolean;
  sessionBlocks: Record<string, { reason: string; at: string }>;
  title: string;
  prompt: string;
  agent: string;
  status: 'running' | 'ready' | 'failed' | 'merged' | 'rejected';
  branch: string;
  baseBranch: string;
  baseSha: string;
  worktree: string;
  notes: Array<{ text: string; at: string; agent?: string }>;
  stopRequested: boolean;
  operation: string | null;
  busy: { kind: string; agent: string; startedAt: string } | null;
  partial?: { agent: string; text: string } | null;
  tests: { passed: boolean; exitCode: number } | null;
  review: { verdict: 'approve' | 'changes' | 'unknown'; agent: string; notes: string; kind?: 'cross' | 'self' } | null;
  reviewText: string;
  reviewMode: 'cross' | 'self' | 'none';
  gates: { ok: boolean; problems: string[] };
  planId: number | null;
  planStep: number | null;
  dependsOn: number[];
  unmergedDeps: number[];
  createdAt: string;
  updatedAt: string;
  cost: number;
  runs: RunInfo[];
}

export interface FeedEvent {
  ts: string;
  src: string;
  kind: 'text' | 'tool' | 'toolout' | 'diff' | 'todos' | 'thinking' | 'info' | 'error' | 'step' | 'output' | 'user' | 'btw' | 'btw-answer';
  text: string;
}

export interface AgentInfo {
  name: string;
  kind: string;
  model: string | null;
  effort: string | null;
  models?: string[];
  description: string;
  usable: boolean;
  sessionBlocked?: boolean;
  billing?: { type: 'api' | 'plan'; label: string };
  reason: string | null;
  roles: string[];
}

export const AGENT_COLORS: Record<string, string> = {
  claude: '#e0875c',
  codex: '#4fd1c5',
  deepseek: '#6aa0ff',
  gemini: '#a78bfa',
  shell: '#8b8f98',
  foundry: '#8b8f98',
};

export function agentColor(name: string): string {
  return AGENT_COLORS[name] ?? '#e5c07b';
}

export function duration(fromIso: string, toIso?: string): string {
  const ms = (toIso ? Date.parse(toIso) : Date.now()) - Date.parse(fromIso);
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function ago(iso: string): string {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
