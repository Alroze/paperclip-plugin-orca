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
