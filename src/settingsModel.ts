/**
 * Settings logic with no UI: which settings exist, where each value comes from (repo / user / default),
 * where a change is written, presets, validation and saving. Used by the desktop app.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  buildConfig,
  readRepoConfig,
  readUserConfig,
  TASK_KINDS,
  writeRepoConfig,
  writeUserConfig,
  type AgentConfig,
  type FoundryConfig,
  type RawConfig,
} from './config.ts';
import { agentStatusFor, type Foundry } from './foundry.ts';

export type SettingSource = 'user' | 'repo' | 'default';
export type SettingType = 'agent' | 'enum' | 'bool' | 'number' | 'text';

export interface SettingRow {
  id: string;
  section: string;
  label: string;
  path: string[];
  type: SettingType;
  /** project = always the repo config; agent = the layer that already defines it (user first), else repo. */
  rule: 'project' | 'agent';
  options?: string[];
  help: string;
}

export interface SettingsDraft {
  repo: RawConfig;
  user: RawConfig;
}

export interface EvaluatedRow extends SettingRow {
  value: unknown;
  source: SettingSource;
  problem?: string;
}

export interface SettingsView {
  rows: EvaluatedRow[];
  agents: Array<{ name: string; kind: string; usable: boolean; reason?: string; enabled: boolean }>;
  preset: string;
  presets: string[];
}

// ---------- helpers ----------

export function getIn(obj: any, path: string[]): any {
  return path.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setIn(obj: any, path: string[], value: any): void {
  let o = obj;
  for (const k of path.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  const last = path[path.length - 1];
  if (value === undefined) delete o[last];
  else o[last] = value;
}

function prune(obj: any, path: string[]): void {
  for (let depth = path.length - 1; depth >= 1; depth--) {
    const node = getIn(obj, path.slice(0, depth));
    if (!node || typeof node !== 'object' || Object.keys(node).length) return;
    const parent = depth === 1 ? obj : getIn(obj, path.slice(0, depth - 1));
    delete parent[path[depth - 1]];
  }
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x ?? {}));

function codexModels(): string[] {
  try {
    const p = join(homedir(), '.codex', 'models_cache.json');
    if (!existsSync(p)) return [];
    const slugs = [...readFileSync(p, 'utf8').matchAll(/"slug"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
    return [...new Set(slugs)].sort().reverse();
  } catch {
    return [];
  }
}

const ANTHROPIC_MODELS = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function modelSuggestions(ag: AgentConfig): string[] {
  if (ag.kind === 'codex') return codexModels();
  if (ag.kind === 'claude-code') return ag.envFile || ag.expectEnv ? [] : ANTHROPIC_MODELS;
  return ag.model ? [ag.model] : [];
}

// ---------- rows ----------

export function settingRows(cfg: FoundryConfig): SettingRow[] {
  const agents = Object.keys(cfg.agents);
  const row = (r: Omit<SettingRow, 'id'>): SettingRow => ({ ...r, id: r.path.join('.') });
  const rows: SettingRow[] = [
    row({ section: 'Team', label: 'Lead / planner', path: ['planner'], type: 'agent', rule: 'project', help: 'Splits big requests into tasks and leads the lead chat.' }),
    row({ section: 'Team', label: 'Default writer', path: ['defaultAgent'], type: 'agent', rule: 'project', help: 'Agent used when a task names none.' }),
    row({ section: 'Team', label: 'Default reviewer', path: ['defaultReviewer'], type: 'agent', rule: 'project', help: 'Reviews work by other agents (falls back to another usable agent).' }),
    row({
      section: 'Review',
      label: 'Review mode',
      path: ['reviewMode'],
      type: 'enum',
      options: ['cross', 'self', 'none'],
      rule: 'project',
      help: 'cross: a different agent reviews in its own run. self: the writer checks its diff in the same turn (no extra run). none: tests only.',
    }),
    row({ section: 'Review', label: 'Require cross review', path: ['requireCrossReview'], type: 'bool', rule: 'project', help: 'Approval needs an independent review even for self/none tasks.' }),
    row({ section: 'Review', label: 'Require review', path: ['requireReview'], type: 'bool', rule: 'project', help: 'Approval needs an approving review (or self-check).' }),
    row({ section: 'Review', label: 'Require tests', path: ['requireTests'], type: 'bool', rule: 'project', help: 'Approval needs the test command to pass.' }),
    row({ section: 'Review', label: 'Test command', path: ['testCommand'], type: 'text', rule: 'project', help: 'Run in each task worktree, e.g. npm test. Empty = none.' }),
    row({ section: 'Review', label: 'Fix rounds', path: ['maxFixRounds'], type: 'number', rule: 'project', help: 'How many review → fix rounds the auto loop may do.' }),
    row({ section: 'Browser', label: 'Browser for agents', path: ['browser', 'enabled'], type: 'bool', rule: 'project', help: 'Give Claude, DeepSeek and Codex a browser (Playwright, using Edge, a fresh profile with none of your logins) to open pages, click and take screenshots. Web pages can try to steer an agent, and for Codex it opens the web its sandbox normally blocks, so leave it off unless you need it. Not for Gemini or the lead. Needs: npm install -g @playwright/mcp.' }),
    row({ section: 'Browser', label: 'Show the browser window', path: ['browser', 'headed'], type: 'bool', rule: 'project', help: 'Show the browser while agents use it. Off = it runs hidden; screenshots appear in the Browser pane.' }),
    row({ section: 'Team', label: 'Parallel plan steps', path: ['maxParallel'], type: 'number', rule: 'project', help: 'How many plan steps run at once.' }),
  ];
  for (const a of agents) {
    rows.push(
      row({ section: 'Agents', label: `${a}: enabled`, path: ['agents', a, 'enabled'], type: 'bool', rule: 'project', help: `Use ${a} in this project.` }),
      row({ section: 'Agents', label: `${a}: model`, path: ['agents', a, 'model'], type: 'text', options: modelSuggestions(cfg.agents[a]), rule: 'agent', help: 'Model id. Empty = its env file / CLI default.' }),
      row({ section: 'Agents', label: `${a}: effort`, path: ['agents', a, 'effort'], type: 'enum', options: ['', ...EFFORTS], rule: 'agent', help: 'Reasoning effort. Higher = better on hard work, more usage.' }),
    );
    if (cfg.agents[a]?.kind === 'codex') {
      rows.push(row({ section: 'Agents', label: `${a}: streaming (experimental)`, path: ['agents', a, 'streaming'], type: 'bool', rule: 'agent', help: 'Run Codex through its experimental app-server protocol so replies stream in live (plus diffs and context size). Off = the stable codex exec driver.' }));
    }
  }
  for (const kind of Object.keys(TASK_KINDS)) {
    rows.push(row({ section: 'Routing', label: kind, path: ['routing', kind], type: 'agent', rule: 'project', help: TASK_KINDS[kind] }));
  }
  rows.push(
    row({ section: 'Budgets', label: 'Per task (USD)', path: ['budget', 'perTaskUsd'], type: 'number', rule: 'project', help: 'Stop starting runs on a task past this. Empty = no cap.' }),
    row({ section: 'Budgets', label: 'Per run (USD)', path: ['budget', 'perRunUsd'], type: 'number', rule: 'project', help: 'Mid-run cap for Claude Code agents. Empty = no cap.' }),
  );
  for (const a of [...agents, '*']) {
    rows.push(row({ section: 'Budgets', label: `Daily: ${a === '*' ? 'any other agent' : a}`, path: ['budget', 'dailyUsd', a], type: 'number', rule: 'project', help: 'Daily cap. Empty = no cap.' }));
  }
  return rows;
}

// ---------- evaluate / change ----------

export function loadDraft(repo: string): SettingsDraft {
  return { repo: readRepoConfig(repo), user: readUserConfig() };
}

function sourceOf(d: SettingsDraft, r: SettingRow): SettingSource {
  if (r.rule === 'agent' && getIn(d.user, r.path) !== undefined) return 'user';
  if (getIn(d.repo, r.path) !== undefined) return 'repo';
  if (getIn(d.user, r.path) !== undefined) return 'user';
  return 'default';
}

export function evaluateSettings(d: SettingsDraft): SettingsView {
  const eff = buildConfig(d.repo, d.user);
  const names = Object.keys(eff.agents);
  const rows = settingRows(eff).map((r) => {
    let value = getIn(eff, r.path);
    // Agent switches default on (enabled), except opt-in ones such as Codex streaming.
    if (r.type === 'bool' && r.path[0] === 'agents') value = r.path[2] === 'streaming' ? value === true : value !== false;
    let problem: string | undefined;
    if (r.type === 'agent' && typeof value === 'string') {
      const st = agentStatusFor(eff, value);
      if (!st.usable) problem = st.reason;
    }
    return { ...r, value, source: sourceOf(d, r), problem };
  });
  const enabled = names.filter((n) => eff.agents[n].enabled !== false);
  return {
    rows,
    agents: names.map((n) => {
      const st = agentStatusFor(eff, n);
      return { name: n, kind: eff.agents[n].kind, usable: st.usable, reason: st.reason, enabled: eff.agents[n].enabled !== false };
    }),
    preset: enabled.length === names.length ? 'all agents' : enabled.length === 1 ? `${enabled[0]} only` : 'custom',
    presets: ['all agents', ...names.map((n) => `${n} only`)],
  };
}

export function setSetting(d: SettingsDraft, path: string[], value: unknown): SettingsDraft {
  const next = clone(d);
  const row = settingRows(buildConfig(d.repo, d.user)).find((r) => r.id === path.join('.'));
  const rule = row?.rule ?? 'project';
  const layer: 'user' | 'repo' = rule === 'agent' && getIn(next.user, path) !== undefined ? 'user' : 'repo';
  let v: unknown = value === '' || value === null ? undefined : value;
  if (row?.type === 'bool' && path[0] === 'agents' && v === true) v = undefined; // enabled is the default
  if (row?.type === 'number' && typeof v === 'string') v = Number(v);
  setIn(next[layer], path, v);
  prune(next[layer], path);
  return next;
}

export function resetSetting(d: SettingsDraft, path: string[]): SettingsDraft {
  const next = clone(d);
  const layer: 'user' | 'repo' = getIn(next.user, path) !== undefined && getIn(next.repo, path) === undefined ? 'user' : 'repo';
  setIn(next[layer], path, undefined);
  prune(next[layer], path);
  return next;
}

export function applyPreset(d: SettingsDraft, name: string): SettingsDraft {
  const next = clone(d);
  const agents = Object.keys(buildConfig(d.repo, d.user).agents);
  for (const a of agents) {
    setIn(next.repo, ['agents', a, 'enabled'], undefined);
    prune(next.repo, ['agents', a, 'enabled']);
  }
  for (const k of ['planner', 'defaultAgent', 'defaultReviewer']) delete (next.repo as any)[k];
  delete next.repo.routing;
  if (name !== 'all agents') {
    const only = name.replace(/ only$/, '');
    for (const a of agents) if (a !== only) setIn(next.repo, ['agents', a, 'enabled'], false);
    next.repo.planner = only;
    next.repo.defaultAgent = only;
    next.repo.defaultReviewer = only;
    next.repo.routing = Object.fromEntries(Object.keys(TASK_KINDS).map((k) => [k, only]));
  }
  return next;
}

/** Problems that should stop a save. Pings agents whose model/effort/enablement changed. */
export async function validateSettings(f: Foundry, saved: SettingsDraft, d: SettingsDraft): Promise<string[]> {
  const eff = buildConfig(d.repo, d.user);
  const before = buildConfig(saved.repo, saved.user);
  const problems: string[] = [];
  for (const [k, label] of [
    ['planner', 'Lead / planner'],
    ['defaultAgent', 'Default writer'],
    ['defaultReviewer', 'Default reviewer'],
  ] as const) {
    const st = agentStatusFor(eff, eff[k]);
    if (!st.usable) problems.push(`${label} "${eff[k]}" is not usable (${st.reason})`);
  }
  for (const r of settingRows(eff).filter((x) => x.type === 'number')) {
    const v = getIn(eff, r.path);
    if (v !== undefined && (typeof v !== 'number' || Number.isNaN(v) || v < 0)) problems.push(`${r.label} must be a positive number`);
  }
  const changed = Object.keys(eff.agents).filter((a) => {
    const b = before.agents[a];
    const n = eff.agents[a];
    return n.enabled !== false && (!b || b.model !== n.model || b.effort !== n.effort || b.enabled === false);
  });
  for (const a of changed) {
    const st = agentStatusFor(eff, a);
    if (!st.usable) {
      problems.push(`${a}: ${st.reason}`);
      continue;
    }
    const r = await f.ping(a, eff.agents[a]);
    if (!r.ok) problems.push(`${a}: ${r.error}`);
  }
  return problems;
}

export function saveSettings(repo: string, saved: SettingsDraft, d: SettingsDraft): string[] {
  const wrote: string[] = [];
  if (JSON.stringify(d.repo) !== JSON.stringify(saved.repo)) {
    writeRepoConfig(repo, d.repo);
    wrote.push('.foundry/config.json');
  }
  if (JSON.stringify(d.user) !== JSON.stringify(saved.user)) {
    writeUserConfig(d.user);
    wrote.push('~/.foundry/config.json');
  }
  return wrote;
}
