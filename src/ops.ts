// Worker and worktree operations: launch, read, send, close, list, worktree create/remove, and the automatic cleanup.
// Claim-before-act everywhere a second tick or tool call could repeat a destructive step.
import type { OrcaCli, TerminalRow } from './cli.ts';
import type { Settings } from './config.ts';
import { ROLES, entriesFor, guessProvider, providerOf, rolesOf, type Role, type Settings as Cfg } from './config.ts';
import { allowedFor, checkLaunch, independenceCheck, needsNoSensitiveLine, NO_SENSITIVE_LINE, PURPOSES, ruleKey, unknownImplementerCheck, type Implementer, type Judged } from './policy.ts';
import { autoPick, mainLaneAllowed, verdicts, type PickCtx } from './pick.ts';
import { RESET_TEXT, dailyFull, dailyText, dailyUse, freeLane, inLane, isImpl, isRunning, launchesToday, makeRoom, occupancy, forTask, roleWord, utcDayStart, workerRole } from './capacity.ts';
import { RELAUNCH_TEXT, classify, failureHead, isChrome, isFailedReason, type Failure } from './result.ts';
import { worktreePath, type OrcaAgent } from './orca.ts';
import type { OrcaService, RunCtx, ToolOut, IssueInfo } from './service.ts';
import type { WorkerRow, WorktreeRow } from './store.ts';
import { Board, MAX_WAKES, WAIT_MS, queueAhead, queuedText, waitingByRole } from './waitlist.ts';
import { age } from './service.ts';
import { JUDGING, reportSection } from './report.ts';
import { LOOP_STALE_MS, PLAN_DIR, PLAN_ROUNDS, checksLine, loopSection, subagentSection, subagentsFor, planReviewBrief, planReviewed, nextRoundBrief, parseLoop, planBrief, approachBrief, detailBrief, hasApproach, planItems, readLoop, realChecks, realFiles, tail, type ChecksResult, type LoopSpec } from './loop.ts';

const CLOSED = new Set(['done', 'cancelled']);
const HOUR = 3_600_000;
/** A claim older than this is taken to belong to a crashed tick and may be claimed again. */
const STALE_CLAIM_MS = 10 * 60_000;
/** A launch with no Orca session bound after this long never started. */
const NEVER_STARTED_MS = 2 * 60 * 60_000;
/** After a worktree fails a removal check it is looked at again after this long. */
const RECHECK_MS = 10 * 60_000;
const MAX_REMOVALS_PER_TICK = 3;
// 0.15.0: a clean worktree of a task that has been done or cancelled this long is removed even when its branch is not
// merged into main (squash merges, review/QA worktrees, abandoned attempts). Orca keeps the local branch, so no commit is lost.
const DONE_TASK_GRACE_MS = 6 * HOUR;
const READ_LIMIT = 6000;
// Moved to capacity.ts in 0.6.0; re-exported for existing importers.
export { STARTING_GRACE_MS, inLane, isImpl, isRunning, workerRole } from './capacity.ts';

const fail = (error: string): ToolOut => ({ error });
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 250);
const isAbs = (p: string) => p.startsWith('/');
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const excerptCmd = (c: string) => (c.length > 200 ? `${c.slice(0, 200)}…` : c);

/** State an internal (loop) launch carries: the loop spec of the new worker and the auto-review request to pass on. */
/** 0.24.0: role lines for the QA and security workers launched with the review. */
export const VERDICT_ROLE_QA = '# You are the QA reviewer for this change\nJudge it as QA: does it meet every requirement and acceptance criterion, do the tests prove it (including failure and edge cases), and does it behave as described? Report against the exact commit. Read-only apart from your report file.';
export const VERDICT_ROLE_SECURITY = '# You are the security reviewer for this change\nJudge it for security: authorization and household scoping on every read and write, fail-closed paths, secrets and personal data (none in code, tests or logs), migrations and grants, input validation. If the repository has `docs/security-principles.md`, cite its principle numbers. Report against the exact commit. Read-only apart from your report file.';

export interface LoopLaunch { loop: LoopSpec; autoReview: string | null }

export class Ops {
  readonly svc: OrcaService;
  private launchChain: Promise<unknown> = Promise.resolve();
  private cleaning = false;
  /** Running check-loop jobs by worker id (0.19.0). */
  private loopJobs = new Map<string, Promise<void>>();
  /** When this process started: a check step marked running before then has no job any more (restart) and is resumed at once. */
  private readonly startedAt: number;
  constructor(svc: OrcaService) { this.svc = svc; this.startedAt = svc.d.now(); }
  private get d() { return this.svc.d; }
  private get files() { return this.d.files ?? realFiles; }
  /** Resolves when every running check-loop job has ended (tests). */
  async loopsIdle(): Promise<void> { while (this.loopJobs.size) await Promise.all([...this.loopJobs.values()]); }

  // ---- shared helpers ----------------------------------------------------------------------------------------------

  /** Resolves the task and checks the caller is its current assignee and it is still open. */
  private async ownTask(taskRef: string, run: RunCtx, what: string): Promise<{ issue: IssueInfo } | { error: string }> {
    if (!taskRef) return { error: 'task is required (identifier like ALR-123 or an issue UUID).' };
    const issue = await this.svc.issue(taskRef, run.companyId);
    if (!issue) return { error: `Task ${taskRef} was not found, or it is not visible to you.` };
    if (issue.assigneeAgentId !== run.agentId) return { error: `Only the current assignee of ${issue.identifier} may ${what}.` };
    if (CLOSED.has(issue.status)) return { error: `${issue.identifier} is ${issue.status}.` };
    return { issue };
  }

  /** Comments on the task of a tracked row, acting for the agent that registered it (see OrcaService.rowIssue). */
  private async comment(w: { issueId: string; companyId: string; issueIdentifier: string; agentId: string }, body: string): Promise<void> {
    try {
      const target = await this.svc.rowIssue(w);
      if (!target) { this.d.log.warn('task comment skipped: the task is gone, or it was reassigned and is private', { task: w.issueIdentifier }); return; }
      await this.d.issues.comment(w.issueId, body, w.companyId, target.acting);
    } catch (e) { this.d.log.warn('task comment failed', { task: w.issueIdentifier, error: err(e) }); }
  }

  /** Finds a tracked worker by session id, terminal handle or worker id. */
  private async findWorker(companyId: string, ref: string, openOnly: boolean): Promise<WorkerRow | null> {
    const rows = await this.d.store.listWorkers(companyId, { open: openOnly });
    return rows.find((w) => w.sessionId === ref || w.terminalHandle === ref || w.id === ref) ?? null;
  }

  /** Binds a launched or watched worker to its Orca session once the agent has reported to Orca. */
  private bindSession(w: WorkerRow, agents: OrcaAgent[], all: WorkerRow[]): OrcaAgent | null {
    if (w.sessionId) return agents.find((a) => a.orcaSessionId === w.sessionId) ?? null;
    if (!w.worktree) return null;
    const taken = new Set(all.filter((x) => x.sessionId && x.closedAt === null).map((x) => x.sessionId));
    const cands = agents.filter((a) => !taken.has(a.orcaSessionId) && (isAbs(w.worktree!) ? worktreePath(a) === w.worktree : a.workspace === w.worktree)
      && (!w.agentKind || a.agent === w.agentKind) && (a.updatedAt ?? 0) >= w.launchedAt - 120_000);
    return cands.length === 1 ? cands[0]! : null;
  }

  // ---- watched workers (from orca_watch_add) -----------------------------------------------------------------------

  async trackWatched(issue: IssueInfo, run: RunCtx, kind: 'session' | 'worktree', target: string, watchId: string): Promise<void> {
    const now = this.d.now();
    const open = await this.d.store.listWorkers(run.companyId, { open: true, issueId: issue.id });
    const hit = open.find((w) => (kind === 'session' ? w.sessionId === target : w.worktree === target));
    if (hit) { await this.d.store.updateWorker(hit.id, { watchId, firedAt: null, collectedAt: null, agentId: run.agentId, runId: run.runId || null, missCount: 0 }); return; }
    await this.d.store.insertWorker(blankWorker({
      id: this.d.uuid(), companyId: run.companyId, issueId: issue.id, issueIdentifier: issue.identifier, agentId: run.agentId, runId: run.runId || null, source: 'watched',
      worktree: kind === 'worktree' ? target : null, sessionId: kind === 'session' ? target : null, watchId, launchedAt: now,
    }));
  }

  // ---- tools -------------------------------------------------------------------------------------------------------

  async worktreeCreate(params: unknown, run: RunCtx): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    const repo = str(p.repo), name = str(p.name), base = str(p.base);
    if (!repo || !name) return fail('repo and name are required.');
    const t = await this.ownTask(str(p.task), run, 'create worktrees for it');
    if ('error' in t) return fail(t.error);
    const open = await this.d.store.listWorktrees(run.companyId, { open: true, issueId: t.issue.id });
    const reuse = open.find((w) => w.createdByPlugin && w.name === name && w.repo === repo);
    if (reuse) return { content: `Reusing worktree ${reuse.path} for ${t.issue.identifier}.`, data: { path: reuse.path, reused: true } };
    const s = await this.d.settings(run.companyId);
    let created;
    try { created = await this.d.cli(s).worktreeCreate({ repo, name, ...(base ? { base } : {}) }); }
    catch (e) { return fail(`Orca could not create the worktree: ${err(e)}`); }
    await this.d.store.upsertWorktree({ id: this.d.uuid(), companyId: run.companyId, issueId: t.issue.id, issueIdentifier: t.issue.identifier, agentId: run.agentId, repo, name, path: created.path,
      createdByPlugin: true, createdAt: this.d.now(), nextCheckAt: null, removingAt: null, removedAt: null, removeReason: null });
    this.d.log.info('worktree created', { task: t.issue.identifier, path: created.path });
    return { content: `Created worktree ${created.path} for ${t.issue.identifier}. Launch a worker in it with orca_worker_launch.`, data: { path: created.path, branch: created.branch ?? null, reused: false } };
  }

  /**
   * Launches the review an implementation worker asked for (autoReview), after that worker finished with a result. Acts for the
   * agent that launched it, only while that agent is still the task's assignee; the normal launch rules apply (lane pick,
   * independence, daily limits, waitlist). The request is cleared first, so it is tried once. Returns null when nothing was asked.
   */
  async chainReview(watchId: string, companyId: string): Promise<{ launched: boolean; text: string } | null> {
    const rows = (await this.d.store.listWorkers(companyId)).filter((x) => x.watchId === watchId && x.purpose === 'implement' && x.autoReview);
    const w = rows[rows.length - 1];
    if (!w) return null;
    const saved = w.autoReview!;
    await this.d.store.updateWorker(w.id, { autoReview: null });
    let ar: { brief: string; verify: string };
    try { ar = JSON.parse(saved); } catch { return { launched: false, text: 'the saved auto-review request could not be read' }; }
    const run: RunCtx = { companyId, agentId: w.agentId, runId: '' };
    const out = await this.launch({ task: w.issueIdentifier, worktree: w.worktree, brief: ar.brief, verify: ar.verify, data: w.dataClass === 'sensitive' ? 'sensitive' : 'code',
      purpose: 'review', reviews: w.sessionId ?? w.id }, run);
    if (out.error) return { launched: false, text: out.error };
    // 0.24.0: QA and security start now too, on the same commit, so the three verdicts run in parallel and get signed together.
    const s = await this.d.settings(companyId);
    const extra: string[] = [];
    if (s.parallelVerdicts && w.loop) {
      for (const purpose of ['qa', 'security'] as const) {
        const role = purpose === 'qa' ? VERDICT_ROLE_QA : VERDICT_ROLE_SECURITY;
        const o = await this.launch({ task: w.issueIdentifier, worktree: w.worktree, brief: `${role}\n\n${ar.brief}`, verify: ar.verify, data: w.dataClass === 'sensitive' ? 'sensitive' : 'code',
          purpose, reviews: w.sessionId ?? w.id }, run);
        extra.push(o.error ? `${purpose} did not start: ${o.error}` : `${purpose} launched`);
      }
    }
    return { launched: true, text: [out.content ?? 'review launched', ...extra].join('\n') };
  }

  // ---- check loop (0.19.0) ---------------------------------------------------------------------------------------

  /**
   * Called when a watch fired with a finished worker. If that worker carries a check loop, claims it and starts the loop step in
   * the background (checks can take minutes; the poll tick must not wait) and returns true: the caller then neither chains the
   * review nor wakes anyone, the loop does that when it ends. Returns false when there is no loop to continue.
   */
  async loopAfterFinish(watchId: string, companyId: string): Promise<boolean> {
    const rows = (await this.d.store.listWorkers(companyId)).filter((x) => x.watchId === watchId && x.loop);
    const w = rows[rows.length - 1];
    const l = w ? readLoop(w.loop) : null;
    if (!w || !l || l.state !== 'pending') return false;
    await this.d.store.updateWorker(w.id, { loop: JSON.stringify({ ...l, state: 'checking', checkingAt: this.d.now() }) });
    this.startLoopJob(w.id);
    return true;
  }

  /** Re-runs loop steps whose job was lost (plugin restart while checking). */
  async resumeLoops(): Promise<void> {
    const now = this.d.now();
    for (const w of await this.d.store.listWorkers(undefined)) {
      if (!w.loop || this.loopJobs.has(w.id)) continue;
      const l = readLoop(w.loop);
      if (l?.state === 'checking' && ((l.checkingAt ?? 0) < this.startedAt || (l.checkingAt ?? 0) < now - LOOP_STALE_MS)) {
        await this.d.store.updateWorker(w.id, { loop: JSON.stringify({ ...l, checkingAt: now }) });
        this.d.log.info('check loop step resumed', { task: w.issueIdentifier, workerId: w.id });
        this.startLoopJob(w.id);
      }
    }
  }

  private startLoopJob(workerId: string): void {
    const job = this.loopStep(workerId)
      .catch((e) => this.d.log.warn('check loop step failed; it is retried after the stale time', { workerId, error: err(e) }))
      .finally(() => this.loopJobs.delete(workerId));
    this.loopJobs.set(workerId, job);
  }

  private async loopStep(workerId: string): Promise<void> {
    const w = (await this.d.store.listWorkers(undefined)).find((x) => x.id === workerId);
    const l = w ? readLoop(w.loop) : null;
    if (!w || !l || l.state !== 'checking' || !w.worktree) return;
    const newer = (await this.d.store.listWorkers(w.companyId, { issueId: w.issueId })).some((x) => x.id !== w.id && x.launchedAt > w.launchedAt && x.worktree === w.worktree && readLoop(x.loop)?.plan === l.plan);
    if (newer) { await this.d.store.updateWorker(w.id, { loop: JSON.stringify({ ...l, state: 'done', outcome: 'next' }) }); return; }
    const target = await this.svc.rowIssue(w);
    const done = async (outcome: string, note?: string) => this.d.store.updateWorker(w.id, { loop: JSON.stringify({ ...l, state: 'done', outcome, ...(note ? { note } : {}) }) });
    if (!target || CLOSED.has(target.issue.status)) { await done('task_closed'); return; }
    const say = async (body: string) => {
      try { await this.d.issues.comment(target.issue.id, body, w.companyId, target.acting); }
      catch (e) { this.d.log.warn('check loop comment failed', { task: w.issueIdentifier, error: err(e) }); }
    };
    const wake = async (why: string) => {
      try { await this.d.issues.wake(target.issue.id, w.companyId, { reason: 'orca_loop_ended', idempotencyKey: `orca-loop:${w.id}:${why}`, ...target.acting }); }
      catch (e) { this.d.log.warn('check loop wake failed', { task: w.issueIdentifier, error: err(e) }); }
    };
    const head = (t: string) => `**${t}** (automated Orca bridge, ${utc(this.d.now())} UTC)`;
    const run: RunCtx = { companyId: w.companyId, agentId: w.agentId, runId: '' };
    const data = w.dataClass === 'sensitive' ? 'sensitive' : 'code';
    const verify = (w.watchId ? (await this.d.store.get(w.companyId, w.watchId))?.verify : null) ?? 'The check loop result: plan complete, checks green, then the independent review.';
    // Launches the next worker of the loop. The old worker's auto-review request moves to the new one.
    const next = async (purpose: 'plan' | 'detail' | 'review' | 'security' | 'implement', brief: string, spec: LoopSpec, reviews?: string, note?: string): Promise<string | null> => {
      // Claim the hand-off first, so a crash after the launch cannot start the same step twice.
      await done('next', note);
      const out = await this.launch({ task: w.issueIdentifier, worktree: w.worktree, brief, verify, data, purpose, ...(reviews ? { reviews } : {}) }, run, { loop: { ...spec, state: 'pending', checkingAt: null }, autoReview: w.autoReview });
      if (out.error) return out.error;
      await this.d.store.updateWorker(w.id, { autoReview: null });
      return null;
    };
    const stop = async (title: string, lines: string[]) => {
      await done('stopped', title);
      await say([head(title), ...lines, `The plan and all commits are in \`${w.worktree}\`. To continue the loop, launch again with the same \`loop\` (the plan file is reused, so the planning phase is skipped).`].join('\n'));
      await wake(title);
    };
    const planText = await this.files.read(`${w.worktree}/${l.plan}`);
    const items = planItems(planText);

    const startBuild = async (title: string) => {
      const spec: LoopSpec = { ...l, phase: 'build', round: 1 };
      await say([head(title), `- \`${l.plan}\`: ${items.open} open item${items.open === 1 ? '' : 's'}. Launching implementation round 1 of ${l.maxRounds}.`].join('\n'));
      const e = await next('implement', `${l.brief}\n\n${loopSection(spec)}`, spec);
      await done(e ? 'launch_failed' : 'next', e ?? undefined);
      if (e) { await say(`${head('Check loop could not launch implementation round 1')}\n- ${e}\nLaunch it yourself with the same \`loop\`; the plan is kept.`); await wake('launch-build'); }
    };
    if (l.phase === 'planReview') {
      if (items.open > 0) { await startBuild(planReviewed(planText) ? 'Plan reviewed' : 'Plan review finished without its section'); return; }
      await stop('Check loop stopped: the reviewed plan has no open items', [`- \`${l.plan}\` ${planText === null ? 'is gone' : 'has no unchecked "- [ ]" items'} after the plan review.`]);
      return;
    }
    const launchPlanReview = async (title: string) => {
      // One model writes the plan, another (other model and provider: the review independence rules) checks and fixes it.
      const spec: LoopSpec = { ...l, phase: 'planReview' };
      await say([head(title), `- \`${l.plan}\`: ${items.open} open item${items.open === 1 ? '' : 's'}. Launching the independent plan review.`].join('\n'));
      const e = await next('review', planReviewBrief(spec), spec, w.id);
      await done(e ? 'launch_failed' : 'next', e ?? undefined);
      if (e) { await say(`${head('Check loop could not launch the plan review')}\n- ${e}\nLaunch again with the same \`loop\` when a review lane is free; the plan is kept and gets reviewed then.`); await wake('launch-plan-review'); }
    };
    if (l.phase === 'detail') {
      if (items.open > 0) { await launchPlanReview('Plan detailed'); return; }
      const problem = planText === null ? `The plan file \`${l.plan}\` is gone.` : `The plan file \`${l.plan}\` has no unchecked "- [ ]" items.`;
      if (l.planRound < PLAN_ROUNDS) {
        const spec: LoopSpec = { ...l, planRound: l.planRound + 1 };
        const e = await next('detail', hasApproach(planText) ? detailBrief(spec, problem) : planBrief(spec, problem), spec);
        await done(e ? 'launch_failed' : 'next', e ?? undefined);
        if (e) { await say(`${head('Check loop could not relaunch the detail planner')}\n- ${problem}\n- ${e}`); await wake('launch-detail'); }
        return;
      }
      await stop('Check loop stopped: no usable checklist', [`- ${problem} (after ${PLAN_ROUNDS} attempts).`, `Write the checklist yourself (or narrow the brief) and launch again.`]);
      return;
    }
    if (l.phase === 'plan' && items.open === 0 && hasApproach(planText)) {
      // Complex planning done by the plan role; the detail role writes the checklist.
      const spec: LoopSpec = { ...l, phase: 'detail', planRound: 1 };
      await say([head('Approach written'), `- \`${l.plan}\`: approach ready. Launching the detail planner to write the checklist.`].join('\n'));
      const e = await next('detail', detailBrief(spec), spec);
      await done(e ? 'launch_failed' : 'next', e ?? undefined);
      if (e) { await say(`${head('Check loop could not launch the detail planner')}\n- ${e}\nLaunch again with the same \`loop\`; the approach is kept.`); await wake('launch-detail'); }
      return;
    }
    if (l.phase === 'plan') {
      if (items.open > 0) {
        // One model writes the plan, another (other model and provider: the review independence rules) checks and fixes it.
        const spec: LoopSpec = { ...l, phase: 'planReview' };
        await say([head('Plan written'), `- \`${l.plan}\`: ${items.open} open item${items.open === 1 ? '' : 's'}. Launching the independent plan review.`].join('\n'));
        const e = await next('review', planReviewBrief(spec), spec, w.id);
        await done(e ? 'launch_failed' : 'next', e ?? undefined);
        if (e) { await say(`${head('Check loop could not launch the plan review')}\n- ${e}\nLaunch again with the same \`loop\` when a review lane is free; the plan is kept and gets reviewed then.`); await wake('launch-plan-review'); }
        return;
      }
      const problem = planText === null ? `The plan file \`${l.plan}\` was not written.` : l.complex ? `The plan file \`${l.plan}\` has no "${'## Approach'}" section.` : `The plan file \`${l.plan}\` has no unchecked "- [ ]" items.`;
      if (l.planRound < PLAN_ROUNDS) {
        const spec: LoopSpec = { ...l, planRound: l.planRound + 1 };
        const e = await next('plan', l.complex ? approachBrief(spec, problem) : planBrief(spec, problem), spec);
        await done(e ? 'launch_failed' : 'next', e ?? undefined);
        if (e) { await say(`${head('Check loop could not relaunch the planner')}\n- ${problem}\n- ${e}`); await wake('launch-plan'); }
        return;
      }
      await stop('Check loop stopped: no usable plan', [`- ${problem} (after ${PLAN_ROUNDS} planning attempts).`, `Write the plan yourself (or narrow the brief) and launch again.`]);
      return;
    }

    let r: ChecksResult;
    const ms = l.timeoutMinutes * 60_000;
    try { r = await (this.d.checks ?? realChecks)(l.checks, w.worktree, ms); }
    catch (e) { r = { ok: false, code: null, output: err(e), timedOut: false }; }
    const line = checksLine(l, r);
    // Green twice with the same unchecked items: the work is done but the boxes were not ticked. Review decides, no more rounds.
    let tree: string | null = null;
    try { tree = (await this.d.git(await this.d.settings(w.companyId)).fingerprint?.(w.worktree)) ?? null; } catch { tree = null; }
    // Same open items and an unchanged worktree after a green round: the worker did nothing, so review has nothing to judge.
    if (r.ok && items.open > 0 && l.lastOpen === items.open && tree !== null && l.lastTree === tree) {
      await stop('Check loop stopped: no progress', [`- ${line}, but the worktree is unchanged since round ${l.round - 1} and ${items.open} plan item${items.open === 1 ? ' is' : 's are'} still open in \`${l.plan}\`. The worker made no change, so nothing was sent to review.`, `Read the worker's final message (it may have stopped on a question or an outdated instruction), fix the brief or the plan, then launch again.`]);
      return;
    }
    const stuckTicks = r.ok && items.open > 0 && l.lastOpen === items.open;
    if (r.ok && (items.open === 0 || stuckTicks)) {
      await done('green', stuckTicks ? `${line}; ${items.open} plan item(s) still unticked after a green round, sent to review` : line);
      await say([head('Check loop finished'), stuckTicks
        ? `- ${line}, but ${items.open} plan item${items.open === 1 ? ' is' : 's are'} still unticked in \`${l.plan}\` after two green rounds. Sent to review, which judges whether those items are really done.`
        : `- ${line}; plan complete (${items.total} item${items.total === 1 ? '' : 's'}).`].join('\n'));
      let chained: { launched: boolean; text: string } | null = null;
      if (w.watchId) {
        try { chained = await this.chainReview(w.watchId, w.companyId); }
        catch (e) { chained = { launched: false, text: err(e) }; }
      }
      if (chained?.launched) return;
      if (chained) await say(`**Auto-review did not start** (automated Orca bridge): ${chained.text}\nLaunch the review yourself with \`orca_worker_launch\` (purpose review).`);
      await wake('green');
      return;
    }
    const why = !r.ok ? line : `checks pass but ${items.open} plan item${items.open === 1 ? ' is' : 's are'} still open in round ${l.round} of ${l.maxRounds}`;
    const split = (await this.d.settings(w.companyId)).splitAtRound;
    if (l.round < l.maxRounds && split > 0 && l.round + 1 >= split) {
      await stop('Check loop stopped: split the slice', [`- ${why}. Round ${l.round + 1} would be needed, and slices that need ${split} or more build rounds are split instead (company policy, 4-hour slices).`, !r.ok ? ['```', tail(r.output, 1500), '```'].join('\n') : `- Open items remain in \`${l.plan}\`.`, `Split the remaining work into smaller slices with their own plans, or fix the brief or the plan if it is wrong, then launch again. The commits so far are kept.`]);
      return;
    }
    if (l.round < l.maxRounds) {
      const spec: LoopSpec = { ...l, round: l.round + 1, lastOpen: r.ok ? items.open : undefined, lastTree: r.ok && tree ? tree : undefined };
      const brief = r.ok
        ? `${l.brief}\n\n## Where the previous round stopped\nThe checks pass, but ${items.open} plan item(s) are still unchecked. Continue with the next unchecked item. If an unchecked item is already done, tick it (\`- [x]\`) in the plan file and say what proves it; ticking is how the loop knows you finished.\n\n${loopSection(spec)}`
        : nextRoundBrief(l, r);
      await say([head(`Check loop: round ${l.round} not done`), `- ${why}. Launching round ${spec.round} of ${l.maxRounds} with the output.`, !r.ok ? ['```', tail(r.output, 1500), '```'].join('\n') : null].filter(Boolean).join('\n'));
      const e = await next('implement', brief, spec, undefined, why);
      await done(e ? 'launch_failed' : 'next', e ?? why);
      if (e) { await say(`${head(`Check loop could not launch round ${spec.round}`)}\n- ${e}\nLaunch it yourself with the same \`loop\`; the plan and commits are kept.`); await wake(`launch-${spec.round}`); }
      return;
    }
    await stop(`Check loop stopped after ${l.maxRounds} rounds`, [`- ${why}. Not sent to review.`, !r.ok ? ['```', tail(r.output, 3000), '```'].join('\n') : `- Open items remain in \`${l.plan}\`.`]);
  }

  async launch(params: unknown, run: RunCtx, internal?: LoopLaunch): Promise<ToolOut> {
    // One launch at a time, so two concurrent calls cannot both pass the lane cap.
    const next = this.launchChain.then(() => this.doLaunch(params, run, internal), () => this.doLaunch(params, run, internal));
    this.launchChain = next.catch(() => undefined);
    return next;
  }

  private async doLaunch(params: unknown, run: RunCtx, internal?: LoopLaunch): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    let agent = str(p.agent), model = str(p.model);
    const brief = str(p.brief), data = str(p.data), verify = str(p.verify), wt = str(p.worktree);
    // Auto: no agent and no model (or model "auto"): the plugin picks the first free lane that passes every check.
    const auto = (!agent && !model) || model === 'auto';
    if (!brief || !verify || !wt) return fail('worktree, brief, data and verify are required. Leave agent and model out to let the plugin pick the lane.');
    if (!auto && (!agent || !model)) return fail('Give both agent and model, or leave both out to let the plugin pick the lane.');
    const t = await this.ownTask(str(p.task), run, 'launch workers for it');
    if ('error' in t) return fail(t.error);
    const s = await this.d.settings(run.companyId);
    let purpose = str(p.purpose) || 'implement';
    if (data !== 'code' && data !== 'sensitive') return fail('data must be "code" or "sensitive". Use "sensitive" for anything touching statements, personal data, PII or secrets.');
    if (!PURPOSES.includes(purpose as Role)) return fail(`purpose must be one of ${PURPOSES.join(', ')}.`);
    // autoReview: a review the plugin launches by itself when this implementation worker finishes (0.14.0).
    let autoReview: string | null = null;
    if (p.autoReview !== undefined && p.autoReview !== null) {
      const ar = p.autoReview as Record<string, unknown>;
      const arBrief = typeof ar === 'object' ? str(ar.brief) : '', arVerify = typeof ar === 'object' ? str(ar.verify) : '';
      if (purpose !== 'implement') return fail('autoReview is only for purpose "implement": it is the review the plugin launches when this worker finishes.');
      if (!arBrief || !arVerify) return fail('autoReview needs brief (the reviewer\'s full brief) and verify (what to check when the review finishes).');
      autoReview = JSON.stringify({ brief: arBrief.slice(0, 20000), verify: arVerify.slice(0, 2000) });
    }
    // Check loop (0.19.0): plan phase, then implementation rounds until the checks pass. Internal launches carry their own state.
    let loop: LoopSpec | null = internal?.loop ?? null;
    if (internal) autoReview = internal.autoReview;
    else if (p.loop !== undefined && p.loop !== null) {
      if (purpose !== 'implement') return fail('loop is only for purpose "implement": plan first, then implementation rounds until the checks pass.');
      const l = parseLoop(p.loop, brief, t.issue.identifier);
      if ('error' in l) return fail(l.error);
      loop = l;
    } else if (purpose === 'implement' && s.requireLoop) {
      return fail('Implementation launches need loop: {checks: "<command that must pass in the worktree>"}. The plugin has a planning worker write the micro-task plan first, then runs implementation rounds until the checks pass; the brief is the specification. See the orca_worker_launch description.');
    }
    if (!auto) { const c = checkLaunch(s, agent, model, data, purpose); if (!c.ok) return fail(c.error); }
    const cli = this.d.cli(s);
    let agents: OrcaAgent[], trees;
    try { agents = await cli.list(); trees = await cli.worktrees(); } catch (e) { return fail(`The Orca CLI failed, nothing was launched: ${err(e)}`); }
    const tree = trees.find((x) => x.path === wt) ?? (() => { const m = trees.filter((x) => x.displayName === wt); return m.length === 1 ? m[0] : undefined; })();
    if (!tree) return fail(`Worktree "${wt}" is not an Orca worktree. Create one with orca_worktree_create, or pass the exact path.`);
    let fullBrief = brief;
    let reviewsRef = str(p.reviews);
    if (loop && !internal) {
      // A plan file that already has items (the Tech Lead wrote it, or an earlier loop) skips the planning phase; it is still
      // reviewed by another model unless it already carries the plan review section.
      let text = await this.files.read(`${tree.path}/${loop.plan}`);
      let items = planItems(text);
      // A fully ticked plan is an earlier loop's finished work: set it aside so the new brief starts a fresh plan instead of a worker asking which one to follow.
      if (items.total > 0 && items.open === 0 && this.files.archive) {
        const moved = await this.files.archive(`${tree.path}/${loop.plan}`, `done-${new Date(this.d.now()).toISOString().replace(/[:.]/g, '-')}`);
        if (moved) { this.d.log.info('finished plan set aside', { task: t.issue.identifier, plan: loop.plan, moved }); text = null; items = planItems(null); }
      }
      if (items.total > 0 && planReviewed(text)) { fullBrief = `${brief}\n\n${loopSection(loop)}`; }
      else if (items.total > 0) { loop = { ...loop, phase: 'planReview' }; purpose = 'review'; reviewsRef = t.issue.identifier; fullBrief = planReviewBrief(loop); }
      else if (hasApproach(text)) { loop = { ...loop, phase: 'detail' }; purpose = 'detail'; fullBrief = detailBrief(loop); }
      else if (loop.complex !== false) { loop = { ...loop, phase: 'plan' }; purpose = 'plan'; fullBrief = approachBrief(loop); }
      else { loop = { ...loop, phase: 'detail' }; purpose = 'detail'; fullBrief = planBrief(loop); }
    } else if (internal && loop?.phase === 'planReview') fullBrief = brief;
    if (loop) {
      try { await this.files.exclude(tree.path, PLAN_DIR); }
      catch (e) { this.d.log.warn('could not exclude the plan folder from git', { worktree: tree.path, error: err(e) }); }
    }

    // Room: lanes (role lanes or maxConcurrent) and today's launches per provider and role. Launches are serialised, so this holds until the insert.
    const role = purpose as Role;
    const now = this.d.now();
    const board = new Board(s, await this.d.store.listWorkers(run.companyId, { open: true }), await this.d.store.listWorkers(run.companyId, { launchedSince: utcDayStart(now) }), agents, now);
    try { await queueAhead(this.svc, run.companyId, t.issue, role, board); }
    catch (e) { this.d.log.warn('lane queue check failed; launching without it', { task: t.issue.identifier, error: err(e) }); }
    const open = board.openWithHolds();
    const today = board.todayWithHolds();
    const counts = launchesToday(s, today, now);
    const occ = forTask(occupancy(s, open, agents, now), t.issue.identifier);
    const room = makeRoom(s, role, open, agents, now, counts, occ);

    // Who did the work being judged. Plan workers (planning, architecture, investigation) write no change, so they judge nothing and are not judged.
    let reviewed: WorkerRow | null = null;
    let independence = '';
    let judged: Judged = { kind: 'none' };
    const judging = purpose !== 'implement' && purpose !== 'plan' && purpose !== 'detail';
    const found = judging ? await this.implementers(s, run.companyId, role, reviewsRef, t.issue, tree.path) : null;
    if (found && 'error' in found) return fail(found.error);
    if (found) judged = found.unknownModel ? { kind: 'unknown' } : { kind: 'implementers', implementers: found.implementers };
    const pctx: PickCtx = { s, role, data, judged, occ, open, agents, now, counts, today, limited: limitedList(p.limited) };

    // Capacity refusals (busy lanes, used-up daily limit) leave a waiter and say so; policy refusals do not, a free lane cannot fix them.
    // An explicit request refused for room waits only when nothing else that fits has room now (else the refusal names what does).
    const waitFor = async (error: string): Promise<ToolOut> => {
      if (!auto && autoPick(pctx).ok) return fail(error);
      return fail(error + await this.enqueue(t.issue, run, role, data, judged, reviewsRef, pctx.limited ?? [], auto ? null : { agent, model }));
    };

    let picked: number | null = null;
    if (auto) {
      const pick = autoPick(pctx);
      if (!pick.ok) return pick.waits ? waitFor(pick.error) : fail(pick.error);
      agent = pick.entry.agent; model = pick.entry.model; picked = pick.lane;
    }
    const check = checkLaunch(s, agent, model, data, purpose);
    if (!check.ok) return fail(check.error);

    // Independence: a reviewer never shares the model or provider of the work it reviews.
    if (found) {
      reviewed = found.reviewed;
      if (found.unknownModel) {
        const verdict = unknownImplementerCheck(s, agent, model, found.unknownModel, room);
        if (!verdict.ok) return fail(verdict.error);
        independence = verdict.fallback;
      } else {
        const verdict = independenceCheck(s, role, agent, model, found.implementers, found.label, room, data);
        if (!verdict.ok) return fail(verdict.error);
        independence = verdict.fallback
          ?? (found.implementers.length
            ? `checked against ${found.implementers.map((i) => i.label).join(', ')}`
            : `no implementing worker is known for ${found.label}, so independence could not be checked`);
      }
    }

    const rule = check.entry;
    // What else could take it now, for the refusals below: allowed for this task (role, data rule, independence) and with room.
    const others = () => {
      const list = room.render(allowedFor(s, role, data, judged));
      return list
        ? ` ${occ ? `Free ${roleWord(role)} lanes that fit this task, lowest first` : `Models that fit this task with room now`}: ${list}.`
        : ` Nothing that fits this task has room now; the work waits until a lane frees or the daily limits reset at 00:00 UTC.`;
    };
    const use = dailyUse(s, counts, rule.provider, role);
    if (dailyFull(use)) return waitFor(`Refused: ${dailyText(s, use)}.${others()}`);
    let lane: number | null = null;
    if (occ) {
      const slots = occ[role].slots, mine = slots.filter((x) => x.model === ruleKey(rule));
      if (!slots.length) return fail(`Refused: no ${roleWord(role)} lanes are set in the Orca settings.`);
      if (!mine.length) return fail(`Refused: ${rule.model} has no ${roleWord(role)} lane in the Orca settings.${others()}`);
      // Backup lanes open only when no main lane's model is allowed for this work.
      const usable = mainLaneAllowed(pctx) ? mine.filter((x) => !x.backup) : mine;
      if (!usable.length) {
        const main = verdicts(pctx).filter((v) => !v.backup && v.allowed).map((v) => `lane ${v.lane} ${v.model}`);
        return fail(`Refused: ${rule.model} has only backup ${roleWord(role)} lanes (${mine.map((x) => x.n).join(', ')}). A backup lane is used only when no main ${roleWord(role)} lane's model may take the work, and ${main.join(', ')} may (busy or not).${others()}`);
      }
      lane = picked ?? usable.find((x) => !x.worker)?.n ?? null;
      if (lane === null) return waitFor(`No free ${roleWord(role)} lane for ${rule.model}: its ${roleWord(role)} lane${usable.length > 1 ? 's' : ''} (${usable.map((x) => x.n).join(', ')}) ${usable.length > 1 ? 'are' : 'is'} busy.${others()}`);
    } else if (rule.maxConcurrent) {
      const running = open.filter((w) => inLane(w, ruleKey(rule)) && isRunning(w, agents, now)).length;
      if (running >= rule.maxConcurrent) return waitFor(`Lane full: ${running} of ${rule.maxConcurrent} ${rule.model} workers are running company-wide. Wait for one to finish; check orca_workers_list.${others()}`);
    }
    const busy = agents.find((a) => worktreePath(a) === tree.path && a.state === 'working');
    if (busy) return fail(`A worker (${busy.orcaSessionId}) is still working in ${tree.path}. Wait for it, or use another worktree.`);

    const repoName = await this.repoName(cli, tree);
    // Sub-agents (0.22.1): the lane's own count, else the plugin setting; a launch may ask for fewer. Build rounds only.
    const subs = loop && loop.phase === 'build' && purpose === 'implement' ? subagentsFor(s, role, lane, loop.subagents) : 1;
    const withSubs = subs > 1 ? `${fullBrief}\n\n${subagentSection(subs)}` : fullBrief;
    // Report file (0.22.2): a judging worker writes its whole report where the plugin can read it back. Plan reviews edit the plan instead.
    const wid = this.d.uuid();
    const judges = JUDGING.has(purpose) && loop?.phase !== 'planReview';
    if (judges && !loop) {
      try { await this.files.exclude(tree.path, PLAN_DIR); }
      catch (e) { this.d.log.warn('could not exclude the plan folder from git', { worktree: tree.path, error: err(e) }); }
    }
    const withReport = judges ? `${withSubs}\n\n${reportSection(wid)}` : withSubs;
    const full = needsNoSensitiveLine(s, agent, model) ? `${withReport}\n\n${NO_SENSITIVE_LINE}` : withReport;
    const w = blankWorker({ id: wid, companyId: run.companyId, issueId: t.issue.id, issueIdentifier: t.issue.identifier, agentId: run.agentId, runId: run.runId || null, source: 'launched',
      agentKind: agent, model, rule: ruleKey(rule), dataClass: data, worktree: tree.path, repo: repoName, launchedAt: now,
      purpose, provider: rule.provider, reviewsWorkerId: reviewed?.id ?? null, lane, autoReview, loop: loop ? JSON.stringify(loop) : null,
      // The task whose work this worker judges, when it is another task: its assignee is woken when this task is done (handoff.ts).
      reviewsIssueId: found?.judgedIssueId && found.judgedIssueId !== t.issue.id ? found.judgedIssueId : null });
    await this.d.store.insertWorker(w);
    // Signed reviews (0.24.0): the commit the judging worker starts from.
    if (judges) {
      try { const h = await this.d.git(s).head?.(tree.path); if (h) await this.d.store.putReviewLaunch(run.companyId, w.id, h, now); }
      catch (e) { this.d.log.warn('could not record the review launch commit', { worktree: tree.path, error: err(e) }); }
    }
    let launched;
    try { launched = await cli.launch({ agent, model, worktree: tree.path, prompt: full }); }
    catch (e) {
      await this.d.store.finishWorkerClose(w.id, 'launch_failed', this.d.now());
      return fail(`The launch failed; nothing is running: ${err(e)}`);
    }
    const reg = await this.svc.registerWatch(t.issue, run, 'worktree', tree.path, verify);
    await this.d.store.updateWorker(w.id, { terminalHandle: launched.handle, watchId: reg.id });
    try {
      if (await this.d.store.closeWaitersFor(run.companyId, t.issue.id, purpose, 'launched', now)) this.d.log.info('lane waiter closed', { task: t.issue.identifier, purpose, reason: 'launched' });
    } catch (e) { this.d.log.warn('closing the lane waiter failed; it can still be woken (at most MAX_WAKES times) until it gives up or expires', { task: t.issue.identifier, error: err(e) }); }
    await this.d.store.upsertWorktree({ id: this.d.uuid(), companyId: run.companyId, issueId: t.issue.id, issueIdentifier: t.issue.identifier, agentId: run.agentId, repo: repoName, name: tree.displayName ?? null, path: tree.path,
      createdByPlugin: false, createdAt: now, nextCheckAt: null, removingAt: null, removedAt: null, removeReason: null });

    // A terminal agent gets its session id once it reports to Orca, usually within seconds.
    let session: string | null = null;
    for (let i = 0; i < 4 && !session; i++) {
      await this.d.sleep(i === 0 ? 1500 : 2000);
      try {
        const fresh = await cli.list();
        const a = this.bindSession({ ...w, terminalHandle: launched.handle }, fresh, await this.d.store.listWorkers(run.companyId, { open: true }));
        if (a) { session = a.orcaSessionId; await this.d.store.updateWorker(w.id, { sessionId: session }); }
      } catch { break; }
    }
    await this.comment({ issueId: t.issue.id, companyId: run.companyId, issueIdentifier: t.issue.identifier, agentId: run.agentId }, [
      `**Orca worker launched** (automated Orca bridge, ${utc(now)} UTC)`,
      `- Worker: \`${agent}\` model \`${model}\` (${providerOf(s, rule.provider)?.name ?? rule.provider}), purpose **${purpose}**${reviewed ? ` reviewing worker \`${reviewed.sessionId ?? reviewed.id}\` (${reviewed.model ?? '?'})` : ''}, ${data === 'sensitive' ? 'sensitive data lane' : 'code lane'}, terminal \`${launched.handle ?? '?'}\`${session ? `, session \`${session}\`` : ''}`,
      lane !== null ? `- Lane: ${auto ? 'auto-picked' : 'requested'} ${roleWord(role)} lane ${lane}, ${rule.model}` : auto ? `- Lane: auto-picked ${rule.model} (role lanes are not set; first model with room in settings order)` : null,
      `- Worktree: \`${tree.path}\``,
      purpose !== 'implement' && purpose !== 'plan' && purpose !== 'detail' ? `- Independence: ${independence}` : null,
      `- To verify: ${verify}`,
      loop ? (loop.phase === 'plan'
        ? `- Check loop: **planning phase** (attempt ${loop.planRound} of ${PLAN_ROUNDS}); the planner writes ${loop.complex !== false ? 'the approach' : 'the plan'} in \`${loop.plan}\`${loop.complex !== false ? ', the detail planner writes the checklist' : ''}, another model reviews it, then the plugin launches implementation round 1. Checks: \`${excerptCmd(loop.checks)}\``
        : loop.phase === 'detail'
        ? `- Check loop: **plan detail** (attempt ${loop.planRound} of ${PLAN_ROUNDS}); the checklist in \`${loop.plan}\` is written, then another model reviews it. Checks: \`${excerptCmd(loop.checks)}\``
        : loop.phase === 'planReview'
        ? `- Check loop: **plan review** of \`${loop.plan}\` by a model and provider other than the planner's; then implementation round 1.`
        : `- Check loop: **implementation round ${loop.round} of ${loop.maxRounds}** from \`${loop.plan}\`; after it the plugin runs \`${excerptCmd(loop.checks)}\` and continues until it passes and the plan is done.`) : null,
      autoReview ? `- Auto-review: ${loop ? 'when the checks pass and the plan is done' : 'when it finishes with a result'}, the plugin launches the independent review itself; you are woken when the review finishes (or at once if the review cannot start).` : null,
      loop ? `You will be woken when the loop ends (or if it cannot continue).` : `You will be woken when it finishes (watch ${reg.id}).`,
    ].filter(Boolean).join('\n'));
    this.d.log.info('worker launched', { task: t.issue.identifier, agent, model, worktree: tree.path, handle: launched.handle, session });
    return {
      content: `Launched ${agent} ${model}${lane !== null ? ` (${auto ? 'auto-picked' : 'requested'} ${roleWord(role)} lane ${lane})` : auto ? ' (auto-picked)' : ''} in ${tree.path}${session ? `, session ${session}` : ' (its session id appears in orca_workers_list once the worker has started)'}. Watch ${reg.id} registered. Set your 4-hour backstop monitor now and end this run.`,
      data: { workerId: w.id, agent, model, autoPicked: auto, purpose, provider: rule.provider, lane, sessionId: session, terminalHandle: launched.handle, watchId: reg.id, worktree: tree.path },
    };
  }

  /**
   * Records (or refreshes) the waiter for this task and purpose and returns the line for the refusal. A waiter already woken
   * MAX_WAKES times is closed as gave_up and a fresh one starts. A store failure only loses the waiter, never the refusal.
   */
  private async enqueue(issue: IssueInfo, run: RunCtx, role: Role, data: string, judged: Judged, reviews: string, limited: string[], requested: { agent: string; model: string } | null): Promise<string> {
    const now = this.d.now();
    const row = { companyId: run.companyId, issueId: issue.id, issueIdentifier: issue.identifier, agentId: run.agentId, purpose: role, dataClass: data === 'sensitive' ? 'sensitive' as const : 'code' as const,
      reviews: reviews || null, judged, limited, requestedAgent: requested?.agent ?? null, requestedModel: requested?.model ?? null, expiresAt: now + WAIT_MS };
    try {
      let r = await this.d.store.upsertWaiter(row, this.d.uuid(), now);
      if (r.wakeCount >= MAX_WAKES) {
        await this.d.store.closeWaiter(r.id, 'gave_up', now);
        r = await this.d.store.upsertWaiter(row, this.d.uuid(), now);
      }
      this.d.log.info(r.refreshed ? 'lane waiter refreshed' : 'lane waiter queued', { task: issue.identifier, purpose: role, waiterId: r.id });
      return `\n${queuedText(role)}`;
    } catch (e) {
      this.d.log.warn('could not queue the lane waiter', { task: issue.identifier, purpose: role, error: err(e) });
      return '';
    }
  }

  /** The repository name of a worktree (Orca's worktree list has only the repo id). */
  private async repoName(cli: OrcaCli, tree: { repoId?: string; displayName?: string }): Promise<string | null> {
    if (!tree.repoId) return null;
    try { return (await cli.repos()).find((r) => r.id === tree.repoId)?.displayName ?? null; } catch { return null; }
  }

  /** Whoever implemented the work a reviewer, QA or security worker will judge. */
  private async implementers(s: Cfg, companyId: string, purpose: Role, ref: string, issue: IssueInfo, treePath: string):
    Promise<{ implementers: Implementer[]; reviewed: WorkerRow | null; label: string; unknownModel?: string; judgedIssueId?: string } | { error: string }> {
    const all = await this.d.store.listWorkers(companyId);
    const toImpl = (w: WorkerRow): Implementer | null => {
      if (!w.agentKind || !w.model) return null;
      const provider = w.provider ?? entriesFor(s, w.agentKind, w.model)[0]?.provider ?? guessProvider(w.agentKind, w.model);
      return { agent: w.agentKind, model: w.model, provider, label: `${w.model} (${providerOf(s, provider)?.name ?? provider})` };
    };
    if (purpose === 'review') {
      if (!ref) return { error: 'purpose "review" needs reviews: the worker id or session of the work being reviewed.' };
      const w = await this.findWorker(companyId, ref, false);
      if (w) {
        const i = toImpl(w);
        if (!i) return { implementers: [], reviewed: w, label: w.issueIdentifier, unknownModel: `worker ${w.sessionId ?? w.id}`, judgedIssueId: w.issueId };
        return { implementers: [i], reviewed: w, label: w.issueIdentifier, judgedIssueId: w.issueId };
      }
      // A task: work done outside a plugin worker (for example in the agent's own run). Judge every implementer known on it;
      // with none known, the implementer is unknown and only the fallback reviewer may review it.
      const other = await this.svc.issue(ref, companyId);
      if (!other) return { error: 'reviews must name a worker the plugin launched or watched in your company (worker id, session id or terminal handle), or a task of your company.' };
      const direct = all.filter((x) => x.issueId === other.id && isImpl(x));
      const seen = new Map<string, Implementer>();
      for (const x of direct) { const i = toImpl(x); if (i) seen.set(`${i.agent}:${i.model}`, i); }
      if (!seen.size) return { implementers: [], reviewed: null, label: other.identifier, unknownModel: `the work on ${other.identifier} (no implementing worker is known)`, judgedIssueId: other.id };
      return { implementers: [...seen.values()], reviewed: null, label: other.identifier, judgedIssueId: other.id };
    }
    // QA and security judge the whole task: every implementing worker on it and on tasks sharing its worktree.
    let reviewed: WorkerRow | null = null;
    let taskIds: string[] = [issue.id];
    let label = issue.identifier;
    if (ref) {
      const w = await this.findWorker(companyId, ref, false);
      if (w) { reviewed = w; taskIds = [w.issueId]; label = w.issueIdentifier; }
      else {
        const other = await this.svc.issue(ref, companyId);
        if (!other) return { error: `reviews "${ref}" is neither a worker of your company nor a task in it.` };
        taskIds = [other.id]; label = other.identifier;
      }
    }
    const direct = all.filter((w) => taskIds.includes(w.issueId) && isImpl(w));
    const trees = new Set([treePath, ...direct.map((w) => w.worktree).filter((x): x is string => !!x)]);
    const sharing = all.filter((w) => isImpl(w) && w.worktree && trees.has(w.worktree));
    const seen = new Map<string, Implementer>();
    for (const w of [...direct, ...sharing]) { const i = toImpl(w); if (i) seen.set(`${i.agent}:${i.model}`, i); }
    return { implementers: [...seen.values()], reviewed, label, judgedIssueId: taskIds[0] };
  }

  async read(params: unknown, run: RunCtx): Promise<ToolOut> {
    const ref = str((params as Record<string, unknown> | undefined)?.session);
    if (!ref) return fail('session is required.');
    const w = await this.findWorker(run.companyId, ref, false);
    if (!w) return fail('That session is not one the plugin launched or watched in your company.');
    if (isFailedReason(w.closeReason)) {
      return fail(`No result: the ${failureHead({ reason: w.closeReason as Failure['reason'] })} (closed as ${w.closeReason}; the bridge comment on ${w.issueIdentifier} quotes the error). ${RELAUNCH_TEXT}`);
    }
    if (!w.sessionId) return fail('The worker has not reported to Orca yet, so it has no result. Try again after it has started.');
    const s = await this.d.settings(run.companyId);
    const cli = this.d.cli(s);
    let text: string;
    try { text = await cli.read(w.sessionId); }
    catch (e) {
      // No transcript (OpenCode) and no last message: the terminal screen is the only output left.
      const screen = await this.screenOf(cli, w).catch(() => null);
      const shown = screen?.filter((l) => !isChrome(l)).map((l) => l.trimEnd()).join('\n').trim();
      if (!shown) return fail(`Could not read the worker: ${err(e)}. It left no readable result; treat it as failed and relaunch.`);
      text = `[No transcript or final message; the worker's terminal screen follows. A screen that ends with an error is not a result.]\n${shown}`;
    }
    await this.d.store.updateWorker(w.id, { collectedAt: this.d.now() });
    const cut = text.length > READ_LIMIT;
    return { content: `${cut ? text.slice(0, READ_LIMIT) + '\n[truncated]' : text}`, data: { sessionId: w.sessionId, task: w.issueIdentifier, collected: true, truncated: cut } };
  }

  async send(params: unknown, run: RunCtx): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    const ref = str(p.session), message = str(p.message), verify = str(p.verify);
    if (!ref || !message || !verify) return fail('session, message and verify are required.');
    const w = await this.findWorker(run.companyId, ref, true);
    if (!w) return fail('That session is not an open worker the plugin launched or watched in your company.');
    const t = await this.ownTask(w.issueId, run, 'send follow-up work for it');
    if ('error' in t) return fail(t.error);
    if (!w.sessionId) return fail('The worker has not reported to Orca yet; wait until it has started.');
    const s = await this.d.settings(run.companyId);
    const cli = this.d.cli(s);
    let agents: OrcaAgent[];
    try { agents = await cli.list(); } catch (e) { return fail(`The Orca CLI failed, nothing was sent: ${err(e)}`); }
    const a = agents.find((x) => x.orcaSessionId === w.sessionId);
    if (!a) return fail('The worker is no longer listed in Orca (closed). Launch a new worker instead.');
    if (a.state === 'working') return fail('The worker is still working. Wait for it to finish before sending more.');
    let handle: string | null = null;
    if (a.kind !== 'chat') {
      handle = await this.handleFor(cli, a, w);
      if (!handle) return fail('Could not find the worker\'s terminal in Orca.');
    }
    // A terminal agent's input takes one line: longer follow-ups go to a file in the worktree's git-ignored plan folder and the line points at it.
    let text = message;
    if (handle && (message.includes('\n') || message.length > 400) && w.worktree && this.files.write) {
      const rel = `${PLAN_DIR}/followup-${t.issue.identifier.replace(/[^A-Za-z0-9_-]/g, '_')}-${this.d.now()}.md`;
      try {
        await this.files.exclude(w.worktree, PLAN_DIR);
        await this.files.write(`${w.worktree}/${rel}`, message);
        text = `Follow-up for ${t.issue.identifier}: read ${rel} in this worktree and act on it now; it answers any question you asked and supersedes conflicting earlier instructions.`;
      } catch (e) { return fail(`Could not write the follow-up file, nothing was sent: ${err(e)}`); }
    }
    try { await cli.send({ handle, session: w.sessionId, subject: `Follow-up for ${t.issue.identifier}`, text }); }
    catch (e) { return fail(`Orca refused the message: ${err(e)}`); }
    const target = w.watchId ? (await this.d.store.get(run.companyId, w.watchId)) : null;
    const kind = target?.kind ?? 'session';
    const reg = await this.svc.registerWatch(t.issue, run, kind, target?.target ?? w.sessionId, verify);
    await this.d.store.updateWorker(w.id, { watchId: reg.id, firedAt: null, collectedAt: null, missCount: 0 });
    this.d.log.info('worker follow-up sent', { task: t.issue.identifier, session: w.sessionId, watchId: reg.id });
    return { content: `Sent. Watch ${reg.id} re-registered; you will be woken when the worker finishes. Set your 4-hour backstop monitor and end this run.`, data: { watchId: reg.id } };
  }

  async close(params: unknown, run: RunCtx): Promise<ToolOut> {
    const ref = str((params as Record<string, unknown> | undefined)?.session);
    if (!ref) return fail('session is required.');
    const w = await this.findWorker(run.companyId, ref, true);
    if (!w) return fail('That session is not an open worker the plugin launched or watched in your company.');
    const t = await this.ownTask(w.issueId, run, 'close its workers');
    if ('error' in t) return fail(t.error);
    const s = await this.d.settings(run.companyId);
    const cli = this.d.cli(s);
    let agents: OrcaAgent[];
    try { agents = await cli.list(); } catch (e) { return fail(`The Orca CLI failed, nothing was closed: ${err(e)}`); }
    const a = w.sessionId ? agents.find((x) => x.orcaSessionId === w.sessionId) : undefined;
    if (a?.state === 'working') return fail('The worker is still working; it cannot be closed.');
    if (!a && !w.sessionId) return fail('The worker has not reported to Orca yet; wait until it has started.');
    const r = await this.closeWorker(w, a ?? null, cli, 'closed_by_agent');
    return r === 'closed' ? { content: `Closed ${w.sessionId}. Its worktree stays until its branch is merged and clean.` } : fail(r);
  }

  /** Claims and closes one worker session. Returns 'closed' or a reason it was not. */
  private async closeWorker(w: WorkerRow, a: OrcaAgent | null, cli: OrcaCli, reason: string): Promise<string> {
    if (!(await this.d.store.claimWorkerClose(w.id, this.d.now(), STALE_CLAIM_MS))) return 'Another close is already in progress.';
    try {
      if (a && a.kind === 'chat') { await this.d.store.finishWorkerClose(w.id, 'chat_left_open', this.d.now()); return 'closed'; }
      if (a) {
        const handle = await this.handleFor(cli, a, w);
        if (handle) await cli.closeTerminal(handle);
        else this.d.log.warn('no live terminal found for the worker; only the record is closed', { task: w.issueIdentifier, session: w.sessionId });
      }
      await this.d.store.finishWorkerClose(w.id, reason, this.d.now());
      this.d.log.info('worker session closed', { task: w.issueIdentifier, session: w.sessionId, reason });
      return 'closed';
    } catch (e) {
      await this.d.store.releaseWorkerClose(w.id);
      return `Orca could not close it: ${err(e)}`;
    }
  }

  /** The rendered terminal screen of a worker's session, or null (no session, no live terminal, CLI error). */
  private async screenOf(cli: OrcaCli, w: WorkerRow): Promise<string[] | null> {
    if (!w.sessionId) return null;
    const a = (await cli.list()).find((x) => x.orcaSessionId === w.sessionId);
    if (!a || a.kind === 'chat') return null;
    const handle = await this.handleFor(cli, a, w);
    return handle ? cli.screen(handle) : null;
  }

  /**
   * Whether the finished workers of a watch left a result (result.ts). Reads each `done` worker's terminal screen and, when it
   * has no last message, its transcript. Failed only when every done worker failed; a CLI error never makes a failure by itself.
   */
  async checkResult(rows: OrcaAgent[], s: Settings): Promise<Failure | null> {
    const done = rows.filter((a) => a.state === 'done');
    if (!done.length) return null;
    const cli = this.d.cli(s);
    let terms: TerminalRow[] | null = null;
    const failures: Failure[] = [];
    for (const a of done) {
      let screen: string[] | null = null;
      if (a.kind !== 'chat') {
        try {
          terms ??= await cli.terminals();
          const [tab, leaf] = (a.paneKey ?? '').split(':');
          const handle = tab && leaf ? terms.find((t) => t.tabId === tab && t.leafId === leaf)?.handle : undefined;
          if (handle) screen = await cli.screen(handle);
        } catch (e) { this.d.log.warn('terminal screen read failed; result judged without it', { session: a.orcaSessionId, error: err(e) }); }
      }
      let readable: string | null = null;
      if (!(a.lastAssistantMessage ?? '').trim()) {
        try { readable = await cli.read(a.orcaSessionId); } catch { readable = null; }
      }
      const f = classify(a.lastAssistantMessage, screen, readable);
      if (!f) return null;
      failures.push(f);
    }
    return failures.find((f) => f.reason === 'provider_error') ?? failures[0] ?? null;
  }

  /** A watch fired on workers that produced no result: close them (their lane frees) with the failure as close reason. */
  async failWorkers(watchId: string, reason: string, rows: OrcaAgent[], s: Settings): Promise<void> {
    const cli = this.d.cli(s);
    for (const w of await this.d.store.listWorkers(undefined, { open: true })) {
      if (w.watchId !== watchId) continue;
      const a = w.sessionId ? rows.find((x) => x.orcaSessionId === w.sessionId) ?? null : null;
      const r = await this.closeWorker(w, a, cli, reason);
      if (r !== 'closed') {
        // The terminal could not be closed: still close the record so the worker never counts as a result or holds a lane.
        await this.d.store.finishWorkerClose(w.id, reason, this.d.now());
        this.d.log.warn('failed worker: record closed, terminal left open', { task: w.issueIdentifier, session: w.sessionId, why: r });
      }
    }
  }

  /** The terminal handle of an agent: joined through its pane key, else the handle recorded at launch if Orca still lists it. */
  private async handleFor(cli: OrcaCli, a: OrcaAgent, w: WorkerRow): Promise<string | null> {
    const terms = await cli.terminals();
    const [tab, leaf] = (a.paneKey ?? '').split(':');
    const byPane = tab && leaf ? terms.find((t) => t.tabId === tab && t.leafId === leaf) : undefined;
    if (byPane) return byPane.handle;
    return w.terminalHandle && terms.some((t) => t.handle === w.terminalHandle) ? w.terminalHandle : null;
  }

  async workersList(params: unknown, run: RunCtx): Promise<ToolOut> {
    const taskRef = str((params as Record<string, unknown> | undefined)?.task);
    let issueId: string | undefined;
    if (taskRef) {
      const issue = await this.svc.issue(taskRef, run.companyId);
      if (!issue) return fail(`Task ${taskRef} was not found, or it is not visible to you.`);
      issueId = issue.id;
    }
    const workers = await this.d.store.listWorkers(run.companyId, { open: true, issueId });
    const trees = await this.d.store.listWorktrees(run.companyId, { open: true, issueId });
    let agents: OrcaAgent[] | null = null;
    try { agents = await this.d.cli(await this.d.settings(run.companyId)).list(); } catch { /* states shown as unknown */ }
    const rows = workers.map((w) => ({
      workerId: w.id, task: w.issueIdentifier, source: w.source, agent: w.agentKind, model: w.model, sessionId: w.sessionId, terminalHandle: w.terminalHandle, worktree: w.worktree,
      state: agents ? agents.find((a) => a.orcaSessionId === w.sessionId)?.state ?? (w.sessionId ? 'not listed' : 'starting') : 'unknown',
      collected: w.collectedAt !== null, watchFired: w.firedAt !== null,
    }));
    const content = [
      rows.length ? rows.map((r) => `${r.task}  ${r.agent ?? '?'} ${r.model ?? ''}  session ${r.sessionId ?? '-'}  ${r.state}  ${r.worktree ?? ''}${r.collected ? '  collected' : ''}`).join('\n') : 'No open workers.',
      trees.length ? `Worktrees:\n${trees.map((x) => `${x.issueIdentifier}  ${x.path}${x.createdByPlugin ? '  (created here)' : ''}`).join('\n')}` : '',
    ].filter(Boolean).join('\n');
    return { content, data: { workers: rows, worktrees: trees.map((x) => ({ task: x.issueIdentifier, path: x.path, createdByPlugin: x.createdByPlugin })) } };
  }

  /**
   * orca_lanes: the lanes per role in order (busy or free) and today's launches against the daily limits, read only.
   * With purpose (and optionally task, reviews, data) it marks which free lanes or models fit that launch: role, data rule,
   * independence and daily limits, the same checks orca_worker_launch makes.
   */
  async lanes(params: unknown, run: RunCtx): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    const purpose = str(p.purpose), data = str(p.data) || 'code', taskRef = str(p.task), reviews = str(p.reviews);
    if (purpose && !PURPOSES.includes(purpose as Role)) return fail(`purpose must be one of ${PURPOSES.join(', ')}.`);
    if (data !== 'code' && data !== 'sensitive') return fail('data must be "code" or "sensitive".');
    const s = await this.d.settings(run.companyId);
    let agents: OrcaAgent[];
    try { agents = await this.d.cli(s).list(); } catch (e) { return fail(`The Orca CLI failed, so lane use is unknown: ${err(e)}`); }
    const now = this.d.now();
    const open = await this.d.store.listWorkers(run.companyId, { open: true });
    const counts = launchesToday(s, await this.d.store.listWorkers(run.companyId, { launchedSince: utcDayStart(now) }), now);
    const occ = occupancy(s, open, agents, now);
    const waiting = waitingByRole(await this.d.store.listWaiters(run.companyId, { open: true }), now);
    const waitingOf = (role: Role) => { const w = waiting.find((x) => x.role === role)!; return { count: w.count, oldestMs: w.oldestMs }; };
    let fitting: Set<string> | null = null;
    let pctx: PickCtx | null = null;
    if (purpose) {
      let judged: Judged = { kind: 'none' };
      if (taskRef && purpose !== 'implement' && purpose !== 'plan' && purpose !== 'detail') {
        const issue = await this.svc.issue(taskRef, run.companyId);
        if (!issue) return fail(`Task ${taskRef} was not found, or it is not visible to you.`);
        const found = await this.implementers(s, run.companyId, purpose as Role, reviews, issue, '');
        if ('error' in found) return fail(found.error);
        judged = found.unknownModel ? { kind: 'unknown' } : { kind: 'implementers', implementers: found.implementers };
      }
      fitting = new Set(allowedFor(s, purpose as Role, data, judged).map(ruleKey));
      pctx = { s, role: purpose as Role, data, judged, occ, open, agents, now, counts, limited: limitedList((params as Record<string, unknown> | null)?.limited) };
    }
    // The same verdicts auto picking uses, keyed by lane number (lanes set) or model key.
    const vs = pctx ? verdicts(pctx) : [];
    const verdictOf = (lane: number | null, key: string) => vs.find((v) => (lane !== null ? v.lane === lane : v.key === key));
    const pick = pctx ? autoPick(pctx) : null;
    const provName = (id: string) => providerOf(s, id)?.name ?? id;
    const roles = (purpose ? [purpose as Role] : [...ROLES]).map((role) => {
      const room = makeRoom(s, role, open, agents, now, counts, occ);
      const daily = s.providers.map((pr) => dailyUse(s, counts, pr.id, role)).filter((u) => u.limit > 0)
        .map((u) => ({ provider: u.provider, providerName: provName(u.provider), used: u.used, limit: u.limit, full: dailyFull(u) }));
      const entries = new Map(s.models.map((m) => [ruleKey(m), m]));
      const fits = (lane: number | null, key: string) => {
        const v = verdictOf(lane, key);
        return v ? { fits: v.fits, ...(v.why ? { why: v.why } : {}) } : undefined;
      };
      if (occ) {
        const lanes = occ[role].slots.map((x) => {
          const m = entries.get(x.model);
          const f = fits(x.n, x.model);
          return { lane: x.n, backup: x.backup, model: m?.model ?? x.model, agent: m?.agent ?? x.model.split(':')[0], provider: m?.provider ?? null, providerName: m ? provName(m.provider) : null,
            busy: x.worker ? { task: x.worker.issueIdentifier, workerId: x.worker.id } : null, ...(f ?? {}) };
        });
        return { role, lanes, daily, overflow: occ[role].overflow.length, waiting: waitingOf(role) };
      }
      const models = s.models.filter((m) => rolesOf(s, m).includes(role)).map((m) => {
        const running = open.filter((w) => inLane(w, ruleKey(m)) && isRunning(w, agents, now)).length;
        return { model: m.model, agent: m.agent, provider: m.provider, providerName: provName(m.provider), running, maxConcurrent: m.maxConcurrent ?? null, ...(fits(null, ruleKey(m)) ?? {}) };
      });
      return { role, models, daily, waiting: waitingOf(role) };
    });
    const lines: string[] = [occ
      ? 'Role lanes, in order. Leave agent and model out of orca_worker_launch and the plugin picks the first free lane that fits.'
      : 'Role lanes are not set: each model is capped by its "max at once" (company-wide, all roles together). Leave agent and model out of orca_worker_launch and the plugin picks the first model with room.'];
    if (pick) lines.push(pick.ok ? `Auto would pick now: ${pick.lane !== null ? `${roleWord(purpose as Role)} lane ${pick.lane}, ` : ''}${pick.entry.model} (${pick.entry.agent}).` : `Auto would pick nothing now. ${pick.error}`);
    for (const r of roles) {
      lines.push(`${roleWord(r.role)}:`);
      if (r.lanes) {
        if (!r.lanes.length) lines.push('  no lanes are set; launches for this role are refused');
        for (const l of r.lanes) lines.push(`  lane ${l.lane}${l.backup ? ' (backup)' : ''}  ${l.model} (${l.agent}${l.providerName ? `, ${l.providerName}` : ''})  ${l.busy ? `busy: ${l.busy.task}` : 'free'}${'fits' in l ? (l.fits ? '  fits' : `  does not fit: ${l.why}`) : ''}`);
        if (r.overflow) lines.push(`  ${r.overflow} running worker(s) without a lane (lanes changed since they started)`);
      } else {
        for (const m of r.models) lines.push(`  ${m.model} (${m.agent}, ${m.providerName})  ${m.running} running${m.maxConcurrent ? ` of ${m.maxConcurrent}` : ', no cap'}${'fits' in m ? (m.fits ? '  fits' : `  does not fit: ${m.why}`) : ''}`);
      }
      for (const d of r.daily) lines.push(`  daily limit ${d.providerName}: ${d.used} of ${d.limit} today${d.full ? ' (used up)' : ''}`);
      if (r.waiting.count) lines.push(`  waiting: ${r.waiting.count} task${r.waiting.count > 1 ? 's' : ''} queued for a lane (oldest ${age(r.waiting.oldestMs ?? 0)}); the plugin wakes them in order as lanes free`);
    }
    lines.push(`Daily limits ${RESET_TEXT}.`);
    const autoData = pick ? (pick.ok ? { agent: pick.entry.agent, model: pick.entry.model, lane: pick.lane } : { error: pick.error }) : undefined;
    return { content: lines.join('\n'), data: { lanesSet: !!occ, resets: '00:00 UTC', roles, ...(autoData ? { autoPick: autoData } : {}) } };
  }

  async worktreeRemove(params: unknown, run: RunCtx): Promise<ToolOut> {
    const wt = str((params as Record<string, unknown> | undefined)?.worktree);
    if (!wt) return fail('worktree is required (the path).');
    const row = (await this.d.store.listWorktrees(run.companyId, { open: true })).find((x) => x.path === wt || x.name === wt);
    if (!row) return fail('That worktree is not one the plugin created or tracks for a launched or watched worker in your company.');
    const t = await this.ownTask(row.issueId, run, 'remove its worktrees');
    if ('error' in t) return fail(t.error);
    const s = await this.d.settings(run.companyId);
    const cli = this.d.cli(s);
    let agents: OrcaAgent[];
    try { agents = await cli.list(); } catch (e) { return fail(`The Orca CLI failed, nothing was removed: ${err(e)}`); }
    const r = await this.removeWorktree(row, agents, s, cli, { requireClosedWorkers: false });
    return r.removed ? { content: `Removed worktree ${row.path} (branch merged into ${r.into}, clean). The local branch is kept.` } : fail(`Not removed: ${r.reason}`);
  }

  // ---- cleanup (called from the poll job) --------------------------------------------------------------------------

  private async removeWorktree(row: WorktreeRow, agents: OrcaAgent[], s: Settings, cli: OrcaCli,
    o: { requireClosedWorkers: boolean }): Promise<{ removed: true; into: string } | { removed: false; reason: string; recheckLater?: boolean }> {
    const { store, git } = { store: this.d.store, git: this.d.git(s) };
    const workers = (await store.listWorkers(row.companyId)).filter((w) => w.worktree === row.path);
    // A worktree that is already gone from disk holds nothing: stop tracking it.
    if (isAbs(row.path) && !(await git.pathExists(row.path))) {
      if (workers.some((w) => w.closedAt === null) || agents.some((a) => worktreePath(a) === row.path && a.state !== 'done')) return { removed: false, reason: 'missing on disk but a worker still points at it', recheckLater: true };
      await store.finishWorktreeRemove(row.id, 'missing_on_disk', this.d.now());
      return { removed: true, into: 'missing' };
    }
    // Read the task only when the merge rule alone can't decide (no tracked worker, or not merged).
    let taskDone: boolean | null = null;
    const isTaskDone = async () => (taskDone ??= o.requireClosedWorkers ? await this.doneLongEnough(row) : false);
    if (o.requireClosedWorkers && !workers.length && !(await isTaskDone())) return { removed: false, reason: 'no worker was launched or watched in it', recheckLater: true };
    if (o.requireClosedWorkers && workers.some((w) => w.closedAt === null)) return { removed: false, reason: 'a worker session is still open' };
    const live = agents.find((a) => worktreePath(a) === row.path && a.state !== 'done');
    if (live) return { removed: false, reason: `a worker in it is ${live.state}` };
    if ((await store.listActive(row.companyId)).some((w) => w.kind === 'worktree' && w.target === row.path)) return { removed: false, reason: 'a watch on it is still active' };
    let repoName = row.repo ?? '';
    if (!repoName) { try { const t = (await cli.worktrees()).find((x) => x.path === row.path); repoName = (await this.repoName(cli, t ?? {})) ?? ''; } catch { /* default branches */ } }
    const main = s.mainBranches[repoName] ? [s.mainBranches[repoName]!] : ['main', 'master'];
    let verdict;
    try {
      if (!(await git.isClean(row.path))) return { removed: false, reason: 'it has uncommitted or untracked changes', recheckLater: true };
      verdict = await git.mergedIntoMain(row.path, main);
    } catch (e) { return { removed: false, reason: `git could not check it (${err(e)})`, recheckLater: true }; }
    if (!verdict.merged && !(await isTaskDone())) return { removed: false, reason: verdict.reason ?? 'its branch is not merged into main', recheckLater: true };
    const how = verdict.merged ? 'merged_clean' : 'task_done_clean';
    if (!(await store.claimWorktreeRemove(row.id, this.d.now(), STALE_CLAIM_MS))) return { removed: false, reason: 'another removal is in progress' };
    try {
      await cli.worktreeRemove(row.path);
    } catch (e) {
      await store.releaseWorktreeRemove(row.id);
      return { removed: false, reason: `Orca refused the removal (${err(e)})`, recheckLater: true };
    }
    await store.finishWorktreeRemove(row.id, how, this.d.now());
    for (const w of workers) if (w.closedAt === null) await store.finishWorkerClose(w.id, 'worktree_removed', this.d.now());
    this.d.log.info('worktree removed', { task: row.issueIdentifier, path: row.path, into: verdict.into, how });
    if (verdict.merged) await this.comment(row, `Orca worktree \`${row.path}\` removed: branch merged into ${verdict.into}, clean. The local branch is kept.`);
    return { removed: true, into: verdict.into ?? 'task done' };
  }

  /** True when the worktree's task has been done or cancelled for at least DONE_TASK_GRACE_MS. Unknown or unreadable: false. */
  private async doneLongEnough(row: WorktreeRow): Promise<boolean> {
    let issue: IssueInfo | null = null;
    try { issue = (await this.svc.rowIssue(row))?.issue ?? null; } catch { return false; }
    if (!issue || !CLOSED.has(issue.status)) return false;
    const since = issue.completedAt ?? issue.updatedAt ?? null;
    return since !== null && this.d.now() - since >= DONE_TASK_GRACE_MS;
  }

  /** Called when a watch is closed by the poller. Finished: start the collect/close clock. Closed or expired: stop tracking the worker. */
  async onWatchEnded(watchId: string, outcome: string): Promise<void> {
    const now = this.d.now();
    if (outcome === 'finished') { await this.d.store.markFired(watchId, now); return; }
    if (outcome === 'closed' || outcome === 'expired') {
      for (const w of await this.d.store.listWorkers(undefined, { open: true })) if (w.watchId === watchId) await this.d.store.finishWorkerClose(w.id, `watch_${outcome}`, now);
    }
  }

  /**
   * Finished Orca sessions the plugin did not launch. Decides for every listed session; with `dry` it closes nothing.
   * A session is closed only when ALL hold: done and idle for untrackedCloseAfterHours; a terminal with a handle; its worktree under a
   * workspace root; not a kept pattern; no live session in the same worktree; worktree clean (or gone); not tracked by an active watch or open worker.
   */
  async sweepUntracked(agents: OrcaAgent[], s: Settings, o: { dry: boolean }): Promise<SweepReport> {
    const now = this.d.now();
    const report: SweepReport = { enabled: s.autoCloseUntrackedSessions, wouldClose: [], closed: [], skipped: [], counts: {} };
    const skip = (a: OrcaAgent, reason: string) => { report.skipped.push({ ...brief(a), reason }); report.counts[reason] = (report.counts[reason] ?? 0) + 1; };
    const workers = (await this.d.store.listWorkers(undefined, { open: true }));
    const watches = await this.d.store.listActive();
    const git = this.d.git(s);
    const cutoff = now - s.untrackedCloseAfterHours * HOUR;
    const roots = s.workspaceRoots.map((r) => r.replace(/\/+$/, ''));
    const keep = s.keepSessionPatterns.map((x) => x.toLowerCase());
    const cands: { a: OrcaAgent; path: string }[] = [];
    for (const a of [...agents].sort((x, y) => (x.updatedAt ?? 0) - (y.updatedAt ?? 0))) {
      const path = worktreePath(a);
      if (a.state !== 'done') { skip(a, `not done (${a.state})`); continue; }
      if (a.updatedAt === undefined) { skip(a, 'no activity time'); continue; }
      if (a.updatedAt > cutoff) { skip(a, `finished less than ${s.untrackedCloseAfterHours}h ago`); continue; }
      if (a.kind === 'chat') { skip(a, 'chat (the CLI cannot close chats)'); continue; }
      if (!path || !roots.some((r) => path.startsWith(`${r}/`))) { skip(a, 'worktree outside the workspace roots'); continue; }
      const hay = [a.title, a.paneKey, a.workspace, a.repo, path].join('\n').toLowerCase();
      const hit = keep.find((k) => hay.includes(k));
      if (hit) { skip(a, `kept (matches "${hit}")`); continue; }
      if (agents.some((b) => b.orcaSessionId !== a.orcaSessionId && worktreePath(b) === path && b.state !== 'done')) { skip(a, 'another session in the same worktree is active'); continue; }
      if (workers.some((w) => w.sessionId === a.orcaSessionId || w.worktree === path) || watches.some((w) => w.target === a.orcaSessionId || w.target === path)) { skip(a, 'tracked by the plugin (watch or open worker)'); continue; }
      cands.push({ a, path });
    }
    const dirty = new Map<string, string | null>();
    const checked: { a: OrcaAgent; path: string }[] = [];
    for (const c of cands) {
      if (!dirty.has(c.path)) {
        try { dirty.set(c.path, !(await git.pathExists(c.path)) || (await git.isClean(c.path)) ? null : 'worktree has uncommitted or untracked changes'); }
        catch (e) { dirty.set(c.path, `git could not check the worktree (${err(e)})`); }
      }
      const why = dirty.get(c.path);
      if (why) skip(c.a, why); else checked.push(c);
    }
    let terms: TerminalRow[] | null = null;
    let cli: OrcaCli | null = null;
    for (const c of checked) {
      try {
        cli ??= this.d.cli(s);
        terms ??= await cli.terminals();
      } catch (e) { skip(c.a, `terminal list failed (${err(e)})`); continue; }
      const [tab, leaf] = (c.a.paneKey ?? '').split(':');
      const handle = tab && leaf ? terms.find((t) => t.tabId === tab && t.leafId === leaf)?.handle : undefined;
      if (!handle) { skip(c.a, 'no terminal handle (not open as a terminal)'); continue; }
      if (report.wouldClose.length >= s.untrackedCloseBatch) { skip(c.a, 'over this minute\'s batch limit'); continue; }
      report.wouldClose.push({ ...brief(c.a), handle, reason: 'done, idle, clean, untracked' });
      if (o.dry || !s.autoCloseUntrackedSessions) continue;
      try {
        await cli.closeTerminal(handle);
        report.closed.push(c.a.orcaSessionId);
        this.d.log.info('untracked session closed', { session: c.a.orcaSessionId, worktree: c.path, title: c.a.title ?? null });
      } catch (e) { this.d.log.warn('closing an untracked session failed; retried next tick', { session: c.a.orcaSessionId, error: err(e) }); }
    }
    return report;
  }

  /** Session and worktree cleanup for one tick. Needs the Orca agent list from this tick. */
  async cleanup(agents: OrcaAgent[], first?: Settings): Promise<void> {
    if (this.cleaning) return;
    this.cleaning = true;
    try {
      if (first?.autoCloseUntrackedSessions) {
        try { await this.sweepUntracked(agents, first, { dry: false }); }
        catch (e) { this.d.log.warn('untracked session sweep failed; retried next tick', { error: err(e) }); }
      }
      const now = this.d.now();
      const sCache = new Map<string, Settings>();
      const settings = async (c: string) => { let s = sCache.get(c); if (!s) { s = await this.d.settings(c); sCache.set(c, s); } return s; };
      const all = await this.d.store.listWorkers(undefined);
      const open = all.filter((w) => w.closedAt === null);
      const active = await this.d.store.listActive();
      for (const w of open) {
        try {
          const s = await settings(w.companyId);
          const a = this.bindSession(w, agents, all);
          if (a && !w.sessionId) { w.sessionId = a.orcaSessionId; await this.d.store.updateWorker(w.id, { sessionId: a.orcaSessionId }); }
          if (a && !w.worktree) { const p = worktreePath(a); if (p) { w.worktree = p; await this.d.store.updateWorker(w.id, { worktree: p }); } }
          if (a && w.worktree && isAbs(w.worktree)) {
            await this.d.store.upsertWorktree({ id: this.d.uuid(), companyId: w.companyId, issueId: w.issueId, issueIdentifier: w.issueIdentifier, agentId: w.agentId, repo: a.repo ?? null, name: a.workspace ?? null, path: w.worktree,
              createdByPlugin: false, createdAt: now, nextCheckAt: null, removingAt: null, removedAt: null, removeReason: null });
          }
          if (w.sessionId && !a) {
            const miss = w.missCount + 1;
            if (miss >= s.finishedAfterChecks) await this.d.store.finishWorkerClose(w.id, 'gone', now);
            else await this.d.store.updateWorker(w.id, { missCount: miss });
            continue;
          }
          // A launch Orca never started (no session was ever bound) holds nothing; drop it once it is clearly dead.
          if (!a && !w.sessionId && now - w.launchedAt >= NEVER_STARTED_MS) { await this.d.store.finishWorkerClose(w.id, 'never_started', now); continue; }
          if (a && w.missCount) await this.d.store.updateWorker(w.id, { missCount: 0 });
          // Superseded: the worker finished and was reported, and the agent has since launched another worker for the same task and role.
          // Its record would otherwise stay open while the newer worker's watch on the same worktree is active.
          if (a && a.state !== 'working' && w.firedAt !== null && supersededBy(w, all)) {
            if (s.autoCloseSessions) await this.closeWorker(w, a, this.d.cli(s), 'superseded');
            else await this.d.store.finishWorkerClose(w.id, 'superseded', now);
            continue;
          }
          if (!a || !s.autoCloseSessions || a.state !== 'done' || w.firedAt === null) continue;
          if (active.some((x) => x.id === w.watchId || (x.issueId === w.issueId && (x.target === w.sessionId || x.target === w.worktree)))) continue;
          const waited = now - w.firedAt;
          if (w.collectedAt === null && waited < s.closeAfterHours * HOUR) continue;
          await this.closeWorker(w, a, this.d.cli(s), w.collectedAt !== null ? 'auto_collected' : 'auto_timeout');
        } catch (e) { this.d.log.warn('session cleanup failed; retried next tick', { task: w.issueIdentifier, error: err(e) }); }
      }

      let removed = 0;
      for (const row of await this.d.store.listWorktrees(undefined, { open: true })) {
        if (removed >= MAX_REMOVALS_PER_TICK) break;
        if (row.removingAt !== null && now - row.removingAt < STALE_CLAIM_MS) continue;
        if (row.nextCheckAt !== null && row.nextCheckAt > now) continue;
        try {
          const s = await settings(row.companyId);
          if (!s.autoRemoveMergedWorktrees) continue;
          const r = await this.removeWorktree(row, agents, s, this.d.cli(s), { requireClosedWorkers: true });
          if (r.removed) removed++;
          else if (r.recheckLater) await this.d.store.deferWorktree(row.id, now + RECHECK_MS);
        } catch (e) { this.d.log.warn('worktree cleanup failed; retried later', { task: row.issueIdentifier, error: err(e) }); await this.d.store.deferWorktree(row.id, now + RECHECK_MS); }
      }
    } finally { this.cleaning = false; }
  }
}

export interface SweepReport {
  enabled: boolean;
  wouldClose: { session: string; title: string | null; worktree: string | null; handle: string; reason: string }[];
  closed: string[];
  skipped: { session: string; title: string | null; worktree: string | null; reason: string }[];
  counts: Record<string, number>;
}
const brief = (a: OrcaAgent) => ({ session: a.orcaSessionId, title: a.title ?? null, worktree: worktreePath(a) });

/** A newer launched worker for the same task and role, launched after this one's watch fired (the agent saw the result and moved on). */
export function supersededBy(w: WorkerRow, all: WorkerRow[]): WorkerRow | null {
  if (w.source !== 'launched' || w.firedAt === null) return null;
  const role = workerRole(w);
  return all.find((x) => x.id !== w.id && x.source === 'launched' && x.companyId === w.companyId && x.issueId === w.issueId
    && workerRole(x) === role && x.launchedAt > w.firedAt! && x.closeReason !== 'launch_failed') ?? null;
}

export function blankWorker(o: Partial<WorkerRow> & Pick<WorkerRow, 'id' | 'companyId' | 'issueId' | 'issueIdentifier' | 'agentId' | 'source' | 'launchedAt'>): WorkerRow {
  return { runId: null, agentKind: null, model: null, rule: null, dataClass: null, purpose: null, provider: null, reviewsWorkerId: null, reviewsIssueId: null, handoffAt: null, lane: null, autoReview: null, loop: null, worktree: null, repo: null, terminalHandle: null, sessionId: null, watchId: null,
    collectedAt: null, firedAt: null, missCount: 0, closingAt: null, closedAt: null, closeReason: null, ...o };
}

/** `limited`: provider ids (array or comma-separated) the caller reports as usage-limited now. */
function limitedList(v: unknown): string[] {
  const a = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return a.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase()).filter(Boolean);
}
