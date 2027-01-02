// The "Orca" tab on the task page: the Orca work of one task, from the plugin's own worker and watch records. Read only.
// One `orca agent list` (best effort) says which open workers are working now; nothing is written, nothing is launched.
import { isRunning, workerRole } from './capacity.ts';
import { ROLE_LABELS, type RoleKey } from './lanes.ts';
import type { OrcaAgent } from './orca.ts';
import type { OrcaService } from './service.ts';
import type { WatchRow, WorkerRow } from './store.ts';
import type { UsageStore } from './usage/store.ts';
import { workerUsage, type WorkerUsage } from './usage/view.ts';
import { workerSubagents, type Roots, type SubagentInfo } from './usage/transcripts.ts';

export const HISTORY_LIMIT = 50;
const LINK_LIMIT = 50;

/** Keys and tokens never leave the plugin: sk-… / ghp_… style keys, Bearer tokens, key=value secrets. */
export function redact(text: string | null | undefined, max = 200): string | null {
  if (text === null || text === undefined) return null;
  const clean = String(text)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\b(?:ghp|gho|ghs|github_pat|xox[abprs]|glpat)[-_][A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export interface OrcaWorkerView {
  id: string; role: RoleKey; roleLabel: string;
  agent: string | null; model: string | null; provider: string | null; lane: number | null;
  /** Orca state when known (working, done, starting, not listed), else null. */
  state: string | null;
  /** The watch's last seen Orca state, when the worker is watched. */
  status: string | null;
  worktree: string | null; terminal: string | null; session: string | null;
  launchedAt: number;
  /** Fired (the watch saw it finish) or closed; null while running. */
  finishedAt: number | null;
  closedAt: number | null;
  /** Milliseconds from launch to finish (or to now while running). */
  durationMs: number;
  closeReason: string | null;
  source: WorkerRow['source'];
  /** Tokens and cost as Usage Pricing reported them; absent when the usage could not be read. */
  usage?: WorkerUsage;
  /** 0.22.1: the worker's Claude sub-agents (task, status, tokens, short final message); absent when it ran none. */
  subagents?: SubagentView[];
}
export interface SubagentView {
  id: string; description: string | null; model: string | null;
  /** finished; working (activity in the last 10 minutes); stopped (no activity since, not marked finished). */
  state: 'finished' | 'working' | 'stopped';
  startedAt: number | null; lastAt: number | null; requests: number; input: number; cached: number; output: number;
  final: string | null;
}
const SUB_IDLE_MS = 10 * 60_000;
/** Shortened and redacted for the page: the task line, the state, tokens and at most 300 characters of the final reply. */
export function subagentView(x: SubagentInfo, now: number): SubagentView {
  const state = x.finished ? 'finished' : x.lastAt !== null && now - x.lastAt < SUB_IDLE_MS ? 'working' : 'stopped';
  return { id: redact(x.id, 40)!, description: redact(x.description, 120), model: redact(x.model, 80), state, startedAt: x.startedAt, lastAt: x.lastAt,
    requests: x.requests, input: x.input, cached: x.cached, output: x.output, final: redact(x.final, 300) };
}
export interface ReviewLinkView {
  /** `reviewed-by`: another task's worker reviews this task. `reviews`: this task's worker reviews another task. */
  direction: 'reviewed-by' | 'reviews';
  /** The other task; identifier null when it could not be read (private or gone). */
  issueId: string; identifier: string | null;
  role: RoleKey; roleLabel: string; model: string | null; provider: string | null; agent: string | null;
  launchedAt: number; closeReason: string | null; open: boolean;
}
export interface IssueOrcaView {
  issueId: string; generatedAt: number;
  /** False when the task could not be read: nothing is shown for it. */
  visible: boolean;
  cli: { ok: boolean; error: string | null };
  /** Running now. */
  activeCount: number;
  /** Open, finished, waiting to be collected and closed. */
  waitingCount: number;
  finishedCount: number;
  /** Lanes the active workers hold: "Development lane 1" ... */
  lanes: string[];
  active: OrcaWorkerView[];
  history: OrcaWorkerView[];
  historyTruncated: boolean;
  reviews: ReviewLinkView[];
}

const roleKey = (w: WorkerRow): RoleKey => workerRole(w) ?? 'none';

function view(w: WorkerRow, state: string | null, status: string | null, now: number): OrcaWorkerView {
  const finishedAt = w.firedAt !== null && w.firedAt >= w.launchedAt ? w.firedAt : w.closedAt;
  const role = roleKey(w);
  return {
    id: w.id, role, roleLabel: ROLE_LABELS[role], agent: redact(w.agentKind, 60), model: redact(w.model, 120), provider: redact(w.provider, 60), lane: w.lane,
    state, status: redact(status, 120), worktree: redact(w.worktree, 300), terminal: redact(w.terminalHandle, 80), session: redact(w.sessionId, 80),
    launchedAt: w.launchedAt, finishedAt, closedAt: w.closedAt, durationMs: Math.max(0, (finishedAt ?? now) - w.launchedAt),
    closeReason: redact(w.closeReason, 60), source: w.source,
  };
}

function stateOf(w: WorkerRow, agents: OrcaAgent[] | null, now: number): string | null {
  if (!agents) return null;
  const a = w.sessionId ? agents.find((x) => x.orcaSessionId === w.sessionId) : undefined;
  if (a) return a.state;
  return w.sessionId ? 'not listed' : (isRunning(w, agents, now) ? 'starting' : 'not listed');
}

/** Pure part. `open` = this task's open workers, `closed` = its newest closed ones, `reviewers` = other tasks' workers judging it. */
export function buildIssueView(a: {
  issueId: string; now: number; open: WorkerRow[]; closed: WorkerRow[]; reviewers: WorkerRow[];
  agents: OrcaAgent[] | null; cliError: string | null; watches: WatchRow[];
  /** Identifier by task id, for the tasks on the other side of a review link. */
  identifiers: Map<string, string | null>;
}): IssueOrcaView {
  const { now } = a;
  const watchOf = (w: WorkerRow) => (w.watchId ? a.watches.find((x) => x.id === w.watchId) : undefined);
  const openViews = a.open
    .sort((x, y) => x.launchedAt - y.launchedAt)
    .map((w) => ({ w, running: a.agents ? isRunning(w, a.agents, now) : w.firedAt === null, v: view(w, stateOf(w, a.agents, now), watchOf(w)?.lastState ?? null, now) }));
  const active = openViews.filter((x) => x.running).map((x) => x.v);
  const waiting = openViews.filter((x) => !x.running).map((x) => x.v);
  const history = [...waiting, ...a.closed.slice(0, HISTORY_LIMIT).map((w) => view(w, null, null, now))]
    .sort((x, y) => y.launchedAt - x.launchedAt);
  const lanes = active.filter((v) => v.lane !== null).map((v) => `${v.roleLabel} lane ${v.lane}`);
  const link = (w: WorkerRow, direction: ReviewLinkView['direction'], issueId: string): ReviewLinkView => {
    const role = roleKey(w);
    return { direction, issueId, identifier: redact(a.identifiers.get(issueId) ?? null, 40), role, roleLabel: ROLE_LABELS[role], model: redact(w.model, 120), provider: redact(w.provider, 60), agent: redact(w.agentKind, 60), launchedAt: w.launchedAt, closeReason: redact(w.closeReason, 60), open: w.closedAt === null };
  };
  const seen = new Set<string>();
  const reviews: ReviewLinkView[] = [];
  for (const w of a.reviewers) if (!seen.has(w.id)) { seen.add(w.id); reviews.push(link(w, 'reviewed-by', w.issueId)); }
  for (const w of [...a.open, ...a.closed]) if (w.reviewsIssueId && w.reviewsIssueId !== a.issueId && !seen.has(w.id)) { seen.add(w.id); reviews.push(link(w, 'reviews', w.reviewsIssueId)); }
  reviews.sort((x, y) => y.launchedAt - x.launchedAt);
  return {
    issueId: a.issueId, generatedAt: now, visible: true, cli: { ok: a.agents !== null, error: a.cliError },
    activeCount: active.length, waitingCount: waiting.length, finishedCount: a.closed.length, lanes, active, history,
    historyTruncated: a.closed.length >= HISTORY_LIMIT, reviews,
  };
}

const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);
export const emptyIssueView = (issueId: string, now: number, visible: boolean): IssueOrcaView => ({
  issueId, generatedAt: now, visible, cli: { ok: true, error: null }, activeCount: 0, waitingCount: 0, finishedCount: 0, lanes: [], active: [], history: [], historyTruncated: false, reviews: [],
});

/** Reads the task (the host decides what the plugin may see), then its workers; company scoped, bounded, indexed. */
export async function issueOrca(svc: OrcaService, companyId: string, issueId: string, usage?: UsageStore, roots?: Roots): Promise<IssueOrcaView> {
  const d = svc.d;
  const now = d.now();
  const issue = await svc.issue(issueId, companyId);
  if (!issue || issue.id !== issueId) return emptyIssueView(issueId, now, false);
  const [open, closed, reviewers, watches] = await Promise.all([
    d.store.listWorkers(companyId, { issueId, open: true }),
    d.store.listWorkers(companyId, { issueId, closed: true, newestFirst: true, limit: HISTORY_LIMIT }),
    d.store.listWorkers(companyId, { reviewsIssueId: issueId, newestFirst: true, limit: LINK_LIMIT }),
    d.store.listActive(companyId, issueId),
  ]);
  let agents: OrcaAgent[] | null = null;
  let cliError: string | null = null;
  if (open.length) { try { agents = await d.cli(await d.settings(companyId)).list(); } catch (e) { cliError = err(e); } } else agents = [];
  const identifiers = new Map<string, string | null>();
  for (const w of reviewers) identifiers.set(w.issueId, w.issueIdentifier);
  for (const w of [...open, ...closed]) if (w.reviewsIssueId && w.reviewsIssueId !== issueId && !identifiers.has(w.reviewsIssueId)) identifiers.set(w.reviewsIssueId, (await svc.issue(w.reviewsIssueId, companyId))?.identifier ?? null);
  const view = buildIssueView({ issueId, now, open, closed: closed.filter((w) => !open.some((o) => o.id === w.id)), reviewers: reviewers.filter((w) => w.issueId !== issueId), agents, cliError, watches, identifiers });
  const workers = [...open, ...closed];
  if (usage && workers.length) {
    // A failed usage read leaves the rest of the tab as it is.
    try {
      const rows = await usage.list(companyId, { since: 0, workerIds: workers.map((w) => w.id) });
      const byId = new Map(workers.map((w) => [w.id, w]));
      for (const v of [...view.active, ...view.history]) v.usage = workerUsage(byId.get(v.id)!, rows);
    } catch (e) { d.log.warn('usage read failed', { error: err(e) }); }
  }
  if (workers.length) {
    try {
      const subs = workerSubagents(workers, roots);
      for (const v of [...view.active, ...view.history]) { const s = subs.get(v.id); if (s) v.subagents = s.map((x) => subagentView(x, now)); }
    } catch (e) { d.log.warn('sub-agent read failed', { error: err(e) }); }
  }
  return view;
}

/** Task side panel availability: the "Orca" tab is offered for every task the plugin can read (also one without Orca work, so it can be opened). Reads only. */
export async function issueAvailable(svc: OrcaService, companyId: string, issueId: string): Promise<{ available: boolean }> {
  if (!companyId || !issueId) return { available: false };
  const issue = await svc.issue(issueId, companyId);
  return { available: !!issue && issue.id === issueId };
}

export const AVAILABILITY_ROUTE_KEY = 'issue-orca-available';
