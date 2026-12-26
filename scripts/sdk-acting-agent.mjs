// The published @paperclipai/plugin-sdk (bundled into dist/worker.js) forwards a fixed set of params for
// ctx.issues.get / createComment / requestWakeup, so an `actingAgentId` option would never reach the host.
// Our Paperclip fork accepts `actingAgentId` on those host methods (background work acting for the agent that
// registered a watch or worker). This rewrites exactly those three methods in the SDK's worker RPC host at build
// time so the option is forwarded. Every rewrite must match once, or the build fails: an SDK upgrade that changes
// this code is noticed instead of silently dropping the option. Drop this once the SDK forwards actingAgentId itself.

export const SDK_RPC_HOST = /[\\/]@paperclipai[\\/]plugin-sdk[\\/]dist[\\/]worker-rpc-host\.js$/;

const ACTING = '...(options?.actingAgentId ? { actingAgentId: options.actingAgentId } : {}),';

const REWRITES = [
  {
    name: 'issues.get',
    from: /async get\(issueId, companyId\) \{\s*return callHost\("issues\.get", \{ issueId, companyId \}\);\s*\}/g,
    to: `async get(issueId, companyId, options) {\n return callHost("issues.get", { issueId, companyId, ${ACTING} });\n }`,
  },
  {
    name: 'issues.requestWakeup',
    from: /(return callHost\("issues\.requestWakeup", \{[^}]*?actorRunId: options\?\.actorRunId,)(\s*\}\);)/g,
    to: `$1\n ${ACTING}$2`,
  },
  {
    name: 'issues.createComment',
    from: /(return callHost\("issues\.createComment", \{[^}]*?actorUserId: options\?\.actorUserId,)(\s*\}\);)/g,
    to: `$1\n ${ACTING}$2`,
  },
];

/** Returns the SDK worker RPC host source with actingAgentId forwarded; throws unless each rewrite matches once. */
export function forwardActingAgent(source) {
  if (source.includes('actingAgentId')) return source; // the SDK already forwards it
  let out = source;
  for (const r of REWRITES) {
    const hits = out.match(r.from)?.length ?? 0;
    if (hits !== 1) throw new Error(`plugin-sdk patch: expected one ${r.name} call in worker-rpc-host.js, found ${hits}. Update scripts/sdk-acting-agent.mjs for this SDK version.`);
    out = out.replace(r.from, r.to);
  }
  return out;
}

/** esbuild plugin applying forwardActingAgent to the SDK's worker RPC host. */
export function actingAgentPlugin() {
  return {
    name: 'sdk-acting-agent',
    setup(build) {
      build.onLoad({ filter: SDK_RPC_HOST }, async (args) => {
        const { readFile } = await import('node:fs/promises');
        return { contents: forwardActingAgent(await readFile(args.path, 'utf8')), loader: 'js' };
      });
    },
  };
}
