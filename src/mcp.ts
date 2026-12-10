/**
 * `foundry mcp`: an MCP server (stdio, JSON-RPC) that exposes Foundry to a lead agent such as Claude Code.
 * The lead delegates work to worker agents, waits for them, reads results and asks for fixes, all through
 * tool calls; no handoff files. Merging is deliberately not exposed: approval stays with the human.
 */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Foundry } from './foundry.ts';
import { agentEnv, applyOverrides } from './config.ts';
import { killAllProcesses } from './proc.ts';
import type { Task } from './store.ts';

const VERSION = '0.4.1';

type Json = Record<string, any>;

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Json;
  run: (args: Json) => Promise<string>;
}

export async function runMcpServer(cwd: string): Promise<void> {
  let foundry: Foundry | undefined;
  let initError: string | undefined;
  try {
    foundry = new Foundry(cwd);
    foundry.sessionKey = process.env.FOUNDRY_LEAD_SESSION;
    // A team setup chosen for this lead session (desktop app) arrives as JSON in the environment.
    if (process.env.FOUNDRY_SESSION_CONFIG) {
      foundry.sessionOverrides = JSON.parse(process.env.FOUNDRY_SESSION_CONFIG);
      foundry.cfg = applyOverrides(foundry.cfg, foundry.sessionOverrides);
    }
  } catch (e: any) {
    initError = e.message;
  }
  const f = () => {
    if (!foundry) throw new Error(`Foundry is not set up here: ${initError}`);
    return foundry;
  };

  // Work started by this server keeps running in the background; `wait` joins it.
  const inFlight = new Map<number, Promise<unknown>>();
  const track = (id: number, p: Promise<unknown>) => {
    const done = p.catch(() => undefined).finally(async () => {
      try { await f().deliverNotes(id); } catch { /* notes are retained for a later retry */ }
      inFlight.delete(id);
    });
    inFlight.set(id, done);
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const brief = (t: Task): string => {
    const fd = f();
    const busy = fd.busyRun(t);
    const gate = fd.gates(t);
    const last = [...t.runs].reverse().find((r) => r.kind === 'write' || r.kind === 'fix');
    const lines = [
      `#${t.id} ${busy ? `running (${busy.kind} by ${busy.agent})` : t.status} · writer ${t.agent} · ${t.title}`,
      `  tests: ${t.tests ? (t.tests.passed ? 'passed' : `FAILED (exit ${t.tests.exitCode})`) : 'not run'} · ${fd.describeReview(t)}`,
      `  merge gates: ${t.status === 'merged' ? 'merged' : gate.ok ? 'all passed (ready for the human to approve)' : gate.problems.join('; ')}`,
    ];
    if (t.dependsOn?.length) lines.push(`  stacked on: #${t.dependsOn.join(', #')}`);
    if (last?.error) lines.push(`  last error: ${last.error.slice(0, 400)}`);
    else if (last?.summary) lines.push(`  worker summary: ${last.summary.replace(/\s+/g, ' ').slice(0, 700)}`);
    if (t.review && t.review.verdict !== 'approve') lines.push(`  review notes: ${t.review.notes.replace(/\s+/g, ' ').slice(0, 900)}`);
    return lines.join('\n');
  };

  const tools: ToolDef[] = [
    {
      name: 'agents',
      description:
        'List the worker agents (models, whether each is usable right now) and how task kinds are routed. Call this first to decide who should do what.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        const fd = f();
        const out = fd.agentNames().map((n) => {
          const a = fd.cfg.agents[n];
          const s = fd.agentStatus(n);
          const model = a.model ?? agentEnv(a).env.ANTHROPIC_MODEL ?? 'default model';
          return `- ${n}: ${s.usable ? 'usable' : `UNAVAILABLE (${s.reason})`} · ${model}${a.effort ? ` · effort ${a.effort}` : ''}${
            a.description ? ` · ${a.description}` : ''
          }`;
        });
        const routes = Object.entries(fd.cfg.routing).map(([k, v]) => `${k}→${v}`).join(', ');
        return `Agents:\n${out.join('\n')}\nRouting by kind: ${routes}\nDefault writer: ${fd.cfg.defaultAgent} · default reviewer: ${fd.cfg.defaultReviewer}\nTest command: ${fd.cfg.testCommand ?? 'none'}`;
      },
    },
    {
      name: 'delegate',
      description:
        "Hand a self-contained piece of work to a worker agent. It runs in its own git worktree and branch; by default Foundry then runs the tests and has a different agent review it, fixing up to the configured rounds. Returns a delegation request id; no worker starts until the human approves it in the GUI. Use status to inspect requests and wait after approval. The worker sees only your prompt plus the repo, so include files, expected behaviour and acceptance criteria. Delegate independent pieces in parallel by calling this several times before waiting.",
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Complete instructions for the worker.' },
          agent: { type: 'string', description: 'Worker to use (see `agents`). Omit to route by kind.' },
          kind: { type: 'string', description: 'implement | fix | tests | refactor | docs | bulk. Used to route when agent is omitted.' },
          title: { type: 'string', description: 'Short title for the task.' },
          review: { type: 'boolean', description: 'Run tests + review + fix loop (default true). False = implement only.' },
          reviewMode: {
            type: 'string',
            enum: ['cross', 'self', 'none'],
            description:
              'cross = a different agent reviews (default, safest); self = the worker checks its own diff in the same turn (cheaper, for low-stakes work); none = tests only.',
          },
          reviewer: { type: 'string', description: 'Agent that reviews (default: a different usable agent).' },
          dependsOn: {
            type: 'array',
            items: { type: 'integer' },
            description:
              'Task ids this task builds on. If any are still running, the task is queued and starts automatically on top of their finished work.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      run: async (a) => {
        const fd = f();
        if (typeof a.prompt !== 'string' || !a.prompt.trim()) throw new Error('A non-empty prompt is required.');
        if (fd.cfg.team?.delegationLevel === 0) throw new Error('This session is set to do it yourself (delegation level 0).');
        const agent = a.agent ?? (a.kind ? fd.route(a.kind).agent : fd.cfg.defaultAgent);
        const depIds: number[] = a.dependsOn ?? [];
        depIds.forEach((id) => fd.store.get(id)); // fail fast on unknown ids

        const request = fd.store.registerDelegation({ parentTaskId: 0, source: `lead-${randomUUID()}`,
          agent, title: typeof a.title === 'string' ? a.title.slice(0, 160) : a.prompt.slice(0, 80), prompt: a.prompt,
          requesterSession: process.env.FOUNDRY_LEAD_SESSION,
          sessionOverrides: fd.sessionOverrides,
          options: { review: a.review, reviewMode: a.reviewMode, reviewer: a.reviewer, dependsOn: depIds } });
        return `Delegation request ${request.id} is awaiting explicit GUI approval. No worker has started. The user can review the helper and full instructions in the GUI delegation queue. Continue independent work or tell the user approval is needed; do not bypass this queue. Use status to inspect the request.`;
      },
    },
    {
      name: 'wait',
      description:
        'Wait until tasks finish (or the timeout passes), then report each one: status, tests, review verdict and notes, merge gates, worker summary. With no ids, waits for everything started in this session.',
      inputSchema: {
        type: 'object',
        properties: {
          taskIds: { type: 'array', items: { type: 'integer' } },
          timeoutSeconds: { type: 'integer', description: 'Default 600, max 1500.' },
        },
        additionalProperties: false,
      },
      run: async (a) => {
        const fd = f();
        fd.reconcile();
        const explicit = Boolean(a.taskIds?.length);
        const ids: number[] = explicit ? a.taskIds : [...inFlight.keys()];
        const requests = fd.store.listDelegations().filter((r) => r.parentTaskId === 0 && (!process.env.FOUNDRY_LEAD_SESSION || r.requesterSession === process.env.FOUNDRY_LEAD_SESSION));
        const needsApproval = requests.filter((r) => r.status === 'pending');
        if (!explicit && needsApproval.length) return needsApproval.map((r) => `Request ${r.id}: ${r.agent} · ${r.title} · awaiting GUI approval (not started)`).join('\n');
        if (!explicit) for (const r of requests) if (r.childTaskId && !ids.includes(r.childTaskId)) ids.push(r.childTaskId);
        if (!ids.length) return 'Nothing is running. (Use `status` to see existing tasks.)';
        const timeout = Math.min(Math.max(Number(a.timeoutSeconds ?? 600), 5), 1500) * 1000;
        let cancelled = false;
        const pending = ids.map((id) => inFlight.get(id) ?? (async () => {
          while (!cancelled) {
            const t = fd.store.get(id);
            if (!fd.busyRun(t) && !t.workflowPid && t.status !== 'running') return;
            await sleep(1000);
          }
        })());
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([Promise.all(pending), new Promise((r) => { timer = setTimeout(() => { timedOut = true; r(null); }, timeout); })]);
        } finally { cancelled = true; if (timer) clearTimeout(timer); }
        const report = ids.map((id) => brief(fd.store.get(id))).join('\n\n');
        return `${timedOut ? 'Timed out; some tasks are still running. Call wait again.\n\n' : ''}${report}`;
      },
    },
    {
      name: 'status',
      description: 'Brief status of open tasks (or the given ids) without waiting.',
      inputSchema: { type: 'object', properties: { taskIds: { type: 'array', items: { type: 'integer' } } }, additionalProperties: false },
      run: async (a) => {
        const fd = f();
        fd.reconcile();
        const tasks = a.taskIds?.length
          ? a.taskIds.map((id: number) => fd.store.get(id))
          : fd.store.list().filter((t) => t.status !== 'merged' && t.status !== 'rejected');
        const approvals = fd.store.listDelegations().map((r) => `Request ${r.id}: ${r.agent} · ${r.title} · ${r.status}${r.childTaskId ? ` · task #${r.childTaskId}` : ''}${r.error ? ` · ${r.error}` : ''}`);
        const parts = [...tasks.map(brief), ...approvals];
        return parts.length ? parts.join('\n\n') : 'No open tasks.';
      },
    },
    {
      name: 'diff',
      description: "Show a task's changes (git diff against its base). Use it to check a worker's work before reporting it.",
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'integer' }, stat: { type: 'boolean' }, maxChars: { type: 'integer' } },
        required: ['taskId'],
        additionalProperties: false,
      },
      run: async (a) => {
        const text = f().diff(a.taskId, Boolean(a.stat)) || '(no changes)';
        const max = Math.min(Number(a.maxChars ?? 60000), 200000);
        return text.length > max ? text.slice(0, max) + `\n… truncated (${text.length} chars total)` : text;
      },
    },
    {
      name: 'fix',
      description:
        "Send a task back to a worker with your instructions (plus any open review notes and failing tests). The worker continues its own session when possible. Afterwards Foundry re-runs the tests and the review. Returns immediately; use wait.",
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'integer' },
          message: { type: 'string', description: 'What to change.' },
          agent: { type: 'string', description: 'Different worker to do the fix (default: the original writer).' },
        },
        required: ['taskId', 'message'],
        additionalProperties: false,
      },
      run: async (a) => {
        const fd = f();
        const id = Number(a.taskId);
        if (inFlight.has(id) || f().store.get(id).workflowPid || f().busyRun(f().store.get(id))) throw new Error(`Task #${id} is already working; send a note or stop it first.`);
        f().clearStop(id);
        track(
          id,
          (async () => {
            const t = await fd.fix(id, { agent: a.agent, message: a.message });
            if (t.status !== 'failed') await fd.loop(id, { rounds: 0 });
          })(),
        );
        return `Fix started on #${id}. Call wait.`;
      },
    },
    {
      name: 'review',
      description: 'Have an agent (re-)review a task, read-only. Returns immediately; use wait.',
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'integer' }, reviewer: { type: 'string' } },
        required: ['taskId'],
        additionalProperties: false,
      },
      run: async (a) => {
        const id = Number(a.taskId);
        if (inFlight.has(id) || f().store.get(id).workflowPid || f().busyRun(f().store.get(id))) throw new Error(`Task #${id} is already working; send a note or stop it first.`);
        f().clearStop(id);
        track(id, f().review(id, { agent: a.reviewer }));
        return `Review started on #${id}. Call wait.`;
      },
    },
    {
      name: 'sync',
      description:
        "Bring a task up to date with the user's branch (e.g. after another task was merged): the worker resolves any conflicts, then tests and review re-run. Returns immediately; use wait.",
      inputSchema: { type: 'object', properties: { taskId: { type: 'integer' } }, required: ['taskId'], additionalProperties: false },
      run: async (a) => {
        const id = Number(a.taskId);
        if (inFlight.has(id) || f().store.get(id).workflowPid || f().busyRun(f().store.get(id))) throw new Error(`Task #${id} is already working; send a note or stop it first.`);
        f().clearStop(id);
        track(id, f().sync(id));
        return `Sync started on #${id}. Call wait.`;
      },
    },
    {
      name: 'stop',
      description: 'Stop a task and its process tree, keeping partial work. No further steps start until an explicit follow-up.',
      inputSchema: { type: 'object', properties: { taskId: { type: 'integer' } }, required: ['taskId'], additionalProperties: false },
      run: async (a) => { f().stop(Number(a.taskId)); return `Stop requested for #${a.taskId}.`; },
    },
    {
      name: 'note',
      description: 'Queue a note for the writer after its current step; on a stopped task it stays queued until resumed.',
      inputSchema: { type: 'object', properties: { taskId: { type: 'integer' }, text: { type: 'string' } }, required: ['taskId', 'text'], additionalProperties: false },
      run: async (a) => {
        const id = Number(a.taskId);
        f().addNote(id, a.text);
        if (!inFlight.has(id)) track(id, f().deliverNotes(id));
        return `Note queued for #${id}.`;
      },
    },
    {
      name: 'memory_add',
      description: 'Record a durable project fact or convention in shared memory; every agent sees it in future prompts.',
      inputSchema: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'], additionalProperties: false },
      run: async (a) => {
        f().addMemory(a.fact);
        return 'Saved to shared memory.';
      },
    },
  ];

  const send = (msg: Json) => process.stdout.write(JSON.stringify(msg) + '\n');
  const reply = (id: unknown, result: Json) => send({ jsonrpc: '2.0', id, result });
  const fail = (id: unknown, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const handle = async (msg: Json) => {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'foundry', version: VERSION },
          instructions:
            'Agent Foundry: delegate work to worker agents (each in its own git worktree, with tests and cross-review), wait for results, ask for fixes. Merging is done by the human with `foundry approve`.',
        });
      case 'ping':
        return isRequest ? reply(id, {}) : undefined;
      case 'tools/list':
        return reply(id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case 'tools/call': {
        const tool = tools.find((t) => t.name === params?.name);
        if (!tool) return reply(id, { content: [{ type: 'text', text: `Unknown tool ${params?.name}` }], isError: true });
        try {
          const text = await tool.run(params?.arguments ?? {});
          return reply(id, { content: [{ type: 'text', text }] });
        } catch (e: any) {
          return reply(id, { content: [{ type: 'text', text: e.message ?? String(e) }], isError: true });
        }
      }
      default:
        if (isRequest && !String(method).startsWith('notifications/')) return fail(id, -32601, `Method not found: ${method}`);
    }
  };

  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: Json;
    try {
      msg = JSON.parse(line);
    } catch {
      return fail(null, -32700, 'Parse error');
    }
    void handle(msg);
  });
  await new Promise<void>((resolve) => rl.on('close', () => resolve()));
  // Client went away: let running workers finish their current step, but don't hang forever.
  if (inFlight.size) await Promise.race([Promise.all(inFlight.values()), new Promise((r) => setTimeout(r, 5000))]);
  killAllProcesses();
}
