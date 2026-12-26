// The SQL against a throwaway Postgres. Every statement also goes through the real host's SQL guard when a Paperclip install is present.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { NS } from '../src/namespace.ts';
import { PgStore } from '../src/store.ts';
import type { Db } from '../src/host.ts';
import { startPg, type TestPg } from './pg-helper.ts';
import { COMPANY, OTHER_COMPANY, AGENT, ISSUE, SESSION } from './fakes.ts';

const HOST_DB = process.env.PC_HOST_PLUGIN_DB ?? `${homedir()}/.paperclip/cli/current/node_modules/@paperclipai/server/dist/services/plugin-database.js`;
const guard = await import(HOST_DB).catch(() => null) as null | {
  validatePluginRuntimeQuery(sql: string, ns: string, core: string[]): void;
  validatePluginRuntimeExecute(sql: string, ns: string): void;
  validatePluginMigrationStatement(sql: string, ns: string, core: string[]): void;
};
const pg = await startPg();
const skip = !pg;
let store: PgStore;
const migration = readFileSync(new URL('../migrations/001_init.sql', import.meta.url), 'utf8');

before(async () => {
  if (!pg) return;
  await pg.query(`create schema ${NS}`);
  if (guard) for (const st of migration.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean)) guard.validatePluginMigrationStatement(st, NS, []);
  await pg.query(migration);
  const db: Db = {
    namespace: NS,
    query: (sql, params) => { guard?.validatePluginRuntimeQuery(sql, NS, []); return pg.query(sql, params) as Promise<never>; },
    execute: (sql, params) => { guard?.validatePluginRuntimeExecute(sql, NS); return pg.execute(sql, params); },
  };
  store = new PgStore(db);
});
after(async () => { await pg?.stop(); });

const w = (over = {}) => ({ companyId: COMPANY, issueId: ISSUE, issueIdentifier: 'ALR-123', agentId: AGENT, runId: null, kind: 'session' as const, target: SESSION, verify: 'v', ...over });
const ID = (n: number) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('PgStore', { skip }, () => {
  test('the host SQL guard was available', () => { if (!guard) console.log('note: host SQL guard not found, statements were not guard-checked'); });
  test('upsert inserts, then refreshes the active watch for the same target', async () => {
    const a = await store.upsert(w(), ID(1), Date.parse('2026-12-26T10:00:00Z'));
    assert.deepEqual(a, { id: ID(1), refreshed: false });
    await store.progress(ID(1), { lastState: 'working', missCount: 0, notWorkingCount: 1 }, Date.now());
    const b = await store.upsert(w({ verify: 'new' }), ID(2), Date.parse('2026-12-26T11:00:00Z'));
    assert.deepEqual(b, { id: ID(1), refreshed: true });
    const row = (await store.get(COMPANY, ID(1)))!;
    assert.equal(row.verify, 'new');
    assert.equal(row.notWorkingCount, 0);
    assert.equal(row.createdAt, Date.parse('2026-12-26T11:00:00Z'));
    assert.equal(row.sessionId, SESSION);
  });
  test('company scoping on get and list', async () => {
    assert.equal(await store.get(OTHER_COMPANY, ID(1)), null);
    assert.equal((await store.listActive(COMPANY)).length, 1);
    assert.equal((await store.listActive(OTHER_COMPANY)).length, 0);
    assert.equal((await store.listActive(COMPANY, ISSUE)).length, 1);
    assert.equal((await store.listActive()).length, 1);
  });
  test('close is won once; a closed target can be registered again; reopen restores', async () => {
    assert.equal(await store.close(ID(1), 'finished', 'finished', Date.now(), 'done'), true);
    assert.equal(await store.close(ID(1), 'removed', 'removed', Date.now()), false);
    const row = (await store.get(COMPANY, ID(1)))!;
    assert.equal(row.status, 'finished');
    assert.equal(row.lastState, 'done');
    await store.reopen(ID(1));
    assert.equal((await store.get(COMPANY, ID(1)))!.status, 'active');
    await store.close(ID(1), 'removed', 'removed', Date.now());
    const again = await store.upsert(w(), ID(3), Date.now());
    assert.deepEqual(again, { id: ID(3), refreshed: false });
  });
  test('worktree watches store the path in worktree', async () => {
    await store.upsert(w({ kind: 'worktree', target: '/x/y' }), ID(4), Date.now());
    const row = (await store.get(COMPANY, ID(4)))!;
    assert.equal(row.worktree, '/x/y');
    assert.equal(row.sessionId, null);
  });
});
