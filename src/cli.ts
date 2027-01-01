// Every Orca CLI interaction the plugin has, behind one interface so tests can fake it.
// Commands (all run with HOME and XDG_CONFIG_HOME set; every call asks for --json and reads `result`):
//   agent list                          result.agents[]
//   terminal list                       result.terminals[] {handle, tabId, leafId, worktreePath}
//   worktree list                       result.worktrees[] {path, branch, displayName, repoId}
//   repo list                           result.repos[] {id, displayName}
//   worktree create --repo --name --no-parent [--base-branch]   result.worktree.path (or result.path)
//   agent launch --agent --model --surface terminal --environment local --worktree path:<p> --prompt   result.launch.outcome.handle
//   agent read <session> --limit        result.entries[] {kind:'message', role, text}
//   agent show <session>                result.places[0].lastAssistantMessage (OpenCode has no transcript)
//   terminal read --terminal <h> --screen --limit   result.terminal.tail[] (the rendered screen; where OpenCode shows provider errors)
//   terminal send --terminal <handle> --text --enter      (terminal agents)   agent send <session> <text> (chats)
//   terminal close --terminal <handle> --tab
//   worktree rm --worktree path:<p>     (never --force, never --delete-branch)
import path from 'node:path';
import type { Settings } from './config.ts';
import { parseAgentList, realExec, type Exec, type OrcaAgent } from './orca.ts';

export interface TerminalRow { handle: string; tabId?: string; leafId?: string; worktreePath?: string }
export interface RepoRow { id: string; displayName: string }
export interface WorktreeRow { path: string; branch?: string; displayName?: string; repoId?: string; isMainWorktree?: boolean }
export interface LaunchResult { handle: string | null; operationId: string | null; kind: string | null }

export interface OrcaCli {
  list(): Promise<OrcaAgent[]>;
  terminals(): Promise<TerminalRow[]>;
  worktrees(): Promise<WorktreeRow[]>;
  /** Registered repos, to turn a worktree's repoId into the repository name. */
  repos(): Promise<RepoRow[]>;
  worktreeCreate(o: { repo: string; name: string; base?: string }): Promise<{ path: string; branch?: string }>;
  launch(o: { agent: string; model: string; worktree: string; prompt: string }): Promise<LaunchResult>;
  /** The worker's latest result text, bounded by the caller. */
  read(session: string): Promise<string>;
  /** The rendered screen of a terminal (last `limit` rows), escape sequences stripped. */
  screen(handle: string, limit?: number): Promise<string[]>;
  /** Follow-up work for a worker: by terminal handle (terminal agents) or session id (chats). */
  send(o: { handle: string | null; session: string | null; subject: string; text: string }): Promise<void>;
  closeTerminal(handle: string): Promise<void>;
  worktreeRemove(worktree: string): Promise<void>;
}

export function parseResult(out: string, what: string): Record<string, unknown> {
  let j: { ok?: boolean; result?: unknown; error?: { message?: string } | string };
  try { j = JSON.parse(out); } catch { throw new Error(`orca ${what} did not print JSON`); }
  if (j.ok === false) throw new Error(`orca ${what} failed: ${typeof j.error === 'string' ? j.error : j.error?.message ?? 'unknown error'}`.slice(0, 300));
  return (j.result && typeof j.result === 'object' ? j.result : {}) as Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export function makeCli(s: Settings, exec: Exec = realExec): OrcaCli {
  const env = { PATH: `${path.dirname(s.orcaCliPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: s.orcaHome, XDG_CONFIG_HOME: `${s.orcaHome}/.config` };
  const run = (args: string[]) => exec(s.orcaCliPath, args, env);
  const json = async (args: string[], what: string) => parseResult(await run([...args, '--json']), what);
  return {
    list: async () => parseAgentList(await run(['agent', 'list', '--json'])),
    async terminals() {
      // Orca returns at most 200 rows by default (truncated: true); a missed row means a worker terminal is never found or closed.
      const r = await json(['terminal', 'list', '--limit', '10000'], 'terminal list');
      return ((r.terminals as Record<string, unknown>[]) ?? []).map((t) => ({ handle: String(t.handle), tabId: str(t.tabId), leafId: str(t.leafId), worktreePath: str(t.worktreePath) }));
    },
    async worktrees() {
      const r = await json(['worktree', 'list', '--limit', '10000'], 'worktree list');
      return ((r.worktrees as Record<string, unknown>[]) ?? []).map((w) => ({ path: String(w.path), branch: str(w.branch), displayName: str(w.displayName), repoId: str(w.repoId), isMainWorktree: w.isMainWorktree === true }));
    },
    async repos() {
      const r = await json(['repo', 'list'], 'repo list');
      return ((r.repos as Record<string, unknown>[]) ?? []).map((x) => ({ id: String(x.id), displayName: String(x.displayName ?? x.id) }));
    },
    async worktreeCreate(o) {
      const repo = o.repo.includes(':') ? o.repo : `name:${o.repo}`;
      const r = await json(['worktree', 'create', '--repo', repo, '--name', o.name, '--no-parent', ...(o.base ? ['--base-branch', o.base] : [])], 'worktree create');
      const w = ((r.worktree as Record<string, unknown>) ?? r) as Record<string, unknown>;
      const p = str(w.path) ?? str((w.git as Record<string, unknown> | undefined)?.path);
      if (!p) throw new Error('orca worktree create printed no worktree path');
      return { path: p, branch: str(w.branch) };
    },
    async launch(o) {
      const r = await json(['agent', 'launch', '--agent', o.agent, '--model', o.model, '--surface', 'terminal', '--environment', 'local', '--worktree', `path:${o.worktree}`, '--prompt', o.prompt], 'agent launch');
      const launch = (r.launch as Record<string, unknown>) ?? {};
      const outcome = (launch.outcome as Record<string, unknown>) ?? {};
      return { handle: str(outcome.handle) ?? str(r.agentTerminalHandle) ?? null, operationId: str(launch.operationId) ?? str(r.operationId) ?? null, kind: str(outcome.kind) ?? null };
    },
    async read(session) {
      try {
        const r = await json(['agent', 'read', session, '--limit', '10'], 'agent read');
        const msgs = ((r.entries as Record<string, unknown>[]) ?? []).filter((e) => e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string');
        if (msgs.length) return String(msgs[msgs.length - 1]!.text);
      } catch { /* OpenCode has no transcript (agent_no_transcript); fall back to show */ }
      const r = await json(['agent', 'show', session], 'agent show');
      const place = ((r.places as Record<string, unknown>[]) ?? [])[0];
      const last = str(place?.lastAssistantMessage);
      if (!last) throw new Error('the worker has no readable result yet');
      return last;
    },
    async screen(handle, limit = 80) {
      const r = await json(['terminal', 'read', '--terminal', handle, '--screen', '--limit', String(limit)], 'terminal read');
      const t = (r.terminal as Record<string, unknown> | undefined) ?? {};
      return Array.isArray(t.tail) ? t.tail.map((l) => String(l)) : [];
    },
    async send(o) {
      // orchestration send needs a sending terminal (--from), which the plugin does not have; type into the worker's own terminal instead.
      if (o.handle) await json(['terminal', 'send', '--terminal', o.handle, '--text', o.text.replace(/\s*\n\s*/g, ' '), '--enter'], 'terminal send');
      else if (o.session) await json(['agent', 'send', o.session, o.text], 'agent send');
      else throw new Error('no terminal handle or session to send to');
    },
    async closeTerminal(handle) { await json(['terminal', 'close', '--terminal', handle, '--tab'], 'terminal close'); },
    async worktreeRemove(worktree) { await json(['worktree', 'rm', '--worktree', `path:${worktree}`], 'worktree rm'); },
  };
}
