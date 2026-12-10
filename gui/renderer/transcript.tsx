/** Conversation rendering in the style of Claude Code: user turns, plain agent text, summarised tool use. */
import React, { useState } from 'react';
import { agentColor, duration, type FeedEvent } from './api.ts';
import { Markdown } from './markdown.tsx';

export interface ToolItem {
  text: string;
  /** What the step produced (command output, tool result), when the agent reported it. */
  out?: string;
}

export type Block =
  | { type: 'user'; text: string }
  | { type: 'step'; text: string }
  | { type: 'text'; src: string; text: string }
  | { type: 'tools'; src: string; items: ToolItem[] }
  | { type: 'output'; lines: string[] }
  | { type: 'error'; src: string; text: string }
  | { type: 'btw'; text: string }
  | { type: 'btw-answer'; src: string; text: string }
  | { type: 'info'; src: string; text: string };

export function toBlocks(events: FeedEvent[]): Block[] {
  const out: Block[] = [];
  for (const e of events) {
    if (e.kind === 'info') continue;
    const last = out[out.length - 1];
    if (e.kind === 'output') {
      if (last?.type === 'output') last.lines.push(e.text);
      else out.push({ type: 'output', lines: [e.text] });
    } else if (e.kind === 'tool') {
      if (last?.type === 'tools' && last.src === e.src) last.items.push({ text: e.text });
      else out.push({ type: 'tools', src: e.src, items: [{ text: e.text }] });
    } else if (e.kind === 'toolout') {
      // Attach to the step that produced it (the latest tool call from this agent).
      for (let i = out.length - 1; i >= 0; i--) {
        const b = out[i];
        if (b.type === 'tools' && b.src === e.src) {
          const item = [...b.items].reverse().find((x) => x.out === undefined) ?? b.items[b.items.length - 1];
          item.out = e.text;
          break;
        }
      }
    } else if (e.kind === 'user') out.push({ type: 'user', text: e.text });
    else if (e.kind === 'text') out.push({ type: 'text', src: e.src, text: e.text });
    else if (e.kind === 'step') out.push({ type: 'step', text: e.text });
    else if (e.kind === 'error') out.push({ type: 'error', src: e.src, text: e.text });
    else if (e.kind === 'btw') out.push({ type: 'btw', text: e.text });
    else if (e.kind === 'btw-answer') out.push({ type: 'btw-answer', src: e.src, text: e.text });
  }
  return out;
}

/** The most recent step of the agent at work (for "click to see what it's doing"). */
export function latestTool(events: FeedEvent[]): ToolItem | null {
  const blocks = toBlocks(events);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.type === 'tools') return b.items[b.items.length - 1];
    if (b.type === 'output') return { text: 'Test output', out: b.lines.slice(-200).join('\n') };
  }
  return null;
}

/** "Read 3 files · Edited 2 files · Ran 2 commands", like Claude Code's collapsed tool summary. */
export function summarizeTools(items: Array<string | ToolItem>): string {
  const count = { read: 0, edit: 0, run: 0, search: 0, other: 0 };
  for (const raw of items) {
    const t = (typeof raw === 'string' ? raw : raw.text).trim();
    if (/^(Read|read_file|view_file)\b/i.test(t)) count.read++;
    else if (/^(Edit|Write|MultiEdit|NotebookEdit|edit|write_file|replace)\b/i.test(t)) count.edit++;
    else if (/^(\$\s|(Bash|PowerShell|run_command|shell)\b)/i.test(t)) count.run++;
    else if (/^(Glob|Grep|search|list_dir|find)\b/i.test(t)) count.search++;
    else count.other++;
  }
  const parts: string[] = [];
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  if (count.read) parts.push(`Read ${plural(count.read, 'file', 'files')}`);
  if (count.edit) parts.push(`Edited ${plural(count.edit, 'file', 'files')}`);
  if (count.run) parts.push(`Ran ${plural(count.run, 'command', 'commands')}`);
  if (count.search) parts.push(`Searched ${plural(count.search, 'time', 'times')}`);
  if (count.other) parts.push(`Used ${plural(count.other, 'tool', 'tools')}`);
  return parts.join(' · ');
}

/** Steps worth highlighting rather than showing as faint system lines. */
function stepTone(text: string): 'ok' | 'bad' | 'warn' | 'plain' {
  if (/tests passed|verdict from .*: approve|approved by|self-check by .*: approve|self-checked by|merged into|changes committed|conflicts resolved/i.test(text)) return 'ok';
  if (/tests failed|failed|could not|not resolved|stopped/i.test(text)) return 'bad';
  if (/changes requested|verdict from .*: changes|no verdict|fix round/i.test(text)) return 'warn';
  return 'plain';
}

/** The machine-readable verdict line; the step line after a review already shows the verdict. */
function stripVerdict(text: string): string {
  return text.replace(/\n?\s*\**VERDICT:\s*\**\s*(APPROVE|CHANGES[_ ]REQUESTED)\**\s*$/i, '').trimEnd();
}

export function UserTurn({ text, label = 'You' }: { text: string; label?: string }) {
  return (
    <div className="turn-user">
      <div className="turn-label">{label}</div>
      <div className="turn-user-text">{text}</div>
    </div>
  );
}

export const AgentTurn = React.memo(function AgentTurn({ src, text, showName }: { src: string; text: string; showName: boolean }) {
  return (
    <div className="turn-agent">
      {showName && (
        <div className="turn-label" style={{ color: agentColor(src) }}>
          <span className="agent-mark" style={{ background: agentColor(src) }} />
          {src}
        </div>
      )}
      <Markdown text={stripVerdict(text)} />
    </div>
  );
});

/** `/btw` side question and its answer: shown apart from the conversation, like Claude Code's btw. */
export function BtwTurn({ question, answer, src }: { question?: string; answer?: string; src?: string }) {
  return (
    <div className="btw">
      {question !== undefined && (
        <div className="btw-q">
          <span className="btw-tag">btw</span> {question}
        </div>
      )}
      {answer !== undefined && (
        <div className="btw-a">
          <span className="btw-tag" style={{ color: agentColor(src ?? '') }}>
            {src} · aside
          </span>
          <Markdown text={answer} />
        </div>
      )}
    </div>
  );
}

function ToolLine({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`tool-item ${item.out ? 'has-out' : ''}`}>
      <button className="tool-line" onClick={() => item.out && setOpen((o) => !o)} title={item.out ? 'Click to see what this step produced' : 'No output reported for this step'}>
        {item.out ? (open ? '▾ ' : '▸ ') : '· '}
        {item.text}
      </button>
      {open && item.out && <pre className="output-pre">{item.out}</pre>}
    </div>
  );
}

export function ToolSummary({ src, items, open }: { src: string; items: ToolItem[]; open?: boolean }) {
  return (
    <details className="tool-summary" open={open}>
      <summary>
        <span className="tool-dot" style={{ background: agentColor(src) }} />
        {summarizeTools(items)}
        <span className="tool-last">{items[items.length - 1]?.text}</span>
      </summary>
      <div className="tool-list">
        {items.map((t, j) => (
          <ToolLine key={j} item={t} />
        ))}
      </div>
    </details>
  );
}

/** The "working" line. Click it to see the step in progress and its latest output. */
export function Working({ label, since, onStop, latest }: { label: string; since?: string; onStop?: () => void; latest?: ToolItem | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="working-wrap">
      <div className="working">
        <span className="spinner" />
        <button className="working-label" onClick={() => setOpen((o) => !o)} title="Click to see what it's working on">
          {label}
          {since && <span className="muted"> · {duration(since)}</span>}
          <span className="muted"> · {open ? 'hide output' : 'show output'}</span>
        </button>
        {onStop && (
          <button className="btn danger small" onClick={onStop} title="Stop (Esc)">
            ■ Stop
          </button>
        )}
      </div>
      {open && (
        <div className="live-output">
          <div className="live-step mono">{latest ? latest.text : 'Starting…'}</div>
          {latest?.out ? <pre className="output-pre">{latest.out}</pre> : <div className="muted small">No output from this step yet.</div>}
        </div>
      )}
    </div>
  );
}

/** Memoised: typing in the composer re-renders the session, and re-parsing every turn's Markdown per keystroke made typing lag. */
export const Transcript = React.memo(function Transcript({ events, prompt, promptLabel }: { events: FeedEvent[]; prompt?: string; promptLabel?: string }) {
  const blocks = toBlocks(events);
  let lastSpeaker = '';
  return (
    <>
      {prompt && <UserTurn text={prompt} label={promptLabel} />}
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'user':
            lastSpeaker = 'you';
            return <UserTurn key={i} text={b.text} />;
          case 'text': {
            const show = lastSpeaker !== b.src;
            lastSpeaker = b.src;
            return <AgentTurn key={i} src={b.src} text={b.text} showName={show} />;
          }
          case 'tools':
            return <ToolSummary key={i} src={b.src} items={b.items} />;
          case 'btw':
            return <BtwTurn key={i} question={b.text} />;
          case 'btw-answer':
            return <BtwTurn key={i} answer={b.text} src={b.src} />;
          case 'output':
            return (
              <details key={i} className="tool-summary output">
                <summary>
                  <span className="tool-dot" style={{ background: '#8b8f98' }} />
                  Output · {b.lines.length} lines
                  <span className="tool-last">{b.lines.filter((l) => l.trim()).slice(-1)[0]}</span>
                </summary>
                <pre className="output-pre">{b.lines.join('\n')}</pre>
              </details>
            );
          case 'step': {
            lastSpeaker = '';
            const tone = stepTone(b.text);
            return (
              <div key={i} className={`step-line tone-${tone}`}>
                <span className="step-mark">{tone === 'ok' ? '✓' : tone === 'bad' ? '✗' : tone === 'warn' ? '!' : '·'}</span>
                {b.text}
              </div>
            );
          }
          case 'error':
            return (
              <div key={i} className="turn-error">
                <strong>{b.src}</strong> {b.text}
              </div>
            );
          default:
            return null;
        }
      })}
    </>
  );
});
