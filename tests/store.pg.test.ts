// The SQL against a throwaway Postgres. Every statement also goes through the real host's SQL guard when a Paperclip install is present.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { NS } from '../src/namespace.ts';
import { PgStore } from '../src/store.ts';
import { PgUsageStore } from '../src/usage/store.ts';
import type { Db } from '../src/host.ts';
import { startPg, type TestPg } from './pg-helper.ts';
import { COMPANY, OTHER_COMPANY, AGENT, ISSUE, SESSION } from './fakes.ts';

const HOST_DB = process.env.PC_HOST_PLUGIN_DB ?? `${homedir()}/.paperclip/cli/current/node_modules/@paperclipai/server/dist/services/plugin-database.js`;
const guard = await import(HOST_DB).catch(() => null) as null | {
  validatePluginRuntimeQuery(sql: string, ns: string, core: string[]): void;
  validatePluginRuntimeExecute(sql: string, ns: string): void;
  validatePluginMigrationStatement(sql: string, ns: string, core: string[]): void;
};
const pg = await startPg();
const skip = !pg;
let store: PgStore;
let usageStore: PgUsageStore;
const migration = ['001_init.sql', '002_workers.sql', '003_worker_roles.sql', '004_worker_lane.sql', '005_lane_waiter.sql', '006_worker_reviews_issue.sql', '007_worker_handoff.sql', '008_worker_task_idx.sql', '009_capacity.sql', '010_worker_auto_review.sql', '011_worker_usage.sql', '012_worker_loop.sql'].map((f) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8')).join('\n');

before(async () => {
  if (!pg) return;
  await pg.query(`create schema ${NS}`);
  if (guard) for (const st of migration.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean)) guard.validatePluginMigrationStatement(st, NS, []);
  await pg.query(migration);
  const db: Db = {
    namespace: NS,
    query: (sql, params) => { guard?.validatePluginRuntimeQuery(sql, NS, []); return pg.query(sql, params) as Promise<never>; },
    execute: (sql, params) => { guard?.validatePluginRuntimeExecute(sql, NS); return pg.execute(sql, params); },
  };
  store = new PgStore(db);
  usageStore = new PgUsageStore(db);
});
after(async () => { await pg?.stop(); });

const w = (over = {}) => ({ companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, runId: null, kind: 'session' as const, target: SESSION, verify: 'v', ...over });
const ID = (n: number) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OTHER_ISSUE_ID = 'cccccccc-0000-4000-8000-000000000099';

describe('PgStore', { skip }, () => {
  test('usage rows are replaced, not added up, and cleared from an hour on', async () => {
    const row = { workerId: ID(70), hour: '2026-12-31T10', model: 'm', source: 'omniroute' as const, billing: 'billed' as const, requests: 1, input: 10, cached: 2, cacheWrite: 0, output: 3, costCents: '0.1234567', estimated: true, unpriced: 0 };
    const now = Date.parse('2026-12-31T12:00:00Z');
    await usageStore.put(COMPANY, [row, { ...row, hour: '2026-12-30T09' }], now);
    await usageStore.put(COMPANY, [row], now);
    const all = await usageStore.list(COMPANY, { since: 0, workerIds: [ID(70)] });
    assert.deepEqual(all.map((r) => [r.hour, r.input, r.costCents, r.estimated]), [['2026-12-30T09', 10, '0.1234567', true], ['2026-12-31T10', 10, '0.1234567', true]]);
    assert.equal((await usageStore.list(OTHER_COMPANY, { since: 0 })).length, 0);
    await usageStore.clear(COMPANY, '2026-12-31T00');
    assert.equal((await usageStore.list(COMPANY, { since: 0 })).length, 1);
  });
  test('the host SQL guard was available', () => { if (!guard) console.log('note: host SQL guard not found, statements were not guard-checked'); });
  test('upsert inserts, then refreshes the active watch for the same target', async () => {
    const a = await store.upsert(w(), ID(1), Date.parse('2026-12-26T10:00:00Z'));
    assert.deepEqual(a, { id: ID(1), refreshed: false });
    await store.progress(ID(1), { lastState: 'working', missCount: 0, notWorkingCount: 1 }, Date.now());
    const b = await store.upsert(w({ verify: 'new' }), ID(2), Date.parse('2026-12-26T11:00:00Z'));
    assert.deepEqual(b, { id: ID(1), refreshed: true });
    const row = (await store.get(COMPANY, ID(1)))!;
    assert.equal(row.verify, 'new');
    assert.equal(row.notWorkingCount, 0);
    assert.equal(row.createdAt, Date.parse('2026-12-26T11:00:00Z'));
    assert.equal(row.sessionId, SESSION);
  });
  test('company scoping on get and list', async () => {
    assert.equal(await store.get(OTHER_COMPANY, ID(1)), null);
    assert.equal((await store.listActive(COMPANY)).length, 1);
    assert.equal((await store.listActive(OTHER_COMPANY)).length, 0);
    assert.equal((await store.listActive(COMPANY, ISSUE)).length, 1);
    assert.equal((await store.listActive()).length, 1);
  });
  test('close is won once; a closed target can be registered again; reopen restores', async () => {
    assert.equal(await store.close(ID(1), 'finished', 'finished', Date.now(), 'done'), true);
    assert.equal(await store.close(ID(1), 'removed', 'removed', Date.now()), false);
    const row = (await store.get(COMPANY, ID(1)))!;
    assert.equal(row.status, 'finished');
    assert.equal(row.lastState, 'done');
    await store.reopen(ID(1));
    assert.equal((await store.get(COMPANY, ID(1)))!.status, 'active');
    await store.close(ID(1), 'removed', 'removed', Date.now());
    const again = await store.upsert(w(), ID(3), Date.now());
    assert.deepEqual(again, { id: ID(3), refreshed: false });
  });
  test('worktree watches store the path in worktree', async () => {
    await store.upsert(w({ kind: 'worktree', target: '/x/y' }), ID(4), Date.now());
    const row = (await store.get(COMPANY, ID(4)))!;
    assert.equal(row.worktree, '/x/y');
    assert.equal(row.sessionId, null);
  });
  test('workers: insert, patch, claim-before-close is won once, markFired, company scoping', async () => {
    const base = { companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, runId: null, source: 'launched' as const, agentKind: 'claude', model: 'claude-sonnet-5-6', rule: 'claude:claude-sonnet-5-6', dataClass: 'code', purpose: 'implement', provider: 'anthropic', reviewsWorkerId: null, reviewsIssueId: OTHER_ISSUE_ID, handoffAt: null, lane: 2, autoReview: null, loop: null,
      worktree: '/x/w', repo: 'r', terminalHandle: 'term_1', sessionId: null, watchId: ID(9), launchedAt: Date.parse('2026-12-26T10:00:00Z'), collectedAt: null, firedAt: null, missCount: 0, closingAt: null, closedAt: null, closeReason: null };
    await store.insertWorker({ id: ID(20), ...base });
    await store.updateWorker(ID(20), { sessionId: SESSION, collectedAt: Date.parse('2026-12-26T10:30:00Z') });
    await store.markFired(ID(9), Date.parse('2026-12-26T10:40:00Z'));
    const [w] = await store.listWorkers(COMPANY, { open: true });
    assert.equal(w!.sessionId, SESSION);
    assert.equal(w!.collectedAt, Date.parse('2026-12-26T10:30:00Z'));
    assert.equal(w!.firedAt, Date.parse('2026-12-26T10:40:00Z'));
    assert.equal(w!.lane, 2);
    assert.equal(w!.reviewsIssueId, OTHER_ISSUE_ID, 'migration 006 column round-trips');
    assert.equal(w!.handoffAt, null);
    await store.updateWorker(ID(20), { handoffAt: Date.parse('2026-12-26T10:45:00Z') });
    assert.equal((await store.listWorkers(COMPANY))[0]!.handoffAt, Date.parse('2026-12-26T10:45:00Z'), 'migration 007 column round-trips');
    assert.equal((await store.listWorkers(OTHER_COMPANY)).length, 0);
    const now = Date.parse('2026-12-26T11:00:00Z');
    assert.equal(await store.claimWorkerClose(ID(20), now, 600_000), true);
    assert.equal(await store.claimWorkerClose(ID(20), now + 1000, 600_000), false);
    assert.equal(await store.claimWorkerClose(ID(20), now + 700_000, 600_000), true, 'a stale claim can be taken over');
    await store.releaseWorkerClose(ID(20));
    await store.finishWorkerClose(ID(20), 'auto_timeout', now);
    assert.equal((await store.listWorkers(COMPANY, { open: true })).length, 0);
    assert.equal(await store.claimWorkerClose(ID(20), now, 600_000), false);
  });
  test('worktrees: one open row per path, claim-before-remove, defer', async () => {
    const t = { id: ID(30), companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, repo: 'r', name: 'n', path: '/x/w', createdByPlugin: true, createdAt: Date.now(), nextCheckAt: null, removingAt: null, removedAt: null, removeReason: null };
    assert.equal((await store.upsertWorktree(t)).id, ID(30));
    assert.equal((await store.upsertWorktree({ ...t, id: ID(31) })).id, ID(30));
    await store.deferWorktree(ID(30), 5000);
    assert.equal((await store.listWorktrees(COMPANY, { open: true }))[0]!.nextCheckAt, 5000);
    assert.equal(await store.claimWorktreeRemove(ID(30), 100_000, 600_000), true);
    assert.equal(await store.claimWorktreeRemove(ID(30), 100_001, 600_000), false);
    await store.releaseWorktreeRemove(ID(30));
    assert.equal(await store.claimWorktreeRemove(ID(30), 100_002, 600_000), true);
    await store.finishWorktreeRemove(ID(30), 'merged_clean', 100_003);
    assert.equal((await store.listWorktrees(COMPANY, { open: true })).length, 0);
    assert.equal((await store.upsertWorktree({ ...t, id: ID(32) })).id, ID(32), 'a removed path can be tracked again');
  });
  test('lane waiters: one open per task and purpose, upsert keeps place and expiry, claim-before-wake, close, company scoping', async () => {
    const judged = { kind: 'implementers' as const, implementers: [{ agent: 'codex', model: 'codex-smart', provider: 'openai', label: 'codex-smart (OpenAI)' }] };
    const nw = { companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, purpose: 'review', dataClass: 'code' as const, reviews: ID(20), judged, limited: ['anthropic', 'zhipu'],
      requestedAgent: null, requestedModel: null, expiresAt: Date.parse('2026-12-26T16:00:00Z') };
    const t0 = Date.parse('2026-12-26T10:00:00Z');
    assert.deepEqual(await store.upsertWaiter(nw, ID(40), t0), { id: ID(40), refreshed: false, wakeCount: 0 });
    assert.equal(await store.markWaiterWoken(ID(40), t0 + 60_000, 0), true);
    assert.equal(await store.markWaiterWoken(ID(40), t0 + 60_000, 0), false, 'the same attempt is claimed once');
    const again = await store.upsertWaiter({ ...nw, dataClass: 'sensitive', requestedAgent: 'claude', requestedModel: 'claude-sonnet-5-6', expiresAt: t0 + 999 }, ID(41), t0 + 120_000);
    assert.deepEqual(again, { id: ID(40), refreshed: true, wakeCount: 1 });
    let [w] = await store.listWaiters(COMPANY, { open: true });
    assert.equal(w!.createdAt, t0);
    assert.equal(w!.updatedAt, t0 + 120_000);
    assert.equal(w!.expiresAt, Date.parse('2026-12-26T16:00:00Z'), 'expiry kept');
    assert.equal(w!.wokenAt, null, 'a repeat refusal clears the wake');
    assert.equal(w!.wakeCount, 1);
    assert.equal(w!.dataClass, 'sensitive');
    assert.deepEqual(w!.judged, judged);
    assert.deepEqual(w!.limited, ['anthropic', 'zhipu']);
    assert.deepEqual([w!.requestedAgent, w!.requestedModel, w!.reviews], ['claude', 'claude-sonnet-5-6', ID(20)]);
    await store.upsertWaiter({ ...nw, purpose: 'qa', judged: { kind: 'unknown' }, limited: [] }, ID(42), t0 + 180_000);
    const all = await store.listWaiters(COMPANY, { open: true });
    assert.deepEqual(all.map((x) => [x.id, x.purpose]), [[ID(40), 'review'], [ID(42), 'qa']]);
    assert.deepEqual(all[1]!.judged, { kind: 'unknown' });
    assert.deepEqual(all[1]!.limited, []);
    assert.equal(await store.markWaiterWoken(ID(40), t0 + 200_000, 1), true);
    await store.clearWaiterWoken(ID(40));
    [w] = await store.listWaiters(COMPANY, { open: true });
    assert.deepEqual([w!.wokenAt, w!.wakeCount], [null, 2]);
    assert.equal((await store.listWaiters(OTHER_COMPANY)).length, 0);
    assert.equal(await store.closeWaitersFor(COMPANY, ISSUE, 'review', 'launched', t0 + 300_000), 1);
    assert.equal(await store.closeWaitersFor(COMPANY, ISSUE, 'review', 'launched', t0 + 300_000), 0);
    assert.equal(await store.closeWaiter(ID(42), 'expired', t0 + 400_000), true);
    assert.equal(await store.closeWaiter(ID(42), 'expired', t0 + 400_000), false);
    assert.equal(await store.markWaiterWoken(ID(42), t0, 0), false, 'a closed waiter is not woken');
    assert.equal((await store.listWaiters(COMPANY, { open: true })).length, 0);
    const closed = await store.listWaiters(COMPANY);
    assert.deepEqual(closed.map((x) => [x.closeReason, x.closedAt]), [['launched', t0 + 300_000], ['expired', t0 + 400_000]]);
    assert.deepEqual(await store.upsertWaiter(nw, ID(43), t0 + 500_000), { id: ID(43), refreshed: false, wakeCount: 0 }, 'a closed waiter does not block a new one');
  });
  test('capacity overlay is compare-and-set; capacity changes are listed newest first and company scoped', async () => {
    const lanes = { implement: [{ model: 'codex:codex-smart' }], review: [], qa: [], security: [], plan: [], detail: [] };
    assert.equal(await store.getCapacityOverlay(COMPANY), null);
    assert.equal(await store.putCapacityOverlay(COMPANY, 0, { baseHash: 'h1', lanes, maxConcurrent: { k: 3 } }, 1_000), true);
    assert.equal(await store.putCapacityOverlay(COMPANY, 0, { baseHash: 'h2', lanes, maxConcurrent: {} }, 2_000), false, 'insert loses to the existing row');
    assert.equal(await store.putCapacityOverlay(COMPANY, 5, { baseHash: 'h2', lanes, maxConcurrent: {} }, 2_000), false, 'stale version');
    assert.equal(await store.putCapacityOverlay(COMPANY, 1, { baseHash: 'h3', lanes, maxConcurrent: { k: 4 } }, 3_000), true);
    assert.deepEqual(await store.getCapacityOverlay(COMPANY), { version: 2, baseHash: 'h3', lanes, maxConcurrent: { k: 4 } });
    assert.equal(await store.getCapacityOverlay(OTHER_COMPANY), null);
    const c = (n: number, at: number, over = {}) => ({ id: ID(60 + n), companyId: COMPANY, at, agentId: AGENT, tool: 'agent_runs_adjust', target: 'dev', issueId: ISSUE, issueIdentifier: 'ALR-123', oldValue: 'a', newValue: 'b', reason: 'because reasons', previous: '{}', commented: false, ...over });
    await store.insertCapacityChange(c(1, 10_000));
    await store.insertCapacityChange(c(2, 20_000, { tool: 'orca_lanes_adjust', target: 'plan:x' }));
    await store.markCapacityCommented(ID(61));
    assert.deepEqual((await store.listCapacityChanges(COMPANY, 20)).map((x) => [x.id, x.commented]), [[ID(62), false], [ID(61), true]]);
    assert.equal((await store.listCapacityChanges(COMPANY, 1)).length, 1);
    assert.equal((await store.lastCapacityChange(COMPANY, 'agent_runs_adjust', 'dev'))!.id, ID(61));
    assert.equal(await store.lastCapacityChange(OTHER_COMPANY, 'agent_runs_adjust', 'dev'), null);
  });
});
