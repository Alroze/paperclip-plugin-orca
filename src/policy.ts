// Launch rules from settings: model allowlist per agent kind, the sensitive-data rule and lane caps. Pure.
import type { ModelRule, Settings } from './config.ts';

export const matches = (pattern: string, model: string): boolean =>
  pattern.endsWith('*') ? model.startsWith(pattern.slice(0, -1)) : pattern === model;

export type LaunchCheck = { ok: true; rule: ModelRule } | { ok: false; error: string };

/** The allowlist and the data rule. Lane caps need live counts, so they are checked separately (capReached). */
export function checkLaunch(s: Settings, agent: string, model: string, data: string): LaunchCheck {
  if (data !== 'code' && data !== 'sensitive') return { ok: false, error: 'data must be "code" or "sensitive". Use "sensitive" for anything touching statements, personal data, PII or secrets.' };
  // The data rule comes first so a refusal names the real reason.
  if (data === 'sensitive') {
    if (s.sensitiveDeniedModels.some((p) => matches(p, model))) {
      return { ok: false, error: `Refused: ${model} must never receive sensitive data (statements, personal data, PII, secrets). Use one of: ${s.sensitiveAllowedModels.join(', ')}.` };
    }
    if (!s.sensitiveAllowedModels.some((p) => matches(p, model))) {
      return { ok: false, error: `Refused: ${model} is not approved for sensitive data. Allowed: ${s.sensitiveAllowedModels.join(', ')}.` };
    }
  }
  const forAgent = s.modelRules.filter((r) => r.agent === agent);
  if (!forAgent.length) return { ok: false, error: `Agent "${agent}" is not allowed. Allowed agents: ${[...new Set(s.modelRules.map((r) => r.agent))].join(', ')}.` };
  const rule = forAgent.find((r) => matches(r.model, model));
  if (!rule) return { ok: false, error: `Model ${model} is not allowed for ${agent}. Allowed: ${forAgent.map((r) => r.model).join(', ')}.` };
  return { ok: true, rule };
}

export const ruleKey = (r: ModelRule): string => `${r.agent}:${r.model}`;

/** Standard line every brief for a model that must not see sensitive data carries (company policy). */
export const NO_SENSITIVE_LINE = "Don't open statement files, fixtures or personal data. If the task needs them, stop and report to me.";
export const needsNoSensitiveLine = (s: Settings, model: string): boolean => s.sensitiveDeniedModels.some((p) => matches(p, model));
