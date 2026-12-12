/**
 * Codex through its experimental `codex app-server` protocol (JSON-RPC over stdio), used when an agent sets
 * `"streaming": true`. Unlike `codex exec --json`, it reports the reply as it is written (item/agentMessage/delta),
 * per-call token usage (real context size) and file diffs. Opt-in because the protocol is marked experimental.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { agentEnv } from '../config.ts';
import { cmdQuote, killTree, resolveCommand, trackProcess } from '../proc.ts';
import { oneLine } from '../ui.ts';
import type { AgentRunRequest, AgentRunResult } from './types.ts';
import { browserMcpOverrides } from './browser.ts';

/** Notifications too chatty for the run log (the final items carry the same content). */
const NOISY = /^\{"method":"(item\/agentMessage\/delta|item\/commandExecution\/outputDelta|command\/exec\/outputDelta|process\/outputDelta|item\/fileChange\/outputDelta|item\/reasoning\/(summaryTextDelta|textDelta)|item\/plan\/delta)"/;

export async function runCodexAppServer(req: AgentRunRequest, command: string | undefined): Promise<AgentRunResult> {
  const { config } = req;
  const cmd = resolveCommand(command ?? 'codex');
  if (!cmd) throw new Error(`Cannot find "${command ?? 'codex'}" on PATH`);
  const sandbox = req.mode === 'review' ? 'read-only' : (config.sandbox ?? 'workspace-write');
  const effort = config.effort ? (config.effort === 'max' ? 'xhigh' : config.effort) : undefined;
  // Config overrides from the agent (e.g. the lead's Foundry tools) apply here too; exec-only flags are skipped.
  const args = ['app-server', '-c', 'features.multi_agent=false', ...browserMcpOverrides(req), ...configOverrides(config.extraArgs ?? [])];
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of agentEnv(config).unset) delete env[k];
  Object.assign(env, agentEnv(config).env);

  const child = cmd.shell
    ? spawn([cmdQuote(cmd.path), ...args.map(cmdQuote)].join(' '), { cwd: req.cwd, env, shell: true, windowsHide: true })
    : spawn(cmd.path, args, { cwd: req.cwd, env, windowsHide: true });
  trackProcess(child.pid, true);
  if (child.pid) req.onSpawn?.(child.pid);

  const started = Date.now();
  const log = (s: string) => { try { appendFileSync(req.logFile, s); } catch { /* best effort */ } };
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let threadId: string | undefined;
  let lastText = '';
  let partial = '';
  let partialAt = 0;
  let failure: string | undefined;
  let total: any;
  let last: any;
  let stderr = '';
  let finish!: (status: string) => void;
  const turnDone = new Promise<string>((r) => (finish = r));

  const send = (msg: object) => {
    const line = JSON.stringify(msg);
    log(`> ${line}\n`);
    child.stdin.write(line + '\n');
  };
  const request = (method: string, params: unknown) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });

  const onItem = (item: any) => {
    switch (item?.type) {
      case 'agentMessage':
        if (item.text?.trim()) {
          lastText = item.text;
          partial = '';
          req.onPartial?.('');
          req.onEvent({ kind: 'text', text: item.text });
        }
        break;
      case 'reasoning': {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join('\n').trim();
        if (text) req.onEvent({ kind: 'thinking', text });
        break;
      }
      case 'commandExecution': {
        const code = item.exitCode === null || item.exitCode === undefined ? '' : ` → ${item.exitCode}`;
        req.onEvent({ kind: 'tool', text: `$ ${oneLine(item.command ?? '', 120)}${code}` });
        if (typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.trim()) req.onEvent({ kind: 'toolout', text: item.aggregatedOutput.slice(-6000) });
        break;
      }
      case 'fileChange':
        for (const ch of item.changes ?? []) {
          const kind = typeof ch.kind === 'string' ? ch.kind : (ch.kind?.type ?? '');
          // Paths relative to the task folder, like the other agents' tool lines.
          const full = String(ch.path ?? '');
          const rel = full.toLowerCase().startsWith(req.cwd.toLowerCase()) ? full.slice(req.cwd.length).replace(/^[\\/]+/, '') : full;
          req.onEvent({ kind: 'tool', text: oneLine(`edit ${kind} ${rel}`.replace(/\s+/g, ' '), 140) });
          const diff = String(ch.diff ?? '').split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => !/^(---|\+\+\+|diff |index )/.test(l)).join('\n').trim();
          if (diff) req.onEvent({ kind: 'diff', text: diff.split('\n').slice(0, 400).join('\n') });
        }
        break;
      case 'mcpToolCall':
        req.onEvent({ kind: 'tool', text: `mcp ${item.server ?? ''}.${item.tool ?? ''}` });
        break;
      case 'webSearch':
        req.onEvent({ kind: 'tool', text: `search ${oneLine(item.query ?? '', 120)}` });
        break;
    }
  };

  const onMessage = (msg: any) => {
    // Response to one of our requests.
    if (msg.id !== undefined && !msg.method) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    // A request from the server (approvals): Foundry runs Codex without prompts, so decline anything asked.
    if (msg.id !== undefined && msg.method) {
      const decision = /approval/i.test(msg.method) ? { decision: 'decline' } : undefined;
      if (decision) send({ id: msg.id, result: decision });
      else send({ id: msg.id, error: { code: -32601, message: 'Not supported by Agent Foundry' } });
      return;
    }
    const p = msg.params ?? {};
    if (p.threadId && threadId && p.threadId !== threadId) return;
    switch (msg.method) {
      case 'item/agentMessage/delta':
        partial += p.delta ?? '';
        if (req.onPartial && Date.now() - partialAt > 120) {
          partialAt = Date.now();
          req.onPartial(partial);
        }
        break;
      case 'item/completed':
        onItem(p.item);
        break;
      case 'turn/plan/updated':
        if (Array.isArray(p.plan)) {
          const todos = p.plan.map((s: any) => ({ text: String(s.step ?? ''), status: s.status === 'inProgress' ? 'in_progress' : s.status === 'completed' ? 'completed' : 'pending' }));
          req.onEvent({ kind: 'todos', text: JSON.stringify(todos) });
        }
        break;
      case 'thread/tokenUsage/updated':
        total = p.tokenUsage?.total ?? total;
        last = p.tokenUsage?.last ?? last;
        break;
      case 'error':
        if (!p.willRetry) {
          failure = p.error?.message ?? 'error';
          req.onEvent({ kind: 'error', text: oneLine(failure!) });
        }
        break;
      case 'turn/completed':
        if (p.turn?.status === 'failed' && !failure) {
          failure = p.turn?.error?.message ?? 'turn failed';
          req.onEvent({ kind: 'error', text: oneLine(failure!) });
        }
        finish(p.turn?.status ?? 'completed');
        break;
    }
  };

  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      if (!NOISY.test(line)) log(line + '\n');
      try {
        onMessage(JSON.parse(line));
      } catch {
        /* not JSON: ignore */
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (s: string) => {
    stderr = (stderr + s).slice(-20_000);
    log(s.replace(/^/gm, '[stderr] '));
  });
  const exited = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? 1)));
  child.on('error', (e) => { failure = e.message; finish('failed'); });
  child.stdin.on('error', () => { /* the server may exit first */ });
  void exited.then((code) => {
    trackProcess(child.pid, false);
    for (const p of pending.values()) p.reject(new Error(`codex app-server exited (${code})`));
    pending.clear();
    finish('exited');
  });
  const timer = setTimeout(() => { failure = 'timed out'; finish('timeout'); }, (config.timeoutMinutes ?? 45) * 60_000);

  let status = 'failed';
  try {
    await request('initialize', { clientInfo: { name: 'agent-foundry', title: 'Agent Foundry', version: '0.4.1' }, capabilities: null });
    send({ method: 'initialized' });
    const common = { cwd: req.cwd, approvalPolicy: 'never', sandbox, ...(config.model ? { model: config.model } : {}) };
    const t = req.resumeSessionId
      ? await request('thread/resume', { threadId: req.resumeSessionId, ...common, excludeTurns: true })
      : await request('thread/start', common);
    threadId = t?.thread?.id ?? req.resumeSessionId;
    req.onEvent({ kind: 'info', text: `thread ${threadId} · model ${t?.model ?? config.model ?? '?'}` });
    await request('turn/start', {
      threadId,
      input: [{ type: 'text', text: req.prompt, text_elements: [] }],
      ...(effort ? { effort } : {}),
    });
    status = await turnDone;
  } catch (e: any) {
    failure ??= e.message;
  } finally {
    clearTimeout(timer);
    req.onPartial?.('');
    try { child.stdin.end(); } catch { /* already closed */ }
    killTree(child.pid);
  }
  const exitCode = await Promise.race([exited, new Promise<number>((r) => setTimeout(() => r(status === 'completed' ? 0 : 1), 3000))]);

  if (lastText) {
    try { writeFileSync(req.lastMessageFile, lastText); } catch { /* best effort */ }
  }
  const ok = status === 'completed' && !failure;
  const cached = total?.cachedInputTokens ?? 0;
  return {
    ok,
    exitCode: ok ? 0 : exitCode || 1,
    summary: lastText,
    sessionId: threadId,
    // Codex counts cached tokens inside inputTokens; report them separately (Anthropic convention).
    inputTokens: total ? (total.inputTokens ?? 0) - cached || undefined : undefined,
    cachedInputTokens: cached || undefined,
    outputTokens: total?.outputTokens || undefined,
    // The last model call's input is how full the conversation is (shown as "ctx" in the app).
    contextTokens: last ? last.inputTokens || undefined : undefined,
    durationMs: Date.now() - started,
    error: ok ? undefined : oneLine(failure ?? (status === 'interrupted' ? 'interrupted' : stderr || `turn ${status}`), 400),
  };
}

/** The `-c key=value`, `--enable` and `--disable` pairs from extraArgs: the flags `codex app-server` accepts. */
function configOverrides(extra: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < extra.length; i++) {
    const a = extra[i];
    if ((a === '-c' || a === '--config' || a === '--enable' || a === '--disable') && i + 1 < extra.length) out.push(a, extra[++i]);
    else if (/^--(config|enable|disable)=/.test(a)) out.push(a);
  }
  return out;
}
