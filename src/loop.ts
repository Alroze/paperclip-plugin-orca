// Check loop (0.19.0): an implementation worker launched with `loop` is not done until its checks pass. When it finishes, the
// plugin runs the checks in its worktree. Green: the auto-review (if any) starts. Red: a fresh worker session is launched in
// the same worktree with the same brief plus the failing output, up to maxRounds. State lives in the worktree and the task
// (plan file, commits, tests), not in a model's context, so small models get a short fresh context each round.
import { execFile } from 'node:child_process';

export interface LoopSpec {
  /** Open plan items after the previous green round; the same count again means the boxes were not ticked. */
  lastOpen?: number;
  /** Shell command run in the worktree; exit 0 = pass. */
  checks: string;
  maxRounds: number;
  /** 1-based round of the worker that carries this spec. */
  round: number;
  timeoutMinutes: number;
  /** Plan file (relative to the worktree) with the micro-task checklist. */
  plan: string;
  /** The brief of round 1, without the loop sections; later rounds reuse it. */
  brief: string;
  /** plan: a planning worker writes the plan file; planReview: an independent reviewer (other model and provider) checks and
   *  fixes it; build: implementation rounds work through it. */
  phase: 'plan' | 'planReview' | 'build';
  /** 1-based planning attempt of a plan-phase worker. */
  planRound: number;
  /** pending: worker running; checking: checks started at checkingAt; done: no further action. */
  state: 'pending' | 'checking' | 'done';
  /** How this worker's loop step ended (0.19.1): next (handed to the next step), green, stopped, launch_failed, task_closed. */
  outcome?: string;
  /** One line about that step: the checks result, or why it stopped. */
  note?: string;
  checkingAt: number | null;
}

export const LOOP_DEFAULT_ROUNDS = 4;
export const LOOP_MAX_ROUNDS = 6;
export const LOOP_DEFAULT_TIMEOUT_MIN = 15;
export const LOOP_MAX_TIMEOUT_MIN = 30;
/** A check started longer ago than this with no live job (plugin restart) is run again. */
export const LOOP_STALE_MS = 45 * 60_000;
const OUTPUT_TAIL = 6000;
/** Planning attempts before the task goes back to its assignee. */
export const PLAN_ROUNDS = 2;
/** Plan files live here inside the worktree; the folder is added to the repository's info/exclude so it is never committed. */
export const PLAN_DIR = '.orca-plan';
/** Heading the plan reviewer adds; a plan that has it is not reviewed again. */
export const PLAN_REVIEW_MARK = '## Plan review';
export const planReviewed = (text: string | null) => !!text && text.includes(PLAN_REVIEW_MARK);
export const defaultPlanPath = (task: string) => `${PLAN_DIR}/${task.replace(/[^A-Za-z0-9_-]/g, '_')}.md`;

export interface ChecksResult { ok: boolean; code: number | null; output: string; timedOut: boolean }
export type ChecksRun = (cmd: string, cwd: string, timeoutMs: number) => Promise<ChecksResult>;

export const realChecks: ChecksRun = (cmd, cwd, timeoutMs) =>
  new Promise((resolve) => {
    const home = process.env.HOME ?? '/home/paperclip';
    const env = { ...process.env, HOME: home, CI: '1', FORCE_COLOR: '0', PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin` };
    execFile('bash', ['-lc', cmd], { cwd, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', env }, (e, stdout, stderr) => {
      const output = `${stdout ?? ''}${stderr ? `\n${stderr}` : ''}`;
      if (!e) return resolve({ ok: true, code: 0, output, timedOut: false });
      const x = e as { code?: unknown; killed?: boolean; signal?: string };
      resolve({ ok: false, code: typeof x.code === 'number' ? x.code : null, output: output || String(e.message), timedOut: !!x.killed || x.signal === 'SIGKILL' });
    });
  });

export function tail(s: string, n = OUTPUT_TAIL): string {
  const t = s.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  return t.length <= n ? t : `…${t.slice(t.length - n)}`;
}

/** Validates the launch parameter. Returns the spec for round 1, or an error. */
export function parseLoop(raw: unknown, brief: string, task: string): LoopSpec | { error: string } {
  if (typeof raw !== 'object' || raw === null) return { error: 'loop must be an object with checks (and optionally maxRounds, timeoutMinutes, plan).' };
  const r = raw as Record<string, unknown>;
  const checks = typeof r.checks === 'string' ? r.checks.trim() : '';
  if (!checks) return { error: 'loop.checks is required: the shell command that must pass in the worktree (for example the focused tests, type check and lint).' };
  if (checks.length > 2000) return { error: 'loop.checks is too long (2000 characters at most).' };
  const num = (v: unknown, d: number, lo: number, hi: number, name: string): number | { error: string } => {
    if (v === undefined || v === null) return d;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) return { error: `loop.${name} must be a whole number from ${lo} to ${hi}.` };
    return v;
  };
  const maxRounds = num(r.maxRounds, LOOP_DEFAULT_ROUNDS, 1, LOOP_MAX_ROUNDS, 'maxRounds');
  if (typeof maxRounds !== 'number') return maxRounds;
  const timeoutMinutes = num(r.timeoutMinutes, LOOP_DEFAULT_TIMEOUT_MIN, 1, LOOP_MAX_TIMEOUT_MIN, 'timeoutMinutes');
  if (typeof timeoutMinutes !== 'number') return timeoutMinutes;
  const plan = typeof r.plan === 'string' && r.plan.trim() ? r.plan.trim() : defaultPlanPath(task);
  if (plan.startsWith('/') || plan.split('/').includes('..')) return { error: 'loop.plan must be a path inside the worktree (relative, no "..").' };
  return { checks, maxRounds, round: 1, timeoutMinutes, plan, brief, phase: 'build', planRound: 1, state: 'pending', checkingAt: null };
}

export function readLoop(saved: string | null): LoopSpec | null {
  if (!saved) return null;
  try { const x = JSON.parse(saved) as LoopSpec; return x && typeof x.checks === 'string' ? x : null; } catch { return null; }
}

/** The loop section every round's brief ends with. */
export function loopSection(l: LoopSpec): string {
  return [
    `## Checks (round ${l.round} of ${l.maxRounds})`,
    `Work from the plan in \`${l.plan}\` (it is not committed; keep it that way): take the unchecked items in order, one at a time. For each item write or update its tests first, make them pass, commit, then tick the item. Add a one-line note under an item if something was left out. Do not work outside the plan; if the plan is wrong, write a note at the top of it and stop.`,
    `Ticking matters: the plan file is git-ignored on purpose, but edit it anyway. Change \`- [ ]\` to \`- [x]\` for every item you finished, including items an earlier round already did. The loop counts only ticked items, so unticked work gets sent back.`,
    `Before you finish, run this in the worktree and fix what fails until it passes:`,
    '```', l.checks, '```',
    `Commit your work locally (do not push). When you finish, the plugin runs the same command; if it fails, a fresh session continues from your commits with the failing output.`,
  ].filter(Boolean).join('\n');
}

/** The brief of the next round: the original brief, what failed, and the loop section. */
export function nextRoundBrief(l: LoopSpec, r: ChecksResult): string {
  const next = { ...l, round: l.round + 1 };
  return [
    l.brief,
    '',
    `## What the previous round left failing`,
    `A previous session worked on this in the same worktree (see \`git log\` and the plan). The checks ${r.timedOut ? `timed out after ${l.timeoutMinutes} minutes` : `exited ${r.code ?? '?'}`}. Last part of the output:`,
    '```', tail(r.output), '```',
    `Fix what this output shows first; do not redo work that is already committed and passing.`,
    '',
    loopSection(next),
  ].join('\n');
}

export function checksLine(l: LoopSpec, r: ChecksResult): string {
  return r.ok ? `checks passed in round ${l.round} of ${l.maxRounds}` : r.timedOut ? `checks timed out after ${l.timeoutMinutes} min in round ${l.round} of ${l.maxRounds}` : `checks failed (exit ${r.code ?? '?'}) in round ${l.round} of ${l.maxRounds}`;
}

/** Counts checklist items in a plan file. */
export function planItems(text: string | null): { total: number; open: number } {
  if (!text) return { total: 0, open: 0 };
  const all = text.match(/^\s*[-*] \[[ xX]\]/gm) ?? [];
  const open = text.match(/^\s*[-*] \[ \]/gm) ?? [];
  return { total: all.length, open: open.length };
}

/** The brief of a planning worker: the spec (the original brief), how to write the plan, nothing else changed. */
export function planBrief(l: LoopSpec, previousProblem?: string): string {
  return [
    `# Planning only: write the implementation plan, change no code`,
    `You are the planner for the implementation described under "Specification". Smaller models will implement your plan one item per short session, with a fresh context each time, so every item must be complete on its own.`,
    '',
    `1. Read the specification and study the code it touches (use \`code-graph\` if it is available, then read the files). Check what already exists; never plan work that is already done.`,
    `2. Write the plan to \`${l.plan}\` in the worktree (create the folder; do not commit it). Format:`,
    `   - A short "Goal" and "Out of scope" section.`,
    `   - A checklist, in dependency order, with one \`- [ ]\` line per item. Each item is small (one function, one file or one test group; about 30 minutes of work) and says: the exact files it may touch, the exact names and types to add or change, the tests that prove it (file and test names, with the cases to cover, including failure and edge cases), and "done when" in one line.`,
    `   - Put the tests before the code that makes them pass, or in the same item.`,
    `   - End with the check command every item must keep green: \`${l.checks}\`.`,
    `3. Do not change any other file. Do not commit, push or install anything.`,
    previousProblem ? `\n## Your previous attempt\n${previousProblem}` : null,
    '',
    `## Specification`,
    l.brief,
  ].filter((x) => x !== null).join('\n');
}

export interface LoopFiles {
  /** File text, or null when it does not exist or cannot be read. */
  read(path: string): Promise<string | null>;
  /** Adds `dir/` to the repository's info/exclude (shared by all its worktrees) so plan files are never committed. */
  exclude(worktree: string, dir: string): Promise<void>;
}

export const realFiles: LoopFiles = {
  async read(path) {
    const { readFile } = await import('node:fs/promises');
    try { return await readFile(path, 'utf8'); } catch { return null; }
  },
  async exclude(worktree, dir) {
    const { readFile, appendFile, mkdir } = await import('node:fs/promises');
    const { join, resolve, dirname } = await import('node:path');
    // A linked worktree's .git is a file "gitdir: <repo>/.git/worktrees/<name>"; its commondir file points at the shared .git.
    let gitDir = join(worktree, '.git');
    const head = await readFile(gitDir, 'utf8').catch(() => null);
    if (head && head.startsWith('gitdir:')) {
      gitDir = resolve(worktree, head.slice(7).trim());
      const common = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => null);
      if (common) gitDir = resolve(gitDir, common.trim());
    }
    const file = join(gitDir, 'info', 'exclude');
    const cur = await readFile(file, 'utf8').catch(() => '');
    const line = `/${dir}/`;
    if (cur.split('\n').some((l) => l.trim() === line)) return;
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}${line}\n`);
  },
};

/** The brief of the plan reviewer: check the plan against the spec and the code, fix it in place, change no code. */
export function planReviewBrief(l: LoopSpec): string {
  return [
    `# Plan review only: check and fix the implementation plan, change no code`,
    `Another model wrote the plan in \`${l.plan}\` for the implementation described under "Specification". Smaller models will implement it one item per short session with a fresh context, so gaps in the plan become bugs. Your job is to find and fix them before any code is written.`,
    '',
    `1. Read the specification, then the plan, then the code the plan touches (use \`code-graph\` if it is available).`,
    `2. Look for: requirements in the specification that no item covers; items that assume code, names or types that do not exist (or miss ones that do); wrong order or hidden dependencies; items too big for one short session; missing or weak tests (failure, edge, security and cancellation cases); files touched that are out of scope; "done when" lines that cannot be checked.`,
    `3. Fix the plan file directly: rewrite, split, reorder or add \`- [ ]\` items. Keep items already ticked \`- [x]\` as they are.`,
    `4. Add this section at the top of the plan: \`${PLAN_REVIEW_MARK}\`, then one line per problem you found and what you changed. If the plan was fine, say so in one line.`,
    `5. Do not change any other file. Do not commit, push or install anything. The check command the plan must keep green: \`${l.checks}\`.`,
    '',
    `## Specification`,
    l.brief,
  ].join('\n');
}
