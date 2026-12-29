// CEO capacity tools (0.13.0): orca_capacity_status (read only), orca_lanes_adjust and agent_runs_adjust (bounded, audited, CEO only).
//
// Lanes cannot be written to the saved plugin config from a worker (ctx.config is read only), so a change is kept as an overlay in the
// plugin DB and applied on top of the saved settings (applyOverlay, used by the worker's settings()). The overlay remembers a hash of
// the saved lanes and caps it was made on; once the board saves different lanes or caps, the overlay is ignored and the board wins.
import { createHash } from 'node:crypto';
import { ROLES, ROLE_NAMES, entryKey, rolesOf, type ModelEntry, type Role, type RoleLanes, type Settings } from './config.ts';
import { lanesStatus } from './lanes.ts';
import type { OrcaService, RunCtx, ToolOut } from './service.ts';
import { age } from './service.ts';
import type { CapacityChangeRow, CapacityOverlay } from './store.ts';

export const MODEL_PREFIX = 'omniroute/orca-';
export const MAX_LANES_PER_CALL = 2;
export const MIN_REASON = 10;
export const RUNS_STEP = 2;
export const RUNS_COOLDOWN_MS = 30 * 60_000;
export const SHOWN_CHANGES = 20;
const CAS_TRIES = 4;

/** What agent_runs_adjust needs from the host. The write is undefined while no host capability allows it. */
export interface AgentInfo { id: string; name: string; status: string; /** runtimeConfig.heartbeat.maxConcurrentRuns; null when not set. */ maxConcurrentRuns: number | null }
export interface AgentLoad { inProgress: number; todo: number; oldestTodoAt: number | null }
export interface AgentsPort {
  list(companyId: string): Promise<AgentInfo[]>;
  load(companyId: string, agentId: string): Promise<AgentLoad>;
  /** Sets only runtimeConfig.heartbeat.maxConcurrentRuns. Absent: the host has no capability for it. */
  setMaxConcurrentRuns?(companyId: string, agentId: string, value: number): Promise<void>;
}

// ---- overlay ----------------------------------------------------------------------------------------------------------

/** Hash of what the overlay replaces: the saved lanes and the saved maxConcurrent of each model. */
export function baseHash(base: Settings): string {
  const caps = Object.fromEntries(base.models.map((m) => [entryKey(m), m.maxConcurrent ?? null]).sort(([a], [b]) => String(a).localeCompare(String(b))));
  return createHash('sha256').update(JSON.stringify({ lanes: base.lanes, caps })).digest('hex').slice(0, 16);
}
/** The saved settings with the overlay on top, or the saved settings when there is no overlay or the board has changed lanes or caps since. */
export function applyOverlay(base: Settings, ov: CapacityOverlay | null): Settings {
  if (!ov || !base.lanes || ov.baseHash !== baseHash(base)) return base;
  return { ...base, lanes: ov.lanes, models: base.models.map((m) => (ov.maxConcurrent[entryKey(m)] ? { ...m, maxConcurrent: ov.maxConcurrent[entryKey(m)] } : m)) };
}

const fail = (error: string): ToolOut => ({ error });
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);
const laneCount = (lanes: RoleLanes, role: Role, key: string) => lanes[role].filter((l) => l.model === key).length;
const totalLanes = (lanes: RoleLanes, key: string) => ROLES.reduce((n, r) => n + laneCount(lanes, r, key), 0);
const summaryOf = (lanes: RoleLanes, role: Role) => { const c: Record<string, number> = {}; for (const l of lanes[role]) c[l.model] = (c[l.model] ?? 0) + 1; return Object.entries(c).map(([k, n]) => `${k} x${n}`).join(', ') || 'none'; };

export class CapacityTools {
  private readonly svc: OrcaService;
  private readonly agents: AgentsPort | null;
  constructor(svc: OrcaService, agents: AgentsPort | null) { this.svc = svc; this.agents = agents; }
  private get d() { return this.svc.d; }
  private base(companyId: string): Promise<Settings> { return (this.d.baseSettings ?? this.d.settings)(companyId); }

  /** CEO-only gate: the host sets run.agentId from the run that called the tool; it must be one of the configured capacity agents. */
  private gate(s: Settings, run: RunCtx): ToolOut | null {
    return s.capacity.agentIds.includes(run.agentId) ? null : fail('Only the CEO may change capacity. Ask the CEO (or the board) to make this change.');
  }
  private async need(p: Record<string, unknown>, run: RunCtx): Promise<{ issue: { id: string; identifier: string }; reason: string } | ToolOut> {
    const reason = str(p.reason), ref = str(p.issueId);
    if (reason.length < MIN_REASON) return fail(`reason is required, at least ${MIN_REASON} characters: say why the change is needed.`);
    if (!ref) return fail('issueId is required: the task (ALR-123 or UUID) where the change is recorded.');
    const issue = await this.svc.issue(ref, run.companyId);
    if (!issue) return fail(`Task ${ref} was not found, or it is not visible to you.`);
    return { issue: { id: issue.id, identifier: issue.identifier }, reason };
  }
  private async record(run: RunCtx, tool: string, target: string, issue: { id: string; identifier: string }, oldV: string, newV: string, reason: string, previous: unknown, headline: string): Promise<{ id: string; commented: boolean }> {
    const id = this.d.uuid();
    await this.d.store.insertCapacityChange({ id, companyId: run.companyId, at: this.d.now(), agentId: run.agentId, tool, target, issueId: issue.id, issueIdentifier: issue.identifier, oldValue: oldV, newValue: newV, reason, previous: JSON.stringify(previous), commented: false });
    try {
      await this.d.issues.comment(issue.id, `**Capacity change** (${tool}): ${headline}\n\n${oldV} -> ${newV}\n\nReason: ${reason}`, run.companyId, { actingAgentId: run.agentId });
      await this.d.store.markCapacityCommented(id);
      return { id, commented: true };
    } catch (e) {
      this.d.log.warn('capacity change comment failed', { error: err(e) });
      return { id, commented: false };
    }
  }

  // ---- orca_capacity_status -------------------------------------------------------------------------------------------

  async status(_params: unknown, run: RunCtx): Promise<ToolOut> {
    const s = applyOverlay(await this.base(run.companyId), await this.d.store.getCapacityOverlay(run.companyId));
    const now = this.d.now();
    const out: Record<string, unknown> = { generatedAt: new Date(now).toISOString() };
    // Paperclip agents. The host exposes no heartbeat-run counts to plugins, so running/queued are the agent's tasks in progress / waiting (todo).
    if (this.agents) {
      try {
        const list = (await this.agents.list(run.companyId)).filter((a) => a.status !== 'terminated');
        out.agents = await Promise.all(list.map(async (a) => {
          const l = await this.agents!.load(run.companyId, a.id).catch(() => null);
          return { id: a.id, name: a.name, status: a.status, maxConcurrentRuns: a.maxConcurrentRuns, running: l?.inProgress ?? null, queued: l?.todo ?? null, oldestQueued: l?.oldestTodoAt ? age(now - l.oldestTodoAt) : null };
        }));
      } catch (e) { out.agents = `unavailable: ${err(e)}`; }
    } else out.agents = 'unavailable: agent reads are not enabled for this plugin';
    // Orca roles and Codex use.
    try {
      const ls = await lanesStatus(this.svc, run.companyId);
      out.roles = ROLES.map((role) => {
        const rc = ls.roles.find((r) => r.role === role);
        const lanes: Record<string, number> = {};
        for (const l of s.lanes?.[role] ?? []) lanes[l.model] = (lanes[l.model] ?? 0) + 1;
        return { role, lanesPerModel: lanes, activeWorkers: rc?.active ?? null, openWorkers: rc?.open ?? 0, waitlisted: rc?.waiting ?? 0, oldestWait: rc?.oldestWaitAt ? age(now - rc.oldestWaitAt) : null };
      });
      if (!s.lanes) out.lanesNote = 'Role lanes are not set in the Orca settings; model maxConcurrent caps apply and orca_lanes_adjust cannot be used.';
      const f = ls.limits.file;
      if (f.state === 'ok') {
        const w = f.omniroute?.keys.flatMap((k) => k.quotas).find((q) => q.provider === 'codex')?.windows.find((x) => x.name === 'weekly');
        out.codex = { weeklyUsedPercent: w?.usedPercent ?? f.codex?.estPercent ?? null, resetsAt: w?.resetAt ? new Date(w.resetAt).toISOString() : null, source: w ? 'omniroute quota' : 'estimate', readingAge: age(f.ageMs) };
      } else out.codex = { state: f.state };
    } catch (e) { out.roles = `unavailable: ${err(e)}`; }
    const caps = s.capacity;
    out.bounds = { laneCapsPerModel: caps.laneCaps, maxConcurrentCap: caps.maxConcurrentCap, runsCap: { Developer: caps.developerRunsCap, others: caps.otherRunsCap } };
    return { content: JSON.stringify(out), data: out };
  }

  // ---- orca_lanes_adjust ------------------------------------------------------------------------------------------------

  async lanesAdjust(params: unknown, run: RunCtx): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    const first = await this.base(run.companyId);
    const refused = this.gate(first, run);
    if (refused) return refused;
    const role = str(p.role) as Role, action = str(p.action), modelRef = str(p.model);
    const count = p.count === undefined ? 1 : p.count;
    const wantMax = p.maxConcurrent === undefined ? null : p.maxConcurrent;
    if (!(ROLES as readonly string[]).includes(role)) return fail(`role must be one of ${ROLES.join(', ')}.`);
    if (action !== 'add' && action !== 'remove') return fail('action must be "add" or "remove".');
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return fail('count must be a whole number from 1.');
    if (count > MAX_LANES_PER_CALL) return fail(`One call may change at most ${MAX_LANES_PER_CALL} lanes; count ${count} is too many. Make a second call later if you still need more.`);
    if (wantMax !== null && (typeof wantMax !== 'number' || !Number.isInteger(wantMax) || wantMax < 1)) return fail('maxConcurrent must be a whole number from 1.');
    if (!modelRef) return fail('model is required (an omniroute/orca-* model already in the Orca model list).');
    const need = await this.need(p, run);
    if (!('issue' in need)) return need;

    for (let attempt = 0; attempt < CAS_TRIES; attempt++) {
      const base = await this.base(run.companyId);     // re-read before every write
      const ov = await this.d.store.getCapacityOverlay(run.companyId);
      const s = applyOverlay(base, ov);
      if (!base.lanes || !s.lanes) return fail('Role lanes are not set in the Orca settings, so there is nothing to adjust. The board must set lanes first.');
      const entry = s.models.find((m) => entryKey(m) === modelRef || m.model === modelRef);
      if (!entry) return fail(`${modelRef} is not in the Orca model list. This tool never adds models.`);
      if (!entry.model.startsWith(MODEL_PREFIX)) return fail(`${entry.model} is not an ${MODEL_PREFIX}* model. This tool only changes lanes of ${MODEL_PREFIX}* models.`);
      const key = entryKey(entry);
      if (!rolesOf(s, entry).includes(role)) return fail(`${entry.model} does not have the ${role} role in the Orca settings; this tool does not change roles.`);
      const caps = s.capacity;
      const before = laneCount(s.lanes, role, key);
      const lanes: RoleLanes = JSON.parse(JSON.stringify(s.lanes));
      if (action === 'add') {
        const cap = caps.laneCaps[role];
        if (before + count > cap) return fail(`${ROLE_NAMES[role]} may have at most ${cap} lanes of one model; ${entry.model} has ${before}, so ${count} more is over the limit.`);
        for (let i = 0; i < count; i++) lanes[role].push({ model: key });
      } else {
        if (before < count) return fail(`${entry.model} has only ${before} ${role} lane(s); cannot remove ${count}.`);
        if (lanes[role].length - count < 1) return fail(`${ROLE_NAMES[role]} must keep at least 1 lane; it has ${lanes[role].length}.`);
        for (let i = 0; i < count; i++) { const at = lanes[role].map((l) => l.model).lastIndexOf(key); lanes[role].splice(at, 1); }
      }
      // maxConcurrent: raise only, up to the model's lanes across all roles and the configured cap.
      const maxConcurrent = { ...(ov && ov.baseHash === baseHash(base) ? ov.maxConcurrent : {}) };
      let capNote = '';
      if (wantMax !== null) {
        const limit = Math.min(totalLanes(lanes, key), caps.maxConcurrentCap);
        if (entry.maxConcurrent === undefined) return fail(`${entry.model} has no maxConcurrent cap, so there is nothing to raise.`);
        if (wantMax <= entry.maxConcurrent) return fail(`maxConcurrent can only be raised; ${entry.model} is at ${entry.maxConcurrent}.`);
        if (wantMax > limit) return fail(`maxConcurrent for ${entry.model} may be raised to at most ${limit} (its lanes across all roles: ${totalLanes(lanes, key)}; the cap is ${caps.maxConcurrentCap}).`);
        maxConcurrent[key] = wantMax;
        capNote = `; maxConcurrent ${entry.maxConcurrent} -> ${wantMax}`;
      }
      const oldV = `${role} ${entry.model} x${before}${wantMax !== null ? `, maxConcurrent ${entry.maxConcurrent}` : ''}`;
      const newV = `${role} ${entry.model} x${laneCount(lanes, role, key)}${wantMax !== null ? `, maxConcurrent ${wantMax}` : ''}`;
      const previous = { lanes: s.lanes, maxConcurrent: Object.fromEntries(s.models.filter((m) => m.maxConcurrent).map((m) => [entryKey(m), m.maxConcurrent])), overlayVersion: ov?.version ?? 0 };
      const won = await this.d.store.putCapacityOverlay(run.companyId, ov?.version ?? 0, { baseHash: baseHash(base), lanes, maxConcurrent }, this.d.now());
      if (!won) continue;      // another change landed first: re-read and re-check the bounds
      const rec = await this.record(run, 'orca_lanes_adjust', `${role}:${key}`, need.issue, oldV, newV, need.reason, previous,
        `${action === 'add' ? 'added' : 'removed'} ${count} ${role} lane(s) for ${entry.model}${capNote}`);
      const out = { changed: true, role, model: key, action, count, lanesBefore: before, lanesAfter: laneCount(lanes, role, key), roleLanes: summaryOf(lanes, role), auditId: rec.id, commented: rec.commented };
      return { content: `Done: ${action === 'add' ? 'added' : 'removed'} ${count} ${role} lane(s) for ${entry.model} (${before} -> ${out.lanesAfter}); ${ROLE_NAMES[role]} lanes now: ${out.roleLanes}.${rec.commented ? '' : ` Warning: the comment on ${need.issue.identifier} could not be posted; the change is recorded in the audit.`}`, data: out };
    }
    return fail('Another capacity change landed at the same time; nothing was changed. Try again.');
  }

  // ---- agent_runs_adjust ------------------------------------------------------------------------------------------------

  async agentRunsAdjust(params: unknown, run: RunCtx): Promise<ToolOut> {
    const p = (params ?? {}) as Record<string, unknown>;
    const s = await this.base(run.companyId);
    const refused = this.gate(s, run);
    if (refused) return refused;
    const agentRef = str(p.agent), value = p.maxConcurrentRuns;
    if (!agentRef) return fail('agent is required (agent id or exact name).');
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return fail('maxConcurrentRuns must be a whole number from 1.');
    const need = await this.need(p, run);
    if (!('issue' in need)) return need;
    if (!this.agents) return fail('Agent reads are not enabled for this plugin.');
    const list = await this.agents.list(run.companyId);
    const agent = list.find((a) => a.id === agentRef) ?? list.find((a) => a.name.toLowerCase() === agentRef.toLowerCase());
    if (!agent) return fail(`Agent ${agentRef} was not found in this company.`);
    const cap = agent.name.toLowerCase() === 'developer' ? s.capacity.developerRunsCap : s.capacity.otherRunsCap;
    if (value > cap) return fail(`${agent.name} may run at most ${cap} runs at once; ${value} is over the limit.`);
    const current = agent.maxConcurrentRuns;
    if (current !== null) {
      if (value === current) return fail(`${agent.name} is already at ${current}.`);
      if (Math.abs(value - current) > RUNS_STEP) return fail(`One call may change maxConcurrentRuns by at most ${RUNS_STEP}; ${agent.name} is at ${current}, so ${current - RUNS_STEP < 1 ? 1 : current - RUNS_STEP} to ${current + RUNS_STEP} is allowed.`);
    }
    const last = await this.d.store.lastCapacityChange(run.companyId, 'agent_runs_adjust', agent.id);
    if (last && this.d.now() - last.at < RUNS_COOLDOWN_MS) return fail(`${agent.name}'s run limit was changed ${age(this.d.now() - last.at)} ago; wait until 30 minutes have passed.`);
    if (!this.agents.setMaxConcurrentRuns) return fail('This host gives plugins no way to change an agent\'s run limit, so nothing was changed. The board can change it in the agent settings.');
    await this.agents.setMaxConcurrentRuns(run.companyId, agent.id, value);
    const rec = await this.record(run, 'agent_runs_adjust', agent.id, need.issue, `${agent.name} maxConcurrentRuns ${current ?? 'default'}`, `${agent.name} maxConcurrentRuns ${value}`, need.reason, { agentId: agent.id, maxConcurrentRuns: current }, `${agent.name} max concurrent runs ${current ?? 'default'} -> ${value}`);
    return { content: `Done: ${agent.name} may now run ${value} at once (was ${current ?? 'default'}).${rec.commented ? '' : ` Warning: the comment on ${need.issue.identifier} could not be posted.`}`, data: { changed: true, agentId: agent.id, from: current, to: value, auditId: rec.id, commented: rec.commented } };
  }

  /** The last changes for the Orca bridge page. */
  async recentChanges(companyId: string): Promise<CapacityChangeRow[]> { return this.d.store.listCapacityChanges(companyId, SHOWN_CHANGES); }
}
