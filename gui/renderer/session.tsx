/** A task shown as a Claude Code-style session: conversation, merge card, follow-up composer, side pane. */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { agentColor, api, duration, type AgentInfo, type FeedEvent, type TaskInfo } from './api.ts';
import { AgentChip, ChipSelect, Composer, StatusDot } from './common.tsx';
import { SessionHelpers } from './session-helpers.tsx';
import { Markdown } from './markdown.tsx';
import { AgentTurn, BtwTurn, latestTodos, latestTool, TodoList, Transcript, Working } from './transcript.tsx';
import { CommandMenu, helpText, parseInput, TASK_COMMANDS } from './commands.tsx';

type ToastFn = (tone: 'ok' | 'error' | 'info', text: string) => void;
export type Pane = 'changes' | 'details' | 'browser' | null;

// ---------- data hook ----------

export function useTask(repo: string, id: number, onGone: () => void) {
  const [task, setTask] = useState<TaskInfo | null>(null);
  const [events, setEvents] = useState<FeedEvent[]>([]);
  const next = useRef(0);
  const goneRef = useRef(onGone);
  goneRef.current = onGone;
  useEffect(() => {
    let alive = true;
    next.current = 0;
    setEvents([]);
    setTask(null);
    let inFlight = false;
    const poll = async () => {
      // One poll at a time: overlapping polls would read from the same offset and append the same events twice.
      if (inFlight) return;
      inFlight = true;
      try {
        const t = await api.call<TaskInfo>('task:get', { repo, id });
        const from = next.current;
        const ev = await api.call<{ events: FeedEvent[]; next: number }>('task:events', { repo, id, from });
        if (!alive || from !== next.current) return;
        setTask(t);
        if (ev.events.length) setEvents((cur) => [...cur, ...ev.events]);
        next.current = ev.next;
      } catch (e: any) {
        if (alive && /No task/.test(e.message)) goneRef.current();
      } finally {
        inFlight = false;
      }
    };
    void poll();
    // Polls are cheap (cached summaries), so poll fast enough for streamed replies to read smoothly.
    const iv = setInterval(poll, 500);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [repo, id]);
  return { task, events };
}

// ---------- session ----------

export function TaskSession({
  repo,
  id,
  toast,
  pane,
  setPane,
  onGone,
}: {
  repo: string;
  id: number;
  toast: ToastFn;
  pane: Pane;
  setPane: (p: Pane) => void;
  onGone: () => void;
}) {
  const { task, events } = useTask(repo, id, onGone);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [msg, setMsg] = useState('');
  const [fixAgent, setFixAgent] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [aside, setAside] = useState<string | null>(null);
  const [planMode, setPlanMode] = useState(false);
  // A stable retry handler, so the memoised transcript is not re-rendered on every keystroke.
  const retryRef = useRef<() => void>(() => {});
  const stableRetry = useCallback(() => retryRef.current(), []);
  const [renaming, setRenaming] = useState<string | null>(null);
  useEffect(() => {
    const onRename = (e: Event) => { if ((e as CustomEvent).detail === id && task) setRenaming(task.title); };
    window.addEventListener('foundry:rename', onRename);
    return () => window.removeEventListener('foundry:rename', onRename);
  }, [id, task?.title]);
  const [autoMerge, setAutoMerge] = useState(false);
  useEffect(() => { void api.call<boolean>('tasks:autoMerge', {}).then(setAutoMerge, () => {}); }, [id]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let alive = true;
    const load = () => api.call<AgentInfo[]>('agents:list', { repo, id }).then((a) => { if (alive) setAgents(a); }, () => {});
    void load(); const timer = setInterval(load, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [repo, id]);
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events.length, task?.busy?.kind, task?.status]);

  useEffect(() => {
    if (!task?.busy && !task?.operation && task?.status !== 'running') return;
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
      const selected = Boolean(window.getSelection()?.toString()) || Boolean(el && 'selectionStart' in el && el.selectionStart !== el.selectionEnd);
      if (e.key === 'Escape' || (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'c' && !selected)) {
        e.preventDefault(); e.stopImmediatePropagation();
        void api.call('task:stop', { repo, id }).catch((e) => toast('error', e.message));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [repo, id, task?.busy, task?.operation, task?.status]);

  // Esc twice while idle: undo the last change (Claude Code's Esc Esc rewind).
  const idle = Boolean(task && !task.busy && !task.operation && task.status !== 'running' && task.status !== 'merged' && task.status !== 'rejected');
  useEffect(() => {
    if (!idle) return;
    let lastEsc = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('.find-bar, .shortcut-overlay, .image-overlay, .title-input')) return;
      const now = Date.now();
      if (now - lastEsc > 600) {
        lastEsc = now;
        return;
      }
      lastEsc = 0;
      if (!confirm('Undo the last change in this session? It is removed from the task branch (recoverable with git reflog).')) return;
      api.call<string>('task:undo', { repo, id }).then((what) => toast('info', `Undid ${what}`), (err) => toast('error', err.message));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [repo, id, idle]);

  const latest = useMemo(() => latestTool(events), [events]);
  const todos = useMemo(() => latestTodos(events), [events]);
  if (!task) return <div className="pad muted">Loading…</div>;

  const closed = task.status === 'merged' || task.status === 'rejected';
  const busy = Boolean(task.busy || task.operation || task.status === 'running');
  const stop = () => void api.call('task:stop', { repo, id }).catch((e) => toast('error', e.message));
  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    try {
      const r = await api.call('task:action', { repo, id, action, ...extra });
      toast(typeof r === 'string' ? 'ok' : 'info', typeof r === 'string' ? r : `${action} started on #${id}`);
    } catch (e: any) {
      toast('error', e.message);
    }
  };
  const approve = () => {
    if (task.unmergedDeps.length) return toast('error', `Merge #${task.unmergedDeps.join(', #')} first: this task builds on it.`);
    if (task.gates.ok) {
      if (confirm(`Merge #${id} "${task.title}" into ${task.baseBranch}?`)) void act('approve');
    } else if (confirm(`Not ready:\n• ${task.gates.problems.join('\n• ')}\n\nMerge #${id} anyway?`)) void act('approve', { force: true });
  };
  const sendFollowUp = async () => {
    const input = parseInput(msg, agents.map((a) => a.name));
    try {
      if (input.kind === 'command') {
        const { name, arg, agent } = input;
        if (name === 'btw') {
          if (!arg) return toast('error', 'Type your question after /btw.');
          await api.call('task:btw', { repo, id, question: arg, agent });
          toast('info', `${agent ?? 'Another agent'} is answering on the side…`);
        } else if (name === 'stop') stop();
        else if (name === 'review') await act('review', arg || agent ? { agent: agent ?? arg } : {});
        else if (name === 'test') await act('test');
        else if (name === 'recheck') await act('loop');
        else if (name === 'model') setModel(arg);
        else if (name === 'effort') setEffort(arg);
        else if (name === 'help') setAside(helpText(TASK_COMMANDS));
        else if (name === 'clear' || name === 'new') {
          // Same as Ctrl+N: a fresh conversation, as /clear gives in Claude Code.
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }));
        }
        else if (name === 'diff') setPane('changes');
        else if (name === 'undo') {
          if (!confirm('Undo the last change in this session? It is removed from the task branch (recoverable with git reflog).')) return;
          const what = await api.call<string>('task:undo', { repo, id });
          toast('info', `Undid ${what}`);
        }
        else if (name === 'plan') {
          if (!arg) {
            setPlanMode((m) => !m);
            setMsg('');
            return;
          }
          await api.call('task:note', { repo, id, text: planRequest(arg), agent: agent ?? (fixAgent || undefined), model: model || undefined, effort: effort || undefined });
          toast('info', 'Plan requested. Reply to approve or adjust it.');
        }
        else if (name === 'cost') {
          const by: Record<string, number> = {};
          for (const r of task.runs) if (r.costUsd) by[r.agent] = (by[r.agent] ?? 0) + r.costUsd;
          const lines = Object.entries(by).map(([a, c]) => `- ${a}: $${c.toFixed(3)}`);
          setAside(`**Session cost: $${cost.toFixed(3)}** (reported by the agents; subscriptions show $0)\n\n${lines.join('\n') || 'No costs reported yet.'}`);
        }
        else return toast('error', `Unknown command /${name}. Type /help.`);
        setMsg('');
        return;
      }
      if (!input.text) return;
      const agent = input.agent ?? (fixAgent || undefined);
      const text = planMode ? planRequest(input.text) : input.text;
      const r = await api.call('task:note', { repo, id, text, agent, model: model || undefined, effort: effort || undefined });
      setMsg('');
      if (planMode) {
        // Like approving a plan in Claude Code: your next message is the go-ahead, so plan mode turns off.
        setPlanMode(false);
        toast('info', 'Plan requested. Reply to approve or adjust it.');
      }
      if (r?.queued) toast('info', `Queued for ${agent ?? 'the writer'} after this step.`);
    } catch (e: any) { toast('error', e.message); }
  };
  // Retry after a failed turn: send your last message again (as Claude Code's retry does).
  const retry = () => {
    const last = [...events].reverse().find((e) => e.kind === 'user')?.text ?? task.prompt;
    void api.call('task:note', { repo, id, text: last, agent: fixAgent || undefined }).catch((e) => toast('error', e.message));
  };
  retryRef.current = retry;
  const target = agents.find((a) => a.name === (fixAgent || task.agent));
  const open = (where: 'folder' | 'editor' | 'terminal') => api.call('open:path', { path: task.worktree, where }).catch((e) => toast('error', e.message));
  const cost = task.runs.reduce((s, r) => s + (r.costUsd ?? 0), 0);
  const ctx = contextOf(task.runs, agents);
  const otherProblems = task.gates.problems.filter((p) => p !== task.reviewText && !/^tests |^not reviewed|^review verdict/.test(p));

  return (
    <div className="session">
      <header className="session-header">
        <div className="session-title">
          <StatusDot task={task} />
          {renaming !== null ? (
            <input
              className="title-input"
              autoFocus
              value={renaming}
              onChange={(e) => setRenaming(e.target.value)}
              onBlur={() => setRenaming(null)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setRenaming(null);
                if (e.key === 'Enter') {
                  const v = renaming.trim();
                  setRenaming(null);
                  if (v && v !== task.title) void api.call('task:rename', { repo, id, title: v }).catch((err) => toast('error', err.message));
                }
              }}
            />
          ) : (
            <h2 title="Double-click to rename" onDoubleClick={() => setRenaming(task.title)}>
              {task.title}
            </h2>
          )}
          <span className="muted">#{task.id}{task.parentTaskId ? ` · child of #${task.parentTaskId}` : ''}</span>
        </div>
        <div className="session-meta">
          <AgentChip name={task.agent} />
          <span className="mono muted" title={task.worktree}>
            ⎇ {task.branch}
          </span>
          {cost > 0 && <span className="muted">${cost.toFixed(2)}</span>}
          {ctx && (
            <span className="muted ctx-chip" title={`Context of ${ctx.agent}'s latest turn: ${ctx.tokens.toLocaleString()} tokens${ctx.window ? ` of about ${(ctx.window / 1000).toFixed(0)}k` : ''}`}>
              {(ctx.tokens / 1000).toFixed(ctx.tokens < 10000 ? 1 : 0)}k ctx{ctx.window ? ` · ${Math.round((100 * ctx.tokens) / ctx.window)}%` : ''}
            </span>
          )}
          <span className="spacer" />
          {busy && <button className="btn danger" onClick={stop}>■ Stop</button>}
          {task.status !== 'rejected' && (
            <ChipSelect
              value={'' as string}
              icon="↗"
              title="Open the task's worktree"
              options={[
                { value: '', label: 'Open in…' },
                { value: 'editor', label: 'VS Code' },
                { value: 'folder', label: 'File Explorer' },
                { value: 'terminal', label: 'Terminal' },
              ]}
              onChange={(v) => v && open(v as any)}
            />
          )}
          <button className={`pane-toggle ${pane === 'changes' ? 'on' : ''}`} onClick={() => setPane(pane === 'changes' ? null : 'changes')} title="Changes (Ctrl+Shift+D)">
            ± Changes
          </button>
          {!busy && <button className="pane-toggle" onClick={() => act('archive')}>Archive</button>}
          <button className={`pane-toggle ${pane === 'browser' ? 'on' : ''}`} onClick={() => setPane(pane === 'browser' ? null : 'browser')} title="What the agents saw in their browser">
            ◫ Browser
          </button>
          <button className={`pane-toggle ${pane === 'details' ? 'on' : ''}`} onClick={() => setPane(pane === 'details' ? null : 'details')} title="Details">
            ⓘ Details
          </button>
        </div>
      </header>

      <div
        className="conversation"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
      >
        <div className="conversation-inner">
          <Transcript events={events} prompt={task.prompt} onRetry={busy ? undefined : stableRetry} />
          {aside && (
            <div onClick={() => setAside(null)} title="Click to dismiss">
              <BtwTurn answer={aside} src="commands" />
            </div>
          )}
          {task.partial?.text && (
            <div className="streaming">
              <AgentTurn src={task.partial.agent} text={task.partial.text + ' ▍'} showName />
            </div>
          )}
          {task.busy && <Working label={`${task.busy.agent}${runLabel(task)} is ${task.busy.kind === 'review' ? 'reviewing' : task.busy.kind === 'test' ? 'running tests' : 'working'}`} since={task.busy.startedAt} onStop={stop} latest={latest} />}
          {task.stopRequested && <div className="closed-note">Stopped. Partial work is kept. Reply to continue.</div>}
          {!busy && !closed && task.gates.problems.includes('no changes to merge') && (
            // Nothing new since the base (e.g. already applied): no checks or apply buttons to offer.
            <div className="closed-note">Up to date: nothing new to apply to {task.baseBranch}. Keep chatting to make more changes.</div>
          )}
          {!busy && !closed && !task.gates.problems.includes('no changes to merge') && (
            <div className={`merge-card ${task.gates.ok ? 'ready' : ''}`}>
              <div className="merge-head">
                <span className="merge-title">{task.gates.ok ? 'This turn is ready' : 'This turn needs a check'}</span>
                <span className={`check ${task.tests ? (task.tests.passed ? 'ok' : 'bad') : 'none'}`}>{task.tests ? (task.tests.passed ? '✓ tests' : '✗ tests') : '○ tests'}</span>
                <span className={`check ${task.review ? (task.review.verdict === 'approve' ? (task.review.kind === 'self' ? 'self' : 'ok') : 'bad') : 'none'}`}>{task.reviewText}</span>
              </div>
              <div className="merge-problems">
                {autoMerge
                  ? task.gates.ok
                    ? `Auto-merge is on: this is being applied to ${task.baseBranch}.`
                    : `Auto-merge is on: this is applied to ${task.baseBranch} once it passes${task.reviewMode === 'none' ? '' : ' review'}${task.gates.problems.some((x) => /^tests/.test(x)) ? ' and tests' : ''}. Keep chatting to refine it.`
                  : 'Keep chatting below to refine the work. Apply changes whenever you’re ready.'}
              </div>
              {otherProblems.length > 0 && <div className="merge-problems">{otherProblems.join(' · ')}</div>}
              <div className="merge-actions">
                <button className={`btn ${task.gates.ok ? 'primary' : ''}`} onClick={approve}>
                  {task.gates.ok ? `Apply to ${task.baseBranch}` : 'Apply anyway…'}
                </button>
                <button className="btn" onClick={() => act('loop')} title="Run tests, review, and fix rounds">
                  Re-check
                </button>
                <button className="btn" onClick={() => act('review')}>
                  Review
                </button>
                <button className="btn" onClick={() => act('test')}>
                  Run tests
                </button>
                <button className="btn" onClick={() => act('sync')} title="Bring this task up to date with your branch">
                  Sync
                </button>
                <span className="spacer" />
                <button className="btn danger" onClick={() => confirm(`Reject #${id}? Its worktree and branch are deleted.`) && act('reject')}>
                  Reject
                </button>
              </div>
            </div>
          )}
          {closed && <div className={`closed-note ${task.status}`}>{task.status === 'merged' ? `Applied to ${task.baseBranch}. Keep chatting below; your next changes stay in this session.` : 'Rejected; worktree and branch deleted.'}</div>}
        </div>
      </div>

      {task.status !== 'rejected' && (
        <div className="session-composer">
          <SessionHelpers repo={repo} id={id} toast={toast} />
          {agents.find((a) => a.name === task.agent && !a.usable) && <div className="hint">{task.agent} is unavailable for this session. Choose another agent below to continue here.</div>}
          {todos && busy && <TodoList todos={todos} />}
          {task.notes?.map((n, i) => (
            <div className="step-line queued" key={i}>
              Queued{n.agent ? ` for ${n.agent}` : ''}: {n.text}
              <button className="link-btn" title="Take it back into the box to edit" onClick={() => void api.call('task:unqueue', { repo, id, index: i, text: n.text }).then(() => setMsg(n.text), (e) => toast('error', e.message))}>edit</button>
              <button className="link-btn" title="Remove it from the queue" onClick={() => void api.call('task:unqueue', { repo, id, index: i, text: n.text }).catch((e) => toast('error', e.message))}>remove</button>
            </div>
          ))}
          <CommandMenu value={msg} commands={TASK_COMMANDS} agents={agents} onPick={setMsg} repo={repo} />
          <Composer
            allowWhileBusy
            value={msg}
            onChange={setMsg}
            onSubmit={sendFollowUp}
            busy={busy}
            onShiftTab={() => setPlanMode((m) => !m)}
            footer={
              <span className={`mode-hint ${planMode ? 'plan' : 'auto'}`}>
                {planMode ? '⏸ plan mode on: the agent proposes a plan and waits' : '⏵ edits on'}
                <span className="muted"> (shift+tab to cycle)</span>
              </span>
            }
            placeholder={busy ? `Note for after this step, /btw to ask on the side, @agent to pick who…` : task.status === 'merged' ? 'Keep working in this conversation… (/ for commands, @ for agents and files)' : `Reply to ${fixAgent || task.agent}… (/ for commands, @ for agents and files)`}
            chips={
              <>
              <ChipSelect
                value={fixAgent}
                icon="●"
                title="Who handles your follow-up (the writer resumes its own session)"
                options={[
                  { value: '', label: `${task.agent}${agents.find((a) => a.name === task.agent)?.usable === false ? ' (unavailable)' : ''}`, disabled: agents.find((a) => a.name === task.agent)?.usable === false },
                  ...agents.filter((a) => a.name !== task.agent).map((a) => ({ value: a.name, label: a.name, disabled: !a.usable })),
                ]}
                onChange={(v) => { setFixAgent(v); setModel(''); }}
              />
              <ChipSelect
                value={model}
                title="Model for your next reply"
                options={[
                  { value: '', label: target?.model ? `${target.model}` : 'Default model' },
                  ...((target?.models ?? []).filter((m) => m !== target?.model).map((m) => ({ value: m, label: m }))),
                  ...(model && !(target?.models ?? []).includes(model) && model !== target?.model ? [{ value: model, label: model }] : []),
                ]}
                onChange={setModel}
              />
              <ChipSelect
                value={effort}
                title="Effort for your next reply"
                options={[{ value: '', label: target?.effort ? `Effort: ${target.effort}` : 'Effort: default' }, ...['low', 'medium', 'high', 'xhigh', 'max'].filter((x) => x !== target?.effort).map((x) => ({ value: x, label: `Effort: ${x}` }))]}
                onChange={setEffort}
              />
              </>
            }
          />
        </div>
      )}
    </div>
  );
}

// ---------- right pane ----------

function DiffView({ text }: { text: string }) {
  const files = useMemo(() => {
    const parts: Array<{ name: string; lines: string[]; add: number; del: number }> = [];
    for (const line of text.split('\n')) {
      if (line.startsWith('diff --git')) {
        const m = / b\/(.*)$/.exec(line);
        parts.push({ name: m?.[1] ?? line, lines: [], add: 0, del: 0 });
        continue;
      }
      const cur = parts[parts.length - 1];
      if (!cur || /^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity|rename )/.test(line)) continue;
      cur.lines.push(line);
      if (line.startsWith('+')) cur.add++;
      else if (line.startsWith('-')) cur.del++;
    }
    return parts;
  }, [text]);
  if (!text.trim()) return <div className="pad muted">No changes yet.</div>;
  const add = files.reduce((s, f) => s + f.add, 0);
  const del = files.reduce((s, f) => s + f.del, 0);
  return (
    <div className="diff">
      <div className="diff-total muted">
        {files.length} file{files.length === 1 ? '' : 's'} changed · <span className="diff-add">+{add}</span> <span className="diff-del">−{del}</span>
      </div>
      {files.map((f, i) => (
        <details key={i} className="diff-file" open>
          <summary>
            <span className="diff-name">{f.name}</span>
            <span className="diff-add">+{f.add}</span>
            <span className="diff-del">−{f.del}</span>
          </summary>
          <pre>
            {f.lines.map((l, j) => (
              <div key={j} className={l.startsWith('@@') ? 'dl-hunk' : l.startsWith('+') ? 'dl-add' : l.startsWith('-') ? 'dl-del' : 'dl-ctx'}>
                {l || ' '}
              </div>
            ))}
          </pre>
        </details>
      ))}
    </div>
  );
}

function DetailsView({ task }: { task: TaskInfo }) {
  return (
    <div className="details">
      <h3>Status</h3>
      <div className="kv">
        <span>Writer</span>
        <span style={{ color: agentColor(task.agent) }}>{task.agent}</span>
        <span>Review</span>
        <span>{task.reviewText}</span>
        <span>Review mode</span>
        <span>{task.reviewMode}</span>
        <span>Branch</span>
        <span className="mono">{task.branch}</span>
        <span>Base</span>
        <span className="mono">
          {task.baseBranch} @ {task.baseSha.slice(0, 8)}
        </span>
        {task.planId !== null && (
          <>
            <span>Plan</span>
            <span>
              {task.planId} · step {task.planStep}
            </span>
          </>
        )}
        {task.dependsOn.length > 0 && (
          <>
            <span>Builds on</span>
            <span>#{task.dependsOn.join(', #')}</span>
          </>
        )}
        <span>Worktree</span>
        <span className="mono small">{task.worktree}</span>
      </div>
      {task.review && (
        <>
          <h3>{task.review.kind === 'self' ? `Self-check by ${task.review.agent}` : `Review by ${task.review.agent}`}</h3>
          <div className="card">
            <Markdown text={task.review.notes.replace(/\n?VERDICT:.*$/i, '')} />
          </div>
        </>
      )}
      <h3>Runs</h3>
      <table className="runs">
        <tbody>
          {task.runs.map((r) => (
            <tr key={r.n}>
              <td>{r.n}</td>
              <td>
                {r.kind}
                {r.resumed ? ' ↺' : ''}
              </td>
              <td style={{ color: agentColor(r.agent) }}>{r.agent}</td>
              <td className="muted">{duration(r.startedAt, r.endedAt)}</td>
              <td className={r.ok === undefined ? 'muted' : r.ok ? 'ok-text' : 'bad-text'}>{r.ok === undefined ? '…' : r.ok ? 'ok' : 'failed'}</td>
              <td className="muted">{r.costUsd !== undefined ? `$${r.costUsd.toFixed(3)}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function RightPane({ repo, id, pane, setPane }: { repo: string; id: number; pane: Exclude<Pane, null>; setPane: (p: Pane) => void }) {
  const [task, setTask] = useState<TaskInfo | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const t = await api.call<TaskInfo>('task:get', { repo, id });
        if (!alive) return;
        setTask(t);
        if (pane === 'changes' && t.status !== 'merged' && t.status !== 'rejected') setDiff(await api.call<string>('task:diff', { repo, id }));
      } catch (e: any) {
        if (alive) setDiff(`(${e.message})`);
      }
    };
    void load();
    const iv = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [repo, id, pane]);
  return (
    <aside className="right-pane">
      <div className="pane-tabs">
        <button className={`pane-tab ${pane === 'changes' ? 'active' : ''}`} onClick={() => setPane('changes')}>
          Changes
        </button>
        <button className={`pane-tab ${pane === 'details' ? 'active' : ''}`} onClick={() => setPane('details')}>
          Details
        </button>
        <button className={`pane-tab ${pane === 'browser' ? 'active' : ''}`} onClick={() => setPane('browser')}>
          Browser
        </button>
        <span className="spacer" />
        <button className="icon-btn" onClick={() => setPane(null)} title="Close (Esc)">
          ✕
        </button>
      </div>
      <div className="pane-body">
        {!task ? (
          <div className="pad muted">Loading…</div>
        ) : pane === 'changes' ? (
          task.status === 'merged' || task.status === 'rejected' ? (
            <div className="pad muted">This task is {task.status}; its worktree is gone.</div>
          ) : diff === null ? (
            <div className="pad muted">Loading…</div>
          ) : (
            <DiffView text={diff} />
          )
        ) : pane === 'browser' ? (
          <BrowserView repo={repo} id={id} />
        ) : (
          <DetailsView task={task} />
        )}
      </div>
    </aside>
  );
}

/** What the agents saw in their browser: the latest screenshot large, earlier ones below (newest first). */
function BrowserView({ repo, id }: { repo: string; id: number }) {
  const [shots, setShots] = useState<Array<{ path: string; at: string; run: string }> | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api.call<Array<{ path: string; at: string; run: string }>>('task:screens', { repo, id }).then((s) => { if (alive) setShots(s); }, () => {});
    void load();
    const iv = setInterval(load, 2000);
    return () => { alive = false; clearInterval(iv); };
  }, [repo, id]);
  const shown = pick ?? shots?.[0]?.path ?? null;
  useEffect(() => {
    if (!shown) return setSrc(null);
    let alive = true;
    void api.call<string | null>('attachments:read', { path: shown }).then((s) => { if (alive) setSrc(s); });
    return () => { alive = false; };
  }, [shown]);
  if (!shots) return <div className="pad muted">Loading…</div>;
  if (!shots.length)
    return (
      <div className="pad muted">
        No browser screenshots yet. Turn on <strong>Settings → Browser → Browser for agents</strong>, then ask an agent to open a page (for example your dev server) and take a screenshot.
      </div>
    );
  return (
    <div className="browser-view">
      {src && <img className="browser-shot" src={src} alt="Latest browser screenshot" />}
      <div className="muted small">{shots.find((s) => s.path === shown)?.run} · {new Date(shots.find((s) => s.path === shown)?.at ?? '').toLocaleTimeString()}</div>
      <div className="browser-list">
        {shots.slice(0, 30).map((s) => (
          <button key={s.path} className={`link-btn ${s.path === shown ? 'active' : ''}`} onClick={() => setPick(s.path)}>
            {new Date(s.at).toLocaleTimeString()} · {s.run}
          </button>
        ))}
      </div>
    </div>
  );
}

/** " (claude-haiku-5-5 · low)" for the run in progress, like Claude Code showing the model at work. */
function runLabel(task: TaskInfo): string {
  const r = [...task.runs].reverse().find((x) => !x.endedAt && x.agent === task.busy?.agent);
  const parts = [r?.model, r?.effort].filter(Boolean);
  return parts.length ? ` (${parts.join(' · ')})` : '';
}

/** Wrap a message so the agent plans instead of editing (Claude Code's plan mode). */
export function planRequest(text: string): string {
  return [
    'PLAN MODE: do not change any files and do not run commands that modify anything.',
    'Read and investigate as needed, then reply with a concise numbered plan for the request below and stop.',
    'I will reply to approve or adjust the plan before you make changes.',
    '',
    `Request: ${text}`,
  ].join(String.fromCharCode(10));
}

/** Size of the conversation the agent carried into its latest turn (like Claude Code's context readout). */
function contextOf(runs: TaskInfo['runs'], agents: AgentInfo[]): { agent: string; tokens: number; window: number | null } | null {
  // Only the last model call's context is a real measure; run totals add up every call and would overstate it.
  const r = [...runs].reverse().find((x) => x.kind === 'write' || x.kind === 'fix');
  if (!r?.contextTokens) return null;
  const tokens = r.contextTokens;
  const m = (r.model ?? agents.find((a) => a.name === r.agent)?.model ?? '').toLowerCase();
  const window = /\[1m\]/.test(m) ? 1_000_000 : /claude|opus|sonnet|haiku|fable/.test(m) ? 200_000 : null;
  return { agent: r.agent, tokens, window };
}
