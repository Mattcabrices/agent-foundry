/** Worker-authored proposals are data only. They launch only when you approve them in the GUI, or when you have turned on auto-approve there (limited per parent). */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { Foundry } from './foundry.ts';

export function discoverDelegations(f: Foundry): void {
  for (const task of f.store.list()) {
    if (task.status === 'merged' || task.status === 'rejected' || task.stopRequested || !existsSync(task.worktree)) continue;
    const dir = join(task.worktree, '.foundry', 'state', 'delegations');
    if (!existsSync(dir)) continue;
    try {
    const root = realpathSync(task.worktree);
    const rel = relative(root, realpathSync(dir));
    if (rel.startsWith('..') || isAbsolute(rel)) continue;
    for (const name of readdirSync(dir).filter((n) => /^[a-zA-Z0-9_-]{1,100}\.json$/.test(n)).slice(0, 100)) {
      const file = join(dir, name);
      try {
        if (lstatSync(file).isSymbolicLink() || !statSync(file).isFile() || statSync(file).size > 100_000) continue;
        const p = JSON.parse(readFileSync(file, 'utf8'));
        if (typeof p.agent !== 'string' || !f.cfg.agents[p.agent] || typeof p.prompt !== 'string' || !p.prompt.trim()) continue;
        f.store.registerDelegation({ parentTaskId: task.id, source: name, agent: p.agent,
          prompt: p.prompt.trim(), title: typeof p.title === 'string' ? p.title.slice(0, 160) : p.prompt.slice(0, 80) });
      } catch { /* an incomplete proposal will be retried on the next poll */ }
    }
    } catch { /* worktree removed or directory changed during polling */ }
  }
}
