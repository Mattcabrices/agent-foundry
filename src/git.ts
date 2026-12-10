import { execFileSync } from 'node:child_process';

export function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  } catch (e: any) {
    const msg = (e.stderr?.toString() || e.stdout?.toString() || e.message || '').trim();
    throw new Error(`git ${args.join(' ')} failed: ${msg}`);
  }
}

export function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export function repoRoot(cwd: string): string {
  const root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error('Not inside a git repository.');
  return root;
}

export function headSha(cwd: string): string {
  const sha = tryGit(cwd, ['rev-parse', 'HEAD']);
  if (!sha) throw new Error('This repository has no commits yet. Make an initial commit first.');
  return sha;
}

export function currentBranch(cwd: string): string {
  return tryGit(cwd, ['branch', '--show-current']) || 'HEAD';
}

export function isDirty(cwd: string): boolean {
  return git(cwd, ['status', '--porcelain']).length > 0;
}

export function addWorktree(repo: string, path: string, branch: string, base: string): void {
  git(repo, ['worktree', 'add', '-b', branch, path, base]);
}

export function removeWorktree(repo: string, path: string): void {
  tryGit(repo, ['worktree', 'remove', '--force', path]);
  tryGit(repo, ['worktree', 'prune']);
}

export function deleteBranch(repo: string, branch: string): void {
  tryGit(repo, ['branch', '-D', branch]);
}

/** Commit everything in the worktree. Falls back to a Foundry identity if git has none configured. */
export function commitAll(cwd: string, message: string, agent: string): boolean {
  git(cwd, ['add', '-A']);
  if (tryGit(cwd, ['diff', '--cached', '--quiet']) !== null) return false; // nothing staged
  const identity = tryGit(cwd, ['config', 'user.email'])
    ? []
    : ['-c', 'user.name=Agent Foundry', '-c', 'user.email=foundry@localhost'];
  git(cwd, [...identity, 'commit', '-q', '-m', message, '-m', `Agent: ${agent}\nGenerated-by: Agent Foundry`]);
  return true;
}

export function diff(cwd: string, base: string, stat = false): string {
  return git(cwd, ['diff', ...(stat ? ['--stat'] : []), base]);
}

export function commitsSince(cwd: string, base: string): number {
  return Number(tryGit(cwd, ['rev-list', '--count', `${base}..HEAD`]) ?? 0);
}

/** Merge, but leave conflicts in place (no abort) so an agent can resolve them. */
export function mergeKeepConflicts(cwd: string, ref: string, message: string): { ok: boolean; conflicts: string[]; output: string } {
  const identity = tryGit(cwd, ['config', 'user.email']) ? [] : ['-c', 'user.name=Agent Foundry', '-c', 'user.email=foundry@localhost'];
  try {
    return { ok: true, conflicts: [], output: git(cwd, [...identity, 'merge', '--no-ff', '-m', message, ref]) };
  } catch (e: any) {
    const conflicts = (tryGit(cwd, ['diff', '--name-only', '--diff-filter=U']) ?? '').split(/\r?\n/).filter(Boolean);
    if (!conflicts.length) tryGit(cwd, ['merge', '--abort']);
    return { ok: false, conflicts, output: e.message };
  }
}

export function mergeInProgress(cwd: string): boolean {
  return tryGit(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']) !== null;
}

/** Conclude an in-progress merge. Records the merge even when the result equals HEAD's tree. */
export function commitMerge(cwd: string, message: string, agent: string): void {
  const identity = tryGit(cwd, ['config', 'user.email']) ? [] : ['-c', 'user.name=Agent Foundry', '-c', 'user.email=foundry@localhost'];
  git(cwd, ['add', '-A']);
  git(cwd, [...identity, 'commit', '-q', '-m', message, '-m', `Agent: ${agent}
Generated-by: Agent Foundry`]);
}

/** Files that still contain conflict markers. */
export function filesWithConflictMarkers(cwd: string): string[] {
  const out = tryGit(cwd, ['grep', '-l', '-E', '^(<<<<<<<|>>>>>>>) ']) ?? '';
  return out.split(/\r?\n/).filter(Boolean);
}

export function merge(repo: string, branch: string, message: string): { ok: boolean; output: string } {
  const identity = tryGit(repo, ['config', 'user.email'])
    ? []
    : ['-c', 'user.name=Agent Foundry', '-c', 'user.email=foundry@localhost'];
  try {
    return { ok: true, output: git(repo, [...identity, 'merge', '--no-ff', '-m', message, branch]) };
  } catch (e: any) {
    tryGit(repo, ['merge', '--abort']);
    return { ok: false, output: e.message };
  }
}
