/**
 * Builds a single self-contained executable with Bun: `npm run build` -> dist/foundry(.exe)
 * Ink has an optional React DevTools integration; we stub it out so it isn't bundled.
 */
declare const Bun: any;

const stubDevtools = {
  name: 'stub-react-devtools',
  setup(build: any) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'stub' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: 'export default { initialize() {}, connectToDevTools() {} };',
      loader: 'js',
    }));
  },
};

const target = process.argv[2]; // optional, e.g. bun-linux-x64 or bun-darwin-arm64
const ext = (target ?? process.platform).includes('win') ? '.exe' : '';
const outfile = `dist/foundry${target ? '-' + target.replace(/^bun-/, '') : ''}${ext}`;

const result = await Bun.build({
  entrypoints: ['src/cli.ts'],
  compile: target ? { target, outfile } : { outfile },
  minify: true,
  define: { 'process.env.DEV': '"false"' },
  plugins: [stubDevtools],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`built ${outfile}`);
