import { DEFAULTS, type Settings } from '../src/config.ts';
import type { ChecksResult } from '../src/loop.ts';
import type { Progress } from '../src/detect.ts';
import type { OrcaAgent } from '../src/orca.ts';
import { OrcaService, type Deps, type IssueInfo, type RunCtx } from '../src/service.ts';
import type { CapacityChangeRow, CapacityOverlay, NewWaiter, NewWatch, Store, WaiterRow, WatchRow, WorkerPatch, WorkerQuery, WorkerRow, WorktreeRow } from '../src/store.ts';
import type { OrcaCli, TerminalRow, WorktreeRow as OrcaWorktree } from '../src/cli.ts';
import type { Git } from '../src/git.ts';
import type { AttestationRow, Head, SigningKey } from '../src/attest.ts';

export const COMPANY = '11111111-1111-4111-8111-111111111111';
export const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
export const AGENT = 'aaaaaaaa-0000-4000-8000-000000000001';
export const OTHER_AGENT = 'aaaaaaaa-0000-4000-8000-000000000002';
export const ISSUE = 'cccccccc-0000-4000-8000-000000000001';
export const SESSION = '3567d36c-fb37-48de-9cb8-be66e50195c2';
export const WORKTREE = '/home/paperclip/orca/workspaces/paperclip/alr744';
export const RUN: RunCtx = { agentId: AGENT, runId: 'dddddddd-0000-4000-8000-000000000001', companyId: COMPANY };

export const worker = (over: Partial<OrcaAgent> = {}): OrcaAgent => ({
  orcaSessionId: SESSION, agent: 'claude', state: 'working', workspace: 'alr744',
  worktreeId: `70da4ef6-3fc3-49b7-a83d-19c12adf954f::${WORKTREE}`, kind: 'terminal', paneKey: 'tab:leaf', repo: 'paperclip', updatedAt: 1_000_000, lastAssistantMessage: 'All done.', ...over,
});

export class MemStore implements Store {
  rows: WatchRow[] = [];
  n = 0;
  async upsert(w: NewWatch, id: string, nowMs: number) {
    const hit = this.rows.find((r) => r.status === 'active' && r.companyId === w.companyId && r.issueId === w.issueId && r.target === w.target);
    if (hit) { Object.assign(hit, { agentId: w.agentId, runId: w.runId, verify: w.verify, createdAt: nowMs, missCount: 0, notWorkingCount: 0, lastState: null }); return { id: hit.id, refreshed: true }; }
    this.rows.push({ ...w, id, sessionId: w.kind === 'session' ? w.target : null, worktree: w.kind === 'worktree' ? w.target : null, createdAt: nowMs, lastState: null, missCount: 0, notWorkingCount: 0, status: 'active', finishedAt: null, outcome: null });
    return { id, refreshed: false };
  }
  async get(companyId: string, id: string) { return this.rows.find((r) => r.companyId === companyId && r.id === id) ?? null; }
  async listActive(companyId?: string, issueId?: string) { return this.rows.filter((r) => r.status === 'active' && (!companyId || r.companyId === companyId) && (!issueId || r.issueId === issueId)); }
  async progress(id: string, p: Progress) { const r = this.rows.find((x) => x.id === id && x.status === 'active'); if (r) Object.assign(r, { lastState: p.lastState, missCount: p.missCount, notWorkingCount: p.notWorkingCount }); }
  async close(id: string, status: WatchRow['status'], outcome: string, nowMs: number, lastState?: string) {
    const r = this.rows.find((x) => x.id === id && x.status === 'active');
    if (!r) return false;
    Object.assign(r, { status, outcome, finishedAt: nowMs, lastState: lastState ?? r.lastState });
    return true;
  }
  async reopen(id: string) { const r = this.rows.find((x) => x.id === id); if (r) Object.assign(r, { status: 'active', outcome: null, finishedAt: null }); }

  workers: WorkerRow[] = [];
  trees: WorktreeRow[] = [];
  async insertWorker(w: WorkerRow) { this.workers.push({ ...w }); }
  async listWorkers(companyId: string | undefined, o: WorkerQuery = {}) {
    let r = this.workers.filter((w) => (!companyId || w.companyId === companyId) && (!o.issueId || w.issueId === o.issueId) && (!o.open || w.closedAt === null) && (!o.closed || w.closedAt !== null)
      && (!o.reviewsIssueId || w.reviewsIssueId === o.reviewsIssueId)
      && (o.launchedSince === undefined || w.launchedAt >= o.launchedSince) && (o.activeSince === undefined || w.closedAt === null || w.closedAt >= o.activeSince));
    if (o.newestFirst) r = [...r].sort((a, b) => b.launchedAt - a.launchedAt);
    return o.limit ? r.slice(0, o.limit) : r;
  }
  async updateWorker(id: string, patch: WorkerPatch) { Object.assign(this.workers.find((w) => w.id === id)!, patch); }
  async claimWorkerClose(id: string, nowMs: number, staleMs: number) {
    const w = this.workers.find((x) => x.id === id);
    if (!w || w.closedAt !== null || (w.closingAt !== null && w.closingAt >= nowMs - staleMs)) return false;
    w.closingAt = nowMs; return true;
  }
  async finishWorkerClose(id: string, reason: string, nowMs: number) { Object.assign(this.workers.find((w) => w.id === id)!, { closedAt: nowMs, closeReason: reason, closingAt: null }); }
  async releaseWorkerClose(id: string) { const w = this.workers.find((x) => x.id === id); if (w && w.closedAt === null) w.closingAt = null; }
  async markFired(watchId: string, nowMs: number) { for (const w of this.workers) if (w.watchId === watchId && w.closedAt === null) w.firedAt = nowMs; }
  async upsertWorktree(w: WorktreeRow) {
    const hit = this.trees.find((t) => t.companyId === w.companyId && t.path === w.path && t.removedAt === null);
    if (hit) return hit;
    this.trees.push({ ...w }); return w;
  }
  async listWorktrees(companyId: string | undefined, o: { open?: boolean; issueId?: string } = {}) {
    return this.trees.filter((t) => (!companyId || t.companyId === companyId) && (!o.issueId || t.issueId === o.issueId) && (!o.open || t.removedAt === null));
  }
  async deferWorktree(id: string, nextCheckMs: number) { this.trees.find((t) => t.id === id)!.nextCheckAt = nextCheckMs; }
  async claimWorktreeRemove(id: string, nowMs: number, staleMs: number) {
    const t = this.trees.find((x) => x.id === id);
    if (!t || t.removedAt !== null || (t.removingAt !== null && t.removingAt >= nowMs - staleMs)) return false;
    t.removingAt = nowMs; return true;
  }
  async finishWorktreeRemove(id: string, reason: string, nowMs: number) { Object.assign(this.trees.find((t) => t.id === id)!, { removedAt: nowMs, removeReason: reason, removingAt: null }); }
  async releaseWorktreeRemove(id: string) { const t = this.trees.find((x) => x.id === id); if (t && t.removedAt === null) t.removingAt = null; }

  waiters: WaiterRow[] = [];
  async upsertWaiter(w: NewWaiter, id: string, nowMs: number) {
    const hit = this.waiters.find((x) => x.closedAt === null && x.companyId === w.companyId && x.issueId === w.issueId && x.purpose === w.purpose);
    const { expiresAt, ...rest } = w;
    if (hit) { Object.assign(hit, rest, { updatedAt: nowMs, wokenAt: null }); return { id: hit.id, refreshed: true, wakeCount: hit.wakeCount }; }
    this.waiters.push({ ...rest, expiresAt, id, createdAt: nowMs, updatedAt: nowMs, wokenAt: null, wakeCount: 0, closedAt: null, closeReason: null });
    return { id, refreshed: false, wakeCount: 0 };
  }
  async listWaiters(companyId: string | undefined, o: { open?: boolean } = {}) {
    return this.waiters.filter((x) => (!companyId || x.companyId === companyId) && (!o.open || x.closedAt === null)).sort((a, b) => a.createdAt - b.createdAt).map((x) => ({ ...x }));
  }
  async markWaiterWoken(id: string, nowMs: number, count: number) {
    const x = this.waiters.find((y) => y.id === id);
    if (!x || x.closedAt !== null || x.wakeCount !== count) return false;
    x.wokenAt = nowMs; x.wakeCount++; return true;
  }
  async clearWaiterWoken(id: string) { const x = this.waiters.find((y) => y.id === id); if (x && x.closedAt === null) x.wokenAt = null; }
  async closeWaiter(id: string, reason: string, nowMs: number) {
    const x = this.waiters.find((y) => y.id === id && y.closedAt === null);
    if (!x) return false;
    x.closedAt = nowMs; x.closeReason = reason; return true;
  }
  async closeWaitersFor(companyId: string, issueId: string, purpose: string, reason: string, nowMs: number) {
    let n = 0;
    for (const x of this.waiters) if (x.closedAt === null && x.companyId === companyId && x.issueId === issueId && x.purpose === purpose) { x.closedAt = nowMs; x.closeReason = reason; n++; }
    return n;
  }

  overlay = new Map<string, CapacityOverlay>();
  changes: CapacityChangeRow[] = [];
  async getCapacityOverlay(companyId: string) { const o = this.overlay.get(companyId); return o ? JSON.parse(JSON.stringify(o)) as CapacityOverlay : null; }
  async putCapacityOverlay(companyId: string, expected: number, o: Pick<CapacityOverlay, 'baseHash' | 'lanes' | 'maxConcurrent'>, _nowMs?: number) {
    const cur = this.overlay.get(companyId);
    if ((cur?.version ?? 0) !== expected) return false;
    this.overlay.set(companyId, { version: expected + 1, ...JSON.parse(JSON.stringify(o)) });
    return true;
  }
  async insertCapacityChange(c: CapacityChangeRow) { this.changes.push({ ...c }); }
  launches = new Map<string, Head>(); attestations: AttestationRow[] = []; key: SigningKey | null = null;
  async putReviewLaunch(_c: string, workerId: string, head: Head) { if (!this.launches.has(workerId)) this.launches.set(workerId, { ...head }); }
  async getReviewLaunch(workerId: string) { return this.launches.get(workerId) ?? null; }
  async insertAttestation(a: AttestationRow) { if (this.attestations.some((x) => x.workerId === a.workerId)) return false; this.attestations.push({ ...a }); return true; }
  async listAttestations(companyId: string, o: { issueId?: string; sha?: string }) { return this.attestations.filter((a) => a.companyId === companyId && (!o.issueId || a.issueId === o.issueId) && (!o.sha || a.sha === o.sha)).sort((a, b) => b.createdAt - a.createdAt); }
  async signingKey(fresh: SigningKey) { this.key ??= fresh; return this.key; }
  async markCapacityCommented(id: string) { const c = this.changes.find((x) => x.id === id); if (c) c.commented = true; }
  async listCapacityChanges(companyId: string, limit: number) { return this.changes.filter((c) => c.companyId === companyId).sort((a, b) => b.at - a.at).slice(0, limit); }
  async lastCapacityChange(companyId: string, tool: string, target: string) { return this.changes.filter((c) => c.companyId === companyId && c.tool === tool && c.target === target).sort((a, b) => b.at - a.at)[0] ?? null; }
}

export const REPO_WT: OrcaWorktree = { path: WORKTREE, repoId: 'repo1', displayName: 'alr744', branch: 'refs/heads/alr744' };

export interface Harness {
  svc: OrcaService; store: MemStore; clock: { t: number }; agents: { list: OrcaAgent[] | Error };
  issues: Map<string, IssueInfo>; comments: { issueId: string; body: string; actingAgentId?: string }[]; wakes: { issueId: string; reason: string; key: string; actingAgentId?: string }[];
  /** Issue reads with the acting agent each one named (undefined when none). */
  gets: { ref: string; actingAgentId?: string }[];
  /** Private tasks: like Paperclip, a read without an acting agent doesn't see them. */
  privateIssues: Set<string>;
  /** Agents Paperclip refuses as acting agents (terminated). */
  goneAgents: Set<string>;
  fail: { comment: boolean; wake: boolean; get: boolean; launch: boolean; close: boolean; rm: boolean; create: boolean; wakeMessage?: string }; cliCalls: { n: number };
  orca: { worktrees: OrcaWorktree[]; terminals: TerminalRow[]; launched: Record<string, string>[]; closed: string[]; removed: string[]; sent: Record<string, unknown>[]; created: Record<string, string>[]; readText: string | Error;
    /** Rendered terminal screens by handle (missing = empty screen). */ screens: Record<string, string[] | Error> };
  git: { dirty: Set<string>; merged: Map<string, boolean>; error: Set<string>; gone: Set<string>; tree?: string; head?: { sha: string; clean: boolean } }; logs: { level: string; m: string }[]; settings: Settings;
  /** Check loop fakes: results handed out in order (last one repeats), the commands run, plan files by absolute path. */
  loop: { results: ChecksResult[]; runs: { cmd: string; cwd: string }[]; files: Map<string, string>; excluded: string[] };
}

export function harness(over: Partial<Settings> = {}): Harness {
  const store = new MemStore();
  const clock = { t: Date.parse('2026-12-26T12:00:00Z') };
  const agents: Harness['agents'] = { list: [worker()] };
  const issues = new Map<string, IssueInfo>([[ISSUE, { id: ISSUE, identifier: 'ALR-123', status: 'in_progress', assigneeAgentId: AGENT }]]);
  const comments: Harness['comments'] = [];
  const wakes: Harness['wakes'] = [];
  const gets: Harness['gets'] = [];
  const privateIssues = new Set<string>();
  const goneAgents = new Set<string>();
  // Paperclip's rule for background actingAgentId: the agent must be active and the task's current assignee.
  const actingRefused = (i: IssueInfo, o?: { actingAgentId?: string }) => {
    if (!o?.actingAgentId) return false;
    if (goneAgents.has(o.actingAgentId)) throw new Error('Acting agent not found or not active in this company');
    return i.assigneeAgentId !== o.actingAgentId;
  };
  const fail = { comment: false, wake: false, get: false, launch: false, close: false, rm: false, create: false } as Harness["fail"];
  const orca: Harness['orca'] = { worktrees: [REPO_WT], terminals: [{ handle: 'term_1', tabId: 'tab', leafId: 'leaf', worktreePath: WORKTREE }], launched: [], closed: [], removed: [], sent: [], created: [], readText: 'Result: done.', screens: {} };
  const git: Harness['git'] = { dirty: new Set(), merged: new Map(), error: new Set(), gone: new Set() };
  const cliCalls = { n: 0 };
  const loop: Harness['loop'] = { results: [{ ok: true, code: 0, output: 'ok', timedOut: false }], runs: [], files: new Map(), excluded: [] };
  const logs: Harness['logs'] = [];
  // The untracked sweep is off unless a test turns it on, so fakes that keep listing closed sessions stay quiet.
  const settings = { ...DEFAULTS, autoCloseUntrackedSessions: false, ...over };
  let u = 0;
  const deps: Deps = {
    store,
    issues: {
      async get(ref, companyId, o) {
        gets.push({ ref, actingAgentId: o?.actingAgentId });
        if (fail.get) throw new Error('boom');
        if (companyId !== COMPANY) return null;
        const i = [...issues.values()].find((x) => x.id === ref || x.identifier === ref);
        if (!i || actingRefused(i, o)) return null;
        if (privateIssues.has(i.id) && !o?.actingAgentId) return null;
        return i;
      },
      async comment(issueId, body, _c, o) {
        if (fail.comment) throw new Error('comment refused');
        const i = issues.get(issueId);
        if (i && actingRefused(i, o)) throw new Error('Issue not found');
        comments.push({ issueId, body, actingAgentId: o?.actingAgentId });
      },
      async wake(issueId, _c, o) {
        if (fail.wakeMessage) throw new Error(fail.wakeMessage);
        if (fail.wake) throw new Error('Issue is not wakeable');
        // The host's idempotency key means the same key never queues a second run.
        const dup = wakes.some((w) => w.key === o.idempotencyKey);
        wakes.push({ issueId, reason: o.reason, key: o.idempotencyKey, actingAgentId: o.actingAgentId });
        return { queued: !dup };
      },
    },
    settings: async () => settings,
    cli: () => {
      const cli: OrcaCli = {
        list: async () => { cliCalls.n++; if (agents.list instanceof Error) throw agents.list; return agents.list; },
        terminals: async () => orca.terminals,
        worktrees: async () => orca.worktrees,
        repos: async () => [{ id: 'repo1', displayName: 'paperclip' }],
        worktreeCreate: async (o) => { if (fail.create) throw new Error('create refused'); orca.created.push(o); return { path: `/wt/${o.name}` }; },
        launch: async (o) => { if (fail.launch) throw new Error('launch refused'); orca.launched.push(o); return { handle: 'term_new', operationId: 'op1', kind: 'terminal' }; },
        read: async () => { if (orca.readText instanceof Error) throw orca.readText; return orca.readText; },
        screen: async (hd) => { const x = orca.screens[hd]; if (x instanceof Error) throw x; return x ?? []; },
        send: async (o) => { orca.sent.push(o as never); },
        closeTerminal: async (hd) => { if (fail.close) throw new Error('close refused'); orca.closed.push(hd); },
        worktreeRemove: async (p) => { if (fail.rm) throw new Error('rm refused'); orca.removed.push(p); },
      };
      return cli;
    },
    git: () => {
      const g: Git = {
        pathExists: async (dir) => !git.gone.has(dir),
        isClean: async (dir) => { if (git.error.has(dir)) throw new Error('git broke'); return !git.dirty.has(dir); },
        mergedIntoMain: async (dir) => ({ merged: git.merged.get(dir) ?? false, into: 'main', reason: 'branch alr744 is not contained in main' }),
        ...(git.tree !== undefined ? { fingerprint: async () => git.tree! } : {}),
        ...(git.head !== undefined ? { head: async () => git.head! } : {}),
      };
      return g;
    },
    checks: async (cmd, cwd) => { loop.runs.push({ cmd, cwd }); return loop.results.length > 1 ? loop.results.shift()! : loop.results[0]!; },
    files: { read: async (p) => loop.files.get(p) ?? null, exclude: async (wt) => { loop.excluded.push(wt); },
      archive: async (p, suffix) => { const t = loop.files.get(p); if (t === undefined) return null; const to = p.replace(/\.md$/, '') + `.${suffix}.md`; loop.files.delete(p); loop.files.set(to, t); return to; },
      write: async (p, t) => { loop.files.set(p, t); } },
    sleep: async (ms) => { clock.t += ms; },
    now: () => clock.t,
    uuid: () => `eeeeeeee-0000-4000-8000-${String(++u).padStart(12, '0')}`,
    log: { info: (m) => logs.push({ level: 'info', m }), warn: (m) => logs.push({ level: 'warn', m }), error: (m) => logs.push({ level: 'error', m }) },
  };
  return { svc: new OrcaService(deps), store, clock, agents, issues, comments, wakes, gets, privateIssues, goneAgents, fail, cliCalls, logs, settings, orca, git, loop };
}
