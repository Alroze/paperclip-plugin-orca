// Verdict hand-off (0.9.0). A review, QA or security verdict often lives on its own task (ALR-1111 "QA verdict for PR 994")
// next to the task that waits for it (ALR-896), not as its child or blocker, because of Paperclip's nesting limit. Paperclip
// wakes a task's assignee when all its blockers or children are done, and agent @-mentions no longer wake anyone, so when the
// QA engineer marks the verdict task done nobody tells the waiting assignee.
//
// When a task is marked done and the plugin ran a judging worker (purpose review, qa or security) on it, the plugin wakes the
// assignee of each task that worker judged, using only links the plugin itself recorded at launch (no text matching):
//   - the task of the worker named in `reviews` (worker.reviews_worker_id), and
//   - the task named in `reviews`, or the judged task (worker.reviews_issue_id, from 0.9.0),
// plus the verdict task's parent (a parent relation, as Paperclip records it). It comments on the waiting task (who closed which
// verdict task) and wakes its assignee with a per-transition idempotency key. A waiting task that is closed, unassigned, or
// assigned to the agent that closed the verdict task is skipped. A run already active on the task absorbs the wake (Paperclip
// coalesces it).
import type { OrcaService, IssueInfo, ActingAgent } from './service.ts';

export const JUDGING = new Set(['review', 'qa', 'security']);
const CLOSED = new Set(['done', 'cancelled']);
const ROLE: Record<string, string> = { review: 'review', qa: 'QA', security: 'security' };
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 200);

/** What the plugin needs from an `issue.updated` event. */
export interface IssueEvent {
  companyId: string;
  issueId: string;
  /** Status before and after this update; null when the update did not change the status. */
  from: string | null;
  to: string | null;
  actorType: string;
  actorId: string;
  /** Distinguishes this transition from a later one (status version, else the event id). */
  key: string;
}

/** Reads an SDK PluginEvent into an IssueEvent, or null when it is not an issue status change. */
export function issueEventOf(e: { eventType: string; eventId: string; companyId: string; entityId?: string | null; entityType?: string | null; actorType?: string | null; actorId?: string | null; payload: unknown }): IssueEvent | null {
  if (e.eventType !== 'issue.updated' || (e.entityType && e.entityType !== 'issue') || !e.entityId) return null;
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const changes = (p.changes ?? {}) as Record<string, { from?: unknown; to?: unknown } | undefined>;
  const st = changes.status;
  if (!st || typeof st.to !== 'string') return null;
  const version = changes.statusVersion?.to;
  return {
    companyId: e.companyId, issueId: e.entityId, from: typeof st.from === 'string' ? st.from : null, to: st.to,
    actorType: e.actorType ?? 'system', actorId: e.actorId ?? '', key: version !== undefined && version !== null ? `v${String(version)}` : e.eventId,
  };
}

const link = (identifier: string) => `[${identifier}](/${identifier.split('-')[0]}/issues/${identifier})`;

/** Keys already handled by this service, so a redelivered event does not comment twice. */
const handledBy = new WeakMap<OrcaService, Set<string>>();

export async function handoffOnDone(svc: OrcaService, e: IssueEvent): Promise<{ woken: string[] }> {
  const woken: string[] = [];
  if (e.to !== 'done' || e.from === 'done') return { woken };
  let handled = handledBy.get(svc);
  if (!handled) { handled = new Set(); handledBy.set(svc, handled); }
  const { store, issues, log } = svc.d;
  const own = await store.listWorkers(e.companyId, { issueId: e.issueId });
  const judging = own.filter((w) => w.source === 'launched' && w.purpose !== null && JUDGING.has(w.purpose));
  if (!judging.length) return { woken };

  // Waiting tasks, each with the agent that launched the judged work (to read a private task acting for it) and why it is linked.
  const targets = new Map<string, { hint: string | null; why: string }>();
  const add = (issueId: string | null | undefined, hint: string | null, why: string) => {
    if (!issueId || issueId === e.issueId || targets.has(issueId)) return;
    targets.set(issueId, { hint, why });
  };
  const all = judging.some((w) => w.reviewsWorkerId) ? await store.listWorkers(e.companyId) : [];
  for (const w of judging) {
    const role = ROLE[w.purpose!] ?? w.purpose!;
    if (w.reviewsWorkerId) {
      const r = all.find((x) => x.id === w.reviewsWorkerId);
      if (r) add(r.issueId, r.agentId, `its ${role} worker judged worker \`${r.sessionId ?? r.id}\` of this task`);
    }
    add(w.reviewsIssueId, null, `its ${role} worker judged this task's work`);
  }
  const verdict = await svc.rowIssue({ issueId: e.issueId, companyId: e.companyId, agentId: judging[0]!.agentId }).catch(() => null);
  if (verdict?.issue.parentId) add(verdict.issue.parentId, null, 'it is a child of this task');
  const label = verdict?.issue.identifier ?? judging[0]!.issueIdentifier;
  const roles = [...new Set(judging.map((w) => ROLE[w.purpose!] ?? w.purpose!))].join('/');

  for (const [issueId, t] of targets) {
    const key = `orca-handoff:${e.issueId}:${issueId}:${e.key}`;
    if (handled.has(key)) continue;
    try {
      const found = await readTarget(svc, issueId, e.companyId, t.hint);
      if (!found) { log.info('verdict hand-off skipped: waiting task not visible', { verdictTask: label, issueId }); continue; }
      const { issue, acting } = found;
      if (CLOSED.has(issue.status) || !issue.assigneeAgentId) continue;
      if (e.actorType === 'agent' && issue.assigneeAgentId === e.actorId) continue;
      handled.add(key);
      if (handled.size > 5000) handled.clear();
      const title = verdict?.issue.title ? ` "${verdict.issue.title}"` : '';
      await issues.comment(issue.id, [
        `**Verdict task done** (automated Orca bridge, ${new Date(svc.d.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
        `- ${link(label)}${title} was marked done${e.actorType === 'agent' ? ' by its assignee' : ''}; ${t.why} (${roles} verdict task).`,
        `Read its final comment for the verdict and continue the hand-off on this task. Plugin comments wake no one, so this task's assignee is woken explicitly.`,
      ].join('\n'), e.companyId, acting);
      const r = await issues.wake(issue.id, e.companyId, { reason: 'orca_verdict_task_done', idempotencyKey: key, ...acting });
      woken.push(issue.identifier);
      log.info('verdict hand-off: waiting task woken', { verdictTask: label, task: issue.identifier, wakeQueued: r.queued });
    } catch (x) {
      handled.delete(key);
      log.warn('verdict hand-off failed for a waiting task', { verdictTask: label, issueId, error: err(x) });
    }
  }
  return { woken };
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

