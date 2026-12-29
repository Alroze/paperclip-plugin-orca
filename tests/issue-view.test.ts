import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { issueOrca, redact, HISTORY_LIMIT } from '../src/issue-view.ts';
import { blankWorker } from '../src/ops.ts';
import type { WorkerRow } from '../src/store.ts';
import { AGENT, COMPANY, ISSUE, OTHER_COMPANY, WORKTREE, harness, worker, type Harness } from './fakes.ts';

const OTHER_ISSUE = 'cccccccc-0000-4000-8000-000000000002';
let n = 0;
const add = (h: Harness, over: Partial<WorkerRow> = {}): WorkerRow => {
  const w = blankWorker({
    id: `ffffffff-1000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, source: 'launched',
    launchedAt: h.clock.t - 30 * 60_000, agentKind: 'opencode', model: 'omniroute/orca-developer-secure', rule: 'opencode:omniroute/orca-developer-secure', provider: 'nvidia', purpose: 'implement',
    worktree: WORKTREE, sessionId: `00000000-1000-4000-8000-${String(n).padStart(12, '0')}`, lane: 1, ...over,
  });
  h.store.workers.push(w);
  return w;
};

describe('issue-orca data', () => {
  test('empty state for a task without workers', async () => {
    const h = harness();
    const r = await issueOrca(h.svc, COMPANY, ISSUE);
    assert.equal(r.visible, true);
    assert.deepEqual([r.active.length, r.history.length, r.reviews.length, r.activeCount], [0, 0, 0, 0]);
    assert.equal(h.cliCalls.n, 0, 'no CLI call without open workers');
  });

  test('splits running, finished-but-open and closed workers; newest history first', async () => {
    const h = harness();
    const run = add(h, { lane: 2 });
    const fin = add(h, { launchedAt: h.clock.t - 120 * 60_000, firedAt: h.clock.t - 100 * 60_000 });
    const old = add(h, { launchedAt: h.clock.t - 300 * 60_000, closedAt: h.clock.t - 280 * 60_000, closeReason: 'auto_collected', purpose: 'review' });
    const newer = add(h, { launchedAt: h.clock.t - 200 * 60_000, closedAt: h.clock.t - 190 * 60_000, closeReason: 'no_result' });
    add(h, { issueId: OTHER_ISSUE, issueIdentifier: 'ALR-9' }); // another task's worker never shows
    h.agents.list = [worker({ orcaSessionId: run.sessionId!, state: 'working' }), worker({ orcaSessionId: fin.sessionId!, state: 'done' })];
    const r = await issueOrca(h.svc, COMPANY, ISSUE);
    assert.deepEqual(r.active.map((x) => x.id), [run.id]);
    assert.deepEqual(r.lanes, ['Development lane 2']);
    assert.equal(r.activeCount, 1);
    assert.equal(r.waitingCount, 1);
    assert.deepEqual(r.history.map((x) => x.id), [fin.id, newer.id, old.id]);
    assert.equal(r.history[1]!.closeReason, 'no_result');
    assert.equal(r.history[2]!.roleLabel, 'Review');
    assert.equal(r.history[2]!.durationMs, 20 * 60_000);
    assert.equal(r.active[0]!.durationMs, 30 * 60_000);
    assert.equal(h.cliCalls.n, 1);
  });

  test('history is limited', async () => {
    const h = harness();
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) add(h, { launchedAt: h.clock.t - (i + 1) * 60_000, closedAt: h.clock.t - i * 60_000, closeReason: 'auto_collected' });
    const r = await issueOrca(h.svc, COMPANY, ISSUE);
    assert.equal(r.history.length, HISTORY_LIMIT);
    assert.equal(r.historyTruncated, true);
  });

  test('review links in both directions with the reviewer model', async () => {
    const h = harness();
    h.issues.set(OTHER_ISSUE, { id: OTHER_ISSUE, identifier: 'ALR-9', status: 'in_progress', assigneeAgentId: AGENT });
    // another task's worker reviews this task
    add(h, { issueId: OTHER_ISSUE, issueIdentifier: 'ALR-9', purpose: 'review', reviewsIssueId: ISSUE, agentKind: 'claude', model: 'claude-sonnet-5-6', provider: 'anthropic', closedAt: h.clock.t, closeReason: 'auto_collected' });
    // this task's worker reviews another task
    add(h, { purpose: 'qa', reviewsIssueId: OTHER_ISSUE, model: 'omniroute/strata-qwen4', provider: 'local', launchedAt: h.clock.t - 10 * 60_000 });
    h.agents.list = [];
    const r = await issueOrca(h.svc, COMPANY, ISSUE);
    const by = r.reviews.find((x) => x.direction === 'reviewed-by')!;
    const of = r.reviews.find((x) => x.direction === 'reviews')!;
    assert.deepEqual([by.identifier, by.model, by.provider, by.roleLabel], ['ALR-9', 'claude-sonnet-5-6', 'anthropic', 'Review']);
    assert.deepEqual([of.identifier, of.model, of.roleLabel], ['ALR-9', 'omniroute/strata-qwen4', 'QA']);
  });

  test('redacts keys and tokens in every text field', async () => {
    assert.equal(redact('failed with sk-abcdef1234567890 and Bearer abc.def-123456 done'), 'failed with [redacted] and Bearer [redacted] done');
    assert.equal(redact('API_KEY=hunter2 next'), 'API_KEY=[redacted] next');
    assert.equal(redact(null), null);
    assert.equal(redact('x'.repeat(500), 50)!.length, 50);
    const h = harness();
    add(h, { model: 'omniroute/sk-abcdef1234567890', worktree: '/w/Bearer abcdef123456' });
    h.agents.list = [];
    const r = await issueOrca(h.svc, COMPANY, ISSUE);
    const text = JSON.stringify(r);
    assert.ok(!text.includes('sk-abcdef'));
    assert.ok(!text.includes('abcdef123456'));
  });

  test('other companies and tasks the plugin cannot read show nothing', async () => {
    const h = harness();
    add(h);
    h.privateIssues.add(ISSUE);
    const hidden = await issueOrca(h.svc, COMPANY, ISSUE);
    assert.equal(hidden.visible, false);
    assert.equal(hidden.active.length + hidden.history.length, 0);
    h.privateIssues.clear();
    const other = await issueOrca(h.svc, OTHER_COMPANY, ISSUE);
    assert.equal(other.active.length + other.history.length + other.reviews.length, 0);
  });
});
