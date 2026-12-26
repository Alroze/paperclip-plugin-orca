// Pure detection rules, the same as the shell orca-bridge. No I/O.
import type { Settings } from './config.ts';
import { inWorktree, type OrcaAgent } from './orca.ts';

export interface WatchState {
  kind: 'session' | 'worktree';
  target: string;
  createdAtMs: number;
  missCount: number;
  notWorkingCount: number;
}

export type Outcome = 'finished' | 'attention' | 'closed' | 'expired';
export interface Progress { lastState: string; missCount: number; notWorkingCount: number }
export type Decision =
  | { kind: 'keep'; progress: Progress }
  | { kind: 'hit'; outcome: Outcome; rows: OrcaAgent[]; progress: Progress };

/**
 * Session watch: the worker is "not working" when its state is anything but `working`; it is "missing" when it is not in the list.
 * Worktree watch: looks at every worker in the worktree that was updated after the watch was registered (2 minutes of slack) or is working;
 * with no such worker it keeps waiting (the worker may not have started yet) until the watch expires.
 * `agents` is null when the Orca CLI failed; only expiry can be decided then.
 */
export function evaluate(w: WatchState, agents: OrcaAgent[] | null, nowMs: number, s: Settings): Decision | null {
  const matching = (): OrcaAgent[] =>
    !agents ? [] : w.kind === 'session'
      ? agents.filter((a) => a.orcaSessionId === w.target)
      : agents.filter((a) => inWorktree(a, w.target) && ((a.updatedAt ?? 0) >= w.createdAtMs - 120_000 || a.state === 'working'));

  if (nowMs - w.createdAtMs > s.expiryHours * 3_600_000) {
    return { kind: 'hit', outcome: 'expired', rows: matching(), progress: { lastState: 'expired', missCount: w.missCount, notWorkingCount: w.notWorkingCount } };
  }
  if (!agents) return null;

  const rows = matching();
  if (w.kind === 'session') {
    const a = rows[0];
    if (!a) {
      const missCount = w.missCount + 1;
      const progress = { lastState: 'missing', missCount, notWorkingCount: 0 };
      return missCount >= s.finishedAfterChecks ? { kind: 'hit', outcome: 'closed', rows: [], progress } : { kind: 'keep', progress };
    }
    if (a.state === 'working') return { kind: 'keep', progress: { lastState: 'working', missCount: 0, notWorkingCount: 0 } };
    const notWorkingCount = w.notWorkingCount + 1;
    const progress = { lastState: a.state, missCount: 0, notWorkingCount };
    return notWorkingCount >= s.finishedAfterChecks ? { kind: 'hit', outcome: a.state === 'done' ? 'finished' : 'attention', rows, progress } : { kind: 'keep', progress };
  }
  if (!rows.length) return { kind: 'keep', progress: { lastState: 'none', missCount: w.missCount + 1, notWorkingCount: 0 } };
  if (rows.some((a) => a.state === 'working')) return { kind: 'keep', progress: { lastState: 'working', missCount: 0, notWorkingCount: 0 } };
  const notWorkingCount = w.notWorkingCount + 1;
  const progress = { lastState: [...new Set(rows.map((a) => a.state))].join(','), missCount: 0, notWorkingCount };
  return notWorkingCount >= s.finishedAfterChecks ? { kind: 'hit', outcome: rows.every((a) => a.state === 'done') ? 'finished' : 'attention', rows, progress } : { kind: 'keep', progress };
}
