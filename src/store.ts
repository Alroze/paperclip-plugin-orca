// SQL for the watch table. Every statement is company scoped except the poller's sweep (it serves all companies and
// then acts per row with that row's company). One statement per call (host rule); execute() returns only a row count,
// so ids are generated here and state changes are conditional UPDATEs whose row count says who won.
import type { Db } from './host.ts';
import { NS } from './namespace.ts';
import type { Progress } from './detect.ts';

export interface WatchRow {
  id: string; companyId: string; issueId: string; issueIdentifier: string; agentId: string; runId: string | null;
  kind: 'session' | 'worktree'; sessionId: string | null; worktree: string | null; target: string; verify: string;
  createdAt: number; lastState: string | null; missCount: number; notWorkingCount: number;
  status: 'active' | 'finished' | 'expired' | 'removed'; finishedAt: number | null; outcome: string | null;
}
export type NewWatch = Pick<WatchRow, 'companyId' | 'issueId' | 'issueIdentifier' | 'agentId' | 'runId' | 'kind' | 'target' | 'verify'>;

/** What the service needs; PgStore implements it, tests use an in-memory one. */
export interface Store {
  /** Registers a watch; an active watch for the same task and target is refreshed in place. */
  upsert(w: NewWatch, id: string, nowMs: number): Promise<{ id: string; refreshed: boolean }>;
  get(companyId: string, id: string): Promise<WatchRow | null>;
  listActive(companyId?: string, issueId?: string): Promise<WatchRow[]>;
  progress(id: string, p: Progress, nowMs: number): Promise<void>;
  /** Moves an active watch out of `active`. False when someone else already did. */
  close(id: string, status: 'finished' | 'expired' | 'removed', outcome: string, nowMs: number, lastState?: string): Promise<boolean>;
  /** Puts a watch closed by this process back to active (the comment could not be posted). */
  reopen(id: string): Promise<void>;
}

const ms = (v: unknown): number | null => (v === null || v === undefined ? null : new Date(v as string).getTime());
const iso = (n: number) => new Date(n).toISOString();

export function fromRow(r: Record<string, unknown>): WatchRow {
  return {
    id: String(r.id), companyId: String(r.company_id), issueId: String(r.issue_id), issueIdentifier: String(r.issue_identifier), agentId: String(r.agent_id),
    runId: (r.run_id as string | null) ?? null, kind: r.kind as WatchRow['kind'], sessionId: (r.session_id as string | null) ?? null, worktree: (r.worktree as string | null) ?? null,
    target: String(r.target), verify: String(r.verify), createdAt: ms(r.created_at) ?? 0, lastState: (r.last_state as string | null) ?? null,
    missCount: Number(r.miss_count), notWorkingCount: Number(r.not_working_count), status: r.status as WatchRow['status'], finishedAt: ms(r.finished_at), outcome: (r.outcome as string | null) ?? null,
  };
}

export class PgStore implements Store {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  async upsert(w: NewWatch, id: string, nowMs: number): Promise<{ id: string; refreshed: boolean }> {
    const refresh = async (): Promise<string | null> => {
      const n = await this.db.execute(
        `UPDATE ${NS}.watch SET agent_id=$4, run_id=$5, verify=$6, created_at=$7, miss_count=0, not_working_count=0, last_state=NULL
         WHERE company_id=$1 AND issue_id=$2 AND target=$3 AND status='active'`,
        [w.companyId, w.issueId, w.target, w.agentId, w.runId, w.verify, iso(nowMs)]);
      if (!n.rowCount) return null;
      const rows = await this.db.query(`SELECT id FROM ${NS}.watch WHERE company_id=$1 AND issue_id=$2 AND target=$3 AND status='active'`, [w.companyId, w.issueId, w.target]);
      return rows[0] ? String(rows[0].id) : null;
    };
    const existing = await refresh();
    if (existing) return { id: existing, refreshed: true };
    try {
      await this.db.execute(
        `INSERT INTO ${NS}.watch (id,company_id,issue_id,issue_identifier,agent_id,run_id,kind,session_id,worktree,target,verify,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, w.companyId, w.issueId, w.issueIdentifier, w.agentId, w.runId, w.kind, w.kind === 'session' ? w.target : null, w.kind === 'worktree' ? w.target : null, w.target, w.verify, iso(nowMs)]);
      return { id, refreshed: false };
    } catch (e) {
      // A concurrent registration of the same target won the unique index; refresh that one.
      const again = await refresh();
      if (again) return { id: again, refreshed: true };
      throw e;
    }
  }

  async get(companyId: string, id: string): Promise<WatchRow | null> {
    const rows = await this.db.query(`SELECT * FROM ${NS}.watch WHERE company_id=$1 AND id=$2::uuid`, [companyId, id]);
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async listActive(companyId?: string, issueId?: string): Promise<WatchRow[]> {
    const rows = companyId
      ? issueId
        ? await this.db.query(`SELECT * FROM ${NS}.watch WHERE company_id=$1 AND issue_id=$2 AND status='active' ORDER BY created_at`, [companyId, issueId])
        : await this.db.query(`SELECT * FROM ${NS}.watch WHERE company_id=$1 AND status='active' ORDER BY created_at`, [companyId])
      // The poller's sweep: every company's active watches. Each is then handled with its own company_id.
      : await this.db.query(`SELECT * FROM ${NS}.watch WHERE status='active' ORDER BY created_at`);
    return rows.map(fromRow);
  }

  async progress(id: string, p: Progress, nowMs: number): Promise<void> {
    await this.db.execute(
      `UPDATE ${NS}.watch SET last_state=$2, last_seen_at=$3, miss_count=$4, not_working_count=$5 WHERE id=$1::uuid AND status='active'`,
      [id, p.lastState, iso(nowMs), p.missCount, p.notWorkingCount]);
  }

  async close(id: string, status: 'finished' | 'expired' | 'removed', outcome: string, nowMs: number, lastState?: string): Promise<boolean> {
    const n = await this.db.execute(
      `UPDATE ${NS}.watch SET status=$2, outcome=$3, finished_at=$4, last_state=COALESCE($5, last_state) WHERE id=$1::uuid AND status='active'`,
      [id, status, outcome, iso(nowMs), lastState ?? null]);
    return n.rowCount > 0;
  }

  async reopen(id: string): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.watch SET status='active', outcome=NULL, finished_at=NULL WHERE id=$1::uuid AND status IN ('finished','expired')`, [id]);
  }
}
