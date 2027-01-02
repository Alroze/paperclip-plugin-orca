// Token usage of the workers that do not go through an orca-* combo, read from the session files on this machine:
// Claude Code transcripts (~/.claude/projects/<worktree>/<session>.jsonl) and Codex rollouts. Reads only.
// The worker row's session_id is Orca's, not the CLI's, so a file is matched by working directory and start time:
// the CLI writes its first line a few seconds after the launch. Nothing else is guessed; no match means "unknown".
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { WorkerRow } from '../store.ts';

export interface Roots { claude: string; codex: string[] }
export const defaultRoots = (home = homedir()): Roots => ({ claude: join(home, '.claude/projects'), codex: [join(home, '.orca/codex/sessions'), join(home, '.codex/sessions')] });

/** A session file starts this long before or after its worker's launch, at most. */
export const MATCH_BEFORE_MS = 30_000;
export const MATCH_AFTER_MS = 10 * 60_000;
/** One export answers well inside the host's 30 second limit; a partial one is completed by the next (files already read are cached). */
export const READ_BUDGET_MS = 15_000;
/** Usage written this long after the worker was closed still belongs to it. */
const AFTER_CLOSE_MS = 5 * 60_000;
const HEAD_BYTES = 512 * 1024;

export interface UsageEntry { at: number; model: string; input: number; cached: number; cacheWrite5m: number; cacheWrite1h: number; output: number }
export interface HourUsage { workerId: string; hour: string; model: string; requests: number; input: number; cached: number; cacheWrite5m: number; cacheWrite1h: number; output: number }

const nat = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const json = (line: string): any => { try { return JSON.parse(line); } catch { return null; } };
const list = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

function head(path: string): string[] {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.toString('utf8', 0, n).split('\n');
  } finally { closeSync(fd); }
}

/** Claude Code names a project folder after its directory with every other character turned into "-". */
export const claudeDir = (worktree: string) => worktree.replace(/[^A-Za-z0-9]/g, '-');

/** A session's messages. One message is written several times while it streams; the fullest copy counts once. */
export function parseClaude(text: string, into: Map<string, UsageEntry> = new Map()): Map<string, UsageEntry> {
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    const j = json(line), m = j?.message, u = m?.usage;
    const at = Date.parse(j?.timestamp);
    if (j?.type !== 'assistant' || !u || typeof m.model !== 'string' || m.model === '<synthetic>' || !Number.isFinite(at)) continue;
    const c = u.cache_creation ?? {};
    const h1 = nat(c.ephemeral_1h_input_tokens), total = nat(u.cache_creation_input_tokens);
    const id = String(m.id ?? j.uuid ?? line.length);
    const entry: UsageEntry = { at, model: m.model, input: nat(u.input_tokens), cached: nat(u.cache_read_input_tokens), cacheWrite5m: Math.max(0, total - h1), cacheWrite1h: h1, output: nat(u.output_tokens) };
    const seen = into.get(id);
    if (!seen || entry.output > seen.output) into.set(id, seen ? { ...entry, at: seen.at } : entry);
  }
  return into;
}

/** A rollout reports running totals; each step is the difference to the one before. `input` excludes cached tokens. */
export function parseCodex(text: string): UsageEntry[] {
  const out: UsageEntry[] = [];
  let model = 'unknown';
  let last = { input: 0, cached: 0, output: 0 };
  for (const line of text.split('\n')) {
    if (!line.includes('"turn_context"') && !line.includes('"token_count"')) continue;
    const j = json(line), p = j?.payload;
    if (j?.type === 'turn_context' && typeof p?.model === 'string') { model = p.model; continue; }
    const t = p?.type === 'token_count' ? p.info?.total_token_usage : null;
    const at = Date.parse(j?.timestamp);
    if (!t || !Number.isFinite(at)) continue;
    const now = { input: nat(t.input_tokens), cached: nat(t.cached_input_tokens), output: nat(t.output_tokens) };
    // totals that go down started over
    const base = now.input < last.input || now.output < last.output ? { input: 0, cached: 0, output: 0 } : last;
    last = now;
    const cached = Math.max(0, now.cached - base.cached), input = Math.max(0, now.input - base.input - cached), output = now.output - base.output;
    if (input + cached + output > 0) out.push({ at, model, input, cached, cacheWrite5m: 0, cacheWrite1h: 0, output });
  }
  return out;
}

interface Found { path: string; startedAt: number }

const starts = new Map<string, number>();
function claudeSessions(root: string, worktree: string): Found[] {
  const dir = join(root, claudeDir(worktree));
  return list(dir).filter((f) => f.endsWith('.jsonl')).flatMap((f) => {
    const path = join(dir, f);
    const known = starts.get(path);
    if (known !== undefined) return [{ path, startedAt: known }];
    try {
      for (const line of head(path)) {
        const at = Date.parse(json(line)?.timestamp);
        if (!Number.isFinite(at)) continue;
        if (starts.size >= 20_000) starts.clear();
        starts.set(path, at);
        return [{ path, startedAt: at }];
      }
    } catch { /* unreadable: not matched */ }
    return [];
  });
}

/** Rollout files are filed by local date, so the days around each launch are listed. */
function codexSessions(roots: string[], launches: number[]): (Found & { cwd: string })[] {
  const days = new Set<string>();
  for (const at of launches) for (const d of [-1, 0, 1]) days.add(new Date(at + d * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '/'));
  const out: (Found & { cwd: string })[] = [];
  for (const root of roots) for (const day of days) for (const f of list(join(root, day))) {
    if (!f.startsWith('rollout-') || !f.endsWith('.jsonl')) continue;
    const path = join(root, day, f);
    try {
      const meta = json(head(path)[0] ?? '');
      const startedAt = Date.parse(meta?.payload?.timestamp);
      if (meta?.type === 'session_meta' && Number.isFinite(startedAt) && typeof meta.payload.cwd === 'string') out.push({ path, startedAt, cwd: meta.payload.cwd });
    } catch { /* unreadable: not matched */ }
  }
  return out;
}

/** One file per worker, closest start first. */
export function matchSessions(workers: WorkerRow[], sessions: (w: WorkerRow) => Found[]): Map<string, string> {
  const pairs = workers.flatMap((w) => sessions(w)
    .map((s) => ({ worker: w.id, path: s.path, delta: s.startedAt - w.launchedAt }))
    .filter((p) => p.delta >= -MATCH_BEFORE_MS && p.delta <= MATCH_AFTER_MS));
  pairs.sort((a, b) => Math.abs(a.delta) - Math.abs(b.delta) || a.path.localeCompare(b.path));
  const out = new Map<string, string>(), taken = new Set<string>();
  for (const p of pairs) if (!out.has(p.worker) && !taken.has(p.path)) { out.set(p.worker, p.path); taken.add(p.path); }
  return out;
}

const cache = new Map<string, { stamp: string; entries: UsageEntry[] }>();
function read(path: string, parse: (text: string) => UsageEntry[]): UsageEntry[] {
  try {
    const s = statSync(path);
    const stamp = `${s.mtimeMs}:${s.size}`;
    const hit = cache.get(path);
    if (hit?.stamp === stamp) return hit.entries;
    const entries = parse(readFileSync(path, 'utf8'));
    if (cache.size >= 2000) cache.clear();
    cache.set(path, { stamp, entries });
    return entries;
  } catch { return []; }
}

/** The session file and, for Claude, its subagents' files in the folder beside it. */
function entriesOf(w: WorkerRow, path: string): UsageEntry[] {
  if (w.agentKind === 'codex') return read(path, parseCodex);
  const sub = join(path.slice(0, -'.jsonl'.length), 'subagents');
  return [path, ...list(sub).filter((f) => f.endsWith('.jsonl')).map((f) => join(sub, f))]
    .flatMap((p) => read(p, (text) => [...parseClaude(text).values()]));
}

/**
 * Hourly usage of every Claude and Codex worker whose session file is found, newest workers first. It lets other work
 * run between workers; past the time budget the rest is left out and `partial` says so.
 */
export async function transcriptUsage(workers: WorkerRow[], now: number, roots: Roots = defaultRoots(), budgetMs = READ_BUDGET_MS): Promise<{ usage: HourUsage[]; matched: Set<string>; partial: boolean }> {
  const started = performance.now();
  const claude = workers.filter((w) => w.agentKind === 'claude' && w.worktree);
  const codex = workers.filter((w) => w.agentKind === 'codex' && w.worktree);
  const rollouts = codex.length ? codexSessions(roots.codex, codex.map((w) => w.launchedAt)) : [];
  const dirs = new Map<string, Found[]>();
  const files = new Map([
    ...matchSessions(claude, (w) => {
      let found = dirs.get(w.worktree!);
      if (!found) dirs.set(w.worktree!, (found = claudeSessions(roots.claude, w.worktree!)));
      return found;
    }),
    ...matchSessions(codex, (w) => rollouts.filter((r) => r.cwd === w.worktree)),
  ]);
  const rows = new Map<string, HourUsage>();
  let partial = false;
  for (const w of [...claude, ...codex].sort((a, b) => b.launchedAt - a.launchedAt)) {
    const path = files.get(w.id);
    if (!path) continue;
    if (performance.now() - started > budgetMs) { partial = true; break; }
    await new Promise((r) => setImmediate(r));
    const end = (w.closedAt ?? now) + AFTER_CLOSE_MS;
    for (const e of entriesOf(w, path)) {
      if (e.at > end) continue;
      const hour = new Date(e.at).toISOString().slice(0, 13);
      const key = `${w.id}|${hour}|${e.model}`;
      let row = rows.get(key);
      if (!row) rows.set(key, (row = { workerId: w.id, hour, model: e.model, requests: 0, input: 0, cached: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }));
      row.requests++; row.input += e.input; row.cached += e.cached; row.cacheWrite5m += e.cacheWrite5m; row.cacheWrite1h += e.cacheWrite1h; row.output += e.output;
    }
  }
  return { usage: [...rows.values()], matched: new Set(files.keys()), partial };
}

/** 0.22.1: one Claude sub-agent of a worker, from its transcript and the .meta.json Claude Code writes beside it. */
export interface SubagentInfo {
  id: string; description: string | null; model: string | null;
  /** Claude Code marks the sub-agent finished in its meta file. */
  finished: boolean;
  startedAt: number | null; lastAt: number | null;
  requests: number; input: number; cached: number; output: number;
  /** Its last text reply, unshortened (the views shorten and redact it). */
  final: string | null;
}

const subCache = new Map<string, { stamp: string; info: SubagentInfo }>();
function subagentInfo(path: string): SubagentInfo | null {
  const meta = path.replace(/\.jsonl$/, '.meta.json');
  try {
    const s = statSync(path);
    let m: any = null, ms = 'none';
    try { const x = statSync(meta); ms = `${x.mtimeMs}:${x.size}`; m = json(readFileSync(meta, 'utf8')); } catch { /* no meta file */ }
    const stamp = `${s.mtimeMs}:${s.size}|${ms}`;
    const hit = subCache.get(path);
    if (hit?.stamp === stamp) return hit.info;
    const text = readFileSync(path, 'utf8');
    let startedAt: number | null = null, lastAt: number | null = null, final: string | null = null;
    for (const line of text.split('\n')) {
      if (!line) continue;
      const j = json(line);
      const at = Date.parse(j?.timestamp);
      if (Number.isFinite(at)) { if (startedAt === null) startedAt = at; lastAt = at; }
      if (j?.type === 'assistant' && Array.isArray(j.message?.content)) {
        const t = j.message.content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text).join('\n').trim();
        if (t) final = t;
      }
    }
    const usage = [...parseClaude(text).values()];
    const info: SubagentInfo = {
      id: path.split('/').pop()!.replace(/^agent-/, '').replace(/\.jsonl$/, ''),
      description: typeof m?.description === 'string' ? m.description : null,
      model: typeof m?.model === 'string' ? m.model : usage[0]?.model ?? null,
      finished: m?.finished === true,
      startedAt, lastAt,
      requests: usage.length,
      input: usage.reduce((a, e) => a + e.input + e.cacheWrite5m + e.cacheWrite1h, 0),
      cached: usage.reduce((a, e) => a + e.cached, 0),
      output: usage.reduce((a, e) => a + e.output, 0),
      final,
    };
    if (subCache.size >= 2000) subCache.clear();
    subCache.set(path, { stamp, info });
    return info;
  } catch { return null; }
}

/** The sub-agents of one Claude session file, oldest first. */
export function subagentsIn(sessionPath: string): SubagentInfo[] {
  const dir = join(sessionPath.slice(0, -'.jsonl'.length), 'subagents');
  return list(dir).filter((f) => f.endsWith('.jsonl')).map((f) => subagentInfo(join(dir, f))).filter((x): x is SubagentInfo => x !== null)
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

/** Sub-agents per Claude worker (matched to its session file as for usage). Workers without any are left out. */
export function workerSubagents(workers: WorkerRow[], roots: Roots = defaultRoots()): Map<string, SubagentInfo[]> {
  const claude = workers.filter((w) => w.agentKind === 'claude' && w.worktree);
  const dirs = new Map<string, Found[]>();
  const files = matchSessions(claude, (w) => {
    let found = dirs.get(w.worktree!);
    if (!found) dirs.set(w.worktree!, (found = claudeSessions(roots.claude, w.worktree!)));
    return found;
  });
  const out = new Map<string, SubagentInfo[]>();
  for (const [id, path] of files) { const subs = subagentsIn(path); if (subs.length) out.set(id, subs); }
  return out;
}
