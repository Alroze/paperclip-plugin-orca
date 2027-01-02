// Instance settings with defaults. Anything missing or invalid falls back to the default.
// Providers (the vendor behind a model) are separate from the Orca agent kind (claude/codex/opencode, which decides how a worker is launched).
export const ROLES = ['implement', 'review', 'qa', 'security', 'plan', 'detail'] as const;
export type Role = (typeof ROLES)[number];
export const AGENTS = ['claude', 'codex', 'opencode'] as const;

export interface Provider {
  id: string;
  name: string;
  /** Roles every model of this provider has, unless the model overrides them. */
  roles: Role[];
  /** Most workers the plugin may launch per UTC day for each role, across this provider's models. Missing or 0: no limit. */
  dailyLimits?: Partial<Record<Role, number>>;
}
/** One concurrent worker slot of a role. Position in the role's list (1-based) is the lane number and the preference order. */
export interface Lane {
  /** `agent:model` of a models[] entry. */
  model: string;
  /** Backup lane: used only when no main (non-backup) lane of the role has a model allowed for the work
   *  (role, data rule, independence, daily limit). Main lanes being busy does not open it. */
  backup?: boolean;
  /** Reserved lane: only these task identifiers may use it (auto-pick and explicit launches); other tasks skip it. */
  only?: string[];
  /** 0.22.1: sub-agents a build round on this lane may run; unset: the plugin's subagents setting. */
  subagents?: number;
}
export type RoleLanes = Record<Role, Lane[]>;
export interface ModelEntry {
  /** Orca agent kind that launches it. */
  agent: string;
  /** Exact model id, or a prefix ending in `*`. */
  model: string;
  /** Provider id. */
  provider: string;
  /** Most workers of this model the plugin allows at once, company-wide. Omitted: no cap. */
  maxConcurrent?: number;
  /** Per-model roles; omitted: the provider's roles. An empty list means no role at all. */
  roles?: Role[];
  /** `never` models are refused for sensitive data (statements, personal data, PII, secrets), whatever else is set. */
  sensitive: 'allowed' | 'never';
}
export interface ReviewRule {
  /** `any`, a provider id, or `agent:model` of the implementer. The most specific rule wins. */
  implementer: string;
  /** Allowed reviewers as `agent:model`, preferred first. */
  reviewers: string[];
}

export interface Settings {
  orcaCliPath: string;
  orcaHome: string;
  finishedAfterChecks: number;
  expiryHours: number;
  cliFailureAlertAfter: number;
  providers: Provider[];
  models: ModelEntry[];
  reviewRules: ReviewRule[];
  /** Lanes per role. null (not set): each model's maxConcurrent caps it, as before 0.6.0. Set: maxConcurrent is ignored,
   *  a launch needs a free lane of its purpose with that model, and a role with no lanes takes no launches. */
  lanes: RoleLanes | null;
  /** `agent:model` allowed to review, QA or security-check when no listed model is independent of every implementer,
   *  or when the implementer's model is unknown. Never used for its own exact model. Empty: no fallback. */
  fallbackReviewer: string;
  autoCloseSessions: boolean;
  closeAfterHours: number;
  autoRemoveMergedWorktrees: boolean;
  /** Repo name to its main branch. Repos not listed try `main`, then `master`. */
  mainBranches: Record<string, string>;
  /** Close finished Orca sessions the plugin did not launch (see sweep rules in ops). */
  autoCloseUntrackedSessions: boolean;
  untrackedCloseAfterHours: number;
  untrackedCloseBatch: number;
  /** Only sessions whose worktree is under one of these folders are ever swept. */
  workspaceRoots: string[];
  /** Sessions whose title, pane key, workspace, repo or path contains one of these (case-insensitive) are kept. */
  keepSessionPatterns: string[];
  /** Files the model catalog reads (read only). */
  opencodeConfigPath: string;
  codexConfigPath: string;
  /** Host status file of the Codex guard (read only; default in limits.ts). */
  limitsFilePath: string;
  /** Last Claude subscription reading the user typed in (null: none). Times are epoch ms. */
  claudeReading: { percent: number; at: number; resetsAt: number | null } | null;
  /** Bounds for the CEO capacity tools (0.13.0). The board edits them in the plugin settings. */
  capacity: CapacitySettings;
  /** 0.19.0: implementation launches must carry a check loop (plan phase, then build rounds until the checks pass). */
  requireLoop: boolean;
  /** 0.22.0: most sub-agents one implementation round may run in parallel (one per file group of the plan). 1: work alone. */
  subagents: number;
  /** 0.24.0: a check loop that would need this build round stops and asks to split the slice; 0 = off. */
  splitAtRound: number;
  /** 0.24.0: when a check loop with an auto-review passes, QA and security are launched with the review, on the same commit. */
  parallelVerdicts: boolean;
}
/** Bounds the CEO capacity tools (orca_lanes_adjust, agent_runs_adjust) must stay inside. */
export interface CapacitySettings {
  /** Agent ids allowed to call the adjust tools. */
  agentIds: string[];
  /** Most lanes one role may have for a single model. */
  laneCaps: Record<Role, number>;
  /** Highest maxConcurrent a model may be raised to (never above its lane count either). */
  maxConcurrentCap: number;
  /** Highest maxConcurrentRuns for the agent named Developer. */
  developerRunsCap: number;
  /** Highest maxConcurrentRuns for every other agent. */
  otherRunsCap: number;
}
export const CAPACITY_DEFAULTS: CapacitySettings = {
  agentIds: ['32a7a900-95e8-40cf-8ec7-f6667f4cf095'],
  laneCaps: { implement: 10, review: 6, qa: 4, security: 4, plan: 2, detail: 2 },
  maxConcurrentCap: 12, developerRunsCap: 6, otherRunsCap: 3,
};

export const mkey = (agent: string, model: string): string => `${agent}:${model}`;
export const matches = (pattern: string, model: string): boolean =>
  pattern.endsWith('*') ? model.startsWith(pattern.slice(0, -1)) : pattern === model;

export const ROLE_NAMES: Record<Role, string> = { implement: 'Development', review: 'Review', qa: 'QA', security: 'Security', plan: 'Plan', detail: 'Plan detail' };
export const PROVIDER_NAMES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', nvidia: 'NVIDIA', zhipu: 'Zhipu GLM', local: 'Local Qwen' };

/** The vendor behind a model, from its name (and the agent kind as a last resort). */
export function guessProvider(agent: string, model: string): string {
  const m = model.toLowerCase();
  if (m.startsWith('claude') || m.includes('anthropic')) return 'anthropic';
  if (m.startsWith('codex') || m.startsWith('gpt') || m.includes('openai')) return 'openai';
  if (m.includes('nvidia')) return 'nvidia';
  if (m.includes('at-developer') || m.includes('glm') || m.includes('zhipu')) return 'zhipu';
  if (m.includes('strata') || m.includes('qwen')) return 'local';
  return agent === 'claude' ? 'anthropic' : agent === 'codex' ? 'openai' : 'other';
}

const ALL: Role[] = [...ROLES];
const SONNET = mkey('claude', 'claude-sonnet-5-6');
const CODEX = mkey('codex', 'codex-smart');
const STRATA = mkey('opencode', 'omniroute/strata-qwen4');

export const DEFAULTS: Settings = {
  orcaCliPath: '/home/paperclip/.local/bin/orca-ide',
  orcaHome: '/home/paperclip',
  finishedAfterChecks: 2,
  expiryHours: 24,
  cliFailureAlertAfter: 5,
  providers: [
    { id: 'anthropic', name: 'Anthropic', roles: ['implement'] },
    { id: 'openai', name: 'OpenAI', roles: ['implement', 'review', 'qa', 'security', 'plan', 'detail'] },
    { id: 'nvidia', name: 'NVIDIA', roles: ['implement'] },
    { id: 'zhipu', name: 'Zhipu GLM', roles: ['implement'] },
    { id: 'local', name: 'Local Qwen', roles: ['implement', 'qa', 'security'] },
  ],
  // Order matters: it is the preference order for QA and security workers.
  models: [
    { agent: 'claude', model: 'claude-sonnet-5-6', provider: 'anthropic', roles: ['review', 'qa', 'security', 'plan', 'detail'], sensitive: 'allowed' },
    { agent: 'codex', model: 'codex-smart', provider: 'openai', sensitive: 'allowed' },
    { agent: 'opencode', model: 'omniroute/strata-qwen4', provider: 'local', maxConcurrent: 1, sensitive: 'allowed' },
    { agent: 'claude', model: 'claude-haiku-5-5', provider: 'anthropic', sensitive: 'allowed' },
    { agent: 'claude', model: 'claude-opus-5-6', provider: 'anthropic', roles: ['review', 'qa', 'security', 'plan'], sensitive: 'allowed' },
    { agent: 'opencode', model: 'omniroute/nvidia-free', provider: 'nvidia', maxConcurrent: 3, sensitive: 'never' },
    { agent: 'opencode', model: 'omniroute/at-developer-light', provider: 'zhipu', maxConcurrent: 2, sensitive: 'never' },
    { agent: 'opencode', model: 'omniroute/at-developer', provider: 'zhipu', roles: [], sensitive: 'never' },
  ],
  reviewRules: [
    { implementer: 'nvidia', reviewers: [SONNET] },
    { implementer: 'zhipu', reviewers: [SONNET] },
    { implementer: 'local', reviewers: [SONNET] },
    { implementer: 'openai', reviewers: [SONNET] },
    { implementer: mkey('claude', 'claude-haiku-5-5'), reviewers: [CODEX] },
    { implementer: 'anthropic', reviewers: [CODEX] },
    { implementer: 'any', reviewers: [SONNET, CODEX] },
  ],
  lanes: null,
  fallbackReviewer: SONNET,
  autoCloseSessions: true,
  closeAfterHours: 2,
  autoRemoveMergedWorktrees: true,
  mainBranches: {},
  autoCloseUntrackedSessions: true,
  untrackedCloseAfterHours: 6,
  untrackedCloseBatch: 10,
  workspaceRoots: ['/home/paperclip/orca/workspaces'],
  keepSessionPatterns: ['bot:', 'healthcheck'],
  opencodeConfigPath: '',
  codexConfigPath: '',
  limitsFilePath: '',
  claudeReading: null,
  capacity: CAPACITY_DEFAULTS,
  requireLoop: false,
  subagents: 1,
  splitAtRound: 3,
  parallelVerdicts: true,
};

// ---- parsing ----------------------------------------------------------------------------------------------------

const int = (v: unknown, d: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : d;
const text = (v: unknown, d: string): string => (typeof v === 'string' && v.trim() ? v.trim() : d);
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const roles = (v: unknown): Role[] | undefined => (Array.isArray(v) ? ROLES.filter((r) => v.includes(r)) : undefined);
const strs = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()) ? v.map((x: string) => x.trim()) : null);

/** Daily limits: whole numbers from 1 up per role; 0, missing or invalid means no limit and is dropped. */
export function parseDailyLimits(v: unknown): Partial<Record<Role, number>> | undefined {
  const o = obj(v);
  if (!o) return undefined;
  const out: Partial<Record<Role, number>> = {};
  for (const r of ROLES) { const n = o[r]; if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 100_000) out[r] = n; }
  return Object.keys(out).length ? out : undefined;
}
function parseProviders(v: unknown): Provider[] | null {
  if (!Array.isArray(v)) return null;
  const out: Provider[] = [];
  for (const p of v) {
    const o = obj(p);
    if (!o || typeof o.id !== 'string' || !o.id.trim()) return null;
    const limits = parseDailyLimits(o.dailyLimits);
    out.push({ id: o.id.trim(), name: text(o.name, PROVIDER_NAMES[o.id.trim()] ?? o.id.trim()), roles: roles(o.roles) ?? [], ...(limits ? { dailyLimits: limits } : {}) });
  }
  return out;
}
/** Lanes per role. Not an object: null (lanes not set). A role that is missing or not a list has no lanes. Bad lanes are dropped. */
export function parseLanes(v: unknown): RoleLanes | null {
  const o = obj(v);
  if (!o) return null;
  const out = Object.fromEntries(ROLES.map((r) => [r, [] as Lane[]])) as RoleLanes;
  for (const r of ROLES) {
    const list = o[r];
    if (!Array.isArray(list)) continue;
    for (const x of list) {
      const l = obj(x);
      if (l && typeof l.model === 'string' && l.model.includes(':') && l.model.trim()) {
        const only = Array.isArray(l.only) ? [...new Set(l.only.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim().toUpperCase()))] : [];
        const sub = typeof l.subagents === 'number' && Number.isInteger(l.subagents) && l.subagents >= 1 && l.subagents <= 8 ? l.subagents : null;
        out[r].push({ model: l.model.trim(), ...(l.backup === true ? { backup: true } : {}), ...(only.length ? { only } : {}), ...(sub ? { subagents: sub } : {}) });
      }
    }
  }
  return out;
}
function parseModels(v: unknown): ModelEntry[] | null {
  if (!Array.isArray(v)) return null;
  const out: ModelEntry[] = [];
  for (const m of v) {
    const o = obj(m);
    if (!o || typeof o.agent !== 'string' || !o.agent.trim() || typeof o.model !== 'string' || !o.model.trim()) return null;
    const agent = o.agent.trim(), model = o.model.trim();
    const cap = typeof o.maxConcurrent === 'number' && Number.isInteger(o.maxConcurrent) && o.maxConcurrent >= 1 ? o.maxConcurrent : undefined;
    const r = roles(o.roles);
    out.push({ agent, model, provider: text(o.provider, guessProvider(agent, model)), ...(cap ? { maxConcurrent: cap } : {}), ...(r ? { roles: r } : {}), sensitive: o.sensitive === 'allowed' ? 'allowed' : 'never' });
  }
  return out;
}
function parseReviewRules(v: unknown): ReviewRule[] | null {
  if (!Array.isArray(v)) return null;
  const out: ReviewRule[] = [];
  for (const r of v) {
    const o = obj(r);
    const reviewers = strs(o?.reviewers);
    if (!o || typeof o.implementer !== 'string' || !o.implementer.trim() || !reviewers) return null;
    out.push({ implementer: o.implementer.trim(), reviewers });
  }
  return out;
}

/** Settings saved before 0.3.0: modelRules plus the two sensitive lists. All roles stay open, as they were. */
function fromLegacy(r: Record<string, unknown>): { providers: Provider[]; models: ModelEntry[] } | null {
  const rules = Array.isArray(r.modelRules) ? r.modelRules : null;
  if (!rules) return null;
  const allowed = strs(r.sensitiveAllowedModels) ?? ['claude-*', 'codex-*', 'gpt-*', 'omniroute/strata-qwen4'];
  const denied = strs(r.sensitiveDeniedModels) ?? ['omniroute/nvidia-free', 'omniroute/at-developer', 'omniroute/at-developer-light'];
  const models: ModelEntry[] = [];
  for (const x of rules) {
    const o = obj(x);
    if (!o || typeof o.agent !== 'string' || typeof o.model !== 'string') return null;
    const cap = typeof o.maxConcurrent === 'number' && Number.isInteger(o.maxConcurrent) && o.maxConcurrent >= 1 ? o.maxConcurrent : undefined;
    const sensitive = !denied.some((p) => matches(p, o.model as string)) && allowed.some((p) => matches(p, o.model as string)) ? 'allowed' : 'never';
    models.push({ agent: o.agent, model: o.model, provider: guessProvider(o.agent, o.model), ...(cap ? { maxConcurrent: cap } : {}), sensitive });
  }
  const ids = [...new Set(models.map((m) => m.provider))];
  const providers = ids.map((id) => ({ id, name: PROVIDER_NAMES[id] ?? id, roles: [...ALL] }));
  return { providers, models };
}

function parseReading(v: unknown): Settings['claudeReading'] {
  const o = obj(v);
  if (!o) return null;
  const when = (x: unknown): number | null => { const n = typeof x === 'number' ? x : typeof x === 'string' ? Date.parse(x) : NaN; return Number.isFinite(n) ? n : null; };
  const at = when(o.at);
  if (typeof o.percent !== 'number' || !Number.isFinite(o.percent) || o.percent < 0 || o.percent > 100 || at === null) return null;
  return { percent: o.percent, at, resetsAt: when(o.resetsAt) };
}

export function parseCapacity(r: Record<string, unknown>): CapacitySettings {
  const d = CAPACITY_DEFAULTS;
  const caps = obj(r.capacityLaneCaps);
  const ids = strs(r.capacityAgentIds);
  return {
    agentIds: ids ?? d.agentIds,
    laneCaps: Object.fromEntries(ROLES.map((role) => [role, int(caps?.[role], d.laneCaps[role], 1, 50)])) as Record<Role, number>,
    maxConcurrentCap: int(r.capacityMaxConcurrentCap, d.maxConcurrentCap, 1, 50),
    developerRunsCap: int(r.capacityDeveloperRunsCap, d.developerRunsCap, 1, 20),
    otherRunsCap: int(r.capacityOtherRunsCap, d.otherRunsCap, 1, 20),
  };
}

export function parseSettings(raw: unknown): Settings {
  const r = obj(raw) ?? {};
  const legacy = r.models === undefined ? fromLegacy(r) : null;
  return {
    orcaCliPath: text(r.orcaCliPath, DEFAULTS.orcaCliPath),
    orcaHome: text(r.orcaHome, DEFAULTS.orcaHome),
    finishedAfterChecks: int(r.finishedAfterChecks, DEFAULTS.finishedAfterChecks, 1, 20),
    expiryHours: int(r.expiryHours, DEFAULTS.expiryHours, 1, 720),
    cliFailureAlertAfter: int(r.cliFailureAlertAfter, DEFAULTS.cliFailureAlertAfter, 1, 1000),
    providers: parseProviders(r.providers) ?? legacy?.providers ?? DEFAULTS.providers,
    models: parseModels(r.models) ?? legacy?.models ?? DEFAULTS.models,
    reviewRules: parseReviewRules(r.reviewRules) ?? DEFAULTS.reviewRules,
    lanes: parseLanes(r.lanes),
    fallbackReviewer: typeof r.fallbackReviewer === 'string' ? r.fallbackReviewer.trim() : DEFAULTS.fallbackReviewer,
    autoCloseSessions: bool(r.autoCloseSessions, DEFAULTS.autoCloseSessions),
    closeAfterHours: int(r.closeAfterHours, DEFAULTS.closeAfterHours, 1, 720),
    autoRemoveMergedWorktrees: bool(r.autoRemoveMergedWorktrees, DEFAULTS.autoRemoveMergedWorktrees),
    mainBranches: Object.fromEntries(Object.entries(obj(r.mainBranches) ?? {}).filter(([, b]) => typeof b === 'string' && b.trim()).map(([k, b]) => [k, (b as string).trim()])),
    autoCloseUntrackedSessions: bool(r.autoCloseUntrackedSessions, DEFAULTS.autoCloseUntrackedSessions),
    untrackedCloseAfterHours: int(r.untrackedCloseAfterHours, DEFAULTS.untrackedCloseAfterHours, 1, 8760),
    untrackedCloseBatch: int(r.untrackedCloseBatch, DEFAULTS.untrackedCloseBatch, 1, 200),
    workspaceRoots: strs(r.workspaceRoots)?.map((x) => x.replace(/\/+$/, '')).filter(Boolean) ?? DEFAULTS.workspaceRoots,
    keepSessionPatterns: strs(r.keepSessionPatterns) ?? DEFAULTS.keepSessionPatterns,
    opencodeConfigPath: text(r.opencodeConfigPath, ''),
    codexConfigPath: text(r.codexConfigPath, ''),
    limitsFilePath: text(r.limitsFilePath, ''),
    claudeReading: parseReading(r.claudeReading),
    capacity: parseCapacity(r),
    requireLoop: bool(r.requireLoop, DEFAULTS.requireLoop),
    subagents: int(r.subagents, DEFAULTS.subagents, 1, 8),
    splitAtRound: int(r.splitAtRound, DEFAULTS.splitAtRound, 0, 10),
    parallelVerdicts: bool(r.parallelVerdicts, DEFAULTS.parallelVerdicts),
  };
}

// ---- lookups ----------------------------------------------------------------------------------------------------

export const providerOf = (s: Settings, id: string): Provider | undefined => s.providers.find((p) => p.id === id);

/** Every entry that covers this model, exact ids first. */
export function entriesFor(s: Settings, agent: string, model: string): ModelEntry[] {
  const all = s.models.filter((m) => m.agent === agent && matches(m.model, model));
  return [...all.filter((m) => m.model === model), ...all.filter((m) => m.model !== model)];
}
export function rolesOf(s: Settings, e: ModelEntry): Role[] { return e.roles ?? providerOf(s, e.provider)?.roles ?? []; }
export const entryKey = (e: ModelEntry): string => mkey(e.agent, e.model);
/** The daily launch limit of a provider for a role; 0 = no limit. */
export const dailyLimitOf = (s: Settings, provider: string, role: Role): number => providerOf(s, provider)?.dailyLimits?.[role] ?? 0;
/** How many lanes a model has across every role (lanes set), or its maxConcurrent (lanes not set); null = no cap. */
export function capacityOf(s: Settings, key: string): number | null {
  if (s.lanes) return ROLES.reduce((n, r) => n + s.lanes![r].filter((l) => l.model === key).length, 0);
  return s.models.find((m) => entryKey(m) === key)?.maxConcurrent ?? null;
}

// ---- lane proposal ------------------------------------------------------------------------------------------------

/** The first lanes the settings page proposes (the caps in use when lanes arrived in 0.6.0). The person saves it; nothing applies it. */
export const LANE_PROPOSAL: Record<Role, [string, number][]> = {
  implement: [['codex:codex-smart', 3], ['opencode:omniroute/nvidia-free', 5], ['opencode:omniroute/at-developer-light', 2], ['claude:claude-haiku-5-5', 2], ['opencode:omniroute/at-developer', 2]],
  review: [['codex:codex-smart', 2], ['claude:claude-sonnet-5-6', 1]],
  qa: [['claude:claude-sonnet-5-6', 1]],
  security: [['claude:claude-sonnet-5-6', 1]],
  plan: [['claude:claude-opus-5-6', 1]],
  detail: [['claude:claude-sonnet-5-6', 1]],
};
/** LANE_PROPOSAL, keeping only models that are listed and have the role in these settings. */
export function proposeLanes(s: Settings): RoleLanes {
  const out = Object.fromEntries(ROLES.map((r) => [r, [] as Lane[]])) as RoleLanes;
  for (const r of ROLES) {
    for (const [key, n] of LANE_PROPOSAL[r]) {
      const e = s.models.find((m) => entryKey(m) === key);
      if (!e || !rolesOf(s, e).includes(r)) continue;
      for (let i = 0; i < n; i++) out[r].push({ model: key });
    }
  }
  return out;
}

// ---- validation (used by the settings page and the worker) -------------------------------------------------------

/** Plain-language problems with a settings value; empty when it is fine. */
export function validateSettings(s: Settings): string[] {
  const errors: string[] = [];
  const pids = new Set(s.providers.map((p) => p.id));
  if (pids.size !== s.providers.length) errors.push('Two providers have the same id.');
  const seen = new Set<string>();
  for (const m of s.models) {
    const k = entryKey(m);
    if (seen.has(k)) errors.push(`${m.model} (${m.agent}) is listed twice.`);
    seen.add(k);
    if (!pids.has(m.provider)) errors.push(`${m.model}: provider "${m.provider}" does not exist.`);
  }
  const byKey = new Map(s.models.map((m) => [entryKey(m), m]));
  for (const rule of s.reviewRules) {
    const label = rule.implementer === 'any' ? 'any work' : providerOf(s, rule.implementer)?.name ?? byKey.get(rule.implementer)?.model ?? rule.implementer;
    if (rule.implementer !== 'any' && !pids.has(rule.implementer) && !byKey.has(rule.implementer)) errors.push(`Review rule for "${rule.implementer}": that is neither a provider nor a listed model.`);
    if (!rule.reviewers.length) errors.push(`Review rule for ${label}: pick at least one reviewer.`);
    const implProvider = pids.has(rule.implementer) ? rule.implementer : byKey.get(rule.implementer)?.provider;
    for (const rv of rule.reviewers) {
      const e = byKey.get(rv);
      if (!e) { errors.push(`Review rule for ${label}: reviewer "${rv}" is not a listed model.`); continue; }
      if (rv === rule.implementer) errors.push(`Review rule for ${label}: ${e.model} cannot review its own work.`);
      else if (implProvider && e.provider === implProvider) errors.push(`Review rule for ${label}: ${e.model} has the same provider (${providerOf(s, e.provider)?.name ?? e.provider}), so it cannot review that work.`);
      if (!rolesOf(s, e).includes('review')) errors.push(`Review rule for ${label}: ${e.model} does not have the review role.`);
    }
  }
  if (s.lanes) {
    for (const r of ROLES) {
      s.lanes[r].forEach((l, i) => {
        const e = byKey.get(l.model);
        if (!e) errors.push(`${ROLE_NAMES[r]} lane ${i + 1}: "${l.model}" is not a listed model.`);
        else if (!rolesOf(s, e).includes(r)) errors.push(`${ROLE_NAMES[r]} lane ${i + 1}: ${e.model} does not have the ${r} role.`);
      });
    }
  }
  if (s.fallbackReviewer) {
    const e = byKey.get(s.fallbackReviewer);
    if (!e) errors.push(`Fallback reviewer "${s.fallbackReviewer}" is not a listed model.`);
    else if (!rolesOf(s, e).includes('review')) errors.push(`Fallback reviewer ${e.model} does not have the review role.`);
  }
  return errors;
}
