/**
 * "Browser for agents": a Playwright MCP server (Microsoft's @playwright/mcp) handed to Claude-driven agents and
 * Codex for a run, so they can open pages, click, read and take screenshots. It uses the installed Microsoft Edge
 * (no browser download), an in-memory profile (none of your cookies or logins) and saves screenshots to the run's
 * folder, which the app shows in its Browser pane.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface BrowserOptions {
  /** Where screenshots and page snapshots are saved. */
  outputDir: string;
  /** Show the browser window instead of running it hidden. */
  headed?: boolean;
}

/** The @playwright/mcp entry script: FOUNDRY_PLAYWRIGHT_MCP, or the global npm install. */
export function playwrightMcpCli(): string | null {
  const candidates = [
    process.env.FOUNDRY_PLAYWRIGHT_MCP,
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', '@playwright', 'mcp', 'cli.js') : undefined,
    '/usr/local/lib/node_modules/@playwright/mcp/cli.js',
    '/usr/lib/node_modules/@playwright/mcp/cli.js',
  ];
  return candidates.find((c): c is string => Boolean(c) && existsSync(c!)) ?? null;
}

/** Command and arguments that start the browser server for one run. */
export function browserServer(opts: BrowserOptions): { command: string; args: string[] } | null {
  const cli = playwrightMcpCli();
  if (!cli) return null;
  const args = [cli, '--browser', process.platform === 'win32' ? 'msedge' : 'chrome', '--isolated', '--output-dir', opts.outputDir];
  if (!opts.headed) args.push('--headless');
  // Under the desktop app, execPath is the app itself; use Node from PATH then.
  const isNode = /^node(\.exe)?$/i.test(process.execPath.split(/[\\/]/).pop() ?? '');
  return { command: isNode ? process.execPath : 'node', args };
}

/**
 * Codex `-c` overrides that add the browser server for one run, with its tools approved (a background run cannot
 * answer approval prompts). Empty when the run has no browser or the server is not installed.
 */
export function browserMcpOverrides(req: { browser?: BrowserOptions; onEvent: (e: { kind: 'info'; text: string }) => void }): string[] {
  if (!req.browser) return [];
  const server = browserServer(req.browser);
  if (!server) {
    req.onEvent({ kind: 'info', text: 'Browser for agents is on, but @playwright/mcp is not installed (npm install -g @playwright/mcp).' });
    return [];
  }
  mkdirSync(req.browser.outputDir, { recursive: true });
  return [
    '-c', `mcp_servers.browser.command=${JSON.stringify(server.command)}`,
    '-c', `mcp_servers.browser.args=[${server.args.map((a) => JSON.stringify(a)).join(',')}]`,
    '-c', 'mcp_servers.browser.default_tools_approval_mode="approve"',
  ];
}
