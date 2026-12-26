import { DEFAULTS, type Settings } from '../src/config.ts';
import type { Progress } from '../src/detect.ts';
import type { OrcaAgent } from '../src/orca.ts';
import { OrcaService, type Deps, type IssueInfo, type RunCtx } from '../src/service.ts';
import type { NewWatch, Store, WatchRow } from '../src/store.ts';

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
  worktreeId: `70da4ef6-3fc3-49b7-a83d-19c12adf954f::${WORKTREE}`, updatedAt: 1_000_000, lastAssistantMessage: 'All done.', ...over,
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
}

export interface Harness {
  svc: OrcaService; store: MemStore; clock: { t: number }; agents: { list: OrcaAgent[] | Error };
  issues: Map<string, IssueInfo>; comments: { issueId: string; body: string }[]; wakes: { issueId: string; reason: string; key: string }[];
  fail: { comment: boolean; wake: boolean; get: boolean }; cliCalls: { n: number }; logs: { level: string; m: string }[]; settings: Settings;
}

export function harness(over: Partial<Settings> = {}): Harness {
  const store = new MemStore();
  const clock = { t: Date.parse('2026-12-26T12:00:00Z') };
  const agents: Harness['agents'] = { list: [worker()] };
  const issues = new Map<string, IssueInfo>([[ISSUE, { id: ISSUE, identifier: 'ALR-123', status: 'in_progress', assigneeAgentId: AGENT }]]);
  const comments: Harness['comments'] = [];
  const wakes: Harness['wakes'] = [];
  const fail = { comment: false, wake: false, get: false };
  const cliCalls = { n: 0 };
  const logs: Harness['logs'] = [];
  const settings = { ...DEFAULTS, ...over };
  let u = 0;
  const deps: Deps = {
    store,
    issues: {
      async get(ref, companyId) {
        if (fail.get) throw new Error('boom');
        if (companyId !== COMPANY) return null;
        return [...issues.values()].find((i) => i.id === ref || i.identifier === ref) ?? null;
      },
      async comment(issueId, body) { if (fail.comment) throw new Error('comment refused'); comments.push({ issueId, body }); },
      async wake(issueId, _c, o) {
        if (fail.wake) throw new Error('Issue is not wakeable');
        // The host's idempotency key means the same key never queues a second run.
        const dup = wakes.some((w) => w.key === o.idempotencyKey);
        wakes.push({ issueId, reason: o.reason, key: o.idempotencyKey });
        return { queued: !dup };
      },
    },
    settings: async () => settings,
    lister: () => async () => { cliCalls.n++; if (agents.list instanceof Error) throw agents.list; return agents.list; },
    now: () => clock.t,
    uuid: () => `eeeeeeee-0000-4000-8000-${String(++u).padStart(12, '0')}`,
    log: { info: (m) => logs.push({ level: 'info', m }), warn: (m) => logs.push({ level: 'warn', m }), error: (m) => logs.push({ level: 'error', m }) },
  };
  return { svc: new OrcaService(deps), store, clock, agents, issues, comments, wakes, fail, cliCalls, logs, settings };
}
