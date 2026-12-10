/** Provider token estimates, with explicit agent pricing taking precedence. */
import { agentEnv, type AgentConfig } from './config.ts';
export const DEEPSEEK_PRICING_SOURCE = 'https://api-docs.deepseek.com/quick_start/pricing/';
export function pricingOf(agent: AgentConfig | undefined, at = new Date()): AgentConfig['pricing'] {
  if (!agent) return undefined;
  if (agent.pricing) return agent.pricing;
  const env = agentEnv(agent).env;
  if (!/^https:\/\/api\.deepseek\.com(?:\/|$)/i.test(env.ANTHROPIC_BASE_URL ?? '')) return undefined;
  const model = (agent.model ?? env.ANTHROPIC_MODEL ?? '').replace(/\[.*$/, '').toLowerCase();
  const flash = ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model);
  const pro = model === 'deepseek-v4-pro';
  if (!flash && !pro) return undefined; // Never guess rates for an unrecognised model.
  // Weekday peak windows per provider docs. Chinese public holidays can make these estimates high.
  const h = at.getUTCHours(), day = at.getUTCDay();
  const peak = day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
  const factor = peak ? 1 : 0.5;
  return { inputPerMTok: (flash ? 0.30 : 1.32) * factor,
    cachedInputPerMTok: (flash ? 0.006 : 0.044) * factor, outputPerMTok: (flash ? 1.20 : 3.96) * factor };
}
