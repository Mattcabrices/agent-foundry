/** Slash commands and @agent mentions for the composers, with a suggestion menu like Claude Code's. */
import React from 'react';
import { agentColor } from './api.ts';

export interface CommandDef {
  name: string;
  args?: string;
  help: string;
}

export const TASK_COMMANDS: CommandDef[] = [
  { name: 'btw', args: '[@agent] <question>', help: 'Side question. Another agent answers read-only; the work keeps going' },
  { name: 'stop', help: 'Stop the current step (Esc or Ctrl+C also work)' },
  { name: 'review', args: '[agent]', help: 'Ask an agent to review the changes' },
  { name: 'test', help: 'Run the tests' },
  { name: 'recheck', help: 'Tests, review and fix rounds' },
  { name: 'model', args: '<model>', help: 'Model for your next reply' },
  { name: 'effort', args: '<low|medium|high|xhigh|max>', help: 'Effort for your next reply' },
  { name: 'help', help: 'Show these commands' },
];

export const LEAD_COMMANDS: CommandDef[] = [
  { name: 'btw', args: '[@agent] <question>', help: 'Side question. Another agent answers read-only; the lead keeps going' },
  { name: 'stop', help: 'Interrupt the lead (Esc also works)' },
  { name: 'help', help: 'Show these commands' },
];

export type Parsed =
  | { kind: 'text'; text: string; agent?: string }
  | { kind: 'command'; name: string; arg: string; agent?: string };

/**
 * `/name args` → command; `@agent text` → a message for that agent; anything else → plain text.
 * `/btw @gemini why…` names the agent that answers.
 */
export function parseInput(raw: string, agentNames: string[]): Parsed {
  const text = raw.trim();
  const mention = (s: string) => {
    const m = /^@([\w.-]+)\s+([\s\S]*)$/.exec(s);
    // Before the agent list has loaded, trust the name; the main process rejects unknown agents with a clear error.
    if (m && (agentNames.length === 0 || agentNames.includes(m[1]))) return { agent: m[1], rest: m[2].trim() };
    return { agent: undefined, rest: s };
  };
  const cmd = /^\/(\w+)\s*([\s\S]*)$/.exec(text);
  if (cmd) {
    const { agent, rest } = mention(cmd[2].trim());
    return { kind: 'command', name: cmd[1].toLowerCase(), arg: rest, agent };
  }
  const { agent, rest } = mention(text);
  return { kind: 'text', text: rest, agent };
}

export function helpText(cmds: CommandDef[], withMentions = true): string {
  const lines = cmds.map((c) => `/${c.name}${c.args ? ' ' + c.args : ''} — ${c.help}`);
  if (withMentions) lines.push('@agent <message> — send this message to a specific agent (queued if one is working)');
  return lines.join('\n');
}

/** Suggestions shown above the composer while typing `/…` or `@…`. */
export function CommandMenu({
  value,
  commands,
  agents,
  onPick,
}: {
  value: string;
  commands: CommandDef[];
  agents: Array<{ name: string; usable: boolean; model?: string | null }>;
  onPick: (text: string) => void;
}) {
  const v = value.trimStart();
  let rows: Array<{ key: string; label: React.ReactNode; help: string; insert: string; disabled?: boolean }> = [];
  if (/^\/\w*$/.test(v)) {
    const q = v.slice(1).toLowerCase();
    rows = commands
      .filter((c) => c.name.startsWith(q))
      .map((c) => ({ key: c.name, label: <span className="mono">/{c.name}{c.args ? <span className="muted"> {c.args}</span> : null}</span>, help: c.help, insert: `/${c.name} ` }));
  } else if (/^(\/btw\s+)?@[\w.-]*$/.test(v)) {
    const prefix = v.startsWith('/btw') ? '/btw ' : '';
    const q = v.slice(v.indexOf('@') + 1).toLowerCase();
    rows = agents
      .filter((a) => a.name.toLowerCase().startsWith(q))
      .map((a) => ({
        key: a.name,
        label: (
          <span>
            <span className="agent-mark" style={{ background: agentColor(a.name) }} /> @{a.name}
          </span>
        ),
        help: a.usable ? (a.model ?? '') : 'unavailable',
        insert: `${prefix}@${a.name} `,
        disabled: !a.usable,
      }));
  }
  const first = rows.find((r) => !r.disabled);
  // Tab completes the first suggestion, as in Claude Code.
  React.useEffect(() => {
    if (!first) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.shiftKey || !(document.activeElement instanceof HTMLTextAreaElement)) return;
      e.preventDefault();
      onPick(first.insert);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [first?.insert]);
  if (!rows.length) return null;
  return (
    <div className="command-menu" role="listbox" title="Tab completes the first suggestion">
      {rows.map((r) => (
        <button key={r.key} className="command-row" disabled={r.disabled} onMouseDown={(e) => { e.preventDefault(); onPick(r.insert); }}>
          {r.label}
          <span className="muted small">{r.help}</span>
        </button>
      ))}
    </div>
  );
}
