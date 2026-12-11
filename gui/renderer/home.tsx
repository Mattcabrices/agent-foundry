/** New session: a centered prompt with chips, like Claude Code's home screen. */
import React, { useEffect, useState } from 'react';
import { api, type AgentInfo, type Project } from './api.ts';
import { ChipSelect, Composer } from './common.tsx';
import { CommandMenu } from './commands.tsx';
import { setupLabel, TeamSetupDialog, type TeamSetup } from './team.tsx';

type ToastFn = (tone: 'ok' | 'error' | 'info', text: string) => void;

export function NewSession({
  repo,
  projects,
  toast,
  onLead,
  onSelectProject,
  onChooseFolder,
}: {
  repo: string | null;
  projects: Project[];
  toast: ToastFn;
  onLead: (text: string, setup: TeamSetup | null) => void;
  onSelectProject: (path: string) => void;
  onChooseFolder: () => Promise<string | null>;
}) {
  const [text, setText] = useState('');
  const [mode, setMode] = useState<'task' | 'lead'>('task');
  /** A custom or preset team setup for this session; null = the project's settings. */
  const [setup, setSetup] = useState<TeamSetup | null>(null);
  const [presets, setPresets] = useState<Record<string, TeamSetup>>({});
  const [dialog, setDialog] = useState(false);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agent, setAgent] = useState('');
  const [flow, setFlow] = useState<'auto' | 'run' | 'plan'>('auto');
  const [review, setReview] = useState<'' | 'cross' | 'self' | 'none'>('');
  const [defaults, setDefaults] = useState<{ defaultAgent: string; defaultReviewer: string; reviewMode: string; testCommand: string | null } | null>(null);
  const [sending, setSending] = useState(false);
  const [autoMerge, setAutoMerge] = useState(false);
  useEffect(() => { void api.call<boolean>('tasks:autoMerge', {}).then(setAutoMerge, () => {}); }, []);

  const loadPresets = () => api.call('team:options', { repo }).then((o) => setPresets(o.presets ?? {}), () => {});
  useEffect(() => {
    if (!repo) return;
    api.call<AgentInfo[]>('agents:list', { repo }).then(setAgents, () => {});
    api.call('config:summary', { repo }).then(setDefaults, () => {});
    void loadPresets();
  }, [repo]);
  const projectName = projects.find((p) => p.path === repo)?.name;
  const effectiveMode = setup?.mode ?? mode;

  const submit = async () => {
    const t = text.trim();
    if (!t) return;
    // Like Claude Code: no workspace yet, so ask for one first.
    const target = repo ?? (await onChooseFolder());
    if (!target) return;
    if (effectiveMode === 'lead') {
      setText('');
      onLead(t, setup);
      return;
    }
    setSending(true);
    try {
      const overrides = setup?.overrides;
      if (flow === 'plan') {
        await api.call('plans:create', { repo: target, request: t, run: false, overrides });
        toast('info', 'Planning… the plan appears under Plans.');
      } else {
        await api.call('task:start', {
          repo: target,
          prompt: t,
          agent: setup ? setup.writer : agent || undefined,
          auto: flow === 'auto',
          reviewMode: setup ? undefined : review || undefined,
          overrides,
        });
      }
      setText('');
    } catch (e: any) {
      toast('error', e.message);
    } finally {
      setSending(false);
    }
  };

  // The mode chip: project defaults, saved presets, or a custom setup (opens the Team setup panel).
  const modeValue = setup ? (setup.name ? `preset:${setup.name}` : 'custom') : mode;
  const modeOptions = [
    { value: 'task', label: 'Single agent' },
    { value: 'lead', label: 'Team (lead)' },
    ...Object.keys(presets).map((n) => ({ value: `preset:${n}`, label: `★ ${n}` })),
    ...(setup && !setup.name ? [{ value: 'custom', label: setupLabel(setup) }] : []),
    { value: '__configure', label: 'Custom setup…' },
  ];
  const onMode = (v: string) => {
    if (v === '__configure') return setDialog(true);
    if (v.startsWith('preset:')) {
      const p = presets[v.slice(7)];
      if (p) setSetup({ ...p, name: v.slice(7) });
      return;
    }
    if (v === 'custom') return;
    setSetup(null);
    setMode(v as 'task' | 'lead');
  };

  const chips = (
    <>
      <ChipSelect
        value={repo ?? '__none'}
        icon="📁"
        title="Folder (workspace) this session works in"
        options={[
          ...(repo ? [] : [{ value: '__none', label: 'Choose a folder…' }]),
          ...projects.filter((p) => p.exists).map((p) => ({ value: p.path, label: `${p.name}${p.branch ? ` · ${p.branch}` : ''}` })),
          { value: '__browse', label: repo ? 'Choose another folder…' : 'Browse…' },
        ]}
        onChange={(v) => {
          if (v === '__browse') void onChooseFolder();
          else if (v !== '__none') onSelectProject(v);
        }}
      />
      <ChipSelect
        value={modeValue}
        icon={effectiveMode === 'lead' ? '✦' : '●'}
        title="Who works on it: one agent, a lead-run team, a saved preset, or a custom setup"
        options={modeOptions}
        onChange={onMode}
      />
      {repo && (
        <button className="chip-btn" onClick={() => setDialog(true)} title="Customize the team: models, effort, routing, review (and see what it uses)">
          ⚙ {setup ? 'Edit setup' : 'Customize'}
        </button>
      )}
      {effectiveMode === 'task' && (
        <>
          {!setup && (
            <ChipSelect
              value={agent}
              title="Agent"
              options={[
                { value: '', label: `${defaults?.defaultAgent ?? 'default'} (default)` },
                ...agents.map((a) => ({ value: a.name, label: `${a.name}${a.model ? ` · ${a.model}` : ''}`, disabled: !a.usable })),
              ]}
              onChange={setAgent}
            />
          )}
          <ChipSelect
            value={flow}
            title="Flow"
            options={[
              { value: 'auto', label: 'Build → test → review' },
              { value: 'run', label: 'Build only' },
              { value: 'plan', label: 'Plan into tasks' },
            ]}
            onChange={setFlow}
          />
          {flow !== 'plan' && !setup && (
            <ChipSelect
              value={review}
              title="Review mode"
              options={[
                { value: '', label: `Review: ${defaults?.reviewMode ?? 'cross'}` },
                { value: 'cross', label: 'Review: cross (another agent)' },
                { value: 'self', label: 'Review: self (same turn)' },
                { value: 'none', label: 'Review: none (tests only)' },
              ]}
              onChange={setReview}
            />
          )}
        </>
      )}
    </>
  );

  return (
    <div className="home">
      <div className="home-inner">
        <div className="home-mark">◆</div>
        <h1>{projectName ? `What should we build in ${projectName}?` : 'What should we build?'}</h1>
        <p className="muted">
          {!repo
            ? 'Pick the folder to work in with the 📁 chip below, or just type: you will be asked for one when you send.'
            : effectiveMode === 'lead'
              ? 'The lead reads the code, splits the work and hands pieces to the other agents. You merge the results.'
              : autoMerge
                ? 'The agent works in its own branch and worktree. Once it passes its tests and review it is applied to your branch automatically.'
                : 'The agent works in its own branch and worktree. It gets tested and reviewed, then you merge it.'}
        </p>
        <CommandMenu value={text} commands={[]} agents={[]} onPick={setText} repo={repo ?? undefined} />
        <Composer
          large
          autoFocus
          onShiftTab={effectiveMode === 'task' ? () => setFlow((f) => (f === 'auto' ? 'run' : f === 'run' ? 'plan' : 'auto')) : undefined}
          footer={
            effectiveMode === 'task' ? (
              <span className={`mode-hint ${flow}`}>
                {flow === 'auto' ? '⏵ build → test → review' : flow === 'run' ? '⏵⏵ build only, no checks' : '⏸ plan mode: splits the work into tasks first'}
                <span className="muted"> (shift+tab to cycle)</span>
              </span>
            ) : null
          }
          value={text}
          onChange={setText}
          onSubmit={submit}
          busy={sending}
          placeholder={effectiveMode === 'lead' ? 'Describe the feature or fix for the team…' : 'Describe the change: what, where, and how to know it’s done…'}
          chips={chips}
        />
        <div className="home-hint muted small">
          Enter to send · Shift+Enter for a new line · Ctrl+/ for shortcuts{defaults?.testCommand ? ` · tests: ${defaults.testCommand}` : ''} · ⚙ Customize shows what each choice uses
        </div>
      </div>
      {dialog && repo && (
        <TeamSetupDialog
          repo={repo}
          initial={setup ?? (mode === 'lead' ? null : { mode: 'task', lead: { model: 'opus', effort: 'medium' }, writer: agent || defaults?.defaultAgent || '', overrides: {} })}
          toast={toast}
          onClose={() => setDialog(false)}
          onApply={(s) => {
            setDialog(false);
            setSetup(Object.keys(s.overrides).length || s.name || s.mode === 'lead' ? s : null);
            setMode(s.mode);
            void loadPresets();
          }}
        />
      )}
    </div>
  );
}
