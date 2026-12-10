/** Team setup: pick the lead, workers, models, effort, routing and review for a session, with usage made explicit. */
import React, { useEffect, useMemo, useState } from 'react';
import { agentColor, api } from './api.ts';

export interface Billing {
  type: 'plan' | 'api';
  label: string;
  note: string;
}

export interface TeamAgent {
  name: string;
  kind: string;
  model: string | null;
  effort: string | null;
  models: string[];
  enabled: boolean;
  usable: boolean;
  reason: string | null;
  billing: Billing;
  pricing: { inputPerMTok: number; outputPerMTok: number } | null;
}

export interface TeamOptions {
  agents: TeamAgent[];
  config: {
    team?: { helperJobs?: Record<string, string>; delegationLevel?: number; maximizePlanCredits?: boolean };
    planner: string;
    defaultAgent: string;
    defaultReviewer: string;
    reviewMode: 'cross' | 'self' | 'none';
    maxFixRounds: number;
    routing: Record<string, string>;
    testCommand: string | null;
  };
  kinds: Record<string, string>;
  presets: Record<string, TeamSetup>;
}

/** A session's team. `overrides` holds only what differs from the project's settings. */
export interface TeamSetup {
  name?: string;
  mode: 'task' | 'lead';
  lead: { agent?: string; model: string; effort: string };
  writer: string;
  overrides: {
    planner?: string;
    team?: { helperJobs?: Record<string, string>; delegationLevel?: number; maximizePlanCredits?: boolean };
    agents?: Record<string, { enabled?: boolean; model?: string; effort?: string }>;
    routing?: Record<string, string>;
    defaultAgent?: string;
    defaultReviewer?: string;
    reviewMode?: 'cross' | 'self' | 'none';
    maxFixRounds?: number;
  };
}

const LEAD_MODELS = [
  { value: 'opus', label: 'Opus 5.5', hint: 'Balanced; the default lead.' },
  { value: 'fable', label: 'Fable 5.2', hint: 'Strongest planner; uses about twice as much of your Claude plan as Opus.' },
  { value: 'sonnet', label: 'Sonnet 5.5', hint: 'Lighter and faster; uses less of your plan.' },
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function BillingBadge({ b }: { b: Billing }) {
  return (
    <span className={`billing billing-${b.type}`} title={b.note}>
      {b.type === 'api' ? '$ ' : ''}
      {b.label}
    </span>
  );
}

/** A short label for the chip once a setup is chosen. */
export function setupLabel(s: TeamSetup): string {
  if (s.name) return `★ ${s.name}`;
  if (s.mode === 'lead') return `Custom team · ${LEAD_MODELS.find((m) => m.value === s.lead.model)?.label ?? s.lead.model}`;
  return `Custom · ${s.writer}`;
}

export function TeamSetupDialog({
  repo,
  initial,
  onApply,
  onClose,
  toast,
}: {
  repo: string;
  initial: TeamSetup | null;
  onApply: (s: TeamSetup) => void;
  onClose: () => void;
  toast: (tone: 'ok' | 'error' | 'info', text: string) => void;
}) {
  const [opts, setOpts] = useState<TeamOptions | null>(null);
  const [mode, setMode] = useState<'task' | 'lead'>(initial?.mode ?? 'lead');
  const [leadAgent, setLeadAgent] = useState(initial?.lead.agent ?? 'claude');
  const [jobs, setJobs] = useState<Record<string, string>>({});
  const [delegationLevel, setDelegationLevel] = useState(2);
  const [maximizePlanCredits, setMaximizePlanCredits] = useState(false);
  const [leadModel, setLeadModel] = useState(initial?.lead.model ?? 'opus');
  const [leadEffort, setLeadEffort] = useState(initial?.lead.effort ?? 'medium');
  const [agents, setAgents] = useState<Record<string, { enabled: boolean; model: string; effort: string }>>({});
  const [writer, setWriter] = useState('');
  const [routing, setRouting] = useState<Record<string, string>>({});
  const [reviewMode, setReviewMode] = useState<'cross' | 'self' | 'none'>('cross');
  const [reviewer, setReviewer] = useState('');
  const [rounds, setRounds] = useState(2);
  const [presetName, setPresetName] = useState(initial?.name ?? '');

  useEffect(() => {
    api.call<TeamOptions>('team:options', { repo }).then((o) => {
      setOpts(o);
      const ov = initial?.overrides ?? {};
      const selected = initial?.lead.agent ?? ov.planner ?? o.config.planner;
      setLeadAgent(selected);
      if (!initial) setLeadModel(o.agents.find((a) => a.name === selected)?.model ?? '');
      const policy = ov.team ?? o.config.team;
      setJobs(policy?.helperJobs ?? {});
      setDelegationLevel(policy?.delegationLevel ?? 2);
      setMaximizePlanCredits(policy?.maximizePlanCredits ?? false);
      const a: Record<string, { enabled: boolean; model: string; effort: string }> = {};
      for (const ag of o.agents) {
        const x = ov.agents?.[ag.name] ?? {};
        a[ag.name] = { enabled: x.enabled ?? ag.enabled, model: x.model ?? ag.model ?? '', effort: x.effort ?? ag.effort ?? '' };
      }
      setAgents(a);
      setWriter(initial?.writer ?? ov.defaultAgent ?? o.config.defaultAgent);
      setRouting({ ...o.config.routing, ...ov.routing });
      setReviewMode(ov.reviewMode ?? o.config.reviewMode);
      setReviewer(ov.defaultReviewer ?? o.config.defaultReviewer);
      setRounds(ov.maxFixRounds ?? o.config.maxFixRounds);
    }, (e) => toast('error', e.message));
  }, [repo]);

  const byName = useMemo(() => Object.fromEntries((opts?.agents ?? []).map((a) => [a.name, a])), [opts]);
  if (!opts) return null;

  const enabledNames = opts.agents.filter((a) => agents[a.name]?.enabled && a.usable).map((a) => a.name);
  const billingFor = (n: string) => byName[n]?.billing;

  /** Only what differs from the project's settings goes into the setup. */
  const build = (): TeamSetup => {
    const ov: TeamSetup['overrides'] = {};
    for (const ag of opts.agents) {
      const cur = agents[ag.name];
      const diff: { enabled?: boolean; model?: string; effort?: string } = {};
      if (cur.enabled !== ag.enabled) diff.enabled = cur.enabled;
      if ((cur.model || null) !== (ag.model || null) && cur.model) diff.model = cur.model;
      if ((cur.effort || null) !== (ag.effort || null) && cur.effort) diff.effort = cur.effort;
      if (Object.keys(diff).length) (ov.agents ??= {})[ag.name] = diff;
    }
    if (mode === 'task' && writer !== opts.config.defaultAgent) ov.defaultAgent = writer;
    ov.team = { helperJobs: jobs, delegationLevel, maximizePlanCredits };
    if (mode === 'lead') {
      ov.planner = leadAgent;
      const model = leadModel === 'opus' ? 'claude-opus-5-5' : leadModel === 'fable' ? 'claude-fable-5-2' : leadModel === 'sonnet' ? 'claude-sonnet-5-5' : leadModel;
      (ov.agents ??= {})[leadAgent] = { ...ov.agents?.[leadAgent], ...(model ? { model } : {}), effort: leadEffort };
      const r = Object.fromEntries(Object.entries(routing).filter(([k, v]) => v !== opts.config.routing[k]));
      if (Object.keys(r).length) ov.routing = r;
    }
    if (reviewMode !== opts.config.reviewMode) ov.reviewMode = reviewMode;
    if (reviewer !== opts.config.defaultReviewer) ov.defaultReviewer = reviewer;
    if (rounds !== opts.config.maxFixRounds) ov.maxFixRounds = rounds;
    return { mode, lead: { agent: leadAgent, model: leadModel, effort: leadEffort }, writer, overrides: ov };
  };

  // ---------- usage summary ----------
  const runLine = (who: string) => {
    const b = billingFor(who);
    return (
      <>
        <strong style={{ color: agentColor(who) }}>{who}</strong> {b && <BillingBadge b={b} />}
      </>
    );
  };
  const reviewText =
    reviewMode === 'cross' ? (
      <>+ 1 review run by {runLine(reviewer)} per round</>
    ) : reviewMode === 'self' ? (
      <>no extra review run: the writer checks its own work in the same turn</>
    ) : (
      <>no review, tests only</>
    );
  const apiAgents = [...new Set(mode === 'lead' ? enabledNames : [writer, ...(reviewMode === 'cross' ? [reviewer] : [])])].filter((n) => billingFor(n)?.type === 'api');

  const leadProblem = mode === 'lead' && !enabledNames.includes(leadAgent) ? `lead ${leadAgent} is turned off or unavailable` : null;
  const writerProblem = mode === 'task' && !enabledNames.includes(writer) ? `${writer} is turned off or unavailable` : null;
  const reviewerProblem = reviewMode === 'cross' && !enabledNames.includes(reviewer) ? `reviewer ${reviewer} is turned off or unavailable` : null;

  const savePreset = async () => {
    const name = presetName.trim();
    if (!name) return toast('error', 'Give the preset a name.');
    const s = { ...build(), name };
    await api.call('team:presets:save', { name, setup: s });
    toast('ok', `Saved preset “${name}”. It's now in the session chip.`);
    onApply(s);
  };
  const makeDefault = async () => {
    const s = build();
    if (!confirm('Make this the project default?\n\nTeam roles, routing and review settings are written to .foundry/config.json; agent models and efforts go to wherever they are set now (your user config or the repo).')) return;
    const wrote: string[] = await api.call('team:save-default', { repo, overrides: s.mode === 'task' ? { ...s.overrides, defaultAgent: s.writer } : s.overrides });
    toast('ok', wrote.length ? `Saved to ${wrote.join(' and ')}.` : 'Nothing changed.');
    onApply({ ...s, overrides: {} });
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal team-modal">
        <header className="modal-head">
          <h2>Team setup</h2>
          <button className="icon-btn" onClick={onClose} title="Close">
            ✕
          </button>
        </header>
        <div className="modal-body">
          <div className="segmented">
            <button className={mode === 'task' ? 'on' : ''} onClick={() => setMode('task')}>
              Single agent
              <span>one agent does the task</span>
            </button>
            <button className={mode === 'lead' ? 'on' : ''} onClick={() => setMode('lead')}>
              Team with a lead
              <span>the lead splits work across agents</span>
            </button>
          </div>

          {mode === 'lead' && (
            <section>
              <h3>Lead</h3>
              <div className="team-row">
                <select value={leadAgent} onChange={(e) => {
                  const a = byName[e.target.value]; setLeadAgent(a.name); setLeadModel(agents[a.name]?.model ?? a.model ?? ''); setLeadEffort(agents[a.name]?.effort ?? a.effort ?? 'medium');
                }}>
                  {opts.agents.map((a) => <option key={a.name} value={a.name} disabled={!enabledNames.includes(a.name)}>{a.name}</option>)}
                </select>
                <input list="lead-models" value={leadModel} onChange={(e) => setLeadModel(e.target.value)} placeholder="Lead model" />
                <datalist id="lead-models">{(byName[leadAgent]?.models ?? []).map((m) => <option key={m} value={m} />)}</datalist>
                <select value={leadEffort} onChange={(e) => setLeadEffort(e.target.value)}>
                  {EFFORTS.slice(0, 4).map((x) => (
                    <option key={x} value={x}>
                      effort {x}
                    </option>
                  ))}
                </select>
                {byName[leadAgent] && <BillingBadge b={byName[leadAgent].billing} />}
              </div>
              <div className="hint">{LEAD_MODELS.find((m) => m.value === leadModel)?.hint} Higher effort means more thinking and more usage.</div>
            </section>
          )}

          <section>
            <h3>{mode === 'lead' ? 'Workers' : 'Agent'}</h3>
            <div className="team-table">
              <div className="team-th">{mode === 'lead' ? 'Use' : 'Writer'}</div>
              <div className="team-th">Agent / job</div>
              <div className="team-th">Model</div>
              <div className="team-th">Effort</div>
              <div className="team-th">Paid by</div>
              {opts.agents.map((ag) => {
                const cur = agents[ag.name] ?? { enabled: true, model: '', effort: '' };
                const set = (patch: Partial<typeof cur>) => setAgents((a) => ({ ...a, [ag.name]: { ...cur, ...patch } }));
                return (
                  <React.Fragment key={ag.name}>
                    <div>
                      {mode === 'lead' ? (
                        <input type="checkbox" checked={cur.enabled} disabled={!ag.usable} onChange={(e) => set({ enabled: e.target.checked })} />
                      ) : (
                        <input
                          type="radio"
                          name="writer"
                          checked={writer === ag.name}
                          disabled={!ag.usable}
                          onChange={() => {
                            setWriter(ag.name);
                            set({ enabled: true });
                          }}
                        />
                      )}
                    </div>
                    <div className={ag.usable ? '' : 'muted'} title={ag.reason ?? ''}>
                      <strong style={{ color: agentColor(ag.name) }}>{ag.name}</strong>
                      {mode === 'lead' && <div>
                        <select value={jobs[ag.name] ? 'specific' : 'auto'} disabled={!cur.enabled} onChange={(e) => setJobs((j) => ({ ...j, [ag.name]: e.target.value === 'specific' ? 'Describe the job' : '' }))}>
                          <option value="auto">Auto</option><option value="specific">Specific job</option>
                        </select>
                        {jobs[ag.name] && <input aria-label={`${ag.name} specific job`} value={jobs[ag.name]} onChange={(e) => setJobs((j) => ({ ...j, [ag.name]: e.target.value }))} />}
                      </div>}
                      {!ag.usable && <div className="small bad-text">{ag.reason}</div>}
                    </div>
                    <div>
                      <input list={`models-${ag.name}`} value={cur.model} placeholder="(default)" onChange={(e) => set({ model: e.target.value })} />
                      <datalist id={`models-${ag.name}`}>
                        {ag.models.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                    </div>
                    <div>
                      <select value={cur.effort} onChange={(e) => set({ effort: e.target.value })}>
                        <option value="">(default)</option>
                        {EFFORTS.map((x) => (
                          <option key={x} value={x}>
                            {x}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <BillingBadge b={ag.billing} />
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          </section>

          {mode === 'lead' && (
            <section>
              <h3>Delegation</h3>
              <label>Level {delegationLevel}: {['Do it yourself', 'Delegate sparingly', 'Balanced', 'Delegate almost everything'][delegationLevel]}
                <input type="range" min="0" max="3" step="1" value={delegationLevel} onChange={(e) => setDelegationLevel(Number(e.target.value))} />
              </label>
              <label><input type="checkbox" checked={maximizePlanCredits} onChange={(e) => setMaximizePlanCredits(e.target.checked)} /> Maximize plan credits</label>
              <div className="hint">Prefer subscription helpers; API helpers are reserved for work plan agents cannot reasonably handle. Every worker-requested child still needs GUI approval.</div>
              <h3>Routing</h3>
              <div className="hint">Which worker the lead should use for each kind of task. Only workers that are turned on are offered.</div>
              <div className="routing-grid">
                {Object.entries(opts.kinds).map(([kind, desc]) => (
                  <label key={kind} title={desc}>
                    <span>{kind}</span>
                    <select value={routing[kind] ?? ''} onChange={(e) => setRouting((r) => ({ ...r, [kind]: e.target.value }))}>
                      {enabledNames.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                      {routing[kind] && !enabledNames.includes(routing[kind]) && <option value={routing[kind]}>{routing[kind]} (off)</option>}
                    </select>
                  </label>
                ))}
              </div>
            </section>
          )}

          <section>
            <h3>Review</h3>
            <div className="team-row">
              <select value={reviewMode} onChange={(e) => setReviewMode(e.target.value as any)}>
                <option value="cross">cross: another agent reviews</option>
                <option value="self">self: the writer checks itself</option>
                <option value="none">none: tests only</option>
              </select>
              {reviewMode === 'cross' && (
                <select value={reviewer} onChange={(e) => setReviewer(e.target.value)}>
                  {opts.agents.map((a) => (
                    <option key={a.name} value={a.name} disabled={!a.usable}>
                      reviewer: {a.name}
                    </option>
                  ))}
                </select>
              )}
              <select value={rounds} onChange={(e) => setRounds(Number(e.target.value))}>
                {[0, 1, 2, 3].map((n) => (
                  <option key={n} value={n}>
                    {n} fix round{n === 1 ? '' : 's'}
                  </option>
                ))}
              </select>
            </div>
          </section>

          <section className="usage-box">
            <h3>What this uses</h3>
            {mode === 'lead' && (
              <div>
                • The lead (<strong>{leadAgent} · {leadModel}</strong>, effort {leadEffort}) {byName[leadAgent] && <BillingBadge b={byName[leadAgent].billing} />} while it reads the code,
                plans and coordinates. Then each task it delegates costs:
              </div>
            )}
            <div>
              • 1 build run by {mode === 'task' ? runLine(writer) : <>the routed worker ({Object.entries(routing).filter(([, v]) => enabledNames.includes(v)).map(([k, v]) => `${k}→${v}`).join(', ')})</>}
            </div>
            <div>• tests run locally{opts.config.testCommand ? ` (${opts.config.testCommand})` : ''}: no AI usage</div>
            <div>• {reviewText}</div>
            <div>
              • up to {rounds} fix round{rounds === 1 ? '' : 's'} if review or tests fail, each another build run{reviewMode === 'cross' ? ' plus a review' : ''}
            </div>
            {mode === 'lead' && <div>• Delegation: {delegationLevel}/3. {maximizePlanCredits ? 'Prefer plan-billed helpers; avoid API spending unless needed.' : 'Use enabled helpers according to routing and their assigned jobs.'}</div>}
            {apiAgents.length > 0 && <div className="warn-text">$ {apiAgents.join(', ')} {apiAgents.length > 1 ? 'are' : 'is'} billed per token from your API balance.</div>}
            <div className="muted small">Plan-billed agents count against your subscription limits (no per-run charge). See Usage in the sidebar for today’s tokens per agent.</div>
            {(leadProblem || writerProblem || reviewerProblem) && <div className="bad-text">⚠ {leadProblem ?? writerProblem ?? reviewerProblem}</div>}
          </section>
        </div>
        <footer className="modal-foot">
          <input className="preset-name" placeholder="Preset name (optional)" value={presetName} onChange={(e) => setPresetName(e.target.value)} />
          <button className="btn" onClick={savePreset} title="Save as a named preset in the session chip">
            Save preset
          </button>
          <button className="btn" onClick={makeDefault} title="Write to this project's settings">
            Make project default
          </button>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={Boolean(leadProblem || writerProblem || reviewerProblem)} onClick={() => onApply(build())}>
            Use for this session
          </button>
        </footer>
      </div>
    </div>
  );
}
