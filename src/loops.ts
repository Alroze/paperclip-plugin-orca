// The Orca bridge page's "Check loops" section (0.19.1): each loop with its steps, current phase, rounds, plan progress and
// result. A loop is the chain of workers on one task and plan file. Reads the worker table and plan files; no Orca CLI call.
import { PLAN_ROUNDS, planItems, readLoop, realFiles, type LoopSpec } from './loop.ts';
import type { OrcaService } from './service.ts';
import type { WorkerRow } from './store.ts';
import { subagentView, type SubagentView } from './issue-view.ts';
import { workerSubagents, type Roots } from './usage/transcripts.ts';

export interface LoopStepView {
  workerId: string; phase: LoopSpec['phase']; round: number; planRound: number; purpose: string | null; model: string | null; provider: string | null;
  launchedAt: number; closedAt: number | null; state: LoopSpec['state']; outcome: string | null; note: string | null;
  /** 0.22.1: Claude sub-agents of a build round. */
  subagents?: SubagentView[];
}
export type LoopStatus = 'planning' | 'plan_review' | 'building' | 'checking' | 'in_review' | 'stopped' | 'launch_failed' | 'task_closed' | 'lost';
export interface LoopView {
  key: string; issueIdentifier: string; issueId: string; worktree: string | null; plan: string; checks: string;
  startedAt: number; updatedAt: number; maxRounds: number; round: number; status: LoopStatus; statusText: string;
  planItems: { total: number; open: number } | null; steps: LoopStepView[];
}
export interface LoopsView { generatedAt: number; loops: LoopView[]; counts: Record<'running' | 'green' | 'stopped', number> }

const WINDOW_MS = 48 * 3_600_000;
const PHASE_WORD: Record<LoopSpec['phase'], string> = { plan: 'approach', detail: 'plan detail', planReview: 'plan review', build: 'build' };

function statusOf(last: LoopStepView, spec: LoopSpec, reviewOpen: boolean): { status: LoopStatus; text: string } {
  if (last.state === 'checking') return { status: 'checking', text: `running checks after round ${last.round} of ${spec.maxRounds}` };
  if (last.state === 'pending') {
    if (last.closedAt !== null) return { status: 'lost', text: `${PHASE_WORD[last.phase]} worker closed without a loop step` };
    if (last.phase === 'plan') return { status: 'planning', text: `planning the approach (attempt ${last.planRound} of ${PLAN_ROUNDS})` };
    if (last.phase === 'detail') return { status: 'planning', text: `detailing the plan (attempt ${last.planRound} of ${PLAN_ROUNDS})` };
    if (last.phase === 'planReview') return { status: 'plan_review', text: 'independent plan review' };
    return { status: 'building', text: `implementation round ${last.round} of ${spec.maxRounds}` };
  }
  switch (last.outcome) {
    case 'green': return { status: 'in_review', text: `checks green in round ${last.round}${reviewOpen ? '; code review running' : '; handed to the code review'}` };
    case 'stopped': return { status: 'stopped', text: last.note ?? 'stopped' };
    case 'launch_failed': return { status: 'launch_failed', text: `next step could not launch: ${last.note ?? 'unknown reason'}` };
    case 'task_closed': return { status: 'task_closed', text: 'task closed' };
    default: return { status: 'lost', text: 'no next step recorded' };
  }
}

export async function loopsView(svc: OrcaService, companyId: string, roots?: Roots): Promise<LoopsView> {
  const now = svc.d.now();
  const files = svc.d.files ?? realFiles;
  const all = await svc.d.store.listWorkers(companyId);
  const groups = new Map<string, { rows: { w: WorkerRow; l: LoopSpec }[] }>();
  for (const w of all) {
    const l = readLoop(w.loop);
    if (!l) continue;
    const key = `${w.issueId}|${w.worktree ?? ''}|${l.plan}`;
    const g = groups.get(key) ?? { rows: [] };
    g.rows.push({ w, l });
    groups.set(key, g);
  }
  const loops: LoopView[] = [];
  for (const [key, g] of groups) {
    g.rows.sort((a, b) => a.w.launchedAt - b.w.launchedAt);
    const lastRow = g.rows[g.rows.length - 1]!;
    const updatedAt = Math.max(...g.rows.map((x) => x.w.closedAt ?? x.w.launchedAt), lastRow.l.checkingAt ?? 0);
    if (updatedAt < now - WINDOW_MS) continue;
    const steps: LoopStepView[] = g.rows.map(({ w, l }) => ({ workerId: w.id, phase: l.phase, round: l.round, planRound: l.planRound, purpose: w.purpose, model: w.model, provider: w.provider,
      launchedAt: w.launchedAt, closedAt: w.closedAt, state: l.state, outcome: l.outcome ?? null, note: l.note ?? null }));
    const last = steps[steps.length - 1]!;
    const reviewOpen = all.some((x) => x.purpose === 'review' && !x.loop && x.reviewsWorkerId === last.workerId && x.closedAt === null);
    const st = statusOf(last, lastRow.l, reviewOpen);
    const running = ['planning', 'plan_review', 'building', 'checking'].includes(st.status);
    let items: LoopView['planItems'] = null;
    if (lastRow.w.worktree && (running || st.status === 'stopped')) {
      try { items = planItems(await files.read(`${lastRow.w.worktree}/${lastRow.l.plan}`)); } catch { items = null; }
    }
    loops.push({ key, issueIdentifier: lastRow.w.issueIdentifier, issueId: lastRow.w.issueId, worktree: lastRow.w.worktree, plan: lastRow.l.plan, checks: lastRow.l.checks,
      startedAt: g.rows[0]!.w.launchedAt, updatedAt, maxRounds: lastRow.l.maxRounds, round: lastRow.l.phase === 'build' ? lastRow.l.round : 0, status: st.status, statusText: st.text, planItems: items, steps });
  }
  // Build rounds of Claude workers may run sub-agents (0.22.0); a failed read leaves the rest of the page as it is.
  try {
    const byId = new Map(all.map((w) => [w.id, w]));
    const build = loops.flatMap((l) => l.steps).filter((s) => s.phase === 'build').map((s) => byId.get(s.workerId)!).filter(Boolean);
    const subs = build.length ? workerSubagents(build, roots) : new Map();
    for (const l of loops) for (const s of l.steps) { const x = subs.get(s.workerId); if (x) s.subagents = x.map((y: Parameters<typeof subagentView>[0]) => subagentView(y, now)); }
  } catch (e) { svc.d.log.warn('sub-agent read failed', { error: String(e instanceof Error ? e.message : e).slice(0, 300) }); }
  const rank = (s: LoopStatus) => (['planning', 'plan_review', 'building', 'checking'].includes(s) ? 0 : s === 'stopped' || s === 'launch_failed' || s === 'lost' ? 1 : 2);
  loops.sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt);
  const counts = { running: 0, green: 0, stopped: 0 };
  for (const l of loops) { if (rank(l.status) === 0) counts.running++; else if (l.status === 'in_review') counts.green++; else if (l.status !== 'task_closed') counts.stopped++; }
  return { generatedAt: now, loops, counts };
}
