import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, COMPANY, ISSUE, OTHER_AGENT, RUN, SESSION, WORKTREE, harness, worker, type Harness } from './fakes.ts';
import { blankWorker } from '../src/ops.ts';
import { launchesToday } from '../src/capacity.ts';
import { handoffOnDone, issueEventOf } from '../src/handoff.ts';
import { capacityScreen, okScreen } from './fixtures/screens.ts';

const launchArgs = (over: Record<string, unknown> = {}) => ({
  task: 'ALR-123', worktree: WORKTREE, agent: 'claude', model: 'claude-haiku-5-5', brief: 'Do the thing.', data: 'code', verify: 'check the diff', ...over,
});
const tick = async (h: Harness, n = 1) => { for (let i = 0; i < n; i++) { h.clock.t += 60_000; await h.svc.poll(); } };
/** Launches a worker that reports and then ends `done` with the given last message and terminal screen. */
async function launchAndEnd(h: Harness, last: string, screen: string[] | Error) {
  h.agents.list = [worker({ state: 'done', updatedAt: h.clock.t + 1000, lastAssistantMessage: last })];
  h.orca.screens.term_1 = screen;
  const r = await h.svc.ops.launch(launchArgs(), RUN);
  assert.equal(r.error, undefined, r.error);
  await tick(h, 2);
}

describe('finished workers with no result', () => {
  test('a provider capacity error fails the worker: distinct close reason, clear comment, wake, terminal closed', async () => {
    const h = harness();
    h.orca.readText = new Error('agent_no_transcript');
    await launchAndEnd(h, '', capacityScreen);
    const c = h.comments.filter((x) => /Orca worker/.test(x.body) && !/launched/.test(x.body));
    assert.equal(c.length, 1);
    assert.match(c[0]!.body, /\*\*Orca worker produced no result\*\*/);
    assert.match(c[0]!.body, /worker produced no result — provider capacity error/);
    assert.match(c[0]!.body, /HTTP 503/);
    assert.match(c[0]!.body, /Relaunch with `orca_worker_launch` \(leave `agent` and `model` out; the lane picker will choose\), or wait/);
    assert.doesNotMatch(c[0]!.body, /Orca worker finished/);
    const w = h.store.workers[0]!;
    assert.equal(w.closeReason, 'provider_error');
    assert.notEqual(w.closedAt, null);
    assert.deepEqual(h.orca.closed, ['term_1'], 'its terminal is closed so the lane is free');
    assert.equal(h.store.rows[0]!.outcome, 'provider_error');
    assert.deepEqual(h.wakes.map((x) => x.reason), ['orca_worker_no_result']);
    // Nothing more happens on later ticks.
    await tick(h, 3);
    assert.equal(h.wakes.length, 1);
    assert.equal(h.comments.length, 2);
  });
  test('a worker with no last message and no transcript fails as no_result', async () => {
    const h = harness();
    h.orca.readText = new Error('the worker has no readable result yet');
    await launchAndEnd(h, '', []);
    assert.equal(h.store.workers[0]!.closeReason, 'no_result');
    assert.match(h.comments.at(-1)!.body, /Orca has no final message and no transcript/);
  });
  test('a normal result is unchanged: finished comment, no close, transcript read when the last message is empty', async () => {
    const h = harness();
    await launchAndEnd(h, 'PASS. No findings.', okScreen);
    assert.match(h.comments.at(-1)!.body, /\*\*Orca worker finished\*\*/);
    assert.equal(h.store.workers[0]!.closedAt, null);
    const h2 = harness();
    await launchAndEnd(h2, '', okScreen); // Claude/Codex: the transcript has the result even when Orca's last message is empty
    assert.match(h2.comments.at(-1)!.body, /\*\*Orca worker finished\*\*/);
  });
  test('a screen read error never fails a worker on its own', async () => {
    const h = harness();
    await launchAndEnd(h, 'Done.', new Error('terminal read failed'));
    assert.match(h.comments.at(-1)!.body, /\*\*Orca worker finished\*\*/);
  });
  test('failed workers do not count as running or toward today\'s launches', async () => {
    const h = harness();
    h.orca.readText = new Error('agent_no_transcript');
    await launchAndEnd(h, '', capacityScreen);
    assert.equal((await h.store.listWorkers(COMPANY, { open: true })).length, 0, 'no open worker holds a lane');
    const counts = launchesToday(h.settings, await h.store.listWorkers(COMPANY), h.clock.t);
    assert.equal([...counts.values()].reduce((a, b) => a + b, 0), 0, 'not counted toward today\'s launches');
  });
  test('orca_worker_read on a failed worker says it produced no result instead of returning nothing', async () => {
    const h = harness();
    h.orca.readText = new Error('agent_no_transcript');
    await launchAndEnd(h, '', capacityScreen);
    const r = await h.svc.ops.read({ session: SESSION }, RUN);
    assert.match(r.error!, /No result: the worker produced no result — provider capacity error \(closed as provider_error/);
  });
  test('orca_worker_read with no transcript falls back to the terminal screen', async () => {
    const h = harness();
    h.agents.list = [worker({ state: 'done', lastAssistantMessage: '', updatedAt: h.clock.t + 1000 })];
    await h.svc.ops.launch(launchArgs(), RUN);
    h.orca.readText = new Error('agent_no_transcript');
    h.orca.screens.term_1 = okScreen;
    const r = await h.svc.ops.read({ session: SESSION }, RUN);
    assert.equal(r.error, undefined, r.error);
    assert.match(r.content!, /terminal screen follows/);
    assert.match(r.content!, /PASS 065a58dd/);
    assert.doesNotMatch(r.content!, /ctrl\+p commands/);
  });
});

describe('stale worker records', () => {
  test('a finished, reported worker is closed as superseded once a newer worker for the same task and role is launched', async () => {
    const h = harness();
    const OLD = '11111111-aaaa-4000-8000-000000000001';
    const NEW = '11111111-aaaa-4000-8000-000000000002';
    h.agents.list = [worker({ orcaSessionId: OLD, state: 'done', updatedAt: h.clock.t + 1000 })];
    await h.svc.ops.launch(launchArgs(), RUN);
    await tick(h, 2);
    const old = h.store.workers[0]!;
    assert.notEqual(old.firedAt, null);
    // The agent relaunches in the same worktree; the new watch on the worktree used to keep the old record open forever.
    h.clock.t += 5 * 60_000;
    const oldAgent = worker({ orcaSessionId: OLD, state: 'done', updatedAt: h.clock.t - 60_000, paneKey: 'tab0:leaf0' });
    h.agents.list = [oldAgent];
    h.orca.terminals = [{ handle: 'term_old', tabId: 'tab0', leafId: 'leaf0', worktreePath: WORKTREE }, { handle: 'term_1', tabId: 'tab', leafId: 'leaf', worktreePath: WORKTREE }];
    assert.equal((await h.svc.ops.launch(launchArgs(), RUN)).error, undefined);
    h.agents.list = [oldAgent, worker({ orcaSessionId: NEW, state: 'working', updatedAt: h.clock.t + 1000 })];
    await tick(h);
    assert.equal(h.store.workers[0]!.closeReason, 'superseded');
    assert.deepEqual(h.orca.closed, ['term_old']);
    assert.equal(h.store.workers[1]!.closedAt, null, 'the newer worker stays open');
  });
  test('a worker is not superseded by one launched before its result was reported, or for another role', async () => {
    const h = harness();
    const base = { companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, source: 'launched' as const, agentKind: 'claude', model: 'claude-haiku-5-5', rule: 'claude:claude-haiku-5-5', worktree: WORKTREE };
    h.store.workers.push(blankWorker({ ...base, id: 'w-old', purpose: 'implement', sessionId: SESSION, launchedAt: h.clock.t - 3_600_000, firedAt: h.clock.t - 600_000, collectedAt: null }));
    h.store.workers.push(blankWorker({ ...base, id: 'w-review', purpose: 'review', launchedAt: h.clock.t - 300_000 }));
    h.store.workers.push(blankWorker({ ...base, id: 'w-early', purpose: 'implement', launchedAt: h.clock.t - 1_800_000 }));
    h.agents.list = [worker({ state: 'done' })];
    await tick(h);
    assert.equal(h.store.workers[0]!.closedAt, null);
  });
});

describe('verdict hand-off', () => {
  const WAITING = 'cccccccc-0000-4000-8000-000000000896';
  const VERDICT = 'cccccccc-0000-4000-8000-000000001111';
  const QA_AGENT = OTHER_AGENT;
  const event = (over: Record<string, unknown> = {}) => issueEventOf({
    eventType: 'issue.updated', eventId: 'ev-1', companyId: COMPANY, entityId: VERDICT, entityType: 'issue', actorType: 'agent', actorId: QA_AGENT,
    payload: { status: 'done', changes: { status: { from: 'in_review', to: 'done' }, statusVersion: { from: 2, to: 3 } } }, ...over,
  })!;
  function setup(o: { linkByWorker?: boolean; linkByIssue?: boolean; parent?: boolean } = {}) {
    const h = harness();
    h.issues.set(WAITING, { id: WAITING, identifier: 'ALR-896', status: 'in_review', assigneeAgentId: AGENT });
    h.issues.set(VERDICT, { id: VERDICT, identifier: 'ALR-1111', status: 'done', assigneeAgentId: QA_AGENT, title: 'QA verdict for PR 994', parentId: o.parent ? WAITING : 'cccccccc-0000-4000-8000-000000000157' });
    const impl = blankWorker({ id: 'impl-1', companyId: COMPANY, issueId: WAITING, issueIdentifier: 'ALR-896', agentId: AGENT, source: 'launched', purpose: 'implement', agentKind: 'codex', model: 'codex-smart', sessionId: 'd2199db0-0000-4000-8000-000000000001', launchedAt: h.clock.t - 7_200_000 });
    h.store.workers.push(impl);
    h.store.workers.push(blankWorker({ id: 'qa-1', companyId: COMPANY, issueId: VERDICT, issueIdentifier: 'ALR-1111', agentId: QA_AGENT, source: 'launched', purpose: 'qa', agentKind: 'opencode', model: 'omniroute/nvidia-free',
      reviewsWorkerId: o.linkByWorker === false ? null : impl.id, reviewsIssueId: o.linkByIssue ? WAITING : null, launchedAt: h.clock.t - 3_600_000, closedAt: h.clock.t - 600_000, closeReason: 'auto_collected' }));
    return h;
  }
  test('the event is read from the activity payload', () => {
    const e = event();
    assert.deepEqual({ ...e }, { companyId: COMPANY, issueId: VERDICT, from: 'in_review', to: 'done', actorType: 'agent', actorId: QA_AGENT, key: 'v3' });
    assert.equal(issueEventOf({ eventType: 'issue.updated', eventId: 'x', companyId: COMPANY, entityId: VERDICT, entityType: 'issue', payload: { changes: { title: { from: 'a', to: 'b' } } } }), null);
    assert.equal(issueEventOf({ eventType: 'issue.created', eventId: 'x', companyId: COMPANY, entityId: VERDICT, entityType: 'issue', payload: {} }), null);
  });
  test('a QA verdict task marked done wakes the task whose worker it judged (ALR-1111 -> ALR-896)', async () => {
    const h = setup();
    const r = await handoffOnDone(h.svc, event());
    assert.deepEqual(r.woken, ['ALR-896']);
    assert.equal(h.wakes.length, 1);
    assert.equal(h.wakes[0]!.issueId, WAITING);
    assert.equal(h.wakes[0]!.reason, 'orca_verdict_task_done');
    assert.equal(h.wakes[0]!.actingAgentId, AGENT, 'acts for the waiting task\'s assignee');
    assert.equal(h.wakes[0]!.key, `orca-handoff:${VERDICT}:${WAITING}:v3`);
    const c = h.comments.find((x) => x.issueId === WAITING)!;
    assert.match(c.body, /\*\*Verdict task done\*\*/);
    assert.match(c.body, /\[ALR-1111\]\(\/ALR\/issues\/ALR-1111\) "QA verdict for PR 994" was marked done by its assignee; its QA worker judged worker `d2199db0/);
    // A redelivered event changes nothing.
    await handoffOnDone(h.svc, event());
    assert.equal(h.wakes.length, 1);
  });
  test('links through the recorded judged task, and through the parent', async () => {
    const h = setup({ linkByWorker: false, linkByIssue: true });
    assert.deepEqual((await handoffOnDone(h.svc, event({ eventId: 'ev-2', payload: { changes: { status: { from: 'todo', to: 'done' } } } }))).woken, ['ALR-896']);
    const p = setup({ linkByWorker: false, parent: true });
    assert.deepEqual((await handoffOnDone(p.svc, event())).woken, ['ALR-896']);
  });
  test('no recorded link, no verdict worker, not done, or nothing to wake: nobody is woken', async () => {
    const none = setup({ linkByWorker: false });
    assert.deepEqual((await handoffOnDone(none.svc, event())).woken, [], 'a sibling with no recorded link is not guessed');
    const h = setup();
    h.store.workers = h.store.workers.filter((w) => w.purpose !== 'qa');
    assert.deepEqual((await handoffOnDone(h.svc, event())).woken, [], 'not a verdict task');
    const h2 = setup();
    assert.deepEqual((await handoffOnDone(h2.svc, { ...event(), to: 'in_review' })).woken, []);
    const h3 = setup();
    h3.issues.get(WAITING)!.status = 'done';
    assert.deepEqual((await handoffOnDone(h3.svc, event())).woken, [], 'waiting task already closed');
    const h4 = setup();
    assert.deepEqual((await handoffOnDone(h4.svc, { ...event(), actorId: AGENT })).woken, [], 'the waiting assignee closed it itself');
    assert.equal(h4.wakes.length + h3.wakes.length + h2.wakes.length + h.wakes.length + none.wakes.length, 0);
  });
  test('a failed wake is retried by a redelivered event', async () => {
    const h = setup();
    h.fail.wake = true;
    assert.deepEqual((await handoffOnDone(h.svc, event({ eventId: 'ev-3' }))).woken, []);
    h.fail.wake = false;
    assert.deepEqual((await handoffOnDone(h.svc, event({ eventId: 'ev-3' }))).woken, ['ALR-896']);
  });
});
