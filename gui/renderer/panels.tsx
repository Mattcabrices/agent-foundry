/** Pages: plans, settings, agents, spend and shared memory. */
import React, { useEffect, useMemo, useState } from 'react';
import { agentColor, api, type AgentInfo } from './api.ts';
import { AutomationToggles } from './delegations.tsx';
import { setThemeChoice, themeChoice, type ThemeChoice } from './theme.ts';
import { Markdown } from './markdown.tsx';

type ToastFn = (tone: 'ok' | 'error' | 'info', text: string) => void;

// ---------- plans ----------

export function PlansPanel({ repo, toast, openTask }: { repo: string; toast: ToastFn; openTask: (id: number) => void }) {
  const [plans, setPlans] = useState<any[]>([]);
  const [request, setRequest] = useState('');
  const [runNow, setRunNow] = useState(false);

  useEffect(() => {
    const load = () => api.call('plans:list', { repo }).then(setPlans, () => {});
    void load();
    const iv = setInterval(load, 2000);
    return () => clearInterval(iv);
  }, [repo]);

  const create = async () => {
    if (!request.trim()) return;
    try {
      await api.call('plans:create', { repo, request: request.trim(), run: runNow });
      toast('info', 'Planning…');
      setRequest('');
    } catch (e: any) {
      toast('error', e.message);
    }
  };

  return (
    <div className="scroll panel">
      <h2>Plans</h2>
      <p className="muted">The planner reads the repo and splits a big request into tasks, routed to agents by kind. Independent steps run in parallel; dependent ones build on finished work.</p>
      <div className="card">
        <textarea rows={4} placeholder="A bigger request to split into tasks…" value={request} onChange={(e) => setRequest(e.target.value)} />
        <div className="row end">
          <label className="toggle">
            <input type="checkbox" checked={runNow} onChange={(e) => setRunNow(e.target.checked)} /> run right away
          </label>
          <span className="spacer" />
          <button className="btn primary" onClick={create}>
            Create plan
          </button>
        </div>
      </div>
      {plans.map((p) => (
        <div key={p.id} className="card plan">
          <div className="row">
            <strong>Plan {p.id}</strong>
            <span className={`status status-${p.status}`}>{p.status}</span>
            <span className="muted small">planner {p.planner}</span>
            <span className="spacer" />
            {(p.status === 'draft' || p.status === 'stopped') && (
              <button className="btn primary small" onClick={() => api.call('plans:run', { repo, id: p.id }).then(() => toast('info', `Running plan ${p.id}…`), (e) => toast('error', e.message))}>
                {p.status === 'draft' ? 'Run' : 'Continue'}
              </button>
            )}
          </div>
          {p.summary && <div className="muted">{p.summary}</div>}
          <div className="steps">
            {p.steps.map((s: any) => (
              <div key={s.n} className="step">
                <span className={`step-state st-${s.state}`}>{s.state}</span>
                <span style={{ color: agentColor(s.agent) }}>{s.agent}</span>
                <span className="muted">{s.kind}</span>
                {s.dependsOn.length > 0 && <span className="muted">after {s.dependsOn.join(',')}</span>}
                <span className="step-title">{s.title}</span>
                {s.taskId && (
                  <button className="link-btn" onClick={() => openTask(s.taskId)}>
                    #{s.taskId}
                  </button>
                )}
                {s.error && <span className="bad-text small">{s.error}</span>}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------- settings ----------

export function SettingsPanel({ repo, toast }: { repo: string; toast: ToastFn }) {
  const [saved, setSaved] = useState<any>(null);
  const [draft, setDraft] = useState<any>(null);
  const [view, setView] = useState<any>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    const r = await api.call('settings:load', { repo });
    setSaved(r.saved);
    setDraft(r.draft);
    setView(r.view);
    setProblems([]);
  };
  useEffect(() => {
    void load();
  }, [repo]);

  const apply = async (call: string, extra: Record<string, unknown>) => {
    const r = await api.call(call, { draft, ...extra });
    setDraft(r.draft);
    setView(r.view);
    setProblems([]);
  };

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);
  if (!view) return <div className="pad muted">Loading…</div>;

  const save = async (force = false) => {
    setSaving(true);
    try {
      const r = await api.call('settings:save', { repo, saved, draft, force });
      if (r.problems) setProblems(r.problems);
      else {
        toast('ok', `Saved ${r.wrote.join(' and ') || '(nothing changed)'}.`);
        await load();
      }
    } catch (e: any) {
      toast('error', e.message);
    } finally {
      setSaving(false);
    }
  };

  const agentNames: string[] = view.agents.map((a: any) => a.name);
  const sections: string[] = [...new Set<string>(view.rows.map((r: any) => r.section))];

  const control = (r: any) => {
    const set = (v: unknown) => apply('settings:set', { path: r.path, value: v });
    if (r.type === 'bool') return <input type="checkbox" checked={Boolean(r.value)} onChange={(e) => set(e.target.checked)} />;
    if (r.type === 'agent')
      return (
        <select value={r.value ?? ''} onChange={(e) => set(e.target.value)}>
          {agentNames.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      );
    if (r.type === 'enum')
      return (
        <select value={r.value ?? ''} onChange={(e) => set(e.target.value)}>
          {r.options.map((o: string) => (
            <option key={o} value={o}>
              {o || '(default)'}
            </option>
          ))}
        </select>
      );
    if (r.type === 'number')
      return <input type="number" min={0} step="any" value={r.value ?? ''} placeholder="none" onChange={(e) => set(e.target.value === '' ? undefined : Number(e.target.value))} />;
    return (
      <>
        <input list={`dl-${r.id}`} value={r.value ?? ''} placeholder="(default)" onChange={(e) => set(e.target.value)} />
        {r.options?.length > 0 && (
          <datalist id={`dl-${r.id}`}>
            {r.options.map((o: string) => (
              <option key={o} value={o} />
            ))}
          </datalist>
        )}
      </>
    );
  };

  return (
    <div className="scroll panel settings">
      <header className="panel-header sticky">
        <div>
          <h2>Settings</h2>
          <div className="muted small">
            <span className="src src-repo">repo</span> .foundry/config.json · <span className="src src-user">user</span> ~/.foundry/config.json · <span className="src src-default">default</span> built in
          </div>
        </div>
        <div className="row">
          {dirty && <span className="warn-text small">unsaved changes</span>}
          <button className="btn" disabled={!dirty || saving} onClick={load}>
            Discard
          </button>
          <button className="btn primary" disabled={!dirty || saving} onClick={() => save(false)}>
            {saving ? 'Checking…' : 'Save'}
          </button>
        </div>
      </header>
      {problems.length > 0 && (
        <div className="card bad">
          <strong>Not saved:</strong>
          <ul>
            {problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
          <button className="btn danger small" onClick={() => save(true)}>
            Save anyway
          </button>
        </div>
      )}
      <div className="card">
        <h3>Automation</h3>
        <AutomationToggles toast={toast} />
      </div>
      <div className="card">
        <h3>Appearance</h3>
        <ThemePicker />
      </div>
      {sections.map((sec) => (
        <div key={sec} className="card">
          <div className="row">
            <h3>{sec}</h3>
            {sec === 'Agents' && (
              <>
                <span className="spacer" />
                <span className="muted small">Preset</span>
                <select value={view.preset} onChange={(e) => apply('settings:preset', { name: e.target.value })}>
                  {view.preset === 'custom' && <option value="custom">custom</option>}
                  {view.presets.map((p: string) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>
          {view.rows
            .filter((r: any) => r.section === sec)
            .map((r: any) => (
              <div key={r.id} className="setting" title={r.help}>
                <label>{r.label}</label>
                <div className="setting-control">
                  {control(r)}
                  {r.problem && <span className="bad-text small"> {r.problem}</span>}
                </div>
                <span className={`src src-${r.source}`}>{r.source}</span>
                {r.source !== 'default' ? (
                  <button className="icon-btn" title="Reset to inherited value" onClick={() => apply('settings:reset', { path: r.path })}>
                    ↺
                  </button>
                ) : (
                  <span className="icon-btn-space" />
                )}
              </div>
            ))}
        </div>
      ))}
    </div>
  );
}

// ---------- agents ----------

export function AgentsPanel({ repo, toast }: { repo: string; toast: ToastFn }) {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [pings, setPings] = useState<Record<string, string>>({});
  useEffect(() => {
    api.call<AgentInfo[]>('agents:list', { repo }).then(setAgents, (e) => toast('error', e.message));
  }, [repo]);
  const ping = async (name: string) => {
    setPings((p) => ({ ...p, [name]: '…' }));
    const r = await api.call('agents:ping', { repo, name });
    setPings((p) => ({ ...p, [name]: r.ok ? `✓ ${(r.ms / 1000).toFixed(1)}s${r.model ? ` · ${r.model}` : ''}` : `✗ ${r.error}` }));
  };
  return (
    <div className="scroll panel">
      <div className="row">
        <h2>Agents</h2>
        <span className="spacer" />
        <button className="btn" onClick={() => agents.filter((a) => a.usable).forEach((a) => void ping(a.name))}>
          Ping all
        </button>
      </div>
      <div className="agent-grid">
        {agents.map((a) => (
          <div key={a.name} className="card agent-card" style={{ borderTopColor: agentColor(a.name) }}>
            <div className="row">
              <strong style={{ color: agentColor(a.name) }}>{a.name}</strong>
              <span className={a.usable ? 'ok-text small' : 'bad-text small'}>{a.usable ? 'ready' : a.reason}</span>
            </div>
            <div className="mono small">{a.model ?? 'default model'}</div>
            <div className="muted small">
              {a.kind}
              {a.effort ? ` · effort ${a.effort}` : ''}
              {a.roles.length ? ` · ${a.roles.join(', ')}` : ''}
            </div>
            <div className="muted small agent-desc">{a.description}</div>
            <div className="row">
              <button className="btn small" disabled={!a.usable} onClick={() => ping(a.name)}>
                Ping
              </button>
              <span className={`small ${pings[a.name]?.startsWith('✓') ? 'ok-text' : pings[a.name]?.startsWith('✗') ? 'bad-text' : 'muted'}`}>{pings[a.name]}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- usage ----------

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function SpendPanel({ repo }: { repo: string }) {
  const [s, setS] = useState<any>(null);
  const [period, setPeriod] = useState<'today' | 'week'>('today');
  const [quota, setQuota] = useState<Record<string, any>>({});
  const [quotaBusy, setQuotaBusy] = useState<string | null>(null);
  useEffect(() => {
    const load = () => api.call('spend', { repo }).then(setS, () => {});
    void load();
    const iv = setInterval(load, 5000);
    return () => clearInterval(iv);
  }, [repo]);
  if (!s) return <div className="pad muted">Loading…</div>;
  const plan = s.agents.filter((a: any) => a.billing?.type !== 'api');
  const paid = s.agents.filter((a: any) => a.billing?.type === 'api');
  const metrics = (a: any) => period === 'week' ? a.weekTokens : a.tokens;
  const maxTok = Math.max(1, ...s.agents.map((a: any) => metrics(a).input + metrics(a).cached + metrics(a).output));
  const row = (a: any) => {
    const t = metrics(a);
    const total = t.input + t.cached + t.output;
    return (
      <div key={a.agent} className="usage-row">
        <span style={{ color: agentColor(a.agent) }} title={a.availability?.reason ?? 'Configured and available; quota may still be limited'}>{a.agent}<span className="muted small"> · {a.availability?.usable ? 'available' : a.availability?.reason}</span></span>
        <span>
          {a.billing && (
            <span className={`billing billing-${a.billing.type}`} title={a.billing.note}>
              {a.billing.type === 'api' ? '$ ' : ''}
              {a.billing.label}
            </span>
          )}
        </span>
        <div className="bar">
          <div className="bar-fill" style={{ width: `${(total / maxTok) * 100}%`, background: agentColor(a.agent) }} />
        </div>
        <span className="mono small" title={`input ${t.input} · cached ${t.cached} · output ${t.output}`}>
          {fmtTokens(total)} tok · {t.runs} run{t.runs === 1 ? '' : 's'}
        </span>
        <span className="mono small">
          {a.billing?.type === 'api' ? (
            <>
              ${a.today.toFixed(2)}
              {a.cap !== null ? ` / $${a.cap}` : ''}
              {!a.priced && (
                <span className="warn-text" title="Cost comes from Claude Code's Anthropic price list, which is wrong for this endpoint. Add pricing in its config.">
                  {' '}
                  est.?
                </span>
              )}
            </>
          ) : (
            <span className="muted" title="Plan-billed: no per-run charge; counts against your plan's limits">
              plan
            </span>
          )}
        </span>
      </div>
    );
  };
  return (
    <div className="scroll panel">
      <h2>Usage · this project</h2>
      <div className="segmented"><button className={period === 'today' ? 'on' : ''} onClick={() => setPeriod('today')}>Today</button><button className={period === 'week' ? 'on' : ''} onClick={() => setPeriod('week')}>This week (Monday–now)</button></div>
      <p className="muted">
        Subscription agents count against your plan's limits rather than costing per run, so they're shown in <strong>tokens</strong>. Only API-billed agents cost money per token.
      </p>
      <p className="muted small">Recorded worker, planner and desktop lead runs in this project. API dollars below are today’s spend. Availability checks configuration, not remaining quota.</p>
      <div className="card">
        <h3>Subscription plans</h3>
        {plan.length ? plan.map(row) : <div className="muted small">None configured.</div>}
        {plan.filter((a: any) => a.lastRateLimits).map((a: any) => <details key={a.agent}><summary>{a.agent} · last reported rate limits (may be stale)</summary><pre className="output-pre">{JSON.stringify(a.lastRateLimits, null, 2)}</pre></details>)}
        <div className="muted small">If no rate-limit snapshot is reported, use Claude/Codex account usage views. Token totals do not imply remaining headroom.</div>
        {plan.filter((a: any) => a.agent && a.billing?.label === 'Google AI plan').map((a: any) => <div key={a.agent}>
          <button className="btn" disabled={quotaBusy !== null} onClick={async () => {
            setQuotaBusy(a.agent);
            try { const q = await api.call('usage:quota', { repo, agent: a.agent }); setQuota((old) => ({ ...old, [a.agent]: q })); }
            catch (e: any) { setQuota((old) => ({ ...old, [a.agent]: { text: e.message } })); }
            finally { setQuotaBusy(null); }
          }}>{quotaBusy === a.agent ? 'Reading quota…' : `Read ${a.agent} remaining quota`}</button>
          {quota[a.agent] && <pre className="output-pre">{quota[a.agent].reported ? JSON.stringify(quota[a.agent].data, null, 2) : quota[a.agent].text}</pre>}
        </div>)}
      </div>
      <div className="card">
        <h3>Pay-per-token (API)</h3>
        {paid.filter((a: any) => a.pricingSource).map((a: any) => <div className="muted small" key={a.agent}>
          {a.agent} token estimates use <a href={a.pricingSource} target="_blank" rel="noreferrer">provider rates</a> with weekday peak/off-peak windows. Chinese public holidays and runs crossing rate windows can change the final charge. Stored older runs retain their original estimates.
        </div>)}
        {paid.length ? paid.map(row) : <div className="muted small">No API-billed agents configured.</div>}
        {paid.some((a: any) => !a.priced) && (
          <div className="muted small" style={{ marginTop: 8 }}>
            “est.?” means the dollar figure comes from Claude Code's Anthropic price list, which doesn't match this provider. Set <code>pricing</code> for the agent in its config to get
            accurate estimates.
          </div>
        )}
      </div>
      {s.top.length > 0 && (
        <div className="card">
          <h3>Most expensive tasks (reported $)</h3>
          {s.top.map((t: any) => (
            <div key={t.id} className="row">
              <span className="mono">#{t.id}</span>
              <span className="mono small">${t.usd.toFixed(3)}</span>
              <span className="muted">{t.title}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- memory ----------

export function MemoryPanel({ repo, toast }: { repo: string; toast: ToastFn }) {
  const [text, setText] = useState('');
  const [fact, setFact] = useState('');
  const load = () => api.call<string>('memory:get', { repo }).then(setText, () => {});
  useEffect(() => {
    void load();
  }, [repo]);
  return (
    <div className="scroll panel">
      <h2>Shared memory</h2>
      <p className="muted">Every agent gets this in its prompt. Keep it to conventions, gotchas and decisions.</p>
      <div className="card">
        <Markdown text={text || '_empty_'} />
      </div>
      <div className="row">
        <input className="grow" placeholder="Add a fact or convention…" value={fact} onChange={(e) => setFact(e.target.value)} />
        <button
          className="btn primary"
          onClick={async () => {
            if (!fact.trim()) return;
            await api.call('memory:add', { repo, text: fact.trim() });
            setFact('');
            void load();
          }}
        >
          Add
        </button>
        <button className="btn" onClick={() => api.call('memory:sync', { repo }).then((w: string[]) => toast('ok', w.length ? `Updated ${w.join(', ')}` : 'Already in sync'))}>
          Sync to AGENTS.md / CLAUDE.md
        </button>
      </div>
    </div>
  );
}

function ThemePicker() {
  const [choice, setChoice] = React.useState<ThemeChoice>(themeChoice());
  return (
    <div className="theme-picker">
      {(['system', 'dark', 'light'] as const).map((c) => (
        <label key={c} className="auto-approve">
          <input
            type="radio"
            name="theme"
            checked={choice === c}
            onChange={() => {
              setThemeChoice(c);
              setChoice(c);
            }}
          />{' '}
          {c === 'system' ? 'Match system' : c === 'dark' ? 'Dark' : 'Light'}
        </label>
      ))}
    </div>
  );
}
