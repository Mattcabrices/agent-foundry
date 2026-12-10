// Builds the desktop app into dist-gui/: Electron main, preload, MCP entry and the React window.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';

const out = 'dist-gui';
mkdirSync(out, { recursive: true });
const production = process.argv.includes('--production');

const node = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], sourcemap: !production, logLevel: 'warning' };

await Promise.all([
  build({ ...node, entryPoints: ['gui/main.ts'], outfile: `${out}/main.cjs` }),
  build({ ...node, entryPoints: ['gui/preload.ts'], outfile: `${out}/preload.cjs` }),
  build({ ...node, entryPoints: ['gui/mcp-entry.ts'], outfile: `${out}/mcp.cjs` }),
  build({
    entryPoints: ['gui/renderer/app.tsx'],
    outfile: `${out}/renderer.js`,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome130',
    jsx: 'automatic',
    minify: production,
    sourcemap: !production,
    define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
    logLevel: 'warning',
  }),
]);
copyFileSync('gui/renderer/index.html', `${out}/index.html`);
copyFileSync('gui/renderer/styles.css', `${out}/styles.css`);
console.log(`built ${out}/`);
