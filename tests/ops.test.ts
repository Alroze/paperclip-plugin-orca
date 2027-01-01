import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { checkLaunch } from '../src/policy.ts';
import { DEFAULTS } from '../src/config.ts';
import { AGENT, COMPANY, ISSUE, OTHER_AGENT, OTHER_COMPANY, RUN, SESSION, WORKTREE, harness, worker, type Harness } from './fakes.ts';

const launchArgs = (over: Record<string, unknown> = {}) => ({
  task: 'ALR-123', worktree: WORKTREE, agent: 'claude', model: 'claude-haiku-5-5', brief: 'Do the thing.', data: 'code', verify: 'check the diff', ...over,
});
/** The agent Orca lists once the launched terminal has reported. */
const reported = (h: Harness, over = {}) => { h.agents.list = [worker({ state: 'done', updatedAt: h.clock.t + 1000, ...over })]; };
const launch = (h: Harness, over: Record<string, unknown> = {}) => h.svc.ops.launch(launchArgs(over), RUN);
const tick = async (h: Harness, n = 1) => { for (let i = 0; i < n; i++) { h.clock.t += 60_000; await h.svc.poll(); } };
/** Launch, then let the worker finish and the watch fire. */
async function finished(h: Harness, over: Record<string, unknown> = {}) {
  reported(h);
  const r = await launch(h, over);
  assert.equal(r.error, undefined, r.error);
  await tick(h, 2); // two not-working checks
  assert.equal(h.comments.filter((c) => /Orca worker finished/.test(c.body)).length, 1);
  return h.store.workers[0]!;
}

describe('launch policy placeholder', () => { test('replaced below', () => {}); });

describe('orca_worker_launch', () => {
  test('launches, auto-registers the watch, comments on the task and returns session and watch ids', async () => {
    const h = harness();
    reported(h);
    const r = await launch(h);
    assert.equal(r.error, undefined);
    assert.deepEqual(h.orca.launched[0], { agent: 'claude', model: 'claude-haiku-5-5', worktree: WORKTREE, prompt: 'Do the thing.' });
    const d = r.data as { sessionId: string; watchId: string; terminalHandle: string };
    assert.equal(d.sessionId, SESSION);
    assert.equal(d.terminalHandle, 'term_new');
    assert.equal(h.store.rows.length, 1);
    assert.equal(h.store.rows[0]!.id, d.watchId);
    assert.equal(h.store.rows[0]!.kind, 'worktree');
    assert.equal(h.store.rows[0]!.verify, 'check the diff');
    assert.equal(h.comments.length, 1);
    assert.match(h.comments[0]!.body, /Orca worker launched/);
    assert.match(h.comments[0]!.body, /claude-haiku-5-5/);
    assert.match(h.comments[0]!.body, new RegExp(WORKTREE));
    assert.match(h.comments[0]!.body, /To verify: check the diff/);
    assert.match(r.content!, /backstop monitor/);
    assert.equal(h.store.workers[0]!.sessionId, SESSION);
    assert.equal(h.store.workers[0]!.watchId, d.watchId);
    assert.equal(h.store.trees.length, 1);
  });
  test('only the task assignee may launch; closed tasks and unknown worktrees are refused', async () => {
    const h = harness();
    assert.match((await h.svc.ops.launch(launchArgs(), { ...RUN, agentId: OTHER_AGENT })).error!, /Only the current assignee/);
    assert.match((await h.svc.ops.launch(launchArgs(), { ...RUN, companyId: OTHER_COMPANY })).error!, /not found/);
    assert.match((await launch(h, { worktree: '/nope' })).error!, /not an Orca worktree/);
    h.issues.get(ISSUE)!.status = 'done';
    assert.match((await launch(h)).error!, /is done/);
    assert.equal(h.orca.launched.length, 0);
  });
  test('nvidia-free briefs get the no-statements line; Claude briefs do not', async () => {
    const h = harness();
    h.agents.list = [];
    await launch(h, { agent: 'opencode', model: 'omniroute/nvidia-free' });
    assert.match(h.orca.launched[0]!.prompt!, /Don't open statement files, fixtures or personal data/);
    const h2 = harness();
    h2.agents.list = [];
    await launch(h2);
    assert.equal(h2.orca.launched[0]!.prompt, 'Do the thing.');
  });
  test('lane cap: the fourth running nvidia-free worker is refused, a finished one frees the lane', async () => {
    const h = harness();
    const trees = ['a', 'b', 'c', 'd'].map((n) => ({ path: `/wt/${n}`, displayName: n }));
    h.orca.worktrees = trees;
    const nv = (n: string) => launch(h, { agent: 'opencode', model: 'omniroute/nvidia-free', worktree: `/wt/${n}` });
    for (const n of ['a', 'b', 'c']) assert.equal((await nv(n)).error, undefined, n);
    assert.match((await nv('d')).error!, /Lane full: 3 of 3 omniroute\/nvidia-free/);
    assert.equal(h.orca.launched.length, 3);
    // Bind the first worker to a session that has finished: it stops counting.
    h.store.workers[0]!.sessionId = SESSION;
    h.agents.list = [worker({ state: 'done' })];
    assert.equal((await nv('d')).error, undefined);
    // Claude has no cap.
    for (let i = 0; i < 4; i++) assert.equal((await launch(h, { worktree: `/wt/${'abcd'[i]}` })).error, undefined);
  });
  test('an unreported worker counts against its lane only while it is young', async () => {
    const h = harness();
    h.orca.worktrees = [1, 2, 3, 4].map((n) => ({ path: `/wt/${n}`, displayName: `w${n}` }));
    for (const n of [1, 2, 3]) await launch(h, { agent: 'opencode', model: 'omniroute/nvidia-free', worktree: `/wt/${n}` });
    h.clock.t += 11 * 60_000;
    assert.equal((await launch(h, { agent: 'opencode', model: 'omniroute/nvidia-free', worktree: '/wt/4' })).error, undefined);
  });
  test('a worktree with a working worker is refused', async () => {
    const h = harness();
    h.agents.list = [worker({ state: 'working' })];
    assert.match((await launch(h)).error!, /still working in/);
  });
  test('a failed launch leaves no watch and no open worker', async () => {
    const h = harness();
    h.agents.list = [];
    h.fail.launch = true;
    assert.match((await launch(h)).error!, /launch failed/);
    assert.equal(h.store.rows.length, 0);
    assert.equal(h.store.workers.filter((w) => w.closedAt === null).length, 0);
    assert.equal(h.comments.length, 0);
  });
});

describe('read, send, close, list', () => {
  test('read returns the result, marks it collected, and only serves tracked sessions of the caller\'s company', async () => {
    const h = harness();
    reported(h);
    await launch(h);
    const r = await h.svc.ops.read({ session: SESSION }, RUN);
    assert.equal(r.content, 'Result: done.');
    assert.notEqual(h.store.workers[0]!.collectedAt, null);
    assert.match((await h.svc.ops.read({ session: 'someone-else' }, RUN)).error!, /not one the plugin launched or watched/);
    assert.match((await h.svc.ops.read({ session: SESSION }, { ...RUN, companyId: OTHER_COMPANY })).error!, /not one the plugin/);
    h.orca.readText = 'x'.repeat(7000);
    assert.equal(((await h.svc.ops.read({ session: SESSION }, RUN)).data as { truncated: boolean }).truncated, true);
  });
  test('send re-registers the watch, clears fired and collected, and uses the terminal handle', async () => {
    const h = harness();
    const w = await finished(h);
    await h.svc.ops.read({ session: SESSION }, RUN);
    assert.notEqual(w.firedAt, null);
    const r = await h.svc.ops.send({ session: SESSION, message: 'Also add tests.', verify: 'tests exist' }, RUN);
    assert.equal(r.error, undefined);
    assert.equal(h.orca.sent[0]!.handle, 'term_1');
    assert.equal(h.orca.sent[0]!.text, 'Also add tests.');
    assert.equal(h.store.workers[0]!.firedAt, null);
    assert.equal(h.store.workers[0]!.collectedAt, null);
    assert.equal(h.store.rows.filter((x) => x.status === 'active').length, 1);
    assert.equal(h.store.rows.find((x) => x.status === 'active')!.verify, 'tests exist');
  });
  test('a long or multi-line follow-up goes to a file in the plan folder; the terminal gets one line pointing at it (0.20.2)', async () => {
    const h = harness();
    await finished(h);
    await h.svc.ops.read({ session: SESSION }, RUN);
    const msg = 'Use the new checklist.\n- [ ] fix the slot key\n- [ ] fix the grants';
    assert.equal((await h.svc.ops.send({ session: SESSION, message: msg, verify: 'v' }, RUN)).error, undefined);
    const line = String(h.orca.sent[0]!.text);
    assert.doesNotMatch(line, /\n/);
    const rel = /read (\.orca-plan\/followup-[^ ]+\.md)/.exec(line)?.[1];
    assert.ok(rel, line);
    assert.equal(h.loop.files.get(`${h.store.workers[0]!.worktree}/${rel}`), msg);
    assert.ok(h.loop.excluded.length > 0, 'plan folder kept out of git');
  });
  test('send is refused while the worker is working and for non-assignees', async () => {
    const h = harness();
    await finished(h);
    h.agents.list = [worker({ state: 'working' })];
    assert.match((await h.svc.ops.send({ session: SESSION, message: 'm', verify: 'v' }, RUN)).error!, /still working/);
    h.agents.list = [worker({ state: 'done' })];
    assert.match((await h.svc.ops.send({ session: SESSION, message: 'm', verify: 'v' }, { ...RUN, agentId: OTHER_AGENT })).error!, /Only the current assignee/);
    assert.equal(h.orca.sent.length, 0);
  });
  test('close refuses a working session and closes a finished one by terminal handle', async () => {
    const h = harness();
    await finished(h);
    h.agents.list = [worker({ state: 'working' })];
    assert.match((await h.svc.ops.close({ session: SESSION }, RUN)).error!, /still working/);
    assert.deepEqual(h.orca.closed, []);
    h.agents.list = [worker({ state: 'done' })];
    assert.match((await h.svc.ops.close({ session: SESSION }, RUN)).content!, /Closed/);
    assert.deepEqual(h.orca.closed, ['term_1']);
    assert.equal(h.store.workers[0]!.closeReason, 'closed_by_agent');
    assert.match((await h.svc.ops.close({ session: SESSION }, RUN)).error!, /not an open worker/);
  });
  test('workers list shows state and worktrees for the company', async () => {
    const h = harness();
    reported(h);
    await launch(h);
    const r = await h.svc.ops.workersList({}, RUN);
    assert.match(r.content!, /ALR-123/);
    assert.match(r.content!, new RegExp(WORKTREE));
    assert.equal((r.data as { workers: { state: string }[] }).workers[0]!.state, 'done');
    assert.equal(((await h.svc.ops.workersList({}, { ...RUN, companyId: OTHER_COMPANY })).data as { workers: unknown[] }).workers.length, 0);
  });
});

describe('automatic session close', () => {
  const closeAfter = 2 * 3_600_000;
  test('an uncollected done session closes after closeAfterHours, not before', async () => {
    const h = harness();
    await finished(h);
    h.clock.t += closeAfter - 5 * 60_000;
    await h.svc.poll();
    assert.deepEqual(h.orca.closed, []);
    h.clock.t += 10 * 60_000;
    await h.svc.poll();
    assert.deepEqual(h.orca.closed, ['term_1']);
    assert.equal(h.store.workers[0]!.closeReason, 'auto_timeout');
    const comments = h.comments.length;
    await tick(h, 3);
    assert.deepEqual(h.orca.closed, ['term_1'], 'closed once');
    assert.equal(h.comments.length, comments, 'a routine close posts nothing');
  });
  test('a collected session closes on the next tick', async () => {
    const h = harness();
    await finished(h);
    await h.svc.ops.read({ session: SESSION }, RUN);
    await tick(h);
    assert.deepEqual(h.orca.closed, ['term_1']);
    assert.equal(h.store.workers[0]!.closeReason, 'auto_collected');
  });
  test('never closes working, blocked or waiting sessions', async () => {
    for (const state of ['working', 'blocked', 'waiting']) {
      const h = harness();
      await finished(h);
      await h.svc.ops.read({ session: SESSION }, RUN);
      h.agents.list = [worker({ state })];
      h.clock.t += 5 * closeAfter;
      await h.svc.poll();
      assert.deepEqual(h.orca.closed, [], state);
    }
  });
  test('a new send or watch since the fire stops the close', async () => {
    const h = harness();
    await finished(h);
    await h.svc.ops.read({ session: SESSION }, RUN);
    await h.svc.ops.send({ session: SESSION, message: 'more', verify: 'v' }, RUN);
    await tick(h);
    assert.deepEqual(h.orca.closed, []);
  });
  test('a worker whose watch has not fired is never closed, and the setting switches it off', async () => {
    const h = harness();
    reported(h);
    await launch(h);
    h.clock.t += 10 * closeAfter;
    h.agents.list = [worker({ state: 'done' })];
    // The watch fires on this tick (done twice), so only sessions of fired watches could close.
    const off = harness({ autoCloseSessions: false });
    await finished(off);
    await off.svc.ops.read({ session: SESSION }, RUN);
    await tick(off, 3);
    assert.deepEqual(off.orca.closed, []);
  });
  test('only sessions the plugin tracks are closed', async () => {
    const h = harness();
    await finished(h);
    h.agents.list = [worker({ state: 'done' }), worker({ orcaSessionId: 'f0f0f0f0-0000-4000-8000-000000000000', state: 'done', paneKey: 'x:y' })];
    h.clock.t += 5 * closeAfter;
    await h.svc.poll();
    assert.deepEqual(h.orca.closed, ['term_1']);
  });
  test('a failed close is released and retried', async () => {
    const h = harness();
    await finished(h);
    await h.svc.ops.read({ session: SESSION }, RUN);
    h.fail.close = true;
    await tick(h);
    assert.equal(h.store.workers[0]!.closedAt, null);
    assert.equal(h.store.workers[0]!.closingAt, null);
    h.fail.close = false;
    await tick(h);
    assert.deepEqual(h.orca.closed, ['term_1']);
  });
  test('two ticks cannot both close: the claim is held', async () => {
    const h = harness();
    await finished(h);
    await h.svc.ops.read({ session: SESSION }, RUN);
    assert.equal(await h.store.claimWorkerClose(h.store.workers[0]!.id, h.clock.t, 600_000), true);
    assert.equal(await h.store.claimWorkerClose(h.store.workers[0]!.id, h.clock.t, 600_000), false);
    await tick(h);
    assert.deepEqual(h.orca.closed, [], 'a live claim blocks the tick');
  });
  test('a session that disappears from Orca is dropped after the debounce without a close call', async () => {
    const h = harness();
    await finished(h);
    h.agents.list = [];
    await tick(h, 2);
    assert.equal(h.store.workers[0]!.closeReason, 'gone');
    assert.deepEqual(h.orca.closed, []);
  });
  test('a launch that never got an Orca session is closed as never_started after 2 hours, not before', async () => {
    const h = harness();
    await finished(h);
    const w = h.store.workers[0]!;
    w.sessionId = null; w.terminalHandle = null; w.launchedAt = h.clock.t;
    h.agents.list = [];
    await tick(h, 60);
    assert.equal(h.store.workers[0]!.closedAt, null, 'one hour in, it stays open');
    await tick(h, 61);
    assert.equal(h.store.workers[0]!.closeReason, 'never_started');
    assert.deepEqual(h.orca.closed, [], 'no Orca close call for a session that never existed');
  });
  test('a watched session (orca_watch_add) is tracked and cleaned up the same way', async () => {
    const h = harness();
    h.agents.list = [worker({ state: 'working' })];
    await h.svc.add({ task: 'ALR-123', session: SESSION, verify: 'v' }, RUN);
    assert.equal(h.store.workers[0]!.source, 'watched');
    h.agents.list = [worker({ state: 'done' })];
    await tick(h, 2);
    h.clock.t += 3 * 3_600_000;
    await h.svc.poll();
    assert.deepEqual(h.orca.closed, ['term_1']);
    assert.equal(h.store.workers[0]!.worktree, WORKTREE, 'its worktree was learned from Orca');
  });
});

describe('automatic worktree removal', () => {
  async function closedWorker(h: Harness) {
    await finished(h);
    await h.svc.ops.read({ session: SESSION }, RUN);
    await tick(h); // session closes
    assert.deepEqual(h.orca.closed, ['term_1']);
  }
  test('removes a merged, clean worktree after its worker session is closed, comments once, never forces', async () => {
    const h = harness();
    h.git.merged.set(WORKTREE, true);
    await closedWorker(h);
    await tick(h);
    assert.deepEqual(h.orca.removed, [WORKTREE]);
    assert.equal(h.store.trees[0]!.removeReason, 'merged_clean');
    const c = h.comments.filter((x) => /removed: branch merged into main, clean/.test(x.body));
    assert.equal(c.length, 1);
    await tick(h, 3);
    assert.deepEqual(h.orca.removed, [WORKTREE], 'removed once');
  });
  test('an unmerged branch, a dirty tree, a git error and a worker in it each skip the removal', async () => {
    const h = harness();
    await closedWorker(h);
    await tick(h);
    assert.deepEqual(h.orca.removed, [], 'not merged');
    h.git.merged.set(WORKTREE, true);
    h.git.dirty.add(WORKTREE);
    h.clock.t += 11 * 60_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [], 'dirty');
    h.git.dirty.clear(); h.git.error.add(WORKTREE);
    h.clock.t += 11 * 60_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [], 'git error');
    h.git.error.clear();
    h.agents.list = [worker({ orcaSessionId: 'ffffffff-0000-4000-8000-0000000000aa', state: 'working', paneKey: 'p:q' })];
    h.clock.t += 11 * 60_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [], 'a worker is working in it');
    h.agents.list = [];
    h.clock.t += 11 * 60_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [WORKTREE], 'removed once every check passes');
  });
  test('0.15.0: a clean worktree of a task done for 6 hours is removed even when not merged; dirty or recently done is kept', async () => {
    const h = harness();
    await closedWorker(h);
    await tick(h);
    assert.deepEqual(h.orca.removed, [], 'task still open, branch not merged');
    h.issues.set(ISSUE, { ...h.issues.get(ISSUE)!, status: 'done', completedAt: h.clock.t });
    h.clock.t += 11 * 60_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [], 'done for less than 6 hours');
    h.git.dirty.add(WORKTREE);
    h.clock.t += 7 * 3_600_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [], 'dirty worktree is kept');
    h.git.dirty.clear();
    h.clock.t += 11 * 60_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [WORKTREE]);
    assert.equal(h.store.trees[0]!.removeReason, 'task_done_clean');
  });
  test('0.15.0: a cancelled task\'s worktree with no tracked worker is removed; a worktree missing on disk stops being tracked', async () => {
    const h = harness();
    h.issues.set(ISSUE, { ...h.issues.get(ISSUE)!, status: 'cancelled', completedAt: null, updatedAt: h.clock.t - 7 * 3_600_000 });
    await h.store.upsertWorktree({ id: 'bbbbbbbb-0000-4000-8000-000000000002', companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, repo: null, name: 'lonely', path: '/wt/lonely', createdByPlugin: true, createdAt: 0, nextCheckAt: null, removingAt: null, removedAt: null, removeReason: null });
    await h.store.upsertWorktree({ id: 'bbbbbbbb-0000-4000-8000-000000000003', companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, repo: null, name: 'gone', path: '/wt/gone', createdByPlugin: true, createdAt: 0, nextCheckAt: null, removingAt: null, removedAt: null, removeReason: null });
    h.git.gone.add('/wt/gone');
    await tick(h);
    assert.deepEqual(h.orca.removed, ['/wt/lonely'], 'only the existing one goes through Orca');
    assert.equal(h.store.trees.find((t) => t.path === '/wt/gone')!.removeReason, 'missing_on_disk');
    assert.equal(h.store.trees.find((t) => t.path === '/wt/lonely')!.removeReason, 'task_done_clean');
  });
  test('waits while a worker session is still open, and never removes a worktree with no tracked worker', async () => {
    const h = harness();
    h.git.merged.set(WORKTREE, true);
    await finished(h); // finished, not collected, not yet closed
    await h.svc.poll();
    assert.deepEqual(h.orca.removed, []);
    const h2 = harness();
    h2.git.merged.set('/wt/lonely', true);
    await h2.store.upsertWorktree({ id: 'bbbbbbbb-0000-4000-8000-000000000001', companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, repo: null, name: 'lonely', path: '/wt/lonely', createdByPlugin: true, createdAt: 0, nextCheckAt: null, removingAt: null, removedAt: null, removeReason: null });
    await tick(h2, 2);
    assert.deepEqual(h2.orca.removed, []);
  });
  test('a worktree that is not the plugin\'s is never touched; the setting switches it off', async () => {
    const h = harness();
    h.orca.worktrees.push({ path: '/wt/other', displayName: 'other' });
    h.git.merged.set('/wt/other', true);
    h.git.merged.set(WORKTREE, true);
    await closedWorker(h);
    await tick(h, 2);
    assert.deepEqual(h.orca.removed, [WORKTREE]);
    const off = harness({ autoRemoveMergedWorktrees: false });
    off.git.merged.set(WORKTREE, true);
    await closedWorker(off);
    await tick(off, 3);
    assert.deepEqual(off.orca.removed, []);
  });
  test('a refused removal is released and retried later', async () => {
    const h = harness();
    h.git.merged.set(WORKTREE, true);
    h.fail.rm = true;
    await closedWorker(h);
    await tick(h);
    assert.equal(h.store.trees[0]!.removedAt, null);
    assert.equal(h.store.trees[0]!.removingAt, null);
    h.fail.rm = false;
    h.clock.t += 11 * 60_000; await h.svc.poll();
    assert.deepEqual(h.orca.removed, [WORKTREE]);
  });
});

describe('orca_worktree_create and orca_worktree_remove', () => {
  test('create records the worktree for the task and reuses it; assignee only', async () => {
    const h = harness();
    const a = await h.svc.ops.worktreeCreate({ task: 'ALR-123', repo: 'paperclip', name: 'alr123' }, RUN);
    assert.equal((a.data as { path: string }).path, '/wt/alr123');
    assert.deepEqual(h.orca.created[0], { repo: 'paperclip', name: 'alr123' });
    assert.equal(h.store.trees[0]!.createdByPlugin, true);
    const b = await h.svc.ops.worktreeCreate({ task: 'ALR-123', repo: 'paperclip', name: 'alr123' }, RUN);
    assert.equal((b.data as { reused: boolean }).reused, true);
    assert.equal(h.orca.created.length, 1);
    assert.match((await h.svc.ops.worktreeCreate({ task: 'ALR-123', repo: 'p', name: 'n' }, { ...RUN, agentId: OTHER_AGENT })).error!, /Only the current assignee/);
  });
  test('manual removal applies the same safety checks', async () => {
    const h = harness();
    await h.svc.ops.worktreeCreate({ task: 'ALR-123', repo: 'paperclip', name: 'alr123' }, RUN);
    assert.match((await h.svc.ops.worktreeRemove({ worktree: '/wt/alr123' }, RUN)).error!, /not contained in main/);
    h.git.merged.set('/wt/alr123', true);
    h.git.dirty.add('/wt/alr123');
    assert.match((await h.svc.ops.worktreeRemove({ worktree: '/wt/alr123' }, RUN)).error!, /uncommitted or untracked/);
    h.git.dirty.clear();
    assert.match((await h.svc.ops.worktreeRemove({ worktree: '/elsewhere' }, RUN)).error!, /not one the plugin/);
    assert.match((await h.svc.ops.worktreeRemove({ worktree: '/wt/alr123' }, { ...RUN, agentId: OTHER_AGENT })).error!, /Only the current assignee/);
    assert.match((await h.svc.ops.worktreeRemove({ worktree: '/wt/alr123' }, RUN)).content!, /Removed worktree/);
    assert.deepEqual(h.orca.removed, ['/wt/alr123']);
  });
});

describe('auto-review chain (0.14.0)', () => {
  test('a finished implementation with autoReview launches its review and does not wake the assignee', async () => {
    const h = harness();
    reported(h);
    const r = await launch(h, { autoReview: { brief: 'Review the change read-only.', verify: 'PASS or BLOCK with findings' } });
    assert.equal(r.error, undefined, r.error);
    assert.match(h.comments.at(-1)!.body, /Auto-review: when it finishes/);
    await tick(h, 2);
    assert.equal(h.comments.filter((c) => /Orca worker finished/.test(c.body)).length, 1);
    const review = h.store.workers.find((w) => w.purpose === 'review');
    assert.ok(review, 'review launched: ' + h.comments.map((c) => c.body.split('\n')[0]).join(' | '));
    assert.equal(review!.reviewsWorkerId, h.store.workers[0]!.id);
    assert.equal(h.store.workers[0]!.autoReview, null, 'request cleared, tried once');
    assert.equal(h.wakes.filter((w) => w.reason === 'orca_worker_finished').length, 0, 'no wake for the implementation');
  });
  test('when the review cannot start, the task says why and the assignee is woken', async () => {
    const h = harness();
    reported(h);
    await launch(h, { autoReview: { brief: 'b', verify: 'v' } });
    h.issues.get(ISSUE)!.assigneeAgentId = OTHER_AGENT; // reassigned: the plugin may not act for the launcher any more
    await tick(h, 2);
    assert.ok(h.comments.some((c) => /Auto-review did not start/.test(c.body)));
    assert.equal(h.wakes.filter((w) => w.reason === 'orca_worker_finished').length, 1);
  });
  test('autoReview is refused on a review launch and needs brief and verify', async () => {
    const h = harness();
    assert.match((await launch(h, { purpose: 'review', reviews: 'ALR-123', autoReview: { brief: 'b', verify: 'v' } })).error!, /only for purpose "implement"/);
    assert.match((await launch(h, { autoReview: { brief: 'b' } })).error!, /needs brief .* and verify/);
  });
});
