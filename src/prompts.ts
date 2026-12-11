import type { FoundryConfig } from './config.ts';
import type { Task } from './store.ts';

const MAX_DIFF = 120_000;

function memoryBlock(memory: string): string {
  return memory ? `## Shared project memory\n\n${memory}\n\n` : '';
}

function ground(agent: string, task: Task, cfg: FoundryConfig): string {
  return [
    `You are ${agent}, one of several AI coding agents coordinated by Agent Foundry.`,
    `You are working in an isolated git worktree on branch \`${task.branch}\` (based on \`${task.baseBranch}\`).`,
    'Rules:',
    '- Only modify files inside this working directory.',
    '- In messages, `@path` names a project file and `[image: <path>]` is a screenshot the user attached: open that image file to see it.',
    workerDelegation(task),
    '- Do not push, switch branches, or rewrite history. Agent Foundry commits your changes after you finish.',
    cfg.testCommand
      ? `- The project's test command is \`${cfg.testCommand}\`. Run it before you finish if you can.`
      : '- Run whatever checks the project has before you finish, if you can.',
    '',
  ].join('\n');
}

export function workerDelegation(task: Task): string {
  return [
    '- You may ask for other agents or Foundry workers, provided each child is visible in the Foundry GUI and explicitly approved there before starting.',
    '- To request a child, create a NEW JSON file at .foundry/state/delegations/<unique-name>.json inside this worktree: {"agent":"configured-agent-name","title":"short job","prompt":"complete task and acceptance criteria"}. Do not edit that file after submitting it.',
    '- The GUI presents the proposal for approval and launches an isolated child task outside your sandbox. Do not directly launch another CLI, native sub-agent, or foundry run/auto/plan/lead to bypass this approval and visibility.',
    '- Continue independent work or finish with the request pending; do not wait indefinitely for approval. The user can resume you with the child result. Child work starts from the project HEAD, so put needed context in its prompt. Do not claim a child ran unless its result was provided.',
    `- Your Foundry task id is #${task.id}.`,
  ].join('\n');
}

const SUMMARY_ASK =
  'When you are done, finish with a short summary: what you changed, how you verified it, and anything left open.';

/** Self-check mode: the writer reviews its own work in the same turn; its verdict counts as the review. */
function selfCheckAsk(task: Task, cfg: FoundryConfig): string {
  return [
    '## Self-check (this counts as the review)',
    'No separate reviewer will look at this work, so check it yourself before you finish:',
    `1. Read your full diff (\`git diff ${task.baseSha.slice(0, 10)}\`) against the task and its acceptance criteria.`,
    `2. Run the project's checks${cfg.testCommand ? ` (\`${cfg.testCommand}\`)` : ''}.`,
    '3. Fix anything wrong, missing, or not asked for.',
    'Then finish with a short summary (what you changed, how you verified it, anything left open) and a final line that is exactly one of:',
    'VERDICT: APPROVE            (the task is fully done and verified)',
    'VERDICT: CHANGES_REQUESTED  (something is still wrong or unfinished; say what)',
  ].join('\n');
}

function closing(task: Task, cfg: FoundryConfig, selfCheck: boolean): string {
  return selfCheck ? selfCheckAsk(task, cfg) : SUMMARY_ASK;
}

function feedbackHeading(task: Task): string {
  return task.review?.kind === 'self' ? 'Open items from your self-check' : `Review feedback from ${task.review?.agent}`;
}

export function writePrompt(agent: string, task: Task, cfg: FoundryConfig, memory: string, selfCheck = false): string {
  return `${ground(agent, task, cfg)}\n${memoryBlock(memory)}## Task\n\n${task.prompt}\n\n${closing(task, cfg, selfCheck)}\n`;
}

export function reviewPrompt(reviewer: string, task: Task, diffText: string, memory: string): string {
  const clipped =
    diffText.length > MAX_DIFF
      ? diffText.slice(0, MAX_DIFF) + `\n... [diff truncated; run \`git diff ${task.baseSha}\` to see the rest]`
      : diffText;
  const tests = task.tests
    ? `Test result: ${task.tests.passed ? 'PASSED' : `FAILED (exit ${task.tests.exitCode})`}.`
    : 'Tests have not been run.';
  return [
    `You are ${reviewer}, acting as code reviewer for Agent Foundry.`,
    `Another agent (${task.agent}) implemented the task below in this worktree. Do NOT modify any files; only read and review.`,
    '',
    memoryBlock(memory) + '## Task that was requested',
    '',
    task.prompt,
    '',
    `## Changes (git diff against ${task.baseSha.slice(0, 10)})`,
    '',
    '```diff',
    clipped || '(no changes)',
    '```',
    '',
    tests,
    '',
    '## What to do',
    'Check whether the change correctly and completely does what was asked. Look for bugs, missed requirements,',
    'broken edge cases, security problems and changes that were not asked for. You may read files for context.',
    'Ignore pure style preferences.',
    '',
    'Reply with a numbered list of required changes (or "No required changes."), then one or two sentences on what you',
    'checked to reach your verdict, then a final line that is exactly one of:',
    'VERDICT: APPROVE',
    'VERDICT: CHANGES_REQUESTED',
    '',
  ].join('\n');
}

export function fixPrompt(agent: string, task: Task, cfg: FoundryConfig, memory: string, extra?: string, selfCheck = false): string {
  const parts = [ground(agent, task, cfg), memoryBlock(memory) + '## Original task', '', task.prompt, ''];
  const history = task.runs.filter((r) => r.kind === 'write' || r.kind === 'fix').slice(-8).map((r) => `${r.agent}: ${(r.summary || r.error || '').slice(0, 3000)}`).join('\n\n');
  if (history) parts.push('## Previous turns in this conversation', history, '');
  parts.push('This worktree already contains a first attempt (see `git log` and `git diff ' + task.baseSha.slice(0, 10) + '`).', '');
  if (task.review && task.review.verdict !== 'approve') {
    parts.push(`## ${feedbackHeading(task)}`, '', task.review.notes, '');
  }
  if (task.tests && !task.tests.passed) {
    parts.push(`## Tests are failing`, '', `\`${cfg.testCommand}\` exited with ${task.tests.exitCode}. Make them pass.`, '');
  }
  if (extra) parts.push('## Additional instructions', '', extra, '');
  parts.push('Address all of the above.', closing(task, cfg, selfCheck), '');
  return parts.join('\n');
}

export function parseVerdict(text: string): 'approve' | 'changes' | 'unknown' {
  const matches = [...text.matchAll(/VERDICT:\s*\**\s*(APPROVE|CHANGES[_ ]REQUESTED)/gi)];
  if (!matches.length) return 'unknown';
  return matches[matches.length - 1][1].toUpperCase() === 'APPROVE' ? 'approve' : 'changes';
}

/** Short follow-up for an agent that is continuing its own earlier session in this worktree. */
export function fixResumePrompt(task: Task, cfg: FoundryConfig, extra?: string, selfCheck = false): string {
  const parts = ['Agent Foundry here, following up on the work you just did in this worktree.', workerDelegation(task), ''];
  if (task.review && task.review.verdict !== 'approve') {
    parts.push(`## ${feedbackHeading(task)}`, '', task.review.notes, '');
  }
  if (task.tests && !task.tests.passed) {
    parts.push('## Tests are failing', '', `\`${cfg.testCommand}\` exited with ${task.tests.exitCode}. Make them pass.`, '');
  }
  if (extra) parts.push('## Additional instructions', '', extra, '');
  parts.push('Address all of the above. Same rules as before: stay in this directory, do not push or switch branches.', closing(task, cfg, selfCheck), '');
  return parts.join('\n');
}

export interface PlannedTask {
  id: number;
  title: string;
  kind: string;
  prompt: string;
  dependsOn: number[];
}

export interface PlannerOutput {
  summary: string;
  tasks: PlannedTask[];
}

export function plannerPrompt(planner: string, request: string, kinds: Record<string, string>, memory: string, testCommand?: string): string {
  return [
    `You are ${planner}, acting as the planner for Agent Foundry, which coordinates several AI coding agents.`,
    'You are in the root of the repository, read-only. Explore it as much as you need to understand the structure, then',
    'split the request below into tasks that separate agents will implement, each in its own git worktree and branch.',
    'Every task is implemented, tested, reviewed by a different agent, and merged by a human on its own.',
    '',
    memoryBlock(memory) + '## Request',
    '',
    request,
    '',
    '## How to split',
    '- Prefer few, substantial, independently reviewable tasks (usually 1-6; never more than 8). Do not split for its own sake.',
    '- Prefer independent tasks so they can run in parallel. Use dependsOn only when a task truly needs code from an earlier one;',
    '  a dependent task is built on top of its dependencies\' branches.',
    '- Each prompt must be self-contained: the implementing agent sees only that prompt plus the repo. Name the files/areas,',
    '  the expected behaviour and acceptance criteria' + (testCommand ? ` (tests run with \`${testCommand}\`).` : '.'),
    '- Assign each task one kind; Foundry routes kinds to agents:',
    ...Object.entries(kinds).map(([k, d]) => `  - ${k}: ${d}`),
    '',
    '## Output',
    'Reply with a short explanation, then exactly one fenced ```json block of this shape (ids start at 1; dependsOn lists earlier ids):',
    '```json',
    '{"summary": "one sentence", "tasks": [{"id": 1, "title": "short title", "kind": "implement", "prompt": "full instructions", "dependsOn": []}]}',
    '```',
    '',
  ].join('\n');
}

export function parsePlannerOutput(text: string, kinds: Record<string, string>): PlannerOutput {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const candidates = blocks.length ? blocks.reverse() : [text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)];
  let raw: any;
  for (const c of candidates) {
    try {
      raw = JSON.parse(c);
      if (raw && Array.isArray(raw.tasks)) break;
    } catch {
      /* try next */
    }
  }
  if (!raw || !Array.isArray(raw.tasks) || !raw.tasks.length) throw new Error('Planner did not return a JSON task list.');
  const seen = new Set<number>();
  const tasks: PlannedTask[] = raw.tasks.slice(0, 8).map((t: any, i: number) => {
    const id = Number.isInteger(t.id) ? t.id : i + 1;
    if (seen.has(id)) throw new Error(`Planner returned duplicate task id ${id}.`);
    const deps = (Array.isArray(t.dependsOn) ? t.dependsOn : []).map(Number).filter((d: number) => seen.has(d));
    seen.add(id);
    if (!t.prompt || !String(t.prompt).trim()) throw new Error(`Planner task ${id} has no prompt.`);
    return {
      id,
      title: String(t.title ?? `Task ${id}`).slice(0, 100),
      kind: kinds[t.kind] ? t.kind : 'implement',
      prompt: String(t.prompt).trim(),
      dependsOn: deps,
    };
  });
  return { summary: String(raw.summary ?? '').trim(), tasks };
}

/** Ask an agent to finish a merge of dependency branches that conflicted. */
export function resolvePrompt(agent: string, task: Task, ref: string, conflicts: string[], memory: string): string {
  return [
    `You are ${agent}, working for Agent Foundry in an isolated git worktree on branch \`${task.branch}\`.`,
    `This task builds on several earlier tasks. Merging \`${ref}\` into this branch produced conflicts in:`,
    ...conflicts.map((f) => `- ${f}`),
    '',
    'Resolve every conflict so that BOTH sides\' changes are kept and work together (both branches were reviewed and',
    'approved separately). Remove all conflict markers. Run the tests if you can. Do not start on any other work, do not',
    'commit, push or switch branches; Agent Foundry completes the merge commit after you finish.',
    '',
    memoryBlock(memory) + '## Context: the task that comes next (do NOT do it yet)',
    '',
    task.prompt,
    '',
    'Finish with a short summary of how you resolved each conflict.',
    '',
  ].join('\n');
}
