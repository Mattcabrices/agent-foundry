import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RawConfig } from './config.ts';
import { stateDir } from './config.ts';

export type TaskStatus = 'running' | 'ready' | 'failed' | 'merged' | 'rejected';
export type RunKind = 'write' | 'fix' | 'review' | 'test' | 'resolve';
/** cross = a different agent reviews in its own run; self = the writer checks its work in the same turn; none = tests only. */
export type ReviewMode = 'cross' | 'self' | 'none';

export interface RunRecord {
  n: number;
  kind: RunKind;
  agent: string;
  /** Model and effort the run was started with (after session and per-reply overrides). */
  model?: string;
  effort?: string;
  /** Process that owns this run; used to detect runs whose process died. */
  pid?: number;
  startedAt: string;
  endedAt?: string;
  ok?: boolean;
  exitCode?: number;
  summary?: string;
  error?: string;
  sessionId?: string;
  rateLimits?: unknown;
  costUsd?: number;
  inputTokens?: number;
  /** Context size on the run's last model call (Claude-driven agents). */
  contextTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  /** The agent (or test) process itself, so a stop can kill exactly it from any Foundry process. */
  childPid?: number;
  /** True when this run continued an earlier agent session. */
  resumed?: boolean;
  logFile: string;
}

export interface DelegationRequest {
  id: number;
  /** 0 means a lead session rather than a worker task. */
  parentTaskId: number;
  sessionOverrides?: RawConfig;
  options?: { review?: boolean; reviewMode?: ReviewMode; reviewer?: string; dependsOn?: number[] };
  source: string;
  requesterSession?: string;
  title: string;
  prompt: string;
  agent: string;
  status: 'pending' | 'starting' | 'started' | 'denied' | 'failed';
  createdAt: string;
  childTaskId?: number;
  launchPid?: number;
  error?: string;
  /** Started by the auto-approve setting rather than a click. */
  autoApproved?: boolean;
}

export interface AgentBlock { reason: string; at: string }

export interface Task {
  /** Whether the agent's latest turn saved any changes (false: a question or plan; no checks needed). */
  lastTurnChanged?: boolean;
  sessionKey?: string;
  archived?: boolean;
  applied?: Array<{ at: string; headSha: string; branch: string }>;
  parentTaskId?: number;
  sessionOverrides?: RawConfig;
  id: number;
  title: string;
  prompt: string;
  agent: string;
  status: TaskStatus;
  branch: string;
  worktree: string;
  baseBranch: string;
  baseSha: string;
  createdAt: string;
  updatedAt: string;
  runs: RunRecord[];
  review?: { verdict: 'approve' | 'changes' | 'unknown'; agent: string; notes: string; at: string; kind?: 'cross' | 'self' };
  /** Set by `stop`: the running step is killed and no further steps (tests, review, fixes) start. */
  stopRequested?: boolean;
  /** Notes typed while an agent was working; delivered to the writer after its current step. */
  notes?: Array<{ text: string; at: string; agent?: string }>;
  /** Process that created the task; lets a stuck "running" task with no runs be cleaned up. */
  ownerPid?: number;
  /** Owns the complete auto/check workflow, including gaps between individual runs. */
  workflowPid?: number;
  /** Overrides the project's reviewMode for this task. */
  reviewMode?: ReviewMode;
  tests?: { passed: boolean; exitCode: number; at: string; logFile: string };
  /** Tasks whose branches this one is stacked on; they must be merged first. */
  dependsOn?: number[];
  dependencyHeads?: Record<string, string>;
  planId?: number;
  planStep?: number;
}

export interface PlanStep {
  n: number;
  title: string;
  kind: string;
  prompt: string;
  agent: string;
  dependsOn: number[];
  /** Why this agent was picked (routing, fallback, override). */
  routeNote?: string;
  taskId?: number;
  /** Why the step could not start (budget, unusable agent, ...). */
  error?: string;
}

export interface Plan {
  sessionOverrides?: RawConfig;
  stopRequested?: boolean;
  id: number;
  request: string;
  planner: string;
  summary: string;
  createdAt: string;
  status: 'planning' | 'failed' | 'draft' | 'running' | 'done' | 'stopped';
  steps: PlanStep[];
  plannerRun?: RunRecord;
}

interface StoreFile {
  nextId: number;
  nextPlanId?: number;
  nextDelegationId?: number;
  delegations?: DelegationRequest[];
  leadRuns?: RunRecord[];
  sessionBlocks?: Record<string, Record<string, AgentBlock>>;
  sessionAgentChoices?: Record<string, Record<string, boolean>>;
  tasks: Task[];
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/**
 * Task state in .foundry/state/tasks.json. Several Foundry processes (CLI runs in different terminals,
 * the dashboard) may write at once, so every read-modify-write holds a lock file.
 */
export class Store {
  readonly dir: string;
  private readonly file: string;
  private readonly lockFile: string;

  constructor(repo: string) {
    this.dir = stateDir(repo);
    this.file = join(this.dir, 'tasks.json');
    this.lockFile = this.file + '.lock';
    mkdirSync(this.dir, { recursive: true });
  }

  private read(): StoreFile {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!existsSync(this.file)) return { nextId: 1, tasks: [] };
        return JSON.parse(readFileSync(this.file, 'utf8')) as StoreFile;
      } catch (e) {
        // Windows can briefly refuse reads while another process renames the file in.
        if (attempt >= 20) throw e;
        sleepSync(15);
      }
    }
  }

  private write(data: StoreFile): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, this.file);
        return;
      } catch (e) {
        if (attempt >= 40) throw e;
        sleepSync(25);
      }
    }
  }

  private withLock<T>(fn: () => T): T {
    const started = Date.now();
    for (;;) {
      try {
        closeSync(openSync(this.lockFile, 'wx'));
        break;
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e;
        try {
          if (Date.now() - statSync(this.lockFile).mtimeMs > 10_000) {
            unlinkSync(this.lockFile); // left behind by a crashed process
            continue;
          }
        } catch {
          continue; // lock vanished between checks
        }
        if (Date.now() - started > 20_000) throw new Error(`Timed out waiting for ${this.lockFile}`);
        sleepSync(20);
      }
    }
    try {
      return fn();
    } finally {
      try {
        unlinkSync(this.lockFile);
      } catch {
        /* ignore */
      }
    }
  }

  list(): Task[] {
    return this.read().tasks;
  }

  get(id: number): Task {
    const t = this.read().tasks.find((x) => x.id === id);
    if (!t) throw new Error(`No task #${id}. See \`foundry list\`.`);
    return t;
  }

  create(build: (id: number) => Omit<Task, 'id' | 'createdAt' | 'updatedAt'>): Task {
    return this.withLock(() => {
      const data = this.read();
      const id = data.nextId++;
      const now = new Date().toISOString();
      const task: Task = { id, createdAt: now, updatedAt: now, ...build(id) };
      data.tasks.push(task);
      this.write(data);
      return task;
    });
  }

  update(id: number, fn: (t: Task) => void): Task {
    return this.withLock(() => {
      const data = this.read();
      const t = data.tasks.find((x) => x.id === id);
      if (!t) throw new Error(`No task #${id}`);
      fn(t);
      t.updatedAt = new Date().toISOString();
      this.write(data);
      return t;
    });
  }

  runDir(id: number): string {
    const d = join(this.dir, 'runs', String(id));
    mkdirSync(d, { recursive: true });
    return d;
  }

  agentChoices(sessionKey: string): Record<string, boolean> { return this.read().sessionAgentChoices?.[sessionKey] ?? {}; }

  chooseSessionAgent(sessionKey: string, agent: string, enabled: boolean): void {
    this.withLock(() => {
      const data = this.read();
      ((data.sessionAgentChoices ??= {})[sessionKey] ??= {})[agent] = enabled;
      const blocks = (data.sessionBlocks ??= {})[sessionKey] ??= {};
      if (enabled) delete blocks[agent];
      else blocks[agent] = { reason: 'Disabled by you for this session.', at: new Date().toISOString() };
      this.write(data);
    });
  }

  agentBlocks(sessionKey: string): Record<string, AgentBlock> { return this.read().sessionBlocks?.[sessionKey] ?? {}; }

  blockAgent(sessionKey: string, agent: string, reason?: string): void {
    this.withLock(() => {
      const data = this.read();
      const blocks = (data.sessionBlocks ??= {})[sessionKey] ??= {};
      if (reason) blocks[agent] = { reason, at: new Date().toISOString() };
      else delete blocks[agent];
      this.write(data);
    });
  }

  listLeadRuns(): RunRecord[] { return this.read().leadRuns ?? []; }

  beginLeadRun(agent: string): number {
    return this.withLock(() => {
      const data = this.read();
      const runs = data.leadRuns ??= [];
      const n = (runs.at(-1)?.n ?? 0) + 1;
      runs.push({ n, kind: 'write', agent, pid: process.pid, startedAt: new Date().toISOString(), logFile: '' });
      this.write(data); return n;
    });
  }

  finishLeadRun(n: number, result: Partial<RunRecord>): void {
    this.withLock(() => {
      const data = this.read();
      const run = data.leadRuns?.find((r) => r.n === n);
      if (run) { Object.assign(run, result, { endedAt: new Date().toISOString() }); this.write(data); }
    });
  }

  listDelegations(): DelegationRequest[] { return this.read().delegations ?? []; }

  registerDelegation(request: Omit<DelegationRequest, 'id' | 'status' | 'createdAt'>): DelegationRequest {
    return this.withLock(() => {
      const data = this.read();
      const requests = data.delegations ??= [];
      const existing = requests.find((r) => r.parentTaskId === request.parentTaskId && r.source === request.source);
      if (existing) return existing;
      const id = data.nextDelegationId ?? 1;
      data.nextDelegationId = id + 1;
      const r: DelegationRequest = { ...request, id, status: 'pending', createdAt: new Date().toISOString() };
      requests.push(r); this.write(data); return r;
    });
  }

  updateDelegation(id: number, change: (r: DelegationRequest) => void): DelegationRequest {
    return this.withLock(() => {
      const data = this.read();
      const r = data.delegations?.find((x) => x.id === id);
      if (!r) throw new Error(`No delegation request #${id}`);
      change(r); this.write(data); return r;
    });
  }

  // ---------- plans (one JSON file each, so they are easy to read and edit) ----------

  plansDir(): string {
    const d = join(this.dir, 'plans');
    mkdirSync(d, { recursive: true });
    return d;
  }

  planFile(id: number): string {
    return join(this.plansDir(), `${id}.json`);
  }

  createPlan(build: (id: number) => Omit<Plan, 'id' | 'createdAt'>): Plan {
    return this.withLock(() => {
      const data = this.read();
      const id = data.nextPlanId ?? 1;
      data.nextPlanId = id + 1;
      this.write(data);
      const plan: Plan = { id, createdAt: new Date().toISOString(), ...build(id) };
      writeFileSync(this.planFile(id), JSON.stringify(plan, null, 2));
      return plan;
    });
  }

  getPlan(id: number): Plan {
    const f = this.planFile(id);
    if (!existsSync(f)) throw new Error(`No plan #${id}. See \`foundry plan list\`.`);
    return JSON.parse(readFileSync(f, 'utf8')) as Plan;
  }

  listPlans(): Plan[] {
    return readdirSync(this.plansDir())
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => this.getPlan(Number(f.replace('.json', ''))))
      .sort((a, b) => a.id - b.id);
  }

  updatePlan(id: number, fn: (p: Plan) => void): Plan {
    return this.withLock(() => {
      const plan = this.getPlan(id);
      fn(plan);
      const tmp = `${this.planFile(id)}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(plan, null, 2));
      renameSync(tmp, this.planFile(id));
      return plan;
    });
  }

  eventsFile(id: number): string {
    return join(this.runDir(id), 'events.jsonl');
  }
}
