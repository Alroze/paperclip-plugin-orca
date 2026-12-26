// The Orca CLI: one `agent list --json` call, and the matching rules for watched workers.
import { execFile } from 'node:child_process';
import path from 'node:path';
import type { Settings } from './config.ts';

export interface OrcaAgent {
  orcaSessionId: string;
  agent?: string;
  state: string;
  kind?: string;
  paneKey?: string;
  title?: string;
  worktreeId?: string;
  workspace?: string;
  repo?: string;
  updatedAt?: number;
  lastAssistantMessage?: string;
}

/** Returns every Orca agent, or throws when the CLI fails or prints something unexpected. */
export type OrcaLister = () => Promise<OrcaAgent[]>;
export type Exec = (file: string, args: string[], env: Record<string, string>) => Promise<string>;

export const realExec: Exec = (file, args, env) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}${stderr ? `: ${String(stderr).slice(0, 200)}` : ''}`.slice(0, 300)));
      else resolve(stdout);
    });
  });

export function parseAgentList(out: string): OrcaAgent[] {
  let j: unknown;
  try { j = JSON.parse(out); } catch { throw new Error('orca agent list did not print JSON'); }
  const agents = (j as { result?: { agents?: unknown } })?.result?.agents;
  if (!Array.isArray(agents)) throw new Error('orca agent list JSON has no result.agents');
  return agents
    .filter((a): a is OrcaAgent => !!a && typeof a === 'object' && typeof (a as OrcaAgent).orcaSessionId === 'string' && typeof (a as OrcaAgent).state === 'string')
    // Orca prints updatedAt as a string of epoch milliseconds; normalise it so comparisons are numeric.
    .map((a) => {
      const n = Number((a as { updatedAt?: unknown }).updatedAt);
      return { ...a, updatedAt: Number.isFinite(n) && n > 0 ? n : undefined };
    });
}

/** Plugin workers get a reduced environment, so the CLI's HOME and config dir are set explicitly. */
export function cliLister(s: Settings, exec: Exec = realExec): OrcaLister {
  return async () => {
    const env = {
      PATH: `${path.dirname(s.orcaCliPath)}:/usr/local/bin:/usr/bin:/bin`,
      HOME: s.orcaHome,
      XDG_CONFIG_HOME: `${s.orcaHome}/.config`,
    };
    return parseAgentList(await exec(s.orcaCliPath, ['agent', 'list', '--json'], env));
  };
}

/** A worktree target may be the full path, the workspace name or a path whose basename is the workspace. */
export const inWorktree = (a: OrcaAgent, target: string): boolean =>
  !!(a.worktreeId?.endsWith(`::${target}`) || a.workspace === target || path.basename(target) === a.workspace);

/** The agent's worktree path (worktreeId is `<repoId>::<path>`). */
export const worktreePath = (a: OrcaAgent): string | null => (a.worktreeId?.includes('::') ? a.worktreeId.split('::').slice(1).join('::') : null);
/** Strict: the agent runs in exactly this worktree path. */
export const inWorktreePath = (a: OrcaAgent, p: string): boolean => worktreePath(a) === p;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
