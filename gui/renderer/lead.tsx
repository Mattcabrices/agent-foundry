/** Lead chat as a session: Opus (or Fable/Sonnet) coordinating the other agents through Foundry's tools. */
import React, { useEffect, useRef, useState } from 'react';
import { api, type AgentInfo } from './api.ts';
import { SessionHelpers } from './session-helpers.tsx';
import { ChipSelect, Composer } from './common.tsx';
import { AgentTurn, BtwTurn, ToolSummary, UserTurn, Working, type ToolItem } from './transcript.tsx';
import { CommandMenu, helpText, LEAD_COMMANDS, parseInput } from './commands.tsx';
import { planRequest } from './session.tsx';
import type { TeamSetup } from './team.tsx';

type ToastFn = (tone: 'ok' | 'error' | 'info', text: string) => void;

type LeadItem =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string }
  | { role: 'tool'; name: string; detail: string }
  | { role: 'result'; text: string; isError?: boolean }
  | { role: 'system'; text: string };

const MODELS: Record<string, string> = { opus: 'claude-opus-5-5', fable: 'claude-fable-5-2', sonnet: 'claude-sonnet-5-5' };

export function LeadSession({
  repo,
  toast,
  pending,
  clearPending,
  openTask,
}: {
  repo: string;
  toast: ToastFn;
  pending: { text: string; setup: TeamSetup | null } | null;
  clearPending: () => void;
  openTask: (id: number) => void;
}) {
  const [items, setItems] = useState<LeadItem[]>([]);
  const [asides, setAsides] = useState<Array<{ q?: string; a?: string; src?: string }>>([]);
  const [partial, setPartial] = useState('');
  const [planMode, setPlanMode] = useState(false);
  useEffect(() => api.on('foundry:lead-partial', (p: { repo: string; text: string }) => { if (p.repo === repo) setPartial(p.text); }), [repo]);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!busy) setPartial(''); }, [busy]);
  const [leadAgent, setLeadAgent] = useState('claude');
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [model, setModel] = useState('opus');
  const [effort, setEffort] = useState('medium');
  const [text, setText] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const sentPending = useRef<object | null>(null);
  const [setupName, setSetupName] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void api.call<AgentInfo[]>('agents:list', { repo, lead: true }).then((a) => { if (alive) setAgents(a); });
    api.call('lead:get', { repo }).then((r) => {
      if (!alive) return;
      setItems(r.items);
      setRunning(r.running);
      setBusy(r.busy);
      if (!r.running && !r.agent) {
        void api.call('config:summary', { repo }).then((c) => {
          if (!alive) return;
          setLeadAgent(c.planner);
          void api.call<AgentInfo[]>('agents:list', { repo, lead: true }).then((a) => { if (alive) setModel(a.find((x) => x.name === c.planner)?.model ?? ''); });
        });
      }
      if (r.agent) {
        setLeadAgent(r.agent ?? 'claude');
        setModel(Object.entries(MODELS).find(([, id]) => id === r.model)?.[0] ?? r.model);
        if (r.effort) setEffort(r.effort);
      }
    });
    const off = api.on('foundry:lead', (p) => {
      if (p.repo !== repo) return;
      setItems((cur) => [...cur, p.item]);
      setBusy(p.busy);
      setRunning(!(p.item.role === 'system' && /ended/.test(p.item.text)));
    });
    return () => {
      alive = false;
      off();
    };
  }, [repo]);

  useEffect(() => {
    let alive = true;
    const timer = setInterval(() => { void api.call<AgentInfo[]>('agents:list', { repo, lead: true }).then((a) => { if (alive) setAgents(a); }, () => {}); }, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [repo]);

  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [items.length, busy]);

  const send = async (message: string, setup?: TeamSetup | null) => {
    try {
      {
        // A team setup chosen on the home screen decides the lead model/effort and the workers for this session.
        const m = setup?.lead.model ?? model;
        const ef = setup?.lead.effort ?? effort;
        await api.call('lead:start', { repo, agent: setup?.lead.agent ?? leadAgent, model: m, effort: ef, overrides: setup?.overrides });
        setLeadAgent(setup?.lead.agent ?? leadAgent);
        setModel(m);
        setEffort(ef);
        setSetupName(setup ? (setup.name ?? 'custom setup') : null);
        setRunning(true);
      }
      await api.call('lead:send', { repo, text: message });
      setBusy(true);
      return true;
    } catch (e: any) {
      toast('error', e.message);
      return false;
    }
  };

  // A message typed on the home screen in "Lead" mode arrives here.
  useEffect(() => {
    if (pending && sentPending.current !== pending) {
      sentPending.current = pending;
      clearPending();
      void send(pending.text, pending.setup);
    }
  }, [pending]);

  const newConversation = async () => {
    await api.call('lead:reset', { repo });
    setItems([]);
    setRunning(false);
    setBusy(false);
  };

  const interrupt = () => void api.call('lead:interrupt', { repo }).catch((e) => toast('error', e.message));
  useEffect(() => {
    if (!busy) return;
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLTextAreaElement | null;
      const selected = Boolean(window.getSelection()?.toString()) || Boolean(el && 'selectionStart' in el && el.selectionStart !== el.selectionEnd);
      if (e.key === 'Escape' || (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'c' && !selected)) {
        e.preventDefault(); e.stopImmediatePropagation(); interrupt();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, repo]);

  let lastSpeaker = '';
  return (
    <div className="session">
      <header className="session-header">
        <div className="session-title">
          <span className="lead-mark">✦</span>
          <h2>Lead</h2>
          <span className="muted">{running ? `session running${setupName ? ` · ${setupName}` : ''}` : items.length ? 'ready for your next reply' : 'not started'}</span>
        </div>
        <div className="session-meta">
          <span className="muted small">Plans the work and delegates it to the other agents; their tasks appear in the sidebar.</span>
          <span className="spacer" />
          {busy && <button className="btn danger" onClick={interrupt}>■ Stop</button>}
          <button className="pane-toggle" onClick={newConversation} disabled={busy || !items.length}>
            New conversation
          </button>
        </div>
      </header>

      <div className="conversation" ref={scroller}>
        <div className="conversation-inner">
          {items.length === 0 && (
            <div className="empty-convo">
              <div className="home-mark">✦</div>
              <p>Tell the lead what you want built. It reads the code, splits the work and hands pieces to the other agents.</p>
              <p className="muted small">Example: “Add CSV export to the reports page with tests, and document it.”</p>
            </div>
          )}
          {leadBlocks(items).map((b, i) => {
            if (b.kind === 'user') {
              lastSpeaker = 'you';
              return <UserTurn key={i} text={b.text} />;
            }
            if (b.kind === 'assistant') {
              const show = lastSpeaker !== 'lead';
              lastSpeaker = 'lead';
              return <AgentTurn key={i} src="lead" text={b.text} showName={show} />;
            }
            if (b.kind === 'tools') {
              // Grouped like a task transcript; tasks the lead started stay one click away.
              return (
                <div key={i}>
                  <ToolSummary src="lead" items={b.items} />
                  {b.started.length > 0 && (
                    <div className="lead-started">
                      {b.started.map((n) => (
                        <button key={n} className="link-btn" onClick={() => openTask(n)}>
                          open #{n}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            }
            lastSpeaker = '';
            return (
              <div key={i} className={`step-line ${b.isError ? 'tone-bad' : 'tone-plain faint'}`}>
                <span className="step-mark">{b.isError ? '✗' : '·'}</span>
                {b.text}
              </div>
            );
          })}
          {asides.map((x, i) => <BtwTurn key={`btw${i}`} question={x.q} answer={x.a} src={x.src} />)}
          {busy && partial && <div className="streaming"><AgentTurn src="lead" text={partial + ' ▍'} showName /></div>}
          {busy && <Working label="Lead is working" onStop={interrupt} latest={leadLatest(items)} />}
        </div>
      </div>

      <div className="session-composer">
        {items.length > 0 && <SessionHelpers repo={repo} toast={toast} />}
        <CommandMenu value={text} commands={LEAD_COMMANDS} agents={agents} onPick={setText} repo={repo} />
        <Composer
          allowWhileBusy
          value={text}
          onChange={setText}
          busy={busy}
          onSubmit={() => {
            const input = parseInput(text, agents.map((a) => a.name));
            if (input.kind === 'command') {
              const { name, arg, agent } = input;
              if (name === 'btw') {
                if (!arg) return toast('error', 'Type your question after /btw.');
                setText('');
                setAsides((a) => [...a, { q: arg }]);
                void api.call<{ agent: string; answer: string }>('lead:btw', { repo, question: arg, agent }).then(
                  (r) => setAsides((a) => [...a, { a: r.answer, src: r.agent }]),
                  (e) => toast('error', e.message),
                );
              } else if (name === 'stop') { interrupt(); setText(''); }
              else if (name === 'help') { setAsides((a) => [...a, { a: helpText(LEAD_COMMANDS), src: 'commands' }]); setText(''); }
              else if (name === 'plan') {
                if (!arg) { setPlanMode((m) => !m); setText(''); }
                else void send(planRequest(arg)).then((sent) => { if (sent) setText(''); });
              }
              else toast('error', `Unknown command /${name}. Type /help.`);
              return;
            }
            // @agent: the lead is told to hand this to that agent.
            const base = input.agent ? `Have ${input.agent} do this (delegate it to ${input.agent}, do not do it yourself): ${input.text}` : input.text;
            // Plan mode: the lead proposes a plan (no tasks started) and waits for your go-ahead.
            const t = planMode && base ? planRequest(base) : base;
            if (planMode && base) setPlanMode(false);
            if (!t) return;
            void send(t).then((sent) => { if (sent) setText(''); });
          }}
          onShiftTab={() => setPlanMode((m) => !m)}
          footer={
            <span className={`mode-hint ${planMode ? 'plan' : 'auto'}`}>
              {planMode ? '⏸ plan mode on: the lead proposes a plan and waits' : '⏵ delegating on'}
              <span className="muted"> (shift+tab to cycle)</span>
            </span>
          }
          placeholder={items.length ? 'Continue… (/btw to ask on the side, @agent to hand work to one)' : 'Message the lead… (@agent to hand work to one)'}
          chips={
            <>
              <ChipSelect value={leadAgent} disabled={busy} title="Lead agent"
                options={agents.map((a) => ({ value: a.name, label: a.name, disabled: !a.usable }))}
                onChange={(n) => { setLeadAgent(n); setModel(agents.find((a) => a.name === n)?.model ?? ''); }} />
              <input className="lead-model-input" aria-label="Lead model" disabled={busy} value={model} onChange={(e) => setModel(e.target.value)} />
              <ChipSelect
                value={effort}
                disabled={busy}
                title="Effort"
                options={['low', 'medium', 'high', 'xhigh'].map((x) => ({ value: x, label: `Effort: ${x}` }))}
                onChange={setEffort}
              />
            </>
          }
        />
      </div>
    </div>
  );
}

/** The lead's latest tool call and its result, for the clickable working line. */
function leadLatest(items: LeadItem[]) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it: any = items[i];
    if (it.role === 'result') {
      const call: any = items.slice(0, i).reverse().find((x: any) => x.role === 'tool');
      return { text: call ? `${call.name} ${call.detail}` : 'Tool result', out: it.text };
    }
    if (it.role === 'tool') return { text: `${it.name} ${it.detail}` };
  }
  return null;
}

type LeadBlock =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tools'; items: ToolItem[]; started: number[] }
  | { kind: 'system'; text: string; isError?: boolean };

/** Consecutive tool calls and their results become one collapsible group, as in Claude Code. */
function leadBlocks(items: LeadItem[]): LeadBlock[] {
  const out: LeadBlock[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (it.role === 'tool' || it.role === 'result') {
      const group = last?.kind === 'tools' ? last : null;
      const g = group ?? { kind: 'tools' as const, items: [], started: [] };
      if (!group) out.push(g);
      if (it.role === 'tool') g.items.push({ text: `${it.name.replace(/^mcp__foundry__/, '')} ${it.detail}`.trim() });
      else {
        const target = [...g.items].reverse().find((x) => x.out === undefined);
        if (target) target.out = it.text;
        else g.items.push({ text: it.isError ? 'Tool error' : 'Result', out: it.text });
        for (const m of it.text.matchAll(/Started task #(\d+)/g)) g.started.push(Number(m[1]));
      }
      for (const m of (it.role === 'tool' ? it.detail : '').matchAll(/#(\d+)/g)) if (!g.started.includes(Number(m[1]))) g.started.push(Number(m[1]));
    } else if (it.role === 'system') out.push({ kind: 'system', text: it.text });
    else if (it.role === 'user') out.push({ kind: 'user', text: it.text });
    else out.push({ kind: 'assistant', text: it.text });
  }
  return out;
}
