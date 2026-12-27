// Lane waitlist (0.8.0). A launch refused for lack of room (every lane that may take the work is busy, or the daily limit is used)
// leaves a waiter; each poll tick wakes the caller of the oldest waiter a launch would now succeed for. Policy refusals leave none.
// The wake decision is autoPick, the same check the launch makes. A woken waiter softly holds the lane it would take for
// RESERVE_MS, so one free lane never wakes several waiters; after MAX_WAKES wakes without a launch the waiter gives up.
import { ROLES, entryKey, type Role, type Settings } from './config.ts';
import { launchesToday, occupancy, roleWord, utcDayStart } from './capacity.ts';
import { autoPick, type PickCtx } from './pick.ts';
import { blankWorker } from './ops.ts';
import type { OrcaAgent } from './orca.ts';
import type { OrcaService } from './service.ts';
import type { WaiterRow, WorkerRow } from './store.ts';

/** A waiter is dropped this long after its first refusal. */
export const WAIT_MS = 6 * 3_600_000;
/** A woken waiter holds the lane it would take this long; with no launch by then it may be woken again. */
export const RESERVE_MS = 10 * 60_000;
/** Wakes per waiter; after the last one's hold ends without a launch the waiter is closed as gave_up. */
export const MAX_WAKES = 3;
const CLOSED = new Set(['done', 'cancelled']);
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 200);

/** The line appended to a refusal that left a waiter. */
export const queuedText = (role: Role): string =>
  `Queued: the Orca plugin will wake you on this task when a ${roleWord(role)} lane frees (or the daily limit resets). Don't poll or retry before then.`;
/** The wake reason the caller sees. */
export const wakeReason = (role: Role): string =>
  `An Orca ${roleWord(role)} lane is free now: launch again with orca_worker_launch, leaving out agent and model.`;
export const wakeKey = (waiterId: string, attempt: number): string => `orca-lane-free:${waiterId}:${attempt}`;

export const isRole = (r: string): r is Role => (ROLES as readonly string[]).includes(r);
/** Whether a woken waiter still holds its lane. */
export const holding = (w: Pick<WaiterRow, 'wokenAt'>, now: number): boolean => w.wokenAt !== null && now - w.wokenAt < RESERVE_MS;

export interface WaitingCount { role: Role; count: number; /** Age of the oldest open waiter of the role, ms; null when none. */ oldestMs: number | null }
/** Open waiters per role, in ROLES order. */
export function waitingByRole(waiters: WaiterRow[], now: number): WaitingCount[] {
  return ROLES.map((role) => {
    const mine = waiters.filter((w) => w.closedAt === null && w.purpose === role);
    return { role, count: mine.length, oldestMs: mine.length ? Math.max(0, now - Math.min(...mine.map((w) => w.createdAt))) : null };
  });
}

/**
 * Lane state for one company with the soft holds of woken waiters applied: each hold is a stand-in worker launched now (so it
 * counts as running and against today's limit) in the lane its waiter would take.
 */
export class Board {
  private readonly holds: WorkerRow[] = [];
  readonly s: Settings; readonly open: WorkerRow[]; readonly today: WorkerRow[]; readonly agents: OrcaAgent[]; readonly now: number;
  constructor(s: Settings, open: WorkerRow[], today: WorkerRow[], agents: OrcaAgent[], now: number) {
    this.s = s; this.open = open; this.today = today; this.agents = agents; this.now = now;
  }
  ctx(w: WaiterRow): PickCtx | null {
    if (!isRole(w.purpose)) return null;
    const open = [...this.open, ...this.holds];
    return {
      s: this.s, role: w.purpose, data: w.dataClass, judged: w.judged, occ: occupancy(this.s, open, this.agents, this.now), open, agents: this.agents, now: this.now,
      counts: launchesToday(this.s, [...this.today, ...this.holds], this.now), limited: w.limited,
    };
  }
  /** What a launch for this waiter would take now (autoPick), or null when it would be refused. */
  pick(w: WaiterRow) {
    const c = this.ctx(w);
    if (!c) return null;
    const p = autoPick(c);
    return p.ok ? p : null;
  }
  /** Holds the lane (or model room) this waiter would take. */
  hold(w: WaiterRow, p: NonNullable<ReturnType<Board['pick']>>): void {
    this.holds.push(blankWorker({ id: `hold:${w.id}`, companyId: w.companyId, issueId: w.issueId, issueIdentifier: w.issueIdentifier, agentId: w.agentId, source: 'launched',
      launchedAt: this.now, agentKind: p.entry.agent, model: p.entry.model, rule: entryKey(p.entry), provider: p.entry.provider, purpose: w.purpose, lane: p.lane, dataClass: w.dataClass }));
  }
}

export interface WaitTick { woken: string[]; closed: { id: string; reason: string }[] }

/** One pass over the open waiters (every company), oldest first. Needs this tick's Orca agent list. */
export async function wakeWaiters(svc: OrcaService, agents: OrcaAgent[]): Promise<WaitTick> {
  const d = svc.d;
  const now = d.now();
  const out: WaitTick = { woken: [], closed: [] };
  const close = async (w: WaiterRow, reason: string) => {
    if (await d.store.closeWaiter(w.id, reason, now)) { out.closed.push({ id: w.id, reason }); d.log.info('lane waiter closed', { task: w.issueIdentifier, purpose: w.purpose, reason }); }
  };
  const byCompany = new Map<string, WaiterRow[]>();
  for (const w of await d.store.listWaiters(undefined, { open: true })) byCompany.set(w.companyId, [...(byCompany.get(w.companyId) ?? []), w]);
  for (const [companyId, list] of byCompany) {
    try {
      // Drop the ones that no longer wait: expired, task closed or gone.
      const live: { w: WaiterRow; acting?: { actingAgentId?: string } }[] = [];
      for (const w of list) {
        if (now >= w.expiresAt) { await close(w, 'expired'); continue; }
        if (!isRole(w.purpose)) { await close(w, 'bad_purpose'); continue; }
        try {
          const t = await svc.rowIssue(w);
          if (!t) { await close(w, 'issue_not_visible'); continue; }
          if (CLOSED.has(t.issue.status)) { await close(w, 'issue_closed'); continue; }
          live.push({ w, acting: t.acting });
        } catch (e) { d.log.warn('lane waiter check failed; retried next tick', { task: w.issueIdentifier, error: err(e) }); }
      }
      if (!live.length) continue;
      const s = await d.settings(companyId);
      const board = new Board(s, await d.store.listWorkers(companyId, { open: true }), await d.store.listWorkers(companyId, { launchedSince: utcDayStart(now) }), agents, now);
      // Woken waiters keep their lane first, so the same free lane is not offered to the next one.
      for (const { w } of live) {
        if (!holding(w, now)) continue;
        const p = board.pick(w);
        if (p) board.hold(w, p);
      }
      for (const { w, acting } of live) {
        if (holding(w, now)) continue;
        if (w.wakeCount >= MAX_WAKES) { await close(w, 'gave_up'); continue; }
        const p = board.pick(w);
        if (!p) continue;
        if (!(await d.store.markWaiterWoken(w.id, now, w.wakeCount))) continue;
        const attempt = w.wakeCount + 1;
        try {
          const r = await d.issues.wake(w.issueId, companyId, { reason: wakeReason(w.purpose as Role), idempotencyKey: wakeKey(w.id, attempt), ...acting });
          board.hold(w, p);
          out.woken.push(w.id);
          d.log.info('lane waiter woken', { task: w.issueIdentifier, purpose: w.purpose, attempt, lane: p.lane, model: p.entry.model, wakeQueued: r.queued });
        } catch (e) {
          // The attempt stays counted, so a task that cannot be woken gives up instead of retrying every minute; the lane is let go.
          await d.store.clearWaiterWoken(w.id);
          d.log.warn('lane waiter wake failed', { task: w.issueIdentifier, purpose: w.purpose, attempt, error: err(e) });
        }
      }
    } catch (e) { d.log.warn('lane waitlist pass failed; retried next tick', { companyId, error: err(e) }); }
  }
  return out;
}
