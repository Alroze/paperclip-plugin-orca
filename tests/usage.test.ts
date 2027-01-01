import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from '../manifest.json' with { type: 'json' };
import { REPORT_ROUTE_KEY, WORKERS_ROUTE_KEY, comboOf, measurable, parseRows, usageReport, usageWorkers } from '../src/usage/api.ts';
import { UNATTRIBUTED, type UsageRow, type UsageStore } from '../src/usage/store.ts';
import { claudeDir, parseClaude, parseCodex, transcriptUsage } from '../src/usage/transcripts.ts';
import { buildUsageView, workerUsage } from '../src/usage/view.ts';
import { issueOrca } from '../src/issue-view.ts';
import type { WorkerRow } from '../src/store.ts';
import { AGENT, COMPANY, ISSUE, WORKTREE, harness } from './fakes.ts';

const T = Date.parse('2026-12-31T10:00:00Z');
const ID = (n: number) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;
const w = (n: number, over: Partial<WorkerRow> = {}): WorkerRow => ({
  id: ID(n), companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, runId: null, source: 'launched', agentKind: 'claude', model: 'claude-sonnet-5-6', rule: null, dataClass: 'code',
  purpose: 'implement', provider: null, reviewsWorkerId: null, reviewsIssueId: null, handoffAt: null, lane: 1, autoReview: null, loop: null, worktree: WORKTREE, repo: null, terminalHandle: null, sessionId: null, watchId: null,
  launchedAt: T, collectedAt: null, firedAt: null, missCount: 0, closingAt: null, closedAt: null, closeReason: null, ...over,
});
const at = (s: number) => new Date(T + s * 1000).toISOString();
const msg = (id: string, sec: number, output: number, extra = {}) => JSON.stringify({ type: 'assistant', timestamp: at(sec), message: { id, model: 'claude-sonnet-5-6', usage: { input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 100, output_tokens: output, cache_creation: { ephemeral_1h_input_tokens: 30 }, ...extra } } });
const session = (start: number, lines: string[]) => [JSON.stringify({ type: 'user', timestamp: at(start) }), ...lines].join('\n');

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-usage-'));
  return { dir, roots: { claude: join(dir, 'claude'), codex: [join(dir, 'codex')] } };
};
const put = (path: string, name: string, text: string) => { mkdirSync(path, { recursive: true }); writeFileSync(join(path, name), text); };

test('a streamed Claude message counts once, with its fullest copy', () => {
  const m = parseClaude([msg('a', 1, 5), msg('a', 2, 50), msg('b', 3, 7)].join('\n'));
  assert.deepEqual([...m.values()].map((e) => [e.output, e.cached, e.cacheWrite1h, e.cacheWrite5m]), [[50, 100, 30, 0], [7, 100, 30, 0]]);
});

test('Codex running totals become steps, cached tokens taken out of input', () => {
  const step = (sec: number, input: number, cached: number, output: number) => JSON.stringify({ type: 'event_msg', timestamp: at(sec), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
  const out = parseCodex([JSON.stringify({ type: 'turn_context', payload: { model: 'codex-smart' } }), step(1, 100, 40, 5), step(2, 100, 40, 5), step(3, 250, 160, 9)].join('\n'));
  assert.deepEqual(out.map((e) => [e.model, e.input, e.cached, e.output]), [['codex-smart', 60, 40, 5], ['codex-smart', 30, 120, 4]]);
});

test('session files are matched by worktree and start time, one file per worker', async () => {
  const { dir, roots } = temp();
  try {
    const folder = join(roots.claude, claudeDir(WORKTREE));
    put(folder, 'first.jsonl', session(2, [msg('a', 3, 10)]));
    put(folder, 'second.jsonl', session(3602, [msg('b', 3603, 20)]));
    put(folder, 'human.jsonl', session(7200, [msg('c', 7201, 999)]));
    put(join(folder, 'first', 'subagents'), 'agent-1.jsonl', msg('s', 4, 1));
    const { usage, matched } = await transcriptUsage([w(1), w(2, { launchedAt: T + 3600_000 }), w(3, { launchedAt: T + 20_000_000 })], T + 30_000_000, roots);
    assert.deepEqual([...matched].sort(), [ID(1), ID(2)]);
    assert.equal((await transcriptUsage([w(1)], T + 30_000_000, roots, -1)).partial, true);
    assert.deepEqual(usage.map((u) => [u.workerId, u.hour, u.requests, u.output]).sort(), [[ID(1), '2026-12-31T10', 2, 11], [ID(2), '2026-12-31T11', 1, 20]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Codex rollout is matched by its cwd', async () => {
  const { dir, roots } = temp();
  try {
    const meta = JSON.stringify({ type: 'session_meta', payload: { timestamp: at(2), cwd: WORKTREE } });
    const count = JSON.stringify({ type: 'event_msg', timestamp: at(9), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } } } });
    put(join(roots.codex[0]!, '2026/12/31'), 'rollout-x.jsonl', `${meta}\n${count}`);
    const r = await transcriptUsage([w(1, { agentKind: 'codex', model: 'codex-smart' }), w(2, { agentKind: 'codex', worktree: '/elsewhere' })], T + 60_000, roots);
    assert.deepEqual(r.usage.map((u) => [u.workerId, u.input, u.output]), [[ID(1), 10, 1]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only orca-* combos are attributed; shared combos are unknown', () => {
  assert.equal(comboOf(w(1, { agentKind: 'opencode', model: 'omniroute/orca-review-secure' })), 'orca-review-secure');
  assert.equal(comboOf(w(1, { agentKind: 'opencode', model: 'omniroute/nvidia-free' })), null);
  assert.equal(measurable(w(1, { agentKind: 'opencode', model: 'omniroute/nvidia-free' })), false);
  assert.equal(measurable(w(1)), true);
});

test('the export lists launched workers with their task project', async () => {
  const h = harness();
  h.issues.set(ISSUE, { ...h.issues.get(ISSUE)!, projectId: ID(99) });
  await h.store.insertWorker(w(1, { agentKind: 'opencode', model: 'omniroute/orca-developer-secure', launchedAt: h.clock.t - 1000 }));
  await h.store.insertWorker(w(2, { closeReason: 'launch_failed', launchedAt: h.clock.t - 1000, closedAt: h.clock.t }));
  const { dir, roots } = temp();
  try {
    const out = await usageWorkers(h.svc, COMPANY, undefined, roots);
    assert.deepEqual(out.workers.map((x) => [x.id, x.projectId, x.combo]), [[ID(1), ID(99), 'orca-developer-secure']]);
    assert.deepEqual(out.usage, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const row = (over: Partial<UsageRow> = {}): UsageRow => ({ workerId: ID(1), hour: '2026-12-31T10', model: 'orca-developer-secure', source: 'omniroute', billing: 'billed', requests: 2, input: 100, cached: 50, cacheWrite: 0, output: 10, costCents: '1.5000000', estimated: false, unpriced: 0, ...over });

class MemUsage implements UsageStore {
  rows = new Map<string, UsageRow & { updatedAt: number }>();
  async clear(_c: string, from: string) { for (const [k, r] of this.rows) if (r.hour >= from) this.rows.delete(k); }
  async put(_c: string, rows: UsageRow[], now: number) { for (const r of rows) this.rows.set(`${r.workerId}|${r.hour}|${r.model}`, { ...r, updatedAt: now }); }
  async list(_c: string, o: { since: number; workerIds?: string[] }) { return [...this.rows.values()].filter((r) => !o.workerIds || o.workerIds.includes(r.workerId)); }
}

test('a report is validated, and the same report twice changes nothing', async () => {
  assert.equal(parseRows([row({ costCents: '-1' })]), null);
  assert.equal(parseRows([row(), row()]), null);
  assert.equal(parseRows([row({ workerId: 'x' })]), null);
  const s = new MemUsage();
  for (let i = 0; i < 2; i++) assert.equal((await usageReport(s, COMPANY, { replaceFrom: '2026-12-31T00', rows: [row()] }, T)).status, 200);
  assert.equal(s.rows.size, 1);
  assert.equal((await usageReport(s, COMPANY, { rows: 'no' }, T)).status, 400);
});

test('the page view totals today and 7 days by lane, model and role, billed apart from API equivalent', () => {
  const workers = [w(1, { agentKind: 'opencode', model: 'omniroute/orca-developer-secure' }), w(2, { purpose: 'review' }), w(3, { agentKind: 'opencode', model: 'omniroute/nvidia-free' })];
  const view = buildUsageView([
    { ...row(), updatedAt: T }, { ...row({ hour: '2026-12-29T09', costCents: '2.0000000' }), updatedAt: T },
    { ...row({ workerId: ID(2), source: 'claude', billing: 'notional', costCents: '7.0000000' }), updatedAt: T },
    { ...row({ workerId: UNATTRIBUTED, costCents: '0.5000000' }), updatedAt: T },
  ], workers, T + 3600_000);
  assert.deepEqual([view.total.today.billedCents, view.total.week.billedCents, view.total.week.notionalCents], ['2.0000000', '4.0000000', '7.0000000']);
  assert.deepEqual(view.lanes.map((l) => l.key).sort(), ['implement:1', 'none', 'review:1']);
  assert.equal(view.models.find((m) => m.key === 'omniroute/orca-developer-secure')!.week.billedCents, '3.5000000');
  assert.deepEqual([view.unknownWorkers, view.withoutUsage], [1, 0]);
  assert.equal(workerUsage(workers[2]!, []).status, 'unknown');
  assert.equal(workerUsage(workers[0]!, [row()]).status, 'ok');
});

test('the task tab shows each worker usage', async () => {
  const h = harness();
  await h.store.insertWorker(w(1, { closedAt: h.clock.t, launchedAt: h.clock.t - 1000 }));
  const s = new MemUsage();
  await s.put(COMPANY, [row({ source: 'claude', billing: 'notional' })], T);
  const view = await issueOrca(h.svc, COMPANY, ISSUE, s);
  assert.equal(view.history[0]!.usage!.notionalCents, '1.5000000');
});

test('the routes are board only and use the capability already declared', () => {
  for (const [key, method, from] of [[WORKERS_ROUTE_KEY, 'GET', 'query'], [REPORT_ROUTE_KEY, 'POST', 'body']] as const) {
    const r = manifest.apiRoutes.find((x) => x.routeKey === key)!;
    assert.deepEqual([r.method, r.auth, r.capability, r.companyResolution.from], [method, 'board', 'api.routes.register', from]);
  }
});
