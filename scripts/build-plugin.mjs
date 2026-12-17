// Bundle the Obsidian plugin into dist/plugin/ (main.js, manifest.json, styles.css).
// Fails if a Node built-in would be bundled or required: the plugin must run on Obsidian mobile.
import { builtinModules } from 'node:module';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const outdir = 'dist/plugin';

// Provided by Obsidian at runtime, as in the official sample plugin.
const external = [
  'obsidian',
  'electron',
  '@codemirror/autocomplete',
  '@codemirror/collab',
  '@codemirror/commands',
  '@codemirror/language',
  '@codemirror/lint',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  '@lezer/common',
  '@lezer/highlight',
  '@lezer/lr',
];

const nodeBuiltins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

const rejectNodeBuiltins = {
  name: 'reject-node-builtins',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /.*/ }, (args) =>
      nodeBuiltins.has(args.path) || nodeBuiltins.has(args.path.split('/')[0])
        ? { errors: [{ text: `Node built-in "${args.path}" imported by ${args.importer}` }] }
        : undefined,
    );
  },
};

await mkdir(outdir, { recursive: true });
await build({
  entryPoints: ['src/plugin/main.ts'],
  outfile: `${outdir}/main.js`,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external,
  plugins: [rejectNodeBuiltins],
  logLevel: 'info',
});

const bundle = await readFile(`${outdir}/main.js`, 'utf8');
const allowed = new Set(external);
const required = [...bundle.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
const unexpected = required.filter((name) => !allowed.has(name));
if (unexpected.length > 0) {
  console.error(`main.js requires modules Obsidian does not provide: ${[...new Set(unexpected)].join(', ')}`);
  process.exit(1);
}
console.log(`main.js requires only: ${[...new Set(required)].join(', ') || '(nothing)'}`);

await copyFile('manifest.json', `${outdir}/manifest.json`);
await copyFile('styles.css', `${outdir}/styles.css`);
