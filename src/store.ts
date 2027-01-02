// SQL for the watch table. Every statement is company scoped except the poller's sweep (it serves all companies and
// then acts per row with that row's company). One statement per call (host rule); execute() returns only a row count,
// so ids are generated here and state changes are conditional UPDATEs whose row count says who won.
import type { Db } from './host.ts';
import { NS } from './namespace.ts';
import type { Progress } from './detect.ts';
import type { Judged } from './policy.ts';
import type { RoleLanes } from './config.ts';
import type { AttestationRow, Head, SigningKey } from './attest.ts';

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

  // ---- workers ----
  insertWorker(w: WorkerRow): Promise<void>;
  /** Open workers (not closed) when `open`, optionally for one task; all rows otherwise.
   *  launchedSince: only rows launched at or after it. activeSince: only rows still open or closed at or after it. */
  listWorkers(companyId: string | undefined, o?: WorkerQuery): Promise<WorkerRow[]>;
  updateWorker(id: string, patch: WorkerPatch): Promise<void>;
  /** Claims an open worker for closing. False when another tick holds a claim younger than staleMs. */
  claimWorkerClose(id: string, nowMs: number, staleMs: number): Promise<boolean>;
  finishWorkerClose(id: string, reason: string, nowMs: number): Promise<void>;
  releaseWorkerClose(id: string): Promise<void>;
  /** The watch fired for this worker's watch id; starts the collect/close clock. */
  markFired(watchId: string, nowMs: number): Promise<void>;

  // ---- worktrees ----
  /** Records a worktree for a task; the same open path in a company is kept as is. Returns the row. */
  upsertWorktree(w: WorktreeRow): Promise<WorktreeRow>;
  listWorktrees(companyId: string | undefined, o?: { open?: boolean; issueId?: string }): Promise<WorktreeRow[]>;
  deferWorktree(id: string, nextCheckMs: number): Promise<void>;
  claimWorktreeRemove(id: string, nowMs: number, staleMs: number): Promise<boolean>;
  finishWorktreeRemove(id: string, reason: string, nowMs: number): Promise<void>;
  releaseWorktreeRemove(id: string): Promise<void>;

  // ---- lane waiters (0.8.0) ----
  /** Records a waiter; the open waiter for the same task and purpose is updated in place (its place in the queue and expiry kept, woken cleared). */
  upsertWaiter(w: NewWaiter, id: string, nowMs: number): Promise<{ id: string; refreshed: boolean; wakeCount: number }>;
  /** Waiters oldest first; only open ones when `open`. */
  listWaiters(companyId: string | undefined, o?: { open?: boolean }): Promise<WaiterRow[]>;
  /** Claims a wake: sets woken_at and adds one to wake_count, only if the waiter is open and its count is still `count`. */
  markWaiterWoken(id: string, nowMs: number, count: number): Promise<boolean>;
  /** Clears woken_at (the wake could not be sent); the attempt stays counted. */
  clearWaiterWoken(id: string): Promise<void>;
  /** Closes an open waiter. False when it was already closed. */
  closeWaiter(id: string, reason: string, nowMs: number): Promise<boolean>;
  /** Closes the open waiter of a task and purpose, if any. */
  closeWaitersFor(companyId: string, issueId: string, purpose: string, reason: string, nowMs: number): Promise<number>;

  // ---- CEO capacity tools (0.13.0) ----
  getCapacityOverlay(companyId: string): Promise<CapacityOverlay | null>;
  /** Writes the overlay only if its version is still `expectedVersion` (0 = none yet). False when another change got there first. */
  putCapacityOverlay(companyId: string, expectedVersion: number, o: Pick<CapacityOverlay, 'baseHash' | 'lanes' | 'maxConcurrent'>, nowMs: number): Promise<boolean>;
  insertCapacityChange(c: CapacityChangeRow): Promise<void>;
  markCapacityCommented(id: string): Promise<void>;
  /** Newest first. */
  listCapacityChanges(companyId: string, limit: number): Promise<CapacityChangeRow[]>;
  lastCapacityChange(companyId: string, tool: string, target: string): Promise<CapacityChangeRow | null>;

  // ---- signed reviews (0.24.0) ----
  putReviewLaunch(companyId: string, workerId: string, head: Head, nowMs: number): Promise<void>;
  getReviewLaunch(workerId: string): Promise<Head | null>;
  /** False when the worker already has a record. */
  insertAttestation(a: AttestationRow): Promise<boolean>;
  listAttestations(companyId: string, o: { issueId?: string; sha?: string }): Promise<AttestationRow[]>;
  /** The signing key; the first call stores `fresh` and returns it. */
  signingKey(fresh: SigningKey, nowMs: number): Promise<SigningKey>;
}

/** Lanes and model caps set by the CEO tools; applied over the saved settings while baseHash still matches them. */
export interface CapacityOverlay { version: number; baseHash: string; lanes: RoleLanes; maxConcurrent: Record<string, number> }
export interface CapacityChangeRow {
  id: string; companyId: string; at: number; agentId: string; tool: string; target: string; issueId: string; issueIdentifier: string;
  oldValue: string; newValue: string; reason: string; /** JSON of the settings before the change, to revert by hand. */ previous: string | null; commented: boolean;
}

/** A launch refused for lack of room, waiting for a lane (or the daily limit reset). */
export interface WaiterRow {
  id: string; companyId: string; issueId: string; issueIdentifier: string;
  /** The agent that called orca_worker_launch: the one woken. */
  agentId: string;
  purpose: string; dataClass: 'code' | 'sensitive';
  /** The `reviews` argument of the refused launch (worker or task judged), for reference. */
  reviews: string | null;
  /** Who did the work being judged, as the launch saw it (independence). */
  judged: Judged;
  /** Providers the caller reported usage-limited. */
  limited: string[];
  /** Agent and model the caller asked for explicitly (null for an auto launch). */
  requestedAgent: string | null; requestedModel: string | null;
  createdAt: number; updatedAt: number; expiresAt: number;
  wokenAt: number | null; wakeCount: number; closedAt: number | null; closeReason: string | null;
}
export type NewWaiter = Pick<WaiterRow, 'companyId' | 'issueId' | 'issueIdentifier' | 'agentId' | 'purpose' | 'dataClass' | 'reviews' | 'judged' | 'limited' | 'requestedAgent' | 'requestedModel' | 'expiresAt'>;

export interface WorkerRow {
  id: string; companyId: string; issueId: string; issueIdentifier: string; agentId: string; runId: string | null;
  source: 'launched' | 'watched'; agentKind: string | null; model: string | null; rule: string | null; dataClass: string | null;
  purpose: string | null; provider: string | null; reviewsWorkerId: string | null;
  /** The task whose work this (review, QA or security) worker judges, when it is not the worker's own task (0.9.0). */
  reviewsIssueId: string | null;
  /** When the verdict hand-off for this (review, QA or security) worker's task was done or ruled out; null = still to check (0.9.0). */
  handoffAt: number | null;
  /** Role lane number it was launched in (lanes set); null otherwise. */
  lane: number | null;
  /** Implementation only: JSON {brief, verify} of a review to launch when it finishes; null = none or already chained (0.14.0). */
  autoReview: string | null;
  /** JSON LoopSpec (loop.ts) of a worker launched with a check loop; null = none (0.19.0). */
  loop: string | null;
  worktree: string | null; repo: string | null; terminalHandle: string | null; sessionId: string | null; watchId: string | null;
  launchedAt: number; collectedAt: number | null; firedAt: number | null; missCount: number;
  closingAt: number | null; closedAt: number | null; closeReason: string | null;
}
export type WorkerPatch = Partial<Pick<WorkerRow, 'worktree' | 'repo' | 'terminalHandle' | 'sessionId' | 'watchId' | 'launchedAt' | 'collectedAt' | 'firedAt' | 'missCount' | 'closedAt' | 'closeReason' | 'agentId' | 'runId' | 'agentKind' | 'model' | 'repo' | 'handoffAt' | 'autoReview' | 'loop'>>;

export interface WorkerQuery {
  open?: boolean; issueId?: string; launchedSince?: number; activeSince?: number;
  /** Only workers that judge this task (reviews_issue_id). */
  reviewsIssueId?: string;
  /** Only closed workers. */
  closed?: boolean;
  /** Newest launch first, at most `limit` rows (both together; used by the task tab). */
  newestFirst?: boolean; limit?: number;
}

export interface WorktreeRow {
  id: string; companyId: string; issueId: string; issueIdentifier: string; agentId: string; repo: string | null; name: string | null; path: string;
  createdByPlugin: boolean; createdAt: number; nextCheckAt: number | null; removingAt: number | null; removedAt: number | null; removeReason: string | null;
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

const WORKER_COLS: Record<keyof WorkerPatch, string> = {
  worktree: 'worktree', repo: 'repo', terminalHandle: 'terminal_handle', sessionId: 'session_id', watchId: 'watch_id', launchedAt: 'launched_at',
  collectedAt: 'collected_at', firedAt: 'fired_at', missCount: 'miss_count', closedAt: 'closed_at', closeReason: 'close_reason', agentId: 'agent_id',
  runId: 'run_id', agentKind: 'agent_kind', model: 'model', handoffAt: 'handoff_at', autoReview: 'auto_review', loop: 'loop',
};
const TS_COLS = new Set(['launched_at', 'collected_at', 'fired_at', 'closed_at', 'handoff_at']);

export function workerFromRow(r: Record<string, unknown>): WorkerRow {
  const t = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    id: String(r.id), companyId: String(r.company_id), issueId: String(r.issue_id), issueIdentifier: String(r.issue_identifier), agentId: String(r.agent_id), runId: t('run_id'),
    source: r.source as WorkerRow['source'], agentKind: t('agent_kind'), model: t('model'), rule: t('rule'), dataClass: t('data_class'), purpose: t('purpose'), provider: t('provider'), reviewsWorkerId: t('reviews_worker_id'), reviewsIssueId: t('reviews_issue_id'),
    lane: r.lane === null || r.lane === undefined ? null : Number(r.lane), worktree: t('worktree'), repo: t('repo'),
    terminalHandle: t('terminal_handle'), sessionId: t('session_id'), watchId: t('watch_id'), launchedAt: ms(r.launched_at) ?? 0, collectedAt: ms(r.collected_at), firedAt: ms(r.fired_at),
    missCount: Number(r.miss_count), closingAt: ms(r.closing_at), closedAt: ms(r.closed_at), closeReason: t('close_reason'),
    handoffAt: ms(r.handoff_at), autoReview: t('auto_review'), loop: t('loop'),
  };
}
export function worktreeFromRow(r: Record<string, unknown>): WorktreeRow {
  const t = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    id: String(r.id), companyId: String(r.company_id), issueId: String(r.issue_id), issueIdentifier: String(r.issue_identifier), agentId: String(r.agent_id), repo: t('repo'), name: t('name'),
    path: String(r.path), createdByPlugin: r.created_by_plugin === true, createdAt: ms(r.created_at) ?? 0, nextCheckAt: ms(r.next_check_at), removingAt: ms(r.removing_at), removedAt: ms(r.removed_at), removeReason: t('remove_reason'),
  };
}

function parseJudged(v: unknown): Judged {
  try {
    const j = (typeof v === 'string' ? JSON.parse(v) : v) as Judged | null;
    if (j && (j.kind === 'none' || j.kind === 'unknown')) return { kind: j.kind };
    if (j && j.kind === 'implementers' && Array.isArray(j.implementers)) return { kind: 'implementers', implementers: j.implementers };
  } catch { /* fall through */ }
  return { kind: 'none' };
}
export function waiterFromRow(r: Record<string, unknown>): WaiterRow {
  const t = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    id: String(r.id), companyId: String(r.company_id), issueId: String(r.issue_id), issueIdentifier: String(r.issue_identifier), agentId: String(r.agent_id),
    purpose: String(r.purpose), dataClass: r.data_class === 'sensitive' ? 'sensitive' : 'code', reviews: t('reviews'), judged: parseJudged(r.judged),
    limited: (t('limited') ?? '').split(',').map((x) => x.trim()).filter(Boolean), requestedAgent: t('requested_agent'), requestedModel: t('requested_model'),
    createdAt: ms(r.created_at) ?? 0, updatedAt: ms(r.updated_at) ?? 0, expiresAt: ms(r.expires_at) ?? 0, wokenAt: ms(r.woken_at), wakeCount: Number(r.wake_count ?? 0),
    closedAt: ms(r.closed_at), closeReason: t('close_reason'),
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

  // ---- workers ----
  async insertWorker(w: WorkerRow): Promise<void> {
    await this.db.execute(
      `INSERT INTO ${NS}.worker (id,company_id,issue_id,issue_identifier,agent_id,run_id,source,agent_kind,model,rule,data_class,worktree,repo,terminal_handle,session_id,watch_id,launched_at,miss_count,purpose,provider,reviews_worker_id,lane,reviews_issue_id,auto_review,loop)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,0,$18,$19,$20,$21,$22,$23,$24)`,
      [w.id, w.companyId, w.issueId, w.issueIdentifier, w.agentId, w.runId, w.source, w.agentKind, w.model, w.rule, w.dataClass, w.worktree, w.repo, w.terminalHandle, w.sessionId, w.watchId, iso(w.launchedAt), w.purpose, w.provider, w.reviewsWorkerId, w.lane, w.reviewsIssueId, w.autoReview, w.loop]);
  }
  async listWorkers(companyId: string | undefined, o: WorkerQuery = {}): Promise<WorkerRow[]> {
    const where: string[] = []; const params: unknown[] = [];
    if (companyId) { params.push(companyId); where.push(`company_id=$${params.length}`); }
    if (o.issueId) { params.push(o.issueId); where.push(`issue_id=$${params.length}`); }
    if (o.reviewsIssueId) { params.push(o.reviewsIssueId); where.push(`reviews_issue_id=$${params.length}`); }
    if (o.open) where.push('closed_at IS NULL');
    if (o.closed) where.push('closed_at IS NOT NULL');
    if (o.launchedSince !== undefined) { params.push(iso(o.launchedSince)); where.push(`launched_at >= $${params.length}`); }
    if (o.activeSince !== undefined) { params.push(iso(o.activeSince)); where.push(`(closed_at IS NULL OR closed_at >= $${params.length})`); }
    const rows = await this.db.query(`SELECT * FROM ${NS}.worker ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY launched_at${o.newestFirst ? ' DESC' : ''}${o.limit ? ` LIMIT ${Math.floor(o.limit)}` : ''}`, params);
    return rows.map(workerFromRow);
  }
  async updateWorker(id: string, patch: WorkerPatch): Promise<void> {
    const sets: string[] = []; const params: unknown[] = [id];
    for (const [k, v] of Object.entries(patch) as [keyof WorkerPatch, unknown][]) {
      const col = WORKER_COLS[k];
      if (!col) throw new Error(`unknown worker column ${String(k)}`);
      params.push(TS_COLS.has(col) && typeof v === 'number' ? iso(v) : v ?? null);
      sets.push(`${col}=$${params.length}`);
    }
    if (sets.length) await this.db.execute(`UPDATE ${NS}.worker SET ${sets.join(', ')} WHERE id=$1::uuid`, params);
  }
  async claimWorkerClose(id: string, nowMs: number, staleMs: number): Promise<boolean> {
    const n = await this.db.execute(
      `UPDATE ${NS}.worker SET closing_at=$2 WHERE id=$1::uuid AND closed_at IS NULL AND (closing_at IS NULL OR closing_at < $3)`,
      [id, iso(nowMs), iso(nowMs - staleMs)]);
    return n.rowCount > 0;
  }
  async finishWorkerClose(id: string, reason: string, nowMs: number): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.worker SET closed_at=$2, close_reason=$3, closing_at=NULL WHERE id=$1::uuid`, [id, iso(nowMs), reason]);
  }
  async releaseWorkerClose(id: string): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.worker SET closing_at=NULL WHERE id=$1::uuid AND closed_at IS NULL`, [id]);
  }
  async markFired(watchId: string, nowMs: number): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.worker SET fired_at=$2 WHERE watch_id=$1::uuid AND closed_at IS NULL`, [watchId, iso(nowMs)]);
  }

  // ---- worktrees ----
  async upsertWorktree(w: WorktreeRow): Promise<WorktreeRow> {
    const find = async () => (await this.db.query(`SELECT * FROM ${NS}.worktree WHERE company_id=$1 AND path=$2 AND removed_at IS NULL`, [w.companyId, w.path]))[0];
    const hit = await find();
    if (hit) return worktreeFromRow(hit);
    try {
      await this.db.execute(
        `INSERT INTO ${NS}.worktree (id,company_id,issue_id,issue_identifier,agent_id,repo,name,path,created_by_plugin,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [w.id, w.companyId, w.issueId, w.issueIdentifier, w.agentId, w.repo, w.name, w.path, w.createdByPlugin, iso(w.createdAt)]);
    } catch (e) {
      const again = await find();
      if (again) return worktreeFromRow(again);
      throw e;
    }
    return w;
  }
  async listWorktrees(companyId: string | undefined, o: { open?: boolean; issueId?: string } = {}): Promise<WorktreeRow[]> {
    const where: string[] = []; const params: unknown[] = [];
    if (companyId) { params.push(companyId); where.push(`company_id=$${params.length}`); }
    if (o.issueId) { params.push(o.issueId); where.push(`issue_id=$${params.length}`); }
    if (o.open) where.push('removed_at IS NULL');
    const rows = await this.db.query(`SELECT * FROM ${NS}.worktree ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at`, params);
    return rows.map(worktreeFromRow);
  }
  async deferWorktree(id: string, nextCheckMs: number): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.worktree SET next_check_at=$2 WHERE id=$1::uuid`, [id, iso(nextCheckMs)]);
  }
  async claimWorktreeRemove(id: string, nowMs: number, staleMs: number): Promise<boolean> {
    const n = await this.db.execute(
      `UPDATE ${NS}.worktree SET removing_at=$2 WHERE id=$1::uuid AND removed_at IS NULL AND (removing_at IS NULL OR removing_at < $3)`,
      [id, iso(nowMs), iso(nowMs - staleMs)]);
    return n.rowCount > 0;
  }
  async finishWorktreeRemove(id: string, reason: string, nowMs: number): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.worktree SET removed_at=$2, remove_reason=$3, removing_at=NULL WHERE id=$1::uuid`, [id, iso(nowMs), reason]);
  }
  async releaseWorktreeRemove(id: string): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.worktree SET removing_at=NULL WHERE id=$1::uuid AND removed_at IS NULL`, [id]);
  }

  // ---- lane waiters ----
  async upsertWaiter(w: NewWaiter, id: string, nowMs: number): Promise<{ id: string; refreshed: boolean; wakeCount: number }> {
    const vals = [w.companyId, w.issueId, w.purpose, w.issueIdentifier, w.agentId, w.dataClass, w.reviews, JSON.stringify(w.judged), w.limited.join(',') || null, w.requestedAgent, w.requestedModel, iso(nowMs)];
    const refresh = async () => {
      const n = await this.db.execute(
        `UPDATE ${NS}.lane_waiter SET issue_identifier=$4, agent_id=$5, data_class=$6, reviews=$7, judged=$8, limited=$9, requested_agent=$10, requested_model=$11, updated_at=$12, woken_at=NULL
         WHERE company_id=$1 AND issue_id=$2 AND purpose=$3 AND closed_at IS NULL`, vals);
      if (!n.rowCount) return null;
      const rows = await this.db.query(`SELECT id, wake_count FROM ${NS}.lane_waiter WHERE company_id=$1 AND issue_id=$2 AND purpose=$3 AND closed_at IS NULL`, [w.companyId, w.issueId, w.purpose]);
      return rows[0] ? { id: String(rows[0].id), refreshed: true, wakeCount: Number(rows[0].wake_count ?? 0) } : null;
    };
    const hit = await refresh();
    if (hit) return hit;
    try {
      await this.db.execute(
        `INSERT INTO ${NS}.lane_waiter (id,company_id,issue_id,purpose,issue_identifier,agent_id,data_class,reviews,judged,limited,requested_agent,requested_model,created_at,updated_at,expires_at,wake_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,0)`, [id, ...vals, iso(w.expiresAt)]);
      return { id, refreshed: false, wakeCount: 0 };
    } catch (e) {
      // A concurrent refusal for the same task and purpose won the unique index; update that one.
      const again = await refresh();
      if (again) return again;
      throw e;
    }
  }
  async listWaiters(companyId: string | undefined, o: { open?: boolean } = {}): Promise<WaiterRow[]> {
    const where: string[] = []; const params: unknown[] = [];
    if (companyId) { params.push(companyId); where.push(`company_id=$${params.length}`); }
    if (o.open) where.push('closed_at IS NULL');
    const rows = await this.db.query(`SELECT * FROM ${NS}.lane_waiter ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at, id`, params);
    return rows.map(waiterFromRow);
  }
  async markWaiterWoken(id: string, nowMs: number, count: number): Promise<boolean> {
    const n = await this.db.execute(
      `UPDATE ${NS}.lane_waiter SET woken_at=$2, wake_count=wake_count+1 WHERE id=$1::uuid AND closed_at IS NULL AND wake_count=$3`, [id, iso(nowMs), count]);
    return n.rowCount > 0;
  }
  async clearWaiterWoken(id: string): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.lane_waiter SET woken_at=NULL WHERE id=$1::uuid AND closed_at IS NULL`, [id]);
  }
  async closeWaiter(id: string, reason: string, nowMs: number): Promise<boolean> {
    const n = await this.db.execute(`UPDATE ${NS}.lane_waiter SET closed_at=$2, close_reason=$3 WHERE id=$1::uuid AND closed_at IS NULL`, [id, iso(nowMs), reason]);
    return n.rowCount > 0;
  }
  async closeWaitersFor(companyId: string, issueId: string, purpose: string, reason: string, nowMs: number): Promise<number> {
    const n = await this.db.execute(
      `UPDATE ${NS}.lane_waiter SET closed_at=$4, close_reason=$5 WHERE company_id=$1 AND issue_id=$2 AND purpose=$3 AND closed_at IS NULL`, [companyId, issueId, purpose, iso(nowMs), reason]);
    return n.rowCount;
  }

  // ---- CEO capacity tools (0.13.0) ----
  async getCapacityOverlay(companyId: string): Promise<CapacityOverlay | null> {
    const rows = await this.db.query(`SELECT version, base_hash, lanes, max_concurrent FROM ${NS}.capacity_overlay WHERE company_id=$1`, [companyId]);
    const r = rows[0];
    if (!r) return null;
    try { return { version: Number(r.version), baseHash: String(r.base_hash), lanes: JSON.parse(String(r.lanes)) as RoleLanes, maxConcurrent: JSON.parse(String(r.max_concurrent)) as Record<string, number> }; } catch { return null; }
  }
  async putCapacityOverlay(companyId: string, expectedVersion: number, o: Pick<CapacityOverlay, 'baseHash' | 'lanes' | 'maxConcurrent'>, nowMs: number): Promise<boolean> {
    const vals = [companyId, o.baseHash, JSON.stringify(o.lanes), JSON.stringify(o.maxConcurrent), iso(nowMs)];
    if (expectedVersion === 0) {
      const n = await this.db.execute(`INSERT INTO ${NS}.capacity_overlay (company_id, version, base_hash, lanes, max_concurrent, updated_at) VALUES ($1,1,$2,$3,$4,$5) ON CONFLICT (company_id) DO NOTHING`, vals);
      return n.rowCount > 0;
    }
    const n = await this.db.execute(`UPDATE ${NS}.capacity_overlay SET version=version+1, base_hash=$2, lanes=$3, max_concurrent=$4, updated_at=$5 WHERE company_id=$1 AND version=$6`, [...vals, expectedVersion]);
    return n.rowCount > 0;
  }
  async insertCapacityChange(c: CapacityChangeRow): Promise<void> {
    await this.db.execute(
      `INSERT INTO ${NS}.capacity_change (id,company_id,at,agent_id,tool,target,issue_id,issue_identifier,old_value,new_value,reason,previous,commented) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [c.id, c.companyId, iso(c.at), c.agentId, c.tool, c.target, c.issueId, c.issueIdentifier, c.oldValue, c.newValue, c.reason, c.previous, c.commented]);
  }
  async markCapacityCommented(id: string): Promise<void> {
    await this.db.execute(`UPDATE ${NS}.capacity_change SET commented=true WHERE id=$1::uuid`, [id]);
  }
  async listCapacityChanges(companyId: string, limit: number): Promise<CapacityChangeRow[]> {
    return (await this.db.query(`SELECT * FROM ${NS}.capacity_change WHERE company_id=$1 ORDER BY at DESC, id LIMIT $2`, [companyId, limit])).map(changeFromRow);
  }
  async lastCapacityChange(companyId: string, tool: string, target: string): Promise<CapacityChangeRow | null> {
    const rows = await this.db.query(`SELECT * FROM ${NS}.capacity_change WHERE company_id=$1 AND tool=$2 AND target=$3 ORDER BY at DESC LIMIT 1`, [companyId, tool, target]);
    return rows[0] ? changeFromRow(rows[0]) : null;
  }
  async putReviewLaunch(companyId: string, workerId: string, head: Head, nowMs: number): Promise<void> {
    await this.db.execute(`INSERT INTO ${NS}.review_launch (worker_id,company_id,sha,clean,at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (worker_id) DO NOTHING`, [workerId, companyId, head.sha, head.clean, iso(nowMs)]);
  }
  async getReviewLaunch(workerId: string): Promise<Head | null> {
    const r = (await this.db.query(`SELECT sha, clean FROM ${NS}.review_launch WHERE worker_id=$1::uuid`, [workerId]))[0];
    return r ? { sha: String(r.sha), clean: Boolean(r.clean) } : null;
  }
  async insertAttestation(a: AttestationRow): Promise<boolean> {
    const n = await this.db.execute(`INSERT INTO ${NS}.review_attestation (id,company_id,issue_id,issue_identifier,worker_id,purpose,verdict,sha,base,payload,signature,key_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (worker_id) DO NOTHING`,
      [a.id, a.companyId, a.issueId, a.issueIdentifier, a.workerId, a.purpose, a.verdict, a.sha, a.base, a.payload, a.signature, a.keyId, iso(a.createdAt)]);
    return n.rowCount > 0;
  }
  async listAttestations(companyId: string, o: { issueId?: string; sha?: string }): Promise<AttestationRow[]> {
    const where = ['company_id=$1']; const vals: unknown[] = [companyId];
    if (o.issueId) { vals.push(o.issueId); where.push(`issue_id=$${vals.length}::uuid`); }
    if (o.sha) { vals.push(o.sha); where.push(`sha=$${vals.length}`); }
    return (await this.db.query(`SELECT * FROM ${NS}.review_attestation WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`, vals)).map((r) => ({
      id: String(r.id), companyId: String(r.company_id), issueId: String(r.issue_id), issueIdentifier: String(r.issue_identifier), workerId: String(r.worker_id),
      purpose: String(r.purpose), verdict: String(r.verdict) as 'PASS' | 'BLOCK', sha: String(r.sha), base: (r.base as string | null) ?? null,
      payload: String(r.payload), signature: String(r.signature), keyId: String(r.key_id), createdAt: ms(r.created_at) ?? 0 }));
  }
  async signingKey(fresh: SigningKey, nowMs: number): Promise<SigningKey> {
    await this.db.execute(`INSERT INTO ${NS}.signing_key (key_id,public_pem,private_pem,created_at) SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM ${NS}.signing_key)`, [fresh.keyId, fresh.publicPem, fresh.privatePem, iso(nowMs)]);
    const r = (await this.db.query(`SELECT key_id, public_pem, private_pem FROM ${NS}.signing_key ORDER BY created_at LIMIT 1`, []))[0]!;
    return { keyId: String(r.key_id), publicPem: String(r.public_pem), privatePem: String(r.private_pem) };
  }
}

function changeFromRow(r: Record<string, unknown>): CapacityChangeRow {
  return { id: String(r.id), companyId: String(r.company_id), at: ms(r.at) ?? 0, agentId: String(r.agent_id), tool: String(r.tool), target: String(r.target), issueId: String(r.issue_id), issueIdentifier: String(r.issue_identifier),
    oldValue: String(r.old_value), newValue: String(r.new_value), reason: String(r.reason), previous: (r.previous as string | null) ?? null, commented: r.commented === true };

}
