/** Ctrl+F: find text in the conversation (Chromium's find-in-page, driven from the main process). */
import React, { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';

export function FindBar() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [result, setResult] = useState<{ active: number; matches: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setOpen(true);
        setTimeout(() => input.current?.select(), 0);
      }
    };
    window.addEventListener('keydown', onKey);
    const off = api.on('foundry:find', (r: { active: number; matches: number }) => setResult(r));
    return () => {
      window.removeEventListener('keydown', onKey);
      off();
    };
  }, []);

  const close = () => {
    setOpen(false);
    setResult(null);
    void api.call('find:stop', {});
  };
  const search = (forward = true, next = true) => {
    if (!text) return;
    void api.call('find:start', { text, forward, findNext: next });
  };

  if (!open) return null;
  return (
    <div className="find-bar" role="search">
      <input
        ref={input}
        autoFocus
        value={text}
        placeholder="Find in conversation"
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value) void api.call('find:start', { text: e.target.value, forward: true, findNext: false });
          else {
            setResult(null);
            void api.call('find:stop', {});
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            search(!e.shiftKey);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
      <span className="muted small find-count">{result && text ? `${result.matches ? result.active : 0}/${result.matches}` : ''}</span>
      <button className="icon-btn" title="Previous (Shift+Enter)" onClick={() => search(false)}>
        ↑
      </button>
      <button className="icon-btn" title="Next (Enter)" onClick={() => search(true)}>
        ↓
      </button>
      <button className="icon-btn" title="Close (Esc)" onClick={close}>
        ✕
      </button>
    </div>
  );
}
