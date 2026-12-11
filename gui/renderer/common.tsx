/** Small shared components: status dot, agent chip, chip pickers and the message composer. */
import React, { useEffect, useRef } from 'react';
import { agentColor, api, type TaskInfo } from './api.ts';

export function StatusDot({ task }: { task: TaskInfo }) {
  if (task.busy || task.status === 'running') return <span className="dot dot-busy" title="working" />;
  if (task.status === 'failed') return <span className="dot dot-failed" title="failed" />;
  if (task.status === 'merged') return <span className="dot dot-merged" title="merged" />;
  if (task.status === 'rejected') return <span className="dot dot-rejected" title="rejected" />;
  return <span className={`dot ${task.gates.ok ? 'dot-ready' : 'dot-waiting'}`} title={task.gates.ok ? 'ready to approve' : task.gates.problems.join('; ')} />;
}

export function AgentChip({ name }: { name: string }) {
  return (
    <span className="chip" style={{ color: agentColor(name), borderColor: agentColor(name) + '55' }}>
      {name}
    </span>
  );
}

/** A pill-shaped picker (like Claude Code's model / permission-mode chips) backed by a native select. */
export function ChipSelect<T extends string>({
  value,
  options,
  onChange,
  icon,
  title,
  disabled,
}: {
  value: T;
  options: Array<{ value: T; label: string; disabled?: boolean }>;
  onChange: (v: T) => void;
  icon?: string;
  title?: string;
  disabled?: boolean;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <label className={`chip-select ${disabled ? 'disabled' : ''}`} title={title}>
      {icon && <span className="chip-icon">{icon}</span>}
      <span>{current?.label ?? value}</span>
      <span className="chip-caret">▾</span>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The message box: grows with its content, Enter sends, Shift+Enter adds a line. */
const HISTORY_KEY = 'foundry.promptHistory';
function readHistory(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
  } catch {
    return [];
  }
}
/** Remember a sent prompt for Up-arrow recall, like Claude Code's prompt history. */
function rememberPrompt(text: string): void {
  const t = text.trim();
  if (!t) return;
  const h = readHistory().filter((x) => x !== t);
  h.push(t);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(-100)));
}

export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder,
  disabled,
  busy,
  chips,
  autoFocus,
  allowWhileBusy,
  large,
  onShiftTab,
  footer,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder: string;
  disabled?: boolean;
  busy?: boolean;
  chips?: React.ReactNode;
  autoFocus?: boolean;
  allowWhileBusy?: boolean;
  large?: boolean;
  /** Shift+Tab in the box, e.g. to cycle modes as Claude Code does. */
  onShiftTab?: () => void;
  /** A line under the box (mode hint). */
  footer?: React.ReactNode;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  // Position in prompt history while browsing with Up/Down; null = editing a new prompt.
  const hist = useRef<{ i: number; draft: string } | null>(null);
  const submit = () => {
    rememberPrompt(value);
    hist.current = null;
    onSubmit();
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, large ? 360 : 240)}px`;
  }, [value, large]);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  return (
    <div
      className={`composer-box ${large ? 'large' : ''} ${disabled ? 'disabled' : ''}`}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
            e.preventDefault();
            const all = [...e.dataTransfer.files];
            if (!all.length) {
              // Say why nothing happened (e.g. an app that drags virtual files without a disk path).
              const types = [...e.dataTransfer.types].join(', ') || 'nothing';
              window.dispatchEvent(new CustomEvent('foundry:toast', { detail: { tone: 'info', text: `Nothing to attach from that drop (it carried: ${types}). Drag files from File Explorer.` } }));
              return;
            }
            // Files from disk are mentioned by path (@C:/…), as dragging a file into Claude Code does; pasted image data is saved first.
            const paths = all.map((f) => (window as any).foundry.pathForFile?.(f) as string | undefined);
            const onDisk = all.map((f, i) => ({ f, path: paths[i] })).filter((x) => x.path);
            const unsaved = all.filter((f, i) => !paths[i] && f.type.startsWith('image/'));
            const slash = (p: string) => p.split(String.fromCharCode(92)).join('/');
            const refs = onDisk.map((x) => (x.f.type.startsWith('image/') ? `[image: ${slash(x.path!)}]` : `@${slash(x.path!)}`));
            const next = refs.length ? `${value}${value && !/\s$/.test(value) ? ' ' : ''}${refs.join(' ')} ` : value;
            if (refs.length) onChange(next);
            if (unsaved.length) void attachImages(unsaved, next, onChange);
            if (!refs.length && !unsaved.length) window.dispatchEvent(new CustomEvent('foundry:toast', { detail: { tone: 'info', text: 'That file has no disk path to mention (it may come from inside an archive or another app).' } }));
      }}
    >
      <textarea
        ref={ref}
        className="composer-text"
        value={value}
        onPaste={(e) => {
          const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
          if (!files.length) return;
          e.preventDefault();
          void attachImages(files, value, onChange);
        }}
        placeholder={placeholder}
        rows={large ? 3 : 1}
        disabled={disabled}
        onChange={(e) => {
          hist.current = null;
          onChange(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (value.trim() && (!busy || allowWhileBusy)) submit();
            return;
          }
          if (e.key === 'Tab' && e.shiftKey && onShiftTab) {
            e.preventDefault();
            onShiftTab();
            return;
          }
          // Up/Down at the edges of the box walk through earlier prompts.
          const el = e.currentTarget;
          const atTop = el.selectionStart === 0 && el.selectionEnd === 0;
          const atEnd = el.selectionStart === value.length;
          if (e.key === 'ArrowUp' && (atTop || !value) && !e.shiftKey) {
            const h = readHistory();
            const i = (hist.current?.i ?? h.length) - 1;
            if (i < 0) return;
            e.preventDefault();
            hist.current = { i, draft: hist.current?.draft ?? value };
            onChange(h[i]);
          } else if (e.key === 'ArrowDown' && hist.current && atEnd && !e.shiftKey) {
            const h = readHistory();
            const i = hist.current.i + 1;
            e.preventDefault();
            if (i >= h.length) {
              onChange(hist.current.draft);
              hist.current = null;
            } else {
              hist.current = { ...hist.current, i };
              onChange(h[i]);
            }
          }
        }}
      />
      <div className="composer-bar">
        <div className="composer-chips">{chips}</div>
        <button className="send-btn" disabled={disabled || (busy && !allowWhileBusy) || !value.trim()} onClick={submit} title="Send (Enter)">
          {busy ? <span className="spinner small" /> : '↑'}
        </button>
      </div>
      {footer && <div className="composer-footer">{footer}</div>}
    </div>
  );
}

/** Save pasted or dropped images and reference them in the message, like Claude Code's [Image #1]. */
async function attachImages(files: File[], value: string, onChange: (v: string) => void): Promise<void> {
  const refs: string[] = [];
  for (const f of files) {
    const buf = new Uint8Array(await f.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const path = await api.call<string>('attachments:save', { data: btoa(bin), ext: f.type.split('/')[1] });
    refs.push(`[image: ${path}]`);
  }
  const sep = value && !/\s$/.test(value) ? ' ' : '';
  onChange(`${value}${sep}${refs.join(' ')} `);
}
