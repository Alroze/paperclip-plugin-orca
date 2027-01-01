import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CAPACITY_DEFAULTS, DEFAULTS, parseSettings, type Settings } from '../src/config.ts';
import { CapacityTools, RUNS_COOLDOWN_MS, applyOverlay, baseHash, type AgentInfo, type AgentsPort } from '../src/capacity-tools.ts';
import { AGENT, COMPANY, ISSUE, OTHER_AGENT, RUN, harness } from './fakes.ts';

const ORCA = 'opencode:omniroute/orca-free';
const ALL = ['implement', 'review', 'qa', 'security', 'plan', 'detail'] as const;
const orcaModel = { agent: 'opencode', model: 'omniroute/orca-free', provider: 'nvidia', maxConcurrent: 3, roles: [...ALL], sensitive: 'never' as const };
const lanes = () => ({
  implement: [{ model: 'codex:codex-smart' }, { model: ORCA }, { model: ORCA }, { model: ORCA }],
  review: [{ model: 'codex:codex-smart' }, { model: ORCA }],
  qa: [{ model: 'claude:claude-sonnet-5-6' }, { model: ORCA }],
  security: [{ model: 'claude:claude-sonnet-5-6' }],
  plan: [{ model: 'claude:claude-sonnet-5-6' }],
  detail: [] as { model: string }[],
});
const over = (): Partial<Settings> => ({ models: [...DEFAULTS.models, orcaModel], lanes: lanes(), capacity: { ...CAPACITY_DEFAULTS, agentIds: [AGENT] } });
const REASON = 'queue is long and orca lanes are idle';

function setup(extra: Partial<Settings> = {}) {
  const h = harness({ ...over(), ...extra });
  const infos: AgentInfo[] = [
    { id: 'dev', name: 'Developer', status: 'idle', maxConcurrentRuns: 4 },
    { id: 'pm', name: 'Product Manager', status: 'idle', maxConcurrentRuns: 2 },
  ];
  const writes: { id: string; value: number }[] = [];
  const port: AgentsPort = {
    list: async () => infos, load: async () => ({ inProgress: 1, todo: 2, oldestTodoAt: h.clock.t - 3 * 3_600_000 }),
    setMaxConcurrentRuns: async (_c, id, value) => { writes.push({ id, value }); infos.find((a) => a.id === id)!.maxConcurrentRuns = value; },
  };
  return { h, infos, writes, port, tools: new CapacityTools(h.svc, port) };
}
const adj = (o: Record<string, unknown> = {}) => ({ role: 'implement', action: 'add', model: ORCA, reason: REASON, issueId: 'ALR-123', ...o });

describe('orca_lanes_adjust', () => {
  test('adds a lane, comments on the task, writes an audit row with the previous config, and the overlay takes effect', async () => {
    const { h, tools } = setup();
    const r = await tools.lanesAdjust(adj(), RUN);
    assert.equal(r.error, undefined, r.error);
    assert.match(r.content!, /added 1 implement lane\(s\) for omniroute\/orca-free \(3 -> 4\)/);
    assert.equal(h.comments.length, 1);
    assert.equal(h.comments[0]!.issueId, ISSUE);
    assert.match(h.comments[0]!.body, /implement omniroute\/orca-free x3 -> implement omniroute\/orca-free x4/);
    assert.match(h.comments[0]!.body, /Reason: queue is long/);
    const row = h.store.changes[0]!;
    assert.equal(row.tool, 'orca_lanes_adjust'); assert.equal(row.agentId, AGENT); assert.equal(row.issueIdentifier, 'ALR-123'); assert.equal(row.commented, true);
    assert.deepEqual(JSON.parse(row.previous!).lanes, lanes());
    const eff = applyOverlay(h.settings, await h.store.getCapacityOverlay(COMPANY));
    assert.equal(eff.lanes!.implement.filter((l) => l.model === ORCA).length, 4);
    assert.equal(h.settings.lanes!.implement.filter((l) => l.model === ORCA).length, 3);   // saved config untouched
  });
  test('a second change builds on the first (overlay re-read)', async () => {
    const { h, tools } = setup();
    await tools.lanesAdjust(adj(), RUN);
    await tools.lanesAdjust(adj({ action: 'remove', count: 2 }), RUN);
    const eff = applyOverlay(h.settings, await h.store.getCapacityOverlay(COMPANY));
    assert.equal(eff.lanes!.implement.filter((l) => l.model === ORCA).length, 2);
    assert.equal(h.store.changes.length, 2);
    assert.deepEqual(JSON.parse(h.store.changes[1]!.previous!).lanes.implement.length, 5);
  });
  test('over the per-role cap is refused (plan 2)', async () => {
    const { h, tools } = setup();
    assert.equal((await tools.lanesAdjust(adj({ role: 'plan' }), RUN)).error, undefined);   // 0 -> 1
    assert.equal((await tools.lanesAdjust(adj({ role: 'plan' }), RUN)).error, undefined);   // 1 -> 2
    assert.match((await tools.lanesAdjust(adj({ role: 'plan' }), RUN)).error!, /at most 2 lanes of one model/);
    assert.equal(h.store.changes.length, 2);
  });
  test('implement cap of 10 per model', async () => {
    const { tools } = setup();
    for (let i = 0; i < 3; i++) assert.equal((await tools.lanesAdjust(adj({ count: 2 }), RUN)).error, undefined);   // 3 -> 9
    assert.equal((await tools.lanesAdjust(adj({ count: 1 }), RUN)).error, undefined);                               // 10
    assert.match((await tools.lanesAdjust(adj({ count: 1 }), RUN)).error!, /at most 10 lanes/);
  });
  test('the board can change the caps', async () => {
    const { tools } = setup({ capacity: { ...CAPACITY_DEFAULTS, agentIds: [AGENT], laneCaps: { ...CAPACITY_DEFAULTS.laneCaps, implement: 4 } } });
    assert.equal((await tools.lanesAdjust(adj(), RUN)).error, undefined);
    assert.match((await tools.lanesAdjust(adj(), RUN)).error!, /at most 4 lanes/);
  });
  test('never below one lane per role', async () => {
    const { tools } = setup({ lanes: { ...lanes(), qa: [{ model: ORCA }] } });
    assert.match((await tools.lanesAdjust(adj({ role: 'qa', action: 'remove' }), RUN)).error!, /at least 1 lane/);
    assert.match((await tools.lanesAdjust(adj({ action: 'remove', count: 2, role: 'review' }), RUN)).error!, /only 1 review lane/);
  });
  test('more than 2 lanes in a call is refused', async () => {
    const { h, tools } = setup();
    assert.match((await tools.lanesAdjust(adj({ count: 3 }), RUN)).error!, /at most 2 lanes/);
    assert.equal(h.store.changes.length, 0);
  });
  test('only orca-* models already in the list', async () => {
    const { tools } = setup();
    assert.match((await tools.lanesAdjust(adj({ model: 'codex:codex-smart' }), RUN)).error!, /not an omniroute\/orca-\* model/);
    assert.match((await tools.lanesAdjust(adj({ model: 'claude:claude-sonnet-5-6' }), RUN)).error!, /not an omniroute\/orca-\* model/);
    assert.match((await tools.lanesAdjust(adj({ model: 'omniroute/orca-new' }), RUN)).error!, /not in the Orca model list/);
    assert.match((await tools.lanesAdjust(adj({ model: 'omniroute/nvidia-free' }), RUN)).error!, /not an omniroute\/orca-\* model/);
  });
  test('a model without the role is refused (roles are never changed)', async () => {
    const { tools } = setup({ models: [...DEFAULTS.models, { ...orcaModel, roles: ['implement'] }] });
    assert.match((await tools.lanesAdjust(adj({ role: 'review' }), RUN)).error!, /does not have the review role/);
  });
  test('non-CEO callers are refused before anything else', async () => {
    const { h, tools } = setup();
    const r = await tools.lanesAdjust(adj(), { ...RUN, agentId: OTHER_AGENT });
    assert.match(r.error!, /Only the CEO may change capacity/);
    assert.equal(h.store.changes.length, 0); assert.equal(h.comments.length, 0); assert.equal(h.store.overlay.size, 0);
  });
  test('default CEO id comes from the plugin config', () => {
    assert.deepEqual(parseSettings({}).capacity.agentIds, ['32a7a900-95e8-40cf-8ec7-f6667f4cf095']);
    assert.deepEqual(parseSettings({ capacityAgentIds: ['x'] }).capacity.agentIds, ['x']);
    assert.equal(parseSettings({ capacityDeveloperRunsCap: 99 }).capacity.developerRunsCap, 6);
  });
  test('reason and issueId are required', async () => {
    const { tools } = setup();
    assert.match((await tools.lanesAdjust(adj({ reason: 'short' }), RUN)).error!, /reason is required/);
    assert.match((await tools.lanesAdjust(adj({ issueId: '' }), RUN)).error!, /issueId is required/);
    assert.match((await tools.lanesAdjust(adj({ issueId: 'ALR-999' }), RUN)).error!, /was not found/);
  });
  test('refused when role lanes are not set', async () => {
    const { tools } = setup({ lanes: null });
    assert.match((await tools.lanesAdjust(adj(), RUN)).error!, /lanes are not set/);
  });
  test('maxConcurrent: raise only, within lane count and cap', async () => {
    const { h, tools } = setup();   // orca lanes: 3 implement + 1 review + 1 qa = 5; cap 3
    assert.match((await tools.lanesAdjust(adj({ maxConcurrent: 3 }), RUN)).error!, /can only be raised/);
    assert.match((await tools.lanesAdjust(adj({ maxConcurrent: 7 }), RUN)).error!, /at most 6/);
    const ok = await tools.lanesAdjust(adj({ maxConcurrent: 6 }), RUN);   // 6 lanes after the add
    assert.equal(ok.error, undefined, ok.error);
    assert.equal(applyOverlay(h.settings, await h.store.getCapacityOverlay(COMPANY)).models.find((m) => m.model === 'omniroute/orca-free')!.maxConcurrent, 6);
    const cap = setup({ capacity: { ...CAPACITY_DEFAULTS, agentIds: [AGENT], maxConcurrentCap: 4 } });
    assert.match((await cap.tools.lanesAdjust(adj({ maxConcurrent: 5 }), RUN)).error!, /cap is 4/);
  });
  test('the board saving different lanes drops the overlay', async () => {
    const { h, tools } = setup();
    await tools.lanesAdjust(adj(), RUN);
    const ov = await h.store.getCapacityOverlay(COMPANY);
    const boardEdit = { ...h.settings, lanes: { ...lanes(), plan: [{ model: 'claude:claude-sonnet-5-6' }, { model: 'codex:codex-smart' }] } };
    assert.notEqual(baseHash(boardEdit), ov!.baseHash);
    assert.equal(applyOverlay(boardEdit, ov), boardEdit);
  });
  test('a concurrent change is re-checked against the new state', async () => {
    const { h, tools } = setup();
    const real = h.store.putCapacityOverlay.bind(h.store);
    let raced = false;
    h.store.putCapacityOverlay = async (c, v, o, n) => {
      if (!raced) { raced = true; await real(c, v, { ...o, lanes: { ...lanes(), plan: [...lanes().plan, { model: ORCA }] } }, n); }   // someone else wins first
      return real(c, v, o, n);
    };
    const r = await tools.lanesAdjust(adj(), RUN);
    assert.equal(r.error, undefined, r.error);
    const eff = applyOverlay(h.settings, await h.store.getCapacityOverlay(COMPANY));
    assert.equal(eff.lanes!.plan.filter((l) => l.model === ORCA).length, 1);   // the other change is kept: the retry started from the stored state, not stale lanes
    assert.equal(eff.lanes!.implement.filter((l) => l.model === ORCA).length, 4);
  });
  test('a failed comment still keeps the audit row and says so', async () => {
    const { h, tools } = setup();
    h.fail.comment = true;
    const r = await tools.lanesAdjust(adj(), RUN);
    assert.match(r.content!, /comment .* could not be posted/);
    assert.equal(h.store.changes[0]!.commented, false);
  });
});

describe('agent_runs_adjust', () => {
  const run = (o: Record<string, unknown> = {}) => ({ agent: 'Developer', maxConcurrentRuns: 5, reason: REASON, issueId: 'ALR-123', ...o });
  test('raises within bounds, audits and comments', async () => {
    const { h, tools, writes } = setup();
    const r = await tools.agentRunsAdjust(run(), RUN);
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual(writes, [{ id: 'dev', value: 5 }]);
    assert.match(h.comments[0]!.body, /Developer max concurrent runs 4 -> 5/);
    assert.equal(h.store.changes[0]!.target, 'dev');
  });
  test('caps: Developer 6, others 3; minimum 1; step 2', async () => {
    const { tools, infos } = setup();
    assert.match((await tools.agentRunsAdjust(run({ maxConcurrentRuns: 7 }), RUN)).error!, /at most 6/);
    assert.match((await tools.agentRunsAdjust(run({ agent: 'pm', maxConcurrentRuns: 4 }), RUN)).error!, /at most 3/);
    assert.match((await tools.agentRunsAdjust(run({ maxConcurrentRuns: 0 }), RUN)).error!, /from 1/);
    infos[0]!.maxConcurrentRuns = 1;
    assert.match((await tools.agentRunsAdjust(run({ maxConcurrentRuns: 4 }), RUN)).error!, /at most 2/);
  });
  test('one change per agent per 30 minutes', async () => {
    const { h, tools } = setup();
    assert.equal((await tools.agentRunsAdjust(run(), RUN)).error, undefined);
    h.clock.t += 10 * 60_000;
    assert.match((await tools.agentRunsAdjust(run({ maxConcurrentRuns: 6 }), RUN)).error!, /wait until 30 minutes/);
    assert.equal((await tools.agentRunsAdjust(run({ agent: 'pm', maxConcurrentRuns: 3 }), RUN)).error, undefined);   // another agent is not limited
    h.clock.t += RUNS_COOLDOWN_MS;
    assert.equal((await tools.agentRunsAdjust(run({ maxConcurrentRuns: 6 }), RUN)).error, undefined);
  });
  test('non-CEO refused; without a host write capability nothing changes', async () => {
    const { tools, port, h } = setup();
    assert.match((await tools.agentRunsAdjust(run(), { ...RUN, agentId: OTHER_AGENT })).error!, /Only the CEO/);
    const bare = new CapacityTools(h.svc, { list: port.list, load: port.load });
    assert.match((await bare.agentRunsAdjust(run(), RUN)).error!, /no way to change an agent's run limit/);
    assert.equal(h.store.changes.length, 0);
  });
});

describe('orca_capacity_status', () => {
  test('compact shape: agents, roles, codex, bounds', async () => {
    const { h, tools } = setup();
    const r = await tools.status({}, { ...RUN, agentId: OTHER_AGENT });   // read only, any agent
    assert.equal(r.error, undefined);
    const d = r.data as any;
    assert.deepEqual(d.agents[0], { id: 'dev', name: 'Developer', status: 'idle', maxConcurrentRuns: 4, running: 1, queued: 2, oldestQueued: '3h00m' });
    assert.deepEqual(d.roles.map((x: any) => x.role), ['implement', 'review', 'qa', 'security', 'plan', 'detail']);
    assert.deepEqual(d.roles[0].lanesPerModel, { 'codex:codex-smart': 1, [ORCA]: 3 });
    for (const x of d.roles) assert.ok('activeWorkers' in x && 'openWorkers' in x && 'waitlisted' in x && 'oldestWait' in x);
    assert.ok('codex' in d);
    assert.equal(d.bounds.runsCap.Developer, 6);
    assert.ok(r.content!.length < 3000);
    assert.equal(h.store.changes.length, 0);
  });
  test('shows lanes added by the CEO', async () => {
    const { tools } = setup();
    await tools.lanesAdjust(adj(), RUN);
    const d = (await tools.status({}, RUN)).data as any;
    assert.equal(d.roles[0].lanesPerModel[ORCA], 4);
  });
});
