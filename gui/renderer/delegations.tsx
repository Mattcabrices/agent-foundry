import React, { useEffect, useState } from 'react';
import { api } from './api.ts';

interface Request { options?: { review?: boolean; reviewMode?: string; reviewer?: string; dependsOn?: number[] }; id: number; parentTaskId: number; agent: string; title: string; prompt: string; status: string; childTaskId?: number; error?: string; autoApproved?: boolean }
export function Delegations({ repo, openTask, toast }: { repo: string; openTask: (id: number) => void; toast: (tone: 'ok' | 'error' | 'info', text: string) => void }) {
  const [requests, setRequests] = useState<Request[]>([]);
  const [deciding, setDeciding] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api.call<Request[]>('delegations:list', { repo }).then((r) => { if (alive) setRequests(r); }, () => {});
    void load(); const timer = setInterval(load, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [repo]);
  const decide = async (id: number, approve: boolean) => {
    setDeciding(id);
    try {
      await api.call('delegations:decide', { repo, id, approve });
      setRequests(await api.call('delegations:list', { repo }));
      toast('info', approve ? 'Approved. Child task appears in Sessions.' : 'Delegation denied.');
    } catch (e: any) { toast('error', e.message); }
    finally { setDeciding(null); }
  };
  const pending = requests.filter((r) => r.status === 'pending');

  // Like Claude Code's permission prompts: only shown when something is waiting for you (toggles live in Settings).
  if (!pending.length) return null;
  return <details className="delegation-queue" open={pending.length > 0}>
    <summary>Helper requests · {pending.length} awaiting approval</summary>
    <div className="delegation-list">{[...pending, ...requests.filter((r) => r.status !== 'pending').slice(-30).reverse()].map((r) => <div className="card" key={r.id}>
      <div>{r.parentTaskId ? <button className="link-btn" onClick={() => openTask(r.parentTaskId)}>Parent #{r.parentTaskId}</button> : <span>Lead request</span>} → <strong>{r.agent}</strong> · {r.title}</div>
      <div className="muted small">{r.options?.review === false ? 'Implementation only' : `Tests + ${r.options?.reviewMode ?? 'configured'} review; reviewer: ${r.options?.reviewer ?? 'session default'}`} · {r.options?.dependsOn?.length ? `waits for tasks ${r.options.dependsOn.join(', ')}` : 'starts from project HEAD'}</div>
      <details><summary>Instructions</summary><pre className="output-pre">{r.prompt}</pre></details>
      {r.status === 'pending' && r.error && <div className="muted small">{r.error}</div>}
      {r.status === 'pending' ? <div className="row">
        <button className="btn primary" disabled={deciding !== null} onClick={() => void decide(r.id, true)}>Approve and start</button>
        <button className="btn" disabled={deciding !== null} onClick={() => void decide(r.id, false)}>Deny</button>
      </div> : <div className="muted">{r.status}{r.autoApproved ? ' (auto-approved)' : ''}{r.error ? `: ${r.error}` : ''} {r.childTaskId && <button className="link-btn" onClick={() => openTask(r.childTaskId!)}>Open child #{r.childTaskId}</button>}</div>}
    </div>)}</div>
  </details>;
}

/** Auto-approve and auto-merge switches (shown in Settings). */
export function AutomationToggles({ toast }: { toast: (tone: 'ok' | 'error' | 'info', text: string) => void }) {
  const [auto, setAuto] = useState(false);
  const [merge, setMerge] = useState(false);
  useEffect(() => {
    void api.call<boolean>('delegations:auto', {}).then(setAuto, () => {});
    void api.call<boolean>('tasks:autoMerge', {}).then(setMerge, () => {});
  }, []);
  const toggleMerge = async (enabled: boolean) => {
    try {
      setMerge(await api.call<boolean>('tasks:autoMerge', { enabled }));
      toast('info', enabled ? 'Tasks that pass review (and tests, if set up) now merge automatically.' : 'Finished tasks wait for your approval again.');
    } catch (e: any) { toast('error', e.message); }
  };
  const toggleAuto = async (enabled: boolean) => {
    try {
      setAuto(await api.call<boolean>('delegations:auto', { enabled }));
      toast('info', enabled ? 'Helper requests now start automatically (up to 6 per parent).' : 'Helper requests wait for your approval again.');
    } catch (e: any) { toast('error', e.message); }
  };
  return <div className="auto-approve-row"><label className="auto-approve" title="When an agent asks for a helper (e.g. Codex asking Claude to review), start it without asking. Only agents enabled for that session, and at most 6 per parent task.">
    <input type="checkbox" checked={auto} onChange={(e) => void toggleAuto(e.target.checked)} /> Auto-approve helper requests
  </label>
  <label className="auto-approve" title="When a task is approved by its reviewer (and its tests pass, if the project has a test command), merge it into the branch it started from without asking. Failures stay for you, with the reason in the task.">
    <input type="checkbox" checked={merge} onChange={(e) => void toggleMerge(e.target.checked)} /> Auto-merge tasks that pass review
  </label></div>;
}
