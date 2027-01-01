// The lanes page: how many workers are active per role and per model lane, for one company. Read only.
// "Active" is isRunning from ops.ts, the same test the lane cap uses at launch; lane membership is inLane, also from there.
import { ROLES, capacityOf, entryKey, providerOf, type Role, type Settings } from './config.ts';
import { dailyUse, inLane, isRunning, launchesToday, occupancy, utcDayStart, workerRole } from './capacity.ts';
import type { OrcaAgent } from './orca.ts';
import type { OrcaService } from './service.ts';
import type { WaiterRow, WorkerRow } from './store.ts';
import { waitingByRole } from './waitlist.ts';
import { limitsStatus, type LimitsStatus } from './limits.ts';

export type RoleKey = Role | 'none';
export const ROLE_LABELS: Record<RoleKey, string> = {
  implement: 'Development', review: 'Review', qa: 'QA', security: 'Security', plan: 'Plan', detail: 'Plan detail', none: 'Watched (no role)',
};

export interface RoleCount {
  role: RoleKey; label: string;
  /** Workers running now; null when the Orca CLI could not be read. */
  active: number | null;
  /** Open (not closed) workers the plugin tracks. */
  open: number;
  /** Tasks queued for a lane of this role (launch refused for lack of room); 0 for the watched row. */
  waiting: number;
  /** When the oldest of them was queued; null when none waits. */
  oldestWaitAt: number | null;
}
export interface LaneStatus {
  /** `agent:model` of the settings entry, the key the lane cap counts by. */
  key: string; agent: string; model: string; provider: string; providerName: string;
  /** null: no cap. */
  maxConcurrent: number | null;
  active: number | null;
  open: number;
  /** Active workers in this lane by role. Empty when the CLI could not be read. */
  activeRoles: Partial<Record<RoleKey, number>>;
  /** False for a lane that is no longer in the settings but still has open workers. */
  inSettings: boolean;
}
export interface WorkerStatus {
  id: string; task: string; issueId: string; source: WorkerRow['source'];
  agent: string | null; model: string | null; provider: string | null;
  role: RoleKey; roleLabel: string;
  /** Orca state (working, done, ...), `starting`, `not listed`, or `unknown` when the CLI failed. */
  state: string;
  active: boolean | null;
  launchedAt: number;
  runningMs: number;
}
export interface DailyLimitStatus {
  provider: string; providerName: string; role: Role; label: string;
  /** Launches today (UTC) by the plugin for this provider and role, failed launches excluded. */
  used: number;
  /** null: no limit. */
  limit: number | null;
}
export interface RoleLaneStatus {
  role: Role; label: string;
  lanes: { n: number; key: string; model: string; agent: string; providerName: string; backup: boolean;
    /** null when free, or when the CLI could not be read (then known is false). */
    busy: { task: string; issueId: string; workerId: string } | null }[];
  /** Running workers of the role without a lane (lanes changed since they started). */
  overflow: number;
}
export interface LanesStatus {
  companyId: string;
  generatedAt: number;
  cli: { ok: boolean; error: string | null };
  roles: RoleCount[];
  lanes: LaneStatus[];
  /** Role lanes when they are set in the settings; null when lanes are not set (maxConcurrent caps). */
  roleLanes: RoleLaneStatus[] | null;
  /** Every provider and role, with its limit (null = no limit) and launches today. */
  daily: DailyLimitStatus[];
  /** When the daily counts start again (next 00:00 UTC). */
  dailyResetsAt: number;
  /** Active workers when the CLI answered; every open worker (state unknown) when it did not. Longest running first. */
  workers: WorkerStatus[];
  /** Subscription limits: host status file (estimate) and the user's last Claude reading. */
  limits: LimitsStatus;
}

const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);

/** One `orca agent list`, then counts from the plugin's worker table. */
export async function lanesStatus(svc: OrcaService, companyId: string): Promise<LanesStatus> {
  const d = svc.d;
  const s = await d.settings(companyId);
  const open = await d.store.listWorkers(companyId, { open: true });
  const now = d.now();
  const today = await d.store.listWorkers(companyId, { launchedSince: utcDayStart(now) });
  const waiters = await d.store.listWaiters(companyId, { open: true });
  let agents: OrcaAgent[] | null = null;
  let cliError: string | null = null;
  try { agents = await d.cli(s).list(); } catch (e) { cliError = err(e); }
  const limits = await limitsStatus(s, now, (since) => d.store.listWorkers(companyId, { launchedSince: since }));
  return { ...summarise(s, companyId, open, agents, cliError, now, today, waiters), limits };
}

/** Pure part of lanesStatus. agents null = the CLI failed: open counts only, active unknown. */
export function summarise(s: Settings, companyId: string, open: WorkerRow[], agents: OrcaAgent[] | null, cliError: string | null, now: number, today: WorkerRow[] = [], waiters: WaiterRow[] = []): Omit<LanesStatus, 'limits'> {
  const ok = agents !== null;
  const list = agents ?? [];
  const activeOf = (w: WorkerRow): boolean | null => (ok ? isRunning(w, list, now) : null);
  const rows = open.map((w) => ({ w, role: (workerRole(w) ?? 'none') as RoleKey, active: activeOf(w) }));

  const roleKeys: RoleKey[] = [...ROLES, 'none'];
  const waiting = waitingByRole(waiters, now);
  const roles: RoleCount[] = roleKeys
    .map((role) => {
      const mine = rows.filter((r) => r.role === role);
      const w = waiting.find((x) => x.role === role);
      return { role, label: ROLE_LABELS[role], active: ok ? mine.filter((r) => r.active).length : null, open: mine.length,
        waiting: w?.count ?? 0, oldestWaitAt: w?.oldestMs === null || w?.oldestMs === undefined ? null : now - w.oldestMs };
    })
    // The watched row only appears when something is watched.
    .filter((r) => r.role !== 'none' || r.open > 0);

  const lane = (key: string, agent: string, model: string, provider: string, maxConcurrent: number | null, inSettings: boolean): LaneStatus => {
    const mine = rows.filter((r) => inLane(r.w, key));
    const activeRoles: Partial<Record<RoleKey, number>> = {};
    if (ok) for (const r of mine) if (r.active) activeRoles[r.role] = (activeRoles[r.role] ?? 0) + 1;
    return {
      key, agent, model, provider, providerName: providerOf(s, provider)?.name ?? provider, maxConcurrent,
      active: ok ? mine.filter((r) => r.active).length : null, open: mine.length, activeRoles, inSettings,
    };
  };
  const seen = new Set<string>();
  const lanes: LaneStatus[] = [];
  for (const m of s.models) {
    const key = entryKey(m);
    if (seen.has(key)) continue;
    seen.add(key);
    lanes.push(lane(key, m.agent, m.model, m.provider, capacityOf(s, key), true));
  }
  // Lanes removed from the settings that still have open launched workers.
  for (const { w } of rows) {
    if (w.source !== 'launched' || !w.rule || seen.has(w.rule)) continue;
    seen.add(w.rule);
    const [agent = w.agentKind ?? '?', ...rest] = w.rule.split(':');
    lanes.push(lane(w.rule, agent, rest.join(':') || (w.model ?? '?'), w.provider ?? 'other', null, false));
  }

  const listed = rows.filter((r) => (ok ? r.active : true)).sort((a, b) => a.w.launchedAt - b.w.launchedAt);
  const workers: WorkerStatus[] = listed.map(({ w, role, active }) => ({
    id: w.id, task: w.issueIdentifier, issueId: w.issueId, source: w.source, agent: w.agentKind, model: w.model, provider: w.provider,
    role, roleLabel: ROLE_LABELS[role],
    state: !ok ? 'unknown' : list.find((a) => a.orcaSessionId === w.sessionId)?.state ?? (w.sessionId ? 'not listed' : 'starting'),
    active, launchedAt: w.launchedAt, runningMs: Math.max(0, now - w.launchedAt),
  }));

  // Role lanes: who holds which lane, by the same placement the launch uses. Unknown (all shown free, busy null) when the CLI failed.
  const occ = occupancy(s, open, list, now);
  const byKey = new Map(s.models.map((m) => [entryKey(m), m]));
  const roleLanes: RoleLaneStatus[] | null = occ && ROLES.map((role) => ({
    role, label: ROLE_LABELS[role], overflow: ok ? occ[role].overflow.length : 0,
    lanes: occ[role].slots.map((x) => {
      const m = byKey.get(x.model);
      return { n: x.n, backup: x.backup, key: x.model, model: m?.model ?? x.model, agent: m?.agent ?? x.model.split(':')[0]!, providerName: m ? providerOf(s, m.provider)?.name ?? m.provider : '?',
        busy: ok && x.worker ? { task: x.worker.issueIdentifier, issueId: x.worker.issueId, workerId: x.worker.id } : null };
    }),
  }));
  const counts = launchesToday(s, today, now);
  const daily: DailyLimitStatus[] = s.providers.flatMap((p) => ROLES.map((role) => {
    const u = dailyUse(s, counts, p.id, role);
    return { provider: p.id, providerName: p.name, role, label: ROLE_LABELS[role], used: u.used, limit: u.limit || null };
  }));

  return { companyId, generatedAt: now, cli: { ok, error: cliError }, roles, lanes, workers, roleLanes, daily, dailyResetsAt: utcDayStart(now) + 86_400_000 };
}
