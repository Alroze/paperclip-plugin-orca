import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lanesStatus } from '../src/lanes.ts';
import { blankWorker, isRunning, STARTING_GRACE_MS } from '../src/ops.ts';
import type { WorkerRow } from '../src/store.ts';
import { AGENT, COMPANY, ISSUE, OTHER_COMPANY, RUN, WORKTREE, harness, worker, type Harness } from './fakes.ts';

let n = 0;
const sid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
/** A tracked worker row. Defaults: launched by the plugin, implement, nvidia-free lane, reported to Orca. */
function add(h: Harness, over: Partial<WorkerRow> = {}): WorkerRow {
  const w = blankWorker({
    id: `ffffffff-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, source: 'launched',
    launchedAt: h.clock.t - 30 * 60_000, agentKind: 'opencode', model: 'omniroute/nvidia-free', rule: 'opencode:omniroute/nvidia-free', provider: 'nvidia', purpose: 'implement',
    worktree: WORKTREE, sessionId: sid(n), ...over,
  });
  h.store.workers.push(w);
  return w;
}
const working = (...ws: WorkerRow[]) => ws.map((w) => worker({ orcaSessionId: w.sessionId!, state: 'working' }));
const lane = (r: Awaited<ReturnType<typeof lanesStatus>>, key: string) => r.lanes.find((l) => l.key === key)!;
const role = (r: Awaited<ReturnType<typeof lanesStatus>>, k: string) => r.roles.find((x) => x.role === k);

describe('lanes-status data', () => {
  test('counts active workers by role and by lane, with caps and the roles each lane is doing', async () => {
    const h = harness();
    const a = add(h);
    const b = add(h);
    const done = add(h); // open but its session is done: not active
    const rev = add(h, { agentKind: 'claude', model: 'claude-sonnet-5-6', rule: 'claude:claude-sonnet-5-6', provider: 'anthropic', purpose: 'review' });
    const sec = add(h, { agentKind: 'claude', model: 'claude-sonnet-5-6', rule: 'claude:claude-sonnet-5-6', provider: 'anthropic', purpose: 'security' });
    const qa = add(h, { agentKind: 'opencode', model: 'omniroute/strata-qwen4', rule: 'opencode:omniroute/strata-qwen4', provider: 'local', purpose: 'qa' });
    h.agents.list = [...working(a, b, rev, sec, qa), worker({ orcaSessionId: done.sessionId!, state: 'done' })];

    const r = await lanesStatus(h.svc, COMPANY);
    assert.deepEqual(r.cli, { ok: true, error: null });
    assert.equal(h.cliCalls.n, 1, 'one CLI list per request');
    assert.deepEqual(r.roles.map((x) => [x.role, x.label, x.active, x.open]), [
      ['implement', 'Development', 2, 3], ['review', 'Review', 1, 1], ['qa', 'QA', 1, 1], ['security', 'Security', 1, 1], ['plan', 'Plan', 0, 0], ['detail', 'Plan detail', 0, 0],
    ]);
    const nv = lane(r, 'opencode:omniroute/nvidia-free');
    assert.deepEqual([nv.active, nv.maxConcurrent, nv.open, nv.providerName], [2, 3, 3, 'NVIDIA']);
    assert.deepEqual(nv.activeRoles, { implement: 2 });
    const sonnet = lane(r, 'claude:claude-sonnet-5-6');
    assert.deepEqual([sonnet.active, sonnet.maxConcurrent], [2, null], 'no cap is null');
    assert.deepEqual(sonnet.activeRoles, { review: 1, security: 1 });
    assert.equal(lane(r, 'opencode:omniroute/strata-qwen4').maxConcurrent, 1);
    // Every settings model is listed, idle ones included, so their caps are visible.
    assert.equal(r.lanes.length, h.settings.models.length);
    const idle = lane(r, 'opencode:omniroute/at-developer-light');
    assert.deepEqual([idle.active, idle.maxConcurrent, idle.open, idle.inSettings], [0, 2, 0, true]);
    // Only active workers are listed, longest running first, with task, model and role.
    assert.equal(r.workers.length, 5);
    assert.ok(!r.workers.some((w) => w.id === done.id));
    assert.deepEqual(r.workers[0]!, {
      id: a.id, task: 'ALR-123', issueId: ISSUE, source: 'launched', agent: 'opencode', model: 'omniroute/nvidia-free', provider: 'nvidia',
      role: 'implement', roleLabel: 'Development', state: 'working', active: true, launchedAt: a.launchedAt, runningMs: 30 * 60_000,
    });
  });

  test('active uses the lane cap rule: an unreported worker counts only inside the starting grace', async () => {
    const h = harness();
    h.agents.list = [];
    const young = add(h, { sessionId: null, launchedAt: h.clock.t - 60_000 });
    const old = add(h, { sessionId: null, launchedAt: h.clock.t - STARTING_GRACE_MS - 1 });
    const gone = add(h); // has a session Orca no longer lists
    const r = await lanesStatus(h.svc, COMPANY);
    assert.equal(lane(r, 'opencode:omniroute/nvidia-free').active, 1);
    assert.deepEqual(r.workers.map((w) => [w.id, w.state]), [[young.id, 'starting']]);
    // Same answers as the function the launch cap uses.
    for (const w of [young, old, gone]) assert.equal(r.workers.some((x) => x.id === w.id), isRunning(w, [], h.clock.t));
  });

  test('the page agrees with the launch cap: a full lane on the page is refused at launch', async () => {
    const h = harness();
    h.agents.list = [];
    h.orca.worktrees = ['a', 'b', 'c', 'd'].map((x) => ({ path: `/wt/${x}`, displayName: x }));
    const nv = (x: string) => h.svc.ops.launch({ task: 'ALR-123', worktree: `/wt/${x}`, agent: 'opencode', model: 'omniroute/nvidia-free', brief: 'b', data: 'code', verify: 'v' }, RUN);
    for (const x of ['a', 'b', 'c']) assert.equal((await nv(x)).error, undefined, x);
    const r = await lanesStatus(h.svc, COMPANY);
    const l = lane(r, 'opencode:omniroute/nvidia-free');
    assert.deepEqual([l.active, l.maxConcurrent], [3, 3]);
    assert.equal(role(r, 'implement')!.active, 3);
    assert.match((await nv('d')).error!, /Lane full: 3 of 3/);
  });

  test('a worker without a purpose implements only if the plugin launched it; watched ones have no role and no lane', async () => {
    const h = harness();
    const legacy = add(h, { purpose: null });
    const watched = add(h, { source: 'watched', purpose: null, agentKind: null, model: null, rule: null, provider: null });
    h.agents.list = working(legacy, watched);
    const r = await lanesStatus(h.svc, COMPANY);
    assert.equal(role(r, 'implement')!.active, 1);
    assert.deepEqual([role(r, 'none')!.label, role(r, 'none')!.active], ['Watched (no role)', 1]);
    assert.equal(lane(r, 'opencode:omniroute/nvidia-free').active, 1, 'a watched worker never counts against a lane');
    assert.equal(r.workers.find((w) => w.id === watched.id)!.roleLabel, 'Watched (no role)');
    // With nothing watched, the watched row is left out.
    const h2 = harness();
    assert.equal(role(await lanesStatus(h2.svc, COMPANY), 'none'), undefined);
  });

  test('closed workers, other companies and lanes no longer in the settings', async () => {
    const h = harness();
    const closed = add(h, { closedAt: h.clock.t - 1 });
    const other = add(h, { companyId: OTHER_COMPANY });
    const removed = add(h, { agentKind: 'opencode', model: 'omniroute/old-model', rule: 'opencode:omniroute/old-model', provider: 'local' });
    h.agents.list = working(closed, other, removed);
    const r = await lanesStatus(h.svc, COMPANY);
    assert.equal(lane(r, 'opencode:omniroute/nvidia-free').open, 0);
    assert.deepEqual(r.workers.map((w) => w.id), [removed.id]);
    const old = lane(r, 'opencode:omniroute/old-model');
    assert.deepEqual([old.inSettings, old.agent, old.model, old.active, old.maxConcurrent, old.providerName], [false, 'opencode', 'omniroute/old-model', 1, null, 'Local Qwen']);
  });

  test('when the Orca CLI fails: an error flag, open counts from the database, active unknown', async () => {
    const h = harness();
    const a = add(h);
    const b = add(h, { agentKind: 'claude', model: 'claude-sonnet-5-6', rule: 'claude:claude-sonnet-5-6', provider: 'anthropic', purpose: 'review', launchedAt: h.clock.t - 90 * 60_000 });
    h.agents.list = new Error('orca-ide: command not found');
    const r = await lanesStatus(h.svc, COMPANY);
    assert.equal(r.cli.ok, false);
    assert.match(r.cli.error!, /command not found/);
    assert.deepEqual(r.roles.map((x) => [x.role, x.active, x.open]).slice(0, 2), [['implement', null, 1], ['review', null, 1]]);
    const nv = lane(r, 'opencode:omniroute/nvidia-free');
    assert.deepEqual([nv.active, nv.open, nv.maxConcurrent, nv.activeRoles], [null, 1, 3, {}]);
    assert.deepEqual(r.workers.map((w) => [w.id, w.state, w.active]), [[b.id, 'unknown', null], [a.id, 'unknown', null]], 'every open worker, oldest first');
  });
});
