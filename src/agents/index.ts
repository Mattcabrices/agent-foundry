import type { AgentKind } from '../config.ts';
import { claudeCode } from './claude.ts';
import { codex } from './codex.ts';
import { antigravity } from './antigravity.ts';
import type { AgentAdapter } from './types.ts';

const adapters: Record<AgentKind, AgentAdapter> = {
  'claude-code': claudeCode,
  codex,
  antigravity,
};

export function adapterFor(kind: AgentKind): AgentAdapter {
  const a = adapters[kind];
  if (!a) throw new Error(`Unsupported agent kind "${kind}". Supported: ${Object.keys(adapters).join(', ')}`);
  return a;
}

export type { AgentAdapter, AgentEvent, AgentMode, AgentRunRequest, AgentRunResult } from './types.ts';
