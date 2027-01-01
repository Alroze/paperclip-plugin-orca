import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCli } from '../src/cli.ts';
import { makeGit, type GitRun } from '../src/git.ts';
import { DEFAULTS } from '../src/config.ts';

const ok = (result: unknown) => JSON.stringify({ ok: true, result });
function cliWith(reply: (args: string[]) => string) {
  const calls: string[][] = [];
  const cli = makeCli(DEFAULTS, async (_f, args, env) => { assert.equal(env.HOME, '/home/paperclip'); assert.equal(env.XDG_CONFIG_HOME, '/home/paperclip/.config'); calls.push(args); return reply(args); });
  return { cli, calls };
}

test('commands and result fields each tool depends on', async () => {
  const { cli, calls } = cliWith((a) => {
    const k = a.slice(0, 2).join(' ');
    if (k === 'worktree create') return ok({ worktree: { path: '/wt/x', branch: 'refs/heads/x' } });
    if (k === 'agent launch') return ok({ launch: { operationId: 'op', outcome: { kind: 'terminal', handle: 'term_9' } } });
    if (k === 'agent read') return ok({ entries: [{ kind: 'message', role: 'assistant', text: 'one' }, { kind: 'message', role: 'system', text: 'Context compacted' }, { kind: 'message', role: 'assistant', text: 'two' }] });
    if (k === 'terminal list') return ok({ terminals: [{ handle: 'term_1', tabId: 't', leafId: 'l', worktreePath: '/wt/x' }] });
    if (k === 'worktree list') return ok({ worktrees: [{ path: '/wt/x', branch: 'refs/heads/x', displayName: 'x', repoId: 'r' }] });
    return ok({});
  });
  assert.deepEqual(await cli.worktreeCreate({ repo: 'paperclip', name: 'x', base: 'main' }), { path: '/wt/x', branch: 'refs/heads/x' });
  assert.deepEqual(calls[0], ['worktree', 'create', '--repo', 'name:paperclip', '--name', 'x', '--no-parent', '--base-branch', 'main', '--json']);
  const l = await cli.launch({ agent: 'claude', model: 'claude-sonnet-5-6', worktree: '/wt/x', prompt: 'hi' });
  assert.equal(l.handle, 'term_9');
  assert.deepEqual(calls[1], ['agent', 'launch', '--agent', 'claude', '--model', 'claude-sonnet-5-6', '--surface', 'terminal', '--environment', 'local', '--worktree', 'path:/wt/x', '--prompt', 'hi', '--json']);
  assert.equal(await cli.read('s1'), 'two');
  assert.equal((await cli.terminals())[0]!.handle, 'term_1');
  assert.deepEqual(calls.at(-1), ['terminal', 'list', '--limit', '10000', '--json'], 'past Orca\'s 200-row default');
  assert.equal((await cli.worktrees())[0]!.displayName, 'x');
  await cli.closeTerminal('term_1');
  assert.deepEqual(calls.at(-1), ['terminal', 'close', '--terminal', 'term_1', '--tab', '--json']);
  await cli.worktreeRemove('/wt/x');
  assert.deepEqual(calls.at(-1), ['worktree', 'rm', '--worktree', 'path:/wt/x', '--json'], 'never --force, never --delete-branch');
  await cli.send({ handle: 'term_1', session: 's', subject: 'Sub', text: 'body\n  more' });
  assert.deepEqual(calls.at(-1), ['terminal', 'send', '--terminal', 'term_1', '--text', 'body more', '--enter', '--json'], 'typed into the worker terminal as one line; orchestration send needs a sender terminal');
  await cli.send({ handle: null, session: 's', subject: 'Sub', text: 'body' });
  assert.deepEqual(calls.at(-1), ['agent', 'send', 's', 'body', '--json']);
});

test('read falls back to agent show for OpenCode (no transcript), and an error reply throws', async () => {
  const { cli } = cliWith((a) => a[1] === 'read' ? JSON.stringify({ ok: false, error: { message: 'agent_no_transcript' } }) : ok({ places: [{ lastAssistantMessage: 'from show' }] }));
  assert.equal(await cli.read('s'), 'from show');
  const bad = cliWith(() => JSON.stringify({ ok: false, error: { message: 'boom' } }));
  await assert.rejects(bad.cli.closeTerminal('t'), /boom/);
});

function gitWith(map: Record<string, { code: number; stdout?: string }>) {
  const run: GitRun = async (args) => { const k = args.join(' '); const r = map[k]; if (!r) throw new Error(`unexpected git ${k}`); return { code: r.code, stdout: r.stdout ?? '' }; };
  return makeGit(run);
}
const linked = { 'rev-parse --git-dir': { code: 0, stdout: '/r/.git/worktrees/x\n' }, 'rev-parse --git-common-dir': { code: 0, stdout: '/r/.git\n' }, 'symbolic-ref -q --short HEAD': { code: 0, stdout: 'alr744\n' } };

test('git: clean means empty porcelain output', async () => {
  assert.equal(await gitWith({ 'status --porcelain --untracked-files=all': { code: 0, stdout: '' } }).isClean('/x'), true);
  assert.equal(await gitWith({ 'status --porcelain --untracked-files=all': { code: 0, stdout: '?? new.txt\n' } }).isClean('/x'), false);
  await assert.rejects(gitWith({ 'status --porcelain --untracked-files=all': { code: 128, stdout: 'fatal' } }).isClean('/x'), /exited 128/);
});

test('git: merged means HEAD is an ancestor of main (local or origin), tried main then master', async () => {
  const g = gitWith({ ...linked, 'rev-parse --verify -q refs/heads/main': { code: 1 }, 'rev-parse --verify -q refs/remotes/origin/main': { code: 0 }, 'merge-base --is-ancestor HEAD refs/remotes/origin/main': { code: 0 } });
  assert.deepEqual(await g.mergedIntoMain('/x', ['main', 'master']), { merged: true, into: 'origin/main' });
  const notMerged = gitWith({ ...linked, 'rev-parse --verify -q refs/heads/main': { code: 0 }, 'merge-base --is-ancestor HEAD refs/heads/main': { code: 1 }, 'rev-parse --verify -q refs/remotes/origin/main': { code: 1 } });
  assert.equal((await notMerged.mergedIntoMain('/x', ['main'])).merged, false);
  const none = gitWith({ ...linked, 'rev-parse --verify -q refs/heads/main': { code: 1 }, 'rev-parse --verify -q refs/remotes/origin/main': { code: 1 } });
  await assert.rejects(none.mergedIntoMain('/x', ['main']), /none of main/);
});

test('git: the main checkout, a detached HEAD and the main branch itself are never merged work', async () => {
  const same = { 'rev-parse --git-dir': { code: 0, stdout: '.git\n' }, 'rev-parse --git-common-dir': { code: 0, stdout: '.git\n' } };
  assert.match((await gitWith(same).mergedIntoMain('/x', ['main'])).reason!, /main checkout/);
  assert.match((await gitWith({ ...linked, 'symbolic-ref -q --short HEAD': { code: 1 } }).mergedIntoMain('/x', ['main'])).reason!, /detached/);
  assert.match((await gitWith({ ...linked, 'symbolic-ref -q --short HEAD': { code: 0, stdout: 'main\n' } }).mergedIntoMain('/x', ['main'])).reason!, /on main itself/);
});
