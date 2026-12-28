// 0.10.0: subscription limits on the lanes page data: host status file (present, missing, stale, broken), Claude reading, capped launch counts.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, parseSettings } from '../src/config.ts';
import { lanesStatus } from '../src/lanes.ts';
import { blankWorker } from '../src/ops.ts';
import { COMPANY, AGENT, ISSUE, harness } from './fakes.ts';

const codex = { windowStart: '2026-12-28T00:00:00Z', estPercent: 24.08, orcaTodayPercent: 7.16, orcaDailyCap: 10, orcaCapTripped: false, guardEnabled: true, guardBudgetPercent: 90, guardTrippedAt: null, ratePerHour: 5.02 };
async function withFile(body: unknown | string, h = harness()) {
  const dir = await mkdtemp(join(tmpdir(), 'orca-limits-'));
  const path = join(dir, 'limits.json');
  await writeFile(path, typeof body === 'string' ? body : JSON.stringify(body));
  h.settings.limitsFilePath = path;
  return h;
}
const NOW = Date.parse('2026-12-26T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

describe('subscription limits', () => {
  test('fresh file: Codex numbers come through', async () => {
    const h = await withFile({ at: iso(NOW - 60_000), codex });
    const { limits } = await lanesStatus(h.svc, COMPANY);
    assert.equal(limits.file.state, 'ok');
    assert.deepEqual(limits.file.state === 'ok' ? limits.file.codex : null, codex);
  });
  test('OmniRoute quota in the file: usage and upstream windows with reset times', async () => {
    const omniroute = { keys: [{ label: 'orca-workers', usageUsd: { daily: 89.6, monthly: 3132 }, tokens: { daily: 1000 }, budgetPercent: null,
      quotas: [{ provider: 'codex', plan: 'prolite', fetchedAt: '2026-12-28T10:44:54Z', windows: [{ name: 'weekly', usedPercent: 18, resetAt: '2027-01-04T00:03:45Z' }] }] }] };
    const h = await withFile({ at: iso(NOW), codex, omniroute });
    const f = (await lanesStatus(h.svc, COMPANY)).limits.file;
    assert.equal(f.state, 'ok');
    const k = f.state === 'ok' ? f.omniroute!.keys[0]! : null;
    assert.deepEqual([k?.dailyUsd, k?.quotas[0]?.provider, k?.quotas[0]?.windows[0]?.usedPercent, k?.quotas[0]?.windows[0]?.resetAt], [89.6, 'codex', 18, Date.parse('2027-01-04T00:03:45Z')]);
    const bad = await withFile({ at: iso(NOW), codex, omniroute: { error: 'HTTP 503' } });
    const b = (await lanesStatus(bad.svc, COMPANY)).limits.file;
    assert.deepEqual(b.state === 'ok' ? [b.omniroute!.keys.length, b.omniroute!.error] : null, [0, 'HTTP 503']);
  });
  test('missing file, stale file and broken file give a state and no numbers', async () => {
    const h = harness();
    h.settings.limitsFilePath = join(tmpdir(), 'orca-no-such-dir', 'limits.json');
    assert.equal((await lanesStatus(h.svc, COMPANY)).limits.file.state, 'missing');
    const stale = await withFile({ at: iso(NOW - 31 * 60_000), codex });
    const s = (await lanesStatus(stale.svc, COMPANY)).limits.file;
    assert.equal(s.state, 'stale');
    assert.equal('codex' in s, false);
    assert.equal((await lanesStatus((await withFile('{nope')).svc, COMPANY)).limits.file.state, 'unreadable');
    assert.equal((await lanesStatus((await withFile({ codex })).svc, COMPANY)).limits.file.state, 'unreadable', 'no timestamp');
  });
  test('Claude reading: none by default; set, it counts Sonnet launches since the reading', async () => {
    const h = await withFile({ at: iso(NOW), codex });
    assert.equal((await lanesStatus(h.svc, COMPANY)).limits.claude, null);
    const at = NOW - 3600_000;
    h.settings.claudeReading = { percent: 83, at, resetsAt: at + 86_400_000 };
    const mk = (over: object) => blankWorker({ id: `eeeeeeee-0000-4000-8000-${String(Math.random()).slice(2, 14).padEnd(12, '0')}`, companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-1', agentId: AGENT, source: 'launched',
      launchedAt: at + 60_000, agentKind: 'claude', model: 'claude-sonnet-5-6', rule: 'claude:claude-sonnet-5-6', provider: 'anthropic', purpose: 'review', ...over });
    h.store.workers.push(mk({}), mk({ purpose: 'qa' }), mk({ launchedAt: at - 60_000 }), mk({ model: 'claude-haiku-5-5' }), mk({ closeReason: 'launch_failed' }));
    const c = (await lanesStatus(h.svc, COMPANY)).limits.claude!;
    assert.deepEqual([c.percent, c.at, c.sonnetSince], [83, at, 2]);
  });
  test('capped launches today are counted per provider and role against the limit', async () => {
    const h = await withFile({ at: iso(NOW), codex });
    h.settings.providers = DEFAULTS.providers.map((p) => (p.id === 'anthropic' ? { ...p, dailyLimits: { review: 3 } } : p));
    h.store.workers.push(blankWorker({ id: 'eeeeeeee-0000-4000-8000-000000000001', companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-1', agentId: AGENT, source: 'launched', launchedAt: NOW - 1000,
      agentKind: 'claude', model: 'claude-sonnet-5-6', rule: 'claude:claude-sonnet-5-6', provider: 'anthropic', purpose: 'review' }));
    const d = (await lanesStatus(h.svc, COMPANY)).daily.find((x) => x.provider === 'anthropic' && x.role === 'review')!;
    assert.deepEqual([d.used, d.limit], [1, 3]);
  });
  test('claudeReading setting: parsed from ISO strings, junk dropped', () => {
    const s = parseSettings({ claudeReading: { percent: 83, at: '2026-12-28T09:00:00Z', resetsAt: '2026-12-29T01:00:00Z' } });
    assert.deepEqual(s.claudeReading, { percent: 83, at: Date.parse('2026-12-28T09:00:00Z'), resetsAt: Date.parse('2026-12-29T01:00:00Z') });
    assert.equal(parseSettings({ claudeReading: { percent: 140, at: '2026-12-28T09:00:00Z' } }).claudeReading, null);
    assert.equal(parseSettings({ claudeReading: { percent: 5 } }).claudeReading, null);
  });
});
