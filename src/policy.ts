// Launch rules from settings: roles, the sensitive-data rule, lane caps and the independence principle. Pure.
import { entriesFor, entryKey, matches, mkey, providerOf, rolesOf, type ModelEntry, type Role, type Settings } from './config.ts';
import type { Room } from './capacity.ts';

export type LaunchCheck = { ok: true; entry: ModelEntry } | { ok: false; error: string };
export const PURPOSES: Role[] = ['implement', 'review', 'qa', 'security', 'plan', 'detail'];

/** The model must be listed, have the role, and (for sensitive data) never be marked `never`. Lane caps need live counts (ops). */
export function checkLaunch(s: Settings, agent: string, model: string, data: string, purpose: string = 'implement'): LaunchCheck {
  if (data !== 'code' && data !== 'sensitive') return { ok: false, error: 'data must be "code" or "sensitive". Use "sensitive" for anything touching statements, personal data, PII or secrets.' };
  if (!PURPOSES.includes(purpose as Role)) return { ok: false, error: `purpose must be one of ${PURPOSES.join(', ')}.` };
  const entries = entriesFor(s, agent, model);
  // The data rule comes first so a refusal names the real reason. Any matching entry that says never wins.
  if (data === 'sensitive' && entries.some((e) => e.sensitive === 'never')) {
    const ok = s.models.filter((e) => e.sensitive === 'allowed').map((e) => e.model);
    return { ok: false, error: `Refused: ${model} must never receive sensitive data (statements, personal data, PII, secrets). Use one of: ${ok.join(', ')}.` };
  }
  if (!s.models.some((m) => m.agent === agent)) return { ok: false, error: `Agent "${agent}" is not allowed. Allowed agents: ${[...new Set(s.models.map((m) => m.agent))].join(', ')}.` };
  const entry = entries[0];
  if (!entry) return { ok: false, error: `Model ${model} is not allowed for ${agent}. Allowed: ${s.models.filter((m) => m.agent === agent).map((m) => m.model).join(', ')}.` };
  if (!rolesOf(s, entry).includes(purpose as Role)) {
    const who = s.models.filter((m) => rolesOf(s, m).includes(purpose as Role)).map((m) => m.model);
    return { ok: false, error: `${model} does not have the ${purpose} role. Models with it: ${who.join(', ') || 'none'}.` };
  }
  return { ok: true, entry };
}

export const ruleKey = (e: ModelEntry): string => entryKey(e);

export interface Implementer { agent: string; model: string; provider: string; label: string }

const describe = (s: Settings, i: { model: string; provider: string }) => `${i.model} (${providerOf(s, i.provider)?.name ?? i.provider})`;

/** Models that may work as reviewer, QA or security worker for these implementers, in preference order. Never the same model or provider as any implementer. */
export function eligibleReviewers(s: Settings, purpose: Role, implementers: Implementer[]): ModelEntry[] {
  const bannedProviders = new Set(implementers.map((i) => i.provider));
  const bannedModels = new Set(implementers.map((i) => mkey(i.agent, i.model)));
  let pool: ModelEntry[];
  if (purpose === 'review' && implementers.length) {
    // The most specific rule that matches the (single) implementer: its model, then its provider, then `any`.
    const i = implementers[0]!;
    const rule = s.reviewRules.find((r) => r.implementer === mkey(i.agent, i.model))
      ?? s.reviewRules.find((r) => r.implementer === i.provider)
      ?? s.reviewRules.find((r) => r.implementer === 'any');
    pool = rule ? rule.reviewers.map((k) => s.models.find((m) => entryKey(m) === k)).filter((m): m is ModelEntry => !!m) : [];
  } else {
    pool = s.models;
  }
  return pool.filter((m) => rolesOf(s, m).includes(purpose) && !bannedProviders.has(m.provider) && !bannedModels.has(entryKey(m)));
}

/** Refusal text for a reviewer that is not eligible, naming exactly what to launch instead. */
/** The configured fallback reviewer, if it is a listed model. */
export function fallbackReviewer(s: Settings): ModelEntry | undefined {
  return s.fallbackReviewer ? s.models.find((m) => entryKey(m) === s.fallbackReviewer) : undefined;
}
const isFallback = (s: Settings, agent: string, model: string): boolean => {
  const f = fallbackReviewer(s);
  return !!f && f.agent === agent && matches(f.model, model);
};

/** When the implementer's model is unknown, only the fallback reviewer may judge the work. */
export function unknownImplementerCheck(s: Settings, agent: string, model: string, what: string, room?: Room):
  { ok: true; fallback: string } | { ok: false; error: string } {
  const f = fallbackReviewer(s);
  if (f && isFallback(s, agent, model)) return { ok: true, fallback: `the model of ${what} is unknown, so the fallback reviewer ${f.model} was used` };
  const busy = f ? room?.unavailable(f) : null;
  const next = !f ? 'No fallback reviewer is set in the Orca settings.'
    : busy ? `Only the fallback reviewer ${f.model} may judge it, and it cannot take it now (${busy}); the work waits.`
    : `Launch the fallback reviewer instead: agent ${f.agent}, model ${f.model}.`;
  return { ok: false, error: `Cannot check independence: the model of ${what} is unknown. ${next}` };
}

/** Who may judge the work (for allowedFor): nobody to judge, the known implementers, or an unknown implementer. */
export type Judged = { kind: 'none' } | { kind: 'implementers'; implementers: Implementer[] } | { kind: 'unknown' };

/**
 * Every model allowed to take this purpose for this task, ignoring room: the role, the data rule and independence
 * (including the fallback reviewer when only it may judge). Preference order: review rule order for reviews, settings order otherwise.
 */
export function allowedFor(s: Settings, purpose: Role, data: string, judged: Judged): ModelEntry[] {
  const base = (m: ModelEntry) => rolesOf(s, m).includes(purpose) && (data !== 'sensitive' || !entriesFor(s, m.agent, m.model).some((e) => e.sensitive === 'never'));
  const f = fallbackReviewer(s);
  if (judged.kind === 'none') return s.models.filter(base);
  if (judged.kind === 'unknown') return f && base(f) ? [f] : [];
  const impls = judged.implementers;
  if (!impls.length) return s.models.filter(base);
  const eligible = eligibleReviewers(s, purpose, impls).filter(base);
  if (eligible.length) return eligible;
  const banned = new Set(impls.map((i) => i.provider));
  const anyIndependent = s.models.some((m) => base(m) && !banned.has(m.provider));
  const sameModel = f && impls.some((i) => i.agent === f.agent && matches(f.model, i.model));
  return !anyIndependent && f && !sameModel && base(f) ? [f] : [];
}

/** room (from the launch path): the allowed list names only models (or free lanes) with room now, and a busy fallback reviewer means the work waits. */
export function independenceCheck(s: Settings, purpose: Role, agent: string, model: string, implementers: Implementer[], taskLabel: string, room?: Room, data?: string):
  { ok: true; fallback?: string } | { ok: false; error: string } {
  if (!implementers.length) return { ok: true };
  const entry = entriesFor(s, agent, model)[0];
  const clash = implementers.find((i) => mkey(i.agent, i.model) === mkey(agent, model) || (entry && i.provider === entry.provider));
  // A model that may never see sensitive data is no reviewer for sensitive work, so it neither counts as eligible nor blocks the fallback.
  const dataOk = (m: ModelEntry) => data !== 'sensitive' || !entriesFor(s, m.agent, m.model).some((e) => e.sensitive === 'never');
  const eligible = eligibleReviewers(s, purpose, implementers).filter(dataOk);
  const list = room ? room.render(eligible) : eligible.map((m) => `${m.model} (${m.agent})`).join(', ');
  const allowedNow = !clash && eligible.some((m) => matches(m.model, model) && m.agent === agent);
  if (allowedNow) return { ok: true };
  // No listed model is independent of every implementer: the fallback reviewer may judge it, unless it wrote part of the work itself.
  // "Independent" here ignores the review rules: a narrow rule is a settings problem, not a reason for the fallback.
  const banned = new Set(implementers.map((i) => i.provider));
  const anyIndependent = s.models.some((m) => rolesOf(s, m).includes(purpose) && dataOk(m) && !banned.has(m.provider));
  const f = fallbackReviewer(s);
  if (!eligible.length && !anyIndependent && f) {
    const sameModel = implementers.find((i) => i.agent === f.agent && matches(f.model, i.model));
    if (isFallback(s, agent, model) && !sameModel) {
      return { ok: true, fallback: `no listed ${purpose} model is independent of ${implementers.map((i) => describe(s, i)).join(', ')}, so the fallback reviewer ${f.model} was used` };
    }
    if (!sameModel) {
      const busy = room?.unavailable(f);
      const next = busy ? `Only the fallback reviewer ${f.model} may judge it, and it cannot take it now (${busy}); the work waits.` : `Launch the fallback reviewer instead: agent ${f.agent}, model ${f.model}.`;
      return { ok: false, error: `Refused: no listed ${purpose} model is independent of ${implementers.map((i) => describe(s, i)).join(', ')}, which implemented ${taskLabel}. ${next}` };
    }
  }
  const what = purpose === 'review' ? 'review' : purpose === 'qa' ? 'QA' : 'security-review';
  const impls = implementers.map((i) => describe(s, i)).join(', ');
  const why = clash
    ? `${model} shares ${clash.model === model ? 'its model' : 'its provider'} with ${describe(s, clash)}, which implemented ${taskLabel}; a reviewer never shares the model or provider of the work.`
    : `${model} is not an allowed ${purpose} reviewer for work by ${impls}.`;
  return { ok: false, error: `Refused: ${why} Allowed ${purpose} models for ${taskLabel} (preferred first): ${list || (room && eligible.length ? 'none has room now; the work waits until a lane frees or the daily limits reset at 00:00 UTC' : 'none, add a model with the ' + purpose + ' role from a different provider')}.` };
}

export const NO_SENSITIVE_LINE = "Don't open statement files, fixtures or personal data. If the task needs them, stop and report to me.";
/** Models never approved for sensitive data get the standard no-statements line in their brief. */
export const needsNoSensitiveLine = (s: Settings, agent: string, model: string): boolean => entriesFor(s, agent, model).some((e) => e.sensitive === 'never');
