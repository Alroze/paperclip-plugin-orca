// Automatic lane picking (0.7.0) and the per-lane verdicts behind it. Pure.
// Auto considers the lanes of the purpose (or models[] in order when lanes are not set); since 0.16.0 it takes the free lane
// with the fewest launches of that role today (then least recently used, then lane order), among those
// whose model passes every check an explicit launch makes: role, data rule, independence/review rules, daily limit, backup rule.
import { entriesFor, entryKey, providerOf, rolesOf, type ModelEntry, type Role, type Settings } from './config.ts';
import { countsToday, dailyFull, dailyText, dailyUse, inLane, isRunning, roleWord, utcDayStart, workerRole, type Occupancy } from './capacity.ts';
import { allowedFor, type Judged } from './policy.ts';
import type { OrcaAgent } from './orca.ts';
import type { WorkerRow } from './store.ts';

export interface PickCtx {
  s: Settings; role: Role; data: string; judged: Judged;
  occ: Occupancy | null; open: WorkerRow[]; agents: OrcaAgent[]; now: number; counts: Map<string, number>;
  /** Provider ids the caller reports as usage-limited right now (e.g. a Claude usage limit): treated as not allowed. */
  limited?: string[];
  /** Workers launched today (0.16.0): auto spreads work evenly over the free lanes that fit. Absent: first fitting lane in order. */
  today?: WorkerRow[];
}
export interface Verdict {
  /** Lane number (lanes set) or null (models[] order). */
  lane: number | null; key: string; model: string; agent: string; providerName: string; backup: boolean;
  busy: string | null;
  /** Free and allowed: auto may pick it. */
  fits: boolean;
  /** Why not, when it does not fit. */
  why: string | null;
  /** Allowed for the work (role, data, independence, daily limit), busy or not. */
  allowed: boolean;
}
/**
 * waits: the refusal is for lack of room (a lane or model allowed for the work is busy, or a daily limit is used up), so a lane
 * freeing or the daily reset can fix it. False for policy refusals (no lanes or role set, nothing allowed by the data or review rules).
 */
export type Pick = { ok: true; entry: ModelEntry; lane: number | null } | { ok: false; error: string; waits: boolean };

/** Why this model may not take the work regardless of room: listed, wildcard, role, data rule, independence, daily limit. Null = allowed. */
function ruleWhy(c: PickCtx, key: string, allowed: Set<string>, explicit = false): string | null {
  const e = c.s.models.find((m) => entryKey(m) === key);
  if (!e) return 'not a listed model';
  if (!explicit && e.model.endsWith('*')) return 'wildcard entry; give the model explicitly';
  if (!rolesOf(c.s, e).includes(c.role)) return `no ${roleWord(c.role)} role`;
  if (c.limited?.includes(e.provider)) return 'its provider is usage-limited now (reported by the caller)';
  if (c.data === 'sensitive' && entriesFor(c.s, e.agent, e.model).some((x) => x.sensitive === 'never')) return 'refuses sensitive data';
  if (!allowed.has(key)) {
    return c.judged.kind === 'unknown'
      ? 'only the fallback reviewer may judge work by an unknown model'
      : 'may not judge this work (shares the model or provider of the work, or not in the review rules)';
  }
  const u = dailyUse(c.s, c.counts, e.provider, c.role);
  if (dailyFull(u)) return dailyText(c.s, u);
  return null;
}

const allowedSet = (c: PickCtx): Set<string> => new Set(allowedFor(c.s, c.role, c.data, c.judged).map(entryKey));

/** True when a main (non-backup) lane of the role has a model allowed for the work; then backup lanes stay shut. */
export function mainLaneAllowed(c: PickCtx, allowed: Set<string> = allowedSet(c)): boolean {
  return !!c.occ && c.occ[c.role].slots.some((x) => !x.backup && ruleWhy(c, x.model, allowed) === null);
}

/** Every lane of the role (lanes set) or every model with the role (lanes not set), in order, with whether auto could take it. */
export function verdicts(c: PickCtx): Verdict[] {
  const allowed = allowedSet(c);
  const byKey = new Map(c.s.models.map((m) => [entryKey(m), m]));
  const pn = (m?: ModelEntry) => (m ? providerOf(c.s, m.provider)?.name ?? m.provider : '?');
  if (c.occ) {
    const main = mainLaneAllowed(c, allowed);
    return c.occ[c.role].slots.map((x) => {
      const m = byKey.get(x.model);
      const rule = ruleWhy(c, x.model, allowed);
      const busy = x.worker ? `busy (${x.worker.issueIdentifier})` : null;
      const why = rule ?? (x.backup && main ? "backup lane; a main lane's model may take this work" : null) ?? busy;
      return { lane: x.n, key: x.model, model: m?.model ?? x.model, agent: m?.agent ?? x.model.split(':')[0]!, providerName: pn(m), backup: x.backup,
        busy, fits: why === null, why, allowed: rule === null && !(x.backup && main) };
    });
  }
  return c.s.models.filter((m) => rolesOf(c.s, m).includes(c.role)).map((m) => {
    const key = entryKey(m);
    const rule = ruleWhy(c, key, allowed);
    let busy: string | null = null;
    if (m.maxConcurrent) {
      const running = c.open.filter((w) => inLane(w, key) && isRunning(w, c.agents, c.now)).length;
      if (running >= m.maxConcurrent) busy = `lane full (${running} of ${m.maxConcurrent} running)`;
    }
    const why = rule ?? busy;
    return { lane: null, key, model: m.model, agent: m.agent, providerName: pn(m), backup: false, busy, fits: why === null, why, allowed: rule === null };
  });
}

/**
 * Even spread (0.16.0): among the lanes that fit, take the one with the fewest launches of this role today, then the one
 * used least recently, then lane order. Without lanes (models[] order) or without today's workers, keeps the given order.
 */
export function spread(c: PickCtx, fits: Verdict[]): Verdict[] {
  if (!c.occ || !c.today || fits.length < 2) return fits;
  const start = utcDayStart(c.now);
  const use = new Map<number, { n: number; last: number }>();
  for (const w of c.today) {
    if (w.lane === null || workerRole(w) !== c.role || !countsToday(w, start)) continue;
    const u = use.get(w.lane) ?? { n: 0, last: 0 };
    u.n++; u.last = Math.max(u.last, w.launchedAt); use.set(w.lane, u);
  }
  const get = (v: Verdict) => use.get(v.lane ?? -1) ?? { n: 0, last: 0 };
  // Lanes reserved for this task (occupancy is already filtered per task) come before shared lanes, whatever their use today.
  const reserved = new Set(c.occ[c.role].slots.filter((x) => x.only?.length).map((x) => x.n));
  const res = (v: Verdict) => (v.lane !== null && reserved.has(v.lane) ? 0 : 1);
  return fits.map((v, i) => ({ v, i })).sort((a, b) => res(a.v) - res(b.v) || get(a.v).n - get(b.v).n || get(a.v).last - get(b.v).last || a.i - b.i).map((x) => x.v);
}

/** The first lane (or model) auto would take now, or a refusal naming what was tried and why each did not fit. */
export function autoPick(c: PickCtx): Pick {
  const word = roleWord(c.role);
  if (c.occ && !c.occ[c.role].slots.length) return { ok: false, waits: false, error: `Refused: no ${word} lanes are set in the Orca settings.` };
  const vs = verdicts(c);
  const hit = spread(c, vs.filter((v) => v.fits))[0];
  if (hit) return { ok: true, entry: c.s.models.find((m) => entryKey(m) === hit.key)!, lane: hit.lane };
  if (!vs.length) return { ok: false, waits: false, error: `Refused: no model has the ${word} role in the Orca settings.` };
  const tried = vs.map((v) => `${v.lane !== null ? `lane ${v.lane} ` : ''}${v.model}${v.backup ? ' (backup)' : ''}: ${v.why}`).join('; ');
  const waits = vs.some((v) => v.allowed || /daily .* limit/.test(v.why ?? ''));
  return { ok: false, waits, error: `Refused: no ${word} ${c.occ ? 'lane' : 'model'} can take this work now. Tried in ${c.occ ? 'lane' : 'settings'} order: ${tried}. `
    + (waits ? 'The work waits until a lane frees or the daily limits reset at 00:00 UTC.' : 'Nothing in the settings may take this work; the lanes, roles or review rules need changing.') };
}
