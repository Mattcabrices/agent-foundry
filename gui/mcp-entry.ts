/** `foundry mcp` for the desktop app: run by the Electron binary in Node mode (ELECTRON_RUN_AS_NODE=1). */
import { runMcpServer } from '../src/mcp.ts';

runMcpServer(process.cwd()).then(
  () => process.exit(0),
  (e) => {
    process.stderr.write(String(e?.stack ?? e) + '\n');
    process.exit(1);
  },
);
