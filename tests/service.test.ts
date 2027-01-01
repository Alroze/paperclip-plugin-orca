import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, COMPANY, ISSUE, OTHER_AGENT, OTHER_COMPANY, RUN, SESSION, WORKTREE, harness, worker } from './fakes.ts';

const addSession = (h: ReturnType<typeof harness>, over: Record<string, unknown> = {}) =>
  h.svc.add({ task: 'ALR-123', session: SESSION, verify: 'check the diff', ...over }, RUN);
const tick = async (h: ReturnType<typeof harness>, n = 1) => { for (let i = 0; i < n; i++) { h.clock.t += 60_000; await h.svc.poll(); } };

describe('orca_watch_add', () => {
  test('registers for the assignee by identifier or UUID and tells the agent what to do next', async () => {
    const h = harness();
    const r = await addSession(h);
    assert.equal(r.error, undefined);
    assert.match(r.content!, /backstop monitor/);
    assert.match(r.content!, /end this run/);
    assert.equal((r.data as { targetFound: boolean }).targetFound, true);
    assert.equal(h.store.rows.length, 1);
    assert.equal(h.store.rows[0]!.issueId, ISSUE);
    assert.equal(h.store.rows[0]!.issueIdentifier, 'ALR-123');
    const byUuid = await h.svc.add({ task: ISSUE, worktree: WORKTREE, verify: 'v' }, RUN);
    assert.equal(byUuid.error, undefined);
    assert.equal(h.store.rows.length, 2);
  });
  test('rejects an agent that is not the assignee', async () => {
    const h = harness();
    const r = await h.svc.add({ task: 'ALR-123', session: SESSION, verify: 'v' }, { ...RUN, agentId: OTHER_AGENT });
    assert.match(r.error!, /Only the current assignee of ALR-123/);
    assert.equal(h.store.rows.length, 0);
  });
  test('rejects a task in another company and an unknown task', async () => {
    const h = harness();
    assert.match((await h.svc.add({ task: 'ALR-123', session: SESSION, verify: 'v' }, { ...RUN, companyId: OTHER_COMPANY })).error!, /not found/);
    assert.match((await h.svc.add({ task: 'ALR-999', session: SESSION, verify: 'v' }, RUN)).error!, /not found/);
  });
  test('rejects a closed task', async () => {
    const h = harness();
    h.issues.get(ISSUE)!.status = 'done';
    assert.match((await addSession(h)).error!, /is done/);
  });
  test('needs exactly one of session or worktree, plus verify', async () => {
    const h = harness();
    assert.match((await h.svc.add({ task: 'ALR-123', verify: 'v' }, RUN)).error!, /exactly one/);
    assert.match((await h.svc.add({ task: 'ALR-123', session: SESSION, worktree: WORKTREE, verify: 'v' }, RUN)).error!, /exactly one/);
    assert.match((await h.svc.add({ task: 'ALR-123', session: SESSION }, RUN)).error!, /verify is required/);
    assert.match((await h.svc.add({ task: 'ALR-123', session: 'not-a-uuid', verify: 'v' }, RUN)).error!, /UUID/);
    assert.equal(h.store.rows.length, 0);
  });
  test('accepts a target Orca does not list yet and says so', async () => {
    const h = harness();
    h.agents.list = [];
    const r = await addSession(h);
    assert.equal(r.error, undefined);
    assert.match(r.content!, /no Orca session matching/);
    assert.equal(h.store.rows.length, 1);
  });
  test('accepts the watch when the Orca CLI is down and says it was not checked', async () => {
    const h = harness();
    h.agents.list = new Error('spawn failed');
    const r = await addSession(h);
    assert.match(r.content!, /could not be queried/);
    assert.equal(h.store.rows.length, 1);
  });
  test('registering the same target again refreshes the watch instead of adding one', async () => {
    const h = harness();
    const a = await addSession(h);
    h.store.rows[0]!.notWorkingCount = 1;
    const b = await addSession(h, { verify: 'new text' });
    assert.equal(h.store.rows.length, 1);
    assert.equal((a.data as { watchId: string }).watchId, (b.data as { watchId: string }).watchId);
    assert.equal(h.store.rows[0]!.verify, 'new text');
    assert.equal(h.store.rows[0]!.notWorkingCount, 0);
  });
});

describe('orca_watch_list and orca_watch_remove', () => {
  test('lists only this company, optionally one task, with age and last state', async () => {
    const h = harness();
    await addSession(h);
    await tick(h, 3);
    const other = { ...h.store.rows[0]!, id: 'ffffffff-0000-4000-8000-000000000001', companyId: OTHER_COMPANY };
    h.store.rows.push(other);
    const r = await h.svc.list({}, RUN);
    const w = (r.data as { watches: { age: string; lastState: string }[] }).watches;
    assert.equal(w.length, 1);
    assert.equal(w[0]!.age, '3m');
    assert.equal(w[0]!.lastState, 'working');
    assert.equal(((await h.svc.list({ task: 'ALR-123' }, RUN)).data as { watches: unknown[] }).watches.length, 1);
    assert.equal((await h.svc.list({ task: 'ALR-404' }, RUN)).error, 'Task ALR-404 was not found, or it is not visible to you.');
  });
  test('the registering agent and the task assignee may remove; others may not', async () => {
    const h = harness();
    const id = ((await addSession(h)).data as { watchId: string }).watchId;
    // Reassign the task: the registering agent may still remove, the new assignee may too, a third agent may not.
    h.issues.get(ISSUE)!.assigneeAgentId = OTHER_AGENT;
    const third = { ...RUN, agentId: 'aaaaaaaa-0000-4000-8000-000000000003' };
    assert.match((await h.svc.remove({ watchId: id }, third)).error!, /Only the agent that registered/);
    assert.equal(h.store.rows[0]!.status, 'active');
    assert.match((await h.svc.remove({ watchId: id }, { ...RUN, agentId: OTHER_AGENT })).content!, /Removed/);
    assert.equal(h.store.rows[0]!.status, 'removed');
    h.issues.get(ISSUE)!.assigneeAgentId = OTHER_AGENT;
    h.store.rows.push({ ...h.store.rows[0]!, id: 'ffffffff-0000-4000-8000-000000000009', status: 'active' });
    assert.match((await h.svc.remove({ watchId: 'ffffffff-0000-4000-8000-000000000009' }, RUN)).content!, /Removed/);
  });
  test('cannot remove across companies or an unknown id', async () => {
    const h = harness();
    const id = ((await addSession(h)).data as { watchId: string }).watchId;
    assert.match((await h.svc.remove({ watchId: id }, { ...RUN, companyId: OTHER_COMPANY })).error!, /No active watch/);
    assert.match((await h.svc.remove({ watchId: 'nope' }, RUN)).error!, /watch id/);
  });
});

describe('poll', () => {
  test('one CLI call per tick however many watches; no call without watches', async () => {
    const h = harness();
    await tick(h);
    assert.equal(h.cliCalls.n, 0);
    await addSession(h);
    await h.svc.add({ task: 'ALR-123', worktree: WORKTREE, verify: 'v' }, RUN);
    h.cliCalls.n = 0;
    await tick(h, 3);
    assert.equal(h.cliCalls.n, 3);
  });
  test('a long final message is kept whole in the comment, so the verdict survives a lost transcript', async () => {
    const h = harness();
    await addSession(h);
    const long = `Summary ${'x'.repeat(600)}\n\nVERDICT: BLOCK on 173fed6b (missing cancellation test)`;
    h.agents.list = [worker({ state: 'done', lastAssistantMessage: long })];
    await tick(h, 2);
    const body = h.comments[0]!.body;
    assert.match(body, /Full final message/);
    assert.match(body, /> VERDICT: BLOCK on 173fed6b/);
    assert.match(body, /durable result/);
  });
  test('a short final message is not repeated', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done', lastAssistantMessage: 'PASS on abc123.' })];
    await tick(h, 2);
    assert.doesNotMatch(h.comments[0]!.body, /Full final message/);
  });
  test('a finished worker fires after two checks: comment, explicit wakeup, watch done', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done' })];
    await tick(h);
    assert.equal(h.comments.length, 0);
    await tick(h);
    assert.equal(h.comments.length, 1);
    const body = h.comments[0]!.body;
    assert.match(body, /\*\*Orca worker finished\*\*/);
    assert.match(body, new RegExp(SESSION));
    assert.match(body, /alr744/);
    assert.match(body, /\*\*done\*\*/);
    assert.match(body, /To verify: check the diff/);
    assert.equal(h.wakes.length, 1);
    assert.equal(h.wakes[0]!.reason, 'orca_worker_finished');
    assert.equal(h.wakes[0]!.key, `orca-watch:${h.store.rows[0]!.id}:finished`);
    assert.equal(h.store.rows[0]!.status, 'finished');
    assert.equal(h.store.rows[0]!.outcome, 'finished');
    await tick(h, 3);
    assert.equal(h.comments.length, 1, 'a finished watch never fires again');
    assert.equal(h.wakes.length, 1);
  });
  test('a fired watch reads, comments and wakes acting for the agent that registered it (private tasks stay reachable)', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done' })];
    h.gets.length = 0;
    await tick(h, 2);
    assert.deepEqual(h.gets.map((g) => g.actingAgentId), [AGENT]);
    assert.equal(h.comments[0]!.actingAgentId, AGENT);
    assert.equal(h.wakes[0]!.actingAgentId, AGENT);
  });
  test('after a reassignment an open task is still commented on and woken, without acting', async () => {
    const h = harness();
    await addSession(h);
    h.issues.get(ISSUE)!.assigneeAgentId = OTHER_AGENT;
    h.agents.list = [worker({ state: 'done' })];
    await tick(h, 2);
    assert.equal(h.comments.length, 1);
    assert.equal(h.comments[0]!.actingAgentId, undefined);
    assert.equal(h.wakes.length, 1);
    assert.equal(h.wakes[0]!.actingAgentId, undefined);
  });
  test('after a reassignment a private task is skipped: no comment, no wake, watch finished with a note', async () => {
    const h = harness();
    await addSession(h);
    h.privateIssues.add(ISSUE);
    h.issues.get(ISSUE)!.assigneeAgentId = OTHER_AGENT;
    h.agents.list = [worker({ state: 'done' })];
    await tick(h, 2);
    assert.equal(h.comments.length, 0);
    assert.equal(h.wakes.length, 0);
    assert.equal(h.store.rows[0]!.status, 'finished');
    assert.equal(h.store.rows[0]!.outcome, 'issue_not_visible');
    assert.ok(h.logs.some((l) => l.level === 'warn' && /reassigned and is private/.test(l.m)));
  });
  test('a private task still assigned to the registering agent fires as usual', async () => {
    const h = harness();
    await addSession(h);
    h.privateIssues.add(ISSUE);
    h.agents.list = [worker({ state: 'done' })];
    await tick(h, 2);
    assert.equal(h.comments.length, 1);
    assert.equal(h.comments[0]!.actingAgentId, AGENT);
    assert.equal(h.wakes[0]!.actingAgentId, AGENT);
  });
  test('a registering agent that is gone: an open task is read without acting', async () => {
    const h = harness();
    await addSession(h);
    h.goneAgents.add(AGENT);
    h.agents.list = [worker({ state: 'done' })];
    await tick(h, 2);
    assert.equal(h.comments.length, 1);
    assert.equal(h.comments[0]!.actingAgentId, undefined);
  });
  test('a waiting worker says it needs attention', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'blocked' })];
    await tick(h, 2);
    assert.match(h.comments[0]!.body, /Orca worker needs attention/);
  });
  test('a missing worker is closed after two checks', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [];
    await tick(h);
    assert.equal(h.comments.length, 0);
    await tick(h);
    assert.match(h.comments[0]!.body, /Orca worker closed or not found/);
    assert.equal(h.store.rows[0]!.outcome, 'closed');
  });
  test('a watch expires after 24h with a comment and a wakeup', async () => {
    const h = harness();
    await addSession(h);
    h.clock.t += 24 * 3_600_000;
    await tick(h);
    assert.match(h.comments[0]!.body, /Orca watch expired/);
    assert.equal(h.store.rows[0]!.status, 'expired');
    assert.equal(h.wakes[0]!.key, `orca-watch:${h.store.rows[0]!.id}:expired`);
  });
  test('an overlapping tick does nothing', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done' })];
    h.store.rows[0]!.notWorkingCount = 1;
    await Promise.all([h.svc.poll(), h.svc.poll()]);
    assert.equal(h.comments.length, 1);
  });
});

describe('idempotent wakeup', () => {
  test('a failed comment gives the watch back, then the retry fires once with the same key', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done' })];
    h.store.rows[0]!.notWorkingCount = 1;
    h.fail.comment = true;
    await tick(h);
    assert.equal(h.store.rows[0]!.status, 'active');
    assert.equal(h.wakes.length, 0);
    h.fail.comment = false;
    await tick(h);
    assert.equal(h.comments.length, 1);
    assert.equal(h.wakes.length, 1);
    assert.equal(h.store.rows[0]!.status, 'finished');
  });
  test('the key is stable per watch and outcome, so a repeated wakeup call is deduplicated by the host', async () => {
    const h = harness();
    await addSession(h);
    const id = h.store.rows[0]!.id;
    const call = () => h.svc.d.issues.wake(ISSUE, COMPANY, { reason: 'orca_worker_finished', idempotencyKey: `orca-watch:${id}:finished` });
    assert.equal((await call()).queued, true);
    assert.equal((await call()).queued, false);
  });
  test('a refused wakeup is logged; the comment stays and the watch is done', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done' })];
    h.store.rows[0]!.notWorkingCount = 1;
    h.fail.wake = true;
    await tick(h);
    assert.equal(h.comments.length, 1);
    assert.equal(h.store.rows[0]!.status, 'finished');
    assert.ok(h.logs.some((l) => l.level === 'warn' && /wake-up failed/.test(l.m)));
  });
});

describe('done and cancelled tasks', () => {
  for (const status of ['done', 'cancelled']) {
    test(`a watch on a ${status} task closes quietly`, async () => {
      const h = harness();
      await addSession(h);
      h.agents.list = [worker({ state: 'done' })];
      h.store.rows[0]!.notWorkingCount = 1;
      h.issues.get(ISSUE)!.status = status;
      await tick(h);
      assert.equal(h.comments.length, 0);
      assert.equal(h.wakes.length, 0);
      assert.equal(h.store.rows[0]!.status, 'finished');
      assert.equal(h.store.rows[0]!.outcome, `issue_${status}`);
    });
  }
  test('a vanished task closes quietly; a lookup error keeps the watch', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done' })];
    h.store.rows[0]!.notWorkingCount = 1;
    h.fail.get = true;
    await tick(h);
    assert.equal(h.store.rows[0]!.status, 'active');
    h.fail.get = false;
    h.issues.clear();
    await tick(h);
    assert.equal(h.store.rows[0]!.outcome, 'issue_not_visible');
    assert.equal(h.comments.length, 0);
  });
});

describe('Orca CLI failures', () => {
  test('watches survive failures, counters stay put, and recovery resumes the debounce', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = [worker({ state: 'done' })];
    await tick(h);
    assert.equal(h.store.rows[0]!.notWorkingCount, 1);
    h.agents.list = new Error('orca crashed');
    await tick(h, 3);
    assert.equal(h.store.rows[0]!.status, 'active');
    assert.equal(h.store.rows[0]!.notWorkingCount, 1);
    assert.equal(h.svc.cliFailures, 3);
    h.agents.list = [worker({ state: 'done' })];
    await tick(h);
    assert.equal(h.svc.cliFailures, 0);
    assert.equal(h.comments.length, 1);
  });
  test('after cliFailureAlertAfter failures it logs an error once and reports unhealthy', async () => {
    const h = harness({ cliFailureAlertAfter: 3 });
    await addSession(h);
    h.agents.list = new Error('orca crashed');
    await tick(h, 2);
    assert.equal(h.svc.health(h.settings).status, 'ok');
    await tick(h, 3);
    assert.equal(h.logs.filter((l) => l.level === 'error').length, 1);
    const health = h.svc.health(h.settings);
    assert.equal(health.status, 'error');
    assert.match(health.message!, /5 times in a row: orca crashed/);
  });
  test('an expired watch still fires while the CLI is down', async () => {
    const h = harness();
    await addSession(h);
    h.agents.list = new Error('down');
    h.clock.t += 25 * 3_600_000;
    await tick(h);
    assert.equal(h.store.rows[0]!.status, 'expired');
    assert.equal(h.comments.length, 1);
  });
});

test('settings are read for the company being worked on (background calls need it) and health needs none', async () => {
  const { harness, COMPANY, SESSION, RUN } = await import('./fakes.ts');
  const h = harness();
  const seen: (string | undefined)[] = [];
  const base = h.svc.d.settings;
  (h.svc.d as { settings: typeof base }).settings = async (c?: string) => { seen.push(c); return base(c); };
  await h.svc.add({ task: 'ALR-123', session: SESSION, verify: 'v' }, RUN);
  await h.svc.poll();
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((c) => c === COMPANY));
  assert.equal(h.svc.lastSettings?.finishedAfterChecks, 2);
});
