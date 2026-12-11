/**
 * Agent Foundry desktop app: Electron main process. A thin layer over the same core the CLI uses
 * (src/foundry.ts): it exposes one IPC API to the window and runs lead-chat sessions.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, shell } from 'electron';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { spendSummary, taskSpend, dailyCap, runCost } from '../src/budget.ts';
import { agentEnv, applyOverrides, isInitialized, TASK_KINDS, writeInitFiles, type RawConfig } from '../src/config.ts';
import { discoverDelegations } from '../src/delegation.ts';
import { pricingOf, DEEPSEEK_PRICING_SOURCE } from '../src/pricing.ts';
import { billingOf } from '../src/billing.ts';
import { agentsToAvoid, Foundry, livePartial, type FeedEvent } from '../src/foundry.ts';
import * as g from '../src/git.ts';
import { adapterFor } from '../src/agents/index.ts';
import { buildLeadLaunch, leadMcpArgs, leadPrompt, type McpCommand } from '../src/lead.ts';
import { activeProcessCount, killAllProcesses, killTree, resolveCommand, runProc } from '../src/proc.ts';
import {
  applyPreset,
  evaluateSettings,
  loadDraft,
  modelSuggestions,
  resetSetting,
  saveSettings,
  setSetting,
  validateSettings,
  type SettingsDraft,
} from '../src/settingsModel.ts';
import type { Task } from '../src/store.ts';

// ---------- app state ----------

const GUI_CONFIG = process.env.FOUNDRY_GUI_CONFIG ?? join(homedir(), '.foundry', 'gui.json');
if (process.env.FOUNDRY_GUI_USER_DATA) app.setPath('userData', process.env.FOUNDRY_GUI_USER_DATA);

// One window per user: a second launch (Start menu, taskbar) focuses the running app instead of starting another
// copy that would also auto-approve and auto-merge in the same projects. The lock is per userData folder.
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit();
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
let win: BrowserWindow | null = null;
const foundries = new Map<string, Foundry>();
const ops = new Map<string, string>(); // `${repo}#${taskId|label}` → description
const leads = new Map<string, LeadSession | AdapterLeadSession>();
const fileCache = new Map<string, { at: number; files: string[] }>();

interface GuiConfig {
  projects: string[];
  /** Named team setups shown in the new-session chip. Opaque to the main process. */
  teamPresets?: Record<string, unknown>;
  /** Start helper requests from agents without asking (within the limits in autoApproveDelegations). */
  autoApproveHelpers?: boolean;
  /** Merge tasks into the current branch once they pass review (and tests, if configured). */
  autoMergeReady?: boolean;
}

/** Most helpers one parent can start without a person approving them; protects against runaway spawning. */
const AUTO_APPROVE_PER_PARENT = 6;

/**
 * With auto-approve on, pending helper requests start as if you had clicked "Approve and start", provided the
 * requested agent is available for that session and the parent is under its automatic limit. Anything else stays
 * pending for you, with the reason shown.
 */
function autoApproveDelegations(repo: string): void {
  if (!readGuiConfig().autoApproveHelpers) return;
  const f = foundry(repo);
  const all = f.store.listDelegations();
  for (const r of all.filter((x) => x.status === 'pending')) {
    const started = all.filter((x) => x.parentTaskId === r.parentTaskId && x.autoApproved && x.status !== 'denied').length;
    if (started >= AUTO_APPROVE_PER_PARENT) {
      if (!r.error) f.store.updateDelegation(r.id, (x) => { x.error = `Waiting for you: ${AUTO_APPROVE_PER_PARENT} helpers were already auto-approved for this parent.`; });
      continue;
    }
    try {
      f.store.updateDelegation(r.id, (x) => { x.autoApproved = true; x.error = undefined; });
      api['delegations:decide']({ repo, id: r.id, approve: true });
      notify(repo, 'info', `Auto-approved: ${r.agent} · ${r.title}`);
    } catch (e: any) {
      f.store.updateDelegation(r.id, (x) => { if (x.status === 'pending') { x.autoApproved = undefined; x.error = `Not auto-approved: ${e.message}`; } });
    }
  }
}

/** Tasks auto-merge already tried at this head commit, so a failure is reported once rather than every poll. */
const autoMergeTried = new Set<string>();

/**
 * With auto-merge on, a task that is ready, approved by a reviewer (and passing tests when the project has a test
 * command) and meets every approval gate is merged as if you had clicked Approve. Only into the branch it was based
 * on; anything else waits for you, with the reason shown once.
 */
function autoMergeReady(repo: string): void {
  if (!readGuiConfig().autoMergeReady) return;
  const f = foundry(repo);
  for (const t of f.store.list().filter((x) => x.status === 'ready').sort((a, b) => a.id - b.id)) {
    if (t.workflowPid || ops.has(`${repo}#${t.id}`)) continue;
    const tf = readFoundry(repo, t);
    // A reviewer's approval, or review turned off for this task ("Review: none", the Claude Code-like fast path).
    const reviewed = t.review?.verdict === 'approve' || tf.reviewModeOf(t) === 'none';
    if (!reviewed || tf.busyRun(t) || (tf.cfg.testCommand && !t.tests?.passed) || !cachedGates(tf, t).ok) continue;
    const key = `${repo}#${t.id}@${existsSync(t.worktree) ? g.headSha(t.worktree) : ''}`;
    if (autoMergeTried.has(key)) continue;
    autoMergeTried.add(key);
    const here = g.currentBranch(repo);
    if (here !== t.baseBranch) {
      tf.step(t.id, `Not auto-merged: the project is on "${here}", not "${t.baseBranch}". Approve it yourself if that is intended.`);
      continue;
    }
    try {
      taskFoundry(repo, t.id).approve(t.id);
      notify(repo, 'ok', `Auto-merged #${t.id} into ${here}: ${t.title}`);
    } catch (e: any) {
      const why = String(e.message).split(/\r?\n/)[0];
      tf.step(t.id, `Not auto-merged: ${why}`);
      notify(repo, 'error', `#${t.id} was not auto-merged: ${why}`);
    }
  }
}

function readGuiConfig(): GuiConfig {
  try {
    return existsSync(GUI_CONFIG) ? JSON.parse(readFileSync(GUI_CONFIG, 'utf8')) : { projects: [] };
  } catch {
    return { projects: [] };
  }
}

function writeGuiConfig(c: GuiConfig): void {
  mkdirSync(join(homedir(), '.foundry'), { recursive: true });
  writeFileSync(GUI_CONFIG, JSON.stringify(c, null, 2));
}

function send(channel: string, payload: unknown): void {
  win?.webContents.send(channel, payload);
}

function notify(repo: string, tone: 'ok' | 'error' | 'info', text: string): void {
  send('foundry:notify', { repo, tone, text });
}

function foundry(repo: string): Foundry {
  let f = foundries.get(repo);
  if (!f) {
    f = new Foundry(repo, { onTaskCreated: (t) => send('foundry:task-created', { repo, id: t.id }) });
    foundries.set(repo, f);
  }
  return f;
}

/** A Foundry for one session with a team setup applied in memory (nothing is written to config). */
function foundryWith(repo: string, overrides?: RawConfig): Foundry {
  foundry(repo); // keep project registered for Stop all without sharing per-session state
  const f = new Foundry(repo, { onTaskCreated: (t) => send('foundry:task-created', { repo, id: t.id }) });
  f.cfg = applyOverrides(f.cfg, overrides);
  f.sessionOverrides = overrides;
  return f;
}

function taskFoundry(repo: string, id: number): Foundry {
  const task = foundry(repo).store.get(id);
  const f = foundryWith(repo, task.sessionOverrides);
  f.sessionKey = task.sessionKey ?? `task-${id}`;
  return f;
}

/**
 * taskFoundry for read-only summaries. Building a Foundry loads and validates config (~75 ms), and the sidebar
 * summarizes every task every 1.5 s, which kept the main process busy and made typing and IPC lag. Reuse it briefly.
 */
const readCache = new Map<string, { at: number; f: Foundry }>();
function cachedFoundry(repo: string, overrides: RawConfig | undefined, sessionKey: string | undefined): Foundry {
  const key = `${repo}|${sessionKey ?? ''}|${JSON.stringify(overrides ?? null)}`;
  const hit = readCache.get(key);
  if (hit && Date.now() - hit.at < 5000) return hit.f;
  const f = foundryWith(repo, overrides);
  f.sessionKey = sessionKey;
  readCache.set(key, { at: Date.now(), f });
  return f;
}
function readFoundry(repo: string, t: Task): Foundry {
  return cachedFoundry(repo, t.sessionOverrides, t.sessionKey ?? `task-${t.id}`);
}

/** Approval gates run git in the worktree; recompute when the task changes, or every 10 s for outside commits. */
const gateCache = new Map<string, { at: number; stamp: string; v: ReturnType<Foundry['gates']> }>();
function cachedGates(f: Foundry, t: Task): ReturnType<Foundry['gates']> {
  const key = `${f.repo}#${t.id}`;
  const stamp = `${t.updatedAt}|${t.status}|${t.notes?.length ?? 0}|${Boolean(t.stopRequested)}`;
  const hit = gateCache.get(key);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < 10000) return hit.v;
  const v = f.gates(t);
  gateCache.set(key, { at: Date.now(), stamp, v });
  return v;
}

/** taskFoundry plus extra overrides for one action (e.g. the model chosen for a single reply). */
function taskFoundryWith(repo: string, id: number, extra: RawConfig): Foundry {
  const task = foundry(repo).store.get(id);
  const base: RawConfig = task.sessionOverrides ?? {};
  const agents: Record<string, any> = { ...(base.agents ?? {}) };
  for (const [k, v] of Object.entries(extra.agents ?? {})) agents[k] = { ...(agents[k] ?? {}), ...v };
  const f = foundryWith(repo, { ...base, ...extra, agents });
  f.sessionKey = task.sessionKey ?? `task-${id}`;
  return f;
}

function modelExtra(agent: string, model?: string, effort?: string): RawConfig | null {
  if (!model && !effort) return null;
  return { agents: { [agent]: { ...(model ? { model } : {}), ...(effort ? { effort } : {}) } } };
}

/** Turn a nested overrides object into setting paths, for saving a setup as the project default. */
function flattenOverrides(o: RawConfig): Array<[string[], unknown]> {
  const out: Array<[string[], unknown]> = [];
  for (const k of ['planner', 'defaultAgent', 'defaultReviewer', 'reviewMode', 'maxFixRounds', 'team'] as const) if (o[k] !== undefined) out.push([[k], o[k]]);
  for (const [kind, agent] of Object.entries(o.routing ?? {})) out.push([['routing', kind], agent]);
  for (const [name, a] of Object.entries(o.agents ?? {})) for (const key of ['enabled', 'model', 'effort'] as const) if (key in a) out.push([['agents', name, key], (a as any)[key]]);
  return out;
}

/** Run a long operation in the background; the window hears about the result through a notification. */
/** A system notification when work finishes while you are in another window, as Claude Code does. */
function desktopNotify(title: string, body: string): void {
  if (!win || win.isFocused() || !Notification.isSupported() || process.env.FOUNDRY_GUI_SNAPSHOT) return;
  const n = new Notification({ title: `Agent Foundry · ${title}`, body: body.slice(0, 200) });
  n.on('click', () => { win?.show(); win?.focus(); });
  n.show();
}

function background(repo: string, key: string, label: string, work: () => Promise<unknown>, done?: (r: any) => string): void {
  const opKey = `${repo}#${key}`;
  ops.set(opKey, label);
  send('foundry:ops', [...ops.entries()]);
  work()
    .then((r) => {
      const text = done ? done(r) : `${label}: done`;
      notify(repo, 'ok', text);
      desktopNotify(label, text);
    })
    .catch((e: Error) => {
      notify(repo, 'error', `${label}: ${e.message}`);
      desktopNotify(label, e.message);
    })
    .finally(async () => {
      try {
        if (/^\d+$/.test(key)) await taskFoundry(repo, Number(key)).deliverNotes(Number(key));
      } catch (e: any) { notify(repo, 'error', `Queued notes: ${e.message}`); }
      ops.delete(opKey);
      send('foundry:ops', [...ops.entries()]);
    });
}

// ---------- serialisation for the window ----------

function summarize(f: Foundry, t: Task) {
  const busy = f.busyRun(t);
  return {
    id: t.id,
    parentTaskId: t.parentTaskId ?? null,
    archived: Boolean(t.archived),
    title: t.title,
    prompt: t.prompt,
    agent: t.agent,
    status: t.status,
    branch: t.branch,
    baseBranch: t.baseBranch,
    baseSha: t.baseSha,
    worktree: t.worktree,
    sessionBlocks: f.store.agentBlocks(t.sessionKey ?? `task-${t.id}`),
    notes: t.notes ?? [],
    stopRequested: Boolean(t.stopRequested),
    operation: ops.get(`${f.repo}#${t.id}`) ?? (t.workflowPid ? 'Checking task' : null),
    busy: busy ? { kind: busy.kind, agent: busy.agent, startedAt: busy.startedAt } : null,
    /** The reply being streamed right now (Claude agents), for the live view. */
    partial: busy ? livePartial(f.repo, t.id) : null,
    tests: t.tests ?? null,
    review: t.review ?? null,
    reviewText: f.describeReview(t),
    reviewMode: f.reviewModeOf(t),
    gates: cachedGates(f, t),
    planId: t.planId ?? null,
    planStep: t.planStep ?? null,
    dependsOn: t.dependsOn ?? [],
    unmergedDeps: f.unmergedDeps(t).map((d) => d.id),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    cost: taskSpend(t),
    runs: t.runs.map((r) => ({ ...r })),
  };
}

function readEvents(f: Foundry, id: number, from: number): { events: FeedEvent[]; next: number } {
  const file = f.store.eventsFile(id);
  if (!existsSync(file)) return { events: [], next: 0 };
  // Only complete lines count: a line still being written is read on the next poll instead of being skipped.
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.pop();
  const events: FeedEvent[] = [];
  for (const l of lines.slice(from)) {
    if (!l.trim()) continue;
    try {
      events.push(JSON.parse(l));
    } catch {
      /* partial line */
    }
  }
  return { events, next: lines.length };
}

/** How the lead's Claude Code starts `foundry mcp`: this Electron binary acting as Node. */
function mcpCommand(): McpCommand {
  const entry = join(__dirname, 'mcp.cjs').replace('app.asar', 'app.asar.unpacked');
  return { command: process.execPath, args: [entry], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

// ---------- lead chat ----------

type LeadItem =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string }
  | { role: 'tool'; name: string; detail: string }
  | { role: 'result'; text: string; isError?: boolean }
  | { role: 'system'; text: string };

interface LeadOptions { agent?: string; model?: string; effort?: string; overrides?: RawConfig; sessionKey?: string; history?: LeadItem[]; resumeId?: string }
interface LeadArchive { agent: string; model: string; effort: string; overrides?: RawConfig; sessionKey: string; items: LeadItem[]; resumeId?: string }
function readLeadArchive(repo: string): LeadArchive | null {
  try { return JSON.parse(readFileSync(join(foundry(repo).store.dir, 'lead-chat.json'), 'utf8')); } catch { return null; }
}
function historyContext(items: LeadItem[]): string {
  return items.filter((i) => i.role === 'user' || i.role === 'assistant').map((i) => `${i.role}: ${i.text}`).join('\n\n').slice(-24000);
}
function saveLeadArchive(repo: string, lead: LeadSession | AdapterLeadSession): void {
  writeFileSync(join(foundry(repo).store.dir, 'lead-chat.json'), JSON.stringify({ agent: lead.agent, model: lead.model, effort: lead.effort, overrides: lead.overrides, sessionKey: lead.sessionKey, items: lead.items, resumeId: lead.resumeId }));
}

class LeadSession {
  readonly sessionKey: string;
  readonly overrides?: RawConfig;
  get resumeId(): string | undefined { return this.sessionId; }
  readonly repo: string;
  readonly items: LeadItem[] = [];
  busy = false;
  model = '';
  agent = '';
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buf = '';
  private f!: Foundry;
  private usageRun?: number;
  private interrupted = false;
  private sessionId?: string;
  private launch!: ReturnType<typeof buildLeadLaunch>;
  private pending: string[] = [];
  private interruptTimer?: ReturnType<typeof setTimeout>;
  private hiddenTools = new Set<string>();
  effort = '';

  constructor(repo: string, opts: LeadOptions) {
    this.repo = repo;
    this.sessionKey = opts.sessionKey ?? randomUUID(); this.overrides = opts.overrides;
    this.items.push(...(opts.history ?? [])); this.sessionId = opts.resumeId;
    const f = foundryWith(repo, opts.overrides);
    f.sessionKey = this.sessionKey;
    this.f = f;
    const mcp = mcpCommand();
    if (opts.overrides && Object.keys(opts.overrides).length) mcp.env = { ...mcp.env, FOUNDRY_SESSION_CONFIG: JSON.stringify(opts.overrides) };
    const launch = buildLeadLaunch(f, { agent: opts.agent, model: opts.model, effort: opts.effort, mcp, headless: true });
    this.agent = launch.leadName;
    this.model = launch.lead.model ?? 'default model';
    this.effort = launch.lead.effort ?? '';
    if (opts.history?.length && !opts.resumeId) {
      const index = launch.args.indexOf('--append-system-prompt');
      if (index >= 0) launch.args[index + 1] += `\n\nConversation so far (continue it):\n${historyContext(opts.history)}`;
    }
    this.launch = launch;
    this.startProcess(opts.resumeId);
  }

  private startProcess(resume?: string): void {
    const launch = this.launch;
    this.buf = '';
    const args = [...launch.args, ...(resume ? ['--resume', resume] : []), '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    this.proc = spawn(launch.bin.path, args, { cwd: launch.cwd, env: launch.env, windowsHide: true });
    const proc = this.proc;
    proc.stdin.on('error', (e) => { if (this.proc === proc) this.push({ role: 'system', text: `Lead input error: ${e.message}` }); });
    this.push({ role: 'system', text: `Lead started: ${launch.leadName} · ${this.model}${launch.lead.effort ? ` · effort ${launch.lead.effort}` : ''}` });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      if (this.proc !== proc) return;
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this.onLine(line);
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (s: string) => {
      if (/error/i.test(s)) this.push({ role: 'system', text: s.trim().slice(0, 500) });
    });
    proc.on('error', (e) => { this.busy = false; this.push({ role: 'system', text: `Lead error: ${e.message}` }); });
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (this.usageRun !== undefined) this.f.store.finishLeadRun(this.usageRun, { ok: false, error: 'Lead process exited.' });
      this.usageRun = undefined;
      this.busy = false;
      this.push({ role: 'system', text: `Lead session ended${code ? ` (exit ${code})` : ''}.` });
    });
  }

  get running(): boolean {
    return this.proc !== null;
  }

  private push(item: LeadItem): void {
    this.items.push(item);
    saveLeadArchive(this.repo, this);
    appendFileSync(join(this.f.store.dir, `lead-${this.sessionKey}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...item }) + '\n');
    send('foundry:lead', { repo: this.repo, item, busy: this.busy });
  }

  private partial = '';
  private partialAt = 0;

  private onLine(line: string): void {
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.session_id) this.sessionId = ev.session_id;
    if (ev.type === 'stream_event') {
      // The lead's reply as it is written, shown live in the chat (not stored).
      const e = ev.event ?? {};
      if (e.type === 'message_start') this.partial = '';
      else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') {
        this.partial += e.delta.text;
        if (Date.now() - this.partialAt > 120) {
          this.partialAt = Date.now();
          send('foundry:lead-partial', { repo: this.repo, text: this.partial });
        }
      }
      return;
    }
    if (ev.type === 'assistant' && this.partial) {
      this.partial = '';
      send('foundry:lead-partial', { repo: this.repo, text: '' });
    }
    if (ev.type === 'assistant') {
      for (const part of ev.message?.content ?? []) {
        if (part.type === 'text' && part.text?.trim()) this.push({ role: 'assistant', text: part.text });
        else if (part.type === 'tool_use') {
          if (part.name === 'ToolSearch') {
            this.hiddenTools.add(part.id);
            continue; // Claude Code's internal tool lookup; not interesting to show
          }
          const name = String(part.name).replace(/^mcp__foundry__/, 'foundry · ');
          const input = part.input ?? {};
          // Like a task transcript: the main argument (file name, command, pattern), not the raw JSON input.
          const main = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query;
          const shown = typeof main === 'string' ? (input.command || input.pattern || input.url || input.query ? main : main.split(/[\\/]/).pop()) : null;
          const detail = input.prompt
            ? `${input.agent ? `${input.agent}: ` : ''}${String(input.title ?? input.prompt).slice(0, 140)}`
            : shown
              ? shown.replace(/\s+/g, ' ').slice(0, 140)
              : Object.entries(input).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ').slice(0, 140);
          this.push({ role: 'tool', name, detail });
        }
      }
    } else if (ev.type === 'user') {
      for (const part of ev.message?.content ?? []) {
        if (part.type === 'tool_result') {
          if (this.hiddenTools.has(part.tool_use_id)) continue;
          const text = Array.isArray(part.content) ? part.content.map((c: any) => c.text ?? '').join('\n') : String(part.content ?? '');
          if (text.trim()) this.push({ role: 'result', text: text.slice(0, 2000), isError: part.is_error });
        }
      }
    } else if (ev.type === 'result') {
      if (this.f.recordAvailability(this.agent, { ok: !ev.is_error, error: ev.result, summary: ev.result })) {
        this.interrupted = true;
        this.push({ role: 'system', text: `${this.agent} has reached its usage limit and is disabled for this session. Choose another agent below to continue this conversation.` });
      }
      if (this.usageRun !== undefined) {
        const usage = ev.usage ?? {};
        const tokens = { inputTokens: usage.input_tokens, cachedInputTokens: (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), outputTokens: usage.output_tokens };
        this.f.store.finishLeadRun(this.usageRun, { ...tokens, ok: !ev.is_error, sessionId: this.sessionId, costUsd: runCost(this.launch.lead, { ...tokens, costUsd: ev.total_cost_usd }) });
        this.usageRun = undefined;
      }
      if (this.interruptTimer) clearTimeout(this.interruptTimer);
      this.interruptTimer = undefined;
      this.busy = false;
      const cost = typeof ev.total_cost_usd === 'number' ? ` · $${ev.total_cost_usd.toFixed(3)}` : '';
      this.push({ role: 'system', text: `Turn finished${cost}.` });
      if (!this.interrupted) desktopNotify('Lead', 'The lead finished its turn.');
      if (!this.interrupted) {
        const next = this.pending.shift();
        if (next) this.sendMessage(next);
      }
    }
  }

  sendMessage(text: string): void {
    if (!this.proc) throw new Error('This agent has stopped. Send your reply to resume this conversation.');
    const status = this.f.agentStatus(this.agent);
    if (!status.usable) throw new Error(status.reason);
    text = text.trim();
    if (!text) throw new Error('A message cannot be empty.');
    if (this.busy) {
      this.pending.push(text);
      this.push({ role: 'system', text: `Queued for the lead: ${text}` });
      return;
    }
    if (this.interrupted) {
      this.interrupted = false;
      text = [...this.pending.splice(0), text].join('\n\n');
    }
    this.usageRun = this.f.store.beginLeadRun(this.agent);
    this.busy = true;
    this.push({ role: 'user', text });
    this.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
  }

  interrupt(): void {
    if (!this.proc || !this.busy || this.interruptTimer) return;
    this.interrupted = true;
    this.proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: `stop-${Date.now()}`, request: { subtype: 'interrupt' } }) + '\n');
    this.push({ role: 'system', text: 'Interrupt requested. Queued messages are held until you reply.' });
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = undefined;
      if (!this.busy) return;
      const old = this.proc;
      this.proc = null;
      killTree(old?.pid);
      if (this.usageRun !== undefined) this.f.store.finishLeadRun(this.usageRun, { ok: false, error: 'Interrupted.' });
      this.usageRun = undefined;
      this.busy = false;
      if (this.sessionId) this.startProcess(this.sessionId);
      this.push({ role: 'system', text: this.sessionId ? 'Lead interrupted; session resumed and ready for your reply.' : 'Lead interrupted; session ended. Start it again to continue.' });
    }, 4000);
  }

  stop(): void {
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    this.pending = [];
    const proc = this.proc;
    this.proc = null;
    this.busy = false;
    if (this.usageRun !== undefined) this.f.store.finishLeadRun(this.usageRun, { ok: false, error: 'Lead stopped.' });
    this.usageRun = undefined;
    this.push({ role: 'system', text: 'Lead session ended.' });
    if (!proc?.pid) return;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
    else killTree(proc.pid);
  }
}

/** Codex/Gemini preserve their conversation id across separate, cancellable turns. */
class AdapterLeadSession {
  readonly sessionKey: string;
  readonly overrides?: RawConfig;
  get resumeId(): string | undefined { return this.sessionId; }
  readonly repo: string;
  readonly items: LeadItem[] = [];
  readonly agent: string;
  readonly model: string;
  readonly effort: string;
  busy = false;
  running = true;
  private f: Foundry;
  private config: Foundry['cfg']['agents'][string];
  private pid?: number;
  private sessionId?: string;
  private pending: string[] = [];
  private interrupted = false;
  private turn = 0;
  constructor(repo: string, opts: LeadOptions & { agent: string }) {
    this.repo = repo; this.f = foundryWith(repo, opts.overrides); this.agent = opts.agent;
    this.sessionKey = opts.sessionKey ?? randomUUID(); this.overrides = opts.overrides;
    this.f.sessionKey = this.sessionKey; this.items.push(...(opts.history ?? [])); this.sessionId = opts.resumeId;
    const mcp = mcpCommand();
    if (opts.overrides) mcp.env = { ...mcp.env, FOUNDRY_SESSION_CONFIG: JSON.stringify(opts.overrides) };
    const launch = buildLeadLaunch(this.f, { ...opts, mcp, headless: true });
    this.model = launch.lead.model ?? ''; this.effort = launch.lead.effort ?? '';
    this.config = { ...launch.lead, extraArgs: [...(launch.lead.extraArgs ?? []), ...leadMcpArgs(launch.lead.kind, mcp)] };
    this.push({ role: 'system', text: `Lead started: ${this.agent} · ${this.model} · ${this.effort}` });
  }
  private push(item: LeadItem): void {
    this.items.push(item);
    saveLeadArchive(this.repo, this);
    appendFileSync(join(this.f.store.dir, `lead-${this.sessionKey}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...item }) + '\n');
    if (!this.running && leads.get(this.repo) !== this) return;
    send('foundry:lead', { repo: this.repo, item, busy: this.busy });
  }
  sendMessage(text: string): void {
    text = text.trim();
    if (!text) throw new Error('A message cannot be empty.');
    if (!this.running) throw new Error('Send your reply to resume this conversation.');
    const status = this.f.agentStatus(this.agent);
    if (!status.usable) throw new Error(status.reason);
    if (this.busy) { this.pending.push(text); this.push({ role: 'system', text: `Queued for the lead: ${text}` }); return; }
    if (this.interrupted) { text = [...this.pending.splice(0), text].join('\n\n'); this.interrupted = false; }
    this.busy = true; this.push({ role: 'user', text });
    void this.runTurn(text);
  }
  private async runTurn(text: string): Promise<void> {
    const base = join(this.f.store.dir, `lead-${this.agent}-${Date.now()}-${++this.turn}`);
    const usageRun = this.f.store.beginLeadRun(this.agent);
    try {
      const res = await adapterFor(this.config.kind).run({
        name: this.agent, config: this.config, mode: 'write',
        prompt: `${leadPrompt(this.f, this.agent)}${!this.sessionId ? `\n\nConversation so far (continue it):\n${historyContext(this.items.slice(0, -1))}` : ''}\n\nUser message:\n${text}`,
        cwd: this.repo, logFile: base + '.jsonl', lastMessageFile: base + '.last.md', resumeSessionId: this.sessionId,
        onSpawn: (pid) => { this.pid = pid; if (this.interrupted || !this.running) killTree(pid); },
        onEvent: (e) => {
          if (e.kind === 'info') {
            const id = /^(?:thread|session) ([a-zA-Z0-9-]+)/.exec(e.text)?.[1];
            if (id) this.sessionId = id;
          }
          // Step output, diffs and to-do lists belong to task transcripts, not the lead's chat.
          if (e.kind === 'toolout' || e.kind === 'diff' || e.kind === 'todos' || e.kind === 'thinking') return;
          this.push(e.kind === 'text' ? { role: 'assistant', text: e.text }
            : e.kind === 'tool' ? { role: 'tool', name: this.agent, detail: e.text }
            : { role: 'system', text: e.text });
        },
      });
      this.f.store.finishLeadRun(usageRun, { ...res, costUsd: runCost(this.config, res), logFile: base + '.jsonl' });
      this.sessionId = res.sessionId ?? this.sessionId;
      if (this.f.recordAvailability(this.agent, res)) {
        this.interrupted = true;
        this.push({ role: 'system', text: `${this.agent} reached its usage limit and is disabled for this session. Choose another agent to continue here.` });
      }
      if (!res.ok && !this.interrupted) this.push({ role: 'system', text: `Lead error: ${res.error ?? 'turn failed'}` });
    } catch (e: any) {
      this.f.store.finishLeadRun(usageRun, { ok: false, error: e.message });
      this.push({ role: 'system', text: `Lead error: ${e.message}` });
    }
    finally {
      this.pid = undefined; this.busy = false;
      this.push({ role: 'system', text: !this.running ? 'Lead session ended.' : this.interrupted ? 'Lead interrupted. Queued messages are held until you reply.' : 'Turn finished.' });
      if (this.running && !this.interrupted) desktopNotify('Lead', 'The lead finished its turn.');
      if (this.running && !this.interrupted) { const next = this.pending.shift(); if (next) this.sendMessage(next); }
    }
  }
  interrupt(): void { if (this.busy) { this.interrupted = true; killTree(this.pid); } }
  stop(): void { this.running = false; this.pending = []; this.interrupt(); }
}

// ---------- API ----------

type Handler = (p: any) => unknown | Promise<unknown>;

const api: Record<string, Handler> = {
  'app:info': () => ({ version: app.getVersion(), home: homedir() }),

  'projects:list': () =>
    readGuiConfig().projects.map((path) => {
      let initialized = false;
      let branch = '';
      try {
        initialized = isInitialized(path);
        branch = g.currentBranch(path);
      } catch {
        /* moved or deleted */
      }
      return { path, name: path.split(/[\\/]/).pop(), initialized, branch, exists: existsSync(path) };
    }),

  'projects:add': async (p: { path?: string }) => {
    let dir = p?.path;
    if (!dir) {
      const r = await dialog.showOpenDialog(win!, { title: 'Choose a folder to work in', properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths[0]) return { canceled: true };
      dir = r.filePaths[0];
    }
    // Any folder can be picked, as in Claude Code; Foundry needs git (worktrees), so offer to set it up.
    const root = g.tryGit(dir, ['rev-parse', '--show-toplevel']);
    if (!root) return { needsGit: true, path: dir };
    if (!g.tryGit(root, ['rev-parse', 'HEAD'])) return { needsCommit: true, path: root };
    if (!isInitialized(root)) return { needsInit: true, path: root };
    const c = readGuiConfig();
    c.projects = [root, ...c.projects.filter((x) => x !== root)]; // most recent first
    writeGuiConfig(c);
    return { path: root };
  },

  /** Make a folder usable: git init (if needed) and a first commit of what's there. */
  'projects:git-init': (p: { path: string }) => {
    if (!g.tryGit(p.path, ['rev-parse', '--show-toplevel'])) g.git(p.path, ['init', '-q', '-b', 'main']);
    const root = g.repoRoot(p.path);
    const identity = g.tryGit(root, ['config', 'user.email']) ? [] : ['-c', 'user.name=Agent Foundry', '-c', 'user.email=foundry@localhost'];
    g.git(root, ['add', '-A']);
    g.git(root, [...identity, 'commit', '-q', '--allow-empty', '-m', 'Initial commit']);
    return { path: root };
  },

  /** Mark a project as the most recently used one. */
  'projects:touch': (p: { path: string }) => {
    const c = readGuiConfig();
    if (c.projects.includes(p.path)) {
      c.projects = [p.path, ...c.projects.filter((x) => x !== p.path)];
      writeGuiConfig(c);
    }
    return true;
  },

  'projects:init': (p: { path: string }) => {
    let testCommand: string | undefined;
    const pkg = join(p.path, 'package.json');
    if (existsSync(pkg)) {
      const scripts = JSON.parse(readFileSync(pkg, 'utf8')).scripts;
      if (scripts?.test && !/no test specified/.test(scripts.test)) testCommand = 'npm test';
    }
    const created = writeInitFiles(p.path, testCommand);
    const c = readGuiConfig();
    if (!c.projects.includes(p.path)) c.projects.push(p.path);
    writeGuiConfig(c);
    return { path: p.path, created };
  },

  'projects:remove': (p: { path: string }) => {
    const c = readGuiConfig();
    c.projects = c.projects.filter((x) => x !== p.path);
    writeGuiConfig(c);
    return true;
  },

  'projects:reveal': (p: { path: string }) => shell.openPath(p.path),

  'tasks:list': (p: { repo: string; all?: boolean }) => {
    const f = foundry(p.repo);
    try {
      f.reconcile();
    } catch {
      /* best effort */
    }
    try {
      autoMergeReady(p.repo);
    } catch {
      /* best effort */
    }
    return f.store
      .list()
      .filter((t) => p.all || (t.status !== 'merged' && t.status !== 'rejected'))
      .sort((a, b) => b.id - a.id)
      .map((t) => summarize(readFoundry(p.repo, t), t));
  },

  'task:get': (p: { repo: string; id: number }) => {
    const f = foundry(p.repo);
    const t = f.store.get(p.id);
    return summarize(readFoundry(p.repo, t), t);
  },

  'task:events': (p: { repo: string; id: number; from: number }) => readEvents(foundry(p.repo), p.id, p.from ?? 0),

  'task:diff': (p: { repo: string; id: number }) => foundry(p.repo).diff(p.id),

  /** A pasted image, saved where every agent can read it; the message then refers to it by path. */
  'attachments:save': (p: { data: string; ext?: string }) => {
    const ext = /^(png|jpe?g|gif|webp)$/i.test(p.ext ?? '') ? p.ext!.toLowerCase() : 'png';
    const dir = join(homedir(), '.foundry', 'attachments');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}.${ext}`);
    writeFileSync(file, Buffer.from(p.data, 'base64'));
    return file.replace(/\\/g, '/');
  },

  /** An attached image as a data URL for the thumbnail in your message (images only, up to 8 MB). */
  'attachments:read': (p: { path: string }) => {
    const m = /\.(png|jpe?g|gif|webp)$/i.exec(p.path ?? '');
    if (!m || !existsSync(p.path)) return null;
    const buf = readFileSync(p.path);
    if (buf.length > 8 * 1024 * 1024) return null;
    const type = m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
    return `data:image/${type};base64,${buf.toString('base64')}`;
  },

  /** Files for `@file` mentions: tracked and untracked-but-not-ignored, ranked by name match. */
  'files:search': (p: { repo: string; q: string }) => {
    const now = Date.now();
    let hit = fileCache.get(p.repo);
    if (!hit || now - hit.at > 15000) {
      const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: p.repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      hit = { at: now, files: r.status === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : [] };
      fileCache.set(p.repo, hit);
    }
    const q = (p.q ?? '').toLowerCase();
    const score = (f: string) => {
      const l = f.toLowerCase();
      const base = l.slice(l.lastIndexOf('/') + 1);
      if (!q) return 3;
      if (base.startsWith(q)) return 0;
      if (base.includes(q)) return 1;
      if (l.includes(q)) return 2;
      return -1;
    };
    return hit.files
      .map((f) => [f, score(f)] as const)
      .filter(([, s]) => s >= 0)
      .sort((a, b) => a[1] - b[1] || a[0].length - b[0].length)
      .slice(0, 12)
      .map(([f]) => f);
  },

  'task:start': (p: { repo: string; prompt: string; agent?: string; auto: boolean; reviewMode?: 'cross' | 'self' | 'none'; reviewer?: string; overrides?: RawConfig }) => {
    const f = foundryWith(p.repo, p.overrides);
    const opts = { agent: p.agent || undefined, reviewMode: p.reviewMode, reviewer: p.reviewer || undefined };
    background(
      p.repo,
      `new-${Date.now()}`,
      p.auto ? 'Auto task' : 'Task',
      () => (p.auto ? f.auto(p.prompt, opts) : f.run(p.prompt, opts)),
      (t: Task) => `#${t.id} ${t.status}: ${f.describeReview(t)}`,
    );
    return true;
  },

  'delegations:list': (p: { repo: string }) => {
    const f = foundry(p.repo);
    discoverDelegations(f);
    autoApproveDelegations(p.repo);
    return f.store.listDelegations();
  },
  'delegations:auto': (p: { enabled?: boolean }) => {
    const c = readGuiConfig();
    if (typeof p.enabled === 'boolean') { c.autoApproveHelpers = p.enabled; writeGuiConfig(c); }
    return Boolean(c.autoApproveHelpers);
  },
  'tasks:autoMerge': (p: { enabled?: boolean }) => {
    const c = readGuiConfig();
    if (typeof p.enabled === 'boolean') { c.autoMergeReady = p.enabled; writeGuiConfig(c); autoMergeTried.clear(); }
    return Boolean(c.autoMergeReady);
  },
  'delegations:decide': (p: { repo: string; id: number; approve: boolean }) => {
    const f = foundry(p.repo);
    const proposal = f.store.listDelegations().find((r) => r.id === p.id);
    if (!proposal) throw new Error('Unknown delegation request.');
    const parent = proposal.parentTaskId ? f.store.get(proposal.parentTaskId) : undefined;
    if (p.approve && parent && (parent.stopRequested || parent.status === 'merged' || parent.status === 'rejected')) throw new Error('Resume the parent before approving a child.');
    const worker = parent ? taskFoundry(p.repo, parent.id) : foundryWith(p.repo, proposal.sessionOverrides);
    if (!parent) worker.sessionKey = proposal.requesterSession;
    const state = worker.agentStatus(proposal.agent);
    if (p.approve && !state.usable) throw new Error(`Helper unavailable: ${state.reason}`);
    const request = f.store.updateDelegation(p.id, (r) => {
      if (r.status !== 'pending') throw new Error('This request has already been decided.');
      r.status = p.approve ? 'starting' : 'denied';
      r.launchPid = p.approve ? process.pid : undefined;
    });
    if (p.approve) background(p.repo, `delegate-${p.id}`, request.parentTaskId ? `Child of #${request.parentTaskId}` : 'Lead delegation', async () => {
      try {
        const depIds = request.options?.dependsOn ?? [];
        for (;;) {
          if (f.store.listDelegations().find((r) => r.id === p.id)?.status !== 'starting') return;
          const deps = depIds.map((id) => f.store.get(id));
          if (deps.some((t) => t.stopRequested || t.status === 'failed' || t.status === 'rejected')) throw new Error('A dependency was stopped, failed, or rejected.');
          if (!deps.some((t) => f.busyRun(t) || t.workflowPid || t.status === 'running' || ops.has(`${p.repo}#${t.id}`))) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        const deps = depIds.map((id) => f.store.get(id)).filter((t) => t.status !== 'merged');
        const opts = { agent: request.agent, title: request.title, parentTaskId: request.parentTaskId || undefined,
          reviewMode: request.options?.reviewMode, reviewer: request.options?.reviewer, dependsOn: depIds,
          base: deps.length ? { ref: deps[0].branch, merge: deps.slice(1).map((t) => t.branch) } : undefined,
          onCreated: (t: Task) => {
            f.store.updateDelegation(p.id, (r) => { r.childTaskId = t.id; r.status = 'started'; });
            if (request.parentTaskId && f.store.get(request.parentTaskId).stopRequested) f.stop(t.id);
          } };
        const task = await (request.options?.review === false ? worker.run(request.prompt, opts) : worker.auto(request.prompt, opts));
        return task;
      } catch (e: any) {
        f.store.updateDelegation(p.id, (r) => { r.status = 'failed'; r.error = e.message; });
        throw e;
      }
    });
    return true;
  },

  'task:btw': (p: { repo: string; id: number; question: string; agent?: string }) => {
    if (!p.question?.trim()) throw new Error('Ask a question after /btw.');
    const f = taskFoundry(p.repo, p.id);
    f.btw(p.id, p.question.trim(), p.agent || undefined).catch((e: Error) => notify(p.repo, 'error', `btw: ${e.message}`));
    return true;
  },

  'task:stop': (p: { repo: string; id: number }) => { foundry(p.repo).stop(p.id); return true; },
  'task:note': (p: { repo: string; id: number; text: string; agent?: string; model?: string; effort?: string }) => {
    const f = taskFoundry(p.repo, p.id);
    const t = f.store.get(p.id);
    if (!p.text?.trim()) throw new Error('A note cannot be empty.');
    if (f.busyRun(t) || t.workflowPid || t.status === 'running' || ops.has(`${p.repo}#${p.id}`)) {
      f.addNote(p.id, p.text, p.agent || undefined);
      return { queued: true };
    }
    return api['task:action']({ ...p, action: 'followup', message: p.text });
  },
  'ops:stop-all': () => {
    for (const f of foundries.values()) {
      f.stopAll();
      for (const request of f.store.listDelegations()) if (request.status === 'pending' || (request.status === 'starting' && !request.childTaskId)) {
        f.store.updateDelegation(request.id, (r) => { r.status = 'denied'; r.error = 'Stopped by Stop all.'; });
      }
    }
    for (const [repo, f] of foundries) for (const t of f.store.list()) {
      if (f.busyRun(t) || t.workflowPid || t.status === 'running' || ops.has(`${repo}#${t.id}`)) f.stop(t.id);
    }
    for (const lead of leads.values()) lead.interrupt();
    return true;
  },

  /**
   * Undo the last change in a session (Claude Code's rewind): drop the newest commit on the task's own branch.
   * Only before it is applied, only while idle, and never past where the task started; the commit stays in the reflog.
   */
  'task:undo': (p: { repo: string; id: number }) => {
    const f = taskFoundry(p.repo, p.id);
    const t = f.store.get(p.id);
    if (f.busyRun(t) || t.workflowPid || ops.has(`${p.repo}#${p.id}`)) throw new Error('Stop the task before undoing.');
    if (t.status === 'merged' || t.status === 'rejected') throw new Error('This change was already applied (or rejected); undo works before applying.');
    if (!existsSync(t.worktree)) throw new Error('The task worktree is gone.');
    if (g.isDirty(t.worktree)) throw new Error('The worktree has uncommitted changes; nothing was undone.');
    if (g.commitsSince(t.worktree, t.baseSha) === 0) throw new Error('Nothing to undo: no changes since the task started.');
    // The newest commit must not already be applied to the branch the task merges into.
    const head = g.headSha(t.worktree);
    if (g.tryGit(p.repo, ['merge-base', '--is-ancestor', head, `refs/heads/${t.baseBranch}`]) !== null) {
      throw new Error(`The last change is already in ${t.baseBranch}; undo works on changes that have not been applied.`);
    }
    const subject = g.git(t.worktree, ['log', '-1', '--format=%h %s']).trim();
    g.git(t.worktree, ['reset', '--hard', 'HEAD~1']);
    f.store.update(p.id, (x) => {
      x.review = undefined;
      x.tests = undefined;
    });
    f.step(p.id, `Undid the last change (${subject}). Tests and review will run again on the next turn.`);
    gateCache.delete(`${p.repo}#${p.id}`);
    return subject;
  },

  /** Ctrl+F in the window: Chromium find-in-page; results come back on foundry:find. */
  'find:start': (p: { text: string; forward?: boolean; findNext?: boolean }) => {
    if (!win || !p.text) return false;
    win.webContents.findInPage(p.text, { forward: p.forward !== false, findNext: Boolean(p.findNext) });
    return true;
  },
  'find:stop': () => {
    win?.webContents.stopFindInPage('clearSelection');
    return true;
  },

  /** Take back a queued message before it is delivered (it is matched by text, in case the queue moved). */
  'task:unqueue': (p: { repo: string; id: number; index: number; text: string }) => {
    let removed = false;
    foundry(p.repo).store.update(p.id, (t) => {
      const i = t.notes?.[p.index]?.text === p.text ? p.index : (t.notes ?? []).findIndex((n) => n.text === p.text);
      if (i >= 0 && t.notes) { t.notes.splice(i, 1); removed = true; }
    });
    if (!removed) throw new Error('That message was already delivered.');
    return true;
  },

  /** Browser screenshots the task's agents took (Browser for agents), newest first. */
  'task:screens': (p: { repo: string; id: number }) => {
    const dir = foundry(p.repo).store.runDir(p.id);
    if (!existsSync(dir)) return [];
    const out: Array<{ path: string; at: string; run: string }> = [];
    for (const d of readdirSync(dir).filter((x) => x.endsWith('.browser'))) {
      const full = join(dir, d);
      for (const f of readdirSync(full).filter((x) => /\.(png|jpe?g)$/i.test(x))) {
        out.push({ path: join(full, f).split(String.fromCharCode(92)).join('/'), at: statSync(join(full, f)).mtime.toISOString(), run: d.replace(/\.browser$/, '').replace(/^\d+-/, '') });
      }
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  },

  /** Rename a session (allowed while it works; nothing else changes). */
  'task:rename': (p: { repo: string; id: number; title: string }) => {
    const title = (p.title ?? '').trim().slice(0, 200);
    if (!title) throw new Error('A title cannot be empty.');
    foundry(p.repo).store.update(p.id, (t) => { t.title = title; });
    return true;
  },

  'task:action': (p: { repo: string; id: number; action: string; message?: string; agent?: string; force?: boolean }) => {
    const f = taskFoundry(p.repo, p.id);
    const id = p.id;
    if (ops.has(`${p.repo}#${id}`) || f.store.get(id).workflowPid || f.busyRun(f.store.get(id))) throw new Error('This task is already working. Send a note or stop it first.');
    if (p.action === 'followup' || p.action === 'fix') {
      const status = f.agentStatus(p.agent || f.store.get(id).agent);
      if (!status.usable) throw new Error(`${status.reason} Choose another agent below to continue this conversation.`);
    }
    f.clearStop(id);
    switch (p.action) {
      case 'review':
        background(p.repo, String(id), `Review #${id}`, () => f.review(id, { agent: p.agent }), (t: Task) => `#${id}: ${f.describeReview(t)}`);
        return true;
      case 'test':
        background(p.repo, String(id), `Tests #${id}`, () => f.test(id), (t: Task) => `#${id}: tests ${t.tests?.passed ? 'passed' : 'FAILED'}`);
        return true;
      case 'fix':
        background(p.repo, String(id), `Fix #${id}`, () => f.fix(id, { agent: p.agent, message: p.message }), (t: Task) => `#${id} ${t.status}`);
        return true;
      case 'followup':
        // A reply in the session: the agent addresses it, then tests and review re-run (no extra fix rounds).
        background(
          p.repo,
          String(id),
          `Reply to #${id}`,
          async () => {
            const who = p.agent || f.store.get(id).agent;
            const extra = modelExtra(who, (p as any).model, (p as any).effort);
            const ff = extra ? taskFoundryWith(p.repo, id, extra) : f;
            const wt = f.store.get(id).worktree;
            const before = existsSync(wt) ? g.headSha(wt) : null;
            const t = await ff.fix(id, { agent: p.agent, message: p.message });
            // A reply that changed nothing (a question, a plan) needs no new tests or review, as in Claude Code.
            if (t.status !== 'failed' && before && existsSync(wt) && g.headSha(wt) === before) return t;
            return t.status === 'failed' ? t : ff.loop(id, { rounds: 0 });
          },
          (t: Task) => `#${id} ${t.status}: ${f.describeReview(t)}`,
        );
        return true;
      case 'loop':
        background(p.repo, String(id), `Check #${id}`, () => f.loop(id), (t: Task) => `#${id}: ${f.describeReview(t)}`);
        return true;
      case 'sync':
        background(p.repo, String(id), `Sync #${id}`, () => f.sync(id), (t: Task) => `#${id} synced: ${f.describeReview(t)}`);
        return true;
      case 'approve': {
        const { task } = f.approve(id, { force: p.force });
        return `Merged #${task.id} into ${g.currentBranch(f.repo)}.`;
      }
      case 'archive':
        f.store.update(id, (t) => { t.archived = true; });
        return 'Conversation archived. You can reopen it from Archived.';
      case 'reject':
        f.reject(id);
        return `Rejected #${id}.`;
      default:
        throw new Error(`Unknown action ${p.action}`);
    }
  },

  'ops:list': () => [...ops.entries()],

  /** Open a task's worktree (or the project) in Explorer, VS Code or a terminal, like Claude Code's "Open in". */
  'open:path': async (p: { path: string; where: 'folder' | 'editor' | 'terminal' }) => {
    if (!existsSync(p.path)) throw new Error(`Not found: ${p.path}`);
    if (p.where === 'folder') return shell.openPath(p.path);
    const detached = { detached: true, stdio: 'ignore' as const, windowsHide: false };
    if (p.where === 'editor') {
      const code = spawn('code', [p.path], { ...detached, shell: true });
      code.on('error', () => void shell.openPath(p.path));
      code.unref();
      return true;
    }
    const wt = spawn('wt.exe', ['-d', p.path], detached);
    wt.on('error', () => spawn('cmd.exe', ['/c', 'start', 'powershell', '-NoExit', '-Command', `Set-Location -LiteralPath '${p.path.replace(/'/g, "''")}'`], { ...detached }).unref());
    wt.unref();
    return true;
  },

  'agents:list': (p: { repo: string; id?: number; lead?: boolean }) => {
    const saved = p.lead ? readLeadArchive(p.repo) : null;
    // Polled every 2 s by open sessions: use the cached read-only Foundry rather than rebuilding config each time.
    const f = p.id ? readFoundry(p.repo, foundry(p.repo).store.get(p.id)) : cachedFoundry(p.repo, saved?.overrides, saved?.sessionKey);
    return f.agentNames().map((n) => {
      const a = f.cfg.agents[n];
      const st = f.agentStatus(n);
      return {
        name: n,
        kind: a.kind,
        model: a.model ?? agentEnv(a).env.ANTHROPIC_MODEL ?? null,
        effort: a.effort ?? null,
        models: modelSuggestions(a),
        description: a.description ?? '',
        usable: st.usable,
        reason: st.reason ?? null,
        billing: billingOf(a),
        sessionBlocked: Boolean(f.sessionKey && f.store.agentBlocks(f.sessionKey)[n]),
        roles: [n === f.cfg.planner && 'lead', n === f.cfg.defaultAgent && 'writer', n === f.cfg.defaultReviewer && 'reviewer'].filter(Boolean),
      };
    });
  },

  'session:agent': (p: { repo: string; id?: number; agent: string; enabled: boolean }) => {
    const saved = p.id ? null : readLeadArchive(p.repo);
    const f = p.id ? taskFoundry(p.repo, p.id) : foundryWith(p.repo, saved?.overrides);
    f.sessionKey ??= saved?.sessionKey;
    if (!f.sessionKey || !f.cfg.agents[p.agent]) throw new Error('Open a session first.');
    f.store.chooseSessionAgent(f.sessionKey, p.agent, p.enabled);
    return true;
  },

  'agents:ping': (p: { repo: string; name: string }) => foundry(p.repo).ping(p.name),

  /** Everything the Team setup panel needs: agents (models, efforts, billing), current defaults, presets. */
  'team:options': (p: { repo: string }) => {
    const f = foundry(p.repo);
    return {
      agents: f.agentNames().map((n) => {
        const a = f.cfg.agents[n];
        const st = f.agentStatus(n);
        return {
          name: n,
          kind: a.kind,
          model: a.model ?? agentEnv(a).env.ANTHROPIC_MODEL ?? null,
          effort: a.effort ?? null,
          models: modelSuggestions(a),
          enabled: a.enabled !== false,
          usable: st.usable,
          reason: st.reason ?? null,
          billing: billingOf(a),
          pricing: pricingOf(a) ?? null,
        };
      }),
      config: {
        team: f.cfg.team,
        planner: f.cfg.planner,
        defaultAgent: f.cfg.defaultAgent,
        defaultReviewer: f.cfg.defaultReviewer,
        reviewMode: f.cfg.reviewMode,
        maxFixRounds: f.cfg.maxFixRounds,
        routing: f.cfg.routing,
        testCommand: f.cfg.testCommand ?? null,
      },
      kinds: TASK_KINDS,
      presets: readGuiConfig().teamPresets ?? {},
    };
  },
  'team:presets:save': (p: { name: string; setup: unknown }) => {
    const c = readGuiConfig();
    c.teamPresets = { ...(c.teamPresets ?? {}), [p.name]: p.setup };
    writeGuiConfig(c);
    return true;
  },
  'team:presets:delete': (p: { name: string }) => {
    const c = readGuiConfig();
    if (c.teamPresets) delete c.teamPresets[p.name];
    writeGuiConfig(c);
    return true;
  },
  /** Save a setup as this project's defaults (agent model/effort keep going to the layer that defines them). */
  'team:save-default': (p: { repo: string; overrides: RawConfig }) => {
    const saved = loadDraft(p.repo);
    let draft = saved;
    for (const [path, value] of flattenOverrides(p.overrides)) draft = setSetting(draft, path, value);
    const wrote = saveSettings(p.repo, saved, draft);
    foundry(p.repo).reloadConfig();
    return wrote;
  },

  'config:summary': (p: { repo: string }) => {
    const f = foundry(p.repo);
    return {
      defaultAgent: f.cfg.defaultAgent,
      defaultReviewer: f.cfg.defaultReviewer,
      planner: f.cfg.planner,
      reviewMode: f.cfg.reviewMode,
      testCommand: f.cfg.testCommand ?? null,
      routing: f.cfg.routing,
    };
  },

  spend: (p: { repo: string }) => {
    const f = foundry(p.repo);
    const s = spendSummary(f.store.list(), f.store.listPlans(), f.store.listLeadRuns());
    // Tokens per agent today: the honest measure for plan-billed agents, which report $0 or notional cost.
    const today = new Date().toDateString();
    const tokens: Record<string, { input: number; cached: number; output: number; runs: number }> = {};
    const runs = [...f.store.list().flatMap((t) => t.runs), ...f.store.listPlans().flatMap((pl) => (pl.plannerRun ? [pl.plannerRun] : [])), ...f.store.listLeadRuns()];
    for (const r of runs) {
      if (r.agent === 'shell' || new Date(r.startedAt).toDateString() !== today) continue;
      const t = (tokens[r.agent] ??= { input: 0, cached: 0, output: 0, runs: 0 });
      t.input += r.inputTokens ?? 0;
      t.cached += r.cachedInputTokens ?? 0;
      t.output += r.outputTokens ?? 0;
      t.runs++;
    }
    const weekStart = new Date(); weekStart.setHours(0, 0, 0, 0); weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
    const weekTokens: typeof tokens = {};
    for (const r of runs) {
      if (r.agent === 'shell' || Date.parse(r.startedAt) < weekStart.getTime()) continue;
      const t = weekTokens[r.agent] ??= { input: 0, cached: 0, output: 0, runs: 0 };
      t.input += r.inputTokens ?? 0; t.cached += r.cachedInputTokens ?? 0; t.output += r.outputTokens ?? 0; t.runs++;
    }
    const agents = [...new Set([...Object.keys(s.allTime), ...f.agentNames(), ...Object.keys(tokens), ...Object.keys(weekTokens)])]
      .filter((a) => a !== 'shell')
      .map((a) => ({
        agent: a,
        today: s.today[a] ?? 0,
        allTime: s.allTime[a] ?? 0,
        cap: dailyCap(f.cfg, a) ?? null,
        tokens: tokens[a] ?? { input: 0, cached: 0, output: 0, runs: 0 },
        weekTokens: weekTokens[a] ?? { input: 0, cached: 0, output: 0, runs: 0 },
        availability: f.agentStatus(a),
        lastRateLimits: [...runs].filter((r) => r.agent === a && r.rateLimits).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]?.rateLimits ?? null,
        quota: 'Remaining plan quota is not reported. Token totals are usage trends, not remaining capacity.',
        pricing: pricingOf(f.cfg.agents[a]) ?? null,
        pricingSource: !f.cfg.agents[a]?.pricing && pricingOf(f.cfg.agents[a]) ? DEEPSEEK_PRICING_SOURCE : null,
        billing: f.cfg.agents[a] ? billingOf(f.cfg.agents[a]) : null,
        priced: Boolean(pricingOf(f.cfg.agents[a])),
      }));
    const top = f.store
      .list()
      .map((t) => ({ id: t.id, title: t.title, usd: taskSpend(t) }))
      .filter((x) => x.usd > 0)
      .sort((a, b) => b.usd - a.usd)
      .slice(0, 8);
    return { todayTotal: s.todayTotal, agents, top, budget: f.cfg.budget };
  },

  'usage:quota': async (p: { repo: string; agent: string }) => {
    const a = foundry(p.repo).cfg.agents[p.agent];
    if (!a || a.kind !== 'antigravity') return { reported: false, text: 'This CLI does not expose a supported quota command here.' };
    const command = resolveCommand(a.command ?? 'agy');
    if (!command) throw new Error('Cannot find agy.');
    const env = agentEnv(a); let output = '';
    const result = await runProc(command, { cwd: p.repo, args: ['usage', '--json'], env: env.env, unsetEnv: env.unset, timeoutMs: 15000, onStdoutLine: (line) => { if (output.length < 50000) output += line + '\n'; } });
    if (result.code !== 0) return { reported: false, text: result.timedOut ? 'Quota request timed out.' : 'Quota unavailable. Check the CLI sign-in.' };
    try { return { reported: true, at: new Date().toISOString(), data: JSON.parse(output) }; }
    catch { return { reported: false, text: 'The CLI did not return valid quota JSON.' }; }
  },

  'memory:get': (p: { repo: string }) => foundry(p.repo).memory(),
  'memory:add': (p: { repo: string; text: string }) => foundry(p.repo).addMemory(p.text),
  'memory:sync': (p: { repo: string }) => foundry(p.repo).syncMemory(),

  'plans:list': (p: { repo: string }) => {
    const f = foundry(p.repo);
    return f.store
      .listPlans()
      .reverse()
      .map((plan) => ({ ...plan, steps: plan.steps.map((s) => ({ ...s, state: f.stepState(plan, s) })) }));
  },

  'plans:create': (p: { repo: string; request: string; planner?: string; run?: boolean; overrides?: RawConfig }) => {
    const f = foundryWith(p.repo, p.overrides);
    background(p.repo, `plan-${Date.now()}`, 'Planning', async () => {
      const plan = await f.plan(p.request, { planner: p.planner || undefined });
      if (p.run && plan.status === 'draft') return f.runPlan(plan.id);
      return plan;
    }, (plan) => `Plan ${plan.id}: ${plan.status} (${plan.steps.length} steps)`);
    return true;
  },

  'plans:run': (p: { repo: string; id: number }) => {
    const f = foundry(p.repo);
    background(p.repo, `plan-run-${p.id}`, `Plan ${p.id}`, () => f.runPlan(p.id), (plan) => `Plan ${plan.id}: ${plan.status}`);
    return true;
  },

  'settings:load': (p: { repo: string }) => {
    const draft = loadDraft(p.repo);
    return { saved: draft, draft, view: evaluateSettings(draft) };
  },
  'settings:set': (p: { draft: SettingsDraft; path: string[]; value: unknown }) => {
    const draft = setSetting(p.draft, p.path, p.value);
    return { draft, view: evaluateSettings(draft) };
  },
  'settings:reset': (p: { draft: SettingsDraft; path: string[] }) => {
    const draft = resetSetting(p.draft, p.path);
    return { draft, view: evaluateSettings(draft) };
  },
  'settings:preset': (p: { draft: SettingsDraft; name: string }) => {
    const draft = applyPreset(p.draft, p.name);
    return { draft, view: evaluateSettings(draft) };
  },
  'settings:save': async (p: { repo: string; saved: SettingsDraft; draft: SettingsDraft; force?: boolean }) => {
    const f = foundry(p.repo);
    if (!p.force) {
      const problems = await validateSettings(f, p.saved, p.draft);
      if (problems.length) return { problems };
    }
    const wrote = saveSettings(p.repo, p.saved, p.draft);
    f.reloadConfig();
    return { wrote };
  },

  'lead:get': (p: { repo: string }) => {
    const l = leads.get(p.repo), saved = readLeadArchive(p.repo);
    return { running: Boolean(l?.running), busy: Boolean(l?.busy), agent: l?.agent ?? saved?.agent ?? null, model: l?.model ?? saved?.model ?? null, effort: l?.effort ?? saved?.effort ?? null, items: l?.items ?? saved?.items ?? [] };
  },
  'lead:start': (p: { repo: string; agent?: string; model?: string; effort?: string; overrides?: RawConfig }) => {
    const previous = leads.get(p.repo), saved = readLeadArchive(p.repo);
    const agent = p.agent ?? saved?.agent ?? p.overrides?.planner ?? foundry(p.repo).cfg.planner;
    const requestedModel = p.model === 'opus' ? 'claude-opus-5-5' : p.model === 'fable' ? 'claude-fable-5-2' : p.model === 'sonnet' ? 'claude-sonnet-5-5' : p.model;
    if (previous?.running && previous.agent === agent && (!requestedModel || previous.model === requestedModel) && (!p.effort || previous.effort === p.effort)) return true;
    if (previous?.busy) throw new Error('Stop the current turn before changing agents.');
    const opts = { agent, model: requestedModel, effort: p.effort, overrides: p.overrides ?? previous?.overrides ?? saved?.overrides,
      sessionKey: previous?.sessionKey ?? saved?.sessionKey, history: [...(previous?.items ?? saved?.items ?? [])],
      resumeId: (previous?.agent ?? saved?.agent) === agent ? previous?.resumeId ?? saved?.resumeId : undefined };
    const next = foundry(p.repo).cfg.agents[agent]?.kind === 'claude-code' ? new LeadSession(p.repo, opts) : new AdapterLeadSession(p.repo, opts);
    previous?.stop(); leads.set(p.repo, next); saveLeadArchive(p.repo, next);
    return { items: next.items };
  },
  'lead:reset': (p: { repo: string }) => {
    leads.get(p.repo)?.stop(); leads.delete(p.repo);
    writeFileSync(join(foundry(p.repo).store.dir, 'lead-chat.json'), 'null');
    return true;
  },
  'lead:send': (p: { repo: string; text: string }) => {
    const l = leads.get(p.repo);
    if (!l?.running) throw new Error('Start the lead first.');
    // "keep deepseek off" in a lead message turns it off for the lead's session, like unticking it.
    const key = l.sessionKey ?? readLeadArchive(p.repo)?.sessionKey;
    if (key) {
      const f = foundry(p.repo);
      const off = agentsToAvoid(p.text, f.agentNames());
      for (const a of off) f.store.chooseSessionAgent(key, a, false);
      if (off.length) notify(p.repo, 'info', `${off.join(', ')} turned off for this lead session, as your message asked.`);
    }
    l.sendMessage(p.text);
    return true;
  },
  'lead:btw': async (p: { repo: string; question: string; agent?: string }) => {
    const f = foundry(p.repo);
    const who = p.agent || f.pickReviewer(f.cfg.planner);
    const status = f.agentStatus(who);
    if (!status.usable) throw new Error(`${who} is not available: ${status.reason}`);
    const l = leads.get(p.repo);
    const recent = (l?.items ?? [])
      .slice(-30)
      .map((it: any) => (it.role === 'user' ? `[you] ${it.text}` : it.role === 'assistant' ? `[lead] ${it.text}` : it.role === 'tool' ? `[tool] ${it.name} ${it.detail}` : ''))
      .filter(Boolean)
      .join('\n')
      .slice(-6000);
    const prompt = [
      `You are ${who}, answering a quick side question ("by the way") about a lead engineer's session in this repository.`,
      'Do not modify files and do not start agents or Foundry. Answer briefly; read files if needed.',
      recent ? `\n## Recent lead conversation\n${recent}` : '',
      `\n## Question\n${p.question}`,
    ].join('\n');
    const dir = join(f.store.dir, 'btw');
    mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    const config = f.cfg.agents[who];
    const res = await adapterFor(config.kind).run({
      name: who,
      config: { ...config, timeoutMinutes: 10 },
      mode: 'review',
      prompt,
      cwd: f.repo,
      logFile: join(dir, `${stamp}-${who}.jsonl`),
      lastMessageFile: join(dir, `${stamp}-${who}.last.md`),
      onEvent: () => {},
    });
    return { agent: who, answer: res.ok ? res.summary.trim() || '(no answer)' : `Could not answer: ${res.error ?? 'unknown error'}` };
  },

  'lead:interrupt': (p: { repo: string }) => { leads.get(p.repo)?.interrupt(); return true; },
  'lead:stop': (p: { repo: string }) => {
    leads.get(p.repo)?.stop();
    return true;
  },
};

ipcMain.handle('foundry:api', async (_e, name: string, payload: unknown) => {
  const h = api[name];
  if (!h) return { ok: false, error: `Unknown call ${name}` };
  try {
    return { ok: true, data: await h(payload) };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
});

// ---------- window ----------

function createWindow(): void {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 600,
    title: 'Agent Foundry',
    backgroundColor: '#15161a',
    autoHideMenuBar: true,
    icon: existsSync(join(__dirname, '..', 'build', 'icon.png')) ? join(__dirname, '..', 'build', 'icon.png') : undefined,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(join(__dirname, 'index.html'));
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) win?.webContents.toggleDevTools();
  });
  // A file dropped outside the message box must not replace the app with that file.
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('http://localhost') && url !== win?.webContents.getURL()) e.preventDefault();
  });
  win.webContents.on('found-in-page', (_e, r) => send('foundry:find', { active: r.activeMatchOrdinal, matches: r.matches }));
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  // Test hook: FOUNDRY_GUI_SNAPSHOT=<png> renders, optionally runs FOUNDRY_GUI_SCRIPT in the page, saves a screenshot and quits.
  const snapshot = process.env.FOUNDRY_GUI_SNAPSHOT;
  if (snapshot) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, Number(process.env.FOUNDRY_GUI_WAIT ?? 2500)));
      if (process.env.FOUNDRY_GUI_SCRIPT) {
        let result: unknown;
        try {
          result = await win!.webContents.executeJavaScript(process.env.FOUNDRY_GUI_SCRIPT);
        } catch (e: any) {
          result = { scriptError: String(e?.message ?? e) };
        }
        if (process.env.FOUNDRY_GUI_EVAL_OUT) writeFileSync(process.env.FOUNDRY_GUI_EVAL_OUT, JSON.stringify(result ?? null, null, 2));
        await new Promise((r) => setTimeout(r, Number(process.env.FOUNDRY_GUI_WAIT2 ?? 2000)));
      }
      const img = await win!.webContents.capturePage();
      writeFileSync(snapshot, img.toPNG());
      app.exit(0);
    });
  }
}

app.whenReady().then(() => {
  if (!firstInstance) return; // another copy is running and was focused instead
  Menu.setApplicationMenu(null);
  // Windows shows notifications only for apps with an AppUserModelID.
  if (process.platform === 'win32') app.setAppUserModelId('dev.foundry.agent');
  const preset = process.env.FOUNDRY_GUI_PROJECT;
  if (preset) {
    const c = readGuiConfig();
    if (!c.projects.includes(preset)) {
      c.projects.unshift(preset);
      writeGuiConfig(c);
    }
  }
  createWindow();
});

let quitting = false;
app.on('before-quit', (e) => {
  if (quitting) return;
  const running = ops.size + activeProcessCount() + [...leads.values()].filter((l) => l.busy).length;
  if (running && !process.env.FOUNDRY_GUI_SNAPSHOT) {
    const choice = dialog.showMessageBoxSync(win!, {
      type: 'warning',
      buttons: ['Stop agents and quit', 'Cancel'],
      defaultId: 1,
      message: `${ops.size || activeProcessCount()} agent operation(s) are still running.`,
      detail: 'Quitting stops them. Their tasks will be marked failed and can be re-run.',
    });
    if (choice !== 0) {
      e.preventDefault();
      return;
    }
  }
  quitting = true;
  api['ops:stop-all']({});
  for (const l of leads.values()) l.stop();
  killAllProcesses();
});

app.on('window-all-closed', () => app.quit());
