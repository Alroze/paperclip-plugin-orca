import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, parseSettings } from '../src/config.ts';
import { RUN, harness, worker, type Harness } from './fakes.ts';

const ROOT = '/home/paperclip/orca/workspaces';
const HOUR = 3_600_000;
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** A finished terminal session in its own worktree, old enough to be swept. */
function old(h: Harness, n: number, over: Record<string, unknown> = {}) {
  return worker({ orcaSessionId: sid(n), state: 'done', updatedAt: h.clock.t - 7 * HOUR, title: `task ${n}`, paneKey: `tab${n}:leaf${n}`, workspace: `w${n}`, worktreeId: `r::${ROOT}/repo/w${n}`, ...over });
}
function setup(over: Record<string, unknown> = {}, ...agents: ((h: Harness) => ReturnType<typeof worker>)[]) {
  const h = harness({ autoCloseUntrackedSessions: true, ...over });
  h.agents.list = agents.map((f) => f(h));
  h.orca.terminals = [1, 2, 3, 4, 5].map((n) => ({ handle: `term_${n}`, tabId: `tab${n}`, leafId: `leaf${n}`, worktreePath: `${ROOT}/repo/w${n}` }));
  return h;
}
const sweep = async (h: Harness) => { await h.svc.poll(); return h.orca.closed; };
const skipped = async (h: Harness) => (await h.svc.ops.sweepUntracked(h.agents.list as never, h.settings, { dry: true })).skipped.map((x) => x.reason);

describe('untracked session sweep', () => {
  test('closes a done, idle, clean, untracked terminal session, logs it, posts no comment', async () => {
    const h = setup({}, (x) => old(x, 1));
    assert.deepEqual(await sweep(h), ['term_1']);
    assert.ok(h.logs.some((l) => l.m === 'untracked session closed'));
    assert.equal(h.comments.length, 0);
    assert.equal(h.orca.removed.length, 0, 'never removes worktrees');
  });
  test('rule 1: only done sessions older than the setting; never working, blocked, waiting or unknown', async () => {
    for (const state of ['working', 'blocked', 'waiting', 'weird']) {
      const h = setup({}, (x) => old(x, 1, { state }));
      assert.deepEqual(await sweep(h), [], state);
    }
    const young = setup({}, (x) => old(x, 1, { updatedAt: x.clock.t - 5 * HOUR }));
    assert.deepEqual(await sweep(young), []);
    assert.match((await skipped(young))[0]!, /less than 6h/);
    const setting = setup({ untrackedCloseAfterHours: 4 }, (x) => old(x, 1, { updatedAt: x.clock.t - 5 * HOUR }));
    assert.deepEqual(await sweep(setting), ['term_1']);
    const noTime = setup({}, (x) => old(x, 1, { updatedAt: undefined }));
    assert.deepEqual(await sweep(noTime), []);
  });
  test('rule 2: only worktrees under a workspace root, never a main checkout or elsewhere', async () => {
    const h = setup({}, (x) => old(x, 1, { worktreeId: 'r::/home/paperclip/orca/repos/KippiOwl' }), (x) => old(x, 2, { worktreeId: 'r::/home/paperclip/orca/workspacesX/a' }), (x) => old(x, 3, { worktreeId: undefined }));
    assert.deepEqual(await sweep(h), []);
    const custom = setup({ workspaceRoots: ['/elsewhere/'] }, (x) => old(x, 1, { worktreeId: 'r::/elsewhere/a' }));
    assert.deepEqual(await sweep(custom), ['term_1']);
  });
  test('rule 3: role bots and kept patterns (case-insensitive), and sessions sharing a worktree with a live one', async () => {
    const h = setup({}, (x) => old(x, 1, { title: 'Bot:CEO' }), (x) => old(x, 2, { worktreeId: `r::${ROOT}/orca-healthcheck/hc-codex` }), (x) => old(x, 3, { paneKey: 'tab3:leaf3 bot:qa' }));
    assert.deepEqual(await sweep(h), []);
    assert.deepEqual((await skipped(h)).map((r) => r.replace(/"[^"]*"/, '"x"')), Array(3).fill('kept (matches "x")'));
    const shared = setup({}, (x) => old(x, 1, { worktreeId: `r::${ROOT}/repo/w1` }), (x) => old(x, 4, { state: 'working', worktreeId: `r::${ROOT}/repo/w1` }));
    assert.deepEqual(await sweep(shared), []);
    const patterns = setup({ keepSessionPatterns: ['task 1'] }, (x) => old(x, 1));
    assert.deepEqual(await sweep(patterns), []);
  });
  test('rule 4: a dirty or untracked-files worktree is kept; a missing folder does not block; a git error keeps it', async () => {
    const h = setup({}, (x) => old(x, 1), (x) => old(x, 2), (x) => old(x, 3), (x) => old(x, 4));
    h.git.dirty.add(`${ROOT}/repo/w1`); h.git.gone.add(`${ROOT}/repo/w2`); h.git.dirty.add(`${ROOT}/repo/w2`); h.git.error.add(`${ROOT}/repo/w3`);
    assert.deepEqual((await sweep(h)).sort(), ['term_2', 'term_4']);
    const why = await skipped(h);
    assert.ok(why.some((r) => /uncommitted or untracked/.test(r)));
    assert.ok(why.some((r) => /git could not check/.test(r)));
  });
  test('rule 5: sessions of an active watch or an open plugin worker are left to the existing rules', async () => {
    const h = setup({}, (x) => old(x, 1), (x) => old(x, 2), (x) => old(x, 3));
    await h.svc.add({ task: 'ALR-123', session: sid(1), verify: 'v' }, RUN);        // watched session
    await h.svc.add({ task: 'ALR-123', worktree: `${ROOT}/repo/w2`, verify: 'v' }, RUN); // watched worktree
    assert.deepEqual(await sweep(h), ['term_3']);
    const closedRow = setup({}, (x) => old(x, 1));
    await closedRow.svc.add({ task: 'ALR-123', session: sid(1), verify: 'v' }, RUN);
    await closedRow.store.close(closedRow.store.rows[0]!.id, 'removed', 'removed', 1);
    await closedRow.store.finishWorkerClose(closedRow.store.workers[0]!.id, 'x', 1);
    assert.deepEqual(await sweep(closedRow), ['term_1'], 'once the plugin let go, the sweep may close it');
  });
  test('rule 6: chats and sessions without a terminal handle are skipped and counted', async () => {
    const h = setup({}, (x) => old(x, 1, { kind: 'chat' }), (x) => old(x, 2, { paneKey: 'nope:nope' }));
    const r = await h.svc.ops.sweepUntracked(h.agents.list as never, h.settings, { dry: true });
    assert.deepEqual(r.wouldClose, []);
    assert.equal(r.counts['chat (the CLI cannot close chats)'], 1);
    assert.equal(r.counts['no terminal handle (not open as a terminal)'], 1);
    assert.deepEqual(await sweep(h), []);
  });
  test('at most untrackedCloseBatch per poll, oldest first; the rest wait for the next poll', async () => {
    const h = setup({ untrackedCloseBatch: 2 }, (x) => old(x, 1, { updatedAt: x.clock.t - 8 * HOUR }), (x) => old(x, 2, { updatedAt: x.clock.t - 9 * HOUR }), (x) => old(x, 3, { updatedAt: x.clock.t - 10 * HOUR }));
    assert.deepEqual(await sweep(h), ['term_3', 'term_2']);
    h.agents.list = (h.agents.list as import("../src/orca.ts").OrcaAgent[]).filter((a) => a.orcaSessionId === sid(1));
    assert.deepEqual(await sweep(h), ['term_3', 'term_2', 'term_1']);
  });
  test('the setting switches it off, and the preview works even then and closes nothing', async () => {
    const h = setup({ autoCloseUntrackedSessions: false }, (x) => old(x, 1));
    assert.deepEqual(await sweep(h), []);
    assert.equal(h.cliCalls.n, 0, 'nothing tracked and sweep off: no CLI call');
    const r = await h.svc.ops.sweepUntracked(h.agents.list as never, h.settings, { dry: true });
    assert.equal(r.enabled, false);
    assert.equal(r.wouldClose.length, 1);
    assert.deepEqual(h.orca.closed, []);
  });
  test('a failed close is logged and retried next poll; defaults are as documented', async () => {
    const h = setup({}, (x) => old(x, 1));
    h.fail.close = true;
    assert.deepEqual(await sweep(h), []);
    assert.ok(h.logs.some((l) => /closing an untracked session failed/.test(l.m)));
    h.fail.close = false;
    assert.deepEqual(await sweep(h), ['term_1']);
    const d = parseSettings({});
    assert.deepEqual([d.autoCloseUntrackedSessions, d.untrackedCloseAfterHours, d.untrackedCloseBatch, d.workspaceRoots, d.keepSessionPatterns], [true, 6, 10, ['/home/paperclip/orca/workspaces'], ['bot:', 'healthcheck']]);
    assert.equal(DEFAULTS.untrackedCloseBatch, 10);
  });
});
