import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { RUN, WORKTREE, harness, worker, type Harness } from './fakes.ts';
import { nextRoundBrief, parseLoop, planBrief, planItems } from '../src/loop.ts';

const PLAN = `${WORKTREE}/.orca-plan/ALR-123.md`;
const RAW_PLAN = '# Plan\n- [ ] add parser test\n- [ ] add parser\n';
const OPEN_PLAN = '# Plan\n## Plan review\n- split item 2\n- [ ] add parser test\n- [ ] add parser\n';
const DONE_PLAN = '# Plan\n## Plan review\n- ok\n- [x] add parser test\n- [x] add parser\n';
const RED = { ok: false, code: 1, output: 'FAIL parser.test.ts > rejects empty input\nexpected error', timedOut: false };
const GREEN = { ok: true, code: 0, output: 'all green', timedOut: false };

const reported = (h: Harness) => { h.agents.list = [worker({ state: 'done', updatedAt: h.clock.t + 1000 })]; };
const tick = async (h: Harness, n = 1) => { for (let i = 0; i < n; i++) { h.clock.t += 60_000; await h.svc.poll(); } };
const launchLoop = (h: Harness, over: Record<string, unknown> = {}) => h.svc.ops.launch({
  task: 'ALR-123', worktree: WORKTREE, brief: 'Build the parser.', data: 'code', verify: 'parser done',
  loop: { checks: 'pnpm test parser', maxRounds: 3 }, autoReview: { brief: 'Review read-only.', verify: 'PASS or BLOCK' }, ...over,
}, RUN);
/** Lets the newest worker finish: the watch fires, then the loop step runs to its end. */
async function finish(h: Harness) {
  reported(h);
  await tick(h, 2);
  await h.svc.ops.loopsIdle();
}
const heads = (h: Harness) => h.comments.map((c) => c.body.split('\n')[0]!.replace(/ \(automated.*$/, '').replace(/\*\*/g, ''));

describe('check loop (0.19.0): pure parts', () => {
  test('parseLoop: defaults, plan path per task, and refusals', () => {
    const l = parseLoop({ checks: 'pnpm test' }, 'spec', 'ALR-9');
    assert.ok(!('error' in l));
    if ('error' in l) return;
    assert.equal(l.maxRounds, 4);
    assert.equal(l.timeoutMinutes, 15);
    assert.equal(l.plan, '.orca-plan/ALR-9.md');
    assert.match((parseLoop({}, 'b', 'A') as { error: string }).error, /checks is required/);
    assert.match((parseLoop({ checks: 'x', maxRounds: 9 }, 'b', 'A') as { error: string }).error, /maxRounds/);
    assert.match((parseLoop({ checks: 'x', plan: '../etc/x' }, 'b', 'A') as { error: string }).error, /inside the worktree/);
  });
  test('planItems counts open and done checklist items', () => {
    assert.deepEqual(planItems(OPEN_PLAN), { total: 2, open: 2 });
    assert.deepEqual(planItems('- [x] a\n- [ ] b\n* [X] c'), { total: 3, open: 1 });
    assert.deepEqual(planItems(null), { total: 0, open: 0 });
  });
  test('briefs: planner gets the spec and no-code rule; a retry round gets the failing output', () => {
    const l = parseLoop({ checks: 'pnpm test' }, 'Build the parser.', 'ALR-1');
    if ('error' in l) throw new Error(l.error);
    const pb = planBrief(l);
    assert.match(pb, /Planning only/);
    assert.match(pb, /Build the parser\./);
    assert.match(pb, /\.orca-plan\/ALR-1\.md/);
    const nb = nextRoundBrief(l, RED);
    assert.match(nb, /rejects empty input/);
    assert.match(nb, /round 2 of 4/);
  });
});

describe('check loop (0.19.0): flow', () => {
  test('no plan yet: a planner writes it, another model and provider reviews it, then implementation round 1', async () => {
    const h = harness();
    reported(h);
    const r = await launchLoop(h);
    assert.equal(r.error, undefined, r.error);
    assert.equal(h.store.workers[0]!.purpose, 'plan');
    assert.match(h.orca.launched[0]!.prompt!, /Planning only/);
    assert.match(h.comments.at(-1)!.body, /planning phase/);
    assert.deepEqual(h.loop.excluded, [WORKTREE]);
    h.loop.files.set(PLAN, RAW_PLAN);
    await finish(h);
    const planner = h.store.workers[0]!;
    const rev = h.store.workers.find((w) => w.purpose === 'review');
    assert.ok(rev, heads(h).join(' | '));
    assert.equal(rev!.reviewsWorkerId, planner.id, 'the plan review judges the planner');
    assert.notEqual(rev!.provider, planner.provider, 'reviewer provider differs from the planner');
    assert.notEqual(rev!.model, planner.model);
    assert.match(h.orca.launched[1]!.prompt!, /Plan review only/);
    assert.equal(h.store.workers.filter((w) => w.purpose === 'implement').length, 0, 'no code before the plan review');
    h.loop.files.set(PLAN, OPEN_PLAN);
    await finish(h);
    const impl = h.store.workers.find((w) => w.purpose === 'implement');
    assert.ok(impl, heads(h).join(' | '));
    assert.match(h.orca.launched[2]!.prompt!, /Build the parser\.[\s\S]*round 1 of 3/);
    assert.ok(impl!.autoReview, 'auto-review request moved to the implementation worker');
    assert.equal(h.store.workers[0]!.autoReview, null);
    assert.ok(heads(h).includes('Plan written'));
    assert.ok(heads(h).includes('Plan reviewed'));
    assert.equal(h.wakes.length, 0, 'nobody woken between phases');
  });
  test('red checks start a fresh round with the output; green with the plan done starts the review, one wake at most', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN); // the Tech Lead wrote the plan: no planning phase
    reported(h);
    assert.equal((await launchLoop(h)).error, undefined);
    assert.equal(h.store.workers[0]!.purpose, 'implement');
    h.loop.results = [RED, GREEN];
    await finish(h);
    assert.equal(h.loop.runs.length, 1);
    assert.equal(h.loop.runs[0]!.cwd, WORKTREE);
    assert.match(h.orca.launched[1]!.prompt!, /rejects empty input[\s\S]*round 2 of 3/);
    assert.ok(heads(h).includes('Check loop: round 1 not done'));
    h.loop.files.set(PLAN, DONE_PLAN);
    await finish(h);
    assert.ok(heads(h).includes('Check loop finished'), heads(h).join(' | '));
    const review = h.store.workers.find((w) => w.purpose === 'review');
    assert.ok(review, 'review launched after green');
    assert.equal(h.wakes.length, 0, 'the review wakes the assignee later, not the loop');
  });
  test('green checks with open plan items continue with the next items', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h);
    h.loop.results = [GREEN];
    await finish(h);
    assert.match(h.orca.launched[1]!.prompt!, /2 plan item\(s\) are still unchecked/);
  });
  test('green twice with the same unticked items goes to review instead of another round', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h);
    h.loop.results = [GREEN, GREEN];
    await finish(h);
    const launchedAfterFirst = h.orca.launched.length;
    assert.match(h.orca.launched[launchedAfterFirst - 1]!.prompt!, /tick it/);
    await finish(h);
    assert.ok(heads(h).includes('Check loop finished'), heads(h).join(' | '));
    assert.equal(h.store.workers.filter((w) => w.purpose === 'implement').length, 2, 'no third build round');
  });
  test('still red after maxRounds: stops, not sent to review, assignee woken once', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h, { loop: { checks: 'pnpm test parser', maxRounds: 2 } });
    h.loop.results = [RED];
    await finish(h);
    await finish(h);
    assert.ok(heads(h).includes('Check loop stopped after 2 rounds'), heads(h).join(' | '));
    assert.equal(h.store.workers.filter((w) => w.purpose === 'review').length, 0);
    assert.equal(h.wakes.filter((w) => w.reason === 'orca_loop_ended').length, 1);
    await tick(h, 3);
    await h.svc.ops.loopsIdle();
    assert.equal(h.wakes.filter((w) => w.reason === 'orca_loop_ended').length, 1, 'no repeat');
  });
  test('planner writes no usable plan twice: stops and wakes', async () => {
    const h = harness();
    reported(h);
    await launchLoop(h);
    await finish(h);
    assert.equal(h.store.workers.filter((w) => w.purpose === 'plan').length, 2);
    assert.match(h.orca.launched[1]!.prompt!, /was not written/);
    await finish(h);
    assert.ok(heads(h).includes('Check loop stopped: no usable plan'));
    assert.equal(h.wakes.length, 1);
  });
  test('requireLoop refuses a plain implementation launch; loop is refused on other purposes', async () => {
    const h = harness({ requireLoop: true });
    reported(h);
    const plain = await h.svc.ops.launch({ task: 'ALR-123', worktree: WORKTREE, brief: 'b', data: 'code', verify: 'v' }, RUN);
    assert.match(plain.error!, /need loop/);
    const rev = await h.svc.ops.launch({ task: 'ALR-123', worktree: WORKTREE, brief: 'b', data: 'code', verify: 'v', purpose: 'review', reviews: 'ALR-123', loop: { checks: 'x' } }, RUN);
    assert.match(rev.error!, /only for purpose "implement"/);
  });
  test('a lost loop step (restart while checking) is run again after the stale time', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h);
    const w = h.store.workers[0]!;
    const spec = JSON.parse(w.loop!);
    w.loop = JSON.stringify({ ...spec, state: 'checking', checkingAt: h.clock.t - 46 * 60_000 });
    h.loop.results = [RED];
    await h.svc.poll();
    await h.svc.ops.loopsIdle();
    assert.equal(h.loop.runs.length, 1);
    assert.equal(h.store.workers.filter((x) => x.purpose === 'implement').length, 2);
  });
});

describe('check loop (0.19.0): plan review', () => {
  test('a hand-written plan without the review section is reviewed before any code', async () => {
    const h = harness();
    h.loop.files.set(PLAN, RAW_PLAN);
    reported(h);
    assert.equal((await launchLoop(h)).error, undefined);
    assert.equal(h.store.workers[0]!.purpose, 'review');
    assert.match(h.orca.launched[0]!.prompt!, /Plan review only/);
    assert.match(h.comments.at(-1)!.body, /plan review/);
    h.loop.files.set(PLAN, OPEN_PLAN);
    await finish(h);
    assert.equal(h.store.workers[1]!.purpose, 'implement');
  });
  test('a reviewed plan with no open items left stops the loop', async () => {
    const h = harness();
    h.loop.files.set(PLAN, RAW_PLAN);
    reported(h);
    await launchLoop(h);
    h.loop.files.set(PLAN, DONE_PLAN);
    await finish(h);
    assert.ok(heads(h).includes('Check loop stopped: the reviewed plan has no open items'), heads(h).join(' | '));
    assert.equal(h.wakes.length, 1);
  });
});

describe('check loop (0.19.1): page view', () => {
  test('loopsView lists a loop with its steps, status and plan progress', async () => {
    const { loopsView } = await import('../src/loops.ts');
    const h = harness();
    reported(h);
    await launchLoop(h);
    let v = await loopsView(h.svc, (await import('./fakes.ts')).COMPANY);
    assert.equal(v.loops.length, 1);
    assert.equal(v.loops[0]!.status, 'planning');
    assert.equal(v.counts.running, 1);
    h.loop.files.set(PLAN, RAW_PLAN);
    await finish(h);
    h.loop.files.set(PLAN, OPEN_PLAN);
    await finish(h);
    h.loop.results = [RED];
    await finish(h);
    v = await loopsView(h.svc, (await import('./fakes.ts')).COMPANY);
    const l = v.loops[0]!;
    assert.deepEqual(l.steps.map((s) => s.phase), ['plan', 'planReview', 'build', 'build']);
    assert.equal(l.status, 'building');
    assert.match(l.statusText, /round 2 of 3/);
    assert.deepEqual(l.planItems, { total: 2, open: 2 });
    assert.match(l.steps[2]!.note!, /checks failed \(exit 1\) in round 1/);
  });
});

describe('check loop (0.19.1): restart safety', () => {
  test('a step left "checking" after the loop already moved on is closed, not run again', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h);
    h.loop.results = [RED];
    await finish(h); // round 1 red: round 2 launched
    const first = h.store.workers[0]!;
    first.loop = JSON.stringify({ ...JSON.parse(first.loop!), state: 'checking', checkingAt: h.clock.t - 50 * 60_000 });
    const before = h.orca.launched.length;
    await h.svc.poll();
    await h.svc.ops.loopsIdle();
    assert.equal(h.orca.launched.length, before, 'no duplicate launch');
    assert.equal(JSON.parse(h.store.workers[0]!.loop!).state, 'done');
  });
  test('a step running when the plugin restarted resumes at once, without waiting for the stale time', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h);
    const w = h.store.workers[0]!;
    w.loop = JSON.stringify({ ...JSON.parse(w.loop!), state: 'checking', checkingAt: h.clock.t - 60_000 });
    const { OrcaService } = await import('../src/service.ts');
    const fresh = new OrcaService(h.svc.d);
    h.clock.t += 1000;
    h.loop.results = [RED];
    await fresh.poll();
    await fresh.ops.loopsIdle();
    assert.equal(h.loop.runs.length, 1, 'checks ran right after the restart');
  });
});

describe('check loop (0.20.0): approach, then detail', () => {
  const APPROACH = '# Plan\n## Goal\nparser\n## Approach\nuse the tokenizer in src/tok.ts\n## Steps\n1. parser test\n2. parser\n';
  test('complex (default): the plan role writes the approach, the detail role the checklist, then the independent review', async () => {
    const h = harness();
    reported(h);
    await launchLoop(h);
    assert.equal(h.store.workers[0]!.purpose, 'plan');
    assert.match(h.orca.launched[0]!.prompt!, /work out the approach/);
    h.loop.files.set(PLAN, APPROACH);
    await finish(h);
    const detail = h.store.workers.find((w) => w.purpose === 'detail');
    assert.ok(detail, heads(h).join(' | '));
    assert.match(h.orca.launched[1]!.prompt!, /turn the approach into a detailed checklist/);
    assert.ok(heads(h).includes('Approach written'));
    h.loop.files.set(PLAN, APPROACH + '## Checklist\n- [ ] parser test\n- [ ] parser\n');
    await finish(h);
    const rev = h.store.workers.find((w) => w.purpose === 'review');
    assert.ok(rev, heads(h).join(' | '));
    assert.equal(rev!.reviewsWorkerId, detail!.id, 'the plan review judges the checklist writer');
    assert.notEqual(rev!.provider, detail!.provider);
    assert.ok(heads(h).includes('Plan detailed'));
    assert.equal(h.wakes.length, 0);
  });
  test('complex: false skips the approach; the detail role writes the whole plan', async () => {
    const h = harness();
    reported(h);
    await launchLoop(h, { loop: { checks: 'pnpm test parser', complex: false } });
    assert.equal(h.store.workers[0]!.purpose, 'detail');
    assert.match(h.orca.launched[0]!.prompt!, /Planning only: write the implementation plan/);
    h.loop.files.set(PLAN, RAW_PLAN);
    await finish(h);
    assert.ok(h.store.workers.find((w) => w.purpose === 'review'), heads(h).join(' | '));
  });
  test('an approach without a checklist already in the file goes straight to the detail role', async () => {
    const h = harness();
    reported(h);
    h.loop.files.set(PLAN, APPROACH);
    await launchLoop(h);
    assert.equal(h.store.workers[0]!.purpose, 'detail');
  });
  test('the approach planner writes nothing: retried with the approach brief, then stops', async () => {
    const h = harness();
    reported(h);
    await launchLoop(h);
    await finish(h);
    assert.match(h.orca.launched[1]!.prompt!, /work out the approach[\s\S]*was not written/);
    await finish(h);
    assert.ok(heads(h).includes('Check loop stopped: no usable plan'));
  });
});

describe('check loop (0.20.2): finished plan from an earlier loop', () => {
  test('a fully ticked plan is set aside and the new loop starts with planning', async () => {
    const h = harness();
    reported(h);
    h.loop.files.set(PLAN, DONE_PLAN);
    assert.equal((await launchLoop(h)).error, undefined);
    assert.equal(h.store.workers[0]!.purpose, 'plan', 'fresh planning, not a build against the old checklist');
    assert.equal(h.loop.files.has(PLAN), false);
    const moved = [...h.loop.files.keys()].find((k) => k.includes('.orca-plan/ALR-123.done-'));
    assert.ok(moved, [...h.loop.files.keys()].join(','));
    assert.equal(h.loop.files.get(moved!), DONE_PLAN);
  });
  test('a plan with open items is kept', async () => {
    const h = harness();
    reported(h);
    h.loop.files.set(PLAN, OPEN_PLAN);
    await launchLoop(h);
    assert.equal(h.loop.files.get(PLAN), OPEN_PLAN);
    assert.equal(h.store.workers[0]!.purpose, 'implement');
  });
});

describe('check loop (0.20.3): no progress', () => {
  test('green with the same open items and an unchanged worktree stops instead of going to review', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    h.git.tree = 'abc:1';
    reported(h);
    await launchLoop(h);
    h.loop.results = [GREEN];
    await finish(h);
    assert.ok(heads(h).includes('Check loop: round 1 not done'), heads(h).join(' | '));
    await finish(h);
    assert.ok(heads(h).includes('Check loop stopped: no progress'), heads(h).join(' | '));
    assert.equal(h.store.workers.filter((w) => w.purpose === 'review').length, 0, 'nothing sent to review');
    assert.equal(h.wakes.length, 1, 'the assignee is woken');
  });
  test('a changed worktree with unticked items still goes to review (boxes not ticked)', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    h.git.tree = 'abc:1';
    reported(h);
    await launchLoop(h);
    h.loop.results = [GREEN];
    await finish(h);
    h.git.tree = 'def:2';
    await finish(h);
    assert.ok(heads(h).includes('Check loop finished'), heads(h).join(' | '));
  });
});

describe('reserved lanes (0.21.0)', () => {
  test('a lane with only: [tasks] is skipped by other tasks and used by the listed task', async () => {
    const { parseLanes } = await import('../src/config.ts');
    const lanes = parseLanes({ implement: [{ model: 'claude:s', only: ['alr-1', ' ', 3] }, { model: 'opencode:x', only: [] }] })!;
    assert.deepEqual(lanes.implement, [{ model: 'claude:s', only: ['ALR-1'] }, { model: 'opencode:x' }]);
    const { forTask } = await import('../src/capacity.ts');
    const occ = { implement: { slots: [{ role: 'implement', n: 1, model: 'claude:s', backup: false, worker: null, only: ['ALR-1'] }, { role: 'implement', n: 2, model: 'opencode:x', backup: false, worker: null }], overflow: [] } } as never;
    const mine = forTask(occ, 'alr-1') as unknown as { implement: { slots: { n: number }[] } };
    const other = forTask(occ, 'ALR-2') as unknown as { implement: { slots: { n: number }[] } };
    assert.deepEqual(mine.implement.slots.map((x) => x.n), [1, 2]);
    assert.deepEqual(other.implement.slots.map((x) => x.n), [2], 'lane numbers stay');
  });
});

describe('reserved lanes first (0.21.1)', () => {
  test('spread puts a free reserved lane before a less-used shared lane', async () => {
    const { spread } = await import('../src/pick.ts');
    const now = Date.UTC(2027, 0, 2, 1, 0);
    const slots = [{ role: 'implement', n: 1, model: 'claude:s', backup: false, worker: null, only: ['ALR-1'] }, { role: 'implement', n: 2, model: 'opencode:x', backup: false, worker: null }];
    const used = Array.from({ length: 3 }, (_, i) => ({ lane: 1, purpose: 'implement', launchedAt: now - 1000 * (i + 1), rule: 'claude:s', source: 'launched' }));
    const c = { occ: { implement: { slots, overflow: [] } }, today: used, now, role: 'implement' } as never;
    const vs = [{ lane: 1, key: 'claude:s' }, { lane: 2, key: 'opencode:x' }] as never[];
    const out = spread(c, vs) as unknown as { lane: number }[];
    assert.equal(out[0]!.lane, 1);
  });
});

describe('sub-agents and the block list (0.22.0)', () => {
  test('parseLoop and settings: subagents is optional, a whole number from 1 to 8', async () => {
    const { parseSettings } = await import('../src/config.ts');
    assert.equal(parseSettings({}).subagents, 1);
    assert.equal(parseSettings({ subagents: 3 }).subagents, 3);
    assert.equal(parseSettings({ subagents: 20 }).subagents, 1, 'out of range falls back to the default');
    const l = parseLoop({ checks: 'x', subagents: 2 }, 'b', 'A');
    assert.ok(!('error' in l));
    assert.equal((l as { subagents?: number }).subagents, 2);
    assert.equal('subagents' in (parseLoop({ checks: 'x' }, 'b', 'A') as object), false);
    assert.match((parseLoop({ checks: 'x', subagents: 0 }, 'b', 'A') as { error: string }).error, /subagents/);
    assert.match((parseLoop({ checks: 'x', subagents: 1.5 }, 'b', 'A') as { error: string }).error, /subagents/);
  });

  test('round brief: validators and block list always; the sub-agent section only above 1', async () => {
    const { loopSection, subagentSection } = await import('../src/loop.ts');
    const base = parseLoop({ checks: 'pnpm test' }, 'spec', 'ALR-1') as never as Parameters<typeof loopSection>[0];
    const alone = loopSection(base);
    assert.doesNotMatch(alone, /Sub-agents/);
    assert.match(alone, /validators that its CI runs/);
    assert.match(alone, /### Would block/);
    assert.equal(subagentSection(1), '');
    const three = subagentSection(3);
    assert.match(three, /### Sub-agents \(up to 3 at a time\)/);
    assert.match(three, /isolated copy of this worktree/);
    assert.match(three, /run the checks yourself/);
  });

  test('planners tag file groups; the plan reviewer writes the block list and checks the groups', async () => {
    const { detailBrief, planReviewBrief } = await import('../src/loop.ts');
    const l = parseLoop({ checks: 'pnpm test' }, 'spec', 'ALR-1') as never as Parameters<typeof detailBrief>[0];
    assert.match(detailBrief(l), /\[G1\]/);
    assert.match(planBrief(l), /two groups never touch the same file/);
    const pr = planReviewBrief(l);
    assert.match(pr, /### Would block/);
    assert.match(pr, /The bar does not change/);
    assert.match(pr, /merge groups that do/);
    assert.match(pr, /6\. Do not change any other file/);
  });

  test('launch: the setting caps the launch, and the implementation brief carries the section', async () => {
    const h = harness({ subagents: 2 });
    reported(h);
    h.loop.files.set(PLAN, OPEN_PLAN);
    const r = await launchLoop(h, { loop: { checks: 'pnpm test parser', maxRounds: 3, subagents: 5 } });
    assert.equal(r.error, undefined, r.error);
    assert.equal(h.store.workers[0]!.purpose, 'implement');
    assert.match(h.orca.launched[0]!.prompt!, /### Sub-agents \(up to 2 at a time\)/);
    const h1 = harness();
    reported(h1);
    h1.loop.files.set(PLAN, OPEN_PLAN);
    await launchLoop(h1, { loop: { checks: 'pnpm test parser', maxRounds: 3, subagents: 4 } });
    assert.doesNotMatch(h1.orca.launched[0]!.prompt!, /Sub-agents/, 'setting 1 means work alone');
  });

  test('next rounds keep the sub-agent count', async () => {
    const h = harness({ subagents: 3 });
    reported(h);
    h.loop.files.set(PLAN, OPEN_PLAN);
    await launchLoop(h);
    h.loop.results = [RED, GREEN];
    await finish(h);
    const rounds = h.orca.launched.filter((x) => /## Checks \(round/.test(x.prompt ?? ''));
    assert.ok(rounds.length >= 2, heads(h).join(' | '));
    assert.match(rounds.at(-1)!.prompt!, /round 2 of 3/);
    assert.match(rounds.at(-1)!.prompt!, /up to 3 at a time/);
  });
});

describe('sub-agents per lane and sub-agent rows (0.22.1)', () => {
  test('parseLanes keeps a lane count from 1 to 8; subagentsFor: lane, else setting, lowered by the launch', async () => {
    const { parseLanes } = await import('../src/config.ts');
    const { subagentsFor } = await import('../src/loop.ts');
    const lanes = parseLanes({ implement: [{ model: 'claude:s', subagents: 4 }, { model: 'claude:s', subagents: 9 }, { model: 'claude:s' }] })!;
    assert.deepEqual(lanes.implement.map((l) => l.subagents), [4, undefined, undefined]);
    const s = { subagents: 2, lanes: lanes as never };
    assert.equal(subagentsFor(s, 'implement', 1), 4, 'the lane beats the setting, also upwards');
    assert.equal(subagentsFor(s, 'implement', 2), 2, 'no own count: the setting');
    assert.equal(subagentsFor(s, 'implement', 1, 3), 3, 'a launch may lower it');
    assert.equal(subagentsFor(s, 'implement', 3, 6), 2, 'never raise it');
    assert.equal(subagentsFor({ subagents: 3, lanes: null }, 'implement', null), 3, 'no lanes: the setting');
  });

  test('launch: the brief carries the lane count; another lane falls back to the setting', async () => {
    const lanes = (own?: number) => ({ implement: [{ model: 'claude:claude-haiku-5-5', ...(own ? { subagents: own } : {}) }], review: [], qa: [], security: [], plan: [], detail: [] }) as never;
    const h = harness({ subagents: 1, lanes: lanes(3) });
    reported(h);
    h.loop.files.set(PLAN, OPEN_PLAN);
    const r = await launchLoop(h, { agent: 'claude', model: 'claude-haiku-5-5', autoReview: undefined });
    assert.equal(r.error, undefined, r.error);
    assert.match(h.orca.launched.at(-1)!.prompt!, /up to 3 at a time/);
    const h2 = harness({ subagents: 2, lanes: lanes() });
    reported(h2);
    h2.loop.files.set(PLAN, OPEN_PLAN);
    const r2 = await launchLoop(h2, { agent: 'claude', model: 'claude-haiku-5-5', autoReview: undefined });
    assert.equal(r2.error, undefined, r2.error);
    assert.match(h2.orca.launched.at(-1)!.prompt!, /up to 2 at a time/);
  });

  test('sub-agent reader: task, model, finished, tokens and final reply from the transcript and meta file', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { claudeDir, workerSubagents } = await import('../src/usage/transcripts.ts');
    const { subagentView } = await import('../src/issue-view.ts');
    const root = mkdtempSync(join(tmpdir(), 'orca-subs-'));
    const wt = '/home/x/orca/workspaces/K/s5';
    const launched = Date.parse('2027-01-02T10:00:00Z');
    const dir = join(root, claudeDir(wt));
    mkdirSync(join(dir, 'sess', 'subagents'), { recursive: true });
    const line = (o: object) => JSON.stringify(o);
    writeFileSync(join(dir, 'sess.jsonl'), line({ type: 'user', timestamp: '2027-01-02T10:00:05Z' }) + '\n');
    const asst = (at: string, text: string, out: number) => line({ type: 'assistant', timestamp: at, message: { id: `m${out}`, model: 'claude-sonnet-5-6', content: [{ type: 'text', text }], usage: { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: out } } });
    writeFileSync(join(dir, 'sess', 'subagents', 'agent-a1.jsonl'), [line({ type: 'user', timestamp: '2027-01-02T10:01:00Z' }), asst('2027-01-02T10:02:00Z', 'working', 10), asst('2027-01-02T10:09:00Z', 'Done: [G2] tests pass, commit abc123. api_key=sk-abcdefghijklmnop', 20)].join('\n'));
    writeFileSync(join(dir, 'sess', 'subagents', 'agent-a1.meta.json'), line({ description: '[G2] provider store tests', model: 'claude-sonnet-5-6', finished: true }));
    writeFileSync(join(dir, 'sess', 'subagents', 'agent-a2.jsonl'), [line({ type: 'user', timestamp: '2027-01-02T10:01:30Z' }), asst('2027-01-02T10:03:00Z', 'halfway', 5)].join('\n'));
    const w = worker() as never as Record<string, unknown>;
    const row = { ...w, id: 'w1', agentKind: 'claude', worktree: wt, launchedAt: launched } as never;
    const m = workerSubagents([row], { claude: root, codex: [] });
    const subs = m.get('w1')!;
    assert.equal(subs.length, 2);
    assert.equal(subs[0]!.description, '[G2] provider store tests');
    assert.equal(subs[0]!.finished, true);
    assert.equal(subs[0]!.output, 30);
    assert.equal(subs[0]!.cached, 2000);
    const v1 = subagentView(subs[0]!, Date.parse('2027-01-02T10:10:00Z'));
    assert.equal(v1.state, 'finished');
    assert.match(v1.final!, /\[G2\] tests pass/);
    assert.doesNotMatch(v1.final!, /sk-abcdefghijklmnop/, 'secrets are redacted');
    assert.equal(subagentView(subs[1]!, Date.parse('2027-01-02T10:05:00Z')).state, 'working');
    assert.equal(subagentView(subs[1]!, Date.parse('2027-01-02T10:30:00Z')).state, 'stopped');
    assert.equal(workerSubagents([{ ...w, id: 'w2', agentKind: 'codex', worktree: wt, launchedAt: launched } as never], { claude: root, codex: [] }).size, 0, 'Claude workers only');
  });
});

describe('0.23.0: break it yourself, named attack cases, evidence table', () => {
  test('every build round tries to break the change and ends with the evidence table; it is not a verdict', async () => {
    const { loopSection } = await import('../src/loop.ts');
    const s = loopSection(parseLoop({ checks: 'pnpm test' }, 'spec', 'ALR-1') as never as Parameters<typeof loopSection>[0]);
    assert.match(s, /try to break your own change/);
    assert.match(s, /break the code on purpose/);
    assert.match(s, /Reread your whole diff against the base/);
    assert.match(s, /does not replace the independent review/);
    assert.match(s, /requirement \| test \| result \| commit/);
    assert.match(s, /full SHA of your last commit/);
    assert.ok(s.indexOf('try to break') < s.indexOf('Commit your work locally'), 'before the commit instruction');
  });

  test('plan review names the input or state to attack and uses the security principles when present', async () => {
    const { planReviewBrief } = await import('../src/loop.ts');
    const pr = planReviewBrief(parseLoop({ checks: 'pnpm test' }, 'spec', 'ALR-1') as never as Parameters<typeof planReviewBrief>[0]);
    assert.match(pr, /concrete input or state to attack/);
    assert.match(pr, /another household's id/);
    assert.match(pr, /`docs\/security-principles\.md`/);
    assert.match(pr, /The bar does not change/);
  });
});

describe('0.24.0: split at round 3, verdicts in parallel', () => {
  test('a loop that would need a third build round stops and asks to split the slice', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h, { loop: { checks: 'pnpm test parser', maxRounds: 4 } });
    h.loop.results = [RED];
    await finish(h);
    assert.ok(heads(h).some((x) => /round 1 not done/.test(x)), heads(h).join(' | '));
    await finish(h);
    assert.ok(heads(h).includes('Check loop stopped: split the slice'), heads(h).join(' | '));
    assert.equal(h.store.workers.filter((w) => w.purpose === 'implement').length, 2, 'no third round');
  });

  test('splitAtRound 0 keeps the old behaviour', async () => {
    const h = harness({ splitAtRound: 0 });
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h, { loop: { checks: 'pnpm test parser', maxRounds: 3 } });
    h.loop.results = [RED];
    await finish(h); await finish(h);
    assert.equal(h.store.workers.filter((w) => w.purpose === 'implement').length, 3);
  });

  test('a green loop launches review, QA and security together on the same worktree', async () => {
    const h = harness();
    h.loop.files.set(PLAN, OPEN_PLAN);
    reported(h);
    await launchLoop(h);
    h.loop.files.set(PLAN, DONE_PLAN);
    h.loop.results = [GREEN];
    await finish(h);
    assert.ok(heads(h).includes('Check loop finished'), heads(h).join(' | '));
    const judges = h.store.workers.filter((w) => ['review', 'qa', 'security'].includes(w.purpose ?? ''));
    assert.deepEqual(judges.map((w) => w.purpose).sort(), ['qa', 'review', 'security']);
    assert.ok(judges.every((w) => w.worktree === WORKTREE));
    const prompts = h.orca.launched.slice(-3).map((x) => x.prompt ?? '');
    assert.ok(prompts.some((p) => /You are the QA reviewer/.test(p)));
    assert.ok(prompts.some((p) => /You are the security reviewer/.test(p)));
  });
});

test('0.24.0: the plan review carries the security check of the "Would block" list', async () => {
  const { planReviewBrief } = await import('../src/loop.ts');
  const pr = planReviewBrief(parseLoop({ checks: 'pnpm test' }, 'spec', 'ALR-1') as never as Parameters<typeof planReviewBrief>[0]);
  assert.match(pr, /Security check \(0\.24\.0\)/);
  assert.match(pr, /fail closed/);
  assert.ok(pr.indexOf('Security check') < pr.indexOf('6. Do not change any other file'));
});
