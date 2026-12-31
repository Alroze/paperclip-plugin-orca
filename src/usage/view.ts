// Usage and cost of Orca workers for the pages: today (UTC) and the last 7 days, by lane, model and role, and per worker.
import { centsToUnits, unitsToCents } from './money.ts';
import { workerRole } from '../capacity.ts';
import { ROLE_LABELS, type RoleKey } from '../lanes.ts';
import type { OrcaService } from '../service.ts';
import type { WorkerRow } from '../store.ts';
import { measurable } from './api.ts';
import { UNATTRIBUTED, type UsageRow, type UsageStore } from './store.ts';

const DAY = 86_400_000;

export interface Totals { requests: number; input: number; cached: number; output: number; billedCents: string; notionalCents: string; estimated: boolean; unpriced: number }
export interface UsageGroup { key: string; label: string; today: Totals; week: Totals }
export interface UsageView {
  generatedAt: number;
  /** When Usage Pricing last reported; null = never. */
  updatedAt: number | null;
  total: UsageGroup; lanes: UsageGroup[]; models: UsageGroup[]; roles: UsageGroup[];
  /** Workers of the last 7 days whose usage cannot be measured, and measurable ones with none reported. */
  unknownWorkers: number; withoutUsage: number; workers: number;
}

export const emptyTotals = (): Totals => ({ requests: 0, input: 0, cached: 0, output: 0, billedCents: '0.0000000', notionalCents: '0.0000000', estimated: false, unpriced: 0 });

export function addUsage(t: Totals, r: UsageRow): Totals {
  t.requests += r.requests; t.input += r.input; t.cached += r.cached; t.output += r.output; t.unpriced += r.unpriced;
  if (r.estimated) t.estimated = true;
  const field = r.billing === 'billed' ? 'billedCents' : 'notionalCents';
  t[field] = unitsToCents(centsToUnits(t[field]) + centsToUnits(r.costCents));
  return t;
}

const cost = (t: Totals) => centsToUnits(t.billedCents) + centsToUnits(t.notionalCents);

export function buildUsageView(rows: (UsageRow & { updatedAt: number })[], workers: WorkerRow[], now: number): UsageView {
  const today = new Date(now).toISOString().slice(0, 10);
  const byId = new Map(workers.map((w) => [w.id, w]));
  const group = (key: string, label: string): UsageGroup => ({ key, label, today: emptyTotals(), week: emptyTotals() });
  const total = group('total', 'All workers');
  const lanes = new Map<string, UsageGroup>(), models = new Map<string, UsageGroup>(), roles = new Map<string, UsageGroup>();
  let updatedAt: number | null = null;
  const used = new Set<string>();
  for (const r of rows) {
    updatedAt = Math.max(updatedAt ?? 0, r.updatedAt);
    used.add(r.workerId);
    const w = r.workerId === UNATTRIBUTED ? undefined : byId.get(r.workerId);
    const role: RoleKey = (w && workerRole(w)) || 'none';
    const none = !w;
    const at = (map: Map<string, UsageGroup>, key: string, label: string) => map.get(key) ?? (map.set(key, group(key, label)).get(key)!);
    const targets = [
      total,
      at(lanes, none ? 'none' : `${role}:${w.lane ?? 'none'}`, none ? 'No worker found' : w.lane === null ? `${ROLE_LABELS[role]}, no lane` : `${ROLE_LABELS[role]} lane ${w.lane}`),
      at(models, w?.model ?? r.model, w?.model ?? r.model),
      at(roles, none ? 'unattributed' : role, none ? 'No worker found' : ROLE_LABELS[role]),
    ];
    for (const g of targets) {
      addUsage(g.week, r);
      if (r.hour.startsWith(today)) addUsage(g.today, r);
    }
  }
  const sorted = (m: Map<string, UsageGroup>) => [...m.values()].sort((a, b) => (cost(b.week) === cost(a.week) ? a.label.localeCompare(b.label) : cost(b.week) > cost(a.week) ? 1 : -1));
  const launched = workers.filter((w) => w.source === 'launched' && w.closeReason !== 'launch_failed');
  return {
    generatedAt: now, updatedAt, total, lanes: sorted(lanes), models: sorted(models), roles: sorted(roles), workers: launched.length,
    unknownWorkers: launched.filter((w) => !measurable(w) && !used.has(w.id)).length,
    withoutUsage: launched.filter((w) => measurable(w) && !used.has(w.id)).length,
  };
}

export async function usageView(svc: OrcaService, store: UsageStore, companyId: string): Promise<UsageView> {
  const now = svc.d.now();
  // today and the 6 days before it
  const since = Math.floor(now / DAY) * DAY - 6 * DAY;
  const [rows, workers] = await Promise.all([store.list(companyId, { since }), svc.d.store.listWorkers(companyId, { activeSince: since })]);
  return buildUsageView(rows, workers, now);
}

export interface WorkerUsage extends Totals { /** unknown: cannot be measured. none: nothing reported (yet). */ status: 'ok' | 'none' | 'unknown' }

export function workerUsage(w: WorkerRow, rows: UsageRow[]): WorkerUsage {
  const mine = rows.filter((r) => r.workerId === w.id);
  return { ...mine.reduce(addUsage, emptyTotals()), status: mine.length ? 'ok' : measurable(w) ? 'none' : 'unknown' };
}
