import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { RUN, WORKTREE, harness, worker, type Harness } from './fakes.ts';
import { allPass, checkAttestation, newKey, readReport, signPayload, verifyRow, canonical, type AttestationPayload } from '../src/attest.ts';
import { reportPath } from '../src/report.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const clean = (sha: string) => ({ sha, clean: true });
const tick = async (h: Harness, n = 1) => { for (let i = 0; i < n; i++) { h.clock.t += 60_000; await h.svc.poll(); } };
const args = (over: Record<string, unknown> = {}) => ({ task: 'ALR-123', worktree: WORKTREE, brief: 'Check it.', data: 'code', verify: 'verdict', ...over });

async function judge(h: Harness, purpose: 'review' | 'qa' | 'security') {
  h.agents.list = [];
  if (!h.store.workers.some((w) => w.purpose === 'implement')) {
    const impl = await h.svc.ops.launch(args({ agent: 'codex', model: 'codex-smart', brief: 'Build it.' }), RUN);
    assert.equal(impl.error, undefined, impl.error);
    h.store.workers[0]!.closedAt = h.clock.t; h.store.workers[0]!.closeReason = 'auto_collected';
    h.agents.list = [];
  }
  const r = await h.svc.ops.launch(args({ agent: 'claude', model: 'claude-sonnet-5-6', purpose, reviews: 'ALR-123' }), RUN);
  assert.equal(r.error, undefined, r.error);
  return h.store.workers.filter((w) => w.purpose === purpose).at(-1)!;
}
async function finishWith(h: Harness, id: string, report: string) {
  h.orca.readText = new Error('agent_no_transcript');
  h.loop.files.set(`${WORKTREE}/${reportPath(id)}`, report);
  h.agents.list = [worker({ state: 'done', updatedAt: h.clock.t + 1000, lastAssistantMessage: '' })];
  h.orca.screens.term_1 = ['done'];
  await tick(h, 2);
  h.store.workers.find((w) => w.id === id)!.closedAt = h.clock.t;
}

describe('signed reviews (0.24.0): pure parts', () => {
  test('reads the verdict and the reviewed commit', () => {
    assert.deepEqual(readReport(`VERDICT: PASS\nReviewed: ${A} on main`), { verdict: 'PASS', sha: A, base: 'main' });
    assert.deepEqual(readReport('VERDICT: BLOCK\nno sha'), { verdict: 'BLOCK', sha: null, base: null });
    assert.equal(readReport('looks fine').verdict, null);
  });
  test('signs only when launch, finish and report agree and nothing was uncommitted', () => {
    const rep = `VERDICT: PASS\nReviewed: ${A} on main`;
    assert.equal(checkAttestation(clean(A), clean(A), rep).ok, true);
    assert.match((checkAttestation(clean(A), clean(B), rep) as { reason: string }).reason, /moved during the review/);
    assert.match((checkAttestation(clean(B), clean(B), rep) as { reason: string }).reason, /report names/);
    assert.match((checkAttestation({ sha: A, clean: false }, clean(A), rep) as { reason: string }).reason, /uncommitted/);
    assert.match((checkAttestation(null, clean(A), rep) as { reason: string }).reason, /at launch was not recorded/);
    assert.match((checkAttestation(clean(A), clean(A), 'VERDICT: PASS') as { reason: string }).reason, /full commit/);
  });
  test('signature verifies, and any change to the record breaks it', () => {
    const k = newKey();
    const p: AttestationPayload = { v: 1, company: 'c', issueId: 'i', task: 'ALR-1', workerId: 'w', purpose: 'security', verdict: 'PASS', sha: A, base: 'main', agentKind: 'claude', model: 'm', provider: 'anthropic', report: 'h', at: 'now' };
    const sig = signPayload(p, k);
    assert.equal(verifyRow({ payload: canonical(p), signature: sig }, k.publicPem), true);
    assert.equal(verifyRow({ payload: canonical({ ...p, verdict: 'BLOCK' }), signature: sig }, k.publicPem), false);
    assert.equal(verifyRow({ payload: canonical({ ...p, sha: B }), signature: sig }, k.publicPem), false);
    assert.equal(verifyRow({ payload: canonical(p), signature: sig }, newKey().publicPem), false);
  });
  test('all three roles need a signed PASS; the newest record per role counts', () => {
    assert.equal(allPass([{ purpose: 'review', verdict: 'PASS', createdAt: 1 }, { purpose: 'qa', verdict: 'PASS', createdAt: 1 }]), false);
    assert.equal(allPass([{ purpose: 'review', verdict: 'PASS', createdAt: 1 }, { purpose: 'qa', verdict: 'PASS', createdAt: 1 }, { purpose: 'security', verdict: 'PASS', createdAt: 1 }]), true);
    assert.equal(allPass([{ purpose: 'review', verdict: 'PASS', createdAt: 1 }, { purpose: 'qa', verdict: 'PASS', createdAt: 1 }, { purpose: 'security', verdict: 'PASS', createdAt: 1 }, { purpose: 'security', verdict: 'BLOCK', createdAt: 2 }]), false);
  });
});

describe('signed reviews (0.24.0): in the service', () => {
  test('a matching report is signed, posted, and found by orca_review_lookup; a new commit finds nothing', async () => {
    const h = harness();
    h.git.head = clean(A);
    const sec = await judge(h, 'security');
    await finishWith(h, sec.id, `VERDICT: PASS\nReviewed: ${A} on main\n1. ok`);
    const body = h.comments.filter((c) => /Orca worker finished/.test(c.body)).at(-1)!.body;
    assert.match(body, /\*\*Signed review\*\* \(`security`, \*\*PASS\*\*\) for commit `a{40}`/);
    assert.equal(h.store.attestations.length, 1);
    const found = await h.svc.reviewLookup({ task: 'ALR-123', sha: A }, RUN);
    assert.match(found.content!, /1 valid record/);
    assert.match(found.content!, /security PASS/);
    assert.equal((found.data as { records: { signatureValid: boolean }[] }).records[0]!.signatureValid, true);
    const none = await h.svc.reviewLookup({ task: 'ALR-123', sha: B }, RUN);
    assert.match(none.content!, /No signed review/);
  });

  test('a report naming another commit is posted but not signed', async () => {
    const h = harness();
    h.git.head = clean(A);
    const sec = await judge(h, 'security');
    await finishWith(h, sec.id, `VERDICT: PASS\nReviewed: ${B} on main`);
    const body = h.comments.filter((c) => /Orca worker finished/.test(c.body)).at(-1)!.body;
    assert.match(body, /\*\*Not signed:\*\* the report names/);
    assert.equal(h.store.attestations.length, 0);
  });

  test('when review, QA and security are all signed PASS on one commit the assignee is told once to push it', async () => {
    const h = harness();
    h.git.head = clean(A);
    for (const p of ['review', 'qa', 'security'] as const) {
      const w = await judge(h, p);
      await finishWith(h, w.id, `VERDICT: PASS\nReviewed: ${A} on main`);
    }
    const notes = h.comments.filter((c) => /All three reviews signed PASS/.test(c.body));
    assert.equal(notes.length, 1, h.comments.map((c) => c.body.split('\n')[0]).join(' | '));
    assert.equal(h.wakes.filter((w) => w.reason === 'orca_signed_pass_all').length, 1);
  });
});
