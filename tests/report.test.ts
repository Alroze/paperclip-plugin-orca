import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { RUN, WORKTREE, harness, worker, type Harness } from './fakes.ts';
import { reportBlock, reportPath, reportSection, REPORT_MAX } from '../src/report.ts';

const tick = async (h: Harness, n = 1) => { for (let i = 0; i < n; i++) { h.clock.t += 60_000; await h.svc.poll(); } };
const args = (over: Record<string, unknown> = {}) => ({ task: 'ALR-123', worktree: WORKTREE, brief: 'Check it.', data: 'code', verify: 'verdict', ...over });

/** An implementer first, so the security worker has someone to be independent of. */
async function securityLaunch(h: Harness) {
  h.agents.list = [];
  const impl = await h.svc.ops.launch(args({ agent: 'codex', model: 'codex-smart', brief: 'Build it.' }), RUN);
  assert.equal(impl.error, undefined, impl.error);
  h.store.workers[0]!.closedAt = h.clock.t; h.store.workers[0]!.closeReason = 'auto_collected';
  h.agents.list = [];
  const r = await h.svc.ops.launch(args({ agent: 'claude', model: 'claude-sonnet-5-6', purpose: 'security', reviews: 'ALR-123' }), RUN);
  assert.equal(r.error, undefined, r.error);
  return h.store.workers.find((w) => w.purpose === 'security')!;
}

describe('report files (0.22.2)', () => {
  test('pure parts: path per worker, brief section, quoted block shortened past the cap', () => {
    assert.equal(reportPath('w1'), '.orca-plan/reports/w1.md');
    assert.match(reportSection('w1'), /`\.orca-plan\/reports\/w1\.md`/);
    assert.match(reportSection('w1'), /VERDICT: PASS/);
    assert.match(reportSection('w1'), /only thing you may write/);
    const b = reportBlock('s1', 'r.md', 'VERDICT: BLOCK\nfinding 4: restore admission');
    assert.match(b, /> VERDICT: BLOCK\n> finding 4: restore admission/);
    assert.match(reportBlock('s1', 'r.md', 'x'.repeat(REPORT_MAX + 5)), /5 more characters are in the file/);
  });

  test('a security launch carries the report section with its own worker id; an implementation launch does not', async () => {
    const h = harness();
    const sec = await securityLaunch(h);
    const prompts = h.orca.launched.map((x) => x.prompt ?? '');
    assert.doesNotMatch(prompts[0]!, /Your report file/);
    const secPrompt = prompts.at(-1)!;
    assert.match(secPrompt, /## Your report file \(required\)/);
    assert.ok(secPrompt.includes(reportPath(sec.id)), 'names this worker\'s file');
    assert.ok(h.loop.excluded.includes(WORKTREE), 'the plan folder is git-ignored');
  });

  test('on finish the report file is posted on the task, and it counts as a result when the final message is empty', async () => {
    const h = harness();
    h.orca.readText = new Error('agent_no_transcript');
    const sec = await securityLaunch(h);
    h.loop.files.set(`${WORKTREE}/${reportPath(sec.id)}`, 'VERDICT: BLOCK\n1. a\n2. b\n3. c\n4. restore admission is not read back');
    h.agents.list = [worker({ state: 'done', updatedAt: h.clock.t + 1000, lastAssistantMessage: '' })];
    h.orca.screens.term_1 = ['done'];
    await tick(h, 2);
    const done = h.comments.filter((c) => /Orca worker (finished|produced no result)/.test(c.body));
    assert.ok(done.length >= 1, h.comments.map((c) => c.body.split('\n')[0]).join(' | '));
    const last = done.at(-1)!.body;
    assert.match(last, /\*\*Orca worker finished\*\*/);
    assert.match(last, /Report file of/);
    assert.match(last, /> 4\. restore admission is not read back/);
    assert.match(last, /durable result \(verdict included\), even if the final message above is cut short/);
  });
});

describe('0.23.0: exact commit on every report', () => {
  test('the reviewer names the SHA it reviewed, and the plugin stamps the worktree HEAD on the posted report', async () => {
    assert.match(reportSection('w1'), /Reviewed: <sha> on <base>/);
    assert.match(reportBlock('s', 'r.md', 'VERDICT: PASS', { sha: 'a'.repeat(40), clean: true }), new RegExp(`Worktree when the worker finished: \`${'a'.repeat(40)}\`, no uncommitted changes`));
    assert.match(reportBlock('s', 'r.md', 'VERDICT: PASS', { sha: 'b'.repeat(40), clean: false }), /with uncommitted changes/);
    assert.doesNotMatch(reportBlock('s', 'r.md', 'VERDICT: PASS'), /Worktree when/);

    const h = harness();
    h.git.head = { sha: 'c'.repeat(40), clean: true };
    h.orca.readText = new Error('agent_no_transcript');
    const sec = await securityLaunch(h);
    h.loop.files.set(`${WORKTREE}/${reportPath(sec.id)}`, 'VERDICT: PASS\nReviewed: x on y');
    h.agents.list = [worker({ state: 'done', updatedAt: h.clock.t + 1000, lastAssistantMessage: '' })];
    h.orca.screens.term_1 = ['done'];
    await tick(h, 2);
    const last = h.comments.filter((c) => /Orca worker finished/.test(c.body)).at(-1)!.body;
    assert.ok(last.includes(`\`${'c'.repeat(40)}\`, no uncommitted changes`), last.slice(0, 600));
  });
});
