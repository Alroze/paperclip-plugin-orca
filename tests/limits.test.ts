// 0.6.0: daily launch limits per provider and role, role lanes, and lane history.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, LANE_PROPOSAL, parseSettings, proposeLanes, validateSettings, type Provider, type RoleLanes, type Settings } from '../src/config.ts';
import { launchesToday, occupancy, utcDayStart, dayKey } from '../src/capacity.ts';
import { allowedFor } from '../src/policy.ts';
import { lanesStatus } from '../src/lanes.ts';
import { busyInterval, computeHistory, peakConcurrent } from '../src/history.ts';
import { blankWorker } from '../src/ops.ts';
import type { WorkerRow } from '../src/store.ts';
import { AGENT, COMPANY, ISSUE, RUN, WORKTREE, harness, worker, type Harness } from './fakes.ts';

const HOUR = 3_600_000;
const SONNET = { agent: 'claude', model: 'claude-sonnet-5-6' };
const CODEX = { agent: 'codex', model: 'codex-smart' };
const NV = { agent: 'opencode', model: 'omniroute/nvidia-free' };
const HAIKU = { agent: 'claude', model: 'claude-haiku-5-5' };
const args = (over: Record<string, unknown> = {}) => ({ task: 'ALR-123', worktree: WORKTREE, ...HAIKU, brief: 'b', data: 'code', verify: 'v', ...over });
const launch = (h: Harness, over: Record<string, unknown> = {}) => h.svc.ops.launch(args(over), RUN);
/** Harness with several worktrees and nothing listed in Orca (fresh launches count as running for 10 minutes). */
function multi(over: Partial<Settings> = {}): Harness {
  const h = harness(over);
  h.agents.list = [];
  h.orca.worktrees = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => ({ path: `/wt/${n}`, displayName: n }));
  return h;
}
const withLimits = (limits: Record<string, Provider['dailyLimits']>): Provider[] =>
  DEFAULTS.providers.map((p) => (limits[p.id] ? { ...p, dailyLimits: limits[p.id] } : p));
const lanes = (l: Partial<RoleLanes>): RoleLanes => ({ implement: [], review: [], qa: [], security: [], plan: [], detail: [], ...l });
const n = (key: string, k: number) => Array.from({ length: k }, () => ({ model: key }));

let seq = 0;
function row(over: Partial<WorkerRow> = {}): WorkerRow {
  return blankWorker({ id: `eeeeeeee-0000-4000-8000-${String(++seq).padStart(12, '0')}`, companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, source: 'launched',
    launchedAt: Date.parse('2026-12-26T10:00:00Z'), agentKind: 'codex', model: 'codex-smart', rule: 'codex:codex-smart', provider: 'openai', purpose: 'implement', ...over });
}

describe('settings: daily limits and lanes', () => {
  test('daily limits: positive whole numbers kept per role; 0, negatives, fractions and junk mean no limit', () => {
    const s = parseSettings({ ...DEFAULTS, providers: [{ id: 'openai', roles: ['review'], dailyLimits: { review: 12, qa: 0, security: -1, plan: 2.5, implement: '3', bogus: 4 } }, { id: 'nvidia', roles: [], dailyLimits: { implement: 0 } }] });
    assert.deepEqual(s.providers[0]!.dailyLimits, { review: 12 });
    assert.equal('dailyLimits' in s.providers[1]!, false);
  });
  test('existing settings without the new fields parse as before: no limits, lanes not set', () => {
    const old = JSON.parse(JSON.stringify({ ...DEFAULTS, lanes: undefined }));
    const s = parseSettings(old);
    assert.equal(s.lanes, null);
    assert.ok(s.providers.every((p) => p.dailyLimits === undefined));
    assert.deepEqual(s.providers, DEFAULTS.providers);
    assert.deepEqual(validateSettings(s), []);
  });
  test('lanes: an object sets them, missing roles have none, bad lanes are dropped; not an object means not set', () => {
    const s = parseSettings({ lanes: { implement: [{ model: 'codex:codex-smart' }, { model: '' }, { nope: 1 }, 'x'], review: 'junk' } });
    assert.deepEqual(s.lanes, lanes({ implement: [{ model: 'codex:codex-smart' }] }));
    assert.equal(parseSettings({ lanes: [] }).lanes, null);
    assert.equal(parseSettings({ lanes: 'x' }).lanes, null);
  });
  test('validation: a lane model must be listed and have the role', () => {
    const s = { ...DEFAULTS, lanes: lanes({ review: [{ model: 'claude:claude-haiku-5-5' }], plan: [{ model: 'claude:nope' }] }) };
    const e = validateSettings(s);
    assert.ok(e.some((x) => /Review lane 1: claude-haiku-5-5 does not have the review role/.test(x)), e.join('\n'));
    assert.ok(e.some((x) => /Plan lane 1: "claude:nope" is not a listed model/.test(x)), e.join('\n'));
  });
  test('the lane proposal follows the 0.6.0 layout and skips models without the role', () => {
    const p = proposeLanes(DEFAULTS);
    assert.deepEqual(p.implement.map((l) => l.model), [...n('codex:codex-smart', 3), ...n('opencode:omniroute/nvidia-free', 5), ...n('opencode:omniroute/at-developer-light', 2), ...n('claude:claude-haiku-5-5', 2)].map((l) => l.model));
    // at-developer has no roles in the defaults, so its two proposed implement lanes are left out.
    assert.equal(LANE_PROPOSAL.implement.at(-1)![0], 'opencode:omniroute/at-developer');
    assert.deepEqual(p.review.map((l) => l.model), ['codex:codex-smart', 'codex:codex-smart', 'claude:claude-sonnet-5-6']);
    for (const r of ['qa', 'security', 'detail'] as const) assert.deepEqual(p[r], [{ model: 'claude:claude-sonnet-5-6' }]);
    assert.deepEqual(p.plan, [{ model: 'claude:claude-opus-5-6' }]);
    assert.deepEqual(validateSettings({ ...DEFAULTS, lanes: p }), []);
  });
});

describe('daily counting', () => {
  test('counts plugin launches per provider and role since 00:00 UTC; failed launches and watched sessions do not count', () => {
    const now = Date.parse('2026-12-26T00:30:00Z');
    const rows = [
      row({ launchedAt: Date.parse('2026-12-25T23:59:59Z') }),                 // yesterday
      row({ launchedAt: Date.parse('2026-12-26T00:00:00Z') }),                 // first instant of today
      row({ launchedAt: Date.parse('2026-12-26T00:10:00Z'), purpose: 'review' }),
      row({ launchedAt: Date.parse('2026-12-26T00:11:00Z'), closeReason: 'launch_failed' }),
      row({ launchedAt: Date.parse('2026-12-26T00:12:00Z'), source: 'watched', purpose: null }),
      row({ launchedAt: Date.parse('2026-12-26T00:13:00Z'), purpose: null }), // before 0.3.0: implement
      row({ launchedAt: Date.parse('2026-12-26T00:14:00Z'), provider: null, agentKind: 'claude', model: 'claude-haiku-5-5', rule: 'claude:claude-haiku-5-5' }),
    ];
    const c = launchesToday(DEFAULTS, rows, now);
    assert.equal(c.get(dayKey('openai', 'implement')), 2);
    assert.equal(c.get(dayKey('openai', 'review')), 1);
    assert.equal(c.get(dayKey('anthropic', 'implement')), 1);
    assert.equal(utcDayStart(now), Date.parse('2026-12-26T00:00:00Z'));
    assert.equal(launchesToday(DEFAULTS, rows, Date.parse('2026-12-27T00:00:00Z')).size, 0);
  });
});

describe('daily limits at launch', () => {
  test('the third Anthropic development launch is refused with the count and reset time, and other models with room are listed', async () => {
    const h = multi({ providers: withLimits({ anthropic: { implement: 2 } }) });
    assert.equal((await launch(h, { worktree: '/wt/a' })).error, undefined);
    assert.equal((await launch(h, { worktree: '/wt/b' })).error, undefined);
    const e = (await launch(h, { worktree: '/wt/c' })).error!;
    assert.match(e, /^Refused: Anthropic has used its daily development limit \(2 of 2 today, resets 00:00 UTC\)\./);
    assert.match(e, /Models that fit this task with room now: codex-smart \(codex\), omniroute\/strata-qwen4 \(opencode\), omniroute\/nvidia-free \(opencode\)/);
    assert.doesNotMatch(e, /claude-/);
    assert.equal(h.orca.launched.length, 2);
    // A new UTC day resets it.
    h.clock.t = Date.parse('2026-12-27T00:00:00Z');
    assert.equal((await launch(h, { worktree: '/wt/c' })).error, undefined);
  });
  test('0 or no limit means unlimited; a failed launch does not use the limit', async () => {
    const h = multi({ providers: withLimits({ anthropic: { implement: 1, review: 0 } }) });
    h.fail.launch = true;
    assert.match((await launch(h, { worktree: '/wt/a' })).error!, /launch failed/);
    h.fail.launch = false;
    assert.equal((await launch(h, { worktree: '/wt/a' })).error, undefined);
    assert.match((await launch(h, { worktree: '/wt/b' })).error!, /1 of 1 today/);
  });
  test('alternatives respect the data rule and lane room: sensitive work never lists never-sensitive models; full lanes are left out', async () => {
    const h = multi({ providers: withLimits({ anthropic: { implement: 1 } }) });
    await launch(h, { worktree: '/wt/a', data: 'sensitive' });
    await launch(h, { ...STRATA_ARGS, worktree: '/wt/b', data: 'sensitive' }); // strata cap 1: now full
    const e = (await launch(h, { worktree: '/wt/c', data: 'sensitive' })).error!;
    assert.match(e, /Models that fit this task with room now: codex-smart \(codex\)\.$/);
  });
  test('nothing with room: the refusal says the work waits', async () => {
    const h = multi({ providers: withLimits({ openai: { plan: 1 }, anthropic: { plan: 1 } }) });
    assert.equal((await launch(h, { ...CODEX, purpose: 'plan', worktree: '/wt/a' })).error, undefined);
    assert.equal((await launch(h, { ...SONNET, purpose: 'plan', worktree: '/wt/b' })).error, undefined);
    const e = (await launch(h, { agent: 'claude', model: 'claude-opus-5-6', purpose: 'plan', worktree: '/wt/c' })).error!;
    assert.match(e, /Anthropic has used its daily plan limit \(1 of 1 today, resets 00:00 UTC\)\. Nothing that fits this task has room now; the work waits/);
  });
});
const STRATA_ARGS = { agent: 'opencode', model: 'omniroute/strata-qwen4' };

describe('independence with daily limits', () => {
  test('a reviewer provider over its limit is left out of the allowed list; the work waits rather than bypassing the limit', async () => {
    const h = multi({ providers: withLimits({ openai: { review: 1 } }) });
    await launch(h, { worktree: '/wt/a' });                      // Haiku implements
    const impl = h.store.workers[0]!.id;
    assert.equal((await launch(h, { ...CODEX, purpose: 'review', reviews: impl, worktree: '/wt/b' })).error, undefined);
    // Codex has used OpenAI's review limit: it is refused, and Sonnet (same provider as the work) is refused with no one listed.
    const c = (await launch(h, { ...CODEX, purpose: 'review', reviews: impl, worktree: '/wt/c' })).error!;
    assert.match(c, /OpenAI has used its daily review limit \(1 of 1 today, resets 00:00 UTC\)\. Nothing that fits this task has room now; the work waits/);
    const s = (await launch(h, { ...SONNET, purpose: 'review', reviews: impl, worktree: '/wt/c' })).error!;
    assert.match(s, /shares its provider/);
    assert.match(s, /\(preferred first\): none has room now; the work waits/);
  });
  test('when only the fallback reviewer may judge and it is over its limit, the review is refused', async () => {
    const h = multi({ providers: withLimits({ anthropic: { review: 1 } }) });
    await h.svc.add({ task: 'ALR-123', session: '3567d36c-fb37-48de-9cb8-be66e50195c2', verify: 'v' }, RUN); // watched: model unknown
    const ref = '3567d36c-fb37-48de-9cb8-be66e50195c2';
    assert.equal((await launch(h, { ...SONNET, purpose: 'review', reviews: ref, worktree: '/wt/a' })).error, undefined);
    const again = (await launch(h, { ...SONNET, purpose: 'review', reviews: ref, worktree: '/wt/b' })).error!;
    assert.match(again, /Anthropic has used its daily review limit .* Nothing that fits this task has room now; the work waits/);
    const other = (await launch(h, { ...CODEX, purpose: 'review', reviews: ref, worktree: '/wt/b' })).error!;
    assert.match(other, /Only the fallback reviewer claude-sonnet-5-6 may judge it, and it cannot take it now \(Anthropic has used its daily review limit \(1 of 1 today, resets 00:00 UTC\)\); the work waits\./);
  });
  test('allowedFor: role, data rule, independence and the fallback-only cases', () => {
    const s = DEFAULTS;
    const keys = (l: { agent: string; model: string }[]) => l.map((m) => `${m.agent}:${m.model}`);
    assert.deepEqual(keys(allowedFor(s, 'implement', 'sensitive', { kind: 'none' })), ['codex:codex-smart', 'opencode:omniroute/strata-qwen4', 'claude:claude-haiku-5-5']);
    assert.deepEqual(keys(allowedFor(s, 'review', 'code', { kind: 'implementers', implementers: [{ ...HAIKU, provider: 'anthropic', label: '' }] })), ['codex:codex-smart']);
    assert.deepEqual(keys(allowedFor(s, 'review', 'code', { kind: 'unknown' })), ['claude:claude-sonnet-5-6']);
    const all = [{ ...HAIKU, provider: 'anthropic', label: '' }, { ...CODEX, provider: 'openai', label: '' }, { ...STRATA_ARGS, provider: 'local', label: '' }];
    assert.deepEqual(keys(allowedFor(s, 'qa', 'code', { kind: 'implementers', implementers: all })), ['claude:claude-sonnet-5-6']);
  });
});

describe('role lanes', () => {
  const L = lanes({ implement: [{ model: 'codex:codex-smart' }, ...n('opencode:omniroute/nvidia-free', 2)], review: [{ model: 'codex:codex-smart' }, { model: 'claude:claude-sonnet-5-6' }] });
  test('a launch takes the lowest free lane of its model in its role; when they are busy the free lanes that fit are listed', async () => {
    const h = multi({ lanes: L });
    const a = await launch(h, { ...NV, worktree: '/wt/a' });
    assert.equal((a.data as { lane: number }).lane, 2);
    assert.match(a.content!, /\(requested development lane 2\)/);
    assert.match(h.comments.at(-1)!.body, /- Lane: requested development lane 2, omniroute\/nvidia-free/);
    assert.equal(h.store.workers[0]!.lane, 2);
    assert.equal(((await launch(h, { ...NV, worktree: '/wt/b' })).data as { lane: number }).lane, 3);
    const e = (await launch(h, { ...NV, worktree: '/wt/c' })).error!;
    assert.equal(e, 'No free development lane for omniroute/nvidia-free: its development lanes (2, 3) are busy. Free development lanes that fit this task, lowest first: lane 1 codex-smart (codex, OpenAI).');
  });
  test('lanes replace maxConcurrent: five nvidia lanes allow five at once although its cap is 3', async () => {
    const h = multi({ lanes: lanes({ implement: n('opencode:omniroute/nvidia-free', 5) }) });
    for (const w of ['a', 'b', 'c', 'd', 'e']) assert.equal((await launch(h, { ...NV, worktree: `/wt/${w}` })).error, undefined, w);
    assert.match((await launch(h, { ...NV, worktree: '/wt/f' })).error!, /lanes \(1, 2, 3, 4, 5\) are busy\. Nothing that fits this task has room now/);
  });
  test('a role with no lanes and a model with no lane in the role are refused', async () => {
    const h = multi({ lanes: L });
    assert.equal((await launch(h, { ...SONNET, purpose: 'plan', worktree: '/wt/a' })).error, 'Refused: no plan lanes are set in the Orca settings.');
    const e = (await launch(h, { worktree: '/wt/a' })).error!;
    assert.match(e, /^Refused: claude-haiku-5-5 has no development lane in the Orca settings\. Free development lanes that fit this task, lowest first: lane 1 codex-smart \(codex, OpenAI\), lane 2 omniroute\/nvidia-free \(opencode, NVIDIA\), lane 3/);
  });
  test('occupancy is per role: a review worker on codex-smart does not take its development lane', async () => {
    const h = multi({ lanes: L, reviewRules: [{ implementer: 'any', reviewers: ['codex:codex-smart', 'claude:claude-sonnet-5-6'] }] });
    await launch(h, { ...NV, worktree: '/wt/a' });
    const impl = h.store.workers[0]!.id;
    const r = await launch(h, { ...CODEX, purpose: 'review', reviews: impl, worktree: '/wt/b' });
    assert.equal((r.data as { lane: number }).lane, 1);
    assert.equal(((await launch(h, { ...CODEX, worktree: '/wt/c' })).data as { lane: number }).lane, 1);
    // Review lane 1 is busy: the next codex review is refused and the free Sonnet lane is offered.
    const e = (await launch(h, { ...CODEX, purpose: 'review', reviews: impl, worktree: '/wt/d' })).error!;
    assert.match(e, /No free review lane for codex-smart: its review lane \(1\) is busy\. Free review lanes that fit this task, lowest first: lane 2 claude-sonnet-5-6 \(claude, Anthropic\)\./);
  });
  test('independence refusals list free lanes that fit; sensitive work skips never-sensitive lanes', async () => {
    const h = multi({ lanes: L });
    await launch(h, { ...CODEX, worktree: '/wt/a' });
    const impl = h.store.workers[0]!.id;
    assert.match((await launch(h, { ...CODEX, purpose: 'review', reviews: impl, worktree: '/wt/b' })).error!, /\(preferred first\): lane 2 claude-sonnet-5-6 \(claude, Anthropic\)\./);
    const s = (await launch(h, { ...NV, worktree: '/wt/c', data: 'sensitive' })).error!;
    assert.match(s, /must never receive sensitive data/);
  });
  test('placement: a worker keeps its recorded lane, others take the lowest free lane of their model, extra ones overflow', () => {
    const now = Date.parse('2026-12-26T12:00:00Z');
    const nv = { agentKind: 'opencode', model: 'omniroute/nvidia-free', rule: 'opencode:omniroute/nvidia-free', provider: 'nvidia', launchedAt: now - 60_000 };
    const s = { ...DEFAULTS, lanes: lanes({ implement: [{ model: 'codex:codex-smart' }, ...n('opencode:omniroute/nvidia-free', 2)] }) };
    const a = row({ ...nv, lane: 3 }), b = row({ ...nv, lane: 1 /* lane 1 is codex now */ }), c = row({ ...nv, lane: null }), done = row({ ...nv, sessionId: 'x' });
    const occ = occupancy(s, [a, b, c, done], [worker({ orcaSessionId: 'x', state: 'done' })], now)!;
    assert.equal(occ.implement.slots[2]!.worker?.id, a.id);
    assert.equal(occ.implement.slots[1]!.worker?.id, b.id);
    assert.equal(occ.implement.slots[0]!.worker, null);
    assert.deepEqual(occ.implement.overflow.map((w) => w.id), [c.id]);
    assert.equal(occupancy(DEFAULTS, [a], [], now), null);
  });
  test('without lanes the maxConcurrent caps apply as before, and the refusal now lists models with room', async () => {
    const h = multi();
    for (const w of ['a', 'b', 'c']) await launch(h, { ...NV, worktree: `/wt/${w}` });
    const e = (await launch(h, { ...NV, worktree: '/wt/d' })).error!;
    assert.match(e, /^Lane full: 3 of 3 omniroute\/nvidia-free workers are running company-wide\. Wait for one to finish; check orca_workers_list\. Models that fit this task with room now: codex-smart \(codex\)/);
    assert.equal(h.store.workers[0]!.lane, null);
  });
});

describe('lanes page and orca_lanes', () => {
  test('lanes-status shows each role lane busy or free, daily use against limits, and caps from lanes', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: 'codex:codex-smart' }, ...n('opencode:omniroute/nvidia-free', 2)] }), providers: withLimits({ nvidia: { implement: 5 } }) });
    await launch(h, { ...NV, worktree: '/wt/a' });
    const r = await lanesStatus(h.svc, COMPANY);
    const impl = r.roleLanes!.find((x) => x.role === 'implement')!;
    assert.deepEqual(impl.lanes.map((l) => [l.n, l.model, l.busy?.task ?? null]), [[1, 'codex-smart', null], [2, 'omniroute/nvidia-free', 'ALR-123'], [3, 'omniroute/nvidia-free', null]]);
    assert.equal(r.roleLanes!.find((x) => x.role === 'plan')!.lanes.length, 0);
    const nv = r.daily.find((d) => d.provider === 'nvidia' && d.role === 'implement')!;
    assert.deepEqual([nv.used, nv.limit], [1, 5]);
    assert.equal(r.daily.find((d) => d.provider === 'openai' && d.role === 'review')!.limit, null);
    assert.equal(r.dailyResetsAt, Date.parse('2026-12-27T00:00:00Z'));
    assert.equal(r.lanes.find((l) => l.key === 'opencode:omniroute/nvidia-free')!.maxConcurrent, 2);
    assert.equal((await lanesStatus(multi().svc, COMPANY)).roleLanes, null);
  });
  test('orca_lanes lists lanes in order and marks which fit a planned launch', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: 'codex:codex-smart' }, ...n('opencode:omniroute/nvidia-free', 2)] }), providers: withLimits({ openai: { implement: 1 } }) });
    await launch(h, { ...NV, worktree: '/wt/a' });
    const all = await h.svc.ops.lanes({}, RUN);
    assert.match(all.content!, /the plugin picks the first free lane that fits/);
    assert.match(all.content!, /lane 2 {2}omniroute\/nvidia-free \(opencode, NVIDIA\) {2}busy: ALR-123/);
    assert.match(all.content!, /daily limit OpenAI: 0 of 1 today/);
    await launch(h, { ...CODEX, worktree: '/wt/b' });
    const fit = await h.svc.ops.lanes({ purpose: 'implement', data: 'sensitive' }, RUN);
    assert.match(fit.content!, /lane 3 {2}omniroute\/nvidia-free .* free {2}does not fit: refuses sensitive data/);
    assert.match(fit.content!, /lane 1 {2}codex-smart .* busy: ALR-123/);
    assert.match((await h.svc.ops.lanes({ purpose: 'nope' }, RUN)).error!, /purpose must be one of/);
  });
});

describe('lane history', () => {
  const now = Date.parse('2026-12-26T12:30:00Z');
  const codex = (start: string, end: string | null, over: Partial<WorkerRow> = {}) =>
    row({ launchedAt: Date.parse(start), firedAt: end ? Date.parse(end) : null, ...over });
  test('busy interval: until the watch fired, else until closed, else until now; failed launches and watched sessions have none', () => {
    assert.equal(busyInterval(DEFAULTS, codex('2026-12-26T10:00:00Z', '2026-12-26T11:00:00Z', { closedAt: Date.parse('2026-12-26T12:00:00Z') }), now)!.end, Date.parse('2026-12-26T11:00:00Z'));
    assert.equal(busyInterval(DEFAULTS, codex('2026-12-26T10:00:00Z', null, { closedAt: Date.parse('2026-12-26T10:20:00Z') }), now)!.end, Date.parse('2026-12-26T10:20:00Z'));
    assert.equal(busyInterval(DEFAULTS, codex('2026-12-26T10:00:00Z', null), now)!.end, now);
    assert.equal(busyInterval(DEFAULTS, codex('2026-12-26T10:00:00Z', null, { closeReason: 'launch_failed', closedAt: Date.parse('2026-12-26T10:00:01Z') }), now), null);
    assert.equal(busyInterval(DEFAULTS, codex('2026-12-26T10:00:00Z', null, { source: 'watched', purpose: null }), now), null);
  });
  test('24h: hourly UTC buckets, a worker split across buckets, an open worker up to now, and clipping at the range start', () => {
    const s = { ...DEFAULTS, lanes: lanes({ implement: n('codex:codex-smart', 2), review: [{ model: 'codex:codex-smart' }] }) };
    const rows = [
      codex('2026-12-26T10:30:00Z', '2026-12-26T11:30:00Z'),                // 1 h across two buckets
      codex('2026-12-26T12:00:00Z', null),                                  // open: 30 min so far
      codex('2026-12-25T11:00:00Z', '2026-12-25T13:30:00Z'),                // starts before the range: 1 h inside
      codex('2026-12-26T09:00:00Z', '2026-12-26T09:30:00Z', { purpose: 'review' }),
    ];
    const h = computeHistory(s, COMPANY, rows, '24h', now);
    assert.equal(h.from, Date.parse('2026-12-25T12:30:00Z'));
    assert.equal(h.series.buckets.length, 24);
    assert.equal(h.series.buckets.at(-1)!.end, Date.parse('2026-12-26T13:00:00Z'));
    const m = h.models.find((x) => x.key === 'codex:codex-smart')!;
    assert.equal(m.workerHours, 3);                      // 1 + 0.5 + 1 + 0.5
    assert.equal(m.capacity, 3);                         // 2 implement + 1 review lanes
    assert.equal(m.avgBusy, 3 / 24);
    assert.equal(m.utilization, 3 / 24 / 3);
    assert.equal(m.launches, 3);                         // the one launched before the range is not counted
    assert.equal(m.peak, 1);
    assert.deepEqual(m.topRoles.map((r) => [r.role, r.hours]), [['implement', 2.5], ['review', 0.5]]);
    const v = h.series.models.find((x) => x.key === 'codex:codex-smart')!.values;
    const at = (iso: string) => v[h.series.buckets.findIndex((b) => b.start === Date.parse(iso))]!;
    assert.equal(at('2026-12-26T10:00:00Z'), 0.5);
    assert.equal(at('2026-12-26T11:00:00Z'), 0.5);
    assert.equal(at('2026-12-26T12:00:00Z'), 1);         // the open worker fills the half hour elapsed in the current bucket
    const impl = h.roleModels.find((x) => x.role === 'implement' && x.model === 'codex-smart')!;
    assert.deepEqual([impl.capacity, impl.workerHours], [2, 2.5]);
    assert.equal(h.roles.find((r) => r.key === 'plan')!.capacity, null);
    assert.equal(h.series.capacity !== null, true);
  });
  test('7d and 30d buckets; without lanes the capacity is maxConcurrent, and no cap means no utilization', () => {
    const rows = [codex('2026-12-26T00:00:00Z', '2026-12-26T06:00:00Z'), row({ agentKind: 'opencode', model: 'omniroute/nvidia-free', rule: 'opencode:omniroute/nvidia-free', provider: 'nvidia', launchedAt: Date.parse('2026-12-26T01:00:00Z'), firedAt: Date.parse('2026-12-26T03:00:00Z') })];
    const w = computeHistory(DEFAULTS, COMPANY, rows, '7d', now);
    assert.equal(w.series.buckets.length, 28);
    assert.equal(w.series.bucketMs, 6 * HOUR);
    assert.equal(w.models.find((m) => m.key === 'codex:codex-smart')!.utilization, null);
    const nv = w.models.find((m) => m.key === 'opencode:omniroute/nvidia-free')!;
    assert.equal(nv.capacity, 3);
    assert.equal(nv.utilization, 2 / (7 * 24) / 3);
    assert.equal(w.providers.find((p) => p.key === 'openai')!.workerHours, 6);
    assert.equal(computeHistory(DEFAULTS, COMPANY, rows, '30d', now).series.buckets.length, 30);
  });
  test('peak concurrency counts overlaps inside the range; touching intervals do not overlap', () => {
    assert.equal(peakConcurrent([{ start: 0, end: 10 }, { start: 5, end: 15 }, { start: 6, end: 7 }, { start: 15, end: 20 }], 0, 100), 3);
    assert.equal(peakConcurrent([{ start: 0, end: 10 }, { start: 10, end: 20 }], 0, 100), 1);
    assert.equal(peakConcurrent([{ start: 0, end: 10 }, { start: 5, end: 15 }], 12, 100), 1);
  });
  test('lanes-history reads rows still active in the window', async () => {
    const h = multi();
    h.store.workers.push(codex('2026-12-26T11:00:00Z', '2026-12-26T12:00:00Z'), codex('2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z', { closedAt: Date.parse('2026-12-20T12:00:00Z') }));
    const { lanesHistory } = await import('../src/history.ts');
    const r = await lanesHistory(h.svc, COMPANY, '24h');
    assert.equal(r.models.find((m) => m.key === 'codex:codex-smart')!.workerHours, 1);
  });
});
