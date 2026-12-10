import React, { useEffect, useState } from 'react';
import { api, type AgentInfo } from './api.ts';
export function SessionHelpers({ repo, id, toast }: { repo: string; id?: number; toast: (tone: 'ok' | 'error' | 'info', text: string) => void }) {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [changing, setChanging] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => api.call<AgentInfo[]>('agents:list', { repo, id, lead: !id }).then((a) => { if (alive) setAgents(a); }, () => {});
    void load(); const timer = setInterval(load, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [repo, id]);
  return <details className="session-helpers"><summary>Session helpers · {agents.filter((a) => a.usable).length} available</summary>
    <div className="hint">Changes apply only to this conversation. Usage-limited helpers stay off until you re-enable them.</div>
    {agents.map((a) => <label key={a.name} className="helper-choice" title={a.reason ?? ''}>
      <input type="checkbox" checked={a.usable} disabled={changing || (!a.usable && !a.sessionBlocked && a.reason !== 'disabled in config')} onChange={async (e) => {
        setChanging(true);
        try { await api.call('session:agent', { repo, id, agent: a.name, enabled: e.target.checked }); setAgents(await api.call('agents:list', { repo, id, lead: !id })); }
        catch (err: any) { toast('error', err.message); }
        finally { setChanging(false); }
      }} /> {a.name} <span className="muted small">{a.billing?.label}</span> {!a.usable && <span className="muted small">— {a.reason}</span>}
    </label>)}
  </details>;
}
