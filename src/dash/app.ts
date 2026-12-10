import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
import type { FeedEvent, Foundry } from '../foundry.ts';
import { currentBranch } from '../git.ts';
import { activeProcessCount, killAllProcesses } from '../proc.ts';
import type { Plan, RunRecord, Task } from '../store.ts';
import { spendSummary } from '../budget.ts';
import { FeedTail } from './feed.ts';
import { Settings } from './settings.ts';

const h = React.createElement;
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export interface Bridge {
  onTaskCreated: (t: Task) => void;
}

type InputPurpose = 'run' | 'auto' | 'fix' | 'memory' | 'plan';

interface Line {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
}

type Mode =
  | { kind: 'board' }
  | { kind: 'input'; purpose: InputPurpose; value: string; agent: string; reviewer: string; taskId?: number; reviewMode: 'cross' | 'self' | 'none' }
  | { kind: 'confirm'; message: string; onYes: () => void }
  | { kind: 'view'; title: string; lines: Line[]; scroll: number; onYes?: () => void; yesLabel?: string }
  | { kind: 'settings' };

interface Status {
  text: string;
  tone: 'info' | 'ok' | 'err';
}

// ---------- small helpers ----------

function agentColor(name: string): string {
  switch (name) {
    case 'claude':
      return 'magenta';
    case 'codex':
      return 'cyan';
    case 'deepseek':
      return 'blue';
    case 'gemini':
      return 'green';
    case 'shell':
      return 'gray';
    case 'foundry':
      return 'white';
    default:
      return 'yellow';
  }
}

function flat(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ''}`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function runDur(r: RunRecord): string {
  return dur((r.endedAt ? Date.parse(r.endedAt) : Date.now()) - Date.parse(r.startedAt));
}

/** Hard-wrap text to a width, preferring word boundaries. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  const w = Math.max(10, width);
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/\t/g, '  ');
    if (!line) {
      out.push('');
      continue;
    }
    while (line.length > w) {
      let cut = line.lastIndexOf(' ', w);
      if (cut < w * 0.5) cut = w;
      out.push(line.slice(0, cut));
      line = line.slice(cut).replace(/^ /, '');
    }
    out.push(line);
  }
  return out;
}

const KEYS_HELP: Array<[string, string]> = [
  ['↑ ↓  j k', 'select task'],
  ['n', 'new task: one agent implements it'],
  ['a', 'auto task: implement → test → cross-review → fix, then wait for approval'],
  ['r', 'review the selected task with another agent (read-only)'],
  ['t', 'run the test command in the task worktree'],
  ['f', 'fix: address review notes / failing tests (optionally add instructions)'],
  ['d', 'show the diff'],
  ['u', 'update (sync) the task with your branch; agent resolves conflicts, then re-test + re-review'],
  ['Enter  i', 'details: prompt, run summaries, full review'],
  ['A', 'approve and merge (asks first; offers --force if gates fail)'],
  ['x', 'reject: delete worktree and branch (asks first)'],
  ['p', 'plan: the planner splits a big request into routed tasks; review, then y to run'],
  ['P', 'plans: list plans and their steps; y runs the latest unfinished one'],
  ['s', 'settings: team, agents (presets), models/effort, routing, review mode, budgets, test command'],
  ['m', 'add a line to shared memory'],
  ['v', 'toggle merged/rejected tasks'],
  ['PgUp PgDn  End', 'scroll the live feed / follow the tail'],
  ['In input', 'Tab = writer agent, Shift+Tab = reviewer, Ctrl+R = review mode (cross/self/none), Enter = start, Esc = cancel'],
  ['?', 'this help'],
  ['q  Ctrl+C', 'quit (asks if agents are still running, then stops them)'],
];

// ---------- app ----------

export function App({ foundry: f, bridge }: { foundry: Foundry; bridge: Bridge }) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [tasks, setTasks] = useState<Task[]>(() => f.store.list());
  const [showAll, setShowAll] = useState(false);
  const [selId, setSelId] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: 'board' });
  const [status, setStatus] = useState<Status>({ text: 'Press ? for keys. n = new task, a = auto task.', tone: 'info' });
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [tick, setTick] = useState(0);
  const [feedScroll, setFeedScroll] = useState(0);
  const feed = useRef(new FeedTail());
  const [, setFeedVersion] = useState(0);

  const refresh = useCallback(() => {
    try {
      setTasks(f.store.list());
    } catch {
      /* transient read error; next poll will catch up */
    }
  }, [f]);

  bridge.onTaskCreated = (t) => {
    setSelId(t.id);
    setFeedScroll(0);
    refresh();
  };

  const agents = useMemo(() => f.agentNames().map((n) => f.agentStatus(n)), [f]);
  const usableAgents = agents.filter((a) => a.usable).map((a) => a.name);
  const branch = useMemo(() => currentBranch(f.repo), [f, tasks]);

  // Poll the task store (other terminals may be running tasks too).
  useEffect(() => {
    let n = 0;
    const iv = setInterval(() => {
      if (++n % 10 === 0) {
        try {
          f.reconcile();
        } catch {
          /* ignore */
        }
      }
      refresh();
    }, 1000);
    return () => clearInterval(iv);
  }, [f, refresh]);

  const visible = useMemo(
    () => tasks.filter((t) => showAll || (t.status !== 'merged' && t.status !== 'rejected')).sort((a, b) => b.id - a.id),
    [tasks, showAll],
  );
  const selIndex = Math.max(0, visible.findIndex((t) => t.id === selId));
  const sel: Task | undefined = visible[selIndex];

  // Tail the selected task's live feed.
  useEffect(() => {
    if (!sel) return;
    const file = f.store.eventsFile(sel.id);
    const check = () => {
      try {
        if (feed.current.poll(file)) setFeedVersion((v) => v + 1);
      } catch {
        /* ignore */
      }
    };
    check();
    const iv = setInterval(check, 300);
    return () => clearInterval(iv);
  }, [f, sel?.id]);

  const anyBusy = Object.keys(busy).length > 0 || tasks.some((t) => f.busyRun(t));
  useEffect(() => {
    if (!anyBusy) return;
    const iv = setInterval(() => setTick((x) => x + 1), 120);
    return () => clearInterval(iv);
  }, [anyBusy]);
  const spin = SPIN[tick % SPIN.length];

  // ---------- actions ----------

  const op = (key: string, label: string, fn: () => Promise<Task> | Task, done?: (t: Task) => string | Status) => {
    setBusy((b) => ({ ...b, [key]: label }));
    setStatus({ text: `${label}…`, tone: 'info' });
    Promise.resolve()
      .then(fn)
      .then((t) => {
        const d = done ? done(t) : `${label}: done`;
        setStatus(typeof d === 'string' ? { text: d, tone: t.status === 'failed' ? 'err' : 'ok' } : d);
      })
      .catch((e: Error) => setStatus({ text: `${label}: ${flat(e.message)}`, tone: 'err' }))
      .finally(() => {
        setBusy((b) => {
          const next = { ...b };
          delete next[key];
          return next;
        });
        refresh();
      });
  };

  const requireIdle = (t: Task | undefined): t is Task => {
    if (!t) {
      setStatus({ text: 'No task selected.', tone: 'err' });
      return false;
    }
    const b = f.busyRun(t);
    if (b) {
      setStatus({ text: `#${t.id} is busy (${b.kind} with ${b.agent}).`, tone: 'err' });
      return false;
    }
    if (t.status === 'merged' || t.status === 'rejected') {
      setStatus({ text: `#${t.id} is ${t.status}.`, tone: 'err' });
      return false;
    }
    return true;
  };

  const startInput = (purpose: InputPurpose, task?: Task) => {
    const agent = purpose === 'fix' && task ? task.agent : purpose === 'plan' ? f.cfg.planner : f.cfg.defaultAgent;
    setMode({ kind: 'input', purpose, value: '', agent, reviewer: f.pickReviewer(agent), taskId: task?.id, reviewMode: f.cfg.reviewMode });
  };

  const submitInput = (m: Extract<Mode, { kind: 'input' }>) => {
    const text = m.value.trim();
    if (!text && m.purpose !== 'fix') {
      setStatus({ text: 'Nothing entered.', tone: 'err' });
      return;
    }
    setMode({ kind: 'board' });
    const key = `op-${Date.now()}`;
    switch (m.purpose) {
      case 'run':
        op(key, `run with ${m.agent}`, () => f.run(text, { agent: m.agent, reviewMode: m.reviewMode }), (t) => `#${t.id} ${t.status}. ${f.describeReview(t)}`);
        break;
      case 'auto':
        op(
          key,
          `auto ${m.agent} → ${m.reviewer}`,
          () => f.auto(text, { agent: m.agent, reviewer: m.reviewer, reviewMode: m.reviewMode }),
          (t) => `#${t.id} ${t.status}; ${f.describeReview(t)}. ${f.gates(t).ok ? 'A = approve.' : ''}`,
        );
        break;
      case 'fix':
        op(key, `fix #${m.taskId} with ${m.agent}`, () => f.fix(m.taskId!, { agent: m.agent, message: text || undefined }), (t) => `#${t.id} ${t.status}`);
        break;
      case 'memory':
        f.addMemory(text);
        setStatus({ text: 'Added to .foundry/memory.md', tone: 'ok' });
        break;
      case 'plan': {
        const k = `plan-${Date.now()}`;
        setBusy((b) => ({ ...b, [k]: 'planning' }));
        setStatus({ text: `planning with ${m.agent}…`, tone: 'info' });
        f.plan(text, { planner: m.agent })
          .then((plan) => {
            if (plan.status === 'draft') {
              setStatus({ text: `Plan ${plan.id}: ${plan.steps.length} step(s). y = run it, Esc = later (P to find it).`, tone: 'ok' });
              showPlan(plan);
            } else setStatus({ text: plan.summary, tone: 'err' });
          })
          .catch((e: Error) => setStatus({ text: `plan: ${flat(e.message)}`, tone: 'err' }))
          .finally(() =>
            setBusy((b) => {
              const next = { ...b };
              delete next[k];
              return next;
            }),
          );
        break;
      }
    }
  };

  const planLines = (plan: Plan): Line[] => {
    const w = columns - 4;
    const L: Line[] = [];
    const push = (text: string, style: Omit<Line, 'text'> = {}) => wrap(text, w).forEach((x) => L.push({ text: x, ...style }));
    push(`Plan ${plan.id} · ${plan.status} · planner ${plan.planner}`, { bold: true });
    if (plan.summary) push(plan.summary);
    L.push({ text: '' });
    for (const st of plan.steps) {
      const state = f.stepState(plan, st);
      const color = state === 'ready' || state === 'done' ? 'green' : state === 'failed' || state === 'blocked' ? 'red' : state === 'running' ? 'yellow' : undefined;
      push(`${st.n}. [${state}] ${st.title}  — ${st.agent} (${st.kind})${st.dependsOn.length ? ` after ${st.dependsOn.join(',')}` : ''}${st.taskId ? `  #${st.taskId}` : ''}`, { bold: true, color });
      if (st.routeNote) push(`   route: ${st.routeNote}`, { dim: true });
      if (st.error) push(`   ${st.error}`, { color: 'red' });
      push(st.prompt.split(/\r?\n/).map((l) => '   ' + l).join('\n'), { dim: true });
      L.push({ text: '' });
    }
    return L;
  };

  const runPlanOp = (plan: Plan) =>
    op(`plan-run-${plan.id}`, `plan ${plan.id}`, async () => {
      const done = await f.runPlan(plan.id);
      const last = done.steps.map((x) => x.taskId).filter(Boolean).pop();
      return f.store.get(last ?? f.store.list()[f.store.list().length - 1].id);
    }, () => {
      const p2 = f.store.getPlan(plan.id);
      return { text: `Plan ${plan.id} ${p2.status}${p2.status === 'done' ? ': approve steps in order (A)' : ': some steps need attention (P)'}`, tone: p2.status === 'done' ? 'ok' : 'err' };
    });

  const showPlan = (plan: Plan) => {
    const runnable = plan.status === 'draft' || plan.status === 'stopped';
    setMode({ kind: 'view', title: `plan ${plan.id}`, lines: planLines(plan), scroll: 0, onYes: runnable ? () => runPlanOp(plan) : undefined, yesLabel: 'run plan' });
  };

  const showPlans = () => {
    const plans = f.store.listPlans().reverse();
    if (!plans.length) return setStatus({ text: 'No plans yet. p = new plan.', tone: 'info' });
    const latest = plans.find((x) => x.status === 'draft' || x.status === 'stopped');
    const L: Line[] = plans.flatMap((x) => [...planLines(x).filter((l) => !l.dim), { text: '─'.repeat(Math.max(10, columns - 6)), dim: true }]);
    setMode({
      kind: 'view',
      title: 'plans',
      lines: L,
      scroll: 0,
      onYes: latest ? () => runPlanOp(latest) : undefined,
      yesLabel: latest ? `run plan ${latest.id}` : undefined,
    });
  };

  const openView = (title: string, lines: Line[]) => setMode({ kind: 'view', title, lines, scroll: 0 });

  const showDiff = (t: Task) => {
    try {
      const text = f.diff(t.id);
      const lines: Line[] = (text || '(no changes)').split(/\r?\n/).map((l) => {
        if (l.startsWith('diff --git')) return { text: l, bold: true, color: 'white' };
        if (l.startsWith('+++') || l.startsWith('---')) return { text: l, dim: true };
        if (l.startsWith('@@')) return { text: l, color: 'cyan' };
        if (l.startsWith('+')) return { text: l, color: 'green' };
        if (l.startsWith('-')) return { text: l, color: 'red' };
        return { text: l };
      });
      openView(`diff #${t.id} ${t.title}`, lines);
    } catch (e: any) {
      setStatus({ text: flat(e.message), tone: 'err' });
    }
  };

  const showInfo = (t: Task) => {
    const w = columns - 4;
    const L: Line[] = [];
    const push = (text: string, style: Omit<Line, 'text'> = {}) => wrap(text, w).forEach((x) => L.push({ text: x, ...style }));
    push(`#${t.id} ${t.title}`, { bold: true });
    push(`status ${t.status} · writer ${t.agent} · ${t.branch} (from ${t.baseBranch} @ ${t.baseSha.slice(0, 8)})`, { dim: true });
    push(`worktree ${t.worktree}`, { dim: true });
    const gate = f.gates(t);
    push(gate.ok ? 'Gates: all passed' : `Gates: ${gate.problems.join('; ')}`, { color: gate.ok ? 'green' : 'yellow' });
    L.push({ text: '' });
    push('Prompt', { bold: true });
    push(t.prompt);
    for (const r of t.runs) {
      L.push({ text: '' });
      const mark = r.ok === undefined ? '…' : r.ok ? '✔' : '✖';
      const usage = [r.costUsd !== undefined && `$${r.costUsd.toFixed(3)}`, r.outputTokens && `${r.outputTokens} out tok`].filter(Boolean).join(' · ');
      push(`${mark} ${r.n}. ${r.kind} · ${r.agent} · ${runDur(r)}${usage ? ' · ' + usage : ''}`, { bold: true, color: r.ok === false ? 'red' : undefined });
      if (r.error) push(r.error, { color: 'red' });
      if (r.summary && r.kind !== 'review') push(r.summary);
      if (r.kind === 'test') push(`log: ${r.logFile}`, { dim: true });
    }
    if (t.review) {
      L.push({ text: '' });
      const v = t.review.verdict;
      push(`${t.review.kind === 'self' ? `Self-check by ${t.review.agent} (no independent review)` : `Review by ${t.review.agent}`}: ${v === 'approve' ? 'APPROVE' : v === 'changes' ? 'CHANGES REQUESTED' : 'no verdict'}`, {
        bold: true,
        color: v === 'approve' ? 'green' : v === 'changes' ? 'red' : 'yellow',
      });
      push(t.review.notes);
    }
    openView(`#${t.id} details`, L);
  };

  const approve = (t: Task) => {
    const gate = f.gates(t);
    const into = currentBranch(f.repo);
    setMode({
      kind: 'confirm',
      message: gate.ok
        ? `Merge #${t.id} into ${into}?`
        : `Gates not met (${gate.problems.join('; ')}). FORCE merge #${t.id} into ${into}?`,
      onYes: () => op(`t${t.id}`, `approve #${t.id}`, () => f.approve(t.id, { force: !gate.ok }).task, (x) => `#${x.id} merged into ${into}.`),
    });
  };

  const reject = (t: Task) =>
    setMode({
      kind: 'confirm',
      message: `Reject #${t.id}? This deletes its worktree and branch.`,
      onYes: () => op(`t${t.id}`, `reject #${t.id}`, () => f.reject(t.id), (x) => `#${x.id} rejected.`),
    });

  const quit = () => {
    const running = activeProcessCount();
    if (running > 0 || Object.keys(busy).length > 0) {
      setMode({
        kind: 'confirm',
        message: `${Object.keys(busy).length} operation(s) still running. Quit and stop them?`,
        onYes: () => {
          killAllProcesses();
          exit();
        },
      });
    } else exit();
  };

  // ---------- input ----------

  const cycle = (list: string[], cur: string, dir = 1) => {
    const pool = list.length ? list : f.agentNames();
    const i = pool.indexOf(cur);
    return pool[(i + dir + pool.length) % pool.length];
  };

  usePaste(
    (text) => {
      if (mode.kind === 'input') setMode({ ...mode, value: mode.value + text.replace(/\r?\n/g, ' ') });
    },
    { isActive: mode.kind === 'input' },
  );

  const viewHeight = rows - 2;

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (mode.kind === 'board') quit();
      else setMode({ kind: 'board' });
      return;
    }

    if (mode.kind === 'input') {
      if (key.escape) setMode({ kind: 'board' });
      else if (key.return) submitInput(mode);
      else if (key.tab && key.shift) {
        const pool = usableAgents.filter((a) => a !== mode.agent);
        if (pool.length) setMode({ ...mode, reviewer: cycle(pool, mode.reviewer) });
      }
      else if (key.tab) {
        const agent = cycle(usableAgents, mode.agent);
        setMode({ ...mode, agent, reviewer: mode.reviewer === agent ? f.pickReviewer(agent) : mode.reviewer });
      } else if (key.backspace || key.delete) setMode({ ...mode, value: mode.value.slice(0, -1) });
      else if (key.ctrl && input === 'u') setMode({ ...mode, value: '' });
      else if (key.ctrl && input === 'r' && (mode.purpose === 'run' || mode.purpose === 'auto')) {
        const order = ['cross', 'self', 'none'] as const;
        setMode({ ...mode, reviewMode: order[(order.indexOf(mode.reviewMode) + 1) % order.length] });
      }
      else if (input && !key.ctrl && !key.meta) setMode({ ...mode, value: mode.value + input });
      return;
    }

    if (mode.kind === 'confirm') {
      if (input === 'y' || input === 'Y') {
        const yes = mode.onYes;
        setMode({ kind: 'board' });
        yes();
      } else if (input === 'n' || input === 'N' || key.escape) {
        setMode({ kind: 'board' });
        setStatus({ text: 'Cancelled.', tone: 'info' });
      }
      return;
    }

    if (mode.kind === 'view') {
      const max = Math.max(0, mode.lines.length - viewHeight);
      const set = (s: number) => setMode({ ...mode, scroll: Math.min(max, Math.max(0, s)) });
      if (key.escape || input === 'q' || key.return) setMode({ kind: 'board' });
      else if ((input === 'y' || input === 'Y') && mode.onYes) {
        const yes = mode.onYes;
        setMode({ kind: 'board' });
        yes();
      } else if (key.downArrow || input === 'j') set(mode.scroll + 1);
      else if (key.upArrow || input === 'k') set(mode.scroll - 1);
      else if (key.pageDown || input === ' ') set(mode.scroll + viewHeight - 1);
      else if (key.pageUp) set(mode.scroll - viewHeight + 1);
      else if (key.home || input === 'g') set(0);
      else if (key.end || input === 'G') set(max);
      return;
    }

    // board
    const move = (d: number) => {
      const next = visible[Math.min(visible.length - 1, Math.max(0, selIndex + d))];
      if (next) {
        setSelId(next.id);
        setFeedScroll(0);
      }
    };
    if (key.downArrow || input === 'j') move(1);
    else if (key.upArrow || input === 'k') move(-1);
    else if (key.pageUp) setFeedScroll((s) => s + 10);
    else if (key.pageDown) setFeedScroll((s) => Math.max(0, s - 10));
    else if (key.end) setFeedScroll(0);
    else if (input === 'q') quit();
    else if (input === '?') openView('keys', KEYS_HELP.map(([k, d]) => ({ text: `${k.padEnd(18)} ${d}` })));
    else if (input === 'n') startInput('run');
    else if (input === 'a') startInput('auto');
    else if (input === 'm') startInput('memory');
    else if (input === 'p') startInput('plan');
    else if (input === 'P') showPlans();
    else if (input === 's') setMode({ kind: 'settings' });
    else if (input === 'v') setShowAll((s) => !s);
    else if (input === 'r' && requireIdle(sel)) op(`t${sel.id}`, `review #${sel.id}`, () => f.review(sel.id), (t) => {
        const v = t.review?.verdict;
        const failed = t.runs[t.runs.length - 1]?.ok === false;
        return {
          text: failed ? `#${t.id} review failed: ${flat(t.runs[t.runs.length - 1].error ?? '')}` : `#${t.id} review: ${v === 'approve' ? 'APPROVE' : v === 'changes' ? 'changes requested (f = fix)' : 'no verdict'}`,
          tone: v === 'approve' ? 'ok' : 'err',
        };
      });
    else if (input === 't' && requireIdle(sel)) {
      if (!f.cfg.testCommand) setStatus({ text: 'No testCommand in .foundry/config.json.', tone: 'err' });
      else op(`t${sel.id}`, `test #${sel.id}`, () => f.test(sel.id), (t) => `#${t.id} tests ${t.tests?.passed ? 'passed' : 'FAILED'}`);
    } else if (input === 'f' && requireIdle(sel)) startInput('fix', sel);
    else if (input === 'u' && requireIdle(sel))
      op(`t${sel.id}`, `sync #${sel.id}`, () => f.sync(sel.id), (t) => `#${t.id} synced: ${f.gates(t).ok ? 'ready to approve (A)' : f.gates(t).problems.join('; ')}`);
    else if (input === 'd' && sel) showDiff(sel);
    else if ((key.return || input === 'i') && sel) showInfo(sel);
    else if (input === 'A' && requireIdle(sel)) approve(sel);
    else if (input === 'x' && sel) {
      if (f.busyRun(sel)) setStatus({ text: `#${sel.id} is busy; wait for it to finish.`, tone: 'err' });
      else if (sel.status === 'merged' || sel.status === 'rejected') setStatus({ text: `#${sel.id} is ${sel.status}.`, tone: 'err' });
      else reject(sel);
    }
  }, { isActive: mode.kind !== 'settings' });

  // ---------- render ----------

  if (mode.kind === 'settings') {
    return h(Settings, {
      foundry: f,
      columns,
      rows,
      onClose: (message?: string) => {
        setMode({ kind: 'board' });
        if (message) setStatus({ text: message, tone: 'info' });
      },
    });
  }

  if (columns < 60 || rows < 14) {
    return h(Text, { color: 'yellow' }, 'Terminal too small for the dashboard (need 60×14).');
  }

  if (mode.kind === 'view') {
    const slice = mode.lines.slice(mode.scroll, mode.scroll + viewHeight);
    const pos = mode.lines.length > viewHeight ? ` ${mode.scroll + 1}-${Math.min(mode.lines.length, mode.scroll + viewHeight)}/${mode.lines.length}` : '';
    return h(
      Box,
      { flexDirection: 'column', width: columns, height: rows },
      h(Text, { wrap: 'truncate-end' }, h(Text, { bold: true, color: 'cyan' }, ` ${mode.title}`), h(Text, { dimColor: true }, pos)),
      h(
        Box,
        { flexDirection: 'column', height: viewHeight, paddingX: 1 },
        ...slice.map((l, i) => h(Text, { key: i, wrap: 'truncate-end', color: l.color, dimColor: l.dim, bold: l.bold }, l.text || ' ')),
      ),
      h(
        Text,
        { dimColor: !mode.onYes, wrap: 'truncate-end' },
        mode.onYes ? h(Text, { color: 'yellow', bold: true }, ` y ${mode.yesLabel ?? 'confirm'} · `) : '',
        ' ↑↓ jk scroll · PgUp PgDn · g G top/bottom · Esc back',
      ),
    );
  }

  const footerH = mode.kind === 'input' ? 4 : 2;
  const mainH = rows - 1 - footerH;
  const innerH = mainH - 2;
  const leftW = Math.min(64, Math.max(34, Math.floor(columns * 0.4)));
  const rightInnerW = columns - leftW - 4;

  // header
  const open = tasks.filter((t) => t.status !== 'merged' && t.status !== 'rejected').length;
  const spentToday = spendSummary(tasks, []).todayTotal;
  const header = h(
    Text,
    { wrap: 'truncate-end' },
    h(Text, { bold: true, color: 'cyan' }, ' ◆ Agent Foundry '),
    h(Text, { dimColor: true }, ` ${f.repo.split(/[\\/]/).pop()} · ${branch} · ${open} open · `),
    ...agents.flatMap((a) => [h(Text, { key: a.name, color: a.usable ? agentColor(a.name) : 'gray', strikethrough: !a.usable }, a.name), h(Text, { key: a.name + '_' }, ' ')]),
    spentToday ? h(Text, { dimColor: true }, `· $${spentToday.toFixed(2)} today `) : null,
    anyBusy ? h(Text, { color: 'yellow' }, `${spin} working`) : null,
  );

  // task list
  const listStart = Math.max(0, Math.min(selIndex - Math.floor(innerH / 2), visible.length - (innerH - 1)));
  const listRows = visible.slice(Math.max(0, listStart), Math.max(0, listStart) + innerH - 1).map((t) => {
    const isSel = t.id === sel?.id;
    const b = f.busyRun(t);
    const glyph = b
      ? h(Text, { color: 'yellow' }, spin)
      : t.status === 'ready'
        ? h(Text, { color: f.gates(t).ok ? 'green' : 'white' }, '●')
        : t.status === 'failed'
          ? h(Text, { color: 'red' }, '✖')
          : t.status === 'merged'
            ? h(Text, { dimColor: true }, '✔')
            : t.status === 'rejected'
              ? h(Text, { dimColor: true }, '✗')
              : h(Text, { color: 'yellow' }, '…');
    const T = t.tests ? h(Text, { color: t.tests.passed ? 'green' : 'red' }, 'T') : h(Text, { dimColor: true }, 'T');
    // R = independent review, S = self-check, - = review off for this task
    const rLetter = t.review?.kind === 'self' ? 'S' : f.reviewModeOf(t) === 'none' && !t.review ? '-' : 'R';
    const R = t.review
      ? h(Text, { color: t.review.verdict === 'approve' ? 'green' : t.review.verdict === 'changes' ? 'red' : 'yellow' }, rLetter)
      : h(Text, { dimColor: true }, rLetter);
    return h(
      Text,
      { key: t.id, wrap: 'truncate-end', inverse: isSel },
      isSel ? '›' : ' ',
      glyph,
      ` ${String('#' + t.id).padEnd(4)} `,
      h(Text, { color: agentColor(t.agent) }, t.agent.slice(0, 8).padEnd(8)),
      ' ',
      T,
      R,
      t.planId ? h(Text, { dimColor: true }, ` P${t.planId}.${t.planStep}`) : '',
      t.dependsOn?.length ? h(Text, { color: f.unmergedDeps(t).length ? 'yellow' : 'gray' }, ` ↳#${t.dependsOn.join(',')}`) : '',
      ` ${b ? b.kind + ' ' : ''}${t.title}`,
    );
  });
  const left = h(
    Box,
    { borderStyle: 'round', borderColor: 'gray', width: leftW, flexShrink: 0, height: mainH, flexDirection: 'column', paddingX: 1 },
    h(Text, { bold: true, wrap: 'truncate-end' }, `Tasks${showAll ? ' (all)' : ''}`, h(Text, { dimColor: true }, '  ●ready ✖failed  T tests R review S self-check')),
    ...(listRows.length ? listRows : [h(Text, { key: 'empty', dimColor: true }, 'No tasks. Press n or a.')]),
  );

  // detail + feed
  const detail: React.ReactNode[] = [];
  if (sel) {
    const gate = f.gates(sel);
    const runs = sel.runs.slice(-4).map((r) => `${r.kind} ${r.agent === 'shell' ? '' : r.agent + ' '}${r.ok === undefined ? spin : r.ok ? '✔' : '✖'} ${runDur(r)}`);
    const cost = sel.runs.reduce((s, r) => s + (r.costUsd ?? 0), 0);
    detail.push(
      h(Text, { key: 'd1', wrap: 'truncate-end', bold: true }, `#${sel.id} `, h(Text, { color: sel.status === 'failed' ? 'red' : sel.status === 'ready' ? 'green' : 'yellow' }, sel.status), ` ${sel.title}`),
      h(Text, { key: 'd2', wrap: 'truncate-end', dimColor: true }, `${sel.branch}  ← ${sel.baseBranch}@${sel.baseSha.slice(0, 7)}`),
      h(
        Text,
        { key: 'd3', wrap: 'truncate-end' },
        h(Text, { color: agentColor(sel.agent) }, sel.agent),
        '  tests ',
        sel.tests ? h(Text, { color: sel.tests.passed ? 'green' : 'red' }, sel.tests.passed ? '✓' : '✗') : h(Text, { dimColor: true }, '–'),
        '  ',
        sel.review
          ? h(Text, { color: sel.review.verdict === 'approve' ? (sel.review.kind === 'self' ? 'yellow' : 'green') : 'red' }, f.describeReview(sel))
          : h(Text, { dimColor: true }, f.describeReview(sel)),
        '  ',
        sel.status === 'merged' || sel.status === 'rejected'
          ? ''
          : gate.ok
            ? h(Text, { color: 'green' }, 'ready to approve (A)')
            : h(Text, { color: 'yellow' }, gate.problems.join('; ')),
      ),
      h(Text, { key: 'd4', wrap: 'truncate-end', dimColor: true }, (runs.join(' · ') || 'no runs yet') + (cost ? `  · $${cost.toFixed(3)}` : '')),
    );
  }
  const feedH = Math.max(1, innerH - detail.length - 1);
  const events = sel ? feed.current.events : [];
  const maxScroll = Math.max(0, events.length - feedH);
  const scroll = Math.min(feedScroll, maxScroll);
  const shown = events.slice(Math.max(0, events.length - feedH - scroll), events.length - scroll);
  const feedTitle = scroll ? `live feed (scrolled ${scroll} up · End to follow)` : 'live feed';
  const right = h(
    Box,
    { borderStyle: 'round', borderColor: 'gray', width: columns - leftW, flexShrink: 0, height: mainH, flexDirection: 'column', paddingX: 1 },
    ...(sel ? detail : [h(Text, { key: 'none', dimColor: true }, 'Select a task.')]),
    h(Text, { key: 'sep', dimColor: true, wrap: 'truncate-end' }, `── ${feedTitle} ${'─'.repeat(Math.max(0, rightInnerW - feedTitle.length - 4))}`),
    ...shown.map((e, i) => feedLine(e, i)),
  );

  // footer
  let footer: React.ReactNode;
  if (mode.kind === 'input') {
    const label = {
      run: 'New task',
      auto: 'Auto task (implement → test → review → fix)',
      fix: `Fix #${mode.taskId} (optional extra instructions)`,
      memory: 'Add to shared memory',
      plan: 'Plan (big request → routed tasks)',
    }[mode.purpose];
    const showAgents = mode.purpose !== 'memory';
    footer = h(
      Box,
      { flexDirection: 'column', height: 4, borderStyle: 'round', borderColor: 'cyan', paddingX: 1 },
      h(
        Text,
        { wrap: 'truncate-end' },
        h(Text, { bold: true }, label),
        showAgents ? (mode.purpose === 'plan' ? '   planner ' : '   writer ') : '',
        showAgents ? h(Text, { color: agentColor(mode.agent), bold: true }, mode.agent) : '',
        showAgents ? h(Text, { dimColor: true }, ' (Tab)') : '',
        mode.purpose === 'auto' && mode.reviewMode === 'cross' ? '  reviewer ' : '',
        mode.purpose === 'auto' && mode.reviewMode === 'cross' ? h(Text, { color: agentColor(mode.reviewer), bold: true }, mode.reviewer) : '',
        mode.purpose === 'auto' && mode.reviewMode === 'cross' ? h(Text, { dimColor: true }, ' (Shift+Tab)') : '',
        mode.purpose === 'run' || mode.purpose === 'auto' ? '  review ' : '',
        mode.purpose === 'run' || mode.purpose === 'auto' ? h(Text, { color: mode.reviewMode === 'cross' ? 'green' : 'yellow', bold: true }, mode.reviewMode) : '',
        mode.purpose === 'run' || mode.purpose === 'auto' ? h(Text, { dimColor: true }, ' (Ctrl+R)') : '',
        h(Text, { dimColor: true }, '   Enter start · Esc cancel'),
      ),
      h(Text, { wrap: 'truncate-start' }, h(Text, { color: 'cyan' }, '> '), mode.value, h(Text, { inverse: true }, ' ')),
    );
  } else if (mode.kind === 'confirm') {
    footer = h(
      Box,
      { flexDirection: 'column', height: 2 },
      h(Text, { color: 'yellow', bold: true, wrap: 'truncate-end' }, ` ${mode.message} `, h(Text, { inverse: true }, ' y / n ')),
      h(Text, { dimColor: true }, ' '),
    );
  } else {
    const toneColor = status.tone === 'err' ? 'red' : status.tone === 'ok' ? 'green' : 'white';
    footer = h(
      Box,
      { flexDirection: 'column', height: 2 },
      h(Text, { color: toneColor, wrap: 'truncate-end' }, ` ${status.text}`),
      h(
        Text,
        { dimColor: true, wrap: 'truncate-end' },
        ' n new · a auto · p plan · r review · t test · f fix · d diff · ⏎ info · A approve · x reject · P plans · s settings · ? help · q quit',
      ),
    );
  }

  return h(
    Box,
    { flexDirection: 'column', width: columns, height: rows },
    header,
    h(Box, { flexDirection: 'row', height: mainH }, left, right),
    footer,
  );
}

function feedLine(e: FeedEvent, i: number) {
  const tag = h(Text, { color: agentColor(e.src) }, `${e.src} `);
  switch (e.kind) {
    case 'step':
      return h(Text, { key: i, wrap: 'truncate-end', color: 'cyan' }, `› ${flat(e.text)}`);
    case 'output':
      return h(Text, { key: i, wrap: 'truncate-end', dimColor: true }, `│ ${e.text}`);
    case 'text':
      return h(Text, { key: i, wrap: 'truncate-end' }, tag, flat(e.text));
    case 'error':
      return h(Text, { key: i, wrap: 'truncate-end' }, tag, h(Text, { color: 'red' }, flat(e.text)));
    default:
      return h(Text, { key: i, wrap: 'truncate-end' }, tag, h(Text, { dimColor: true }, flat(e.text)));
  }
}
