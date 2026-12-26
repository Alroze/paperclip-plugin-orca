import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NS, deriveNamespace } from '../src/namespace.ts';

test('the migration names exactly the derived schema', () => {
  const sql = readFileSync(new URL('../migrations/001_init.sql', import.meta.url), 'utf8');
  const named = new Set([...sql.matchAll(/\b(plugin_[a-z0-9_]+)\./g)].map((m) => m[1]));
  assert.deepEqual([...named], [NS]);
  assert.equal(NS, deriveNamespace('mzaferyahsi.orca', 'orca_watch'));
});

test('the manifest declares only what the worker uses', () => {
  const m = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(m.tools.map((t: { name: string }) => t.name), ['orca_watch_add', 'orca_watch_list', 'orca_watch_remove']);
  assert.equal(m.jobs[0].schedule, '* * * * *');
});
