// 0.7.0: automatic lane picking and backup lanes.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, parseSettings, type Provider, type RoleLanes, type Settings } from '../src/config.ts';
import { RUN, WORKTREE, harness, type Harness } from './fakes.ts';

const CODEX = { agent: 'codex', model: 'codex-smart' };
const NV = { agent: 'opencode', model: 'omniroute/nvidia-free' };
const HAIKU = { agent: 'claude', model: 'claude-haiku-5-5' };
const C = 'codex:codex-smart', N = 'opencode:omniroute/nvidia-free', S = 'claude:claude-sonnet-5-6';
const lanes = (l: Partial<RoleLanes>): RoleLanes => ({ implement: [], review: [], qa: [], security: [], plan: [], detail: [], ...l });
const withLimits = (limits: Record<string, Provider['dailyLimits']>): Provider[] => DEFAULTS.providers.map((p) => (limits[p.id] ? { ...p, dailyLimits: limits[p.id] } : p));
function multi(over: Partial<Settings> = {}): Harness {
  const h = harness(over);
  h.agents.list = [];
  h.orca.worktrees = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => ({ path: `/wt/${n}`, displayName: n }));
  return h;
}
const base = (over: Record<string, unknown> = {}) => ({ task: 'ALR-123', worktree: WORKTREE, brief: 'b', data: 'code', verify: 'v', ...over });
/** Auto launch: no agent, no model. */
const auto = (h: Harness, over: Record<string, unknown> = {}) => h.svc.ops.launch(base(over), RUN);
const explicit = (h: Harness, m: { agent: string; model: string }, over: Record<string, unknown> = {}) => h.svc.ops.launch(base({ ...m, ...over }), RUN);
const picked = (r: { data?: unknown; error?: string }) => { assert.equal(r.error, undefined, r.error); const d = r.data as { model: string; lane: number | null; autoPicked: boolean }; return [d.model, d.lane, d.autoPicked]; };

describe('auto lane picking', () => {
  const L = lanes({ implement: [{ model: C }, { model: N }, { model: N }] });
  test('takes the first free lane in order, skipping busy ones, and says so on the task', async () => {
    const h = multi({ lanes: L });
    const r = await auto(h, { worktree: '/wt/a' });
    assert.deepEqual(picked(r), ['codex-smart', 1, true]);
    assert.match(r.content!, /Launched codex codex-smart \(auto-picked development lane 1\)/);
    assert.match(h.comments.at(-1)!.body, /- Lane: auto-picked development lane 1, codex-smart/);
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/b' })), ['omniroute/nvidia-free', 2, true]);
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/c' })), ['omniroute/nvidia-free', 3, true]);
    const e = (await auto(h, { worktree: '/wt/d' })).error!;
    assert.equal(e, 'Refused: no development lane can take this work now. Tried in lane order: lane 1 codex-smart: busy (ALR-123); lane 2 omniroute/nvidia-free: busy (ALR-123); lane 3 omniroute/nvidia-free: busy (ALR-123). The work waits until a lane frees or the daily limits reset at 00:00 UTC.\nQueued: the Orca plugin will wake you on this task when a development lane frees (or the daily limit resets). Don\'t poll or retry before then.');
  });
  test('model "auto" works the same; only one of agent and model is refused', async () => {
    const h = multi({ lanes: L });
    assert.deepEqual(picked(await h.svc.ops.launch(base({ model: 'auto', worktree: '/wt/a' }), RUN)), ['codex-smart', 1, true]);
    assert.match((await h.svc.ops.launch(base({ agent: 'codex', worktree: '/wt/b' }), RUN)).error!, /Give both agent and model, or leave both out/);
  });
  test('sensitive data skips never-sensitive lanes', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: N }, { model: C }] }) });
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/a', data: 'sensitive' })), ['codex-smart', 2, true]);
    const e = (await auto(h, { worktree: '/wt/b', data: 'sensitive' })).error!;
    assert.match(e, /lane 1 omniroute\/nvidia-free: refuses sensitive data; lane 2 codex-smart: busy \(ALR-123\)\. The work waits/);
  });
  test('0.16.0: spreads work evenly: a freed lane that was used today waits behind free lanes with fewer launches', async () => {
    const h = multi({ lanes: L });
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/a' })), ['codex-smart', 1, true]);
    h.store.workers[0]!.sessionId = 'gone'; // lane 1 is free again, with 1 launch today
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/b' })), ['omniroute/nvidia-free', 2, true], 'not lane 1 again');
    h.store.workers[1]!.sessionId = 'gone';
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/c' })), ['omniroute/nvidia-free', 3, true], 'lane 3 has no launches yet');
    h.store.workers[2]!.sessionId = 'gone';
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/d' })), ['codex-smart', 1, true], 'all equal: least recently used lane');
  });
  test('daily limits skip a lane', async () => {
    const h = multi({ lanes: L, providers: withLimits({ openai: { implement: 1 } }) });
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/a' })), ['codex-smart', 1, true]);
    h.store.workers[0]!.sessionId = 'gone'; // finished: lane 1 is free again, but OpenAI's daily limit is used
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/b' })), ['omniroute/nvidia-free', 2, true]);
  });
  test('review skips lanes that are not independent of the work', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }], review: [{ model: C }, { model: S }] }) });
    await auto(h, { worktree: '/wt/a' }); // codex implements
    const r = await auto(h, { purpose: 'review', reviews: h.store.workers[0]!.id, worktree: '/wt/b' });
    assert.deepEqual(picked(r), ['claude-sonnet-5-6', 2, true]);
    assert.match(h.comments.at(-1)!.body, /Independence: checked against codex-smart \(OpenAI\)/);
  });
  test('unknown implementer: auto uses the fallback reviewer\'s lane; when it is busy the work waits', async () => {
    const h = multi({ lanes: lanes({ review: [{ model: C }, { model: S }] }) });
    const sid = '3567d36c-fb37-48de-9cb8-be66e50195c2';
    await h.svc.add({ task: 'ALR-123', session: sid, verify: 'v' }, RUN);
    const r = await auto(h, { purpose: 'review', reviews: sid, worktree: '/wt/a' });
    assert.deepEqual(picked(r), ['claude-sonnet-5-6', 2, true]);
    assert.match(h.comments.at(-1)!.body, /fallback reviewer claude-sonnet-5-6 was used/);
    const e = (await auto(h, { purpose: 'review', reviews: sid, worktree: '/wt/b' })).error!;
    assert.match(e, /lane 1 codex-smart: only the fallback reviewer may judge work by an unknown model; lane 2 claude-sonnet-5-6: busy \(ALR-123\)\. The work waits/);
  });
  test('nothing allowed at all: the refusal says the settings need changing, not that the work waits', async () => {
    const h = multi({ lanes: lanes({ implement: [{ model: C }], review: [{ model: C }] }) });
    await auto(h, { worktree: '/wt/a' });
    const e = (await auto(h, { purpose: 'review', reviews: h.store.workers[0]!.id, worktree: '/wt/b' })).error!;
    assert.match(e, /lane 1 codex-smart: may not judge this work .*\. Nothing in the settings may take this work/);
  });
  test('without role lanes: models in settings order with their caps', async () => {
    const h = multi({ providers: withLimits({ openai: { implement: 1 } }) });
    const r = await auto(h, { worktree: '/wt/a' });
    assert.deepEqual(picked(r), ['codex-smart', null, true]);
    assert.match(h.comments.at(-1)!.body, /- Lane: auto-picked codex-smart \(role lanes are not set/);
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/b' })), ['omniroute/strata-qwen4', null, true]); // OpenAI daily used
    assert.deepEqual(picked(await auto(h, { worktree: '/wt/c' })), ['claude-haiku-5-5', null, true]);      // strata cap 1 full
  });
  test('explicit launches are unchanged and say "requested"', async () => {
    const h = multi({ lanes: L });
    const r = await explicit(h, NV, { worktree: '/wt/a' });
    assert.deepEqual(picked(r), ['omniroute/nvidia-free', 2, false]);
    assert.match(h.comments.at(-1)!.body, /- Lane: requested development lane 2/);
    const h2 = multi();
    assert.deepEqual(picked(await explicit(h2, HAIKU, { worktree: '/wt/a' })), ['claude-haiku-5-5', null, false]);
    assert.doesNotMatch(h2.comments.at(-1)!.body, /- Lane:/);
  });
  test('orca_lanes shows which lane auto would pick', async () => {
    const h = multi({ lanes: L });
    await auto(h, { worktree: '/wt/a' });
    const r = await h.svc.ops.lanes({ purpose: 'implement' }, RUN);
    assert.match(r.content!, /Auto would pick now: development lane 2, omniroute\/nvidia-free \(opencode\)\./);
    assert.deepEqual((r.data as { autoPick: unknown }).autoPick, { agent: 'opencode', model: 'omniroute/nvidia-free', lane: 2 });
  });
});

describe('backup lanes', () => {
  const QA = lanes({ implement: [{ model: N }, { model: N }, { model: 'claude:claude-haiku-5-5' }], qa: [{ model: S }, { model: S }, { model: C, backup: true }] });
  test('parsed and kept only when true', () => {
    const s = parseSettings({ lanes: { qa: [{ model: S, backup: true }, { model: C, backup: 'yes' }] } });
    assert.deepEqual(s.lanes!.qa, [{ model: S, backup: true }, { model: C }]);
  });
  test('busy main lanes do not open a backup lane: the work waits, and an explicit backup model is refused', async () => {
    const h = multi({ lanes: QA });
    await auto(h, { worktree: '/wt/a' }); // nvidia implements
    assert.deepEqual(picked(await auto(h, { purpose: 'qa', worktree: '/wt/b' })), ['claude-sonnet-5-6', 1, true]);
    assert.deepEqual(picked(await auto(h, { purpose: 'qa', worktree: '/wt/c' })), ['claude-sonnet-5-6', 2, true]);
    const e = (await auto(h, { purpose: 'qa', worktree: '/wt/d' })).error!;
    assert.match(e, /lane 3 codex-smart \(backup\): backup lane; a main lane's model may take this work\. The work waits/);
    const x = (await explicit(h, CODEX, { purpose: 'qa', worktree: '/wt/d' })).error!;
    assert.match(x, /^Refused: codex-smart has only backup QA lanes \(3\)\. A backup lane is used only when no main QA lane's model may take the work, and lane 1 claude-sonnet-5-6, lane 2 claude-sonnet-5-6 may \(busy or not\)\./);
  });
  test('a backup lane opens when the main models may not judge the work (a Claude model implemented it)', async () => {
    const h = multi({ lanes: QA });
    await explicit(h, HAIKU, { worktree: '/wt/a' });
    const r = await auto(h, { purpose: 'qa', worktree: '/wt/b' });
    assert.deepEqual(picked(r), ['codex-smart', 3, true]);
  });
  test('a backup lane opens when the main lanes\' provider has used its daily limit', async () => {
    const h = multi({ lanes: QA, providers: withLimits({ anthropic: { qa: 1 } }) });
    await auto(h, { worktree: '/wt/a' }); // nvidia implements
    assert.deepEqual(picked(await auto(h, { purpose: 'qa', worktree: '/wt/b' })), ['claude-sonnet-5-6', 1, true]);
    assert.deepEqual(picked(await auto(h, { purpose: 'qa', worktree: '/wt/c' })), ['codex-smart', 3, true]);
    // Explicit codex is allowed too now.
    h.store.workers.at(-1)!.sessionId = 'gone';
    assert.deepEqual(picked(await explicit(h, CODEX, { purpose: 'qa', worktree: '/wt/d' })), ['codex-smart', 3, false]);
  });
  test('a backup lane opens when the caller reports the main provider usage-limited', async () => {
    const h = multi({ lanes: QA });
    await auto(h, { worktree: '/wt/a' }); // nvidia implements
    assert.deepEqual(picked(await auto(h, { purpose: 'qa', worktree: '/wt/b', limited: ['anthropic'] })), ['codex-smart', 3, true]);
    h.store.workers.at(-1)!.sessionId = 'gone';
    assert.deepEqual(picked(await explicit(h, CODEX, { purpose: 'qa', worktree: '/wt/c', limited: 'Anthropic' })), ['codex-smart', 3, false]);
    const e = (await explicit(h, CODEX, { purpose: 'qa', worktree: '/wt/d' })).error!;
    assert.match(e, /only backup QA lanes/);
  });
  test('orca_lanes marks backup lanes', async () => {
    const h = multi({ lanes: QA });
    const r = await h.svc.ops.lanes({}, RUN);
    assert.match(r.content!, /lane 3 \(backup\) {2}codex-smart/);
  });
});
