/** Agent Foundry desktop app: Claude Code-style layout (sessions sidebar, conversation, side pane). */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme } from './theme.ts';
import { FindBar } from './find.tsx';
import { ShortcutHelp } from './shortcuts.tsx';
import { agentColor, ago, api, type Project, type TaskInfo } from './api.ts';
import { Delegations } from './delegations.tsx';
import { StatusDot } from './common.tsx';
import { NewSession } from './home.tsx';
import { LeadSession } from './lead.tsx';
import { AgentsPanel, MemoryPanel, PlansPanel, SettingsPanel, SpendPanel } from './panels.tsx';
import { RightPane, TaskSession, type Pane } from './session.tsx';
import type { TeamSetup } from './team.tsx';

type Selection =
  | { kind: 'new' }
  | { kind: 'task'; id: number }
  | { kind: 'lead' }
  | { kind: 'page'; page: 'plans' | 'settings' | 'agents' | 'spend' | 'memory' };

interface Toast {
  id: number;
  tone: 'ok' | 'error' | 'info';
  text: string;
}

let toastSeq = 0;

function subtitle(t: TaskInfo): { text: string; tone: string } {
  if (t.stopRequested) return { text: t.busy ? 'stopping…' : 'stopped', tone: 'muted' };
  if (t.busy) return { text: `${t.busy.kind === 'review' ? 'reviewing' : t.busy.kind === 'test' ? 'testing' : 'working'}…`, tone: 'warn' };
  if (t.status === 'running') return { text: 'starting…', tone: 'warn' };
  if (t.status === 'failed') return { text: 'failed', tone: 'bad' };
  if (t.status === 'merged') return { text: 'applied · ready for your next reply', tone: 'muted' };
  if (t.status === 'rejected') return { text: 'rejected', tone: 'muted' };
  if (t.gates.ok) return { text: 'ready for your next reply', tone: 'ok' };
  if (t.review?.verdict === 'changes') return { text: 'changes requested', tone: 'bad' };
  if (t.tests && !t.tests.passed) return { text: 'tests failing', tone: 'bad' };
  if (t.unmergedDeps.length) return { text: `waits on #${t.unmergedDeps.join(', #')}`, tone: 'muted' };
  return { text: t.gates.problems[0] ?? 'needs a look', tone: 'muted' };
}

function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [repo, setRepo] = useState<string | null>(null);
  const [sel, setSel] = useState<Selection>({ kind: 'new' });
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [search, setSearch] = useState('');
  const [pane, setPane] = useState<Pane>(null);
  const [sidebar, setSidebar] = useState(true);
  const [leadActive, setLeadActive] = useState(false);
  const [leadPending, setLeadPending] = useState<{ text: string; setup: TeamSetup | null } | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  /** Right-click menu on a session row, as in Claude Code's sidebar. */
  const [menu, setMenu] = useState<{ x: number; y: number; task: TaskInfo } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('click', close); window.removeEventListener('blur', close); window.removeEventListener('keydown', onKey); };
  }, [menu]);
  const searchRef = useRef<HTMLInputElement>(null);
  const repoRef = useRef(repo);
  repoRef.current = repo;

  const toast = useCallback((tone: Toast['tone'], text: string) => {
    const id = ++toastSeq;
    setToasts((t) => [...t.slice(-4), { id, tone, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'error' ? 12000 : 6000);
  }, []);
  // Components without a toast prop (e.g. the message box) post notices here.
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent).detail; if (d?.text) toast(d.tone ?? 'info', d.text); };
    window.addEventListener('foundry:toast', on);
    return () => window.removeEventListener('foundry:toast', on);
  }, [toast]);

  const loadProjects = useCallback(async () => {
    const list = await api.call<Project[]>('projects:list');
    setProjects(list);
    setRepo((cur) => cur ?? list.find((p) => p.initialized)?.path ?? null);
  }, []);

  useEffect(() => {
    void loadProjects();
    const offs = [
      api.on('foundry:notify', (n) => toast(n.tone, n.text)),
      api.on('foundry:task-created', (p) => {
        if (p.repo === repoRef.current) setSel({ kind: 'task', id: p.id });
      }),
      api.on('foundry:lead', (p) => {
        if (p.repo === repoRef.current) setLeadActive(Boolean(p.busy) || !(p.item.role === 'system' && /ended/.test(p.item.text)));
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [loadProjects, toast]);

  const refreshTasks = useCallback(async () => {
    if (!repo) return;
    try {
      setTasks(await api.call<TaskInfo[]>('tasks:list', { repo, all: true }));
      setLoaded(true);
    } catch (e: any) {
      toast('error', e.message);
    }
  }, [repo, toast]);

  useEffect(() => {
    void refreshTasks();
    const iv = setInterval(refreshTasks, 1500);
    return () => clearInterval(iv);
  }, [refreshTasks]);

  // Keyboard shortcuts, close to Claude Code's.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (e.ctrlKey && !e.shiftKey && k === 'n') {
        e.preventDefault();
        setSel({ kind: 'new' });
      } else if (e.ctrlKey && !e.shiftKey && k === 'k') {
        e.preventDefault();
        setSidebar(true);
        setTimeout(() => searchRef.current?.focus(), 0);
      } else if (e.ctrlKey && !e.shiftKey && k === 'b') {
        e.preventDefault();
        setSidebar((s) => !s);
      } else if (e.ctrlKey && e.shiftKey && k === 'd') {
        e.preventDefault();
        setPane((p) => (p === 'changes' ? null : 'changes'));
      } else if (k === 'escape' && pane && !(e.target instanceof HTMLTextAreaElement)) setPane(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pane]);

  useEffect(() => {
    if (!repo) return;
    try {
      const previous = JSON.parse(localStorage.getItem(`foundry.selection.${repo}`) ?? 'null');
      if (previous?.kind === 'lead' || (previous?.kind === 'task' && Number.isInteger(previous.id))) setSel(previous);
      else if (!previous) void api.call<TaskInfo[]>('tasks:list', { repo, all: true }).then((list) => {
        const latest = list.find((t) => !t.archived && t.status !== 'rejected');
        if (latest && repoRef.current === repo) setSel({ kind: 'task', id: latest.id });
      }, () => {});
    } catch { /* a missing or older selection starts on the home screen */ }
  }, [repo]);
  useEffect(() => { if (repo) localStorage.setItem(`foundry.selection.${repo}`, JSON.stringify(sel)); }, [repo, sel]);

  const project = projects.find((p) => p.path === repo);
  const open = tasks.filter((t) => !t.archived && t.status !== 'rejected');
  const closed = tasks.filter((t) => t.archived || t.status === 'rejected');
  const match = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (t: TaskInfo) => !q || `#${t.id} ${t.title} ${t.agent}`.toLowerCase().includes(q);
  }, [search]);
  const busyCount = open.filter((t) => t.busy || t.status === 'running').length;

  const switchProject = (path: string) => {
    setRepo(path);
    setTasks([]);
    setLoaded(false);
    setSel({ kind: 'new' });
    setPane(null);
  };

  /** Pick a folder to work in (like Claude Code's folder prompt); sets up git and .foundry/ if needed. */
  const chooseFolder = async (): Promise<string | null> => {
    try {
      let r = await api.call('projects:add');
      if (r.canceled) return null;
      if (r.needsGit || r.needsCommit) {
        const why = r.needsGit
          ? `${r.path}\nisn't a git repository yet.\n\nAgent Foundry gives every task its own git branch. Create a repository here and commit the current files?`
          : `${r.path}\nhas no commits yet.\n\nCommit the current files so tasks have a starting point?`;
        if (!confirm(why)) return null;
        const g = await api.call('projects:git-init', { path: r.path });
        r = await api.call('projects:add', { path: g.path });
      }
      if (r.needsInit) {
        if (!confirm(`Set up Agent Foundry in\n${r.path}?\n\nThis creates a .foundry/ folder (config + shared memory) in the repository.`)) return null;
        await api.call('projects:init', { path: r.path });
      }
      await loadProjects();
      switchProject(r.path);
      return r.path as string;
    } catch (e: any) {
      toast('error', e.message);
      return null;
    }
  };
  const addProject = () => void chooseFolder();
  const selectProject = (path: string) => {
    switchProject(path);
    void api.call('projects:touch', { path }).then(loadProjects);
  };

  const goNew = useCallback(() => setSel({ kind: 'new' }), []);
  const openTask = useCallback((id: number) => setSel({ kind: 'task', id }), []);
  const clearLeadPending = useCallback(() => setLeadPending(null), []);

  const page = (p: Extract<Selection, { kind: 'page' }>['page'], label: string, icon: string) => (
    <button className={`side-link ${sel.kind === 'page' && sel.page === p ? 'active' : ''}`} onClick={() => setSel({ kind: 'page', page: p })}>
      <span className="side-icon">{icon}</span>
      {label}
    </button>
  );

  const row = (t: TaskInfo) => {
    const sub = subtitle(t);
    return (
      <button
        key={t.id}
        className={`session-row ${sel.kind === 'task' && sel.id === t.id ? 'active' : ''}`}
        onClick={() => openTask(t.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, task: t });
        }}
        title={t.title}
      >
        <StatusDot task={t} />
        <div className="session-row-body">
          <div className="session-row-title">{t.title}</div>
          <div className="session-row-sub">
            <span style={{ color: agentColor(t.agent) }}>{t.agent}</span>
            {t.parentTaskId && <span className="muted">child of #{t.parentTaskId}</span>}
            <span className={`tone-${sub.tone}`}>{sub.text}</span>
            <span className="muted">{ago(t.updatedAt)}</span>
          </div>
        </div>
      </button>
    );
  };

  const showPane = sel.kind === 'task' && pane !== null && Boolean(repo);

  return (
    <div className={`app ${sidebar ? '' : 'no-sidebar'} ${showPane ? 'with-pane' : ''}`}>
      {sidebar && (
        <aside className="sidebar">
          <div className="side-top">
            <span className="brand">
              <span className="brand-mark">◆</span> Agent Foundry
            </span>
            {(busyCount > 0 || leadActive) && <button className="busy-pill" title="Stop all tasks and interrupt leads across open projects" onClick={() => {
              if (confirm('Stop all working tasks and interrupt leads across all open projects? Partial work is kept.')) void api.call('ops:stop-all').catch((e) => toast('error', e.message));
            }}>■ Stop all ({busyCount} working)</button>}
            <button className="icon-btn" title="Hide sidebar (Ctrl+B)" onClick={() => setSidebar(false)}>
              ⟨
            </button>
          </div>

          <button className="new-session" onClick={goNew} disabled={!repo}>
            <span>＋ New session</span>
            <span className="kbd">Ctrl+N</span>
          </button>

          <div className="project-picker">
            <select
              value={repo ?? ''}
              onChange={(e) => {
                if (e.target.value === '__add') addProject();
                else selectProject(e.target.value);
              }}
            >
              {!repo && <option value="">Choose a project…</option>}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.name} {p.exists ? `· ${p.branch}` : '· missing'}
                </option>
              ))}
              <option value="__add">＋ Add project…</option>
            </select>
          </div>

          {repo && (
            <>
              <input ref={searchRef} className="side-search" placeholder="Search sessions   Ctrl+K" value={search} onChange={(e) => setSearch(e.target.value)} />
              <div className="side-scroll">
                <button className={`session-row lead-row ${sel.kind === 'lead' ? 'active' : ''}`} onClick={() => setSel({ kind: 'lead' })}>
                  <span className={`lead-dot ${leadActive ? 'on' : ''}`}>✦</span>
                  <div className="session-row-body">
                    <div className="session-row-title">Lead</div>
                    <div className="session-row-sub muted">Your selected lead coordinates the team</div>
                  </div>
                </button>

                <div className="side-section">Sessions</div>
                {loaded && open.filter(match).length === 0 && <div className="muted small side-empty">No open sessions. Ctrl+N to start one.</div>}
                {byDay(open.filter(match)).map(([label, list]) => (
                  <React.Fragment key={label}>
                    <div className="side-day">{label}</div>
                    {list.map(row)}
                  </React.Fragment>
                ))}

                {closed.length > 0 && (
                  <>
                    <button className="side-section toggle-section" onClick={() => setShowClosed((s) => !s)}>
                      {showClosed ? '▾' : '▸'} Archived ({closed.length})
                    </button>
                    {showClosed && closed.filter(match).map(row)}
                  </>
                )}
              </div>
              <div className="side-footer">
                {page('plans', 'Plans', '☰')}
                {page('agents', 'Agents', '◎')}
                {page('spend', 'Usage', '$')}
                {page('memory', 'Memory', '✎')}
                {page('settings', 'Settings', '⚙')}
              </div>
            </>
          )}
        </aside>
      )}

      <main className="main">
        {repo && <Delegations key={repo} repo={repo} openTask={openTask} toast={toast} />}
        {!sidebar && (
          <button className="show-sidebar icon-btn" title="Show sidebar (Ctrl+B)" onClick={() => setSidebar(true)}>
            ⟩
          </button>
        )}
        {!repo || !project || sel.kind === 'new' ? (
          <NewSession
            repo={project ? repo : null}
            projects={projects}
            toast={toast}
            onSelectProject={selectProject}
            onChooseFolder={chooseFolder}
            onLead={(text, setup) => {
              setLeadPending({ text, setup });
              setSel({ kind: 'lead' });
            }}
          />
        ) : sel.kind === 'task' ? (
          <TaskSession key={`${repo}-${sel.id}`} repo={repo} id={sel.id} toast={toast} pane={pane} setPane={setPane} onGone={goNew} />
        ) : sel.kind === 'lead' ? (
          <LeadSession repo={repo} toast={toast} pending={leadPending} clearPending={clearLeadPending} openTask={openTask} />
        ) : sel.page === 'plans' ? (
          <PlansPanel repo={repo} toast={toast} openTask={openTask} />
        ) : sel.page === 'settings' ? (
          <SettingsPanel repo={repo} toast={toast} />
        ) : sel.page === 'agents' ? (
          <AgentsPanel repo={repo} toast={toast} />
        ) : sel.page === 'spend' ? (
          <SpendPanel repo={repo} />
        ) : (
          <MemoryPanel repo={repo} toast={toast} />
        )}
      </main>

      {showPane && sel.kind === 'task' && pane && repo && <RightPane repo={repo} id={sel.id} pane={pane} setPane={setPane} />}

      {menu && repo && (
        <div className="context-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => {
            // Electron has no prompt(): open the session and start its inline title edit.
            const t = menu.task; setMenu(null);
            openTask(t.id);
            setTimeout(() => window.dispatchEvent(new CustomEvent('foundry:rename', { detail: t.id })), 300);
          }}>Rename</button>
          <button onClick={() => {
            const t = menu.task; setMenu(null);
            void api.call('task:action', { repo, id: t.id, action: 'archive' }).then((m) => { toast('info', String(m)); void refreshTasks(); }, (e) => toast('error', e.message));
          }}>Archive</button>
          <button onClick={() => {
            const t = menu.task; setMenu(null);
            void api.call('open:path', { path: t.worktree, where: 'folder' }).catch((e) => toast('error', e.message));
          }}>Open folder</button>
          <button onClick={() => {
            const t = menu.task; setMenu(null);
            void navigator.clipboard.writeText(t.branch).then(() => toast('info', `Copied ${t.branch}`));
          }}>Copy branch name</button>
        </div>
      )}
      <FindBar />
      <ShortcutHelp />
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`} onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Sessions grouped by when they last changed, like Claude Code's sidebar (working sessions stay on top). */
function byDay(tasks: TaskInfo[]): Array<[string, TaskInfo[]]> {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const day = 24 * 3600 * 1000;
  const label = (t: TaskInfo) => {
    if (t.busy || t.operation || t.status === 'running') return 'Working';
    const at = new Date(t.updatedAt).getTime();
    if (at >= startOfToday.getTime()) return 'Today';
    if (at >= startOfToday.getTime() - day) return 'Yesterday';
    if (at >= startOfToday.getTime() - 6 * day) return 'Previous 7 days';
    return 'Older';
  };
  const order = ['Working', 'Today', 'Yesterday', 'Previous 7 days', 'Older'];
  const groups = new Map<string, TaskInfo[]>();
  for (const t of tasks) {
    const l = label(t);
    groups.set(l, [...(groups.get(l) ?? []), t]);
  }
  return order.filter((l) => groups.has(l)).map((l) => [l, groups.get(l)!.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))]);
}

applyTheme();
// Dropping a file outside the message box does nothing (instead of the browser opening it).
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());
createRoot(document.getElementById('root')!).render(<App />);
