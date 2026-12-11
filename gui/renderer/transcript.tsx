/** Conversation rendering in the style of Claude Code: user turns, plain agent text, summarised tool use. */
import React, { useState } from 'react';
import { agentColor, api, duration, type FeedEvent } from './api.ts';
import { Markdown } from './markdown.tsx';

export interface ToolItem {
  text: string;
  /** What the step produced (command output, tool result), when the agent reported it. */
  out?: string;
  /** For file edits: `-old` / `+new` lines, shown inline like Claude Code's Update(file) blocks. */
  diff?: string;
}

export interface Todo {
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export type Block =
  | { type: 'user'; text: string; at?: string }
  | { type: 'step'; text: string }
  | { type: 'text'; src: string; text: string; at?: string }
  | { type: 'tools'; src: string; items: ToolItem[] }
  | { type: 'output'; lines: string[] }
  | { type: 'error'; src: string; text: string }
  | { type: 'btw'; text: string }
  | { type: 'thinking'; src: string; text: string }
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
    } else if (e.kind === 'diff') {
      for (let i = out.length - 1; i >= 0; i--) {
        const b = out[i];
        if (b.type === 'tools' && b.src === e.src) {
          b.items[b.items.length - 1].diff = e.text;
          break;
        }
      }
    } else if (e.kind === 'user') out.push({ type: 'user', text: e.text, at: e.ts });
    else if (e.kind === 'text') out.push({ type: 'text', src: e.src, text: e.text, at: e.ts });
    else if (e.kind === 'step') out.push({ type: 'step', text: e.text });
    else if (e.kind === 'error') out.push({ type: 'error', src: e.src, text: e.text });
    else if (e.kind === 'btw') out.push({ type: 'btw', text: e.text });
    else if (e.kind === 'thinking') out.push({ type: 'thinking', src: e.src, text: e.text });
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

/** The agent's latest to-do list, as Claude Code pins it while it works. */
export function latestTodos(events: FeedEvent[]): Todo[] | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'user') return null;
    if (e.kind === 'todos') {
      try {
        return JSON.parse(e.text);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function TodoList({ todos }: { todos: Todo[] }) {
  const [open, setOpen] = useState(true);
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <div className="todo-list">
      <button className="todo-head" onClick={() => setOpen((o) => !o)}>
        {open ? '▾' : '▸'} To-dos <span className="muted">· {done}/{todos.length} done</span>
      </button>
      {open && (
        <ul>
          {todos.map((t, i) => (
            <li key={i} className={`todo ${t.status}`}>
              <span className="todo-box">{t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◼' : '☐'}</span>
              {t.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Colored `-`/`+` lines for an edit. */
export function DiffView({ diff }: { diff: string }) {
  return (
    <pre className="inline-diff">
      {diff.split(String.fromCharCode(10)).map((l, i) => (
        <div key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx'}>
          {l || ' '}
        </div>
      ))}
    </pre>
  );
}

function diffCounts(diff: string): string {
  const ls = diff.split(String.fromCharCode(10));
  const add = ls.filter((l) => l.startsWith('+')).length;
  const del = ls.filter((l) => l.startsWith('-')).length;
  return `+${add}${del ? ` −${del}` : ''}`;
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

/** "Today 3:42 PM" style tooltip for a message time. */
function when(at?: string): string | undefined {
  if (!at) return undefined;
  const d = new Date(at);
  return isNaN(d.getTime()) ? undefined : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function UserTurn({ text, label = 'You', at }: { text: string; label?: string; at?: string }) {
  // Plan-mode messages carry instructions for the agent; show just the request, marked as a plan.
  const plan = /^PLAN MODE:[\s\S]*?\nRequest: ([\s\S]*)$/.exec(text);
  return (
    <div className="turn-user" title={when(at)}>
      <div className="turn-label">
        {label}
        {plan && <span className="plan-tag">⏸ plan mode</span>}
      </div>
      <div className="turn-user-text">{(plan ? plan[1] : text).replace(/\[image: [^\]]+\]\s*/g, '')}</div>
      {[...text.matchAll(/\[image: ([^\]]+)\]/g)].length > 0 && (
        <div className="turn-images">
          {[...text.matchAll(/\[image: ([^\]]+)\]/g)].map((m, i) => (
            <ImageThumb key={i} path={m[1]} n={i + 1} />
          ))}
        </div>
      )}
    </div>
  );
}

export const AgentTurn = React.memo(function AgentTurn({ src, text, showName, at }: { src: string; text: string; showName: boolean; at?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="turn-agent" title={when(at)}>
      <button
        className="copy-btn turn-copy"
        title="Copy message"
        onClick={() => {
          void navigator.clipboard.writeText(stripVerdict(text)).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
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
  // Edits open by default, as Claude Code shows the change right under Update(file).
  const [open, setOpen] = useState(Boolean(item.diff));
  const has = Boolean(item.out || item.diff);
  return (
    <div className={`tool-item ${has ? 'has-out' : ''}`}>
      <button className="tool-line" onClick={() => has && setOpen((o) => !o)} title={has ? 'Click to see what this step produced' : 'No output reported for this step'}>
        {has ? (open ? '▾ ' : '▸ ') : '· '}
        {item.text}
        {item.diff && <span className="diff-count"> {diffCounts(item.diff)}</span>}
      </button>
      {open && item.diff && <DiffView diff={item.diff} />}
      {open && item.out && !item.diff && <pre className="output-pre">{item.out}</pre>}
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
          {onStop && <span className="muted working-hint"> · esc to interrupt</span>}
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
          {latest?.diff ? <DiffView diff={latest.diff} /> : latest?.out ? <pre className="output-pre">{latest.out}</pre> : <div className="muted small">No output from this step yet.</div>}
        </div>
      )}
    </div>
  );
}

/** Memoised: typing in the composer re-renders the session, and re-parsing every turn's Markdown per keystroke made typing lag. */
export const Transcript = React.memo(function Transcript({ events, prompt, promptLabel, onRetry }: { events: FeedEvent[]; prompt?: string; promptLabel?: string; onRetry?: () => void }) {
  const blocks = toBlocks(events);
  // Retry is offered only when the conversation ended in an error.
  let lastError = -1;
  for (let k = blocks.length - 1; k >= 0; k--) {
    const t = blocks[k].type;
    if (t === 'error') { lastError = k; break; }
    if (t === 'user' || t === 'text' || t === 'tools') break;
  }
  let lastSpeaker = '';
  return (
    <>
      {prompt && <UserTurn text={prompt} label={promptLabel} />}
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'user':
            lastSpeaker = 'you';
            return <UserTurn key={i} text={b.text} at={b.at} />;
          case 'text': {
            const show = lastSpeaker !== b.src;
            lastSpeaker = b.src;
            return <AgentTurn key={i} src={b.src} text={b.text} showName={show} at={b.at} />;
          }
          case 'tools':
            return <ToolSummary key={i} src={b.src} items={b.items} />;
          case 'thinking':
            return (
              <details key={i} className="thinking">
                <summary>✻ Thinking</summary>
                <div className="thinking-body">{b.text}</div>
              </details>
            );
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
                {onRetry && i === lastError && (
                  <button className="link-btn retry-btn" onClick={onRetry} title="Send your last message again">
                    Retry
                  </button>
                )}
              </div>
            );
          default:
            return null;
        }
      })}
    </>
  );
});

/** A screenshot you attached, shown as a thumbnail (click to open it full size), like Claude Code's [Image #1]. */
function ImageThumb({ path, n }: { path: string; n: number }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  const [big, setBig] = useState(false);
  React.useEffect(() => {
    let alive = true;
    api.call<string | null>('attachments:read', { path }).then((s) => { if (alive) setSrc(s); }, () => { if (alive) setSrc(null); });
    return () => { alive = false; };
  }, [path]);
  if (src === null) return <span className="image-chip" title={path}>[Image #{n}] (missing)</span>;
  if (!src) return <span className="image-chip">[Image #{n}]</span>;
  return (
    <>
      <img className="image-thumb" src={src} alt={`Image #${n}`} title={path} onClick={() => setBig(true)} />
      {big && (
        <div className="image-overlay" onClick={() => setBig(false)}>
          <img src={src} alt={`Image #${n}`} />
        </div>
      )}
    </>
  );
}
