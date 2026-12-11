import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { adapterFor } from './agents/index.ts';
import { agentEnv, applyOverrides, expandHome, getAgent, isInitialized, loadConfig, standaloneConfig, writeInitFiles } from './config.ts';
import { inheritedSessionVars } from './agents/claude.ts';
import { buildLeadLaunch, leadPrompt } from './lead.ts';
import { spawn } from 'node:child_process';
import { Foundry, type FeedEvent } from './foundry.ts';
import { spendSummary, dailyCap, taskSpend } from './budget.ts';
import * as g from './git.ts';
import { resolveCommand } from './proc.ts';
import type { Plan, Task } from './store.ts';
import { agentTag, c, fail, heading, info, ok, oneLine, statusColor, warn } from './ui.ts';

const VERSION = '0.4.1';

const HELP = `${c.bold('Agent Foundry')} ${VERSION} — one task board for Claude, Codex, DeepSeek and friends.

${c.bold('Usage')}  foundry <command> [options]

${c.bold('Setup')}
  init                         Create .foundry/ (config, shared memory) in this repo
  agents [--ping]              Show configured agents and whether they're usable (ping shows the model that answered)
  login <agent>                Sign an agent's separate CLI profile in (e.g. real Claude next to a DeepSeek shell)

${c.bold('Work')}
  run <prompt>   [-a agent] [--review cross|self|none]
                               New task in its own worktree; agent implements it.
                               self = the writer checks its own diff in the same turn (no extra run)
  auto <prompt>  [-a agent] [-r reviewer] [--rounds n]
                               Implement → test → cross-review → fix, then stop for approval
  review <id>    [-r agent]    Another agent reviews the diff (read-only)
  fix <id>       [-a agent] [-m "extra"]
                               Address review feedback / failing tests in the same worktree
  stop <id>                    Stop the process tree and further steps; keep partial work
  note <id> "message"          Queue instructions for the writer after its current step
  test <id>                    Run the configured test command in the worktree
  btw <id> "<question>" [-a agent]
                               Side question about a task, answered read-only without interrupting it
  sync <id>      [-a agent]    Merge your branch into the task (agent resolves conflicts), re-test, re-review

${c.bold('Lead (an agent that delegates for you)')}
  lead [prompt] [-a agent] [--model opus|fable|<id>] [--effort low|medium|high] [--print]
                               Start the selected agent as lead engineer with Foundry's tools:
                               it delegates to workers, waits, reads diffs, asks for fixes. You approve merges.
  mcp                          Run Foundry as an MCP server (stdio) for any MCP client

${c.bold('Plans')}
  plan <request> [-p planner] [-a agent] [--run]
                               Planner splits a big request into routed tasks (draft)
  plan list | plan show <id>   Plans and their step status
  plan run <id> [--only 1,3]   Run steps (parallel where possible, stacked when dependent)

${c.bold('Dashboard')}
  dash                         Full-screen terminal dashboard: board, live agent output, diffs, keys

${c.bold('Inspect')}
  list | ls      [--all]       Tasks and their gate status
  show <id>                    Task details, run history, summaries, review
  diff <id>      [--stat]      Changes vs. the task's base commit

${c.bold('Decide')}
  approve <id>   [--force]     Merge into the current branch (gates: tests + review)
  reject <id>                  Delete the worktree and branch

${c.bold('Memory')}
  memory                       Print shared memory (given to every agent)
  memory add "<fact>"          Append a fact
  memory sync                  Write memory into AGENTS.md / CLAUDE.md

${c.bold('Budget')}
  spend                        Spend today and all-time, per agent, against caps

Prompts: pass text, "-" to read stdin, or -f <file>.
`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    return;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(VERSION);
    return;
  }

  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options: {
      agent: { type: 'string', short: 'a' },
      reviewer: { type: 'string', short: 'r' },
      title: { type: 'string', short: 't' },
      file: { type: 'string', short: 'f' },
      message: { type: 'string', short: 'm' },
      rounds: { type: 'string' },
      force: { type: 'boolean' },
      stat: { type: 'boolean' },
      all: { type: 'boolean' },
      ping: { type: 'boolean' },
      test: { type: 'string' },
      planner: { type: 'string', short: 'p' },
      run: { type: 'boolean' },
      only: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      print: { type: 'boolean' },
      review: { type: 'string' },
    },
  });

  switch (cmd) {
    case 'init':
      return cmdInit(values.test);
    case 'agents':
      return cmdAgents(Boolean(values.ping));
    case 'login':
      return cmdLogin(positionals[0]);
    case 'mcp': {
      const { runMcpServer } = await import('./mcp.ts');
      return runMcpServer(process.cwd());
    }
    case 'lead':
      return cmdLead(readOptionalPrompt(positionals, values.file), values);
  }

  if (cmd === 'dash' || cmd === 'dashboard') {
    const { runDashboard } = await import('./dash/index.ts');
    return runDashboard(process.cwd());
  }

  const f = new Foundry(process.cwd(), {
    onEvent: (id, e) => printEvent(e, planTagged ? `#${id}` : undefined),
    onPlanEvent: (_id, e) => printEvent(e),
  });
  // Plan runs interleave several tasks, so prefix feed lines with the task id.
  const planTagged = cmd === 'plan';
  if (cmd === 'list' || cmd === 'ls' || cmd === 'show') f.reconcile();
  const id = () => {
    const n = Number(positionals[0]);
    if (!Number.isInteger(n)) throw new Error(`Expected a task id, e.g. \`foundry ${cmd} 3\``);
    return n;
  };

  if (['review', 'fix', 'sync', 'test', 'note'].includes(cmd)) {
    f.sessionOverrides = f.store.get(id()).sessionOverrides;
    f.cfg = applyOverrides(f.cfg, f.sessionOverrides);
  }

  switch (cmd) {
    case 'run': {
      const prompt = readPrompt(positionals, values.file);
      warnIfDirty(f.repo);
      const t = await f.run(prompt, { agent: values.agent, title: values.title, reviewMode: reviewModeArg(values.review) });
      printOutcome(f, t);
      return;
    }
    case 'auto': {
      const prompt = readPrompt(positionals, values.file);
      warnIfDirty(f.repo);
      const t = await f.auto(prompt, {
        agent: values.agent,
        reviewer: values.reviewer,
        rounds: values.rounds ? Number(values.rounds) : undefined,
        title: values.title,
        reviewMode: reviewModeArg(values.review),
      });
      printOutcome(f, t);
      return;
    }
    case 'review': {
      if (f.store.get(id()).workflowPid) throw new Error('This task is already working. Send a note or stop it first.');
      f.clearStop(id());
      const t = await f.review(id(), { agent: values.reviewer ?? values.agent });
      await f.deliverNotes(id());
      printReview(t);
      printNext(f, t);
      return;
    }
    case 'fix': {
      if (f.store.get(id()).workflowPid) throw new Error('This task is already working. Send a note or stop it first.');
      f.clearStop(id());
      const t = await f.fix(id(), { agent: values.agent, message: values.message });
      printOutcome(f, t);
      return;
    }
    case 'sync': {
      if (f.store.get(id()).workflowPid) throw new Error('This task is already working. Send a note or stop it first.');
      f.clearStop(id());
      const t = await f.sync(id(), { agent: values.agent, reviewer: values.reviewer });
      await f.deliverNotes(id());
      printOutcome(f, t);
      return;
    }
    case 'test': {
      if (f.store.get(id()).workflowPid) throw new Error('This task is already working. Send a note or stop it first.');
      f.clearStop(id());
      const t = await f.test(id());
      await f.deliverNotes(id());
      t.tests?.passed ? ok('Tests passed') : fail(`Tests failed (exit ${t.tests?.exitCode}). Log: ${t.tests?.logFile}`);
      printNext(f, t);
      return;
    }
    case 'stop':
      f.stop(id());
      ok(`Stop requested for #${id()}. Partial work is kept.`);
      return;
    case 'note': {
      const text = positionals.slice(1).join(' ').trim();
      if (!text) throw new Error('Usage: foundry note <id> "message"');
      f.addNote(id(), text);
      await f.deliverNotes(id());
      return;
    }
    case 'list':
    case 'ls':
      return cmdList(f, Boolean(values.all));
    case 'show':
      return cmdShow(f, id());
    case 'diff':
      console.log(f.diff(id(), Boolean(values.stat)) || c.dim('(no changes)'));
      return;
    case 'approve': {
      const { task, output } = f.approve(id(), { force: Boolean(values.force) });
      if (output) console.log(c.dim(output));
      ok(`Merged #${task.id} into ${g.currentBranch(f.repo)}. Keep replying in this session; its worktree is retained.`);
      return;
    }
    case 'reject': {
      const t = f.reject(id());
      ok(`Rejected #${t.id}; worktree and branch deleted.`);
      return;
    }
    case 'memory': {
      if (positionals[0] === 'add') {
        const text = positionals.slice(1).join(' ');
        if (!text) throw new Error('Usage: foundry memory add "<fact>"');
        const synced = f.addMemory(text);
        ok(`Added to .foundry/memory.md${synced.length ? ` (synced to ${synced.join(', ')})` : ''}`);
      } else if (positionals[0] === 'sync') {
        const written = f.syncMemory();
        if (written.length) ok(`Updated ${written.join(', ')}. Commit them so agents see the memory outside Foundry too.`);
        else info('Already up to date.');
      } else {
        console.log(f.memory());
      }
      return;
    }
    case 'btw': {
      console.log(await f.btw(id(), positionals.slice(1).join(' '), values.agent));
      return;
    }
    case 'plan':
      return cmdPlan(f, positionals, values);
    case 'spend':
      return cmdSpend(f);
    default:
      throw new Error(`Unknown command "${cmd}". Run \`foundry help\`.`);
  }
}

// ---------- commands ----------

async function cmdInit(testFlag?: string): Promise<void> {
  const repo = g.repoRoot(process.cwd());
  let testCommand = testFlag;
  if (!testCommand && existsSync(join(repo, 'package.json'))) {
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) testCommand = 'npm test';
  }
  const created = writeInitFiles(repo, testCommand);
  if (!created.length) info('Already initialized.');
  for (const p of created) ok(`created ${p}`);
  if (created.length) {
    info(testCommand ? `Test command: ${testCommand}` : 'No test command detected; set "testCommand" in .foundry/config.json to enable the test gate.');
    info('Commit .foundry/config.json and .foundry/memory.md so every worktree (and agent) sees them.');
  }
  await cmdAgents(false);
}

async function cmdAgents(ping: boolean): Promise<void> {
  const repo = g.repoRoot(process.cwd());
  if (!isInitialized(repo)) throw new Error('Run `foundry init` first.');
  const f = new Foundry(repo);
  const cfg = f.cfg;
  mkdirSync(join(repo, '.foundry', 'state'), { recursive: true });
  heading('Agents');
  for (const [name, a] of Object.entries(cfg.agents)) {
    const adapter = adapterFor(a.kind);
    const status = f.agentStatus(name);
    const roles = [
      name === cfg.defaultAgent && 'default writer',
      name === cfg.defaultReviewer && 'default reviewer',
      name === cfg.planner && 'planner',
    ].filter(Boolean).join(', ');
    const state = status.usable ? c.green('ready') : status.reason?.startsWith('missing') ? c.red(status.reason) : c.yellow(status.reason ?? 'unavailable');
    console.log(`  ${agentTag(name).padEnd(20)} ${state}  ${c.dim(`${a.kind}${a.model ? ' · ' + a.model : ''}${roles ? ' · ' + roles : ''}`)}`);
    if (a.description) console.log(`  ${''.padEnd(11)}${c.dim(a.description)}`);
    if (a.envFile) console.log(`  ${''.padEnd(11)}${c.dim(`env from ${a.envFile}`)}`);
    if (a.profileDir) console.log(`  ${''.padEnd(11)}${c.dim(`profile ${a.profileDir}`)}`);
    if (ping && status.usable) {
      let model = '';
      const res = await adapter
        .run({
          name,
          config: { ...a, timeoutMinutes: 3 },
          mode: 'review',
          prompt: 'Reply with exactly: FOUNDRY_OK',
          cwd: repo,
          logFile: join(repo, '.foundry', 'state', `ping-${name}.jsonl`),
          lastMessageFile: join(repo, '.foundry', 'state', `ping-${name}.last.md`),
          onEvent: (e) => {
            const m = e.kind === 'info' ? /model (\S+)/.exec(e.text) : null;
            if (m) model = m[1];
          },
        })
        .catch((e: Error) => ({ ok: false, summary: '', error: e.message, durationMs: 0 }));
      const passed = res.ok && /FOUNDRY_OK/.test(res.summary);
      console.log(
        `  ${''.padEnd(11)}ping: ${passed ? c.green(`ok (${(res.durationMs / 1000).toFixed(1)}s${model ? `, answered by ${model}` : ''})`) : c.red(oneLine(res.error || res.summary || 'no reply', 200))}`,
      );
    }
  }
  console.log();
}

/** Open the agent's CLI with its profile/env so the user can sign in once. */
async function cmdLogin(name: string | undefined): Promise<void> {
  if (!name) throw new Error('Usage: foundry login <agent>   (e.g. foundry login claude)');
  // Works anywhere: use the repo's config when there is one, else the built-in defaults.
  const repo = g.tryGit(process.cwd(), ['rev-parse', '--show-toplevel']);
  const a = getAgent(repo && isInitialized(repo) ? loadConfig(repo) : standaloneConfig(), name);
  const bin = resolveCommand(a.command ?? adapterFor(a.kind).defaultCommand);
  if (!bin) throw new Error(`Cannot find the ${a.kind} CLI on PATH.`);
  if (!a.profileDir) {
    info(`"${name}" uses the CLI's normal sign-in; no separate profile is configured. Opening it anyway.`);
  } else {
    const dir = expandHome(a.profileDir);
    mkdirSync(dir, { recursive: true });
    info(`Profile: ${dir}`);
  }
  const { env, unset } = agentEnv(a);
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of [...unset, ...(a.kind === 'claude-code' ? inheritedSessionVars() : [])]) delete childEnv[k];
  Object.assign(childEnv, env);
  const args = a.kind === 'codex' ? ['login'] : [];
  if (a.kind === 'claude-code') info('Claude Code will open. Type /login, finish signing in, then /exit.');
  await new Promise<void>((resolve, reject) => {
    const child = bin.shell
      ? spawn([`"${bin.path}"`, ...args].join(' '), { stdio: 'inherit', env: childEnv, shell: true })
      : spawn(bin.path, args, { stdio: 'inherit', env: childEnv });
    child.on('error', reject);
    child.on('close', () => resolve());
  });
  ok(`Done. Check it with: foundry agents --ping`);
}

/** The command that starts this Foundry (source via node, or the compiled exe). */
function selfCommand(): { command: string; args: string[] } {
  const script = fileURLToPath(new URL('./cli.ts', import.meta.url));
  return existsSync(script) ? { command: process.execPath, args: [script] } : { command: process.execPath, args: [] };
}

/** Start Claude Code as the lead, wired to Foundry's MCP server. */
async function cmdLead(prompt: string | undefined, values: Record<string, any>): Promise<void> {
  const f = new Foundry(process.cwd());
  const self = selfCommand();
  if (values.print && !prompt) throw new Error('--print needs a prompt.');
  const launch = buildLeadLaunch(f, {
    agent: values.agent,
    model: values.model,
    effort: values.effort,
    mcp: { command: self.command, args: [...self.args, 'mcp'] },
    headless: Boolean(values.print),
  });
  const args = [...launch.args];
  if (launch.lead.kind === 'antigravity' && prompt) args.push(`${values.print ? '-p' : '-i'}=${leadPrompt(f, launch.leadName)}\n\nUser message:\n${prompt}`);
  else if (prompt) args.push(prompt);
  info(
    `Lead: ${launch.leadName} (${launch.lead.model ?? 'default model'}${launch.lead.effort ? `, effort ${launch.lead.effort}` : ''}) with Foundry tools. Workers: ${f
      .agentNames()
      .filter((n) => f.agentStatus(n).usable)
      .join(', ')}.`,
  );
  await new Promise<void>((resolve, reject) => {
    const child = spawn(launch.bin.path, args, { stdio: 'inherit', env: launch.env, cwd: launch.cwd });
    child.on('error', reject);
    child.on('close', () => resolve());
  });
}

function reviewModeArg(v: unknown): 'cross' | 'self' | 'none' | undefined {
  if (v === undefined) return undefined;
  if (v === 'cross' || v === 'self' || v === 'none') return v;
  throw new Error('--review must be cross, self or none');
}

function readOptionalPrompt(positionals: string[], file?: string): string | undefined {
  if (!file && !positionals.length) return undefined;
  return readPrompt(positionals, file);
}

function cmdList(f: Foundry, all: boolean): void {
  const tasks = f.store.list().filter((t) => all || (t.status !== 'merged' && t.status !== 'rejected'));
  if (!tasks.length) {
    info(all ? 'No tasks yet.' : 'No open tasks. (`foundry list --all` to include merged/rejected)');
    return;
  }
  for (const t of tasks) {
    const tests = t.tests ? (t.tests.passed ? c.green('tests✓') : c.red('tests✗')) : c.dim('tests·');
    const label = t.review?.kind === 'self' ? 'self' : 'review';
    const rev = t.review
      ? t.review.verdict === 'approve'
        ? c.green(`${label}✓ ${t.review.agent}`)
        : c.red(`${label}✗ ${t.review.agent}`)
      : c.dim(f.reviewModeOf(t) === 'none' ? 'no-review' : 'review·');
    const tags = [t.planId && c.dim(`plan ${t.planId}.${t.planStep}`), t.dependsOn?.length && c.dim(`on #${t.dependsOn.join(',#')}`)].filter(Boolean).join(' ');
    console.log(`${c.bold('#' + t.id).padEnd(14)} ${statusColor(t.status).padEnd(18)} ${agentTag(t.agent).padEnd(20)} ${tests}  ${rev}  ${t.title}${tags ? '  ' + tags : ''}`);
  }
}

function cmdShow(f: Foundry, id: number): void {
  const t = f.store.get(id);
  heading(`#${t.id} ${t.title}`);
  console.log(`  status   ${statusColor(t.status)}`);
  console.log(`  agent    ${agentTag(t.agent)}`);
  console.log(`  branch   ${t.branch}  ${c.dim(`(from ${t.baseBranch} @ ${t.baseSha.slice(0, 8)})`)}`);
  console.log(`  worktree ${t.worktree}`);
  if (t.planId) console.log(`  plan     #${t.planId} step ${t.planStep}`);
  if (t.dependsOn?.length) {
    const open = f.unmergedDeps(t);
    console.log(`  stacked  on #${t.dependsOn.join(', #')}${open.length ? c.yellow(` (merge #${open.map((d) => d.id).join(', #')} first)`) : ''}`);
  }
  let cost = 0;
  heading('Runs');
  for (const r of t.runs) {
    cost += r.costUsd ?? 0;
    const mark = r.ok === undefined ? c.yellow('…') : r.ok ? c.green('✔') : c.red('✖');
    const dur = r.endedAt ? `${((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000).toFixed(0)}s` : 'running';
    const usage = [r.costUsd !== undefined && `$${r.costUsd.toFixed(3)}`, r.outputTokens && `${r.outputTokens} out tok`].filter(Boolean).join(' · ');
    console.log(`  ${mark} ${r.n}. ${r.kind.padEnd(6)} ${agentTag(r.agent)} ${c.dim(dur)} ${c.dim(usage)}${r.resumed ? c.dim(' · resumed session') : ''}`);
    if (r.error) console.log(`       ${c.red(oneLine(r.error, 200))}`);
    else if (r.summary && r.kind !== 'review') console.log(indent(r.summary, 7));
  }
  if (cost) console.log(c.dim(`  total reported cost: $${cost.toFixed(3)}`));
  if (t.review) printReview(t);
  if (t.status !== 'merged' && t.status !== 'rejected') printNext(f, t);
}

// ---------- output helpers ----------

function printEvent(e: FeedEvent, prefix?: string): void {
  const p = prefix ? c.bold(prefix) + ' ' : '';
  switch (e.kind) {
    case 'step':
      console.log(p + c.dim('›') + ' ' + e.text);
      break;
    case 'output':
      console.log(p + c.dim('  │ ') + e.text);
      break;
    case 'user':
      console.log(p + c.bold('you › ') + e.text);
      break;
    case 'toolout':
    case 'diff':
    case 'todos':
    case 'thinking':
      // Detail the desktop app shows on demand; too noisy for the terminal feed.
      break;
    case 'btw':
      console.log(p + c.bold('btw › ') + e.text);
      break;
    case 'btw-answer':
      console.log(`${p}${agentTag(e.src)} ${c.dim('(btw)')} ${e.text}`);
      break;
    case 'text':
      console.log(`${p}${agentTag(e.src)} ${oneLine(e.text, 400)}`);
      break;
    case 'error':
      console.log(`${p}${agentTag(e.src)} ${c.red(e.text)}`);
      break;
    default:
      console.log(`${p}${agentTag(e.src)} ${c.dim(e.text)}`);
  }
}

// ---------- plans ----------

async function cmdPlan(f: Foundry, positionals: string[], values: Record<string, any>): Promise<void> {
  const sub = positionals[0];
  const idArg = Number(positionals[1]);
  if (sub === 'list' && positionals.length === 1) {
    const plans = f.store.listPlans();
    if (!plans.length) return info('No plans yet. `foundry plan "<big request>"`');
    for (const p of plans) {
      console.log(`${c.bold('plan ' + p.id).padEnd(16)} ${planStatus(p.status).padEnd(18)} ${String(p.steps.length).padStart(2)} steps  ${oneLine(p.summary || p.request, 90)}`);
    }
    return;
  }
  if (sub === 'show' && Number.isInteger(idArg)) return printPlan(f, f.store.getPlan(idArg));
  if (sub === 'run' && Number.isInteger(idArg)) {
    const only = values.only ? String(values.only).split(',').map(Number) : undefined;
    const plan = await f.runPlan(idArg, { only });
    return printPlan(f, plan);
  }
  const request = readPrompt(positionals, values.file);
  const plan = await f.plan(request, { planner: values.planner, agent: values.agent });
  printPlan(f, plan);
  if (plan.status === 'draft' && values.run) {
    heading(`Running plan ${plan.id}`);
    printPlan(f, await f.runPlan(plan.id));
  }
}

function planStatus(s: Plan['status']): string {
  return s === 'done' ? c.green(s) : s === 'failed' || s === 'stopped' ? c.red(s) : s === 'running' || s === 'planning' ? c.yellow(s) : s;
}

function printPlan(f: Foundry, plan: Plan): void {
  heading(`Plan ${plan.id} ${planStatus(plan.status)}  ${c.dim(`planner ${plan.planner}${plan.plannerRun?.costUsd ? ` · $${plan.plannerRun.costUsd.toFixed(3)}` : ''}`)}`);
  if (plan.summary) console.log('  ' + plan.summary);
  for (const s of plan.steps) {
    const st = f.stepState(plan, s);
    const color = st === 'ready' || st === 'done' ? c.green : st === 'failed' || st === 'blocked' ? c.red : st === 'running' ? c.yellow : c.dim;
    const deps = s.dependsOn.length ? c.dim(` after ${s.dependsOn.join(',')}`) : '';
    const task = s.taskId ? c.bold(` #${s.taskId}`) : '';
    console.log(`  ${String(s.n).padStart(2)}. ${color(st.padEnd(8))} ${agentTag(s.agent)} ${c.dim(s.kind)}${deps}${task}  ${s.title}`);
    if (s.routeNote?.includes('fallback') || s.routeNote?.includes('override')) console.log(`      ${c.dim(s.routeNote)}`);
    if (s.error) console.log(`      ${c.red(oneLine(s.error, 200))}`);
  }
  console.log();
  if (plan.status === 'draft') {
    info(`Prompts are in ${c.bold(f.store.planFile(plan.id))}; edit before running if you like.`);
    info(`Run it: ${c.bold(`foundry plan run ${plan.id}`)}`);
  } else if (plan.status === 'done') {
    const order = plan.steps.filter((s) => s.taskId).map((s) => `foundry approve ${s.taskId}`);
    info(`All steps passed review/tests. Approve in order: ${c.bold(order.join('  →  '))}`);
  } else if (plan.status === 'stopped') {
    info(`Some steps need attention (${c.bold('foundry show <id>')}, ${c.bold('foundry fix <id>')}); re-run ${c.bold(`foundry plan run ${plan.id}`)} to continue blocked steps.`);
  }
}

function cmdSpend(f: Foundry): void {
  const s = spendSummary(f.store.list(), f.store.listPlans(), f.store.listLeadRuns());
  heading('Spend');
  const agents = new Set([...Object.keys(s.allTime), ...f.agentNames()]);
  for (const a of agents) {
    const today = s.today[a] ?? 0;
    const cap = dailyCap(f.cfg, a);
    const capText = cap !== undefined ? ` / $${cap.toFixed(2)} cap` : '';
    const over = cap !== undefined && today >= cap;
    console.log(`  ${agentTag(a).padEnd(20)} today ${(over ? c.red : (x: string) => x)(`$${today.toFixed(3)}`)}${c.dim(capText)}   all-time $${(s.allTime[a] ?? 0).toFixed(3)}`);
  }
  console.log(c.dim(`  today total $${s.todayTotal.toFixed(3)}`));
  const b = f.cfg.budget;
  console.log(c.dim(`  caps: per task ${b.perTaskUsd !== undefined ? '$' + b.perTaskUsd : 'none'} · per run ${b.perRunUsd !== undefined ? '$' + b.perRunUsd : 'none'} · daily ${b.dailyUsd ? JSON.stringify(b.dailyUsd) : 'none'}`));
  const top = f.store.list().map((t) => ({ t, usd: taskSpend(t) })).filter((x) => x.usd > 0).sort((a, b2) => b2.usd - a.usd).slice(0, 5);
  if (top.length) {
    heading('Most expensive tasks');
    for (const { t, usd } of top) console.log(`  #${t.id} $${usd.toFixed(3)}  ${t.title}`);
  }
  console.log(c.dim('\n  Costs come from the agent CLI (Claude Code reports USD) or from `pricing` in the agent config.'));
  console.log(c.dim('  Subscription-billed runs (ChatGPT/Claude plans) show notional or zero cost.'));
}

function printReview(t: Task): void {
  if (!t.review) return;
  const v = t.review.verdict;
  const who = t.review.kind === 'self' ? `Self-check by ${t.review.agent} (no independent review)` : `Review by ${t.review.agent}`;
  heading(`${who}: ${v === 'approve' ? c.green('APPROVE') : v === 'changes' ? c.red('CHANGES REQUESTED') : c.yellow('no verdict')}`);
  console.log(indent(t.review.notes.replace(/\n?VERDICT:.*$/i, '').trim(), 2));
}

function printOutcome(f: Foundry, t: Task): void {
  const last = [...t.runs].reverse().find((r) => r.kind === 'write' || r.kind === 'fix');
  console.log();
  if (t.status === 'failed') {
    fail(`#${t.id} failed${last?.error ? ': ' + last.error : ''}`);
  } else {
    ok(`#${t.id} ${t.status}`);
    const stat = f.diff(t.id, true);
    console.log(stat ? c.dim(stat) : c.yellow('  (agent made no changes)'));
  }
  if (t.review) printReview(t);
  printNext(f, t);
}

function printNext(f: Foundry, t: Task): void {
  if (t.status === 'running' || t.status === 'merged' || t.status === 'rejected') return;
  const gate = f.gates(t);
  console.log();
  if (gate.ok) {
    info(`All gates passed. ${c.bold(`foundry approve ${t.id}`)} to merge, or ${c.bold(`foundry diff ${t.id}`)} to look first.`);
  } else {
    info(`Gates: ${gate.problems.join('; ')}`);
    const hints = [];
    if (f.cfg.testCommand && !t.tests) hints.push(`foundry test ${t.id}`);
    if (!t.review) hints.push(`foundry review ${t.id}`);
    if (t.review?.verdict === 'changes' || t.tests?.passed === false) hints.push(`foundry fix ${t.id}`);
    hints.push(`foundry reject ${t.id}`);
    info(`Next: ${hints.map((h) => c.bold(h)).join('  ·  ')}`);
  }
}

function indent(s: string, n: number): string {
  const pad = ' '.repeat(n);
  const lines = s.trim().split(/\r?\n/);
  const clipped = lines.length > 25 ? [...lines.slice(0, 25), c.dim(`… (${lines.length - 25} more lines)`)] : lines;
  return clipped.map((l) => pad + l).join('\n');
}

function readPrompt(positionals: string[], file?: string): string {
  let prompt: string;
  if (file) prompt = readFileSync(file, 'utf8');
  else if (positionals.length === 1 && positionals[0] === '-') prompt = readFileSync(0, 'utf8');
  else prompt = positionals.join(' ');
  if (!prompt.trim()) throw new Error('Give a prompt: foundry run "add a --verbose flag", or -f task.md');
  return prompt.trim();
}

function warnIfDirty(repo: string): void {
  if (g.isDirty(repo)) warn('Your checkout has uncommitted changes. The task starts from HEAD and will not see them.');
}

main().catch((e: Error) => {
  fail(e.message);
  process.exit(1);
});
