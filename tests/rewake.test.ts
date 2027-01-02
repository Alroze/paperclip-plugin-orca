import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, ISSUE, RUN, SESSION, harness, worker, type Harness } from './fakes.ts';
import { REWAKE_DELAYS_MIN, armRewake, afterWake, decideRewake, type SeenComment } from '../src/rewake.ts';

const MIN = 60_000;
const base = () => armRewake({ key: 'w1', issueId: 'i1', companyId: 'c1', assigneeAgentId: 'a1', status: 'in_review', since: 0, reason: 'orca_worker_finished' });
const open = { status: 'in_review', assigneeAgentId: 'a1' };
const bridge: SeenComment = { authorAgentId: null, createdAt: 0 };

describe('re-wake decisions (0.23.1)', () => {
  test('waits until the first delay, then wakes while the assignee has not acted', () => {
    const r = base();
    assert.equal(decideRewake(r, 9 * MIN, open, [bridge], false).kind, 'wait');
    const d = decideRewake(r, 10 * MIN, open, [bridge], false);
    assert.deepEqual(d, { kind: 'wake', idempotencyKey: 'orca-rewake:w1:1', last: false });
  });

  test('stops when the assignee commented, the task moved on, a worker launched, or comments are not readable', () => {
    const r = base(); const t = 10 * MIN;
    assert.equal(decideRewake(r, t, open, [bridge, { authorAgentId: 'a1', createdAt: 5 * MIN }], false).kind, 'done');
    assert.equal(decideRewake(r, t, open, [bridge, { authorAgentId: 'other', createdAt: 5 * MIN }], false).kind, 'wake', 'someone else commenting does not count');
    assert.equal(decideRewake(r, t, { ...open, status: 'in_progress' }, [bridge], false).kind, 'done');
    assert.equal(decideRewake(r, t, { ...open, status: 'done' }, [bridge], false).kind, 'done');
    assert.equal(decideRewake(r, t, { ...open, assigneeAgentId: 'b2' }, [bridge], false).kind, 'done');
    assert.equal(decideRewake(r, t, open, [bridge], true).kind, 'done');
    assert.equal(decideRewake(r, t, open, [], false).kind, 'done', 'a private task returns no comments: stop, do not wake blindly');
    assert.equal(decideRewake(r, t, open, null, false).kind, 'done');
    assert.equal(decideRewake(r, t, null, [bridge], false).kind, 'done');
  });

  test('backs off 10, 20, 40, 80 minutes and gives up after the last try', () => {
    let r = base(); let now = 10 * MIN; const keys: string[] = [];
    for (;;) {
      const d = decideRewake(r, now, open, [bridge], false);
      if (d.kind !== 'wake') break;
      keys.push(d.idempotencyKey);
      if (d.last) break;
      r = afterWake(r, now); now = r.nextAt;
    }
    assert.equal(keys.length, REWAKE_DELAYS_MIN.length);
    assert.deepEqual(REWAKE_DELAYS_MIN, [10, 20, 40, 80]);
  });
});

describe('re-wake in the service', () => {
  const tick = async (h: Harness, n = 1) => { for (let i = 0; i < n; i++) { h.clock.t += MIN; await h.svc.poll(); } };
  const withComments = (h: Harness, list: () => SeenComment[]) => { (h.svc as unknown as { d: { issues: { comments: unknown } } }).d.issues.comments = async () => list(); };
  const fired = (h: Harness) => h.svc.add({ task: 'ALR-123', session: SESSION, verify: 'check the diff' }, RUN);

  test('a result nobody collected wakes the assignee again after 10 minutes; a reply stops it', async () => {
    const h = harness();
    const seen: SeenComment[] = [{ authorAgentId: null, createdAt: 0 }];
    withComments(h, () => seen);
    await fired(h);
    h.agents.list = [worker({ state: 'done' })];
    await tick(h, 2);
    const first = h.wakes.filter((w) => w.reason === 'orca_worker_finished').length;
    assert.ok(first >= 1, h.wakes.map((w) => w.reason).join(','));
    await tick(h, 10);
    assert.equal(h.wakes.filter((w) => w.reason === 'orca_result_not_collected').length, 1);
    seen.push({ authorAgentId: AGENT, createdAt: h.clock.t });
    await tick(h, 30);
    assert.equal(h.wakes.filter((w) => w.reason === 'orca_result_not_collected').length, 1, 'the assignee replied: no more wakes');
    assert.ok(h.issues.get(ISSUE));
  });
});
