// Calls to Paperclip's own API with the signed-in person's browser session.
import { parseSettings, type Settings } from '../config.ts';

export const PLUGIN_KEY = 'mzaferyahsi.orca';
type Json = Record<string, unknown>;

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, credentials: 'include', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  } catch { throw new Error('Paperclip did not answer.'); }
  if (!res.ok) {
    let message = `Paperclip answered with status ${res.status}.`;
    try { const j = await res.json() as { error?: string }; if (typeof j.error === 'string') message = j.error.slice(0, 300); } catch { /* keep the status */ }
    throw new Error(message);
  }
  return res.status === 204 ? (undefined as T) : await res.json() as T;
}

export async function readConfig(companyId: string): Promise<Json> {
  const saved = await call<{ configJson?: Json } | null>('GET', `/plugins/${PLUGIN_KEY}/config?companyId=${encodeURIComponent(companyId)}`);
  return saved?.configJson ?? {};
}
export async function loadSettings(companyId: string): Promise<Settings> { return parseSettings(await readConfig(companyId)); }

/** Writes the worker, review and cleanup settings; every other saved key stays as it is. Legacy keys are dropped, the new ones replace them. */
export async function saveSettings(companyId: string, s: Settings): Promise<void> {
  const current = await readConfig(companyId);
  const next: Json = { ...current };
  for (const k of ['modelRules', 'sensitiveAllowedModels', 'sensitiveDeniedModels']) delete next[k];
  Object.assign(next, {
    providers: s.providers, models: s.models, reviewRules: s.reviewRules, fallbackReviewer: s.fallbackReviewer,
    autoCloseSessions: s.autoCloseSessions, closeAfterHours: s.closeAfterHours, autoRemoveMergedWorktrees: s.autoRemoveMergedWorktrees,
    autoCloseUntrackedSessions: s.autoCloseUntrackedSessions, untrackedCloseAfterHours: s.untrackedCloseAfterHours, untrackedCloseBatch: s.untrackedCloseBatch,
    workspaceRoots: s.workspaceRoots, keepSessionPatterns: s.keepSessionPatterns,
  });
  // No lanes key means "not set": each model's maxConcurrent caps it.
  if (s.lanes) next.lanes = s.lanes; else delete next.lanes;
  if (s.claudeReading) next.claudeReading = { percent: s.claudeReading.percent, at: new Date(s.claudeReading.at).toISOString(), ...(s.claudeReading.resetsAt !== null ? { resetsAt: new Date(s.claudeReading.resetsAt).toISOString() } : {}) };
  else delete next.claudeReading;
  await call('POST', `/plugins/${PLUGIN_KEY}/config`, { companyId, configJson: next });
}
