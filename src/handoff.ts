// Verdict hand-off (0.9.0). A review, QA or security verdict often lives on its own task (ALR-1111 "QA verdict for PR 994")
// next to the task that waits for it (ALR-896), not as its child or blocker, because of Paperclip's nesting limit. Paperclip
// wakes a task's assignee when all its blockers or children are done, and agent @-mentions no longer wake anyone, so when the
// QA engineer marks the verdict task done nobody tells the waiting assignee.
//
// The minute job checks the tasks the plugin ran review, QA or security workers on (the verdict tasks). When one is done, the
// plugin comments on and wakes the assignee of each task linked by what the plugin itself recorded at launch (no text matching):
//   - the task of the worker named in `reviews` (worker.reviews_worker_id),
//   - the task named in `reviews`, or the judged task (worker.reviews_issue_id),
//   - the verdict task's parent (a parent relation, as Paperclip records it), when the verdict task judged another task's work.
// Waiting tasks that are closed, unassigned, or assigned to the verdict task's own assignee (it closed the verdict itself) are
// skipped. A run already active on the waiting task absorbs the wake (Paperclip coalesces it). Each worker is then marked
// (worker.handoff_at) so the hand-off happens once. Bounded: workers launched in the last 7 days, at most 25 task reads a tick,
// least recently checked first. Only the issues.read, comment and wakeup capabilities are used.
import type { OrcaService, IssueInfo, ActingAgent } from './service.ts';
import type { WorkerRow } from './store.ts';

export const JUDGING = new Set(['review', 'qa', 'security']);
/** Only workers launched this recently are checked. */
export const HANDOFF_WINDOW_MS = 7 * 24 * 3_600_000;
/** Verdict task reads per tick. */
export const MAX_HANDOFF_READS = 25;
/** A verdict task done longer ago than this when first seen done is marked without a wake (it predates the check, e.g. at deploy). */
export const HANDOFF_FRESH_MS = 60 * 60_000;
const CLOSED = new Set(['done', 'cancelled']);
const ROLE: Record<string, string> = { review: 'review', qa: 'QA', security: 'security' };
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 200);
const link = (identifier: string) => `[${identifier}](/${identifier.split('-')[0]}/issues/${identifier})`;

export const pendingHandoff = (w: WorkerRow, now: number): boolean =>
  w.source === 'launched' && w.purpose !== null && JUDGING.has(w.purpose) && w.handoffAt === null && w.launchedAt >= now - HANDOFF_WINDOW_MS;

/** When each verdict task was last read, per service, so the per-tick budget rotates through them. */
const checkedBy = new WeakMap<OrcaService, Map<string, number>>();
/** Hand-off targets already commented on, per service, with the failed wake attempts since, so a retry never repeats the comment. */
const postedBy = new WeakMap<OrcaService, Map<string, number>>();
/** Wake attempts per target before the hand-off is given up (the comment is already on the task). */
export const MAX_WAKE_ATTEMPTS = 3;
/** Wake refusals that a retry cannot change: Paperclip wakes a blocked task itself when its blockers are done. */
const FINAL_REFUSAL = /blocked by unresolved blockers|not wakeable in status|no assigned agent to wake/i;

export interface HandoffTick { checked: number; woken: string[]; marked: number }

/** One tick of the hand-off check (called from the poll job). */
export async function pollHandoffs(svc: OrcaService): Promise<HandoffTick> {
  const { store, log } = svc.d;
  const now = svc.d.now();
  const out: HandoffTick = { checked: 0, woken: [], marked: 0 };
  const pending = (await store.listWorkers(undefined, { launchedSince: now - HANDOFF_WINDOW_MS })).filter((w) => pendingHandoff(w, now));
  if (!pending.length) return out;
  let checked = checkedBy.get(svc);
  if (!checked) { checked = new Map(); checkedBy.set(svc, checked); }
  const groups = new Map<string, WorkerRow[]>();
  for (const w of pending) {
    const k = `${w.companyId}:${w.issueId}`;
    groups.set(k, [...(groups.get(k) ?? []), w]);
  }
  const order = [...groups.entries()].sort(([a, x], [b, y]) => (checked.get(a) ?? 0) - (checked.get(b) ?? 0) || x[0]!.launchedAt - y[0]!.launchedAt);
  const mark = async (rows: WorkerRow[]) => { for (const w of rows) { await store.updateWorker(w.id, { handoffAt: now }); out.marked++; } };

  for (const [k, rows] of order.slice(0, MAX_HANDOFF_READS)) {
    checked.set(k, now);
    out.checked++;
    const first = rows[0]!;
    try {
      const found = await svc.rowIssue({ issueId: first.issueId, companyId: first.companyId, agentId: first.agentId });
      if (!found || found.issue.status === 'cancelled') { await mark(rows); continue; }
      const verdict = found.issue;
      if (verdict.status !== 'done') continue;
      const doneAt = verdict.completedAt ?? null;
      if (doneAt !== null && now - doneAt > HANDOFF_FRESH_MS) {
        log.info('verdict hand-off skipped: the task was done before the check saw it', { verdictTask: verdict.identifier });
        await mark(rows);
        continue;
      }
      const r = await handoffFor(svc, verdict, rows, `${doneAt ?? 'done'}`);
      out.woken.push(...r.woken);
      if (!r.failed) await mark(rows); // a failed target is retried next tick (the wake key makes a repeat harmless)
    } catch (e) {
      log.warn('verdict hand-off check failed; retried later', { verdictTask: first.issueIdentifier, error: err(e) });
    }
  }
  for (const [k, t] of checked) if (t < now - HANDOFF_WINDOW_MS) checked.delete(k);
  return out;
}

/** Comments on and wakes the assignee of each task the verdict task's judging workers are linked to. */
export async function handoffFor(svc: OrcaService, verdict: IssueInfo, judging: WorkerRow[], key: string): Promise<{ woken: string[]; failed: boolean }> {
  const { store, issues, log } = svc.d;
  const companyId = judging[0]!.companyId;
  const woken: string[] = [];
  let failed = false;
  // Waiting tasks, each with the agent that launched the judged work (to read a private task acting for it) and why it is linked.
  const targets = new Map<string, { hint: string | null; why: string }>();
  const add = (issueId: string | null | undefined, hint: string | null, why: string) => {
    if (!issueId || issueId === verdict.id || targets.has(issueId)) return;
    targets.set(issueId, { hint, why });
  };
  const all = judging.some((w) => w.reviewsWorkerId) ? await store.listWorkers(companyId) : [];
  for (const w of judging) {
    const role = ROLE[w.purpose!] ?? w.purpose!;
    if (w.reviewsWorkerId) {
      const r = all.find((x) => x.id === w.reviewsWorkerId);
      if (r) add(r.issueId, r.agentId, `its ${role} worker judged worker \`${r.sessionId ?? r.id}\` of this task`);
    }
    add(w.reviewsIssueId, null, `its ${role} worker judged this task's work`);
  }
  // The parent only for a dedicated verdict task (its workers judged another task's work). A task that merely reviewed its own
  // work is an ordinary task; Paperclip already wakes its parent when all children are done.
  if (targets.size) add(verdict.parentId, null, 'it is a child of this task');
  const roles = [...new Set(judging.map((w) => ROLE[w.purpose!] ?? w.purpose!))].join('/');

  for (const [issueId, t] of targets) {
    const postedKey = `${verdict.id}:${issueId}:${key}`;
    let posted = postedBy.get(svc);
    if (!posted) { posted = new Map(); postedBy.set(svc, posted); }
    try {
      const found = await readTarget(svc, issueId, companyId, t.hint);
      if (!found) { log.info('verdict hand-off skipped: waiting task not visible', { verdictTask: verdict.identifier, issueId }); continue; }
      const { issue, acting } = found;
      if (CLOSED.has(issue.status) || !issue.assigneeAgentId) continue;
      if (verdict.assigneeAgentId && issue.assigneeAgentId === verdict.assigneeAgentId) continue;
      const title = verdict.title ? ` "${verdict.title}"` : '';
      if (!posted.has(postedKey)) {
      await issues.comment(issue.id, [
        `**Verdict task done** (automated Orca bridge, ${new Date(svc.d.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
        `- ${link(verdict.identifier)}${title} was marked done; ${t.why} (${roles} verdict task).`,
        `Read its final comment for the verdict and continue the hand-off on this task. Plugin comments wake no one, so this task's assignee is woken explicitly.`,
      ].join('\n'), companyId, acting);
      posted.set(postedKey, 0);
      }
      const r = await issues.wake(issue.id, companyId, { reason: 'orca_verdict_task_done', idempotencyKey: `orca-handoff:${verdict.id}:${issue.id}:${key}`, ...acting });
      posted.delete(postedKey);
      woken.push(issue.identifier);
      log.info('verdict hand-off: waiting task woken', { verdictTask: verdict.identifier, task: issue.identifier, wakeQueued: r.queued });
    } catch (x) {
      if (FINAL_REFUSAL.test(err(x))) {
        posted.delete(postedKey);
        log.info('verdict hand-off: wake refused, not retried', { verdictTask: verdict.identifier, issueId, reason: err(x) });
        continue;
      }
      const tries = posted.get(postedKey);
      if (tries !== undefined && tries + 1 >= MAX_WAKE_ATTEMPTS) {
        posted.delete(postedKey);
        log.warn('verdict hand-off: wake given up after the comment was posted', { verdictTask: verdict.identifier, issueId, error: err(x) });
        continue;
      }
      if (tries !== undefined) posted.set(postedKey, tries + 1);
      failed = true;
      log.warn('verdict hand-off failed for a waiting task', { verdictTask: verdict.identifier, issueId, error: err(x) });
    }
  }
  return { woken, failed };
}

/** Reads the waiting task: acting for its assignee (needed for private tasks), else for the hint agent, else plainly. */
async function readTarget(svc: OrcaService, issueId: string, companyId: string, hint: string | null): Promise<{ issue: IssueInfo; acting?: ActingAgent } | null> {
  const plain = await svc.d.issues.get(issueId, companyId).catch(() => null);
  if (plain?.assigneeAgentId) {
    // Act for the assignee so the comment and wake reach it the same way the finish comment does.
    try {
      const acting = { actingAgentId: plain.assigneeAgentId };
      const mine = await svc.d.issues.get(issueId, companyId, acting);
      if (mine) return { issue: mine, acting };
    } catch { /* not allowed to act for it: fall back to the plain read */ }
    return { issue: plain };
  }
  if (plain) return { issue: plain };
  if (!hint) return null;
  return svc.rowIssue({ issueId, companyId, agentId: hint });
}
