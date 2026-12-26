// Instance settings with defaults. Anything missing or invalid falls back to the default.
export interface ModelRule {
  agent: string;
  /** Exact model id, or a prefix ending in `*`. */
  model: string;
  /** Most workers of this rule the plugin allows at once, company-wide. Omitted: no cap. */
  maxConcurrent?: number;
}

export interface Settings {
  orcaCliPath: string;
  orcaHome: string;
  finishedAfterChecks: number;
  expiryHours: number;
  cliFailureAlertAfter: number;
  /** The launch allowlist per agent kind, and each lane's cap. */
  modelRules: ModelRule[];
  /** Models that may get `data: "sensitive"` work (statements, personal data, PII, secrets). */
  sensitiveAllowedModels: string[];
  /** Models that never get sensitive work. This wins over sensitiveAllowedModels. */
  sensitiveDeniedModels: string[];
  autoCloseSessions: boolean;
  closeAfterHours: number;
  autoRemoveMergedWorktrees: boolean;
  /** Repo name to its main branch. Repos not listed try `main`, then `master`. */
  mainBranches: Record<string, string>;
}

export const DEFAULTS: Settings = {
  orcaCliPath: '/home/paperclip/.local/bin/orca-ide',
  orcaHome: '/home/paperclip',
  finishedAfterChecks: 2,
  expiryHours: 24,
  cliFailureAlertAfter: 5,
  modelRules: [
    { agent: 'claude', model: 'claude-opus-5-6' },
    { agent: 'claude', model: 'claude-sonnet-5-6' },
    { agent: 'claude', model: 'claude-haiku-5-5' },
    { agent: 'codex', model: 'codex-smart' },
    { agent: 'opencode', model: 'omniroute/nvidia-free', maxConcurrent: 3 },
    { agent: 'opencode', model: 'omniroute/at-developer-light', maxConcurrent: 2 },
    { agent: 'opencode', model: 'omniroute/strata-qwen4', maxConcurrent: 1 },
  ],
  sensitiveAllowedModels: ['claude-*', 'codex-*', 'gpt-*', 'omniroute/strata-qwen4'],
  sensitiveDeniedModels: ['omniroute/nvidia-free', 'omniroute/at-developer', 'omniroute/at-developer-light'],
  autoCloseSessions: true,
  closeAfterHours: 2,
  autoRemoveMergedWorktrees: true,
  mainBranches: {},
};

const int = (v: unknown, d: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : d;
const text = (v: unknown, d: string): string => (typeof v === 'string' && v.trim() ? v.trim() : d);
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
const strings = (v: unknown, d: string[]): string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()) ? v.map((x: string) => x.trim()) : d;

function rules(v: unknown, d: ModelRule[]): ModelRule[] {
  if (!Array.isArray(v)) return d;
  const out: ModelRule[] = [];
  for (const r of v) {
    if (!r || typeof r !== 'object') return d;
    const { agent, model, maxConcurrent } = r as Record<string, unknown>;
    if (typeof agent !== 'string' || !agent.trim() || typeof model !== 'string' || !model.trim()) return d;
    const cap = typeof maxConcurrent === 'number' && Number.isInteger(maxConcurrent) && maxConcurrent >= 1 ? maxConcurrent : undefined;
    out.push({ agent: agent.trim(), model: model.trim(), ...(cap ? { maxConcurrent: cap } : {}) });
  }
  return out;
}

function branches(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([, b]) => typeof b === 'string' && b.trim()).map(([k, b]) => [k, (b as string).trim()]));
}

export function parseSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    orcaCliPath: text(r.orcaCliPath, DEFAULTS.orcaCliPath),
    orcaHome: text(r.orcaHome, DEFAULTS.orcaHome),
    finishedAfterChecks: int(r.finishedAfterChecks, DEFAULTS.finishedAfterChecks, 1, 20),
    expiryHours: int(r.expiryHours, DEFAULTS.expiryHours, 1, 720),
    cliFailureAlertAfter: int(r.cliFailureAlertAfter, DEFAULTS.cliFailureAlertAfter, 1, 1000),
    modelRules: rules(r.modelRules, DEFAULTS.modelRules),
    sensitiveAllowedModels: strings(r.sensitiveAllowedModels, DEFAULTS.sensitiveAllowedModels),
    sensitiveDeniedModels: strings(r.sensitiveDeniedModels, DEFAULTS.sensitiveDeniedModels),
    autoCloseSessions: bool(r.autoCloseSessions, DEFAULTS.autoCloseSessions),
    closeAfterHours: int(r.closeAfterHours, DEFAULTS.closeAfterHours, 1, 720),
    autoRemoveMergedWorktrees: bool(r.autoRemoveMergedWorktrees, DEFAULTS.autoRemoveMergedWorktrees),
    mainBranches: branches(r.mainBranches),
  };
}
