/** Small shared components: status dot, agent chip, chip pickers and the message composer. */
import React, { useEffect, useRef } from 'react';
import { agentColor, type TaskInfo } from './api.ts';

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
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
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
    <div className={`composer-box ${large ? 'large' : ''} ${disabled ? 'disabled' : ''}`}>
      <textarea
        ref={ref}
        className="composer-text"
        value={value}
        placeholder={placeholder}
        rows={large ? 3 : 1}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (value.trim() && (!busy || allowWhileBusy)) onSubmit();
          }
        }}
      />
      <div className="composer-bar">
        <div className="composer-chips">{chips}</div>
        <button className="send-btn" disabled={disabled || (busy && !allowWhileBusy) || !value.trim()} onClick={onSubmit} title="Send (Enter)">
          {busy ? <span className="spinner small" /> : '↑'}
        </button>
      </div>
    </div>
  );
}
