/** Lead chat as a session: Opus (or Fable/Sonnet) coordinating the other agents through Foundry's tools. */
import React, { useEffect, useRef, useState } from 'react';
import { api, type AgentInfo } from './api.ts';
import { SessionHelpers } from './session-helpers.tsx';
import { ChipSelect, Composer } from './common.tsx';
import { AgentTurn, BtwTurn, UserTurn, Working } from './transcript.tsx';
import { CommandMenu, helpText, LEAD_COMMANDS, parseInput } from './commands.tsx';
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
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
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
          {items.map((it, i) => {
            if (it.role === 'user') {
              lastSpeaker = 'you';
              return <UserTurn key={i} text={it.text} />;
            }
            if (it.role === 'assistant') {
              const show = lastSpeaker !== 'lead';
              lastSpeaker = 'lead';
              return <AgentTurn key={i} src="lead" text={it.text} showName={show} />;
            }
            if (it.role === 'tool') {
              const taskRef = /#(\d+)/.exec(it.detail);
              return (
                <div key={i} className="lead-tool">
                  <span className="tool-dot" style={{ background: '#e0875c' }} />
                  <span className="mono">{it.name}</span>
                  <span className="muted">{it.detail}</span>
                  {taskRef && (
                    <button className="link-btn" onClick={() => openTask(Number(taskRef[1]))}>
                      open #{taskRef[1]}
                    </button>
                  )}
                </div>
              );
            }
            if (it.role === 'result') {
              const started = /Started task #(\d+)/.exec(it.text);
              return (
                <details key={i} className={`tool-summary ${it.isError ? 'bad' : ''}`}>
                  <summary>
                    <span className="tool-dot" style={{ background: it.isError ? '#f06a6a' : '#8b8f98' }} />
                    {it.isError ? 'Tool error' : 'Result'}
                    <span className="tool-last">{it.text.split('\n')[0]}</span>
                    {started && (
                      <button
                        className="link-btn"
                        onClick={(e) => {
                          e.preventDefault();
                          openTask(Number(started[1]));
                        }}
                      >
                        open #{started[1]}
                      </button>
                    )}
                  </summary>
                  <pre className="output-pre">{it.text}</pre>
                </details>
              );
            }
            lastSpeaker = '';
            return (
              <div key={i} className="step-line tone-plain faint">
                <span className="step-mark">·</span>
                {it.text}
              </div>
            );
          })}
          {asides.map((x, i) => <BtwTurn key={`btw${i}`} question={x.q} answer={x.a} src={x.src} />)}
          {busy && <Working label="Lead is working" onStop={interrupt} latest={leadLatest(items)} />}
        </div>
      </div>

      <div className="session-composer">
        {items.length > 0 && <SessionHelpers repo={repo} toast={toast} />}
        <CommandMenu value={text} commands={LEAD_COMMANDS} agents={agents} onPick={setText} />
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
              else toast('error', `Unknown command /${name}. Type /help.`);
              return;
            }
            // @agent: the lead is told to hand this to that agent.
            const t = input.agent ? `Have ${input.agent} do this (delegate it to ${input.agent}, do not do it yourself): ${input.text}` : input.text;
            if (!t) return;
            void send(t).then((sent) => { if (sent) setText(''); });
          }}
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
