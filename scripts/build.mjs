import { build } from 'esbuild';
import { mkdir, readFile, rm } from 'node:fs/promises';

const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
const common = { bundle: true, format: 'esm', logLevel: 'warning', platform: 'node', target: 'node24' };
await build({ ...common, stdin: { contents: `export default ${JSON.stringify(manifest)};`, resolveDir: process.cwd(), loader: 'js' }, outfile: 'dist/manifest.js' });
await build({ ...common, entryPoints: ['src/worker.ts'], outfile: 'dist/worker.js' });
