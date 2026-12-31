// The priced hourly usage per worker, as the Usage Pricing plugin reports it. Rows are replaced, never added to,
// so a repeated report changes nothing.
import type { Db } from '../host.ts';
import { NS } from '../namespace.ts';

/** Stands for "no worker could be named": requests of an orca combo outside every worker's time. */
export const UNATTRIBUTED = '00000000-0000-0000-0000-000000000000';

export interface UsageRow {
  workerId: string;
  /** UTC hour, "2026-12-31T14". */
  hour: string;
  model: string;
  source: 'omniroute' | 'claude' | 'codex';
  /** billed: an estimate of real gateway cost. notional: API list price of subscription usage. */
  billing: 'billed' | 'notional';
  requests: number; input: number; cached: number; cacheWrite: number; output: number;
  costCents: string; estimated: boolean; unpriced: number;
}

export interface UsageStore {
  /** Removes the company's rows from `from` (a UTC hour) on. */
  clear(companyId: string, from: string): Promise<void>;
  put(companyId: string, rows: UsageRow[], nowMs: number): Promise<void>;
  list(companyId: string, o: { since: number; workerIds?: string[] }): Promise<(UsageRow & { updatedAt: number })[]>;
}

const stamp = (hour: string) => `${hour}:00:00Z`;

export class PgUsageStore implements UsageStore {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  async clear(companyId: string, from: string): Promise<void> {
    await this.db.execute(`DELETE FROM ${NS}.worker_usage WHERE company_id=$1 AND hour >= $2::timestamptz`, [companyId, stamp(from)]);
  }

  async put(companyId: string, rows: UsageRow[], nowMs: number): Promise<void> {
    if (!rows.length) return;
    const data = rows.map((r) => ({ worker_id: r.workerId, hour: stamp(r.hour), model: r.model, source: r.source, billing: r.billing, requests: r.requests, input_tokens: r.input, cached_tokens: r.cached, cache_write_tokens: r.cacheWrite, output_tokens: r.output, cost_cents: r.costCents, estimated: r.estimated, unpriced: r.unpriced }));
    await this.db.execute(
      `INSERT INTO ${NS}.worker_usage (company_id,worker_id,hour,model,source,billing,requests,input_tokens,cached_tokens,cache_write_tokens,output_tokens,cost_cents,estimated,unpriced,updated_at)
       SELECT $1::uuid, x.worker_id, x.hour, x.model, x.source, x.billing, x.requests, x.input_tokens, x.cached_tokens, x.cache_write_tokens, x.output_tokens, x.cost_cents, x.estimated, x.unpriced, $3::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS x(worker_id uuid, hour timestamptz, model text, source text, billing text, requests integer, input_tokens bigint, cached_tokens bigint, cache_write_tokens bigint, output_tokens bigint, cost_cents numeric, estimated boolean, unpriced integer)
       ON CONFLICT (company_id,worker_id,hour,model) DO UPDATE SET source=excluded.source, billing=excluded.billing, requests=excluded.requests, input_tokens=excluded.input_tokens, cached_tokens=excluded.cached_tokens,
         cache_write_tokens=excluded.cache_write_tokens, output_tokens=excluded.output_tokens, cost_cents=excluded.cost_cents, estimated=excluded.estimated, unpriced=excluded.unpriced, updated_at=excluded.updated_at`,
      [companyId, JSON.stringify(data), new Date(nowMs).toISOString()]);
  }

  async list(companyId: string, o: { since: number; workerIds?: string[] }): Promise<(UsageRow & { updatedAt: number })[]> {
    const params: unknown[] = [companyId, new Date(o.since).toISOString()];
    let where = 'company_id=$1 AND hour >= $2::timestamptz';
    if (o.workerIds) { params.push(JSON.stringify(o.workerIds)); where += ' AND worker_id IN (SELECT x::uuid FROM jsonb_array_elements_text($3::jsonb) AS x)'; }
    const rows = await this.db.query<Record<string, unknown>>(`SELECT worker_id,hour,model,source,billing,requests,input_tokens,cached_tokens,cache_write_tokens,output_tokens,cost_cents::text AS cost_cents,estimated,unpriced,updated_at FROM ${NS}.worker_usage WHERE ${where} ORDER BY hour`, params);
    return rows.map((r) => ({
      workerId: String(r.worker_id), hour: new Date(r.hour as string).toISOString().slice(0, 13), model: String(r.model), source: r.source as UsageRow['source'], billing: r.billing as UsageRow['billing'],
      requests: Number(r.requests), input: Number(r.input_tokens), cached: Number(r.cached_tokens), cacheWrite: Number(r.cache_write_tokens), output: Number(r.output_tokens),
      costCents: String(r.cost_cents), estimated: r.estimated === true, unpriced: Number(r.unpriced), updatedAt: new Date(r.updated_at as string).getTime(),
    }));
  }
}
