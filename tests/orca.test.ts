import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, parseSettings } from '../src/config.ts';
import { cliLister, parseAgentList } from '../src/orca.ts';

test('the CLI is run with the configured HOME and XDG_CONFIG_HOME and parsed from result.agents', async () => {
  let seen: { file: string; args: string[]; env: Record<string, string> } | null = null;
  const list = cliLister(parseSettings({ orcaHome: '/h' }), async (file, args, env) => {
    seen = { file, args, env };
    return JSON.stringify({ ok: true, result: { agents: [{ orcaSessionId: 'a', state: 'done' }, { nope: 1 }] } });
  });
  const agents = await list();
  assert.equal(agents.length, 1);
  assert.equal(seen!.file, DEFAULTS.orcaCliPath);
  assert.deepEqual(seen!.args, ['agent', 'list', '--json']);
  assert.equal(seen!.env.HOME, '/h');
  assert.equal(seen!.env.XDG_CONFIG_HOME, '/h/.config');
});

test('bad output is an error, not an empty list', () => {
  assert.throws(() => parseAgentList('not json'), /did not print JSON/);
  assert.throws(() => parseAgentList('{"ok":false}'), /no result.agents/);
});

test('settings fall back to defaults when missing or out of range', () => {
  assert.deepEqual(parseSettings(undefined), DEFAULTS);
  assert.equal(parseSettings({ finishedAfterChecks: 0, expiryHours: 'x' }).finishedAfterChecks, 2);
  assert.equal(parseSettings({ expiryHours: 48 }).expiryHours, 48);
});

test('updatedAt is parsed from the string Orca prints, and the live output shape parses', async () => {
  const fs = await import('node:fs');
  const [a] = parseAgentList(JSON.stringify({ ok: true, result: { agents: [{ orcaSessionId: 'a', state: 'done', updatedAt: '1798269861760' }, { orcaSessionId: 'b', state: 'working', updatedAt: 'junk' }] } }));
  assert.equal(a.updatedAt, 1798269861760);
  assert.equal(parseAgentList(JSON.stringify({ result: { agents: [{ orcaSessionId: 'b', state: 'working', updatedAt: 'junk' }] } }))[0].updatedAt, undefined);
  const live = new URL('./fixtures/orca-agent-list.json', import.meta.url);
  if (fs.existsSync(live)) {
    const agents = parseAgentList(fs.readFileSync(live, 'utf8'));
    assert.ok(agents.length > 0);
    assert.ok(agents.every((x) => x.updatedAt === undefined || typeof x.updatedAt === 'number'));
  }
});
