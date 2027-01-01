// Capacity rules shared by the launch path, the lanes page and the orca_lanes tool: what counts as running, which role a
// worker does, lane caps (maxConcurrent, or role lanes when set) and the daily launch limits per provider and role. Pure.
import { ROLES, ROLE_NAMES, dailyLimitOf, entriesFor, entryKey, guessProvider, providerOf, type ModelEntry, type Role, type Settings } from './config.ts';
import type { OrcaAgent } from './orca.ts';
import type { WorkerRow } from './store.ts';
import { isFailedReason } from './result.ts';

/** An unreported launched worker counts as running for this long after its launch. */
export const STARTING_GRACE_MS = 10 * 60_000;
export const DAY_MS = 86_400_000;
export const RESET_TEXT = 'resets 00:00 UTC';

/**
 * Whether a worker counts as running now: lane caps, role lanes and the lanes page all use this.
 * Running = its Orca session is `working`, or it has no session yet and was launched within STARTING_GRACE_MS.
 */
export function isRunning(w: Pick<WorkerRow, 'sessionId' | 'launchedAt'>, agents: OrcaAgent[], now: number): boolean {
  const a = w.sessionId ? agents.find((x) => x.orcaSessionId === w.sessionId) : undefined;
  if (a) return a.state === 'working';
  if (w.sessionId) return false;
  return now - w.launchedAt < STARTING_GRACE_MS;
}

/** The role a worker does. Workers without a purpose (launched before 0.3.0) implement if the plugin launched them; watched ones have none. */
export function workerRole(w: Pick<WorkerRow, 'purpose' | 'source'>): Role | null {
  if (w.purpose === null) return w.source === 'launched' ? 'implement' : null;
  return (ROLES as readonly string[]).includes(w.purpose) ? w.purpose as Role : null;
}
export const isImpl = (w: Pick<WorkerRow, 'purpose' | 'source'>): boolean => workerRole(w) === 'implement';
/** Workers that count against a model's lane cap: the ones the plugin launched under that model entry (ruleKey). */
export const inLane = (w: Pick<WorkerRow, 'source' | 'rule'>, laneKey: string): boolean => w.source === 'launched' && w.rule === laneKey;

/** Lower-case role word for sentences: "daily review limit", "no free development lane". */
export const roleWord = (r: Role): string => (r === 'qa' ? 'QA' : ROLE_NAMES[r].toLowerCase());

// ---- daily limits -------------------------------------------------------------------------------------------------

export const utcDayStart = (now: number): number => Math.floor(now / DAY_MS) * DAY_MS;

/** The provider a worker counts under: recorded at launch since 0.3.0, else from the settings or the model name. */
export function workerProvider(s: Settings, w: Pick<WorkerRow, 'provider' | 'agentKind' | 'model'>): string | null {
  if (w.provider) return w.provider;
  if (!w.agentKind || !w.model) return null;
  return entriesFor(s, w.agentKind, w.model)[0]?.provider ?? guessProvider(w.agentKind, w.model);
}
/**
 * A launch counts against today's limit when the plugin launched it since 00:00 UTC, the launch did not fail, and the worker
 * did not finish without a result (provider_error, no_result: not a completed review, QA or development run).
 */
export const countsToday = (w: Pick<WorkerRow, 'source' | 'launchedAt' | 'closeReason'>, dayStart: number): boolean =>
  w.source === 'launched' && w.launchedAt >= dayStart && w.closeReason !== 'launch_failed' && !isFailedReason(w.closeReason);
export const dayKey = (provider: string, role: Role): string => `${provider}:${role}`;

/** Launches today per provider and role (key dayKey). */
export function launchesToday(s: Settings, rows: WorkerRow[], now: number): Map<string, number> {
  const start = utcDayStart(now);
  const out = new Map<string, number>();
  for (const w of rows) {
    if (!countsToday(w, start)) continue;
    const role = workerRole(w), provider = workerProvider(s, w);
    if (!role || !provider) continue;
    const k = dayKey(provider, role);
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}
export interface DailyUse { provider: string; role: Role; used: number; /** 0 = no limit. */ limit: number }
export const dailyUse = (s: Settings, counts: Map<string, number>, provider: string, role: Role): DailyUse =>
  ({ provider, role, used: counts.get(dayKey(provider, role)) ?? 0, limit: dailyLimitOf(s, provider, role) });
export const dailyFull = (u: DailyUse): boolean => u.limit > 0 && u.used >= u.limit;
export const dailyText = (s: Settings, u: DailyUse): string =>
  `${providerOf(s, u.provider)?.name ?? u.provider} has used its daily ${roleWord(u.role)} limit (${u.used} of ${u.limit} today, ${RESET_TEXT})`;

// ---- role lanes ---------------------------------------------------------------------------------------------------

export interface LaneSlot { role: Role; /** Lane number within the role, from 1. */ n: number; /** `agent:model`. */ model: string; backup: boolean; worker: WorkerRow | null; /** Reserved for these task identifiers. */ only?: string[] }
export interface RoleOccupancy { slots: LaneSlot[]; /** Running workers of the role with no lane (lanes removed or changed since they started). */ overflow: WorkerRow[] }
export type Occupancy = Record<Role, RoleOccupancy>;

/**
 * Places the running launched workers on the role lanes. A worker keeps the lane it was launched in while that lane still has
 * its model; the others take the lowest free lane of their model, oldest first. Null when lanes are not set.
 */
export function occupancy(s: Settings, open: WorkerRow[], agents: OrcaAgent[], now: number): Occupancy | null {
  if (!s.lanes) return null;
  const out = {} as Occupancy;
  for (const role of ROLES) {
    const slots: LaneSlot[] = s.lanes[role].map((l, i) => ({ role, n: i + 1, model: l.model, backup: !!l.backup, worker: null, ...(l.only?.length ? { only: l.only } : {}) }));
    const running = open.filter((w) => w.source === 'launched' && w.rule && workerRole(w) === role && isRunning(w, agents, now)).sort((a, b) => a.launchedAt - b.launchedAt);
    const rest: WorkerRow[] = [];
    for (const w of running) {
      const own = w.lane ? slots[w.lane - 1] : undefined;
      if (own && own.model === w.rule && !own.worker) own.worker = w; else rest.push(w);
    }
    const overflow: WorkerRow[] = [];
    for (const w of rest) {
      const free = slots.find((x) => x.model === w.rule && !x.worker);
      if (free) free.worker = w; else overflow.push(w);
    }
    out[role] = { slots, overflow };
  }
  return out;
}
/** The lowest free lane of the role with this model, or null. */
export const freeLane = (occ: Occupancy, role: Role, key: string): number | null => occ[role].slots.find((x) => x.model === key && !x.worker)?.n ?? null;

// ---- room: who can take a worker of a role right now ----------------------------------------------------------------

export interface Room {
  /** Why this model cannot take a worker of the role now (no free lane, lane full, daily limit used); null when it can. */
  unavailable(m: ModelEntry): string | null;
  /** The given models that have room, as text: their free lanes in lane order (lanes set), or the models in the given order. Empty when none. */
  render(allowed: ModelEntry[]): string;
}

/** Room for one role, from the open workers, Orca's agent list and today's launch counts. */
export function makeRoom(s: Settings, role: Role, open: WorkerRow[], agents: OrcaAgent[], now: number, counts: Map<string, number>, occ: Occupancy | null = occupancy(s, open, agents, now)): Room {
  const word = roleWord(role);
  const daily = (m: ModelEntry): string | null => { const u = dailyUse(s, counts, m.provider, role); return dailyFull(u) ? dailyText(s, u) : null; };
  const lane = (m: ModelEntry): string | null => {
    const key = entryKey(m);
    if (occ) {
      const mine = occ[role].slots.filter((x) => x.model === key);
      if (!occ[role].slots.length) return `no ${word} lanes are set in the Orca settings`;
      if (!mine.length) return `${m.model} has no ${word} lane in the Orca settings`;
      if (mine.every((x) => x.worker)) return `its ${word} lane${mine.length > 1 ? 's' : ''} (${mine.map((x) => x.n).join(', ')}) ${mine.length > 1 ? 'are' : 'is'} busy`;
      return null;
    }
    if (!m.maxConcurrent) return null;
    const running = open.filter((w) => inLane(w, key) && isRunning(w, agents, now)).length;
    return running >= m.maxConcurrent ? `its lane is full (${running} of ${m.maxConcurrent} running)` : null;
  };
  const name = (m: ModelEntry) => providerOf(s, m.provider)?.name ?? m.provider;
  return {
    unavailable: (m) => daily(m) ?? lane(m),
    render: (allowed) => {
      const keys = new Map(allowed.map((m) => [entryKey(m), m]));
      if (occ) {
        // Backup lanes only count when no main lane's model is allowed (busy or not).
        const ok = (x: LaneSlot) => keys.has(x.model) && !daily(keys.get(x.model)!);
        const mainAllowed = occ[role].slots.some((x) => !x.backup && ok(x));
        return occ[role].slots.filter((x) => !x.worker && ok(x) && (!x.backup || !mainAllowed))
          .map((x) => { const m = keys.get(x.model)!; return `lane ${x.n} ${m.model} (${m.agent}, ${name(m)})${x.backup ? ' (backup)' : ''}`; }).join(', ');
      }
      return allowed.filter((m) => !daily(m) && !lane(m)).map((m) => `${m.model} (${m.agent})`).join(', ');
    },
  };
}

/** The lanes one task may use: reserved lanes of other tasks are left out (their numbers stay as they are). */
export function forTask(occ: Occupancy | null, task: string | null | undefined): Occupancy | null {
  if (!occ) return occ;
  const id = (task ?? '').toUpperCase();
  const out = {} as Occupancy;
  for (const role of Object.keys(occ) as Role[]) out[role] = { ...occ[role], slots: occ[role].slots.filter((x) => !x.only?.length || x.only.includes(id)) };
  return out;
}
