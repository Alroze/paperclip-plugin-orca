// The lanes page: how many workers are active per role and per model lane, for one company. Read only.
// "Active" is isRunning from ops.ts, the same test the lane cap uses at launch; lane membership is inLane, also from there.
import { ROLES, entryKey, providerOf, type Role, type Settings } from './config.ts';
import { inLane, isRunning, workerRole } from './ops.ts';
import type { OrcaAgent } from './orca.ts';
import type { OrcaService } from './service.ts';
import type { WorkerRow } from './store.ts';

export type RoleKey = Role | 'none';
export const ROLE_LABELS: Record<RoleKey, string> = {
  implement: 'Development', review: 'Review', qa: 'QA', security: 'Security', plan: 'Plan', none: 'Watched (no role)',
};

export interface RoleCount {
  role: RoleKey; label: string;
  /** Workers running now; null when the Orca CLI could not be read. */
  active: number | null;
  /** Open (not closed) workers the plugin tracks. */
  open: number;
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
export interface LanesStatus {
  companyId: string;
  generatedAt: number;
  cli: { ok: boolean; error: string | null };
  roles: RoleCount[];
  lanes: LaneStatus[];
  /** Active workers when the CLI answered; every open worker (state unknown) when it did not. Longest running first. */
  workers: WorkerStatus[];
}

const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);

/** One `orca agent list`, then counts from the plugin's worker table. */
export async function lanesStatus(svc: OrcaService, companyId: string): Promise<LanesStatus> {
  const d = svc.d;
  const s = await d.settings(companyId);
  const open = await d.store.listWorkers(companyId, { open: true });
  let agents: OrcaAgent[] | null = null;
  let cliError: string | null = null;
  try { agents = await d.cli(s).list(); } catch (e) { cliError = err(e); }
  return summarise(s, companyId, open, agents, cliError, d.now());
}

/** Pure part of lanesStatus. agents null = the CLI failed: open counts only, active unknown. */
export function summarise(s: Settings, companyId: string, open: WorkerRow[], agents: OrcaAgent[] | null, cliError: string | null, now: number): LanesStatus {
  const ok = agents !== null;
  const list = agents ?? [];
  const activeOf = (w: WorkerRow): boolean | null => (ok ? isRunning(w, list, now) : null);
  const rows = open.map((w) => ({ w, role: (workerRole(w) ?? 'none') as RoleKey, active: activeOf(w) }));

  const roleKeys: RoleKey[] = [...ROLES, 'none'];
  const roles: RoleCount[] = roleKeys
    .map((role) => {
      const mine = rows.filter((r) => r.role === role);
      return { role, label: ROLE_LABELS[role], active: ok ? mine.filter((r) => r.active).length : null, open: mine.length };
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
    lanes.push(lane(key, m.agent, m.model, m.provider, m.maxConcurrent ?? null, true));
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

  return { companyId, generatedAt: now, cli: { ok, error: cliError }, roles, lanes, workers };
}
