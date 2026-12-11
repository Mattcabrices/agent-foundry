/** Ctrl+/ shows the keyboard shortcuts, like Claude Code's shortcut help. */
import React, { useEffect, useState } from 'react';

const KEYS: Array<[string, string]> = [
  ['Enter', 'Send'],
  ['Shift+Enter', 'New line'],
  ['↑ / ↓', 'Earlier prompts (in an empty box)'],
  ['Tab', 'Complete the / or @ suggestion'],
  ['Shift+Tab', 'Cycle mode (plan mode in a session; build / build only / plan on the home screen)'],
  ['Esc  or  Ctrl+C', 'Interrupt the agent'],
  ['Esc Esc', 'Undo the last change (when the agent is idle)'],
  ['Ctrl+N', 'New session'],
  ['Ctrl+K', 'Search sessions'],
  ['Ctrl+B', 'Show or hide the sidebar'],
  ['Ctrl+Shift+D', 'Changes pane'],
  ['Ctrl+F', 'Find in the conversation'],
  ['Ctrl+/', 'This list'],
  ['/', 'Commands (/help lists them)'],
  ['@', 'Mention an agent or a file'],
];

export function ShortcutHelp() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === '/') {
        e.preventDefault();
        setOpen((o) => !o);
      } else if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  if (!open) return null;
  return (
    <div className="shortcut-overlay" onClick={() => setOpen(false)}>
      <div className="shortcut-card" onClick={(e) => e.stopPropagation()}>
        <h3>Keyboard shortcuts</h3>
        <table>
          <tbody>
            {KEYS.map(([k, what]) => (
              <tr key={k}>
                <td className="kbd-cell">
                  <span className="kbd">{k}</span>
                </td>
                <td>{what}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="muted small">Esc or click outside to close</div>
      </div>
    </div>
  );
}
