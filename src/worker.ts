import { randomUUID } from 'node:crypto';
import { loopsView } from './loops.ts';
import { definePlugin, runWorker, type PluginContext } from '@paperclipai/plugin-sdk';
import { applyOverlay, type AgentsPort } from './capacity-tools.ts';
import { DEFAULTS, parseSettings, validateSettings } from './config.ts';
import { loadCatalog } from './catalog.ts';
import { makeCli } from './cli.ts';
import { makeGit } from './git.ts';
import { lanesStatus } from './lanes.ts';
import { AVAILABILITY_ROUTE_KEY, issueAvailable, issueOrca } from './issue-view.ts';
import { isRange, lanesHistory } from './history.ts';
import { NS } from './namespace.ts';
import { withActingAgent } from './acting.ts';
import { inBackground, withScopeRetry } from './scope-retry.ts';
import { OrcaService, type ActingAgent, type Deps } from './service.ts';
import { PgStore } from './store.ts';
import { REPORT_ROUTE_KEY, WORKERS_ROUTE_KEY, usageReport, usageWorkers } from './usage/api.ts';
import { PgUsageStore, type UsageStore } from './usage/store.ts';
import { usageView } from './usage/view.ts';
import manifest from '../manifest.json' with { type: 'json' };

/**
 * ctx.issues as our Paperclip fork serves it: get, createComment and requestWakeup take an optional actingAgentId.
 * The published SDK types lack it; scripts/sdk-acting-agent.mjs makes the bundled SDK forward it at runtime.
 */
interface ActingIssues {
  get(issueId: string, companyId: string, options?: ActingAgent): ReturnType<PluginContext['issues']['get']>;
  createComment(issueId: string, body: string, companyId: string, options?: ActingAgent): ReturnType<PluginContext['issues']['createComment']>;
  requestWakeup(issueId: string, companyId: string, options?: Parameters<PluginContext['issues']['requestWakeup']>[2] & ActingAgent): ReturnType<PluginContext['issues']['requestWakeup']>;
  listComments: PluginContext['issues']['listComments'];
}

export function depsFor(raw: PluginContext): Deps {
  // Job work runs outside a host invocation; withScopeRetry retries the host's "Missing or unknown invocation scope" refusal there.
  const ctx = withScopeRetry(raw);
  const issues = ctx.issues as unknown as ActingIssues;
  const store = new PgStore({ namespace: raw.db.namespace, query: (s, p) => ctx.db.query(s, p), execute: (s, p) => ctx.db.execute(s, p) });
  const base = async (companyId?: string) => { try { return parseSettings(await ctx.config.get(companyId)); } catch { return parseSettings({}); } };
  const agents: AgentsPort = {
    list: async (companyId) => (await ctx.agents.list({ companyId, limit: 200 })).map((a) => {
      const n = (a.runtimeConfig as Record<string, any> | undefined)?.heartbeat?.maxConcurrentRuns;
      return { id: a.id, name: a.name, status: a.status, maxConcurrentRuns: typeof n === 'number' ? n : null };
    }),
    load: async (companyId, agentId) => {
      const [prog, todo] = await Promise.all([ctx.issues.list({ companyId, assigneeAgentId: agentId, status: 'in_progress', limit: 100 }), ctx.issues.list({ companyId, assigneeAgentId: agentId, status: 'todo', limit: 100 })]);
      const oldest = todo.map((i) => new Date(i.updatedAt ?? i.createdAt).getTime()).filter(Number.isFinite).sort((a, b) => a - b)[0] ?? null;
      return { inProgress: prog.length, todo: todo.length, oldestTodoAt: oldest };
    },
    // No setMaxConcurrentRuns: the host offers plugins no capability that updates an agent's runtime config (see CHANGELOG 0.13.0).
  };
  return {
    store,
    agents,
    issues: {
      get: async (id, companyId, o) => {
        const i = await withActingAgent(o, (acting) => issues.get(id, companyId, acting));
        return i ? { id: i.id, identifier: i.identifier ?? id, status: i.status, assigneeAgentId: i.assigneeAgentId ?? null, parentId: i.parentId ?? null, title: i.title ?? null, projectId: i.projectId ?? null,
          completedAt: i.completedAt ? new Date(i.completedAt).getTime() : null,
          updatedAt: i.updatedAt ? new Date(i.updatedAt).getTime() : null, priority: (i as { priority?: string | null }).priority ?? null } : null;
      },
      comment: async (issueId, body, companyId, o) => {
        await withActingAgent(o, (acting) => issues.createComment(issueId, body, companyId, acting));
      },
      comments: async (issueId, companyId) => (await issues.listComments(issueId, companyId)).map((c) => ({ authorAgentId: c.authorAgentId ?? null, createdAt: new Date(c.createdAt).getTime() })),
      wake: async (issueId, companyId, o) => {
        const r = await withActingAgent(o, (acting) => issues.requestWakeup(issueId, companyId, { reason: o.reason, contextSource: 'orca-bridge', idempotencyKey: o.idempotencyKey, ...acting }));
        return { queued: r.queued };
      },
    },
    // Settings are saved per company; background work must name the company. A refused read gets the defaults.
    // Saved settings, with the lanes and caps the CEO tools set on top (ignored once the board saves different lanes or caps).
    settings: async (companyId) => {
      const b = await base(companyId);
      if (!companyId) return b;
      try { return applyOverlay(b, await store.getCapacityOverlay(companyId)); } catch { return b; }
    },
    baseSettings: base,
    cli: (s) => makeCli(s),
    git: () => makeGit(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    uuid: () => randomUUID(),
    log: { info: (m, x) => raw.logger.info(m, x), warn: (m, x) => raw.logger.warn(m, x), error: (m, x) => raw.logger.error(m, x) },
  };
}

let service: OrcaService | null = null;
let usage: UsageStore | null = null;

export function usageStoreFor(raw: PluginContext): UsageStore {
  const ctx = withScopeRetry(raw);
  return new PgUsageStore({ namespace: raw.db.namespace, query: (s, p) => ctx.db.query(s, p), execute: (s, p) => ctx.db.execute(s, p) });
}

export function register(ctx: PluginContext, svc: OrcaService, store: UsageStore = usageStoreFor(ctx)): void {
  const decl = (name: string) => {
    const t = manifest.tools.find((x) => x.name === name)!;
    return { displayName: t.displayName, description: t.description, parametersSchema: t.parametersSchema as never };
  };
  ctx.tools.register('orca_watch_add', decl('orca_watch_add'), (p, run) => svc.add(p, run));
  ctx.tools.register('orca_watch_list', decl('orca_watch_list'), (p, run) => svc.list(p, run));
  ctx.tools.register('orca_watch_remove', decl('orca_watch_remove'), (p, run) => svc.remove(p, run));
  const ops = svc.ops;
  ctx.tools.register('orca_worktree_create', decl('orca_worktree_create'), (p, run) => ops.worktreeCreate(p, run));
  ctx.tools.register('orca_worker_launch', decl('orca_worker_launch'), (p, run) => ops.launch(p, run));
  ctx.tools.register('orca_worker_read', decl('orca_worker_read'), (p, run) => ops.read(p, run));
  ctx.tools.register('orca_worker_send', decl('orca_worker_send'), (p, run) => ops.send(p, run));
  ctx.tools.register('orca_worker_close', decl('orca_worker_close'), (p, run) => ops.close(p, run));
  ctx.tools.register('orca_workers_list', decl('orca_workers_list'), (p, run) => ops.workersList(p, run));
  ctx.tools.register('orca_lanes', decl('orca_lanes'), (p, run) => ops.lanes(p, run));
  ctx.tools.register('orca_review_lookup', decl('orca_review_lookup'), (p, run) => svc.reviewLookup(p, run));
  ctx.tools.register('orca_worktree_remove', decl('orca_worktree_remove'), (p, run) => ops.worktreeRemove(p, run));
  // CEO capacity tools (0.13.0). agent_runs_adjust is implemented in capacity-tools.ts but not registered: the host has no capability to write it.
  ctx.tools.register('orca_capacity_status', decl('orca_capacity_status'), (p, run) => svc.capacity.status(p, run));
  ctx.tools.register('orca_lanes_adjust', decl('orca_lanes_adjust'), (p, run) => svc.capacity.lanesAdjust(p, run));
  // The Orca bridge page's "Capacity changes" section: the last 20 changes.
  ctx.data.register('capacity-changes', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    return { changes: await svc.capacity.recentChanges(p.companyId) };
  });
  // The settings page's dropdowns. The company id is required: background-style calls must name one.
  ctx.data.register('catalog', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    return loadCatalog(await svc.d.settings(p.companyId));
  });
  // Dry run of the untracked-session sweep: what would be closed now, and why the others are kept. Closes nothing.
  ctx.data.register('cleanup-preview', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    const s = await svc.d.settings(p.companyId);
    return svc.ops.sweepUntracked(await svc.d.cli(s).list(), s, { dry: true });
  });
  // The lanes page: active workers per role and per model lane. One Orca CLI list per call; reads only.
  ctx.data.register('lanes-status', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    return lanesStatus(svc, p.companyId);
  });
  // Historic lane use for the lanes page, from the worker table. Reads only; no Orca CLI call.
  ctx.data.register('lanes-history', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    return lanesHistory(svc, p.companyId, isRange(p.range) ? p.range : '24h');
  });
  // The task page's Orca tab. Needs the task id the host passes as entityId; reads only.
  ctx.data.register('issue-orca', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    if (typeof p.issueId !== 'string' || !p.issueId) throw new Error('issueId is required');
    return issueOrca(svc, p.companyId, p.issueId, store);
  });
  // Usage and cost per lane, model and role, as Usage Pricing reported it. Reads only.
  ctx.data.register('usage', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    return usageView(svc, store, p.companyId);
  });
  // The Orca bridge page's "Check loops" section (0.19.1). Reads only; no Orca CLI call.
  ctx.data.register('loops', async (p) => {
    if (typeof p.companyId !== 'string' || !p.companyId) throw new Error('companyId is required');
    return loopsView(svc, p.companyId);
  });
  ctx.jobs.register('poll', () => inBackground(async () => { await svc.poll(); }));
}

const plugin = definePlugin({
  async setup(ctx) {
    if (ctx.db.namespace !== NS) ctx.logger.error('plugin schema differs from the derived namespace; SQL will fail', { host: ctx.db.namespace, derived: NS });
    service = new OrcaService(depsFor(ctx));
    usage = usageStoreFor(ctx);
    register(ctx, service, usage);
  },
  // Scoped API routes declared in the manifest. The host has already checked the board user and the task's company.
  async onApiRequest(input) {
    if (input.routeKey === AVAILABILITY_ROUTE_KEY && input.method === 'GET') {
      if (!service) return { status: 503, body: { error: 'not started' } };
      return { status: 200, body: await issueAvailable(service, input.companyId, input.params.entityId ?? '') };
    }
    if (input.routeKey === WORKERS_ROUTE_KEY && input.method === 'GET') {
      if (!service) return { status: 503, body: { error: 'not started' } };
      return { status: 200, body: await usageWorkers(service, input.companyId, input.query.since) };
    }
    if (input.routeKey === REPORT_ROUTE_KEY && input.method === 'POST') {
      if (!service || !usage) return { status: 503, body: { error: 'not started' } };
      return usageReport(usage, input.companyId, input.body, service.d.now());
    }
    return { status: 404, body: { error: 'unknown route' } };
  },
  async onValidateConfig(config) {
    const errors = validateSettings(parseSettings(config));
    return errors.length ? { ok: false, errors } : { ok: true };
  },
  async onHealth() {
    if (!service) return { status: 'error', message: 'not started' };
    return service.health(service.lastSettings ?? DEFAULTS);
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
