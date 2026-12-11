import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const isWin = process.platform === 'win32';

/** Every agent/test process we started, so a dashboard can stop them all on quit. */
const active = new Set<number>();

/** Register a child started outside runProc, so Stop all and quitting still kill it. */
export function trackProcess(pid: number | undefined, running: boolean): void {
  if (!pid) return;
  if (running) active.add(pid);
  else active.delete(pid);
}

export function activeProcessCount(): number {
  return active.size;
}

export function killAllProcesses(): void {
  for (const pid of active) killTree(pid);
  active.clear();
}

export interface Resolved {
  path: string;
  /** Windows .cmd/.bat shims must go through the shell. */
  shell: boolean;
}

/** Find an executable on PATH, including Windows .exe/.cmd shims. */
export function resolveCommand(name: string): Resolved | null {
  if (name.includes('/') || name.includes('\\')) {
    return existsSync(name) ? { path: name, shell: /\.(cmd|bat)$/i.test(name) } : null;
  }
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      if (existsSync(p)) {
        if (isWin && ext === '') continue; // extensionless files on Windows are usually sh scripts
        return { path: p, shell: /\.(cmd|bat)$/i.test(ext) };
      }
    }
  }
  return null;
}

/** Quote an argument for cmd.exe when we must use shell: true. */
export function cmdQuote(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^()%!,;=]/.test(arg)) return arg;
  return '"' + arg.replace(/"/g, '""') + '"';
}

export interface ProcOptions {
  cwd: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  /** Variables to remove from the inherited environment. */
  unsetEnv?: string[];
  timeoutMs?: number;
  /** Raw stdout/stderr is appended here. */
  logFile?: string;
  onStdoutLine?: (line: string) => void;
  /** Stdout lines for which this returns true are not written to logFile (e.g. streaming token deltas). */
  skipLogLine?: (line: string) => boolean;
  /** Called with the child's pid right after it starts (so a stop can kill exactly this process tree). */
  onSpawn?: (pid: number) => void;
}

export interface ProcResult {
  code: number;
  stderr: string;
  timedOut: boolean;
}

export function runProc(cmd: Resolved, opts: ProcOptions): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of opts.unsetEnv ?? []) delete env[k];
    Object.assign(env, opts.env);
    const child = cmd.shell
      ? spawn([cmdQuote(cmd.path), ...opts.args.map(cmdQuote)].join(' '), {
          cwd: opts.cwd,
          env,
          shell: true,
          windowsHide: true,
        })
      : spawn(cmd.path, opts.args, { cwd: opts.cwd, env, windowsHide: true });

    if (child.pid) {
      active.add(child.pid);
      opts.onSpawn?.(child.pid);
    }
    let stderr = '';
    let buf = '';
    let timedOut = false;
    const log = (s: string) => {
      if (opts.logFile) appendFileSync(opts.logFile, s);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (!opts.skipLogLine) log(chunk);
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (opts.skipLogLine && !opts.skipLogLine(line)) log(line + '\n');
        if (line.trim()) opts.onStdoutLine?.(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
      log(chunk.replace(/^/gm, '[stderr] '));
    });

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child.pid);
        }, opts.timeoutMs)
      : undefined;

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (child.pid) active.delete(child.pid);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (child.pid) active.delete(child.pid);
      if (buf.trim()) {
        if (opts.skipLogLine && !opts.skipLogLine(buf)) log(buf);
        opts.onStdoutLine?.(buf.trim());
      }
      resolve({ code: code ?? (timedOut ? 124 : 1), stderr, timedOut });
    });

    child.stdin.on('error', () => { /* a stopped process can close its input before end() */ });
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();
  });
}

export function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (isWin) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

/** Run a user-supplied shell command (like a test command), logging output and streaming it to `onChunk`. */
export function runShell(
  command: string,
  cwd: string,
  logFile: string,
  onChunk?: (text: string) => void,
  timeoutMs = 30 * 60_000,
  onSpawn?: (pid: number) => void,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: process.env });
    if (child.pid) {
      active.add(child.pid);
      onSpawn?.(child.pid);
    }
    const timer = setTimeout(() => killTree(child.pid), timeoutMs);
    const sink = (chunk: Buffer) => {
      appendFileSync(logFile, chunk);
      onChunk?.(chunk.toString('utf8'));
    };
    child.stdout.on('data', sink);
    child.stderr.on('data', sink);
    const done = (code: number) => {
      clearTimeout(timer);
      if (child.pid) active.delete(child.pid);
      resolve(code);
    };
    child.on('error', (e) => {
      appendFileSync(logFile, String(e));
      done(127);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}
