// Report files (0.22.2): review, QA and security workers write their whole report to a git-ignored file in the worktree, and
// the plugin posts it on the task when the worker finishes. A final message cut short, or a transcript Orca no longer has,
// then loses nothing.
import { PLAN_DIR } from './loop.ts';

export const REPORT_DIR = `${PLAN_DIR}/reports`;
/** Most characters of one report kept in the comment; the rest stays in the file. */
export const REPORT_MAX = 40_000;
export const JUDGING = new Set(['review', 'qa', 'security']);

export const reportPath = (workerId: string) => `${REPORT_DIR}/${workerId}.md`;

/** The brief section of a judging worker. */
export function reportSection(workerId: string): string {
  const p = reportPath(workerId);
  return [
    `## Your report file (required)`,
    `Write your complete report to \`${p}\` in this worktree. Create the folder. It is git-ignored; never commit it. This file is the only thing you may write; everything else stays read-only.`,
    `Start it with one line: \`VERDICT: PASS\` or \`VERDICT: BLOCK\`. The second line gives the full SHA you reviewed and its base (\`Reviewed: <sha> on <base>\`). Then list every finding: file and line, what is wrong, whether it blocks, and the evidence (tests or commands you ran and their result). Write it as you go and complete it before your final message.`,
    `The plugin posts this file on the task when you finish, so the verdict survives even if your final message is cut short. Keep the final message short: the verdict and a pointer to the file.`,
  ].join('\n');
}

/** The comment block for one report: quoted, shortened past REPORT_MAX. */
export function reportBlock(session: string, rel: string, text: string, head?: { sha: string; clean: boolean } | null): string {
  const t = text.trim();
  const stamp = head ? `\nWorktree when the worker finished: \`${head.sha}\`${head.clean ? ', no uncommitted changes' : ', **with uncommitted changes**'} (recorded by the plugin).` : '';
  const body = t.length > REPORT_MAX ? `${t.slice(0, REPORT_MAX)}\n[… ${t.length - REPORT_MAX} more characters are in the file]` : t;
  return `\n**Report file of \`${session}\`** (\`${rel}\`; the durable result, verdict included):${stamp}\n${body.split('\n').map((l) => `> ${l}`).join('\n')}`;
}
