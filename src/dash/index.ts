import React from 'react';
import { render } from 'ink';
import { Foundry } from '../foundry.ts';
import { killAllProcesses } from '../proc.ts';
import type { Task } from '../store.ts';
import { App, type Bridge } from './app.ts';

export async function runDashboard(cwd: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('`foundry dash` needs an interactive terminal.');
  }
  const bridge: Bridge = { onTaskCreated: (_t: Task) => {} };
  const foundry = new Foundry(cwd, { onTaskCreated: (t) => bridge.onTaskCreated(t) });
  foundry.reconcile();

  const app = render(React.createElement(App, { foundry, bridge }), {
    alternateScreen: true,
    exitOnCtrlC: false,
    patchConsole: true,
  });
  try {
    await app.waitUntilExit();
  } finally {
    killAllProcesses();
  }
}
