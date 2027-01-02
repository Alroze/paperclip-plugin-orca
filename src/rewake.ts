// Re-wake (0.23.1). When a result arrives while the assignee still has a run open on the task, Paperclip merges the wake
// into that run. The run often ends without reading the result, and nothing wakes the assignee again until a backstop
// (2 Jan 2027: 253 merged wakes in 3 days; a quarter waited over 2.5 hours). The plugin checks back and wakes the
// assignee again while it has not acted. It only shortens waiting; what the agent does with the result is unchanged.

/** Minutes after the result, or after the previous try, before each check. */
export const REWAKE_DELAYS_MIN = [10, 20, 40, 80] as const;

export interface Rewake {
  key: string;
  issueId: string;
  companyId: string;
  actingAgentId?: string;
  assigneeAgentId: string | null;
  status: string;
  /** When the result was posted. */
  since: number;
  reason: string;
  attempt: number;
  nextAt: number;
}

export interface SeenComment { authorAgentId: string | null; createdAt: number }

export type RewakeCheck =
  | { kind: 'wait' }
  | { kind: 'done'; why: string }
  | { kind: 'wake'; idempotencyKey: string; last: boolean };

/** What to do with one pending re-wake, from the task now and its comments (null: the plugin could not read them). */
export function decideRewake(r: Rewake, now: number, issue: { status: string; assigneeAgentId: string | null } | null, comments: SeenComment[] | null, launchedSince: boolean): RewakeCheck {
  if (now < r.nextAt) return { kind: 'wait' };
  if (!issue) return { kind: 'done', why: 'task not visible' };
  if (issue.status === 'done' || issue.status === 'cancelled') return { kind: 'done', why: `task ${issue.status}` };
  if (issue.assigneeAgentId !== r.assigneeAgentId) return { kind: 'done', why: 'reassigned' };
  if (issue.status !== r.status) return { kind: 'done', why: 'status changed' };
  if (launchedSince) return { kind: 'done', why: 'a new worker was launched' };
  // An empty list means the plugin may not read this task's comments (the result comment itself would be there).
  if (!comments || comments.length === 0) return { kind: 'done', why: 'comments not readable' };
  if (r.assigneeAgentId && comments.some((c) => c.authorAgentId === r.assigneeAgentId && c.createdAt > r.since)) return { kind: 'done', why: 'assignee acted' };
  if (r.attempt >= REWAKE_DELAYS_MIN.length) return { kind: 'done', why: 'gave up' };
  return { kind: 'wake', idempotencyKey: `orca-rewake:${r.key}:${r.attempt + 1}`, last: r.attempt + 1 >= REWAKE_DELAYS_MIN.length };
}

export function armRewake(base: Omit<Rewake, 'attempt' | 'nextAt'>): Rewake {
  return { ...base, attempt: 0, nextAt: base.since + REWAKE_DELAYS_MIN[0] * 60_000 };
}

export function afterWake(r: Rewake, now: number): Rewake {
  const attempt = r.attempt + 1;
  return { ...r, attempt, nextAt: now + (REWAKE_DELAYS_MIN[attempt] ?? 0) * 60_000 };
}
