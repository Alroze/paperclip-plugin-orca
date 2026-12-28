// Subscription limits for the Orca bridge page. Two kinds of numbers, kept apart on purpose:
//   exact:    launches today per provider and role (the plugin's own worker table; see lanes.ts `daily`)
//   estimate: the host status file written by the host's Codex guard timer (read only), and the last Claude reading the user typed in
import { readFile } from 'node:fs/promises';
import { workerProvider } from './capacity.ts';
import type { Settings } from './config.ts';
import type { WorkerRow } from './store.ts';

export const LIMITS_FILE = '/home/paperclip/.local/state/codex-guard/limits.json';
export const STALE_MS = 30 * 60_000;

export interface CodexLimits {
  windowStart: string | null; estPercent: number | null; orcaTodayPercent: number | null; orcaDailyCap: number | null; orcaCapTripped: boolean | null;
  guardEnabled: boolean | null; guardBudgetPercent: number | null; guardTrippedAt: string | null; ratePerHour: number | null;
}
export interface QuotaWindow { name: string; usedPercent: number | null; resetAt: number | null }
export interface OmniQuota { provider: string; plan: string | null; fetchedAt: number | null; windows: QuotaWindow[] }
export interface OmniKey { label: string; dailyUsd: number | null; monthlyUsd: number | null; dailyTokens: number | null; budgetPercent: number | null; quotas: OmniQuota[] }
export interface Omni { keys: OmniKey[]; error: string | null }
export type FileState =
  | { state: 'ok'; at: number; ageMs: number; codex: CodexLimits | null; omniroute: Omni | null }
  | { state: 'stale'; at: number; ageMs: number }
  | { state: 'missing' | 'unreadable'; error: string | null };
export interface ClaudeReading { percent: number; at: number; resetsAt: number | null; sonnetSince: number }
export interface LimitsStatus { file: FileState; claude: ClaudeReading | null }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

export function parseCodex(raw: unknown): CodexLimits | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  return { windowStart: str(c.windowStart), estPercent: num(c.estPercent), orcaTodayPercent: num(c.orcaTodayPercent), orcaDailyCap: num(c.orcaDailyCap),
    orcaCapTripped: bool(c.orcaCapTripped), guardEnabled: bool(c.guardEnabled), guardBudgetPercent: num(c.guardBudgetPercent), guardTrippedAt: str(c.guardTrippedAt), ratePerHour: num(c.ratePerHour) };
}

const when = (v: unknown): number | null => { const n = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(n) ? n : null; };
export function parseOmni(raw: unknown): Omni | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const keys = (Array.isArray(o.keys) ? o.keys : []).filter((k): k is Record<string, any> => !!k && typeof k === 'object').map((k): OmniKey => ({
    label: str(k.label) ?? 'key', dailyUsd: num(k.usageUsd?.daily), monthlyUsd: num(k.usageUsd?.monthly), dailyTokens: num(k.tokens?.daily), budgetPercent: num(k.budgetPercent),
    quotas: (Array.isArray(k.quotas) ? k.quotas : []).map((q: Record<string, any>): OmniQuota => ({ provider: str(q?.provider) ?? '?', plan: str(q?.plan), fetchedAt: when(q?.fetchedAt),
      windows: (Array.isArray(q?.windows) ? q.windows : []).map((w: Record<string, unknown>): QuotaWindow => ({ name: str(w?.name) ?? '?', usedPercent: num(w?.usedPercent), resetAt: when(w?.resetAt) })) })) }));
  return { keys, error: str(o.error) };
}

/** Reads the host status file. Never throws: a missing, broken or old file is a state, not an error. */
export async function readLimitsFile(path: string, now: number, read: (p: string) => Promise<string> = (p) => readFile(p, 'utf8')): Promise<FileState> {
  let text: string;
  try { text = await read(path); } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { state: 'missing', error: null } : { state: 'unreadable', error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
  let j: Record<string, unknown>;
  try { j = JSON.parse(text) as Record<string, unknown>; } catch { return { state: 'unreadable', error: 'not valid JSON' }; }
  const at = typeof j.at === 'string' ? Date.parse(j.at) : NaN;
  if (!Number.isFinite(at)) return { state: 'unreadable', error: 'no timestamp' };
  const ageMs = Math.max(0, now - at);
  return ageMs > STALE_MS ? { state: 'stale', at, ageMs } : { state: 'ok', at, ageMs, codex: parseCodex(j.codex), omniroute: parseOmni(j.omniroute) };
}

/** The user's last Claude reading, with the Anthropic launches the plugin made since then. */
export function claudeReading(s: Settings, sinceReading: WorkerRow[]): ClaudeReading | null {
  const r = s.claudeReading;
  if (!r) return null;
  const sonnetSince = sinceReading.filter((w) => w.source === 'launched' && w.launchedAt >= r.at && w.closeReason !== 'launch_failed'
    && workerProvider(s, w) === 'anthropic' && /sonnet/i.test(w.model ?? '')).length;
  return { percent: r.percent, at: r.at, resetsAt: r.resetsAt, sonnetSince };
}

export async function limitsStatus(s: Settings, now: number, listSince: (since: number) => Promise<WorkerRow[]>, read?: (p: string) => Promise<string>): Promise<LimitsStatus> {
  const file = await readLimitsFile(s.limitsFilePath || LIMITS_FILE, now, read);
  const rows = s.claudeReading ? await listSince(s.claudeReading.at) : [];
  return { file, claude: claudeReading(s, rows) };
}
