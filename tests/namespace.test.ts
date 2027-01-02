import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NS, deriveNamespace } from '../src/namespace.ts';

test('the migration names exactly the derived schema', () => {
  const sql = ['001_init.sql', '002_workers.sql', '003_worker_roles.sql', '004_worker_lane.sql', '005_lane_waiter.sql'].map((f) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8')).join('\n');
  const named = new Set([...sql.matchAll(/\b(plugin_[a-z0-9_]+)\./g)].map((m) => m[1]));
  assert.deepEqual([...named], [NS]);
  assert.equal(NS, deriveNamespace('mzaferyahsi.orca', 'orca_watch'));
});

test('the manifest declares only what the worker uses', () => {
  const m = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(m.tools.map((t: { name: string }) => t.name), ['orca_watch_add', 'orca_watch_list', 'orca_watch_remove', 'orca_worktree_create', 'orca_worker_launch', 'orca_worker_read', 'orca_worker_send', 'orca_worker_close', 'orca_workers_list', 'orca_review_lookup', 'orca_lanes', 'orca_worktree_remove', 'orca_capacity_status', 'orca_lanes_adjust']);
  assert.equal(m.jobs[0].schedule, '* * * * *');
});
