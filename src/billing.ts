/** Who pays for an agent's runs: a subscription plan (usage counts against limits) or an API (charged per token). */
import { pricingOf } from './pricing.ts';
import { agentEnv, type AgentConfig } from './config.ts';

export interface Billing {
  type: 'plan' | 'api';
  label: string;
  /** One line on how usage is counted for this agent. */
  note: string;
}

export function billingOf(agent: AgentConfig): Billing {
  if (agent.billing) return { type: agent.billing.type, label: agent.billing.label, note: agent.billing.note ?? '' };
  if (agent.kind === 'codex') {
    return { type: 'plan', label: 'ChatGPT plan', note: 'Counts against your ChatGPT plan’s Codex limits; no per-run charge.' };
  }
  if (agent.kind === 'antigravity') {
    return { type: 'plan', label: 'Google AI plan', note: 'Counts against your Google AI plan’s limits; no per-run charge.' };
  }
  // claude-code: Anthropic account unless it is pointed at another endpoint.
  const base = agentEnv(agent).env.ANTHROPIC_BASE_URL ?? '';
  if (agent.envFile || agent.expectEnv || /\/\//.test(base)) {
    const host = /deepseek/i.test(base) || /deepseek/i.test(JSON.stringify(agent.expectEnv ?? {})) ? 'DeepSeek' : base.replace(/^https?:\/\//, '').split('/')[0] || 'API';
    return {
      type: 'api',
      label: `${host} API credits`,
      note: pricingOf(agent) ? 'Charged per token from your balance; costs are estimated from your configured pricing.' : 'Charged per token from your balance. Add pricing in its config for accurate cost estimates.',
    };
  }
  return { type: 'plan', label: 'Claude plan', note: 'Counts against your Claude plan’s usage limits; no per-run charge.' };
}
