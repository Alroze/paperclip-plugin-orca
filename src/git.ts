// Git checks for worktree removal. Read-only commands only.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';

export type GitRun = (args: string[], cwd: string) => Promise<{ code: number; stdout: string }>;

const realRun: GitRun = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/home/paperclip', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout });
      const code = (err as { code?: unknown }).code;
      if (typeof code === 'number') return resolve({ code, stdout: `${stdout}${stderr}` });
      reject(new Error(`git ${args[0]} failed: ${String(err.message).slice(0, 200)}`));
    });
  });

export interface Git {
  /** Whether the folder still exists. */
  pathExists(dir: string): Promise<boolean>;
  /** True when `git status` shows no modified, staged or untracked files. Throws when git cannot tell. */
  isClean(dir: string): Promise<boolean>;
  /** Whether HEAD of the checkout in `dir` is contained in the first existing main branch candidate. Throws when git cannot tell. */
  mergedIntoMain(dir: string, candidates: string[]): Promise<{ merged: boolean; into: string | null; reason?: string }>;
  /** A short fingerprint of HEAD plus uncommitted changes (plan folder excluded): equal means the worker changed nothing. */
  fingerprint?(dir: string): Promise<string>;
  /** 0.23.0: full HEAD SHA and whether the checkout is clean (plan folder excluded). */
  head?(dir: string): Promise<{ sha: string; clean: boolean }>;
}

export function makeGit(run: GitRun = realRun): Git {
  const must = async (args: string[], cwd: string) => {
    const r = await run(args, cwd);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} exited ${r.code}: ${r.stdout.trim().slice(0, 150)}`);
    return r.stdout.trim();
  };
  return {
    async pathExists(dir) { try { return (await stat(dir)).isDirectory(); } catch { return false; } },
    async isClean(dir) { return (await must(['status', '--porcelain', '--untracked-files=all'], dir)) === ''; },
    async fingerprint(dir) {
      const head = await must(['rev-parse', 'HEAD'], dir);
      const diff = await must(['diff', 'HEAD', '--', '.', ':(exclude).orca-plan'], dir);
      const untracked = await must(['ls-files', '--others', '--exclude-standard'], dir);
      const { createHash } = await import('node:crypto');
      return `${head.slice(0, 12)}:${createHash('sha256').update(diff).update('\0').update(untracked).digest('hex').slice(0, 16)}`;
    },
    async head(dir) {
      const sha = await must(['rev-parse', 'HEAD'], dir);
      const st = await must(['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).orca-plan'], dir);
      return { sha, clean: st === '' };
    },
    async mergedIntoMain(dir, candidates) {
      // The main checkout itself, and a detached HEAD, are never "merged work to remove".
      const gitDir = await must(['rev-parse', '--git-dir'], dir);
      const common = await must(['rev-parse', '--git-common-dir'], dir);
      if (gitDir === common) return { merged: false, into: null, reason: 'this is the main checkout, not a linked worktree' };
      const branch = (await run(['symbolic-ref', '-q', '--short', 'HEAD'], dir));
      if (branch.code !== 0) return { merged: false, into: null, reason: 'HEAD is detached' };
      const name = branch.stdout.trim();
      if (candidates.includes(name)) return { merged: false, into: null, reason: `the worktree is on ${name} itself` };
      let found = false;
      for (const c of candidates) {
        for (const ref of [`refs/heads/${c}`, `refs/remotes/origin/${c}`]) {
          if ((await run(['rev-parse', '--verify', '-q', ref], dir)).code !== 0) continue;
          found = true;
          const r = await run(['merge-base', '--is-ancestor', 'HEAD', ref], dir);
          if (r.code === 0) return { merged: true, into: ref.replace(/^refs\/(heads|remotes)\//, '') };
          if (r.code !== 1) throw new Error(`git merge-base exited ${r.code}`);
        }
      }
      if (!found) throw new Error(`none of ${candidates.join(', ')} exists in this repository`);
      return { merged: false, into: null, reason: `branch ${name} is not contained in ${candidates.join('/')}` };
    },
  };
}
