/**
 * Project settings screen for `foundry dash` (key `s`): edit the team, agents, routing, budgets and
 * review settings without touching JSON. Each value shows where it comes from (repo config, user config,
 * or Foundry's default) and changes are written back to that same layer.
 */
import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  buildConfig,
  readRepoConfig,
  readUserConfig,
  TASK_KINDS,
  writeRepoConfig,
  writeUserConfig,
  type AgentConfig,
  type FoundryConfig,
  type RawConfig,
} from '../config.ts';
import { agentStatusFor, type Foundry } from '../foundry.ts';

const h = React.createElement;
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

type Source = 'user' | 'repo' | 'default';
type RowType = 'agent' | 'enum' | 'bool' | 'number' | 'text' | 'preset' | 'action';

interface Row {
  section: string;
  label: string;
  path: string[];
  type: RowType;
  /** project = always the repo config; agent = the layer that already defines it (user first), else repo. */
  rule: 'project' | 'agent';
  options?: string[];
  help: string;
  action?: 'ping' | 'save';
}

interface Draft {
  repo: RawConfig;
  user: RawConfig;
}

// ---------- path helpers ----------

function getIn(obj: any, path: string[]): any {
  return path.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setIn(obj: any, path: string[], value: any): void {
  let o = obj;
  for (const k of path.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  const last = path[path.length - 1];
  if (value === undefined) delete o[last];
  else o[last] = value;
}

/** Remove now-empty objects along a path so configs stay tidy. */
function prune(obj: any, path: string[]): void {
  for (let depth = path.length - 1; depth >= 1; depth--) {
    const node = getIn(obj, path.slice(0, depth));
    if (!node || typeof node !== 'object' || Object.keys(node).length) return;
    const parent = depth === 1 ? obj : getIn(obj, path.slice(0, depth - 1));
    delete parent[path[depth - 1]];
  }
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x ?? {}));

function codexModels(): string[] {
  try {
    const p = join(homedir(), '.codex', 'models_cache.json');
    if (!existsSync(p)) return [];
    const slugs = [...readFileSync(p, 'utf8').matchAll(/"slug"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
    return [...new Set(slugs)].sort().reverse();
  } catch {
    return [];
  }
}

const ANTHROPIC_MODELS = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Known model ids to offer for an agent; empty means "type one". */
function modelSuggestions(ag: AgentConfig): string[] {
  if (ag.kind === 'codex') return codexModels();
  if (ag.kind === 'claude-code') return ag.envFile || ag.expectEnv ? [] : ANTHROPIC_MODELS; // non-Anthropic endpoints name their own models
  return ag.model ? [ag.model] : [];
}

function buildRows(cfg: FoundryConfig): Row[] {
  const agents = Object.keys(cfg.agents);
  const rows: Row[] = [
    { section: 'Team', label: 'Lead / planner', path: ['planner'], type: 'agent', rule: 'project', help: 'Splits big requests into tasks (foundry plan) and leads `foundry lead` sessions.' },
    { section: 'Team', label: 'Default writer', path: ['defaultAgent'], type: 'agent', rule: 'project', help: 'Agent used when a task names none.' },
    { section: 'Team', label: 'Default reviewer', path: ['defaultReviewer'], type: 'agent', rule: 'project', help: 'Cross-reviews work by other agents (falls back to another usable agent).' },
    {
      section: 'Team',
      label: 'Review mode',
      path: ['reviewMode'],
      type: 'enum',
      options: ['cross', 'self', 'none'],
      rule: 'project',
      help: 'cross: a different agent reviews in its own run. self: the writer checks its diff in the same turn (no extra run). none: tests only.',
    },
    { section: 'Team', label: 'Require cross review', path: ['requireCrossReview'], type: 'bool', rule: 'project', help: 'Approval needs an independent review even if tasks ran in self/none mode.' },
    { section: 'Team', label: 'Require review', path: ['requireReview'], type: 'bool', rule: 'project', help: 'Approval needs an approving review (or self-check).' },
    { section: 'Team', label: 'Require tests', path: ['requireTests'], type: 'bool', rule: 'project', help: 'Approval needs the test command to pass.' },
    { section: 'Team', label: 'Test command', path: ['testCommand'], type: 'text', rule: 'project', help: 'Run in each task worktree, e.g. npm test. Empty = none.' },
    { section: 'Team', label: 'Fix rounds', path: ['maxFixRounds'], type: 'number', rule: 'project', help: 'How many review → fix rounds the auto loop may do.' },
    { section: 'Team', label: 'Parallel plan steps', path: ['maxParallel'], type: 'number', rule: 'project', help: 'How many plan steps run at once.' },
    {
      section: 'Agents',
      label: 'Preset',
      path: ['__preset'],
      type: 'preset',
      options: ['all agents', ...agents.map((a) => `${a} only`)],
      rule: 'project',
      help: 'Enable all agents, or one agent for everything (roles + routing). Enter/→ to apply the next preset.',
    },
  ];
  for (const a of agents) {
    const models = modelSuggestions(cfg.agents[a]);
    rows.push(
      { section: 'Agents', label: `${a}: enabled`, path: ['agents', a, 'enabled'], type: 'bool', rule: 'project', help: `Use ${a} in this project.` },
      {
        section: 'Agents',
        label: `${a}: model`,
        path: ['agents', a, 'model'],
        type: 'text',
        options: models,
        rule: 'agent',
        help: models.length ? '←/→ pick a known model, Enter to type one, Del to clear.' : 'Enter to type a model id. Empty = the model from its env file / CLI default.',
      },
      { section: 'Agents', label: `${a}: effort`, path: ['agents', a, 'effort'], type: 'enum', options: EFFORTS, rule: 'agent', help: 'Reasoning effort. Higher = better on hard work, more usage.' },
    );
  }
  for (const kind of Object.keys(TASK_KINDS)) {
    rows.push({ section: 'Routing', label: kind, path: ['routing', kind], type: 'agent', rule: 'project', help: `${TASK_KINDS[kind]}. Unusable targets fall back to the default writer.` });
  }
  rows.push(
    { section: 'Budgets', label: 'Per task (USD)', path: ['budget', 'perTaskUsd'], type: 'number', rule: 'project', help: 'Stop starting runs on a task past this. Empty = no cap.' },
    { section: 'Budgets', label: 'Per run (USD)', path: ['budget', 'perRunUsd'], type: 'number', rule: 'project', help: 'Mid-run cap for Claude Code agents. Empty = no cap.' },
  );
  for (const a of [...agents, '*']) {
    rows.push({ section: 'Budgets', label: `Daily: ${a === '*' ? 'any other agent' : a}`, path: ['budget', 'dailyUsd', a], type: 'number', rule: 'project', help: 'Daily cap for this agent. Empty = no cap.' });
  }
  rows.push(
    { section: 'Actions', label: 'Ping agents', path: ['__ping'], type: 'action', action: 'ping', rule: 'project', help: 'Check every enabled agent answers, with the settings shown here (unsaved ones too).' },
    { section: 'Actions', label: 'Save', path: ['__save'], type: 'action', action: 'save', rule: 'project', help: 'Validate (pings changed agents) and write repo / user config.' },
  );
  return rows;
}

export function Settings({
  foundry: f,
  columns,
  rows: height,
  onClose,
}: {
  foundry: Foundry;
  columns: number;
  rows: number;
  onClose: (message?: string) => void;
}) {
  const [saved, setSaved] = useState<Draft>(() => ({ repo: readRepoConfig(f.repo), user: readUserConfig() }));
  const [draft, setDraft] = useState<Draft>(() => clone(saved));
  const [sel, setSel] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: 'info' | 'ok' | 'err' }>({ text: 'Enter/→ change · ← back · Del reset · p ping · S save · Esc close', tone: 'info' });
  const [pings, setPings] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [forceArmed, setForceArmed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [tick, setTick] = useState(0);

  const eff = useMemo(() => buildConfig(draft.repo, draft.user), [draft]);
  const savedEff = useMemo(() => buildConfig(saved.repo, saved.user), [saved]);
  const rowsList = useMemo(() => buildRows(eff), [eff]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const row = rowsList[Math.min(sel, rowsList.length - 1)];

  React.useEffect(() => {
    if (!busy) return;
    const iv = setInterval(() => setTick((t) => t + 1), 120);
    return () => clearInterval(iv);
  }, [busy]);

  // ---------- value plumbing ----------

  const sourceOf = (r: Row): Source => {
    if (r.rule === 'agent' && getIn(draft.user, r.path) !== undefined) return 'user';
    if (getIn(draft.repo, r.path) !== undefined) return 'repo';
    if (getIn(draft.user, r.path) !== undefined) return 'user';
    return 'default';
  };

  const valueOf = (r: Row): any => {
    if (r.type === 'preset') {
      const enabled = Object.keys(eff.agents).filter((a) => eff.agents[a].enabled !== false);
      return enabled.length === Object.keys(eff.agents).length ? 'all agents' : enabled.length === 1 ? `${enabled[0]} only` : 'custom';
    }
    const v = getIn(eff, r.path);
    if (r.type === 'bool' && r.path[0] === 'agents') return v !== false;
    return v;
  };

  const update = (fn: (d: Draft) => void) => {
    setDraft((d) => {
      const next = clone(d);
      fn(next);
      return next;
    });
    setForceArmed(false);
  };

  const write = (r: Row, value: any) =>
    update((d) => {
      const layer: 'user' | 'repo' = r.rule === 'agent' && getIn(d.user, r.path) !== undefined ? 'user' : 'repo';
      // An agent's `enabled: true` is the default; store only `false`.
      const v = r.type === 'bool' && r.path[0] === 'agents' && value === true ? undefined : value;
      setIn(d[layer], r.path, v);
      prune(d[layer], r.path);
    });

  const reset = (r: Row) =>
    update((d) => {
      const layer: 'user' | 'repo' = getIn(d.user, r.path) !== undefined && (r.rule === 'agent' || getIn(d.repo, r.path) === undefined) ? 'user' : 'repo';
      setIn(d[layer], r.path, undefined);
      prune(d[layer], r.path);
    });

  const applyPreset = (name: string) =>
    update((d) => {
      const agents = Object.keys(eff.agents);
      for (const a of agents) {
        setIn(d.repo, ['agents', a, 'enabled'], undefined);
        prune(d.repo, ['agents', a, 'enabled']);
      }
      for (const k of ['planner', 'defaultAgent', 'defaultReviewer']) delete (d.repo as any)[k];
      delete d.repo.routing;
      if (name !== 'all agents') {
        const only = name.replace(/ only$/, '');
        for (const a of agents) if (a !== only) setIn(d.repo, ['agents', a, 'enabled'], false);
        d.repo.planner = only;
        d.repo.defaultAgent = only;
        d.repo.defaultReviewer = only;
        d.repo.routing = Object.fromEntries(Object.keys(TASK_KINDS).map((k) => [k, only]));
      }
    });

  const cycle = (r: Row, dir: 1 | -1) => {
    const cur = valueOf(r);
    if (r.type === 'bool') return write(r, !cur);
    if (r.type === 'preset') {
      const opts = r.options!;
      const i = opts.indexOf(cur);
      return applyPreset(opts[(i + dir + opts.length) % opts.length]);
    }
    const opts =
      r.type === 'agent' ? Object.keys(eff.agents) : r.type === 'enum' ? (r.path.includes('effort') ? ['(default)', ...r.options!] : r.options!) : ['(default)', ...(r.options ?? [])];
    if (!opts.length) return;
    const i = opts.indexOf(cur ?? '(default)');
    const next = opts[(i + dir + opts.length) % opts.length];
    write(r, next === '(default)' ? undefined : next);
  };

  // ---------- actions ----------

  const pingAll = async (only?: string[]) => {
    const names = only ?? Object.keys(eff.agents).filter((a) => eff.agents[a].enabled !== false);
    const results: Record<string, string> = {};
    const failures: string[] = [];
    for (const n of names) {
      setBusy(`pinging ${n}`);
      const st = agentStatusFor(eff, n);
      if (!st.usable) {
        results[n] = `✖ ${st.reason}`;
        failures.push(`${n}: ${st.reason}`);
        setPings((p) => ({ ...p, [n]: results[n] }));
        continue;
      }
      const r = await f.ping(n, eff.agents[n]);
      results[n] = r.ok ? `✔ ${(r.ms / 1000).toFixed(1)}s${r.model ? ` · ${r.model}` : ''}` : `✖ ${r.error}`;
      if (!r.ok) failures.push(`${n}: ${r.error}`);
      setPings((p) => ({ ...p, [n]: results[n] }));
    }
    setBusy(null);
    return failures;
  };

  const validate = async (): Promise<string[]> => {
    const problems: string[] = [];
    for (const [k, label] of [
      ['planner', 'Lead / planner'],
      ['defaultAgent', 'Default writer'],
      ['defaultReviewer', 'Default reviewer'],
    ] as const) {
      const st = agentStatusFor(eff, eff[k]);
      if (!st.usable) problems.push(`${label} "${eff[k]}" is not usable (${st.reason})`);
    }
    for (const r of rowsList.filter((x) => x.type === 'number')) {
      const v = getIn(eff, r.path);
      if (v !== undefined && (typeof v !== 'number' || v < 0 || Number.isNaN(v))) problems.push(`${r.label} must be a positive number`);
    }
    // Ping agents whose model/effort/enablement changed, so a bad model id is caught before saving.
    const changed = Object.keys(eff.agents).filter((a) => {
      const before = savedEff.agents[a];
      const after = eff.agents[a];
      return after.enabled !== false && (!before || before.model !== after.model || before.effort !== after.effort || before.enabled === false);
    });
    if (changed.length) problems.push(...(await pingAll(changed)));
    return problems;
  };

  const save = async () => {
    if (!dirty) return setStatus({ text: 'Nothing to save.', tone: 'info' });
    if (!forceArmed) {
      setBusy('validating');
      const problems = await validate();
      setBusy(null);
      if (problems.length) {
        setForceArmed(true);
        return setStatus({ text: `${problems.join(' · ')}  →  press S again to save anyway`, tone: 'err' });
      }
    }
    const wrote: string[] = [];
    if (JSON.stringify(draft.repo) !== JSON.stringify(saved.repo)) {
      writeRepoConfig(f.repo, draft.repo);
      wrote.push('.foundry/config.json');
    }
    if (JSON.stringify(draft.user) !== JSON.stringify(saved.user)) {
      writeUserConfig(draft.user);
      wrote.push('~/.foundry/config.json');
    }
    f.reloadConfig();
    setSaved(clone(draft));
    setForceArmed(false);
    setStatus({ text: `Saved ${wrote.join(' and ')}.`, tone: 'ok' });
  };

  const commitEdit = () => {
    if (editing === null) return;
    const text = editing.trim();
    if (row.type === 'number') {
      if (text === '') write(row, undefined);
      else if (Number.isNaN(Number(text)) || Number(text) < 0) return setStatus({ text: 'Enter a positive number (or leave empty).', tone: 'err' });
      else write(row, Number(text));
    } else write(row, text === '' ? undefined : text);
    setEditing(null);
  };

  // ---------- keys ----------

  useInput((input, key) => {
    if (busy) return;
    if (confirmDiscard) {
      if (input === 'y' || input === 'Y') onClose('Settings: changes discarded.');
      else if (input === 'n' || input === 'N' || key.escape) setConfirmDiscard(false);
      return;
    }
    if (editing !== null) {
      if (key.escape) setEditing(null);
      else if (key.return) commitEdit();
      else if (key.backspace || key.delete) setEditing(editing.slice(0, -1));
      else if (input && !key.ctrl && !key.meta) setEditing(editing + input);
      return;
    }
    if (key.escape || input === 'q') {
      if (dirty) setConfirmDiscard(true);
      else onClose();
      return;
    }
    if (key.downArrow || input === 'j') setSel((s) => Math.min(rowsList.length - 1, s + 1));
    else if (key.upArrow || input === 'k') setSel((s) => Math.max(0, s - 1));
    else if (key.pageDown) setSel((s) => Math.min(rowsList.length - 1, s + 10));
    else if (key.pageUp) setSel((s) => Math.max(0, s - 10));
    else if (input === 'p') void pingAll();
    else if (input === 'S' || (key.ctrl && input === 's')) void save();
    else if (key.backspace || key.delete) {
      if (row.type !== 'action' && row.type !== 'preset') reset(row);
    } else if (key.leftArrow) {
      if (row.type !== 'text' || row.options?.length) cycle(row, -1);
    } else if (key.rightArrow || key.return || input === ' ') {
      if (row.type === 'action') void (row.action === 'ping' ? pingAll() : save());
      else if (row.type === 'number' || (row.type === 'text' && (key.return || !row.options?.length))) {
        const v = valueOf(row);
        setEditing(v === undefined ? '' : String(v));
      } else cycle(row, 1);
    }
  });

  // ---------- render ----------

  const lines: Array<{ kind: 'header'; text: string } | { kind: 'row'; index: number }> = [];
  let lastSection = '';
  rowsList.forEach((r, i) => {
    if (r.section !== lastSection) {
      lines.push({ kind: 'header', text: r.section });
      lastSection = r.section;
    }
    lines.push({ kind: 'row', index: i });
  });
  const listH = Math.max(5, height - 6);
  const inner = listH - 2; // the box border takes two lines
  const selLine = lines.findIndex((l) => l.kind === 'row' && l.index === sel);
  const start = Math.max(0, Math.min(selLine - Math.floor(inner / 2), lines.length - inner));
  const shown = lines.slice(start, start + inner);
  const labelW = 26;
  const valueW = Math.max(16, Math.min(44, columns - labelW - 30));

  const render = (r: Row, i: number) => {
    const isSel = i === sel;
    const src = r.type === 'action' || r.type === 'preset' ? null : sourceOf(r);
    const v: any = valueOf(r);
    let text: string;
    if (isSel && editing !== null) text = editing + '█';
    else if (r.type === 'action') text = r.action === 'save' ? (dirty ? 'unsaved changes' : 'saved') : '';
    else if (r.type === 'bool') text = v ? 'yes' : 'no';
    else if (v === undefined || v === '') text = r.type === 'number' ? 'none' : '(default)';
    else text = String(v);
    const agentName = r.path[0] === 'agents' && r.path[2] === 'enabled' ? r.path[1] : null;
    const st = r.type === 'agent' && v ? agentStatusFor(eff, v) : null;
    return h(
      Text,
      { key: `r${i}`, wrap: 'truncate-end', inverse: isSel },
      isSel ? '› ' : '  ',
      r.label.padEnd(labelW).slice(0, labelW),
      h(Text, { bold: true, color: r.type === 'action' ? 'cyan' : st && !st.usable ? 'red' : undefined }, text.padEnd(valueW).slice(0, valueW)),
      ' ',
      src ? h(Text, { color: src === 'user' ? 'magenta' : src === 'repo' ? 'cyan' : 'gray' }, `[${src}]`.padEnd(10)) : ''.padEnd(10),
      agentName && pings[agentName] ? h(Text, { color: pings[agentName].startsWith('✔') ? 'green' : 'red' }, ` ${pings[agentName]}`) : '',
      st && !st.usable ? h(Text, { color: 'red' }, ` ${st.reason}`) : '',
    );
  };

  return h(
    Box,
    { flexDirection: 'column', width: columns, height },
    h(
      Text,
      { wrap: 'truncate-end' },
      h(Text, { bold: true, color: 'cyan' }, ' ◆ Settings '),
      h(Text, { dimColor: true }, ` ${f.repo.split(/[\\/]/).pop()} · `),
      h(Text, { color: 'cyan' }, '[repo]'),
      h(Text, { dimColor: true }, ' .foundry/config.json  '),
      h(Text, { color: 'magenta' }, '[user]'),
      h(Text, { dimColor: true }, ' ~/.foundry/config.json  '),
      h(Text, { color: 'gray' }, '[default]'),
      h(Text, { dimColor: true }, ' built in  '),
      dirty ? h(Text, { color: 'yellow', bold: true }, '● unsaved') : null,
    ),
    h(
      Box,
      { flexDirection: 'column', height: listH, borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
      ...shown.map((l, j) => (l.kind === 'header' ? h(Text, { key: `h${j}`, bold: true, color: 'yellow' }, l.text) : render(rowsList[l.index], l.index))),
    ),
    h(Text, { dimColor: true, wrap: 'truncate-end' }, ` ${row?.help ?? ''}`),
    confirmDiscard
      ? h(Text, { color: 'yellow', bold: true }, ' Discard unsaved changes? ', h(Text, { inverse: true }, ' y / n '))
      : h(
          Text,
          { color: busy ? 'yellow' : status.tone === 'err' ? 'red' : status.tone === 'ok' ? 'green' : 'white', wrap: 'truncate-end' },
          busy ? ` ${SPIN[tick % SPIN.length]} ${busy}…` : ` ${status.text}`,
        ),
    h(Text, { dimColor: true, wrap: 'truncate-end' }, ' ↑↓ move · Enter/→ change · ← previous · Del reset to inherited · p ping · S save · Esc back'),
  );
}
