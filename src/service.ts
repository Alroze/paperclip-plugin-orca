// The three tools and the poll job. All Paperclip, Orca and clock access comes in through Deps so tests can fake it.
import { evaluate, type Decision, type Outcome } from './detect.ts';
import { realFiles, type ChecksRun, type LoopFiles } from './loop.ts';
import { JUDGING, reportBlock, reportPath } from './report.ts';
import type { Settings } from './config.ts';
import type { OrcaCli } from './cli.ts';
import type { Git } from './git.ts';
import type { WorkerRow } from './store.ts';
import { REQUIRED_SIGNED, verifyRow, allPass, attestationLine, checkAttestation, newKey, reportHash, signPayload, type AttestationPayload, type SigningKey } from './attest.ts';
import { afterWake, armRewake, decideRewake, type Rewake, type SeenComment } from './rewake.ts';
import { isActingAgentGone } from './acting.ts';
import { Ops } from './ops.ts';
import { UUID, inWorktree, type OrcaAgent } from './orca.ts';
import type { Store, WatchRow } from './store.ts';
import { wakeWaiters } from './waitlist.ts';
import { RELAUNCH_TEXT, failureHead, type Failure } from './result.ts';
import { pollHandoffs } from './handoff.ts';
import { CapacityTools, type AgentsPort } from './capacity-tools.ts';

export interface IssueInfo { id: string; identifier: string; status: string; assigneeAgentId: string | null; parentId?: string | null; title?: string | null; projectId?: string | null; /** Epoch ms the task was marked done, when known. */ completedAt?: number | null; /** Epoch ms of the last change, when known (cancelled tasks have no completedAt). */ updatedAt?: number | null; /** Paperclip priority (critical, high, medium, low), when known. */ priority?: string | null }
/**
 * The agent a background call acts for (the one that registered the watch or worker). Paperclip then lets the call
 * reach the tasks that agent can see, private ones included. Inside an agent's tool call the host always uses the
 * calling agent, so the worker only sends this from background work.
 */
export interface ActingAgent { actingAgentId?: string }
export interface IssuesPort {
  get(issueIdOrIdentifier: string, companyId: string, opts?: ActingAgent): Promise<IssueInfo | null>;
  comment(issueId: string, body: string, companyId: string, opts?: ActingAgent): Promise<void>;
  wake(issueId: string, companyId: string, opts: { reason: string; idempotencyKey: string } & ActingAgent): Promise<{ queued: boolean }>;
  /** 0.23.1: the task's comments (author agent and time), for the re-wake check. Absent: no re-wake. */
  comments?(issueId: string, companyId: string): Promise<SeenComment[]>;
}
export interface Deps {
  store: Store;
  issues: IssuesPort;
  /** Settings saved for a company (background work must name it). */
  settings(companyId?: string): Promise<Settings>;
  /** The saved settings without the CEO capacity overlay (used to re-read before a capacity write). Absent in tests: settings() is used. */
  baseSettings?(companyId?: string): Promise<Settings>;
  /** Paperclip agents, for the capacity tools. Absent: those reads report unavailable. */
  agents?: AgentsPort;
  /** Builds the Orca CLI from the current settings (path, HOME). */
  cli(s: Settings): OrcaCli;
  git(s: Settings): Git;
  /** Check loop (0.19.0): runs a check command in a worktree, and reads plan files. Absent: the real ones. */
  checks?: ChecksRun;
  files?: LoopFiles;
  now(): number;
  sleep(ms: number): Promise<void>;
  uuid(): string;
  log: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void; error(m: string, meta?: Record<string, unknown>): void };
}
export interface RunCtx { agentId: string; runId: string; companyId: string }
export interface ToolOut { content?: string; data?: unknown; error?: string }

const CLOSED = new Set(['done', 'cancelled']);
const fail = (error: string): ToolOut => ({ error });
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const excerpt = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
/** The worker's whole final message, kept in the comment because Orca may drop the transcript soon after the session ends. */
export const FULL_RESULT_MAX = 12_000;
export function fullResult(s?: string | null): string | null {
  const t = (s ?? '').trim();
  if (t.length <= 400) return null;
  const body = t.length > FULL_RESULT_MAX ? `${t.slice(0, FULL_RESULT_MAX)}\n[… ${t.length - FULL_RESULT_MAX} more characters cut]` : t;
  return body.split('\n').map((l) => `> ${l}`).join('\n');
}

export function age(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

export class OrcaService {
  readonly d: Deps;
  /** Consecutive Orca CLI failures in the poller. */
  cliFailures = 0;
  lastCliError: string | null = null;
  /** Settings used by the latest poll; health reads these so it needs no company context. */
  lastSettings: Settings | null = null;
  private polling = false;
  readonly ops: Ops;
  readonly capacity: CapacityTools;
  constructor(d: Deps) { this.d = d; this.ops = new Ops(this); this.capacity = new CapacityTools(this, d.agents ?? null); }

  /** Registers (or refreshes) a watch for the task and keeps the worker row for it. */
  async registerWatch(issue: IssueInfo, run: RunCtx, kind: 'session' | 'worktree', target: string, verify: string): Promise<{ id: string; refreshed: boolean }> {
    const r = await this.d.store.upsert(
      { companyId: run.companyId, issueId: issue.id, issueIdentifier: issue.identifier, agentId: run.agentId, runId: run.runId || null, kind, target, verify },
      this.d.uuid(), this.d.now());
    return r;
  }

  // ---- tools -------------------------------------------------------------------------------------------------------

  async add(params: unknown, run: RunCtx): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    const task = str(p.task), session = str(p.session), worktree = str(p.worktree), verify = str(p.verify);
    if (!task) return fail('task is required (identifier like ALR-123 or an issue UUID).');
    if (!verify) return fail('verify is required: say what to check when the worker finishes.');
    if (!!session === !!worktree) return fail('Give exactly one of session (Orca session id) or worktree (path or name).');
    if (session && !UUID.test(session)) return fail('session must be an Orca session id (UUID). Use worktree for a path or name.');

    const issue = await this.issue(task, run.companyId);
    if (!issue) return fail(`Task ${task} was not found, or it is not visible to you.`);
    if (issue.assigneeAgentId !== run.agentId) return fail(`Only the current assignee of ${issue.identifier} may register a watch on it.`);
    if (CLOSED.has(issue.status)) return fail(`${issue.identifier} is ${issue.status}; there is nothing to wake.`);

    const kind = session ? 'session' : 'worktree';
    const target = session || worktree;
    const { id, refreshed } = await this.registerWatch(issue, run, kind, target, verify);
    await this.ops.trackWatched(issue, run, kind, target, id);

    let found: boolean | null = null;
    try {
      const agents = await this.d.cli(await this.d.settings(run.companyId)).list();
      found = agents.some((a) => (kind === 'session' ? a.orcaSessionId === target : inWorktree(a, target)));
    } catch (e) {
      this.d.log.warn('orca agent list failed while registering a watch', { error: String(e instanceof Error ? e.message : e).slice(0, 200) });
    }
    const note = found === true ? '' : found === false
      ? ` Warning: no Orca ${kind} matching "${target}" is listed right now; the watch is kept, and a ${kind} that stays missing is reported as closed. Check the ${kind}.`
      : ' The Orca CLI could not be queried just now, so the target was not checked.';
    return {
      content: `${refreshed ? 'Refreshed' : 'Registered'} watch ${id}: ${issue.identifier} will be woken when the Orca ${kind} ${target} stops working.${note} Set your 4-hour backstop monitor now and end this run.`,
      data: { watchId: id, task: issue.identifier, kind, target, targetFound: found },
    };
  }

  async list(params: unknown, run: RunCtx): Promise<ToolOut> {
    const task = str((params as Record<string, unknown> | undefined)?.task);
    let issueId: string | undefined;
    if (task) {
      const issue = await this.issue(task, run.companyId);
      if (!issue) return fail(`Task ${task} was not found, or it is not visible to you.`);
      issueId = issue.id;
    }
    const rows = await this.d.store.listActive(run.companyId, issueId);
    const now = this.d.now();
    const watches = rows.map((w) => ({
      watchId: w.id, task: w.issueIdentifier, kind: w.kind, target: w.target, registeredByAgentId: w.agentId, age: age(now - w.createdAt),
      lastState: w.lastState ?? 'not checked yet', verify: w.verify,
    }));
    const content = watches.length
      ? watches.map((w) => `${w.watchId}  ${w.task}  ${w.kind} ${w.target}  age ${w.age}  last state: ${w.lastState}`).join('\n')
      : 'No active Orca watches.';
    return { content, data: { watches } };
  }

  async remove(params: unknown, run: RunCtx): Promise<ToolOut> {
    const id = str((params as Record<string, unknown> | undefined)?.watchId);
    if (!id) return fail('watchId is required.');
    if (!UUID.test(id)) return fail('watchId must be a watch id from orca_watch_list.');
    const w = await this.d.store.get(run.companyId, id);
    if (!w || w.status !== 'active') return fail(`No active watch ${id} in your company.`);
    if (w.agentId !== run.agentId) {
      const issue = await this.issue(w.issueId, run.companyId);
      if (!issue || issue.assigneeAgentId !== run.agentId) return fail(`Only the agent that registered watch ${id} or the current assignee of ${w.issueIdentifier} may remove it.`);
    }
    const removed = await this.d.store.close(w.id, 'removed', 'removed', this.d.now());
    return { content: removed ? `Removed watch ${id} (${w.issueIdentifier}, ${w.kind} ${w.target}).` : `Watch ${id} had already finished.` };
  }

  async issue(ref: string, companyId: string): Promise<IssueInfo | null> {
    try { return await this.d.issues.get(ref, companyId); } catch { return null; }
  }

  /**
   * The task of a tracked row, read from background work. Paperclip lets a background call act only for the task's
   * current assignee, so it acts for the agent that registered the row. After a reassignment (or if that agent is gone)
   * the task is read without acting: an open task is still visible and is then commented on and woken as before; a
   * private one is not, and null is returned so the caller skips it. Other lookup errors are thrown (retried next tick).
   */
  async rowIssue(w: { issueId: string; companyId: string; agentId: string }): Promise<{ issue: IssueInfo; acting?: ActingAgent } | null> {
    const acting = { actingAgentId: w.agentId };
    try {
      const issue = await this.d.issues.get(w.issueId, w.companyId, acting);
      if (issue) return { issue, acting };
    } catch (e) {
      if (!isActingAgentGone(e)) throw e;
    }
    const issue = await this.d.issues.get(w.issueId, w.companyId);
    return issue ? { issue } : null;
  }

  // ---- poller ------------------------------------------------------------------------------------------------------

  /** One tick: a single `orca agent list`, then each active watch. Returns a small summary for logs and tests. */
  async poll(): Promise<{ checked: number; hits: number; cliOk: boolean }> {
    if (this.polling) return { checked: 0, hits: 0, cliOk: true };
    this.polling = true;
    try {
      // Verdict hand-off (handoff.ts): needs no Orca CLI, so it runs even when nothing else is tracked.
      try { await this.ops.resumeLoops(); }
      catch (e) { this.d.log.warn('check loop resume failed; retried next tick', { error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
      try { await pollHandoffs(this); }
      catch (e) { this.d.log.warn('verdict hand-off check failed; retried next tick', { error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
      try { await this.checkRewakes(); }
      catch (e) { this.d.log.warn('re-wake check failed; retried next tick', { error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
      const watches = await this.d.store.listActive();
      const workers = await this.d.store.listWorkers(undefined, { open: true });
      const trees = await this.d.store.listWorktrees(undefined, { open: true });
      const waiters = await this.d.store.listWaiters(undefined, { open: true });
      const first = watches[0]?.companyId ?? workers[0]?.companyId ?? trees[0]?.companyId ?? waiters[0]?.companyId ?? (await this.d.store.listWorkers(undefined))[0]?.companyId;
      const s = await this.d.settings(first);
      // With nothing tracked, nobody waiting for a lane and the untracked sweep off there is nothing to do.
      if (!watches.length && !workers.length && !trees.length && !waiters.length && !s.autoCloseUntrackedSessions) return { checked: 0, hits: 0, cliOk: true };
      this.lastSettings = s;
      let agents: OrcaAgent[] | null = null;
      try {
        agents = await this.d.cli(s).list();
        if (this.cliFailures > 0) this.d.log.info('orca agent list works again', { afterFailures: this.cliFailures });
        this.cliFailures = 0; this.lastCliError = null;
      } catch (e) {
        this.cliFailures++;
        this.lastCliError = String(e instanceof Error ? e.message : e).slice(0, 300);
        this.d.log.warn('orca agent list failed; watches are kept and retried next tick', { consecutive: this.cliFailures, error: this.lastCliError });
        if (this.cliFailures === s.cliFailureAlertAfter) this.d.log.error('orca agent list keeps failing; Orca watches cannot fire', { consecutive: this.cliFailures, error: this.lastCliError });
      }
      let hits = 0;
      const now = this.d.now();
      for (const w of watches) {
        try {
          const decision = evaluate({ kind: w.kind, target: w.target, createdAtMs: w.createdAt, missCount: w.missCount, notWorkingCount: w.notWorkingCount }, agents, now, s);
          if (!decision) continue;
          if (decision.kind === 'keep') { await this.d.store.progress(w.id, decision.progress, now); continue; }
          if (await this.finish(w, decision, s)) hits++;
        } catch (e) {
          this.d.log.warn('watch check failed; retried next tick', { watchId: w.id, task: w.issueIdentifier, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
        }
      }
      // Cleanup runs even with no active watch: a fired watch leaves a session to close and a worktree to remove.
      if (agents) {
        try { await this.ops.cleanup(agents, s); }
        catch (e) { this.d.log.warn('cleanup failed; retried next tick', { error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
        // After cleanup, so lanes it freed count. Needs the agent list: lane use is unknown without it.
        if (waiters.length) {
          try { await wakeWaiters(this, agents); }
          catch (e) { this.d.log.warn('lane waitlist failed; retried next tick', { error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
        }
      }
      return { checked: watches.length, hits, cliOk: agents !== null };
    } finally { this.polling = false; }
  }

  health(s: Pick<Settings, 'cliFailureAlertAfter'>): { status: 'ok' | 'error'; message?: string; details: Record<string, unknown> } {
    const bad = this.cliFailures >= s.cliFailureAlertAfter;
    return { status: bad ? 'error' : 'ok', ...(bad ? { message: `orca agent list failed ${this.cliFailures} times in a row: ${this.lastCliError}` } : {}), details: { cliFailures: this.cliFailures } };
  }

  private async finish(w: WatchRow, decision: Extract<Decision, { kind: 'hit' }>, s?: Settings): Promise<boolean> {
    const { store, issues } = this.d;
    const now = this.d.now();
    // A transient lookup error throws here and the watch is retried next tick.
    const target = await this.rowIssue(w);
    const issue = target?.issue ?? null;
    // A finished worker with nothing readable, or whose terminal ends with a provider error, failed: it is not a result.
    // Report files (0.22.2) of the judging workers on this watch; a report is a result even when the final message is empty.
    const reports = decision.outcome === 'closed' || decision.outcome === 'expired' ? [] : await this.reports(w, decision, s);
    const checked = decision.outcome === 'finished' && s && issue && !CLOSED.has(issue.status) ? await this.ops.checkResult(decision.rows, s) : null;
    const failure = checked && !(checked.reason !== 'provider_error' && reports.length) ? checked : null;
    if (failure) return this.fail(w, decision, failure, s!, target!);
    if (!issue || CLOSED.has(issue.status)) {
      if (await store.close(w.id, 'finished', issue ? `issue_${issue.status}` : 'issue_not_visible', now, decision.progress.lastState)) {
        if (issue) this.d.log.info('watch closed quietly', { watchId: w.id, task: w.issueIdentifier, reason: issue.status });
        else this.d.log.warn('watch closed without comment or wake-up: the task is gone, or it was reassigned and is private (not visible to the plugin)', { watchId: w.id, task: w.issueIdentifier, registeredBy: w.agentId });
        // The result is no longer needed; let the session close after the usual delay.
        await this.ops.onWatchEnded(w.id, decision.outcome === 'closed' || decision.outcome === 'expired' ? decision.outcome : 'finished');
      }
      return false;
    }
    // Claim first so two overlapping ticks cannot both comment; give the claim back if the comment fails.
    const status = decision.outcome === 'expired' ? 'expired' : 'finished';
    if (!(await store.close(w.id, status, decision.outcome, now, decision.progress.lastState))) return false;
    try {
      await issues.comment(issue.id, this.body(w, decision, now, reports), w.companyId, target!.acting);
    } catch (e) {
      await store.reopen(w.id);
      throw e;
    }
    await this.ops.onWatchEnded(w.id, decision.outcome);
    await this.announceAllPass();
    // Auto-review (0.14.0): a finished implementation that asked for it gets its review launched now. The assignee is woken
    // when that review finishes, not now, which saves a run that would only launch it. If the review cannot start, say why and wake.
    if (decision.outcome === 'finished') {
      // Check loop (0.19.0): the loop decides what comes next (next round, review, or waking the assignee).
      try { if (await this.ops.loopAfterFinish(w.id, w.companyId)) { this.d.log.info('watch fired: check loop continues', { watchId: w.id, task: w.issueIdentifier }); return true; } }
      catch (e) { this.d.log.warn('check loop could not start; falling back to the normal hand-off', { watchId: w.id, error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
      let chained: { launched: boolean; text: string } | null = null;
      try { chained = await this.ops.chainReview(w.id, w.companyId); }
      catch (e) { chained = { launched: false, text: String(e instanceof Error ? e.message : e).slice(0, 300) }; }
      if (chained?.launched) { this.d.log.info('watch fired: review chained', { watchId: w.id, task: w.issueIdentifier }); return true; }
      if (chained) {
        try { await issues.comment(issue.id, `**Auto-review did not start** (automated Orca bridge): ${chained.text}\nLaunch the review yourself with \`orca_worker_launch\` (purpose review).`, w.companyId, target!.acting); }
        catch (e) { this.d.log.warn('auto-review refusal comment failed', { watchId: w.id, error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
      }
    }
    // Plugin-authored comments never wake anyone, so wake the assignee explicitly. The key makes a retry harmless.
    try {
      const r = await issues.wake(issue.id, w.companyId, { reason: 'orca_worker_finished', idempotencyKey: `orca-watch:${w.id}:${decision.outcome}`, ...target!.acting });
      this.d.log.info('watch fired', { watchId: w.id, task: w.issueIdentifier, outcome: decision.outcome, wakeQueued: r.queued });
      this.arm(w, issue, 'orca_worker_finished', now, target!.acting);
    } catch (e) {
      this.d.log.warn('comment posted but the wake-up failed', { watchId: w.id, task: w.issueIdentifier, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
    }
    return true;
  }

  /** 0.23.1: pending re-wakes by watch id. In memory: after a plugin restart the monitor backstop still applies. */
  private rewakes = new Map<string, Rewake>();

  private arm(w: WatchRow, issue: IssueInfo, reason: string, now: number, acting?: ActingAgent): void {
    if (!this.d.issues.comments) return;
    this.rewakes.set(w.id, armRewake({ key: w.id, issueId: issue.id, companyId: w.companyId, actingAgentId: acting?.actingAgentId, assigneeAgentId: issue.assigneeAgentId ?? null, status: issue.status, since: now, reason }));
  }

  /** Wakes the assignee again while it has not acted on a result (its first wake may have been merged into a run that ended). */
  private async checkRewakes(): Promise<void> {
    const { issues, store } = this.d;
    if (!issues.comments || this.rewakes.size === 0) return;
    const now = this.d.now();
    for (const [id, r] of [...this.rewakes]) {
      if (now < r.nextAt) continue;
      try {
        const acting = r.actingAgentId ? { actingAgentId: r.actingAgentId } : {};
        const issue = await issues.get(r.issueId, r.companyId, acting);
        const launchedSince = (await store.listWorkers(r.companyId, { issueId: r.issueId })).some((x) => x.launchedAt > r.since);
        const comments = issue ? await issues.comments(r.issueId, r.companyId).catch(() => null) : null;
        const d = decideRewake(r, now, issue ? { status: issue.status, assigneeAgentId: issue.assigneeAgentId ?? null } : null, comments, launchedSince);
        if (d.kind === 'wait') continue;
        if (d.kind === 'done') { this.rewakes.delete(id); continue; }
        const res = await issues.wake(r.issueId, r.companyId, { reason: 'orca_result_not_collected', idempotencyKey: d.idempotencyKey, ...acting });
        this.d.log.info('result not collected yet: woke the assignee again', { watchId: id, attempt: r.attempt + 1, after: r.reason, wakeQueued: res.queued });
        if (d.last) this.rewakes.delete(id); else this.rewakes.set(id, afterWake(r, now));
      } catch (e) {
        this.d.log.warn('re-wake failed; retried next tick', { watchId: id, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
      }
    }
  }

  /** Closes the watch as failed, tells the assignee, closes the worker (freeing its lane) and wakes the assignee. */
  private async fail(w: WatchRow, decision: Extract<Decision, { kind: 'hit' }>, f: Failure, s: Settings, target: { issue: IssueInfo; acting?: ActingAgent }): Promise<boolean> {
    const { store, issues } = this.d;
    const now = this.d.now();
    if (!(await store.close(w.id, 'finished', f.reason, now, decision.progress.lastState))) return false;
    try {
      await issues.comment(target.issue.id, this.failBody(w, decision, f, now), w.companyId, target.acting);
    } catch (e) {
      await store.reopen(w.id);
      throw e;
    }
    try { await this.ops.failWorkers(w.id, f.reason, decision.rows, s); }
    catch (e) { this.d.log.warn('closing the failed worker failed; cleanup retries it', { watchId: w.id, task: w.issueIdentifier, error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
    try {
      const r = await issues.wake(target.issue.id, w.companyId, { reason: 'orca_worker_no_result', idempotencyKey: `orca-watch:${w.id}:${f.reason}`, ...target.acting });
      this.d.log.info('watch fired: worker produced no result', { watchId: w.id, task: w.issueIdentifier, reason: f.reason, wakeQueued: r.queued });
      this.arm(w, target.issue, 'orca_worker_no_result', now, target.acting);
    } catch (e) {
      this.d.log.warn('comment posted but the wake-up failed', { watchId: w.id, task: w.issueIdentifier, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
    }
    return true;
  }

  private failBody(w: WatchRow, d: Extract<Decision, { kind: 'hit' }>, f: Failure, now: number): string {
    const lines = d.rows.map((a) => `- \`${a.agent ?? '?'}\` session \`${a.orcaSessionId}\` in \`${a.workspace ?? '?'}\`: **${a.state}**, but the ${failureHead(f)}.`);
    return [
      `**Orca worker produced no result** (automated Orca bridge, ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
      ...lines,
      f.reason === 'provider_error' ? `- The worker's terminal ends with: "${excerpt(f.detail)}"` : `- ${f.detail}`,
      w.kind === 'worktree' ? `- Worktree watched: \`${w.target}\`` : null,
      `- Was to verify: ${w.verify}`,
      RELAUNCH_TEXT,
    ].filter(Boolean).join('\n');
  }

  /** Report blocks of this watch's open review, QA and security workers whose report file exists and is not empty. */
  /** orca_review_lookup (0.24.0): the signed reviews of a task, for one commit or all. The plugin's records are the only ones that count. */
  async reviewLookup(params: unknown, run: RunCtx): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    const task = str(p.task); const sha = str(p.sha).toLowerCase();
    if (!task) return fail('task is required (identifier such as ALR-123, or id).');
    if (sha && !/^[0-9a-f]{40}$/.test(sha)) return fail('sha must be the full 40-character commit hash.');
    const issue = await this.d.issues.get(task, run.companyId);
    if (!issue) return fail(`Task ${task} not found or not visible.`);
    const k = await this.key();
    const rows = await this.d.store.listAttestations(run.companyId, { issueId: issue.id, ...(sha ? { sha } : {}) });
    const list = rows.map((r) => { const pl = JSON.parse(r.payload) as AttestationPayload; return { purpose: r.purpose, verdict: r.verdict, sha: r.sha, base: r.base, workerId: r.workerId, model: pl.model, provider: pl.provider, at: pl.at, keyId: r.keyId, signatureValid: r.keyId === k.keyId && verifyRow(r, k.publicPem) }; });
    const valid = list.filter((x) => x.signatureValid);
    const bySha = new Map<string, typeof valid>();
    for (const x of valid) bySha.set(x.sha, [...(bySha.get(x.sha) ?? []), x]);
    const lines = [...bySha].map(([c, xs]) => {
      const latest = REQUIRED_SIGNED.map((role) => { const y = xs.filter((x) => x.purpose === role).sort((a, b) => b.at.localeCompare(a.at))[0]; return `${role} ${y ? y.verdict : 'missing'}`; });
      const all = allPass(xs.map((x) => ({ purpose: x.purpose, verdict: x.verdict, createdAt: Date.parse(x.at) })));
      return `- \`${c}\`: ${latest.join(', ')}${all ? ' (all three signed PASS)' : ''}`;
    });
    const bad = list.length - valid.length;
    const content = [
      `Signed reviews for ${issue.identifier}${sha ? ` at \`${sha}\`` : ''}: ${valid.length} valid record${valid.length === 1 ? '' : 's'}${bad ? `, ${bad} with an invalid signature (ignore them)` : ''}.`,
      ...lines,
      valid.length ? 'Only these records count, and only for the exact commit. Any new commit needs new signed reviews.' : 'No signed review: this commit has not been reviewed in a way agents can rely on.',
    ].join('\n');
    return { content, data: { task: issue.identifier, sha: sha || null, keyId: k.keyId, publicKey: k.publicPem, records: list } };
  }

  private signing: SigningKey | null = null;
  private async key(): Promise<SigningKey> { return (this.signing ??= await this.d.store.signingKey(newKey(), this.d.now())); }
  /** Tasks and commits that got a new signed record in this tick, checked for "all three signed PASS" after the comment is posted. */
  private freshSigned = new Map<string, { companyId: string; issueId: string; sha: string; agentId: string }>();

  /** Signs a judging worker's report when its commit matched at launch, at finish and in the report (0.24.0). Returns the line to post. */
  private async attest(x: WorkerRow, text: string, head: { sha: string; clean: boolean } | null): Promise<string> {
    const { store } = this.d;
    const chk = checkAttestation(await store.getReviewLaunch(x.id), head, text);
    if (!chk.ok) return `**Not signed:** ${chk.reason}. This review is not a signed record, so agents can't rely on it; relaunch it on a clean, committed worktree.`;
    const issueId = x.reviewsIssueId ?? x.issueId;
    const existing = (await store.listAttestations(x.companyId, { issueId, sha: chk.sha })).find((r) => r.workerId === x.id);
    const k = await this.key();
    if (existing) return attestationLine(JSON.parse(existing.payload) as AttestationPayload, existing.keyId, existing.signature);
    let task = x.issueIdentifier;
    if (x.reviewsIssueId) { try { task = (await this.d.issues.get(x.reviewsIssueId, x.companyId, { actingAgentId: x.agentId }))?.identifier ?? task; } catch { /* keep */ } }
    const now = this.d.now();
    const p: AttestationPayload = { v: 1, company: x.companyId, issueId, task, workerId: x.id, purpose: x.purpose!, verdict: chk.verdict, sha: chk.sha, base: chk.base,
      agentKind: x.agentKind, model: x.model, provider: x.provider, report: reportHash(text), at: new Date(now).toISOString() };
    const signature = signPayload(p, k);
    await store.insertAttestation({ id: this.d.uuid(), companyId: x.companyId, issueId, issueIdentifier: task, workerId: x.id, purpose: p.purpose, verdict: p.verdict, sha: p.sha, base: p.base,
      payload: JSON.stringify(p, Object.keys(p).sort()), signature, keyId: k.keyId, createdAt: now });
    this.freshSigned.set(`${issueId}|${p.sha}`, { companyId: x.companyId, issueId, sha: p.sha, agentId: x.agentId });
    return attestationLine(p, k.keyId, signature);
  }

  /** After a comment: a commit that now has a signed PASS from review, QA and security gets one note and a wake for the task's assignee. */
  private async announceAllPass(): Promise<void> {
    const { store, issues } = this.d;
    for (const [k, v] of [...this.freshSigned]) {
      this.freshSigned.delete(k);
      try {
        const rows = await store.listAttestations(v.companyId, { issueId: v.issueId, sha: v.sha });
        if (!allPass(rows)) continue;
        const issue = await issues.get(v.issueId, v.companyId, { actingAgentId: v.agentId });
        if (!issue) continue;
        const acting = issue.assigneeAgentId ? { actingAgentId: issue.assigneeAgentId } : {};
        await issues.comment(issue.id, `**All three reviews signed PASS** (automated Orca bridge) for commit \`${v.sha}\`: review, QA and security. Push exactly this commit and continue the flow. A new commit needs new signed reviews; check with \`orca_review_lookup\`.`, v.companyId, acting);
        await issues.wake(issue.id, v.companyId, { reason: 'orca_signed_pass_all', idempotencyKey: `orca-signed:${v.issueId}:${v.sha}`, ...acting });
      } catch (e) { this.d.log.warn('all-pass note failed', { task: v.issueId, error: String(e instanceof Error ? e.message : e).slice(0, 200) }); }
    }
  }

  private async reports(w: WatchRow, d: Extract<Decision, { kind: 'hit' }>, s?: Settings): Promise<string[]> {
    try {
      const files = this.d.files ?? realFiles;
      const mine = (await this.d.store.listWorkers(w.companyId, { issueId: w.issueId, open: true })).filter((x) => x.watchId === w.id && x.worktree && JUDGING.has(x.purpose ?? ''));
      const out: string[] = [];
      for (const x of mine) {
        const rel = reportPath(x.id);
        const text = await files.read(`${x.worktree}/${rel}`);
        if (!text || !text.trim()) continue;
        const git = s ? this.d.git(s) : null;
        const head = git?.head ? await git.head(x.worktree!).catch(() => null) : null;
        const signed = await this.attest(x, text, head).catch((e) => `**Not signed:** the record could not be written (${String(e instanceof Error ? e.message : e).slice(0, 120)}).`);
        out.push(`${reportBlock(x.sessionId ?? d.rows[0]?.orcaSessionId ?? x.id, rel, text, head)}\n\n${signed}`);
      }
      return out;
    } catch (e) {
      this.d.log.warn('report file read failed', { watchId: w.id, task: w.issueIdentifier, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
      return [];
    }
  }

  private body(w: WatchRow, d: Extract<Decision, { kind: 'hit' }>, now: number, reports: string[] = []): string {
    const head = d.outcome === 'finished' ? 'Orca worker finished'
      : d.outcome === 'attention' ? 'Orca worker needs attention'
      : d.outcome === 'closed' ? 'Orca worker closed or not found'
      : 'Orca watch expired: worker still running or not reported';
    const lines = d.outcome === 'closed' || !d.rows.length
      ? [`- ${w.kind} \`${w.target}\`: **${d.outcome === 'closed' ? 'closed or not found' : d.progress.lastState}**`]
      : d.rows.map((a) => `- \`${a.agent ?? '?'}\` session \`${a.orcaSessionId}\` in \`${a.workspace ?? '?'}\`: **${a.state}**${a.lastAssistantMessage ? `. Last message: "${excerpt(a.lastAssistantMessage)}"` : ''}`);
    const sessionHint = w.kind === 'session' ? w.target : '<session>';
    const full = d.outcome === 'closed' ? [] : d.rows.flatMap((a) => { const f = fullResult(a.lastAssistantMessage); return f ? [`\n**Full final message of \`${a.orcaSessionId}\`** (kept here; the Orca transcript may be gone later):\n${f}`] : []; });
    return [
      `**${head}** (automated Orca bridge, ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
      ...lines,
      w.kind === 'worktree' ? `- Worktree watched: \`${w.target}\`` : null,
      `- To verify: ${w.verify}`,
      ...full,
      ...reports,
      `${reports.length ? 'This comment holds the worker\'s report file: it is the durable result (verdict included), even if the final message above is cut short. ' : full.length ? 'This comment holds the full final message: treat it as the durable result (verdict included) if `orca agent read` no longer finds the transcript. ' : ''}Read the full result with \`orca agent read ${sessionHint}\`, verify it, then continue the flow. Clear the backstop monitor once the worker's work is done. If you send the worker more work, register it again with \`orca_watch_add\`.`,
    ].filter(Boolean).join('\n');
  }
}

export type { Outcome };
