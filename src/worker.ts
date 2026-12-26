import { randomUUID } from 'node:crypto';
import { definePlugin, runWorker, type PluginContext } from '@paperclipai/plugin-sdk';
import { DEFAULTS, parseSettings } from './config.ts';
import { cliLister } from './orca.ts';
import { NS } from './namespace.ts';
import { inBackground, withScopeRetry } from './scope-retry.ts';
import { OrcaService, type Deps } from './service.ts';
import { PgStore } from './store.ts';
import manifest from '../manifest.json' with { type: 'json' };

export function depsFor(raw: PluginContext): Deps {
  // Job work runs outside a host invocation; withScopeRetry retries the host's "Missing or unknown invocation scope" refusal there.
  const ctx = withScopeRetry(raw);
  return {
    store: new PgStore({ namespace: raw.db.namespace, query: (s, p) => ctx.db.query(s, p), execute: (s, p) => ctx.db.execute(s, p) }),
    issues: {
      get: async (id, companyId) => {
        const i = await ctx.issues.get(id, companyId);
        return i ? { id: i.id, identifier: i.identifier ?? id, status: i.status, assigneeAgentId: i.assigneeAgentId ?? null } : null;
      },
      comment: async (issueId, body, companyId) => { await ctx.issues.createComment(issueId, body, companyId); },
      wake: async (issueId, companyId, o) => {
        const r = await ctx.issues.requestWakeup(issueId, companyId, { reason: o.reason, contextSource: 'orca-bridge', idempotencyKey: o.idempotencyKey });
        return { queued: r.queued };
      },
    },
    // Settings are saved per company; background work must name the company. A refused read gets the defaults.
    settings: async (companyId) => { try { return parseSettings(await ctx.config.get(companyId)); } catch { return parseSettings({}); } },
    lister: (s) => cliLister(s),
    now: () => Date.now(),
    uuid: () => randomUUID(),
    log: { info: (m, x) => raw.logger.info(m, x), warn: (m, x) => raw.logger.warn(m, x), error: (m, x) => raw.logger.error(m, x) },
  };
}

let service: OrcaService | null = null;

export function register(ctx: PluginContext, svc: OrcaService): void {
  const decl = (name: string) => {
    const t = manifest.tools.find((x) => x.name === name)!;
    return { displayName: t.displayName, description: t.description, parametersSchema: t.parametersSchema as never };
  };
  ctx.tools.register('orca_watch_add', decl('orca_watch_add'), (p, run) => svc.add(p, run));
  ctx.tools.register('orca_watch_list', decl('orca_watch_list'), (p, run) => svc.list(p, run));
  ctx.tools.register('orca_watch_remove', decl('orca_watch_remove'), (p, run) => svc.remove(p, run));
  ctx.jobs.register('poll', () => inBackground(async () => { await svc.poll(); }));
}

const plugin = definePlugin({
  async setup(ctx) {
    if (ctx.db.namespace !== NS) ctx.logger.error('plugin schema differs from the derived namespace; SQL will fail', { host: ctx.db.namespace, derived: NS });
    service = new OrcaService(depsFor(ctx));
    register(ctx, service);
  },
  async onHealth() {
    if (!service) return { status: 'error', message: 'not started' };
    return service.health(service.lastSettings ?? DEFAULTS);
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
