import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** How Foundry drives an agent. Any Anthropic-compatible model runs through `claude-code`. */
export type AgentKind = 'claude-code' | 'codex' | 'antigravity';

export interface AgentConfig {
  kind: AgentKind;
  description?: string;
  /** Override the executable (default: `claude` or `codex` on PATH). */
  command?: string;
  model?: string;
  /** Extra environment for the agent process. Values may reference `${VAR}`. */
  env?: Record<string, string>;
  /** Env vars that must be set for this agent to work (e.g. an API key). */
  requiredEnv?: string[];
  /**
   * Env vars that must match (case-insensitive regex) in the environment Foundry runs in,
   * e.g. { "ANTHROPIC_BASE_URL": "deepseek" } for a claude CLI pointed at DeepSeek by the shell.
   */
  expectEnv?: Record<string, string>;
  /** Env vars removed before starting the agent (e.g. so a shell's DeepSeek settings don't leak into real Claude). */
  unsetEnv?: string[];
  /**
   * Separate login profile for this agent's CLI (CLAUDE_CONFIG_DIR / CODEX_HOME). Lets two agents share one CLI
   * with different accounts. Sign in once with `foundry login <agent>`. `~` is your home folder.
   */
  profileDir?: string;
  /**
   * Reasoning effort: low | medium | high | xhigh | max. claude-code gets `--effort` (and CLAUDE_CODE_EFFORT_LEVEL,
   * overriding an envFile); codex gets `-c model_reasoning_effort=...`.
   */
  effort?: string;
  /** How this agent is paid for, shown in the UI. Detected automatically when left out. */
  billing?: { type: 'plan' | 'api'; label: string; note?: string };
  /** Set false to keep an agent configured but never use it. */
  enabled?: boolean;
  /**
   * File of environment settings applied to this agent only, e.g. the `$env:ANTHROPIC_BASE_URL="..."` lines you would
   * paste into PowerShell. Accepts `$env:NAME="value"`, `NAME=value`, `export NAME=value` and `set NAME=value`.
   * Keeps keys out of repo config; put the path in your user config (~/.foundry/config.json).
   */
  envFile?: string;
  /** claude-code: permission mode when the agent is writing code. */
  permissionMode?: string;
  /** claude-code: tools pre-approved when writing (e.g. "Bash(npm test:*)"). */
  allowedTools?: string[];
  /** codex: sandbox when writing code. */
  sandbox?: string;
  /** codex: run through the experimental `codex app-server` protocol, which streams replies live (opt-in). */
  streaming?: boolean;
  extraArgs?: string[];
  timeoutMinutes?: number;
  /**
   * USD per million tokens. When set, Foundry estimates run cost from token counts
   * (use for API-billed agents such as DeepSeek). Otherwise the agent's own reported cost is used.
   */
  pricing?: { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number };
}

export interface BudgetConfig {
  /** Stop starting new runs on a task once it has spent this much. */
  perTaskUsd?: number;
  /** Cap for a single run (enforced mid-run by Claude Code via --max-budget-usd). */
  perRunUsd?: number;
  /** Daily cap per agent; key "*" applies to agents without their own entry. */
  dailyUsd?: Record<string, number>;
}

/** Task kinds the planner can assign; routing maps each to an agent. */
export const TASK_KINDS: Record<string, string> = {
  implement: 'new feature or behaviour change that needs careful engineering',
  fix: 'bug fix',
  tests: 'adding or repairing tests only',
  refactor: 'restructuring code without changing behaviour; needs judgment across files',
  docs: 'documentation, comments, README, changelog',
  bulk: 'mechanical, repetitive edits across many files (renames, codemods, formatting)',
};

export interface TeamPolicy {
  helperJobs?: Record<string, string>;
  delegationLevel?: number;
  maximizePlanCredits?: boolean;
}

export interface FoundryConfig {
  team?: TeamPolicy;
  defaultAgent: string;
  defaultReviewer: string;
  /** Shell command run in the worktree by `foundry test` (e.g. "npm test"). */
  testCommand?: string;
  /** Gates checked by `foundry approve` (bypass with --force). */
  requireReview: boolean;
  requireTests: boolean;
  /**
   * cross: a different agent reviews in its own run (default). self: the writer checks its own diff in the same turn
   * and ends with a verdict, with no extra run. none: tests only.
   */
  reviewMode: 'cross' | 'self' | 'none';
  /** Approval needs an independent (cross) review, even when tasks run in self or none mode. */
  requireCrossReview: boolean;
  /** How many review -> fix rounds `foundry auto` may do. */
  maxFixRounds: number;
  /** Where worktrees live. Default: ~/.foundry/worktrees/<repo>. */
  worktreeRoot?: string;
  /** Agent that breaks big requests into tasks (`foundry plan`). */
  planner: string;
  /** Task kind -> agent. Unusable or missing targets fall back to defaultAgent. */
  routing: Record<string, string>;
  /** How many plan steps may run at once. */
  maxParallel: number;
  /** Continue the agent's previous session on `fix` instead of starting cold. */
  resumeSessions: boolean;
  /** Files `foundry memory sync` writes shared memory into. */
  memoryFiles: string[];
  budget: BudgetConfig;
  agents: Record<string, AgentConfig>;
  /** Browser for agents (Playwright MCP): off unless enabled for the project. */
  browser?: { enabled?: boolean; headed?: boolean };
}

export const FOUNDRY_DIR = '.foundry';

/** Env vars that point the claude CLI at a non-Anthropic endpoint or model. */
export const ANTHROPIC_ENV = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
];

/** Alternative DeepSeek setup that doesn't depend on the shell: Foundry sets the endpoint from DEEPSEEK_API_KEY. */
export const DEEPSEEK_API_KEY_AGENT: AgentConfig = {
  kind: 'claude-code',
  description: "DeepSeek via its Anthropic-compatible API, key from DEEPSEEK_API_KEY",
  model: 'deepseek-chat',
  requiredEnv: ['DEEPSEEK_API_KEY'],
  env: {
    ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: '${DEEPSEEK_API_KEY}',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: 'deepseek-chat',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-chat',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-chat',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    API_TIMEOUT_MS: '600000',
  },
  permissionMode: 'acceptEdits',
  timeoutMinutes: 45,
};

export function defaultConfig(testCommand?: string): FoundryConfig {
  return {
    defaultAgent: 'codex',
    defaultReviewer: 'gemini',
    testCommand,
    requireReview: true,
    requireTests: Boolean(testCommand),
    maxFixRounds: 2,
    reviewMode: 'cross',
    requireCrossReview: false,
    planner: 'claude',
    routing: {
      implement: 'codex',
      fix: 'codex',
      tests: 'codex',
      refactor: 'claude',
      docs: 'deepseek',
      bulk: 'deepseek',
    },
    maxParallel: 2,
    resumeSessions: true,
    memoryFiles: ['AGENTS.md', 'CLAUDE.md'],
    budget: {},
    agents: {
      claude: {
        kind: 'claude-code',
        description: 'Claude Code with your Claude account, in its own CLI profile (sign in: foundry login claude)',
        profileDir: '~/.foundry/profiles/claude',
        model: 'claude-opus-5-5',
        effort: 'medium',
        // A shell set up for DeepSeek (or another endpoint) must not redirect real Claude.
        unsetEnv: ANTHROPIC_ENV,
        // Writers run tests and project commands without asking (headless runs cannot prompt). Reviews stay read-only.
        permissionMode: 'bypassPermissions',
        timeoutMinutes: 45,
      },
      codex: {
        kind: 'codex',
        description: 'OpenAI Codex CLI (your ChatGPT plan or API key)',
        model: 'gpt-6.1-sol',
        effort: 'medium',
        sandbox: 'workspace-write',
        timeoutMinutes: 45,
      },
      gemini: {
        kind: 'antigravity',
        description: 'Gemini 4 Neon via the Antigravity CLI (your Google AI plan; sign in: foundry login gemini)',
        model: 'gemini-4-neon',
        effort: 'medium',
        timeoutMinutes: 45,
      },
      deepseek: {
        kind: 'claude-code',
        description: 'DeepSeek through the claude CLI; endpoint and key from an envFile (user config) or your shell',
        expectEnv: { ANTHROPIC_BASE_URL: 'deepseek' },
        effort: 'medium',
        permissionMode: 'acceptEdits',
        allowedTools: ['Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(git status:*)', 'Bash(git diff:*)'],
        timeoutMinutes: 45,
      },
    },
  };
}

export function configPath(repo: string): string {
  return join(repo, FOUNDRY_DIR, 'config.json');
}

export function memoryPath(repo: string): string {
  return join(repo, FOUNDRY_DIR, 'memory.md');
}

export function stateDir(repo: string): string {
  return join(repo, FOUNDRY_DIR, 'state');
}

export function isInitialized(repo: string): boolean {
  return existsSync(configPath(repo));
}

/** Machine-specific settings shared by every repo (agent env files, profiles, ...). */
export function userConfigPath(): string {
  return join(homedir(), '.foundry', 'config.json');
}

/** Raw layers as stored on disk. Repo config holds project overrides; user config holds machine-specific ones. */
export type RawConfig = Partial<Omit<FoundryConfig, 'agents' | 'budget'>> & {
  agents?: Record<string, Partial<AgentConfig>>;
  budget?: BudgetConfig;
};

function readJson(p: string): RawConfig {
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch (e: any) {
    throw new Error(`Could not read ${p}: ${e.message}`);
  }
}

export function readUserConfig(): RawConfig {
  return readJson(userConfigPath());
}

export function readRepoConfig(repo: string): RawConfig {
  return readJson(configPath(repo));
}

function writeJson(p: string, data: RawConfig): void {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
}

export function writeRepoConfig(repo: string, data: RawConfig): void {
  writeJson(configPath(repo), data);
}

export function writeUserConfig(data: RawConfig): void {
  writeJson(userConfigPath(), data);
}

function mergeAgent(base: Partial<AgentConfig> | undefined, over: Partial<AgentConfig> | undefined): Partial<AgentConfig> {
  if (!base) return { ...over };
  if (!over) return { ...base };
  return { ...base, ...over, env: base.env || over.env ? { ...base.env, ...over.env } : undefined };
}

/**
 * Effective config = Foundry defaults, then the repo's overrides, then the user's agent overrides.
 * Agents merge key by key, so a repo can change one setting of a built-in agent or add its own agents.
 */
export function buildConfig(repoRaw: RawConfig, userRaw: RawConfig): FoundryConfig {
  const base = defaultConfig(repoRaw.testCommand);
  const names = new Set([...Object.keys(base.agents), ...Object.keys(repoRaw.agents ?? {}), ...Object.keys(userRaw.agents ?? {})]);
  const agents: Record<string, AgentConfig> = {};
  for (const n of names) {
    const merged = mergeAgent(mergeAgent(base.agents[n], repoRaw.agents?.[n]), userRaw.agents?.[n]);
    if (merged.kind) agents[n] = merged as AgentConfig;
  }
  return {
    ...base,
    ...(repoRaw as Partial<FoundryConfig>),
    routing: { ...base.routing, ...repoRaw.routing },
    budget: { ...base.budget, ...repoRaw.budget },
    agents,
  };
}

export function loadConfig(repo: string): FoundryConfig {
  if (!existsSync(configPath(repo))) {
    throw new Error(`No ${FOUNDRY_DIR}/config.json here. Run \`foundry init\` first.`);
  }
  return buildConfig(readRepoConfig(repo), readUserConfig());
}

/**
 * Per-session overrides (a team setup chosen for one session) layered on an effective config, in memory only.
 * Agents merge key by key, like the repo/user layers.
 */
export function applyOverrides(cfg: FoundryConfig, over: RawConfig | undefined): FoundryConfig {
  if (!over || !Object.keys(over).length) return cfg;
  const agents: Record<string, AgentConfig> = { ...cfg.agents };
  for (const [n, a] of Object.entries(over.agents ?? {})) {
    if (agents[n]) agents[n] = { ...agents[n], ...a, env: agents[n].env || a.env ? { ...agents[n].env, ...a.env } : undefined } as AgentConfig;
  }
  return {
    ...cfg,
    ...(over as Partial<FoundryConfig>),
    routing: { ...cfg.routing, ...over.routing },
    budget: { ...cfg.budget, ...over.budget },
    agents,
  };
}

/** Defaults plus user overrides, for commands that work outside a Foundry repo. */
export function standaloneConfig(): FoundryConfig {
  return buildConfig({}, readUserConfig());
}

export function getAgent(cfg: FoundryConfig, name: string): AgentConfig {
  const a = cfg.agents[name];
  if (!a) {
    throw new Error(`Unknown agent "${name}". Configured: ${Object.keys(cfg.agents).join(', ')}`);
  }
  return a;
}

export function readMemory(repo: string): string {
  const p = memoryPath(repo);
  return existsSync(p) ? readFileSync(p, 'utf8').trim() : '';
}

/** Expand ${VAR} references against the current environment. */
export function expandEnv(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    out[k] = v.replace(/\$\{(\w+)\}/g, (_, name: string) => process.env[name] ?? '');
  }
  return out;
}

export function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(2)) : p;
}

/** Parse a shell-style env file. Unknown lines and comments are ignored. */
export function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = /^(?:\$env:|export\s+|set\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/i.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** The environment changes to make when starting this agent's CLI. */
export function agentEnv(agent: AgentConfig): { env: Record<string, string>; unset: string[] } {
  const fromFile = agent.envFile && existsSync(expandHome(agent.envFile)) ? parseEnvFile(expandHome(agent.envFile)) : {};
  const env = { ...fromFile, ...expandEnv(agent.env) };
  if (agent.effort && agent.kind === 'claude-code') env.CLAUDE_CODE_EFFORT_LEVEL = agent.effort;
  const unset = [...(agent.unsetEnv ?? [])];
  const profileVar = agent.kind === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
  if (agent.profileDir) env[profileVar] = expandHome(agent.profileDir);
  // Don't let a Foundry profile leak from a parent process (e.g. the lead session) into another agent.
  else if (/[\\/]\.foundry[\\/]profiles[\\/]/.test(process.env[profileVar] ?? '')) unset.push(profileVar);
  return { env, unset };
}

/** Problems with the environment for this agent (missing keys, endpoint not pointed where expected). */
export function envProblems(agent: AgentConfig): string[] {
  if (agent.envFile && !existsSync(expandHome(agent.envFile))) return [`env file not found: ${agent.envFile}`];
  // Check what the agent will actually see: this process's env, minus unset vars, plus its own settings.
  const { env, unset } = agentEnv(agent);
  const effective: Record<string, string | undefined> = { ...process.env };
  for (const k of unset) delete effective[k];
  Object.assign(effective, env);
  const problems = (agent.requiredEnv ?? []).filter((v) => !effective[v]).map((v) => `needs ${v}`);
  for (const [k, pattern] of Object.entries(agent.expectEnv ?? {})) {
    const v = effective[k];
    if (!v || !new RegExp(pattern, 'i').test(v)) problems.push(`${k} must point to ${pattern} (set it in the shell or an envFile)`);
  }
  return problems;
}

/** @deprecated use envProblems */
export function missingEnv(agent: AgentConfig): string[] {
  return envProblems(agent);
}

export function writeInitFiles(repo: string, testCommand?: string): string[] {
  const created: string[] = [];
  const dir = join(repo, FOUNDRY_DIR);
  mkdirSync(dir, { recursive: true });
  const files: Array<[string, string]> = [
    // Only project overrides live here; everything else comes from Foundry's defaults (see `foundry dash` → s).
    ['config.json', JSON.stringify(testCommand ? { testCommand, requireTests: true } : {}, null, 2) + '\n'],
    [
      'memory.md',
      [
        '# Shared project memory',
        '',
        'Every agent Foundry runs (Claude, Codex, DeepSeek, ...) gets this file in its prompt.',
        'Keep it short: conventions, gotchas, decisions. Add to it with `foundry memory add "..."`.',
        '',
      ].join('\n'),
    ],
    ['.gitignore', 'state/\n'],
  ];
  for (const [name, content] of files) {
    const p = join(dir, name);
    if (!existsSync(p)) {
      writeFileSync(p, content);
      created.push(join(FOUNDRY_DIR, name));
    }
  }
  return created;
}
