import { pricingOf } from './pricing.ts';
import type { AgentConfig, FoundryConfig } from './config.ts';
import type { AgentRunResult } from './agents/index.ts';
import type { Plan, RunRecord, Task } from './store.ts';

/** Cost of a run: estimated from tokens when the agent has pricing, else whatever the agent reported. */
export function runCost(
  agent: AgentConfig | undefined,
  r: Pick<AgentRunResult, 'costUsd' | 'inputTokens' | 'cachedInputTokens' | 'outputTokens'>,
  at?: Date,
): number | undefined {
  const p = pricingOf(agent, at);
  if (p && (r.inputTokens !== undefined || r.outputTokens !== undefined || r.cachedInputTokens !== undefined)) {
    const cachedRate = p.cachedInputPerMTok ?? p.inputPerMTok;
    return ((r.inputTokens ?? 0) * p.inputPerMTok + (r.cachedInputTokens ?? 0) * cachedRate + (r.outputTokens ?? 0) * p.outputPerMTok) / 1_000_000;
  }
  return r.costUsd;
}

function isToday(iso: string | undefined): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function allRuns(tasks: Task[], plans: Plan[]): RunRecord[] {
  return [...tasks.flatMap((t) => t.runs), ...plans.flatMap((p) => (p.plannerRun ? [p.plannerRun] : []))];
}

export function taskSpend(task: Task): number {
  return task.runs.reduce((s, r) => s + (r.costUsd ?? 0), 0);
}

export interface SpendSummary {
  today: Record<string, number>;
  todayTotal: number;
  allTime: Record<string, number>;
}

export function spendSummary(tasks: Task[], plans: Plan[], extra: RunRecord[] = []): SpendSummary {
  const today: Record<string, number> = {};
  const allTime: Record<string, number> = {};
  for (const r of [...allRuns(tasks, plans), ...extra]) {
    if (!r.costUsd) continue;
    allTime[r.agent] = (allTime[r.agent] ?? 0) + r.costUsd;
    if (isToday(r.startedAt)) today[r.agent] = (today[r.agent] ?? 0) + r.costUsd;
  }
  return { today, todayTotal: Object.values(today).reduce((a, b) => a + b, 0), allTime };
}

export function dailyCap(cfg: FoundryConfig, agent: string): number | undefined {
  return cfg.budget.dailyUsd?.[agent] ?? cfg.budget.dailyUsd?.['*'];
}

export class BudgetError extends Error {}

/**
 * Throws BudgetError if starting a run would break a cap. Returns the most this run may spend
 * (for agents that can enforce it mid-run), or undefined if uncapped.
 */
export function checkBudget(cfg: FoundryConfig, agent: string, task: Task | undefined, tasks: Task[], plans: Plan[], extra: RunRecord[] = []): number | undefined {
  const limits: number[] = [];
  if (task && cfg.budget.perTaskUsd !== undefined) {
    const left = cfg.budget.perTaskUsd - taskSpend(task);
    if (left <= 0) throw new BudgetError(`Task #${task.id} has used its $${cfg.budget.perTaskUsd.toFixed(2)} budget.`);
    limits.push(left);
  }
  const cap = dailyCap(cfg, agent);
  if (cap !== undefined) {
    const used = spendSummary(tasks, plans, extra).today[agent] ?? 0;
    if (used >= cap) throw new BudgetError(`Agent "${agent}" has reached its $${cap.toFixed(2)} daily budget ($${used.toFixed(2)} spent today).`);
    limits.push(cap - used);
  }
  if (cfg.budget.perRunUsd !== undefined) limits.push(cfg.budget.perRunUsd);
  return limits.length ? Math.max(0.01, Math.min(...limits)) : undefined;
}
