import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, parseSettings, rolesOf, validateSettings, entriesFor, type Settings } from '../src/config.ts';
import { checkLaunch, eligibleReviewers } from '../src/policy.ts';
import { loadCatalog, parseCodexToml, parseOpencode } from '../src/catalog.ts';
import { COMPANY, ISSUE, RUN, WORKTREE, harness, type Harness } from './fakes.ts';

const err = (r: { ok: boolean; error?: string }) => (r.ok ? '' : r.error!);
const args = (over: Record<string, unknown> = {}) => ({ task: 'ALR-123', worktree: WORKTREE, agent: 'claude', model: 'claude-haiku-5-5', brief: 'b', data: 'code', verify: 'v', ...over });
const impl = (h: Harness, over: Record<string, unknown> = {}) => h.svc.ops.launch(args({ agent: 'claude', model: 'claude-haiku-5-5', ...over }), RUN);
const NV = { agent: 'opencode', model: 'omniroute/nvidia-free' };
const SONNET = { agent: 'claude', model: 'claude-sonnet-5-6' };
const CODEX = { agent: 'codex', model: 'codex-smart' };
const STRATA = { agent: 'opencode', model: 'omniroute/strata-qwen4' };
const noAgents = (h: Harness) => { h.agents.list = []; return h; };

describe('defaults and settings', () => {
  test('the default settings are valid, and every default review rule is cross-provider', () => {
    assert.deepEqual(validateSettings(DEFAULTS), []);
  });
  test('roles: the provider default applies unless the model overrides it', () => {
    const s = DEFAULTS;
    const roles = (agent: string, model: string) => rolesOf(s, entriesFor(s, agent, model)[0]!);
    assert.deepEqual(roles('claude', 'claude-haiku-5-5'), ['implement'], 'inherits Anthropic');
    assert.deepEqual(roles('claude', 'claude-sonnet-5-6'), ['review', 'qa', 'security', 'plan', 'detail'], 'overrides it');
    assert.deepEqual(roles('opencode', 'omniroute/at-developer'), [], 'an empty override means no role');
    assert.deepEqual(roles('opencode', 'omniroute/strata-qwen4'), ['implement', 'qa', 'security']);
  });
  test('legacy modelRules and sensitive lists migrate: providers guessed, all roles open, sensitive derived', () => {
    const s = parseSettings({
      modelRules: [{ agent: 'claude', model: 'claude-haiku-5-5' }, { agent: 'opencode', model: 'omniroute/nvidia-free', maxConcurrent: 3 }, { agent: 'opencode', model: 'omniroute/strata-qwen4', maxConcurrent: 1 }],
      sensitiveAllowedModels: ['claude-*', 'omniroute/strata-qwen4'], sensitiveDeniedModels: ['omniroute/nvidia-free'],
    });
    const by = (m: string) => s.models.find((x) => x.model === m)!;
    assert.equal(by('claude-haiku-5-5').provider, 'anthropic');
    assert.equal(by('omniroute/nvidia-free').provider, 'nvidia');
    assert.equal(by('omniroute/nvidia-free').maxConcurrent, 3);
    assert.equal(by('omniroute/nvidia-free').sensitive, 'never');
    assert.equal(by('omniroute/strata-qwen4').sensitive, 'allowed');
    assert.deepEqual(rolesOf(s, by('claude-haiku-5-5')), ['implement', 'review', 'qa', 'security', 'plan', 'detail']);
    assert.equal(checkLaunch(s, 'opencode', 'omniroute/nvidia-free', 'sensitive').ok, false);
  });
  test('garbage falls back to the defaults', () => {
    assert.deepEqual(parseSettings({ models: 'x', providers: 3 }).models, DEFAULTS.models);
  });
});

describe('launch checks', () => {
  test('sensitive data is refused for models marked never, allowed for the others', () => {
    for (const [a, m] of [['opencode', 'omniroute/nvidia-free'], ['opencode', 'omniroute/at-developer-light'], ['opencode', 'omniroute/at-developer']] as const) {
      const r = checkLaunch(DEFAULTS, a, m, 'sensitive');
      assert.match(err(r), /must never receive sensitive data/, m);
    }
    assert.equal(checkLaunch(DEFAULTS, 'claude', 'claude-haiku-5-5', 'sensitive').ok, true);
    assert.equal(checkLaunch(DEFAULTS, 'codex', 'codex-smart', 'sensitive').ok, true);
    assert.equal(checkLaunch(DEFAULTS, 'opencode', 'omniroute/strata-qwen4', 'sensitive').ok, true);
  });
  test('a never entry wins even when a wildcard entry would allow the model', () => {
    const s: Settings = { ...DEFAULTS, models: [...DEFAULTS.models, { agent: 'opencode', model: 'omniroute/*', provider: 'local', roles: ['implement'], sensitive: 'allowed' }] };
    assert.match(err(checkLaunch(s, 'opencode', 'omniroute/nvidia-free', 'sensitive')), /never receive/);
  });
  test('the purpose needs the role: provider default, model override, empty override', () => {
    assert.equal(checkLaunch(DEFAULTS, 'claude', 'claude-haiku-5-5', 'code', 'implement').ok, true);
    assert.match(err(checkLaunch(DEFAULTS, 'claude', 'claude-haiku-5-5', 'code', 'review')), /does not have the review role. Models with it: claude-sonnet-5-6, codex-smart/);
    assert.match(err(checkLaunch(DEFAULTS, 'claude', 'claude-sonnet-5-6', 'code', 'implement')), /does not have the implement role/);
    assert.equal(checkLaunch(DEFAULTS, 'claude', 'claude-sonnet-5-6', 'code', 'security').ok, true);
    assert.match(err(checkLaunch(DEFAULTS, 'opencode', 'omniroute/at-developer', 'code', 'implement')), /does not have the implement role/);
    assert.match(err(checkLaunch(DEFAULTS, 'claude', 'claude-haiku-5-5', 'code', 'deploy')), /purpose must be one of/);
  });
  test('unknown models and agents are refused', () => {
    assert.match(err(checkLaunch(DEFAULTS, 'claude', 'claude-nope', 'code')), /not allowed for claude/);
    assert.match(err(checkLaunch(DEFAULTS, 'gemini', 'x', 'code')), /Agent "gemini"/);
  });
});

describe('rule validation', () => {
  const base = (rules: Settings['reviewRules']): Settings => ({ ...DEFAULTS, reviewRules: rules });
  test('a rule pairing the same provider is rejected, by provider and by model', () => {
    assert.match(validateSettings(base([{ implementer: 'anthropic', reviewers: ['claude:claude-sonnet-5-6'] }])).join('\n'), /same provider \(Anthropic\)/);
    assert.match(validateSettings(base([{ implementer: 'claude:claude-haiku-5-5', reviewers: ['claude:claude-sonnet-5-6'] }])).join('\n'), /same provider/);
    assert.match(validateSettings(base([{ implementer: 'claude:claude-sonnet-5-6', reviewers: ['claude:claude-sonnet-5-6'] }])).join('\n'), /cannot review its own work/);
  });
  test('empty reviewer lists, unknown models and reviewers without the role are errors', () => {
    assert.match(validateSettings(base([{ implementer: 'any', reviewers: [] }])).join('\n'), /at least one reviewer/);
    assert.match(validateSettings(base([{ implementer: 'any', reviewers: ['claude:claude-nope'] }])).join('\n'), /not a listed model/);
    assert.match(validateSettings(base([{ implementer: 'nvidia', reviewers: ['opencode:omniroute/strata-qwen4'] }])).join('\n'), /does not have the review role/);
    assert.match(validateSettings(base([{ implementer: 'nope', reviewers: ['claude:claude-sonnet-5-6'] }])).join('\n'), /neither a provider nor a listed model/);
  });
  test('duplicate models and unknown providers are errors', () => {
    const dup = { ...DEFAULTS, models: [...DEFAULTS.models, DEFAULTS.models[0]!] };
    assert.match(validateSettings(dup).join('\n'), /listed twice/);
    const bad = { ...DEFAULTS, models: [{ agent: 'claude', model: 'claude-haiku-5-5', provider: 'ghost', sensitive: 'allowed' as const }] };
    assert.match(validateSettings(bad).join('\n'), /provider "ghost" does not exist/);
  });
});

describe('independence in orca_worker_launch', () => {
  test('review: the same model and the same provider are refused, another provider is allowed', async () => {
    const h = noAgents(harness());
    const w = (await impl(h)).data as { workerId: string };
    const review = (m: Record<string, string>) => h.svc.ops.launch(args({ ...m, purpose: 'review', reviews: w.workerId }), RUN);
    assert.match((await review({ agent: 'claude', model: 'claude-haiku-5-5' })).error!, /does not have the review role/);
    const sonnet = await review(SONNET);
    assert.match(sonnet.error!, /shares its provider with claude-haiku-5-5 \(Anthropic\)/);
    assert.match(sonnet.error!, /Allowed review models for ALR-123 \(preferred first\): codex-smart \(codex\)/);
    const ok = await review(CODEX);
    assert.equal(ok.error, undefined);
    assert.equal(h.store.workers.at(-1)!.purpose, 'review');
    assert.equal(h.store.workers.at(-1)!.reviewsWorkerId, w.workerId);
    assert.equal(h.store.workers.at(-1)!.provider, 'openai');
    const body = h.comments.at(-1)!.body;
    assert.match(body, /purpose \*\*review\*\* reviewing worker/);
    assert.match(body, /Independence: checked against claude-haiku-5-5 \(Anthropic\)/);
  });
  test('review rules apply on top: nvidia work goes to Sonnet only, strata (no review role) is refused', async () => {
    const h = noAgents(harness());
    const w = (await impl(h, NV)).data as { workerId: string };
    assert.equal((await h.svc.ops.launch(args({ ...SONNET, purpose: 'review', reviews: w.workerId }), RUN)).error, undefined);
    assert.match((await h.svc.ops.launch(args({ ...STRATA, purpose: 'review', reviews: w.workerId }), RUN)).error!, /does not have the review role/);
  });
  test('a rule that lists a same-provider reviewer is skipped at launch even if it slipped into the settings', async () => {
    const h = noAgents(harness());
    h.settings.reviewRules = [{ implementer: 'any', reviewers: ['claude:claude-sonnet-5-6'] }];
    const w = (await impl(h)).data as { workerId: string };
    const r = await h.svc.ops.launch(args({ ...SONNET, purpose: 'review', reviews: w.workerId }), RUN);
    assert.match(r.error!, /shares its provider/);
    assert.match(r.error!, /none, add a model with the review role from a different provider/);
  });
  test('review needs reviews, a known worker with a known model', async () => {
    const h = noAgents(harness());
    assert.match((await h.svc.ops.launch(args({ ...CODEX, purpose: 'review' }), RUN)).error!, /needs reviews/);
    assert.match((await h.svc.ops.launch(args({ ...CODEX, purpose: 'review', reviews: 'nope' }), RUN)).error!, /must name a worker .* or a task/);
    // A watched worker has no model: independence cannot be checked, so only the fallback reviewer may review it.
    h.agents.list = [];
    await h.svc.add({ task: 'ALR-123', session: '3567d36c-fb37-48de-9cb8-be66e50195c2', verify: 'v' }, RUN);
    const codex = (await h.svc.ops.launch(args({ ...CODEX, purpose: 'review', reviews: '3567d36c-fb37-48de-9cb8-be66e50195c2' }), RUN)).error!;
    assert.match(codex, /model of worker .* is unknown/);
    assert.match(codex, /Launch the fallback reviewer instead: agent claude, model claude-sonnet-5-6/);
    assert.equal((await h.svc.ops.launch(args({ ...SONNET, purpose: 'review', reviews: '3567d36c-fb37-48de-9cb8-be66e50195c2' }), RUN)).error, undefined);
    assert.match(h.comments.at(-1)!.body, /model of worker 3567d36c-fb37-48de-9cb8-be66e50195c2 is unknown, so the fallback reviewer claude-sonnet-5-6 was used/);
  });
  test('review of a task with no known implementer: only the fallback reviewer', async () => {
    const h = noAgents(harness());
    assert.match((await h.svc.ops.launch(args({ ...CODEX, purpose: 'review', reviews: 'ALR-123' }), RUN)).error!, /model of the work on ALR-123 \(no implementing worker is known\) is unknown\. Launch the fallback reviewer/);
    assert.equal((await h.svc.ops.launch(args({ ...SONNET, purpose: 'review', reviews: 'ALR-123' }), RUN)).error, undefined);
    assert.match(h.comments.at(-1)!.body, /fallback reviewer claude-sonnet-5-6 was used/);
  });
  test('review of a task with known implementers checks against all of them', async () => {
    const h = noAgents(harness());
    await impl(h);   // Anthropic Haiku on ALR-123
    assert.match((await h.svc.ops.launch(args({ ...SONNET, purpose: 'review', reviews: 'ALR-123' }), RUN)).error!, /shares its provider/);
    assert.equal((await h.svc.ops.launch(args({ ...CODEX, purpose: 'review', reviews: 'ALR-123' }), RUN)).error, undefined);
  });
  test('with no fallback reviewer set, a watched worker cannot be reviewed', async () => {
    const h = noAgents(harness({ fallbackReviewer: '' }));
    await h.svc.add({ task: 'ALR-123', session: '3567d36c-fb37-48de-9cb8-be66e50195c2', verify: 'v' }, RUN);
    assert.match((await h.svc.ops.launch(args({ ...SONNET, purpose: 'review', reviews: '3567d36c-fb37-48de-9cb8-be66e50195c2' }), RUN)).error!, /No fallback reviewer is set/);
  });
  test('fallback reviewer: used only when no listed model is independent of every implementer', async () => {
    const h = noAgents(harness());
    await impl(h);              // Anthropic
    await impl(h, CODEX);       // OpenAI
    // strata-qwen4 (local) is still independent, so the fallback is not used.
    assert.match((await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa' }), RUN)).error!, /shares its provider/);
    await impl(h, STRATA);      // local: now nobody listed is independent
    const c = (await h.svc.ops.launch(args({ ...CODEX, purpose: 'qa' }), RUN)).error!;
    assert.match(c, /Launch the fallback reviewer instead: agent claude, model claude-sonnet-5-6/);
    assert.equal((await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa' }), RUN)).error, undefined);
    assert.match(h.comments.at(-1)!.body, /no listed qa model is independent of .*so the fallback reviewer claude-sonnet-5-6 was used/);
  });
  test('the fallback reviewer never judges work its own model did', async () => {
    const h = noAgents(harness({ fallbackReviewer: 'codex:codex-smart' }));
    await impl(h); await impl(h, CODEX); await impl(h, STRATA);
    assert.match((await h.svc.ops.launch(args({ ...CODEX, purpose: 'qa' }), RUN)).error!, /shares its model/);
  });
  test('settings: the fallback reviewer must be listed and have the review role', () => {
    assert.match(validateSettings({ ...DEFAULTS, fallbackReviewer: 'claude:nope' }).join(' '), /not a listed model/);
    assert.match(validateSettings({ ...DEFAULTS, fallbackReviewer: 'claude:claude-haiku-5-5' }).join(' '), /does not have the review role/);
    assert.equal(parseSettings({}).fallbackReviewer, 'claude:claude-sonnet-5-6');
    assert.equal(parseSettings({ fallbackReviewer: '' }).fallbackReviewer, '');
  });
  for (const purpose of ['qa', 'security']) {
    test(`${purpose}: refused for the implementer's provider, allowed for another, message lists who can`, async () => {
      const h = noAgents(harness());
      await impl(h);
      const sonnet = await h.svc.ops.launch(args({ ...SONNET, purpose }), RUN);
      assert.match(sonnet.error!, /shares its provider with claude-haiku-5-5/);
      assert.match(sonnet.error!, /codex-smart \(codex\), omniroute\/strata-qwen4 \(opencode\)/);
      const same = await h.svc.ops.launch(args({ ...SONNET, purpose, reviews: 'ALR-123' }), RUN);
      assert.match(same.error!, /shares its provider/);
      assert.equal((await h.svc.ops.launch(args({ ...CODEX, purpose }), RUN)).error, undefined);
    });
  }
  test('multiple implementers on a task: a reviewer must differ from every one of them', async () => {
    const h = noAgents(harness());
    await impl(h);            // Anthropic
    await impl(h, NV);        // NVIDIA
    const a = await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa' }), RUN);
    assert.match(a.error!, /Anthropic/);
    const nv = await h.svc.ops.launch(args({ agent: 'opencode', model: 'omniroute/at-developer-light', purpose: 'qa' }), RUN);
    assert.match(nv.error!, /does not have the qa role/);
    assert.equal((await h.svc.ops.launch(args({ ...STRATA, purpose: 'qa' }), RUN)).error, undefined);
    const e = eligibleReviewers(DEFAULTS, 'qa', [
      { agent: 'claude', model: 'claude-haiku-5-5', provider: 'anthropic', label: '' }, { agent: 'codex', model: 'codex-smart', provider: 'openai', label: '' }]);
    assert.deepEqual(e.map((m) => m.model), ['omniroute/strata-qwen4']);
  });
  test('implementers on other tasks that share the worktree count too', async () => {
    const h = noAgents(harness());
    h.issues.set('i2', { id: 'i2', identifier: 'ALR-999', status: 'in_progress', assigneeAgentId: RUN.agentId });
    await h.svc.ops.launch(args({ task: 'ALR-999' }), RUN); // Haiku in the same worktree, other task
    const r = await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa' }), RUN);
    assert.match(r.error!, /shares its provider with claude-haiku-5-5/);
  });
  test('qa of another task by identifier or worker id', async () => {
    const h = noAgents(harness());
    h.issues.set('i2', { id: 'i2', identifier: 'ALR-999', status: 'in_progress', assigneeAgentId: RUN.agentId });
    h.orca.worktrees.push({ path: '/wt/other', displayName: 'other' });
    const w = (await h.svc.ops.launch(args({ task: 'ALR-999', worktree: '/wt/other' }), RUN)).data as { workerId: string };
    assert.match((await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa', reviews: 'ALR-999', worktree: '/wt/other' }), RUN)).error!, /shares its provider/);
    assert.match((await h.svc.ops.launch(args({ ...SONNET, purpose: 'security', reviews: w.workerId, worktree: '/wt/other' }), RUN)).error!, /shares its provider/);
    assert.match((await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa', reviews: 'ALR-404' }), RUN)).error!, /neither a worker/);
  });
  test('qa with no known implementer is allowed, and the result and comment say so', async () => {
    const h = noAgents(harness());
    const r = await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa' }), RUN);
    assert.equal(r.error, undefined);
    assert.match(h.comments.at(-1)!.body, /no implementing worker is known for ALR-123, so independence could not be checked/);
  });
  test('workers launched before 0.3.0 (no purpose) count as implementers', async () => {
    const h = noAgents(harness());
    await impl(h);
    h.store.workers[0]!.purpose = null; h.store.workers[0]!.provider = null;
    assert.match((await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa' }), RUN)).error!, /shares its provider/);
  });
  test('the repository name is stored, not the worktree name', async () => {
    const h = noAgents(harness());
    await impl(h);
    assert.equal(h.store.workers[0]!.repo, 'paperclip');
    assert.equal(h.store.trees[0]!.repo, 'paperclip');
  });
});

describe('plan role', () => {
  test('Opus, Sonnet and codex-smart have it by default; Haiku, nvidia, GLM and strata do not', () => {
    for (const [a, m] of [['claude', 'claude-opus-5-6'], ['claude', 'claude-sonnet-5-6'], ['codex', 'codex-smart']] as const) assert.equal(checkLaunch(DEFAULTS, a, m, 'code', 'plan').ok, true, m);
    for (const [a, m] of [['claude', 'claude-haiku-5-5'], ['opencode', 'omniroute/nvidia-free'], ['opencode', 'omniroute/at-developer-light'], ['opencode', 'omniroute/strata-qwen4']] as const) assert.match(err(checkLaunch(DEFAULTS, a, m, 'code', 'plan')), /does not have the plan role/, m);
  });
  test('plan workers are never implementers: they do not restrict QA, and need no reviews or independence check', async () => {
    const h = noAgents(harness());
    const p = await h.svc.ops.launch(args({ ...SONNET, purpose: 'plan' }), RUN);
    assert.equal(p.error, undefined);
    assert.doesNotMatch(h.comments.at(-1)!.body, /Independence/);
    assert.equal(h.store.workers[0]!.purpose, 'plan');
    // Sonnet planned the task; Sonnet may still do QA because no implementer is known.
    const qa = await h.svc.ops.launch(args({ ...SONNET, purpose: 'qa' }), RUN);
    assert.equal(qa.error, undefined);
    assert.match(h.comments.at(-1)!.body, /no implementing worker is known/);
  });
});

describe('model catalog', () => {
  const files: Record<string, string> = {
    '/h/.config/opencode/opencode.json': JSON.stringify({ providers: { omniroute: { models: { 'nvidia-free': { name: 'NVIDIA free tier' }, 'at-developer-light': { name: 'GLM-5.3 Flash' }, 'mystery': {} } } } }),
    '/h/.orca/codex/config.toml': 'model = "codex-smart"\nreview_model = "gpt-6-astra"\n[profiles.x]\nmodel = "codex-light"\n[projects."/x"]\ntrust_level = "trusted"\n',
  };
  const read = async (p: string) => { if (p in files) return files[p]!; throw new Error('ENOENT'); };
  const s = { ...DEFAULTS, orcaHome: '/h' };
  test('reads OpenCode and Codex models from the config files and guesses providers from names', async () => {
    const c = await loadCatalog(s, read);
    const find = (agent: string, model: string) => c.models.find((m) => m.agent === agent && m.model === model);
    assert.equal(find('opencode', 'omniroute/nvidia-free')?.provider, 'nvidia');
    assert.equal(find('opencode', 'omniroute/at-developer-light')?.provider, 'zhipu', 'from the model id and the GLM name');
    assert.equal(find('opencode', 'omniroute/mystery')?.provider, 'other');
    assert.equal(find('codex', 'gpt-6-astra')?.provider, 'openai');
    assert.equal(find('codex', 'codex-light')?.provider, 'openai');
    assert.equal(find('claude', 'claude-opus-5-6')?.source, 'built-in');
    assert.ok(c.providers.some((p) => p.id === 'anthropic' && p.name === 'Anthropic'));
    assert.deepEqual(c.notes, []);
  });
  test('a missing file adds a note, keeps the rest, and saved models always appear', async () => {
    const c = await loadCatalog({ ...s, models: [...s.models, { agent: 'opencode', model: 'omniroute/custom-x', provider: 'local', sensitive: 'never' }] }, async () => { throw new Error('ENOENT'); });
    assert.equal(c.notes.length, 2);
    assert.ok(c.models.some((m) => m.model === 'claude-sonnet-5-6'));
    assert.equal(c.models.find((m) => m.model === 'omniroute/custom-x')?.source, 'settings');
  });
  test('the parsers', () => {
    assert.deepEqual(parseOpencode('{"provider":{"p":{"models":{"m":{}}}}}'), [{ id: 'p/m', label: 'm' }]);
    assert.deepEqual(parseCodexToml('model = "a"\n  model = "a"\nmodel_provider = "x"\nreview_model="b"'), ['a', 'b']);
    assert.throws(() => parseOpencode('nope'));
  });
});

describe('fallback reviewer and sensitive data', () => {
  test('sensitive QA of OpenAI + Anthropic work: a never-sensitive model does not block the Sonnet fallback', async () => {
    const { independenceCheck } = await import('../src/policy.ts');
    const s: Settings = { ...DEFAULTS, models: DEFAULTS.models.map((m) => m.model === 'omniroute/nvidia-free' ? { ...m, roles: ['implement', 'review', 'qa'], sensitive: 'never' as const } : m.model === 'omniroute/strata-qwen4' ? { ...m, roles: [] } : m) };
    const impls = [{ agent: 'codex', model: 'codex-smart', provider: 'openai' }, { agent: 'claude', model: 'claude-haiku-5-5', provider: 'anthropic' }];
    const sens = independenceCheck(s, 'qa', 'claude', 'claude-sonnet-5-6', impls as never, 'ALR-1', undefined, 'sensitive');
    assert.equal(sens.ok, true);
    assert.match((sens as { fallback?: string }).fallback ?? '', /fallback reviewer claude-sonnet-5-6 was used/);
    const code = independenceCheck(s, 'qa', 'claude', 'claude-sonnet-5-6', impls as never, 'ALR-1', undefined, 'code');
    assert.equal(code.ok, false, 'code-only work still goes to the independent nvidia-free reviewer');
  });
});
