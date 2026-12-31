// The two scoped API routes the Usage Pricing plugin calls with its board key: it reads which workers ran (with the
// token counts of Claude and Codex workers, which only this machine's files have), prices everything, and reports
// the priced hourly usage back for the Orca bridge pages.
import type { OrcaService } from '../service.ts';
import type { WorkerRow } from '../store.ts';
import type { UsageRow, UsageStore } from './store.ts';
import { transcriptUsage, type Roots } from './transcripts.ts';

export const WORKERS_ROUTE_KEY = 'usage-workers';
export const REPORT_ROUTE_KEY = 'usage-report';
const DAY = 86_400_000;
const MAX_ROWS = 1000;
const ORCA_COMBO = /^omniroute\/(orca-[A-Za-z0-9._-]+)$/;

/** The OmniRoute combo only Orca workers use, or null. Shared combos are never attributed (they would count twice). */
export const comboOf = (w: Pick<WorkerRow, 'agentKind' | 'model'>): string | null => (w.agentKind === 'codex' || w.agentKind === 'claude' ? null : ORCA_COMBO.exec(w.model ?? '')?.[1] ?? null);
/** Whether this worker's usage can be measured at all. */
export const measurable = (w: Pick<WorkerRow, 'agentKind' | 'model'>) => w.agentKind === 'claude' || w.agentKind === 'codex' || comboOf(w) !== null;

export async function usageWorkers(svc: OrcaService, companyId: string, since: unknown, roots?: Roots) {
  const now = svc.d.now();
  const asked = Date.parse(String(since));
  const from = Math.max(Number.isFinite(asked) ? asked : now - 7 * DAY, now - 30 * DAY);
  const workers = (await svc.d.store.listWorkers(companyId, { activeSince: from })).filter((w) => w.source === 'launched' && w.closeReason !== 'launch_failed');
  const projects = new Map<string, string | null>();
  for (const id of new Set(workers.map((w) => w.issueId))) projects.set(id, (await svc.issue(id, companyId))?.projectId ?? null);
  const { usage, partial } = await transcriptUsage(workers, now, roots);
  return {
    generatedAt: now, since: from,
    workers: workers.map((w) => ({
      id: w.id, issueId: w.issueId, issueIdentifier: w.issueIdentifier, projectId: projects.get(w.issueId) ?? null, agentId: w.agentId,
      agentKind: w.agentKind, model: w.model, combo: comboOf(w), launchedAt: w.launchedAt, firedAt: w.firedAt, closedAt: w.closedAt,
    })),
    usage,
    /** Some session files were not read in time: the report must add to what is stored, not replace it. */
    partial,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOUR = /^\d{4}-\d\d-\d\dT([01]\d|2[0-3])$/;
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export function parseRows(v: unknown): UsageRow[] | null {
  if (!Array.isArray(v) || v.length > MAX_ROWS) return null;
  const out: UsageRow[] = [];
  const seen = new Set<string>();
  for (const r of v as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object' || !UUID.test(String(r.workerId)) || !HOUR.test(String(r.hour)) || typeof r.model !== 'string' || !r.model || r.model.length > 200
      || !['omniroute', 'claude', 'codex'].includes(r.source as string) || !['billed', 'notional'].includes(r.billing as string)
      || ![r.requests, r.input, r.cached, r.cacheWrite, r.output, r.unpriced].every(count) || !/^\d{1,15}(\.\d{1,7})?$/.test(String(r.costCents))) return null;
    const key = `${r.workerId}|${r.hour}|${r.model}`;
    if (seen.has(key)) return null;
    seen.add(key);
    out.push({
      workerId: r.workerId as string, hour: r.hour as string, model: r.model, source: r.source as UsageRow['source'], billing: r.billing as UsageRow['billing'],
      requests: r.requests as number, input: r.input as number, cached: r.cached as number, cacheWrite: r.cacheWrite as number, output: r.output as number,
      costCents: String(r.costCents), estimated: r.estimated === true, unpriced: r.unpriced as number,
    });
  }
  return out;
}

/** `replaceFrom` (first chunk only): drop the rows from that hour on before writing. */
export async function usageReport(store: UsageStore, companyId: string, body: unknown, nowMs: number): Promise<{ status: number; body: unknown }> {
  const b = (body && typeof body === 'object' ? body : {}) as { rows?: unknown; replaceFrom?: unknown };
  const rows = parseRows(b.rows);
  if (!rows || (b.replaceFrom !== undefined && !HOUR.test(String(b.replaceFrom)))) return { status: 400, body: { error: 'invalid usage report' } };
  if (typeof b.replaceFrom === 'string') await store.clear(companyId, b.replaceFrom);
  await store.put(companyId, rows, nowMs);
  return { status: 200, body: { stored: rows.length } };
}
