// Historic lane use, computed from the worker table (no extra storage). Read only.
// A launched worker is busy from its launch until the watch saw it finish (fired_at), else until it was closed, else until now.
// Capacity is today's settings (role lanes, or maxConcurrent when lanes are not set), applied to the whole range.
import { ROLES, capacityOf, entryKey, providerOf, type Role, type Settings } from './config.ts';
import { workerProvider, workerRole } from './capacity.ts';
import type { OrcaService } from './service.ts';
import type { WorkerRow } from './store.ts';

const HOUR = 3_600_000, DAY = 24 * HOUR;
export type HistoryRange = '24h' | '7d' | '30d';
export const RANGES: Record<HistoryRange, { ms: number; bucketMs: number }> = {
  '24h': { ms: DAY, bucketMs: HOUR },
  '7d': { ms: 7 * DAY, bucketMs: 6 * HOUR },
  '30d': { ms: 30 * DAY, bucketMs: DAY },
};
export const isRange = (v: unknown): v is HistoryRange => typeof v === 'string' && v in RANGES;

export interface Busy { key: string; model: string; agent: string; provider: string; role: Role; launchedAt: number; start: number; end: number }

/** The busy interval of a launched worker, or null (watched, failed launch, no model, no role). */
export function busyInterval(s: Settings, w: WorkerRow, now: number): Busy | null {
  if (w.source !== 'launched' || w.closeReason === 'launch_failed' || !w.agentKind || !w.model) return null;
  const role = workerRole(w);
  if (!role) return null;
  const start = w.launchedAt;
  const finished = w.firedAt !== null && w.firedAt >= start ? w.firedAt : w.closedAt;
  const end = Math.min(now, finished ?? now);
  const key = w.rule ?? `${w.agentKind}:${w.model}`;
  const i = key.indexOf(':');
  return { key, agent: key.slice(0, i), model: key.slice(i + 1), provider: workerProvider(s, w) ?? 'other', role, launchedAt: w.launchedAt, start, end: Math.max(start, end) };
}

/** Milliseconds of overlap between [a, b) and [c, d). */
export const overlap = (a: number, b: number, c: number, d: number): number => Math.max(0, Math.min(b, d) - Math.max(a, c));

/** Most intervals open at once inside [from, to). Ends before starts at the same instant. */
export function peakConcurrent(list: { start: number; end: number }[], from: number, to: number): number {
  const ev: [number, number][] = [];
  for (const x of list) {
    const a = Math.max(x.start, from), b = Math.min(x.end, to);
    if (b > a) { ev.push([a, 1]); ev.push([b, -1]); }
  }
  ev.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  let n = 0, peak = 0;
  for (const [, d] of ev) { n += d; peak = Math.max(peak, n); }
  return peak;
}

export interface GroupStat {
  key: string; label: string;
  /** Lanes (or max at once) from today's settings; null = no cap, so no utilization. */
  capacity: number | null;
  workerHours: number;
  /** Worker-hours divided by the hours in the range. */
  avgBusy: number;
  /** avgBusy / capacity, 0..1 (can exceed 1 when lanes were cut since); null without a capacity. */
  utilization: number | null;
  peak: number;
  /** Launches inside the range. */
  launches: number;
}
export interface ModelStat extends GroupStat { agent: string; model: string; provider: string; providerName: string; inSettings: boolean; topRoles: { role: Role; hours: number }[] }
export interface RoleModelStat extends GroupStat { role: Role; model: string; agent: string; providerName: string }
export interface LanesHistory {
  companyId: string; range: HistoryRange; generatedAt: number; from: number; to: number;
  /** True when role lanes are set (capacity = lanes), false when maxConcurrent caps are used. */
  lanesSet: boolean;
  models: ModelStat[]; providers: GroupStat[]; roles: GroupStat[]; roleModels: RoleModelStat[];
  series: {
    bucketMs: number;
    buckets: { start: number; end: number }[];
    /** Average busy lanes per bucket, per model key (only models with some use in the series window). */
    models: { key: string; model: string; values: number[] }[];
    /** Sum of the capacities of every model in the settings; null when one has no cap. */
    capacity: number | null;
  };
}

const ROLE_LABEL: Record<Role, string> = { implement: 'Development', review: 'Review', qa: 'QA', security: 'Security', plan: 'Plan', detail: 'Plan detail' };

/** Pure: the history of these worker rows for the range ending at now. */
export function computeHistory(s: Settings, companyId: string, rows: WorkerRow[], range: HistoryRange, now: number): LanesHistory {
  const { ms, bucketMs } = RANGES[range];
  const from = now - ms, to = now, hours = ms / HOUR;
  const busy = rows.map((w) => busyInterval(s, w, now)).filter((b): b is Busy => !!b);
  const inRange = busy.filter((b) => overlap(b.start, b.end, from, to) > 0 || (b.launchedAt >= from && b.launchedAt < to));

  const stat = (key: string, label: string, list: Busy[], capacity: number | null): GroupStat => {
    const workerHours = list.reduce((n, b) => n + overlap(b.start, b.end, from, to), 0) / HOUR;
    const avgBusy = workerHours / hours;
    return { key, label, capacity, workerHours, avgBusy, utilization: capacity ? avgBusy / capacity : null, peak: peakConcurrent(list, from, to), launches: list.filter((b) => b.launchedAt >= from && b.launchedAt < to).length };
  };
  const provName = (id: string) => providerOf(s, id)?.name ?? id;

  // Models: every settings entry, plus any key with use that is no longer listed.
  const keys = [...new Set([...s.models.map(entryKey), ...inRange.map((b) => b.key)])];
  const models: ModelStat[] = keys.map((key) => {
    const e = s.models.find((m) => entryKey(m) === key);
    const mine = inRange.filter((b) => b.key === key);
    const i = key.indexOf(':');
    const provider = e?.provider ?? mine[0]?.provider ?? 'other';
    const topRoles = ROLES.map((role) => ({ role, hours: mine.filter((b) => b.role === role).reduce((n, b) => n + overlap(b.start, b.end, from, to), 0) / HOUR }))
      .filter((r) => r.hours > 0).sort((a, b) => b.hours - a.hours);
    return { ...stat(key, e?.model ?? key.slice(i + 1), mine, e ? capacityOf(s, key) : null), agent: key.slice(0, i), model: key.slice(i + 1), provider, providerName: provName(provider), inSettings: !!e, topRoles };
  });

  const providerIds = [...new Set([...s.providers.map((p) => p.id), ...models.filter((m) => m.workerHours > 0 || m.launches > 0).map((m) => m.provider)])];
  const providers = providerIds.map((id) => {
    const mine = models.filter((m) => m.provider === id && m.inSettings);
    const caps = mine.map((m) => m.capacity);
    const capacity = mine.length && caps.every((c) => c !== null) ? caps.reduce((n: number, c) => n + c!, 0) : null;
    return stat(id, provName(id), inRange.filter((b) => b.provider === id), capacity || null);
  });

  const roles = ROLES.map((role) => stat(role, ROLE_LABEL[role], inRange.filter((b) => b.role === role), s.lanes ? s.lanes[role].length || null : null));

  // Role x model: every role lane set (lanes set), plus any pair with use.
  const pairs = new Set<string>();
  if (s.lanes) for (const role of ROLES) for (const l of s.lanes[role]) pairs.add(`${role}|${l.model}`);
  for (const b of inRange) pairs.add(`${b.role}|${b.key}`);
  const roleModels: RoleModelStat[] = [...pairs].map((p) => {
    const [role, key] = [p.slice(0, p.indexOf('|')) as Role, p.slice(p.indexOf('|') + 1)];
    const e = s.models.find((m) => entryKey(m) === key);
    const cap = s.lanes ? s.lanes[role].filter((l) => l.model === key).length || null : null;
    const i = key.indexOf(':');
    return { ...stat(p, `${ROLE_LABEL[role]}: ${e?.model ?? key.slice(i + 1)}`, inRange.filter((b) => b.role === role && b.key === key), cap), role, model: key.slice(i + 1), agent: key.slice(0, i), providerName: provName(e?.provider ?? 'other') };
  }).sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role) || b.workerHours - a.workerHours);

  // Series: buckets aligned to UTC boundaries of the bucket size, ending with the bucket that holds now.
  const n = Math.round(ms / bucketMs);
  const lastEnd = Math.ceil(now / bucketMs) * bucketMs || bucketMs;
  const buckets = Array.from({ length: n }, (_, i) => ({ start: lastEnd - (n - i) * bucketMs, end: lastEnd - (n - i - 1) * bucketMs }));
  const seriesModels = keys.map((key) => {
    const mine = busy.filter((b) => b.key === key);
    const values = buckets.map((k) => {
      const span = Math.min(k.end, now) - k.start;
      return span > 0 ? mine.reduce((t, b) => t + overlap(b.start, b.end, k.start, Math.min(k.end, now)), 0) / span : 0;
    });
    return { key, model: key.slice(key.indexOf(':') + 1), values };
  }).filter((m) => m.values.some((v) => v > 0));
  const caps = s.models.map((m) => capacityOf(s, entryKey(m)));
  const capacity = caps.every((c) => c !== null) ? caps.reduce((t: number, c) => t + c!, 0) : null;

  return { companyId, range, generatedAt: now, from, to, lanesSet: !!s.lanes, models, providers, roles, roleModels, series: { bucketMs, buckets, models: seriesModels, capacity } };
}

/** The window the series needs, so rows that ended before the range but inside the first bucket are read too. */
export function historyWindowStart(range: HistoryRange, now: number): number {
  const { ms, bucketMs } = RANGES[range];
  const lastEnd = Math.ceil(now / bucketMs) * bucketMs || bucketMs;
  return Math.min(now - ms, lastEnd - Math.round(ms / bucketMs) * bucketMs);
}

export async function lanesHistory(svc: OrcaService, companyId: string, range: HistoryRange): Promise<LanesHistory> {
  const d = svc.d;
  const s = await d.settings(companyId);
  const now = d.now();
  const rows = await d.store.listWorkers(companyId, { activeSince: historyWindowStart(range, now) });
  return computeHistory(s, companyId, rows, range, now);
}
