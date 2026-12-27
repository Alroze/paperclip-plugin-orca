// Did a finished worker produce a result? Pure rules over what Orca shows when the watch fires. No I/O.
//
// OpenCode workers have no transcript Orca can read (`agent read` answers agent_no_transcript), and when OmniRoute refuses
// the request (HTTP 503 "at concurrency capacity", 429, quota) OpenCode ends the turn: Orca reports the session `done`,
// with an empty last message or the last progress line ("Let me check X:"). The only place the failure shows is the
// worker's terminal: its rendered screen ends with an "Error: ..." block right above the footer. A worker counts as failed
// when that screen ends with an error block (provider_error when the text names a provider/capacity failure), or when it
// left nothing readable at all (no last message and no transcript: no_result).

export type FailureReason = 'provider_error' | 'no_result';
/** Worker close reasons that mean "finished without a usable result". They free the lane and are not counted as work done. */
export const FAILED_REASONS: ReadonlySet<string> = new Set<FailureReason>(['provider_error', 'no_result']);
export const isFailedReason = (r: string | null | undefined): boolean => !!r && FAILED_REASONS.has(r);

export interface Failure { reason: FailureReason; detail: string }

/** Provider-side failures: capacity, rate limits, quota, overload, 5xx from the gateway. */
export const PROVIDER_ERROR = /HTTP\s*(429|5\d\d)\b|\b(429|502|503|504|529)\b.*\b(error|status|capacity|unavailable|overloaded)\b|concurrency capacity|at capacity|rate[ -]?limit|too many requests|quota|overloaded|service unavailable|upstream (error|unavailable|connect|capacity)|insufficient[_ ]credits/i;
const ERROR_START = /^\s*(?:[✗×!]\s*)?(?:API\s+)?Error\b[:\s]/;
/** Screen lines that are TUI chrome, not output: blanks, prompt box, borders, status bar, the "<agent> · <model> · 1m 25s" footer. */
export function isChrome(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^[┃╹╻▀▄│╰╭╮╯─━]/.test(t)) return true;
  if (/ctrl\+p commands|shift\+tab|esc interrupt|tab agents/i.test(t)) return true;
  if (/^\S.*\s·\s.*\s·\s\d+(h|m|s)\b/.test(t)) return true;
  if (/^•\s*New session\b/.test(t)) return true;
  return false;
}

/**
 * The error a terminal screen ends with, or null. The error block starts at the last line that begins with "Error" and runs
 * to the next blank or chrome line; after it only chrome may follow (otherwise the worker went on after the error).
 */
export function finalError(lines: string[]): string | null {
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (ERROR_START.test(lines[i]!)) { start = i; break; }
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !isChrome(lines[end]!)) end++;
  if (!lines.slice(end).every(isChrome)) return null;
  return lines.slice(start, end).map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').trim();
}

/** A last message that is a progress step ("Now let me read X:"), not a final report. Used for wording only. */
export const looksLikeProgress = (msg: string | null | undefined): boolean => {
  const t = (msg ?? '').trim();
  return !!t && t.length < 300 && /:$/.test(t);
};

/**
 * Classifies one finished (`done`) worker.
 *  - screen: the rendered terminal lines, or null when no terminal could be read (chats, closed terminals).
 *  - readable: what `orca agent read`/`agent show` returned, or null when nothing could be read.
 */
export function classify(lastMessage: string | null | undefined, screen: string[] | null, readable: string | null): Failure | null {
  const err = screen ? finalError(screen) : null;
  if (err) return { reason: PROVIDER_ERROR.test(err) ? 'provider_error' : 'no_result', detail: err.slice(0, 600) };
  const last = (lastMessage ?? '').trim();
  if (!last && !(readable ?? '').trim()) return { reason: 'no_result', detail: 'Orca has no final message and no transcript for this worker.' };
  return null;
}

/** The text agents see for a failure, in the wake comment and in orca_worker_read. */
export function failureHead(f: Pick<Failure, 'reason'>): string {
  return f.reason === 'provider_error' ? 'worker produced no result — provider capacity error' : 'worker produced no result';
}
export const RELAUNCH_TEXT = 'This is not a review, QA or development result. Relaunch with `orca_worker_launch` (leave `agent` and `model` out; the lane picker will choose), or wait and relaunch later if every lane hits the same error. The worker is closed and its lane is free.';
