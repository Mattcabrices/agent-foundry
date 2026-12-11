import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { adapterFor, type AgentEvent, type AgentMode, type AgentRunResult } from './agents/index.ts';
import { quotaExhausted } from './availability.ts';
import { BudgetError, checkBudget, runCost } from './budget.ts';
import { applyOverrides, envProblems, expandHome, getAgent, loadConfig, memoryPath, readMemory, TASK_KINDS, type AgentConfig, type FoundryConfig, type RawConfig } from './config.ts';
import * as g from './git.ts';
import type { BrowserOptions } from './agents/browser.ts';
import { killTree, resolveCommand, runShell } from './proc.ts';
import { fixPrompt, fixResumePrompt, parsePlannerOutput, parseVerdict, plannerPrompt, resolvePrompt, reviewPrompt, writePrompt } from './prompts.ts';
import { Store, type Plan, type PlanStep, type ReviewMode, type RunKind, type RunRecord, type Task } from './store.ts';

/** One line in a task's events.jsonl: the live feed the CLI prints and the dashboard tails. */
export interface FeedEvent {
  ts: string;
  /** agent name, "shell" for test output, or "foundry" for orchestration steps */
  src: string;
  /** user = a follow-up message from the person (shown as their turn in the conversation). */
  kind: AgentEvent['kind'] | 'step' | 'output' | 'user' | 'btw' | 'btw-answer';
  text: string;
}

export interface Hooks {
  onEvent?: (taskId: number, e: FeedEvent) => void;
  onTaskCreated?: (task: Task) => void;
  onPlanEvent?: (planId: number, e: FeedEvent) => void;
}

export interface RunOptions {
  parentTaskId?: number;
  agent?: string;
  title?: string;
  /** Start from this ref instead of HEAD, and merge these refs in (stacked on dependencies). */
  base?: { ref: string; merge?: string[] };
  dependsOn?: number[];
  planId?: number;
  planStep?: number;
  /** Override the project's reviewMode for this task. */
  reviewMode?: ReviewMode;
  /** Called as soon as the task exists (before the agent runs). */
  onCreated?: (task: Task) => void;
}

const MEMORY_START = '<!-- foundry:memory:start -->';
const MEMORY_END = '<!-- foundry:memory:end -->';

export interface GateResult {
  ok: boolean;
  problems: string[];
}

export interface AgentStatus {
  name: string;
  usable: boolean;
  reason?: string;
}

/**
 * The orchestration core. The CLI and the dashboard are thin layers on top of this.
 */
export class Foundry {
  readonly repo: string;
  cfg: FoundryConfig;
  sessionOverrides?: RawConfig;
  sessionKey?: string;
  readonly store: Store;
  private hooks: Hooks;

  constructor(cwd: string, hooks: Hooks = {}) {
    this.repo = g.repoRoot(cwd);
    this.cfg = loadConfig(this.repo);
    this.store = new Store(this.repo);
    this.hooks = hooks;
  }

  // ---------- feed ----------

  /** Tasks whose current turn already showed an edit diff (from the agent's own edit tool). */
  private diffShown = new Set<number>();

  private emit(taskId: number, src: string, kind: FeedEvent['kind'], text: string): void {
    if (kind === 'diff') this.diffShown.add(taskId);
    const e: FeedEvent = { ts: new Date().toISOString(), src, kind, text };
    try {
      appendFileSync(this.store.eventsFile(taskId), JSON.stringify(e) + '\n');
    } catch {
      /* the feed is best-effort */
    }
    this.hooks.onEvent?.(taskId, e);
  }

  /** Re-read config after it was edited (e.g. from the dashboard's settings screen). */
  reloadConfig(): void {
    this.cfg = loadConfig(this.repo);
  }

  /** Ask an agent for a fixed reply; confirms it is reachable and which model answered. */
  async ping(name: string, override?: Partial<AgentConfig>): Promise<{ ok: boolean; model?: string; error?: string; ms: number }> {
    const config = { ...getAgent(this.cfg, name), ...override, timeoutMinutes: 3 } as AgentConfig;
    const dir = this.store.dir;
    let model: string | undefined;
    const started = Date.now();
    try {
      const res = await adapterFor(config.kind).run({
        name,
        config,
        mode: 'review',
        prompt: 'Reply with exactly: FOUNDRY_OK',
        cwd: this.repo,
        logFile: join(dir, `ping-${name}.jsonl`),
        lastMessageFile: join(dir, `ping-${name}.last.md`),
        onEvent: (e) => {
          const m = e.kind === 'info' ? /model (\S+)/.exec(e.text) : null;
          if (m) model = m[1];
        },
      });
      const ok = res.ok && /FOUNDRY_OK/.test(res.summary);
      return { ok, model, error: ok ? undefined : (res.error || res.summary || 'no reply').slice(0, 300), ms: Date.now() - started };
    } catch (e: any) {
      return { ok: false, error: e.message, ms: Date.now() - started };
    }
  }

  step(taskId: number, msg: string): void {
    this.emit(taskId, 'foundry', 'step', msg);
  }

  // ---------- agents ----------

  agentStatus(name: string): AgentStatus {
    const enabled = this.sessionKey ? this.store.agentChoices(this.sessionKey)[name] : undefined;
    const cfg = enabled === true && this.cfg.agents[name] ? { ...this.cfg, agents: { ...this.cfg.agents, [name]: { ...this.cfg.agents[name], enabled: true } } } : this.cfg;
    const status = agentStatusFor(cfg, name);
    const block = this.sessionKey ? this.store.agentBlocks(this.sessionKey)[name] : undefined;
    return status.usable && block ? { name, usable: false, reason: block.reason } : status;
  }

  recordAvailability(agent: string, result: { ok?: boolean; error?: string; summary?: string }): boolean {
    if (!this.sessionKey || !quotaExhausted(result)) return false;
    this.store.blockAgent(this.sessionKey, agent, 'Usage limit reached — disabled for this session. Choose another agent or re-enable after quota resets.');
    return true;
  }

  agentNames(): string[] {
    return Object.keys(this.cfg.agents);
  }

  /** The configured reviewer, unless it wrote the code; then another usable agent (cross-review). */
  /**
   * The configured reviewer if it is usable and didn't write the code; else another usable agent
   * (cross-review); else the writer itself, reviewing in a fresh session.
   */
  pickReviewer(writer: string): string {
    const usable = (n: string) => this.agentStatus(n).usable;
    const preferred = this.cfg.defaultReviewer;
    if (preferred !== writer && usable(preferred)) return preferred;
    // Prefer reviewers on a different quota from the writers (Google plan, DeepSeek balance), then anyone else.
    const order = ['gemini', 'deepseek', ...this.agentNames()];
    const other = order.find((n) => n !== writer && this.cfg.agents[n] && usable(n));
    if (other) return other;
    return usable(writer) ? writer : preferred;
  }

  worktreeRoot(): string {
    if (this.cfg.worktreeRoot) return this.cfg.worktreeRoot;
    const hash = createHash('sha1').update(this.repo.toLowerCase()).digest('hex').slice(0, 6);
    return join(homedir(), '.foundry', 'worktrees', `${basename(this.repo)}-${hash}`);
  }

  // ---------- task lifecycle ----------

  /** Create a task, its branch and worktree, then have `agent` implement it. */
  async run(prompt: string, opts: RunOptions = {}): Promise<Task> {
    this.sessionKey ??= randomUUID();
    const avoided = this.honorAgentWishes(prompt);
    const agent = opts.agent ?? this.cfg.defaultAgent;
    this.assertAgentUsable(agent);
    this.preflightBudget(agent);
    let baseSha = opts.base ? g.git(this.repo, ['rev-parse', opts.base.ref]) : g.headSha(this.repo);
    const baseBranch = g.currentBranch(this.repo);
    const title = opts.title ?? shortTitle(prompt);
    const slug = slugify(title);

    const task = this.store.create((id) => ({
      title,
      prompt,
      agent,
      status: 'running',
      branch: `foundry/${id}-${slug}`,
      worktree: join(this.worktreeRoot(), `${id}-${slug}`),
      baseBranch,
      baseSha,
      runs: [],
      parentTaskId: opts.parentTaskId,
      sessionOverrides: this.sessionOverrides,
      sessionKey: this.sessionKey,
      dependsOn: opts.dependsOn?.length ? opts.dependsOn : undefined,
      dependencyHeads: opts.dependsOn?.length ? Object.fromEntries(opts.dependsOn.map((depId) => {
        const dep = this.store.get(depId);
        return [String(depId), g.tryGit(this.repo, ['rev-parse', `refs/heads/${dep.branch}`]) ?? dep.applied?.at(-1)?.headSha ?? g.headSha(this.repo)];
      })) : undefined,
      planId: opts.planId,
      planStep: opts.planStep,
      reviewMode: opts.reviewMode && opts.reviewMode !== this.cfg.reviewMode ? opts.reviewMode : undefined,
      ownerPid: process.pid,
    }));
    this.hooks.onTaskCreated?.(task);
    opts.onCreated?.(task);

    try {
      g.addWorktree(this.repo, task.worktree, task.branch, baseSha);
      if (opts.base) this.step(task.id, `Stacked on ${opts.base.ref}`);
      for (const ref of opts.base?.merge ?? []) {
        this.step(task.id, `Merging dependency ${ref} into the worktree`);
        await this.mergeIntoTask(task, ref, agent, `merge dependency ${ref}`);
      }
      if (opts.base?.merge?.length) {
        baseSha = g.headSha(task.worktree);
        this.store.update(task.id, (t) => (t.baseSha = baseSha));
        task.baseSha = baseSha;
      }
    } catch (e: any) {
      this.step(task.id, `Could not prepare worktree: ${e.message}`);
      return this.store.update(task.id, (t) => (t.status = 'failed'));
    }
    this.step(task.id, `Task #${task.id} on ${task.branch}`);
    this.reportAvoided(task.id, avoided);
    this.step(task.id, `Worktree ${task.worktree}`);

    const selfCheck = this.reviewModeOf(task) === 'self';
    const res = await this.agentRun(task, 'write', agent, 'write', writePrompt(agent, task, this.cfg, readMemory(this.repo), selfCheck));
    this.recordSelfCheck(this.finishWrite(task.id, agent, res, `foundry #${task.id}: ${title}`), agent, res);
    await this.deliverNotes(task.id);
    return this.store.get(task.id);
  }

  /**
   * "Keep deepseek off", "don't use gemini": turn those agents off for this session (and its helper tasks, which share
   * it), exactly as unticking them would. Returns the agents turned off.
   */
  honorAgentWishes(text: string): string[] {
    if (!this.sessionKey) return [];
    const names = agentsToAvoid(text, this.agentNames());
    for (const n of names) this.store.chooseSessionAgent(this.sessionKey, n, false);
    return names;
  }

  private reportAvoided(id: number, names: string[]): void {
    if (names.length) this.step(id, `${names.join(', ')} turned off for this session, as your message asked. Tick ${names.length > 1 ? 'them' : 'it'} under Session helpers to turn ${names.length > 1 ? 'them' : 'it'} back on.`);
  }

  /** Have an agent address review feedback / failing tests / extra instructions in the same worktree. */
  async fix(id: number, opts: { agent?: string; message?: string } = {}): Promise<Task> {
    let task = this.store.get(id);
    this.sessionKey = task.sessionKey ?? `task-${id}`;
    if (opts.message) this.reportAvoided(id, this.honorAgentWishes(opts.message));
    if (task.sessionOverrides) this.cfg = applyOverrides(this.cfg, task.sessionOverrides);
    const agent = opts.agent ?? task.agent;
    this.assertAgentUsable(agent);
    this.preflightBudget(agent, task);
    if (task.status === 'merged') this.continueApplied(id);
    task = this.idleTask(id);
    this.assertAgentUsable(agent);
    this.preflightBudget(agent, task);
    this.store.update(id, (t) => { t.status = 'running'; t.archived = false; });
    if (opts.message) this.emit(id, 'you', 'user', opts.message);

    // Continue the agent's own session when it wrote this code: it keeps its context and costs less.
    const prev = [...task.runs].reverse().find((r) => (r.kind === 'write' || r.kind === 'fix') && r.agent === agent && r.sessionId);
    const selfCheck = this.reviewModeOf(task) === 'self';
    let freshMessage = opts.message;
    if (existsSync(this.store.eventsFile(id))) {
      const prior = readFileSync(this.store.eventsFile(id), 'utf8').split('\n').flatMap((line) => {
        try { const e = JSON.parse(line); return e.kind === 'user' ? [String(e.text)] : []; } catch { return []; }
      });
      if (opts.message) prior.pop();
      if (prior.length) freshMessage = `Previous user instructions in this conversation:\n${prior.slice(-12).map((s) => s.slice(0, 2000)).join('\n\n')}\n\nCurrent message:\n${opts.message ?? 'Continue the work.'}`;
    }
    let res: AgentRunResult;
    if (this.cfg.resumeSessions && prev?.sessionId) {
      res = await this.agentRun(task, 'fix', agent, 'write', fixResumePrompt(task, this.cfg, opts.message, selfCheck), { resumeSessionId: prev.sessionId });
      if (!this.isStopped(id) && !quotaExhausted(res) && !res.ok && res.durationMs < 20_000 && !g.isDirty(task.worktree)) {
        this.step(id, 'Could not resume the previous session; starting a fresh one.');
        res = await this.agentRun(task, 'fix', agent, 'write', fixPrompt(agent, task, this.cfg, readMemory(this.repo), freshMessage, selfCheck));
      }
    } else {
      res = await this.agentRun(task, 'fix', agent, 'write', fixPrompt(agent, task, this.cfg, readMemory(this.repo), freshMessage, selfCheck));
    }
    this.recordSelfCheck(this.finishWrite(id, agent, res, `foundry #${id}: address feedback (${agent})`), agent, res);
    await this.deliverNotes(id);
    return this.store.get(id);
  }

  /** Reopen an applied checkpoint inside the same conversation; never writes to the target branch. */
  continueApplied(id: number): Task {
    const task = this.store.get(id);
    if (task.status !== 'merged') return task;
    if (task.workflowPid || this.busyRun(task)) throw new Error('This session is still working.');
    const target = task.baseBranch;
    const base = g.git(this.repo, ['rev-parse', '--verify', `refs/heads/${target}`]);
    if (existsSync(task.worktree)) {
      if (g.isDirty(task.worktree)) throw new Error('This session has uncommitted local edits. Save them before continuing from the applied checkpoint.');
      g.git(task.worktree, ['merge', '--ff-only', base]);
    } else {
      if (g.tryGit(this.repo, ['rev-parse', '--verify', `refs/heads/${task.branch}`])) {
        g.git(this.repo, ['worktree', 'add', task.worktree, task.branch]);
        g.git(task.worktree, ['merge', '--ff-only', base]);
      } else g.addWorktree(this.repo, task.worktree, task.branch, base);
    }
    const updated = this.store.update(id, (t) => {
      t.status = 'ready'; t.baseSha = base; t.tests = undefined; t.review = undefined; t.stopRequested = undefined;
      t.ownerPid = process.pid; t.sessionKey ??= `task-${id}`;
    });
    this.step(id, `Continuing this conversation from the last applied changes. New edits stay in this session until you apply them.`);
    return updated;
  }

  // ---------- stop & notes ----------

  isStopped(id: number): boolean {
    return Boolean(this.store.get(id).stopRequested);
  }

  private stoppedHere(id: number): Task {
    this.step(id, 'Stopped by you. Partial work is kept; reply to continue or reject it.');
    return this.store.get(id);
  }

  /**
   * Force-end a task's current work from any process: kill the running agent/test process tree and keep any
   * further steps (tests, review, fixes, queued notes) from starting.
   */
  stop(id: number): Task {
    const task = this.store.update(id, (t) => {
      t.stopRequested = true;
    });
    const busy = this.busyRun(task);
    if (busy?.childPid) killTree(busy.childPid);
    for (const child of this.store.list().filter((t) => t.parentTaskId === id && t.status !== 'merged' && t.status !== 'rejected')) this.stop(child.id);
    for (const r of this.store.listDelegations().filter((r) => r.parentTaskId === id && r.status === 'pending')) {
      this.store.updateDelegation(r.id, (x) => { x.status = 'denied'; x.error = 'Parent task stopped.'; });
    }
    this.step(id, busy ? `Stopping ${busy.agent} (${busy.kind})…` : 'Stop requested.');
    return this.store.get(id);
  }

  stopAll(): void {
    for (const plan of this.store.listPlans()) {
      if (plan.status !== 'running' && plan.status !== 'planning') continue;
      this.store.updatePlan(plan.id, (p) => { p.stopRequested = true; p.status = 'stopped'; });
      if (plan.plannerRun?.childPid && !plan.plannerRun.endedAt) killTree(plan.plannerRun.childPid);
    }
    for (const t of this.store.list()) if (this.busyRun(t) || t.workflowPid || t.status === 'running') this.stop(t.id);
  }

  /** New work the user asks for on a stopped task clears the stop. */
  clearStop(id: number): void {
    if (this.store.get(id).stopRequested) this.store.update(id, (t) => (t.stopRequested = undefined));
  }

  /** Queue a note for the writer; it is delivered after the agent's current step. */
  addNote(id: number, text: string, agent?: string): Task {
    text = text.trim();
    if (!text) throw new Error('A note cannot be empty.');
    this.activeTask(id);
    const task = this.store.update(id, (t) => {
      (t.notes ??= []).push({ ...(agent ? { agent } : {}), text, at: new Date().toISOString() });
    });
    this.step(id, `Note queued for ${task.agent}; it will be sent after the current step.`);
    return task;
  }

  /** Send queued notes to the writer (resuming its session). Returns true if any were delivered. */
  async deliverNotes(id: number): Promise<boolean> {
    let delivered = false;
    for (;;) {
      const t = this.store.get(id);
      if (!t.notes?.length || t.stopRequested || t.status === 'merged' || t.status === 'rejected' || this.busyRun(t)) return delivered;
      let notes: NonNullable<Task['notes']> = [];
      this.store.update(id, (x) => {
        if (x.stopRequested || this.busyRun(x) || !x.notes?.length) return;
        // Consecutive notes for the same target agent are delivered together.
        const target = x.notes[0].agent;
        let n = 0;
        while (n < x.notes.length && x.notes[n].agent === target) n++;
        notes = x.notes.slice(0, n);
        x.notes = x.notes.length > n ? x.notes.slice(n) : undefined;
      });
      if (!notes.length) return delivered;
      const message = notes.length === 1 ? notes[0].text : notes.map((n, i) => `${i + 1}. ${n.text}`).join('\n');
      try {
        await this.fix(id, { message, agent: notes[0].agent });
        delivered = true;
      } catch (e) {
        this.store.update(id, (x) => { x.notes = [...notes, ...(x.notes ?? [])]; });
        throw e;
      }
    }
  }

  /**
   * `/btw`: ask a side question about this task without interrupting or steering the worker. A separate read-only
   * agent answers from the task's prompt, recent activity and current changes. Nothing in the task changes.
   */
  async btw(id: number, question: string, agent?: string): Promise<string> {
    const task = this.store.get(id);
    const who = agent || this.pickReviewer(task.agent);
    const status = this.agentStatus(who);
    if (!status.usable) throw new Error(`${who} is not available: ${status.reason}`);
    const config = getAgent(this.cfg, who);
    this.emit(id, 'you', 'btw', question);
    const recent = readFeedTail(this.store.eventsFile(id), 40)
      .filter((e) => e.kind === 'text' || e.kind === 'step' || e.kind === 'user')
      .map((e) => `[${e.src}] ${e.text.replace(/\s+/g, ' ').slice(0, 400)}`)
      .join('\n');
    const cwd = existsSync(task.worktree) ? task.worktree : this.repo;
    const diffStat = existsSync(task.worktree) ? (g.tryGit(task.worktree, ['diff', '--stat', task.baseSha]) ?? '') : '';
    const busy = this.busyRun(task);
    const prompt = [
      `You are ${who}, answering a quick side question ("by the way") about a task other agents are working on.`,
      'Do not modify any files and do not start other agents or Foundry. Answer briefly and concretely; read files if you need to.',
      '',
      `## Task #${id}: ${task.title}`,
      task.prompt.slice(0, 4000),
      '',
      `Status: ${task.status}${busy ? ` (currently ${busy.kind} by ${busy.agent})` : ''}. ${this.describeReview(task)}.`,
      diffStat ? `\n## Changes so far\n${diffStat}` : '',
      recent ? `\n## Recent activity\n${recent}` : '',
      '',
      `## Question\n${question}`,
    ].join('\n');
    const dir = this.store.runDir(id);
    const stamp = Date.now();
    let answer: string;
    try {
      const res = await adapterFor(config.kind).run({
        name: who,
        config: { ...config, timeoutMinutes: 10 },
        mode: 'review',
        prompt,
        cwd,
        logFile: join(dir, `btw-${stamp}-${who}.jsonl`),
        lastMessageFile: join(dir, `btw-${stamp}-${who}.last.md`),
        onEvent: () => {},
      });
      answer = res.ok ? res.summary.trim() || '(no answer)' : `Could not answer: ${res.error ?? 'unknown error'}`;
    } catch (e: any) {
      answer = `Could not answer: ${e.message}`;
    }
    this.emit(id, who, 'btw-answer', answer);
    return answer;
  }

  reviewModeOf(task: Task): ReviewMode {
    return task.reviewMode ?? this.cfg.reviewMode;
  }

  /** How the task's review stands, in words (used by the CLI, dashboard and MCP). */
  describeReview(task: Task): string {
    if (!task.review) return this.reviewModeOf(task) === 'none' ? 'no review (tests only)' : 'not reviewed';
    const who = task.review.kind === 'self' ? `self-checked by ${task.review.agent}` : `reviewed by ${task.review.agent}`;
    return `${who}: ${task.review.verdict === 'approve' ? 'approve' : task.review.verdict === 'changes' ? 'changes requested' : 'no verdict'}`;
  }

  /** In self mode, the writer's own verdict (from the same run) is recorded as the review. */
  private recordSelfCheck(task: Task, agent: string, res: AgentRunResult): Task {
    if (this.reviewModeOf(task) !== 'self' || task.status !== 'ready' || !res.ok) return task;
    const verdict = parseVerdict(res.summary);
    this.step(task.id, `Self-check by ${agent}: ${verdict === 'approve' ? 'approve' : verdict === 'changes' ? 'changes requested' : 'no verdict given'}`);
    return this.store.update(task.id, (t) => {
      t.review = { verdict, agent, notes: res.summary, at: new Date().toISOString(), kind: 'self' };
    });
  }

  /** One "Changed <file>" line with its diff per file in the turn's commit (capped), like an edit tool would show. */
  private showTurnDiff(id: number, agent: string, worktree: string): void {
    const patch = g.tryGit(worktree, ['diff', '--no-color', '--unified=2', 'HEAD~1', 'HEAD']);
    if (!patch) return;
    const NL = String.fromCharCode(10);
    let files = 0;
    for (const part of patch.split(/^diff --git /m).slice(1)) {
      if (++files > 20) break;
      const lines = part.split(NL);
      const name = /^a\/(.+?) b\//.exec(lines[0])?.[1] ?? lines[0];
      const body = lines.filter((l) => /^[+\- @]/.test(l) && !/^(\+\+\+|---) /.test(l)).map((l) => l.replace(/\r$/, ''));
      this.emit(id, agent, 'tool', `Changed ${name}`);
      if (body.length) this.emit(id, agent, 'diff', body.slice(0, 300).join(NL));
    }
  }

  private finishWrite(id: number, agent: string, res: AgentRunResult, message: string): Task {
    const task = this.store.get(id);
    let committed = false;
    try {
      committed = g.commitAll(task.worktree, task.stopRequested ? `${message} (partial: stopped)` : message, agent);
    } catch (e: any) {
      this.step(id, `Commit failed: ${e.message}`);
    }
    // Edits made through a shell (not the agent's edit tool) report no diff; show the turn's commit instead.
    if (committed && !this.diffShown.has(id)) this.showTurnDiff(id, agent, task.worktree);
    this.diffShown.delete(id);
    const changed = g.commitsSince(task.worktree, task.baseSha) > 0;
    const updated = this.store.update(id, (t) => {
      t.status = res.ok || changed ? 'ready' : 'failed';
      if (res.ok) t.agent = agent;
      t.lastTurnChanged = committed;
      // New code invalidates earlier review and test results.
      if (committed) {
        t.review = undefined;
        t.tests = undefined;
      }
    });
    this.step(id, updated.status === 'ready' ? (committed ? 'Changes saved in this session.' : 'Agent finished with no new changes.') : `Failed: ${res.error ?? 'no changes'}`);
    return updated;
  }

  async review(id: number, opts: { agent?: string } = {}): Promise<Task> {
    const task = this.idleTask(id);
    const reviewer = opts.agent ?? this.pickReviewer(task.agent);
    this.assertAgentUsable(reviewer);
    this.preflightBudget(reviewer, task);
    const diffText = g.diff(task.worktree, task.baseSha);
    const res = await this.agentRun(task, 'review', reviewer, 'review', reviewPrompt(reviewer, task, diffText, readMemory(this.repo)));
    const verdict = res.ok ? parseVerdict(res.summary) : 'unknown';
    // A reviewer must never leave edits behind; discard anything it touched.
    if (g.isDirty(task.worktree)) {
      g.tryGit(task.worktree, ['checkout', '--', '.']);
      g.tryGit(task.worktree, ['clean', '-fd']);
      this.step(id, 'Reviewer left changes in the worktree; they were discarded.');
    }
    this.step(id, `Review verdict from ${reviewer}: ${verdict}`);
    return this.store.update(id, (t) => {
      t.review = { verdict, agent: reviewer, notes: res.summary || res.error || '', at: new Date().toISOString(), kind: 'cross' };
    });
  }

  async test(id: number): Promise<Task> {
    const task = this.idleTask(id);
    if (task.stopRequested) return this.stoppedHere(id);
    if (!this.cfg.testCommand) throw new Error('No testCommand in .foundry/config.json.');
    const logFile = join(this.store.runDir(id), `${task.runs.length + 1}-test.log`);
    let n = 0;
    this.store.update(id, (t) => {
      n = t.runs.length + 1;
      t.runs.push({ n, kind: 'test', agent: 'shell', pid: process.pid, startedAt: new Date().toISOString(), logFile });
    });
    writeFileSync(logFile, `$ ${this.cfg.testCommand}\n`);
    this.step(id, `Running \`${this.cfg.testCommand}\``);
    let pending = '';
    const code = await runShell(this.cfg.testCommand, task.worktree, logFile, (chunk) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const l of lines) if (l.trim()) this.emit(id, 'shell', 'output', l);
    }, undefined, (pid) => {
      this.store.update(id, (t) => {
        const rec = t.runs.find((r) => r.n === n);
        if (rec) rec.childPid = pid;
      });
      if (this.isStopped(id)) killTree(pid);
    });
    if (pending.trim()) this.emit(id, 'shell', 'output', pending);
    this.step(id, code === 0 ? 'Tests passed.' : `Tests failed (exit ${code}).`);
    return this.store.update(id, (t) => {
      const rec = t.runs.find((r) => r.n === n)!;
      Object.assign(rec, { endedAt: new Date().toISOString(), ok: code === 0, exitCode: code });
      t.tests = { passed: code === 0, exitCode: code, at: rec.endedAt!, logFile };
    });
  }

  /**
   * Full loop: implement -> test -> review -> fix ... until approved or out of rounds.
   * Never merges: it stops at the human approval gate.
   */
  async auto(prompt: string, opts: RunOptions & { reviewer?: string; rounds?: number } = {}): Promise<Task> {
    let id: number | undefined;
    try {
      const task = await this.run(prompt, { ...opts, onCreated: (t) => {
        id = t.id; this.store.update(t.id, (x) => { x.workflowPid = process.pid; });
        opts.onCreated?.(t);
      } });
      if (task.status === 'failed' || this.isStopped(task.id)) return task;
      return await this.loop(task.id, opts);
    } finally { if (id !== undefined) this.store.update(id, (t) => { t.workflowPid = undefined; }); }
  }

  /** The test -> review -> fix loop on an existing task. Stops when approved, out of rounds, or out of budget. */
  async loop(id: number, opts: { reviewer?: string; rounds?: number } = {}): Promise<Task> {
    const ownsWorkflow = !this.store.get(id).workflowPid;
    if (ownsWorkflow) this.store.update(id, (t) => { t.workflowPid = process.pid; });
    try { return await this.checkLoop(id, opts); }
    finally { if (ownsWorkflow) this.store.update(id, (t) => { t.workflowPid = undefined; }); }
  }

  private async checkLoop(id: number, opts: { reviewer?: string; rounds?: number }): Promise<Task> {
    const rounds = opts.rounds ?? this.cfg.maxFixRounds;
    let task = this.store.get(id);
    this.sessionKey = task.sessionKey ?? `task-${id}`;
    const mode = this.reviewModeOf(task);
    let reviewer = mode === 'cross' ? (opts.reviewer && this.agentStatus(opts.reviewer).usable ? opts.reviewer : this.pickReviewer(task.agent)) : task.agent;
    if (mode === 'cross' && reviewer === task.agent) this.step(id, `No other agent available; ${reviewer} reviews its own work in a fresh session.`);
    for (let round = 0; ; round++) {
      if (this.isStopped(id)) return this.stoppedHere(id);
      if (this.cfg.testCommand) task = await this.test(task.id);
      if (this.isStopped(id)) return this.stoppedHere(id);
      if (mode === 'cross') {
        try {
          for (let attempt = 0; attempt < this.agentNames().length; attempt++) {
            task = await this.review(task.id, { agent: reviewer });
            if (this.agentStatus(reviewer).usable || this.isStopped(id)) break;
            const next = this.pickReviewer(task.agent);
            if (!this.agentStatus(next).usable || next === reviewer) return task;
            this.step(id, `${reviewer} is unavailable for this session; continuing the review with ${next}.`);
            reviewer = next;
          }
        } catch (e) {
          if (e instanceof BudgetError) {
            this.step(task.id, `Stopped: ${e.message}`);
            return this.store.get(task.id);
          }
          throw e;
        }
      }
      if (this.isStopped(id)) return this.stoppedHere(id);
      // Notes typed during tests/review go to the writer now; then re-check (not counted as a fix round).
      if (await this.deliverNotes(id)) {
        task = this.store.get(id);
        round--;
        continue;
      }
      const testsOk = !this.cfg.testCommand || task.tests?.passed;
      const reviewOk = mode === 'none' || task.review?.verdict === 'approve';
      if (reviewOk && testsOk) {
        const how = mode === 'cross' ? `Approved by ${reviewer}` : mode === 'self' ? `Self-checked by ${task.agent}` : 'No review (tests only)';
        this.step(task.id, `${how}${this.cfg.testCommand ? ', tests passing' : ''}. Waiting for your approval.`);
        return task;
      }
      if (mode === 'self' && testsOk && task.review?.verdict !== 'changes') {
        this.step(task.id, `${task.agent} gave no self-check verdict. Look at it yourself or run \`foundry review ${task.id}\`.`);
        return task;
      }
      if (round >= rounds) {
        this.step(task.id, `Stopped after ${rounds} fix round(s). Needs a human look.`);
        return task;
      }
      this.step(task.id, `Fix round ${round + 1}/${rounds}`);
      try {
        task = await this.fix(task.id);
      } catch (e) {
        if (e instanceof BudgetError) {
          this.step(task.id, `Stopped: ${e.message}`);
          return this.store.get(task.id);
        }
        throw e;
      }
      if (task.status === 'failed') return task;
    }
  }

  /**
   * Merge `ref` into the task's worktree. On conflicts, `agent` resolves them in a separate run and Foundry
   * commits the merge. Returns true if anything was merged.
   */
  private async mergeIntoTask(task: Task, ref: string, agent: string, what: string): Promise<boolean> {
    if (g.mergeInProgress(task.worktree)) {
      this.step(task.id, 'Clearing an unfinished merge left in the worktree.');
      g.tryGit(task.worktree, ['merge', '--abort']);
    }
    const before = g.headSha(task.worktree);
    const m = g.mergeKeepConflicts(task.worktree, ref, `foundry #${task.id}: ${what}`);
    if (!m.ok) {
      if (!m.conflicts.length) throw new Error(`Could not merge ${ref}: ${m.output}`);
      // Sibling branches often touch the same file; let the agent reconcile both sides.
      this.step(task.id, `Merge conflicts in ${m.conflicts.join(', ')}; asking ${agent} to resolve them`);
      const res = await this.agentRun(task, 'resolve', agent, 'write', resolvePrompt(agent, task, ref, m.conflicts, readMemory(this.repo)));
      const left = g.filesWithConflictMarkers(task.worktree);
      if (!res.ok || left.length) {
        g.tryGit(task.worktree, ['merge', '--abort']);
        throw new Error(`Conflicts with ${ref} were not resolved${left.length ? ` (markers left in ${left.join(', ')})` : ''}; merge aborted.`);
      }
      g.commitMerge(task.worktree, `foundry #${task.id}: ${what} (conflicts resolved by ${agent})`, agent);
      this.step(task.id, 'Conflicts resolved and merge committed.');
    }
    return g.headSha(task.worktree) !== before;
  }

  /**
   * Bring a task up to date with the branch it will merge into (e.g. after a sibling was merged first),
   * resolving conflicts with the agent, then re-test and re-review it.
   */
  async sync(id: number, opts: { agent?: string; reviewer?: string } = {}): Promise<Task> {
    const task = this.idleTask(id);
    if (task.stopRequested) return this.stoppedHere(id);
    const deps = this.unmergedDeps(task);
    if (deps.length) throw new Error(`Task #${id} is stacked on ${deps.map((d) => `#${d.id}`).join(', ')}; approve ${deps.length > 1 ? 'those' : 'that'} first.`);
    const target = g.currentBranch(this.repo);
    const agent = opts.agent ?? task.agent;
    this.assertAgentUsable(agent);
    this.preflightBudget(agent, task);
    this.step(id, `Updating #${id} with ${target}`);
    const changed = await this.mergeIntoTask(task, target, agent, `update with ${target}`);
    if (!changed) {
      this.step(id, `Already up to date with ${target}.`);
      return this.store.get(id);
    }
    // Diff and review against the new base, so the task still shows only its own changes.
    const newBase = g.git(this.repo, ['rev-parse', target]);
    this.store.update(id, (t) => {
      t.baseSha = newBase;
      t.tests = undefined;
      // A clean update keeps a self-check (no run to redo it); a cross review is redone.
      if (this.reviewModeOf(t) === 'cross') t.review = undefined;
    });
    this.step(id, 'Updated. Re-checking with tests and review.');
    return this.loop(id, { reviewer: opts.reviewer });
  }

  gates(task: Task): GateResult {
    const problems: string[] = [];
    if (task.stopRequested) problems.push('stopped; resume and re-check before merging');
    if (task.notes?.length) problems.push('queued notes have not been addressed');
    if (task.status !== 'ready') problems.push(`status is "${task.status}", not "ready"`);
    if (existsSync(task.worktree) && g.commitsSince(task.worktree, task.baseSha) === 0) problems.push('no changes to merge');
    if (this.cfg.requireTests && this.cfg.testCommand && !task.tests?.passed) {
      problems.push(task.tests ? 'tests are failing' : 'tests have not been run');
    }
    const mode = this.reviewModeOf(task);
    if (this.cfg.requireCrossReview) {
      if (task.review?.kind !== 'self' && task.review?.verdict === 'approve') {
        /* independent review passed */
      } else problems.push(task.review?.kind === 'self' ? 'only self-checked; this project requires a cross review (foundry review)' : 'needs a cross review');
    } else if (this.cfg.requireReview && mode !== 'none' && task.review?.verdict !== 'approve') {
      problems.push(task.review ? this.describeReview(task) : 'not reviewed yet');
    }
    return { ok: problems.length === 0, problems };
  }

  /** Dependencies (stacked branches) that still have to be merged before this task can be. */
  unmergedDeps(task: Task): Task[] {
    return (task.dependsOn ?? []).map((d) => this.store.get(d)).filter((t) => {
      if (t.status === 'merged') return false;
      const needed = task.dependencyHeads?.[String(t.id)];
      return !needed || g.tryGit(this.repo, ['merge-base', '--is-ancestor', needed, `refs/heads/${task.baseBranch}`]) === null;
    });
  }

  approve(id: number, opts: { force?: boolean } = {}): { task: Task; output: string } {
    const task = this.activeTask(id);
    if (task.workflowPid) throw new Error(`Task #${id} still has a workflow running.`);
    if (this.busyRun(task)) throw new Error(`Task #${id} still has a ${this.busyRun(task)!.kind} running.`);
    if (g.isDirty(task.worktree)) throw new Error('Worktree has uncommitted changes. Run `foundry fix` or commit them first.');
    const deps = this.unmergedDeps(task);
    if (deps.length) {
      throw new Error(`Task #${id} is stacked on ${deps.map((d) => `#${d.id}`).join(', ')}; approve ${deps.length > 1 ? 'those' : 'that'} first.`);
    }
    const gate = this.gates(task);
    if (!gate.ok && !opts.force) {
      throw new Error(`Approval gates not met:\n  - ${gate.problems.join('\n  - ')}\nUse --force to merge anyway.`);
    }
    const here = g.currentBranch(this.repo);
    if (here !== task.baseBranch) this.step(id, `Merging into "${here}" (task was based on "${task.baseBranch}").`);
    const m = g.merge(this.repo, task.branch, `Merge foundry #${id}: ${task.title}`);
    if (!m.ok) {
      const conflict = /CONFLICT/.test(m.output);
      throw new Error(
        conflict
          ? `#${id} conflicts with ${here} (probably a sibling task merged first); nothing changed.\n` +
              `Run \`foundry sync ${id}\`: the agent merges ${here} into the task, resolves the conflicts, then it is re-tested and re-reviewed.`
          : `Merge failed and was aborted; nothing changed.\n${m.output}`,
      );
    }
    this.step(id, `Applied changes to ${here}. You can keep chatting in this session.`);
    return { task: this.store.update(id, (t) => {
      t.status = 'merged';
      (t.applied ??= []).push({ at: new Date().toISOString(), headSha: g.headSha(this.repo), branch: here });
      t.baseBranch = here;
    }), output: m.output };
  }

  reject(id: number): Task {
    const task = this.store.get(id);
    if (task.workflowPid || this.busyRun(task)) throw new Error(`Stop task #${id} and wait for it to finish before rejecting it.`);
    if (task.status === 'merged') throw new Error(`Task #${id} is already merged.`);
    g.removeWorktree(this.repo, task.worktree);
    g.deleteBranch(this.repo, task.branch);
    this.step(id, 'Rejected; worktree and branch deleted.');
    return this.store.update(id, (t) => (t.status = 'rejected'));
  }

  diff(id: number, stat = false): string {
    const task = this.store.get(id);
    if (!existsSync(task.worktree)) throw new Error(`Worktree for #${id} no longer exists (status: ${task.status}).`);
    return g.diff(task.worktree, task.baseSha, stat);
  }

  /** The run currently in progress for a task, if any. */
  busyRun(task: Task): RunRecord | undefined {
    return task.runs.find((r) => !r.endedAt);
  }

  /**
   * Mark runs whose owning process has died (crash, closed terminal) as failed,
   * so tasks don't sit in "running" forever.
   */
  reconcile(): void {
    for (const request of this.store.listDelegations()) {
      if (request.status === 'starting' && !request.childTaskId && request.launchPid && !pidAlive(request.launchPid)) {
        this.store.updateDelegation(request.id, (r) => { r.status = 'pending'; r.error = 'The GUI exited before launch; approve again to retry.'; });
      }
    }
    for (const t of this.store.list()) {
      if (t.workflowPid && t.workflowPid !== process.pid && !pidAlive(t.workflowPid)) this.store.update(t.id, (x) => { x.workflowPid = undefined; });
      const dead = t.runs.filter((r) => !r.endedAt && r.pid && r.pid !== process.pid && !pidAlive(r.pid));
      const orphan = t.status === 'running' && !this.busyRun(t) && t.ownerPid && t.ownerPid !== process.pid && !pidAlive(t.ownerPid);
      if (orphan) {
        this.store.update(t.id, (task) => (task.status = 'failed'));
        continue;
      }
      if (!dead.length) continue;
      this.store.update(t.id, (task) => {
        for (const r of task.runs) {
          if (!r.endedAt && r.pid && r.pid !== process.pid && !pidAlive(r.pid)) {
            Object.assign(r, { endedAt: new Date().toISOString(), ok: false, error: 'Foundry process exited before the run finished' });
          }
        }
        if (task.status === 'running' && !this.busyRun(task)) task.status = 'failed';
      });
    }
  }

  addMemory(text: string): string[] {
    appendFileSync(memoryPath(this.repo), `- ${text.trim()}\n`);
    // Keep already-synced files current.
    const synced = this.cfg.memoryFiles.some((f) => {
      const p = join(this.repo, f);
      return existsSync(p) && readFileSync(p, 'utf8').includes(MEMORY_START);
    });
    return synced ? this.syncMemory() : [];
  }

  /** Write shared memory into AGENTS.md / CLAUDE.md (between markers), so agents see it outside Foundry too. */
  syncMemory(): string[] {
    const block = [
      MEMORY_START,
      '<!-- Generated from .foundry/memory.md by `foundry memory sync`. Edit that file, not this block. -->',
      readMemory(this.repo),
      MEMORY_END,
    ].join('\n');
    const written: string[] = [];
    for (const f of this.cfg.memoryFiles) {
      const p = join(this.repo, f);
      const old = existsSync(p) ? readFileSync(p, 'utf8') : '';
      const re = new RegExp(`${MEMORY_START}[\\s\\S]*?${MEMORY_END}`);
      const next = re.test(old) ? old.replace(re, () => block) : old.trim() ? `${old.trimEnd()}\n\n${block}\n` : `${block}\n`;
      if (next !== old) {
        writeFileSync(p, next);
        written.push(f);
      }
    }
    return written;
  }

  memory(): string {
    return existsSync(memoryPath(this.repo)) ? readFileSync(memoryPath(this.repo), 'utf8') : '';
  }

  // ---------- planning ----------

  /** Pick the agent for a task kind using `routing`, falling back to the default agent. */
  route(kind: string): { agent: string; note: string } {
    const target = this.cfg.routing[kind];
    if (target && this.agentStatus(target).usable) return { agent: target, note: `${kind} → ${target}` };
    const why = target ? `${target} ${this.agentStatus(target).reason ?? 'unavailable'}` : `no route for ${kind}`;
    const fallback = this.agentStatus(this.cfg.defaultAgent).usable
      ? this.cfg.defaultAgent
      : (this.agentNames().find((n) => this.agentStatus(n).usable) ?? this.cfg.defaultAgent);
    return { agent: fallback, note: `${kind} → ${fallback} (fallback: ${why})` };
  }

  /** Have the planner agent split a request into routed tasks. Creates a draft plan; nothing runs yet. */
  async plan(request: string, opts: { planner?: string; agent?: string } = {}): Promise<Plan> {
    let planner = opts.planner ?? this.cfg.planner;
    if (!opts.planner && !this.agentStatus(planner).usable) planner = this.route('refactor').agent;
    this.assertAgentUsable(planner);
    this.preflightBudget(planner);
    if (opts.agent) this.assertAgentUsable(opts.agent);

    const plan = this.store.createPlan(() => ({ request, planner, summary: '', status: 'planning', steps: [], sessionOverrides: this.sessionOverrides }));
    const dir = join(this.store.plansDir(), String(plan.id));
    mkdirSync(dir, { recursive: true });
    const emit = (src: string, kind: FeedEvent['kind'], text: string) => {
      const e: FeedEvent = { ts: new Date().toISOString(), src, kind, text };
      appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(e) + '\n');
      this.hooks.onPlanEvent?.(plan.id, e);
    };
    emit('foundry', 'step', `Planning with ${planner}…`);

    const config = getAgent(this.cfg, planner);
    const prompt = plannerPrompt(planner, request, TASK_KINDS, readMemory(this.repo), this.cfg.testCommand);
    writeFileSync(join(dir, 'planner.prompt.md'), prompt);
    const startedAt = new Date().toISOString();
    let res: AgentRunResult;
    try {
      res = await adapterFor(config.kind).run({
        name: planner,
        config,
        mode: 'review',
        prompt,
        cwd: this.repo,
        logFile: join(dir, 'planner.jsonl'),
        lastMessageFile: join(dir, 'planner.last.md'),
        onEvent: (e) => emit(planner, e.kind, e.text),
        onSpawn: (pid) => {
          this.store.updatePlan(plan.id, (p) => { p.plannerRun = { n: 0, kind: 'review', agent: planner, pid: process.pid, childPid: pid, startedAt, logFile: join(dir, 'planner.jsonl') }; });
          if (this.store.getPlan(plan.id).stopRequested) killTree(pid);
        },
        maxBudgetUsd: this.budgetLeft(planner),
      });
    } catch (e: any) {
      res = { ok: false, exitCode: -1, summary: '', durationMs: 0, error: e.message };
    }
    writeFileSync(join(dir, 'planner.summary.md'), res.summary || res.error || '');
    const plannerRun: RunRecord = {
      n: 0,
      kind: 'review',
      agent: planner,
      startedAt,
      endedAt: new Date().toISOString(),
      ok: res.ok,
      exitCode: res.exitCode,
      error: res.error,
      sessionId: res.sessionId,
      rateLimits: res.rateLimits,
      costUsd: runCost(config, res),
      inputTokens: res.inputTokens,
      cachedInputTokens: res.cachedInputTokens,
      outputTokens: res.outputTokens,
      logFile: join(dir, 'planner.jsonl'),
    };

    let steps: PlanStep[] = [];
    let summary = '';
    let error = res.ok ? undefined : res.error || 'planner failed';
    if (res.ok) {
      try {
        const out = parsePlannerOutput(res.summary, TASK_KINDS);
        summary = out.summary;
        steps = out.tasks.map((t) => {
          const r = opts.agent ? { agent: opts.agent, note: `${t.kind} → ${opts.agent} (override)` } : this.route(t.kind);
          return { n: t.id, title: t.title, kind: t.kind, prompt: t.prompt, dependsOn: t.dependsOn, agent: r.agent, routeNote: r.note };
        });
      } catch (e: any) {
        error = e.message;
      }
    }
    if (error) emit('foundry', 'error', error);
    else emit('foundry', 'step', `Plan #${plan.id}: ${steps.length} task(s). Review it, then \`foundry plan run ${plan.id}\`.`);
    return this.store.updatePlan(plan.id, (p) => {
      p.status = p.stopRequested ? 'stopped' : error ? 'failed' : 'draft';
      p.summary = error ? `Planning failed: ${error}` : summary;
      p.steps = steps;
      p.plannerRun = plannerRun;
    });
  }

  /** Where a plan step stands, given its dependencies. */
  stepState(plan: Plan, step: PlanStep, inFlight: Set<number> = new Set()): 'done' | 'running' | 'ready' | 'waiting' | 'blocked' | 'failed' | 'todo' {
    if (step.taskId) {
      const t = this.store.get(step.taskId);
      if (t.status === 'merged') return 'done';
      if (this.busyRun(t) || t.status === 'running' || inFlight.has(step.n)) return 'running';
      if (t.status === 'ready' && this.gates(t).ok) return 'ready';
      return 'failed';
    }
    if (inFlight.has(step.n)) return 'running';
    if (step.error) return 'failed';
    for (const n of step.dependsOn) {
      const dep = plan.steps.find((x) => x.n === n);
      if (!dep) continue;
      const st = this.stepState(plan, dep, inFlight);
      if (st === 'failed' || st === 'blocked') return 'blocked';
      if (st !== 'done' && st !== 'ready') return 'waiting';
    }
    return 'todo';
  }

  /**
   * Run a plan: start every step whose dependencies are ready (up to maxParallel at once), each through
   * the full auto loop. Dependent steps are stacked on their dependencies' branches. Never merges.
   */
  async runPlan(id: number, opts: { only?: number[] } = {}): Promise<Plan> {
    const start = this.store.getPlan(id);
    if (start.sessionOverrides) { this.sessionOverrides = start.sessionOverrides; this.cfg = applyOverrides(this.cfg, start.sessionOverrides); }
    if (start.status === 'planning' || start.status === 'failed') throw new Error(`Plan #${id} is ${start.status}.`);
    if (!start.steps.length) throw new Error(`Plan #${id} has no steps.`);
    this.store.updatePlan(id, (p) => { p.status = 'running'; p.stopRequested = false; });
    const inFlight = new Set<number>();
    const running: Promise<void>[] = [];
    const wanted = (s: PlanStep) => !opts.only || opts.only.includes(s.n);

    // Re-running retries steps whose task failed outright: clean up the old attempt and start fresh.
    for (const s of start.steps.filter(wanted)) {
      if (!s.taskId && !s.error) continue;
      const t = s.taskId ? this.store.get(s.taskId) : undefined;
      if (t && t.status !== 'failed' && t.status !== 'rejected') continue;
      if (t?.status === 'failed') this.reject(t.id);
      this.store.updatePlan(id, (p) => {
        const step = p.steps.find((x) => x.n === s.n)!;
        step.taskId = undefined;
        step.error = undefined;
      });
    }
    const continued = new Set<number>();
    const continueStep = async (s: PlanStep) => {
      try {
        this.store.updatePlan(id, (p) => (p.steps.find((x) => x.n === s.n)!.error = undefined));
        this.clearStop(s.taskId!);
        await this.loop(s.taskId!);
      } catch (e: any) {
        this.store.updatePlan(id, (p) => (p.steps.find((x) => x.n === s.n)!.error = e.message));
      } finally {
        inFlight.delete(s.n);
      }
    };

    const startStep = async (plan: Plan, s: PlanStep) => {
      try {
        const deps = s.dependsOn.map((n) => this.store.get(plan.steps.find((x) => x.n === n)!.taskId!));
        const unmerged = deps.filter((t) => t.status !== 'merged');
        await this.auto(s.prompt, {
          agent: s.agent,
          title: s.title,
          base: unmerged.length ? { ref: unmerged[0].branch, merge: unmerged.slice(1).map((t) => t.branch) } : undefined,
          dependsOn: deps.map((t) => t.id),
          planId: id,
          planStep: s.n,
          onCreated: (t) => {
            this.store.updatePlan(id, (p) => (p.steps.find((x) => x.n === s.n)!.taskId = t.id));
            if (this.store.getPlan(id).stopRequested) this.stop(t.id);
          },
        });
      } catch (e: any) {
        this.store.updatePlan(id, (p) => (p.steps.find((x) => x.n === s.n)!.error = e.message));
      } finally {
        inFlight.delete(s.n);
      }
    };

    for (;;) {
      const plan = this.store.getPlan(id);
      if (plan.stopRequested) { await Promise.all(running); break; }
      for (const s of plan.steps) {
        if (inFlight.size >= this.cfg.maxParallel) break;
        if (!wanted(s) || inFlight.has(s.n)) continue;
        let p: Promise<void>;
        if (s.taskId) {
          // Re-running a plan picks up tasks that stopped short (unreviewed, review failed, changes requested).
          const t = this.store.get(s.taskId);
          if (continued.has(s.n) || t.status !== 'ready' || this.busyRun(t) || this.gates(t).ok) continue;
          continued.add(s.n);
          inFlight.add(s.n);
          p = continueStep(s);
        } else {
          if (this.stepState(plan, s, inFlight) !== 'todo') continue;
          inFlight.add(s.n);
          p = startStep(plan, s);
        }
        running.push(p);
        p.finally(() => running.splice(running.indexOf(p), 1));
      }
      if (!running.length) break;
      await Promise.race(running);
    }

    const plan = this.store.getPlan(id);
    const states = plan.steps.filter(wanted).map((s) => this.stepState(plan, s));
    return this.store.updatePlan(id, (p) => (p.status = !p.stopRequested && states.every((st) => st === 'ready' || st === 'done') ? 'done' : 'stopped'));
  }

  // ---------- budget ----------

  private budgetLeft(agent: string, task?: Task): number | undefined {
    try {
      return checkBudget(this.cfg, agent, task, this.store.list(), this.store.listPlans(), this.store.listLeadRuns());
    } catch {
      return 0.01;
    }
  }

  /** Throws BudgetError before any state changes if a cap is already reached. */
  private preflightBudget(agent: string, task?: Task): void {
    checkBudget(this.cfg, agent, task, this.store.list(), this.store.listPlans(), this.store.listLeadRuns());
  }

  private idleTask(id: number): Task {
    const task = this.activeTask(id);
    const busy = this.busyRun(task);
    if (busy) throw new Error(`Task #${id} already has a ${busy.kind} (${busy.agent}) running.`);
    return task;
  }

  private activeTask(id: number): Task {
    const task = this.store.get(id);
    this.sessionKey = task.sessionKey ?? `task-${id}`;
    if (task.status === 'merged' || task.status === 'rejected') throw new Error(`Task #${id} is ${task.status}.`);
    if (!existsSync(task.worktree)) throw new Error(`Worktree for #${id} is missing: ${task.worktree}`);
    return task;
  }

  private assertAgentUsable(name: string): void {
    getAgent(this.cfg, name);
    const s = this.agentStatus(name);
    if (!s.usable) throw new Error(`Agent "${name}" is not usable: ${s.reason}.`);
  }

  /** Browser options for a run, when the project turned on "Browser for agents" and the agent can use it. */
  private browserFor(kind: string, base: string): BrowserOptions | undefined {
    if (!this.cfg.browser?.enabled || (kind !== 'claude-code' && kind !== 'codex')) return undefined;
    return { outputDir: base + '.browser', headed: Boolean(this.cfg.browser.headed) };
  }

  private async agentRun(
    task: Task,
    kind: RunKind,
    agent: string,
    mode: AgentMode,
    prompt: string,
    opts: { resumeSessionId?: string } = {},
  ): Promise<AgentRunResult> {
    if (this.isStopped(task.id)) return { ok: false, exitCode: -1, summary: '', durationMs: 0, error: 'stopped by you' };
    const config = getAgent(this.cfg, agent);
    const adapter = adapterFor(config.kind);
    const dir = this.store.runDir(task.id);
    let n = 0;
    let logFile = '';
    this.store.update(task.id, (t) => {
      n = t.runs.length + 1;
      logFile = join(dir, `${n}-${kind}-${agent}.jsonl`);
      // Record the model and effort this run really uses, so the UI can show them and they can be checked afterwards.
      t.runs.push({ n, kind, agent, model: config.model ?? undefined, effort: config.effort ?? undefined, pid: process.pid, startedAt: new Date().toISOString(), logFile });
    });
    const base = join(dir, `${n}-${kind}-${agent}`);
    writeFileSync(base + '.prompt.md', prompt);
    this.step(
      task.id,
      `${{ review: 'Reviewing', fix: 'Fixing', resolve: 'Resolving conflicts', write: 'Implementing', test: 'Testing' }[kind]} with ${agent}${opts.resumeSessionId ? ' (resuming its session)' : ''}…`,
    );
    const maxBudgetUsd = this.budgetLeft(agent, this.store.get(task.id));
    const onSpawn = (pid: number) => {
      this.store.update(task.id, (t) => {
        const rec = t.runs.find((r) => r.n === n);
        if (rec) rec.childPid = pid;
      });
      if (this.isStopped(task.id)) killTree(pid);
    };

    let res: AgentRunResult;
    try {
      res = await adapter.run({
        name: agent,
        config,
        mode,
        prompt,
        cwd: task.worktree,
        logFile,
        lastMessageFile: base + '.last.md',
        onEvent: (e) => this.emit(task.id, agent, e.kind, e.text),
        onSpawn,
        resumeSessionId: opts.resumeSessionId,
        maxBudgetUsd,
        onPartial: (text) => setLivePartial(this.repo, task.id, text ? { agent, text } : null),
        browser: this.browserFor(config.kind, base),
      });
    } catch (e: any) {
      res = { ok: false, exitCode: -1, summary: '', durationMs: 0, error: e.message };
    } finally {
      setLivePartial(this.repo, task.id, null);
    }
    if (this.recordAvailability(agent, res)) this.step(task.id, `${agent} reached its usage limit and is disabled for this session. Continue here with another agent.`);
    if (!res.ok && res.error) this.emit(task.id, agent, 'error', res.error);
    writeFileSync(base + '.summary.md', res.summary || res.error || '');
    this.store.update(task.id, (t) => {
      const rec = t.runs.find((r) => r.n === n)!;
      Object.assign(rec, {
        endedAt: new Date().toISOString(),
        ok: res.ok,
        exitCode: res.exitCode,
        summary: res.summary,
        error: res.error,
        sessionId: res.sessionId,
        rateLimits: res.rateLimits,
        costUsd: runCost(config, res),
        inputTokens: res.inputTokens,
        contextTokens: res.contextTokens,
        cachedInputTokens: res.cachedInputTokens,
        outputTokens: res.outputTokens,
        resumed: opts.resumeSessionId ? true : undefined,
      });
    });
    return res;
  }
}

/** Whether an agent can be used under a given config (also used to validate unsaved settings). */
export function agentStatusFor(cfg: FoundryConfig, name: string): AgentStatus {
  const a = cfg.agents[name];
  if (!a) return { name, usable: false, reason: 'not configured' };
  const bin = a.command ?? adapterFor(a.kind).defaultCommand;
  if (!resolveCommand(bin)) return { name, usable: false, reason: `missing ${bin}` };
  if (a.enabled === false) return { name, usable: false, reason: 'disabled in config' };
  const problems = envProblems(a);
  if (problems.length) return { name, usable: false, reason: problems.join('; ') };
  if (a.profileDir && !existsSync(expandHome(a.profileDir))) {
    return { name, usable: false, reason: `not signed in (run: foundry login ${name})` };
  }
  return { name, usable: true };
}

function readFeedTail(file: string, n: number): FeedEvent[] {
  if (!existsSync(file)) return [];
  const out: FeedEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n').slice(-n * 3)) {
    try {
      if (line.trim()) out.push(JSON.parse(line));
    } catch {
      /* partial line */
    }
  }
  return out.slice(-n);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === 'EPERM';
  }
}

function firstLine(s: string, max: number): string {
  const line = s.trim().split(/\r?\n/)[0] ?? '';
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

/**
 * A short session title from a prompt, the way Claude Code names sessions: no greeting, no attachments or long
 * asides in parentheses, the first sentence, at most `max` characters on a word boundary.
 */
export function shortTitle(prompt: string, max = 60): string {
  let t = prompt.replace(/\[image: [^\]]*\]/g, ' ').trim().split(/\r?\n/).find((l) => l.trim()) ?? '';
  t = t.replace(/^(hi|hey|hello|ok|okay|so)\b[^,.!]{0,24}[,.!]\s*/i, '');
  t = t.replace(/^(please|pls|can you|could you)\s+/i, '');
  t = t.replace(/\s\([^)]{12,}\)/g, '');
  const sentence = /^(.{12,}?[.!?])\s/.exec(t + ' ');
  if (sentence) t = sentence[1].replace(/[.]$/, '');
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length > max) {
    const cut = t.slice(0, max - 1);
    const space = cut.lastIndexOf(' ');
    t = (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, '') + '…';
  }
  return t ? t[0].toUpperCase() + t.slice(1) : firstLine(prompt, max);
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .split('-')
      .filter(Boolean)
      .slice(0, 6)
      .join('-')
      .slice(0, 40) || 'task'
  );
}

/** Agents a message asks not to use: "keep deepseek off", "don't use gemini", "no codex", "without claude". */
/** Replies being written right now, by `${repo}#${taskId}` (in memory only; shown live while an agent types). */
const livePartials = new Map<string, { agent: string; text: string }>();
function setLivePartial(repo: string, id: number, v: { agent: string; text: string } | null): void {
  if (v) livePartials.set(`${repo}#${id}`, v);
  else livePartials.delete(`${repo}#${id}`);
}
export function livePartial(repo: string, id: number): { agent: string; text: string } | null {
  return livePartials.get(`${repo}#${id}`) ?? null;
}

export function agentsToAvoid(text: string, names: string[]): string[] {
  const t = text.toLowerCase().replace(/[’`]/g, "'");
  return names.filter((n) => {
    const a = n.toLowerCase().replace(/[^a-z0-9_-]/g, (c) => `\${c}`);
    const pats = [
      String.raw`(?:don'?t|do not|never|no need to|avoid)\s+(?:use|using|involve|call|ask|bring in|run)\s+(?:the\s+)?${a}\b`,
      String.raw`\bkeep\s+${a}\s+(?:off|out|disabled)\b`,
      String.raw`\b(?:no|without|exclude|excluding|skip|not)\s+${a}\b`,
      String.raw`\b${a}\s+(?:should\s+(?:be\s+|stay\s+)?)?(?:off|disabled|stays off|is off)\b`,
      String.raw`\bavoid\s+${a}\b`,
    ];
    return pats.some((p) => new RegExp(p).test(t));
  });
}
