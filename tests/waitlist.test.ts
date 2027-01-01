// 0.8.0: the lane waitlist. Capacity refusals leave a waiter; a lane freeing wakes the oldest waiter a launch would now succeed for.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, type Provider, type RoleLanes, type Settings } from '../src/config.ts';
import { autoPick } from '../src/pick.ts';
import { lanesStatus } from '../src/lanes.ts';
import { MAX_WAKES, RESERVE_MS, WAIT_MS, wakeReason } from '../src/waitlist.ts';
import type { OrcaAgent } from '../src/orca.ts';
import type { RunCtx } from '../src/service.ts';
import { AGENT, COMPANY, ISSUE, OTHER_AGENT, RUN, harness, worker, type Harness } from './fakes.ts';

const C = 'codex:codex-smart', N = 'opencode:omniroute/nvidia-free', S = 'claude:claude-sonnet-5-6';
const CODEX = { agent: 'codex', model: 'codex-smart' };
const NV = { agent: 'opencode', model: 'omniroute/nvidia-free' };
const HAIKU = { agent: 'claude', model: 'claude-haiku-5-5' };
const MIN = 60_000;
const I2 = 'cccccccc-0000-4000-8000-000000000002', I3 = 'cccccccc-0000-4000-8000-000000000003';
const RUN2: RunCtx = { ...RUN, agentId: OTHER_AGENT };
const QUEUED = /\nQueued: the Orca plugin will wake you on this task when a (\w+) lane frees \(or the daily limit resets\)\. Don't poll or retry before then\.$/;
const lanes = (l: Partial<RoleLanes>): RoleLanes => ({ implement: [], review: [], qa: [], security: [], plan: [], detail: [], ...l });
const withLimits = (limits: Record<string, Provider['dailyLimits']>): Provider[] => DEFAULTS.providers.map((p) => (limits[p.id] ? { ...p, dailyLimits: limits[p.id] } : p));

/** Several worktrees, nothing listed in Orca, and two more tasks: ALR-200 (assigned to AGENT) and ALR-201 (assigned to OTHER_AGENT). */
function multi(over: Partial<Settings> = {}): Harness {
  const h = harness(over);
  h.agents.list = [];
  h.orca.worktrees = 'abcdefghijkl'.split('').map((n) => ({ path: `/wt/${n}`, displayName: n }));
  h.issues.set(I2, { id: I2, identifier: 'ALR-200', status: 'in_progress', assigneeAgentId: AGENT });
  h.issues.set(I3, { id: I3, identifier: 'ALR-201', status: 'in_progress', assigneeAgentId: OTHER_AGENT });
  return h;
}
const base = (over: Record<string, unknown> = {}) => ({ task: 'ALR-123', brief: 'b', data: 'code', verify: 'v', ...over });
const auto = (h: Harness, over: Record<string, unknown> = {}, run: RunCtx = RUN) => h.svc.ops.launch(base(over), run);
const explicit = (h: Harness, m: { agent: string; model: string }, over: Record<string, unknown> = {}, run: RunCtx = RUN) => h.svc.ops.launch(base({ ...m, ...over }), run);
const ok = (r: { error?: string }) => assert.equal(r.error, undefined, r.error);

let sid = 0;
/** Gives every open launched worker an Orca session that is working, so it holds its lane however long the test runs. */
function busyAll(h: Harness): void {
  const list = h.agents.list as OrcaAgent[];
  for (const w of h.store.workers) {
    if (w.closedAt !== null || w.sessionId || !w.worktree) continue;
    const id = `5e550000-0000-4000-8000-${String(++sid).padStart(12, '0')}`;
    w.sessionId = id;
    list.push(worker({ orcaSessionId: id, state: 'working', agent: w.agentKind ?? 'codex', workspace: w.worktree.split('/').pop(), worktreeId: `r::${w.worktree}`, updatedAt: h.clock.t }));
  }
}
/** The worker in this worktree finishes: its lane frees. */
function finish(h: Harness, wt: string): void {
  const a = (h.agents.list as OrcaAgent[]).find((x) => x.worktreeId?.endsWith(`::${wt}`));
  assert.ok(a, `no worker in ${wt}`);
  a.state = 'done';
}
const laneWakes = (h: Harness) => h.wakes.filter((w) => w.key.startsWith('orca-lane-free:'));
const open = (h: Harness) => h.store.waiters.filter((w) => w.closedAt === null);
const tick = async (h: Harness, ms = MIN) => { h.clock.t += ms; await h.svc.poll(); };

describe('capacity refusals queue, policy refusals do not', () => {
  test('auto: every lane busy is a capacity refusal; the waiter records the task, caller, purpose, data, judged work and expiry', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }, { model: N }] }) });
    ok(await auto(h, { worktree: '/wt/a' }));
    ok(await auto(h, { worktree: '/wt/b' }));
    const e = (await auto(h, { task: 'ALR-200', worktree: '/wt/c', limited: 'zhipu' })).error!;
    assert.match(e, /^Refused: no development lane can take this work now\..*The work waits until a lane frees/s);
    assert.equal(e.match(QUEUED)?.[1], 'development');
    assert.equal(h.store.waiters.length, 1);
    const w = h.store.waiters[0]!;
    assert.deepEqual({ ...w, id: undefined, createdAt: undefined, updatedAt: undefined }, {
      id: undefined, companyId: COMPANY, issueId: I2, issueIdentifier: 'ALR-200', agentId: AGENT, purpose: 'implement', dataClass: 'code', reviews: null,
      judged: { kind: 'none' }, limited: ['zhipu'], requestedAgent: null, requestedModel: null, createdAt: undefined, updatedAt: undefined,
      expiresAt: w.createdAt + WAIT_MS, wokenAt: null, wakeCount: 0, closedAt: null, closeReason: null,
    });
    assert.equal(WAIT_MS, 6 * 3_600_000);
  });
  test('a review waiter keeps the implementer, for independence when it is woken', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }], review: [{ model: C }, { model: S }] }) });
    ok(await auto(h, { worktree: '/wt/a' }));                                      // codex implements
    const impl = h.store.workers[0]!.id;
    ok(await auto(h, { purpose: 'review', reviews: impl, worktree: '/wt/b' }));    // sonnet lane 2 reviews it
    const e = (await auto(h, { task: 'ALR-200', purpose: 'review', reviews: impl, worktree: '/wt/c' })).error!;
    assert.match(e, /lane 1 codex-smart: may not judge this work .*lane 2 claude-sonnet-5-6: busy/);
    assert.equal(e.match(QUEUED)?.[1], 'review');
    const w = h.store.waiters[0]!;
    assert.equal(w.reviews, impl);
    assert.deepEqual(w.judged, { kind: 'implementers', implementers: [{ agent: 'codex', model: 'codex-smart', provider: 'openai', label: 'codex-smart (OpenAI)' }] });
  });
  test('explicit: a busy lane queues only when nothing else that fits has room; otherwise the refusal names the free lane', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }, { model: N }] }) });
    ok(await explicit(h, CODEX, { worktree: '/wt/a' }));
    const e1 = (await explicit(h, CODEX, { task: 'ALR-200', worktree: '/wt/b' })).error!;
    assert.match(e1, /^No free development lane for codex-smart.*Free development lanes that fit this task, lowest first: lane 2 omniroute\/nvidia-free/);
    assert.doesNotMatch(e1, /Queued/);
    assert.equal(h.store.waiters.length, 0);
    ok(await explicit(h, NV, { worktree: '/wt/c' }));
    const e2 = (await explicit(h, CODEX, { task: 'ALR-200', worktree: '/wt/d' })).error!;
    assert.match(e2, /^No free development lane for codex-smart.*Nothing that fits this task has room now/);
    assert.equal(e2.match(QUEUED)?.[1], 'development');
    assert.deepEqual([h.store.waiters[0]!.requestedAgent, h.store.waiters[0]!.requestedModel], ['codex', 'codex-smart']);
  });
  test('explicit: a used-up daily limit and a full "max at once" cap queue', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }] }), providers: withLimits({ openai: { implement: 1 } }) });
    ok(await explicit(h, CODEX, { worktree: '/wt/a' }));
    const e = (await explicit(h, CODEX, { task: 'ALR-200', worktree: '/wt/b' })).error!;
    assert.match(e, /^Refused: OpenAI has used its daily development limit \(1 of 1 today/);
    assert.match(e, QUEUED);
    const haikuOnly = DEFAULTS.models.filter((m) => m.model === 'claude-haiku-5-5').map((m) => ({ ...m, maxConcurrent: 1 }));
    const h2 = multi({ models: haikuOnly });
    ok(await explicit(h2, HAIKU, { worktree: '/wt/a' }));
    const e2 = (await explicit(h2, HAIKU, { task: 'ALR-200', worktree: '/wt/b' })).error!;
    assert.match(e2, /^Lane full: 1 of 1 claude-haiku-5-5 workers are running company-wide/);
    assert.match(e2, QUEUED);
    assert.equal(h2.store.waiters.length, 1);
  });
  test('policy refusals leave no waiter: data rule, independence, no lanes for the role, no lane for the model, backup-only, nothing allowed', async () => {
    const none = async (h: Harness, r: Promise<{ error?: string }>, why: RegExp) => {
      const e = (await r).error!;
      assert.match(e, why);
      assert.doesNotMatch(e, /Queued/);
      assert.equal(h.store.waiters.length, 0, e);
    };
    const h = multi({ lanes: lanes({ implement: [{ model: C }, { model: N }], review: [{ model: C }, { model: S }] }) });
    await none(h, explicit(h, NV, { worktree: '/wt/a', data: 'sensitive' }), /must never receive sensitive data/);
    ok(await explicit(h, CODEX, { worktree: '/wt/a' }));
    const impl = h.store.workers[0]!.id;
    ok(await auto(h, { purpose: 'review', reviews: impl, worktree: '/wt/b' }));   // the only independent lane is now busy too
    await none(h, explicit(h, CODEX, { task: 'ALR-200', purpose: 'review', reviews: impl, worktree: '/wt/c' }), /shares its model/);
    await none(h, auto(h, { task: 'ALR-200', purpose: 'plan', worktree: '/wt/c' }), /no plan lanes are set/);
    await none(h, explicit(h, HAIKU, { task: 'ALR-200', worktree: '/wt/c' }), /claude-haiku-5-5 has no development lane/);
    const h2 = multi({ lanes: lanes({ implement: [{ model: N }, { model: N }], qa: [{ model: S }, { model: C, backup: true }] }) });
    ok(await auto(h2, { worktree: '/wt/a' }));
    ok(await auto(h2, { purpose: 'qa', worktree: '/wt/b' }));
    await none(h2, explicit(h2, CODEX, { task: 'ALR-200', purpose: 'qa', worktree: '/wt/c' }), /has only backup QA lanes/);
    const h3 = multi({ lanes: lanes({ implement: [{ model: C }], review: [{ model: C }] }) });
    ok(await auto(h3, { worktree: '/wt/a' }));
    await none(h3, auto(h3, { task: 'ALR-200', purpose: 'review', reviews: h3.store.workers[0]!.id, worktree: '/wt/b' }), /Nothing in the settings may take this work/);
  });
  test('autoPick marks which refusals wait', () => {
    const s = { ...DEFAULTS, lanes: lanes({ implement: [{ model: C }] }) };
    const ctx = { s, role: 'implement' as const, data: 'code', judged: { kind: 'none' as const }, open: [], agents: [], now: 0, counts: new Map<string, number>() };
    const busyOcc = { ...Object.fromEntries((['implement', 'review', 'qa', 'security', 'plan', 'detail'] as const).map((r) => [r, { slots: [], overflow: [] }])),
      implement: { slots: [{ role: 'implement' as const, n: 1, model: C, backup: false, worker: { issueIdentifier: 'X' } as never }], overflow: [] } } as never;
    const busy = autoPick({ ...ctx, occ: busyOcc });
    assert.equal(busy.ok, false); assert.equal(!busy.ok && busy.waits, true);
    const noLanes = autoPick({ ...ctx, role: 'plan', occ: busyOcc });
    assert.equal(!noLanes.ok && noLanes.waits, false);
    const daily = autoPick({ ...ctx, occ: null, s: { ...DEFAULTS, models: DEFAULTS.models.filter((m) => m.agent === 'codex'), providers: withLimits({ openai: { implement: 1 } }) }, counts: new Map([['openai:implement', 1]]) });
    assert.equal(!daily.ok && daily.waits, true);
  });
});

describe('waiter upsert', () => {
  test('a repeat refusal for the same task and purpose updates the open waiter; another purpose gets its own', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }], plan: [{ model: S }] }) });
    ok(await auto(h, { worktree: '/wt/a' }));
    ok(await auto(h, { purpose: 'plan', worktree: '/wt/b' }));
    assert.match((await auto(h, { task: 'ALR-200', worktree: '/wt/c' })).error!, QUEUED);
    const first = { ...h.store.waiters[0]! };
    h.clock.t += 5 * MIN;
    h.issues.get(I2)!.assigneeAgentId = OTHER_AGENT;   // reassigned: the new assignee is refused too
    assert.match((await auto(h, { task: 'ALR-200', worktree: '/wt/c', data: 'sensitive' }, RUN2)).error!, QUEUED);
    assert.equal(h.store.waiters.length, 1);
    const w = h.store.waiters[0]!;
    assert.equal(w.id, first.id);
    assert.equal(w.createdAt, first.createdAt);
    assert.equal(w.expiresAt, first.expiresAt);
    assert.equal(w.agentId, OTHER_AGENT);
    assert.equal(w.dataClass, 'sensitive');
    assert.ok(w.updatedAt > first.updatedAt);
    assert.match((await auto(h, { task: 'ALR-200', purpose: 'plan', worktree: '/wt/c' }, RUN2)).error!, /plan lane frees/);
    assert.deepEqual(open(h).map((x) => x.purpose), ['implement', 'plan']);
  });
});

describe('waking', () => {
  /** Lanes: development 1 codex, 2 nvidia; both busy with ALR-123 work. ALR-200 waits (oldest), then ALR-201. */
  async function queued() {
    const h = multi({ lanes: lanes({ implement: [{ model: C }, { model: N }] }) });
    ok(await auto(h, { worktree: '/wt/a' }));
    ok(await auto(h, { worktree: '/wt/b' }));
    busyAll(h);
    assert.match((await auto(h, { task: 'ALR-200', worktree: '/wt/c' })).error!, QUEUED);
    h.clock.t += MIN;
    assert.match((await auto(h, { task: 'ALR-201', worktree: '/wt/d' }, RUN2)).error!, QUEUED);
    const [a, b] = h.store.waiters;
    return { h, a: a!, b: b! };
  }

  test('nothing is woken while every lane is busy', async () => {
    const { h } = await queued();
    await tick(h); await tick(h);
    assert.equal(laneWakes(h).length, 0);
    assert.equal(open(h).length, 2);
  });
  test('one free lane wakes exactly one waiter, the oldest, acting for the agent that was refused', async () => {
    const { h, a } = await queued();
    finish(h, '/wt/b');
    await tick(h);
    assert.deepEqual(laneWakes(h), [{ issueId: I2, reason: wakeReason('implement'), key: `orca-lane-free:${a.id}:1`, actingAgentId: AGENT }]);
    assert.equal(wakeReason('implement'), 'An Orca development lane is free now: launch again with orca_worker_launch, leaving out agent and model.');
    const w = h.store.waiters.find((x) => x.id === a.id)!;
    assert.equal(w.wokenAt, h.clock.t);
    assert.equal(w.wakeCount, 1);
  });
  test('soft hold: the woken waiter keeps the lane for 10 minutes, so the next waiter waits; a second free lane wakes it', async () => {
    const { h, a, b } = await queued();
    finish(h, '/wt/b');
    await tick(h);
    await tick(h, 4 * MIN);
    await tick(h, 4 * MIN);
    assert.deepEqual(laneWakes(h).map((w) => w.key), [`orca-lane-free:${a.id}:1`]);
    finish(h, '/wt/a');
    await tick(h);
    assert.deepEqual(laneWakes(h).map((w) => [w.key, w.actingAgentId]), [[`orca-lane-free:${a.id}:1`, AGENT], [`orca-lane-free:${b.id}:1`, OTHER_AGENT]]);
  });
  test('after the hold ends without a launch the waiter is woken again (still first in line)', async () => {
    const { h, a } = await queued();
    finish(h, '/wt/b');
    await tick(h);
    await tick(h, RESERVE_MS);
    assert.deepEqual(laneWakes(h).map((w) => w.key), [`orca-lane-free:${a.id}:1`, `orca-lane-free:${a.id}:2`]);
  });
  test('a launch for the same task and purpose closes the waiter (launched), and the next waiter gets the next free lane', async () => {
    const { h, a, b } = await queued();
    finish(h, '/wt/b');
    await tick(h);
    const r = await auto(h, { task: 'ALR-200', worktree: '/wt/c' });
    ok(r);
    assert.equal((r.data as { lane: number }).lane, 2);
    const w = h.store.waiters.find((x) => x.id === a.id)!;
    assert.deepEqual([w.closeReason, w.closedAt !== null], ['launched', true]);
    busyAll(h);
    await tick(h);
    assert.equal(laneWakes(h).length, 1);
    finish(h, '/wt/a');
    await tick(h);
    assert.deepEqual(laneWakes(h).map((x) => x.key), [`orca-lane-free:${a.id}:1`, `orca-lane-free:${b.id}:1`]);
  });
  test('a done or cancelled task closes its waiter (issue_closed) without a wake', async () => {
    const { h, a, b } = await queued();
    h.issues.get(I2)!.status = 'done';
    h.issues.get(I3)!.status = 'cancelled';
    finish(h, '/wt/b');
    await tick(h);
    assert.equal(laneWakes(h).length, 0);
    assert.deepEqual(h.store.waiters.map((x) => [x.id, x.closeReason]), [[a.id, 'issue_closed'], [b.id, 'issue_closed']]);
  });
  test('a waiter expires 6 hours after its first refusal', async () => {
    const { h, a, b } = await queued();
    await tick(h, WAIT_MS - 2 * MIN);
    assert.equal(open(h).length, 2);
    await tick(h, MIN);
    assert.deepEqual(h.store.waiters.map((x) => [x.id, x.closeReason]), [[a.id, 'expired'], [b.id, null]]);
    await tick(h, MIN);
    assert.equal(open(h).length, 0);
    assert.equal(laneWakes(h).length, 0);
  });
  test(`gives up after ${MAX_WAKES} wakes without a launch`, async () => {
    const { h, a, b } = await queued();
    h.issues.get(I3)!.status = 'done';                 // only ALR-200 waits
    finish(h, '/wt/b');
    await tick(h);
    for (let n = 1; n < MAX_WAKES; n++) await tick(h, RESERVE_MS + MIN);
    assert.deepEqual(laneWakes(h).map((w) => w.key), Array.from({ length: MAX_WAKES }, (_, i) => `orca-lane-free:${a.id}:${i + 1}`));
    await tick(h, RESERVE_MS - MIN);
    assert.equal(h.store.waiters.find((x) => x.id === a.id)!.closedAt, null, 'still holding after the last wake');
    await tick(h, 2 * MIN);
    assert.equal(laneWakes(h).length, MAX_WAKES);
    assert.equal(h.store.waiters.find((x) => x.id === a.id)!.closeReason, 'gave_up');
    assert.equal(h.store.waiters.find((x) => x.id === b.id)!.closeReason, 'issue_closed');
  });
  test('refused again after its last wake: the old waiter gives up and a fresh one queues', async () => {
    const { h, a } = await queued();
    h.issues.get(I3)!.status = 'done';
    finish(h, '/wt/b');
    await tick(h);
    for (let n = 1; n < MAX_WAKES; n++) await tick(h, RESERVE_MS + MIN);
    h.clock.t += RESERVE_MS + MIN;                       // the last hold ends before the next tick
    ok(await auto(h, { worktree: '/wt/e' }));          // someone else takes the free lane first
    busyAll(h);
    assert.match((await auto(h, { task: 'ALR-200', worktree: '/wt/c' })).error!, QUEUED);
    assert.equal(h.store.waiters.find((x) => x.id === a.id)!.closeReason, 'gave_up');
    const fresh = open(h).filter((x) => x.issueId === I2);
    assert.equal(fresh.length, 1);
    assert.notEqual(fresh[0]!.id, a.id);
    assert.equal(fresh[0]!.wakeCount, 0);
  });
  test('a direct launch cannot take the lane a woken waiter holds (0.18.0)', async () => {
    const { h, a } = await queued();
    h.issues.get(I3)!.status = 'done';
    finish(h, '/wt/b');
    await tick(h);
    assert.equal(laneWakes(h).length, 1);
    assert.match((await auto(h, { worktree: '/wt/e' })).error!, QUEUED, 'ALR-123 queues behind the woken ALR-200');
    ok(await auto(h, { task: 'ALR-200', worktree: '/wt/c' }));
    assert.equal(h.store.waiters.find((x) => x.id === a.id)!.closeReason, 'launched');
  });
  test('critical tasks go first: woken before older waiters, and direct launches leave their lane (0.18.0)', async () => {
    const { h, a, b } = await queued();
    h.issues.get(I3)!.priority = 'critical';            // ALR-201 queued after ALR-200 but is critical
    finish(h, '/wt/b');
    await tick(h);
    assert.deepEqual(laneWakes(h).map((w) => w.key), [`orca-lane-free:${b.id}:1`]);
    const h2 = (await queued()).h;
    h2.issues.get(I3)!.priority = 'critical';
    finish(h2, '/wt/b');
    assert.match((await auto(h2, { worktree: '/wt/e' })).error!, QUEUED, 'a medium launch between ticks leaves the lane to the critical waiter');
    void a;
  });
  test('a lane that frees but may not take the work wakes nobody (independence)', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }], review: [{ model: C }, { model: S }] }) });
    ok(await auto(h, { worktree: '/wt/a' }));
    const impl = h.store.workers[0]!.id;
    ok(await auto(h, { purpose: 'review', reviews: impl, worktree: '/wt/b' }));
    busyAll(h);
    assert.match((await auto(h, { task: 'ALR-200', purpose: 'review', reviews: impl, worktree: '/wt/c' })).error!, QUEUED);
    await tick(h);
    assert.equal(laneWakes(h).length, 0);                // review lane 1 (codex) is free but shares the implementer's provider
    finish(h, '/wt/b');
    await tick(h);
    assert.equal(laneWakes(h).length, 1);
    assert.match(laneWakes(h)[0]!.reason, /An Orca review lane is free now/);
  });
  test('the daily reset wakes a waiter refused for a used-up limit', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }] }), providers: withLimits({ openai: { implement: 1 } }) });
    h.clock.t = Date.parse('2026-12-26T21:00:00Z');
    ok(await auto(h, { worktree: '/wt/a' }));
    busyAll(h);
    finish(h, '/wt/a');
    assert.match((await auto(h, { task: 'ALR-200', worktree: '/wt/b' })).error!, /daily development limit.*\nQueued/s);
    await tick(h);
    assert.equal(laneWakes(h).length, 0);
    h.clock.t = Date.parse('2026-12-27T00:00:00Z');
    await tick(h);
    assert.equal(laneWakes(h).length, 1);
  });
  test('a failed wake lets the lane go (the next waiter is tried) and counts the attempt', async () => {
    const { h, a, b } = await queued();
    finish(h, '/wt/b');
    h.fail.wake = true;
    await tick(h);
    for (const id of [a.id, b.id]) {
      const w = h.store.waiters.find((x) => x.id === id)!;
      assert.deepEqual([w.wokenAt, w.wakeCount], [null, 1]);
    }
    h.fail.wake = false;
    await tick(h);
    // a is first in line again and takes the lane; b waits behind it.
    assert.deepEqual(laneWakes(h).map((x) => x.key), [`orca-lane-free:${a.id}:2`]);
    assert.equal(h.store.waiters.find((x) => x.id === b.id)!.wakeCount, 1);
  });
});

describe('waiting counts are shown', () => {
  test('orca_lanes and lanes-status show waiting tasks per role and the oldest wait', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }] }) });
    ok(await auto(h, { worktree: '/wt/a' }));
    busyAll(h);
    await auto(h, { task: 'ALR-200', worktree: '/wt/b' });
    h.clock.t += 5 * MIN;
    await auto(h, { task: 'ALR-201', worktree: '/wt/c' }, RUN2);
    h.clock.t += 2 * MIN;
    const r = await h.svc.ops.lanes({}, RUN);
    assert.match(r.content!, /development:\n(.*\n)*? {2}waiting: 2 tasks queued for a lane \(oldest 7m\); the plugin wakes them in order as lanes free/);
    const roles = (r.data as { roles: { role: string; waiting: { count: number; oldestMs: number | null } }[] }).roles;
    assert.deepEqual(roles.find((x) => x.role === 'implement')!.waiting.count, 2);
    assert.ok(Math.abs(roles.find((x) => x.role === 'implement')!.waiting.oldestMs! - 7 * MIN) < MIN);
    assert.deepEqual(roles.find((x) => x.role === 'review')!.waiting, { count: 0, oldestMs: null });
    const st = await lanesStatus(h.svc, COMPANY);
    const dev = st.roles.find((x) => x.role === 'implement')!;
    assert.equal(dev.waiting, 2);
    assert.equal(dev.oldestWaitAt, h.store.waiters[0]!.createdAt);
    assert.deepEqual(st.roles.find((x) => x.role === 'qa')!.waiting, 0);
  });
});

// Keep ISSUE referenced: the first task holds the lanes in every scenario above.
void ISSUE;
