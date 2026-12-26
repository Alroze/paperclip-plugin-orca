import { build } from 'esbuild';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { actingAgentPlugin } from './sdk-acting-agent.mjs';

const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
await rm('dist', { recursive: true, force: true });
await mkdir('dist/ui', { recursive: true });
const common = { bundle: true, format: 'esm', logLevel: 'warning' };
const node = { platform: 'node', target: 'node24' };
await build({ ...common, stdin: { contents: `export default ${JSON.stringify(manifest)};`, resolveDir: process.cwd(), loader: 'js' }, ...node, outfile: 'dist/manifest.js' });
// The worker bundles the SDK; forward actingAgentId on issue get/comment/wake (see sdk-acting-agent.mjs).
await build({ ...common, ...node, entryPoints: ['src/worker.ts'], outfile: 'dist/worker.js', plugins: [actingAgentPlugin()] });
await build({ ...common, entryPoints: ['src/ui/index.tsx'], platform: 'browser', target: 'es2022', jsx: 'automatic', outfile: 'dist/ui/index.js', external: ['react', 'react-dom', 'react/jsx-runtime'] });
