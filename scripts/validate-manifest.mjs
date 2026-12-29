import fs from 'node:fs';
import fs0 from 'node:fs';
import { pathToFileURL } from 'node:url';

// 0.12.0 declares an issue detailTab in the task side panel (taskSidePanel on an issue view), which only hosts with
// paperclipai/paperclip#24120 accept. The installed @paperclipai/shared is older, so validate against the host build
// that has it: PC_SHARED_ENTRY, else the 2026-12-29 deploy worktree, else the installed package (older schema).
const candidates = [process.env.PC_SHARED_ENTRY, '/home/paperclip/projects/paperclip-worktrees/deploy-2026-12-29/packages/shared/dist/index.js'];
const entry = candidates.find((c) => c && fs0.existsSync(c));
const { pluginManifestV1Schema } = entry ? await import(pathToFileURL(entry).href) : await import('@paperclipai/shared');
console.log(`validating with ${entry ?? '@paperclipai/shared (installed)'}`);

const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
pluginManifestV1Schema.parse(manifest);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (manifest.id !== 'mzaferyahsi.orca') throw new Error('Unexpected plugin id');
if (manifest.version !== pkg.version) throw new Error('manifest.json and package.json versions differ');
if (!fs.existsSync('migrations/001_init.sql')) throw new Error('Missing 001_init.sql');
console.log('manifest valid');
