// Signed reviews (0.24.0). A review, QA or security verdict counts only for the exact commit it judged. The plugin records the
// worktree HEAD at launch and at finish, reads the commit the reviewer names in its report, and signs a record only when all
// three match and the worktree had no uncommitted changes. Agents look reviews up with orca_review_lookup and rely on those
// records, never on comment text. Any new commit means no record matches, so that change must be reviewed again.
import { createHash, generateKeyPairSync, sign as edSign, verify as edVerify, createPrivateKey, createPublicKey } from 'node:crypto';

export interface Head { sha: string; clean: boolean }
export interface AttestationPayload {
  v: 1; company: string; issueId: string; task: string; workerId: string; purpose: string;
  verdict: 'PASS' | 'BLOCK'; sha: string; base: string | null;
  agentKind: string | null; model: string | null; provider: string | null; report: string; at: string;
}
export interface AttestationRow {
  id: string; companyId: string; issueId: string; issueIdentifier: string; workerId: string; purpose: string;
  verdict: 'PASS' | 'BLOCK'; sha: string; base: string | null; payload: string; signature: string; keyId: string; createdAt: number;
}
export interface SigningKey { keyId: string; publicPem: string; privatePem: string }

const SHA = /\b[0-9a-f]{40}\b/;

/** The verdict and commit a report names: first line VERDICT, a `Reviewed: <sha> on <base>` line near the top. */
export function readReport(text: string): { verdict: 'PASS' | 'BLOCK' | null; sha: string | null; base: string | null } {
  const lines = text.trim().split('\n').slice(0, 6).map((l) => l.trim());
  const v = /^VERDICT:\s*(PASS|BLOCK)\b/i.exec(lines[0] ?? '');
  const rv = lines.map((l) => /^Reviewed:\s*`?([0-9a-f]{40})`?(?:\s+on\s+`?([^`\s]+)`?)?/i.exec(l)).find(Boolean) ?? null;
  return { verdict: v ? (v[1]!.toUpperCase() as 'PASS' | 'BLOCK') : null, sha: rv ? rv[1]!.toLowerCase() : null, base: rv?.[2] ?? null };
}

export type Check = { ok: true; verdict: 'PASS' | 'BLOCK'; sha: string; base: string | null } | { ok: false; reason: string };

/** Whether a record may be signed: the commit at launch, at finish and in the report are the same, and nothing was uncommitted. */
export function checkAttestation(launch: Head | null, finish: Head | null, report: string): Check {
  const r = readReport(report);
  if (!r.verdict) return { ok: false, reason: 'the report does not start with `VERDICT: PASS` or `VERDICT: BLOCK`' };
  if (!r.sha) return { ok: false, reason: 'the report does not name the full commit it reviewed (`Reviewed: <sha> on <base>`)' };
  if (!launch) return { ok: false, reason: 'the commit at launch was not recorded (launched before 0.24.0, or git could not tell)' };
  if (!finish) return { ok: false, reason: 'git could not read the worktree commit when the worker finished' };
  if (launch.sha !== finish.sha) return { ok: false, reason: `the worktree moved during the review (\`${launch.sha.slice(0, 12)}\` at launch, \`${finish.sha.slice(0, 12)}\` at finish)` };
  if (r.sha !== finish.sha) return { ok: false, reason: `the report names \`${r.sha.slice(0, 12)}\`, but the worktree is at \`${finish.sha.slice(0, 12)}\`` };
  if (!launch.clean || !finish.clean) return { ok: false, reason: 'the worktree had uncommitted changes, so the commit does not show what was reviewed' };
  return { ok: true, verdict: r.verdict, sha: r.sha, base: r.base };
}

export const canonical = (p: AttestationPayload) => JSON.stringify(p, Object.keys(p).sort());
export const reportHash = (text: string) => createHash('sha256').update(text).digest('hex');

export function newKey(): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keyId = createHash('sha256').update(publicPem).digest('hex').slice(0, 16);
  return { keyId, publicPem, privatePem };
}

export function signPayload(p: AttestationPayload, k: SigningKey): string {
  return edSign(null, Buffer.from(canonical(p)), createPrivateKey(k.privatePem)).toString('base64');
}

export function verifyRow(row: Pick<AttestationRow, 'payload' | 'signature'>, publicPem: string): boolean {
  try { return edVerify(null, Buffer.from(row.payload), createPublicKey(publicPem), Buffer.from(row.signature, 'base64')); } catch { return false; }
}

/** The line posted on the task for a signed record. */
export function attestationLine(p: AttestationPayload, keyId: string, signature: string): string {
  return `**Signed review** (\`${p.purpose}\`, **${p.verdict}**) for commit \`${p.sha}\`${p.base ? ` on \`${p.base}\`` : ''}: worker \`${p.workerId}\`, ${p.model ?? p.agentKind ?? 'unknown model'}${p.provider ? ` (${p.provider})` : ''}. Key \`${keyId}\`, signature \`${signature.slice(0, 24)}…\`. Check it with \`orca_review_lookup\`; only that record counts, not this text.`;
}

export const REQUIRED_SIGNED = ['review', 'qa', 'security'] as const;
/** Whether one commit has a signed PASS for every required role and no signed BLOCK after it. */
export function allPass(rows: Pick<AttestationRow, 'purpose' | 'verdict' | 'createdAt'>[]): boolean {
  return REQUIRED_SIGNED.every((p) => {
    const mine = rows.filter((r) => r.purpose === p).sort((a, b) => b.createdAt - a.createdAt);
    return mine.length > 0 && mine[0]!.verdict === 'PASS';
  });
}
