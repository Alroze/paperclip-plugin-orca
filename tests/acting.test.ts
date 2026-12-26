import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { withActingAgent } from '../src/acting.ts';
import { inBackground } from '../src/scope-retry.ts';
// @ts-expect-error plain ESM build helper without types
import { forwardActingAgent } from '../scripts/sdk-acting-agent.mjs';
import { AGENT } from './fakes.ts';

const seen = () => {
  const calls: (string | undefined)[] = [];
  return { calls, call: async (a: { actingAgentId?: string } | undefined) => { calls.push(a?.actingAgentId); return 'ok'; } };
};

describe('withActingAgent', () => {
  test('sends the acting agent from background work only', async () => {
    const fg = seen();
    await withActingAgent({ actingAgentId: AGENT }, fg.call);
    assert.deepEqual(fg.calls, [undefined], 'inside a tool call the host already acts for the caller');
    const bg = seen();
    await inBackground(() => withActingAgent({ actingAgentId: AGENT }, bg.call));
    assert.deepEqual(bg.calls, [AGENT]);
    const none = seen();
    await inBackground(() => withActingAgent(undefined, none.call));
    assert.deepEqual(none.calls, [undefined]);
  });
  test('an agent that is gone is dropped and the call sent again; other errors are thrown', async () => {
    const calls: (string | undefined)[] = [];
    const r = await withActingAgent({ actingAgentId: AGENT }, async (a) => {
      calls.push(a?.actingAgentId);
      if (a) throw new Error('Acting agent not found or not active in this company');
      return 'plain';
    }, () => true);
    assert.equal(r, 'plain');
    assert.deepEqual(calls, [AGENT, undefined]);
    await assert.rejects(withActingAgent({ actingAgentId: AGENT }, async () => { throw new Error('Issue not found'); }, () => true), /Issue not found/);
  });
});

describe('bundled SDK forwards actingAgentId', () => {
  // The package exports no ./package.json; resolve the main entry (dist/index.js) and read its sibling.
  const sdkDist = dirname(fileURLToPath(import.meta.resolve('@paperclipai/plugin-sdk')));
  const source = readFileSync(join(sdkDist, 'worker-rpc-host.js'), 'utf8');

  test('the installed SDK is patched on get, createComment and requestWakeup only', () => {
    const out: string = forwardActingAgent(source);
    const block = (method: string) => out.slice(out.indexOf(`callHost("${method}"`), out.indexOf('});', out.indexOf(`callHost("${method}"`)));
    for (const m of ['issues.get', 'issues.createComment', 'issues.requestWakeup']) assert.match(block(m), /actingAgentId: options\.actingAgentId/, m);
    for (const m of ['issues.requestWakeups', 'issues.list', 'issues.listComments']) assert.doesNotMatch(block(m), /actingAgentId/, m);
    assert.match(out, /async get\(issueId, companyId, options\)/);
  });
  test('the patched methods send the option to the host, and leave it out when absent', async () => {
    const out: string = forwardActingAgent(source);
    const pick = (start: string) => {
      const i = out.indexOf(start);
      let depth = 0;
      for (let j = out.indexOf('{', i); j < out.length; j++) {
        if (out[j] === '{') depth++;
        else if (out[j] === '}' && --depth === 0) return out.slice(i, j + 1);
      }
      throw new Error(`no ${start}`);
    };
    const sent: Record<string, unknown>[] = [];
    const callHost = async (method: string, params: Record<string, unknown>) => { sent.push({ method, ...params }); };
    const methods = new Function('callHost', `return { ${pick('async get(issueId, companyId, options)')}, ${pick('async requestWakeup(issueId, companyId, options)')}, ${pick('async createComment(issueId, body, companyId, options)')} };`)(callHost);
    await methods.get('i1', 'c1', { actingAgentId: AGENT });
    await methods.get('i1', 'c1');
    await methods.createComment('i1', 'hello', 'c1', { actingAgentId: AGENT });
    await methods.requestWakeup('i1', 'c1', { reason: 'r', actingAgentId: AGENT });
    assert.equal(sent[0]!.actingAgentId, AGENT);
    assert.ok(!('actingAgentId' in sent[1]!));
    assert.equal(sent[2]!.actingAgentId, AGENT);
    assert.equal(sent[3]!.actingAgentId, AGENT);
    assert.equal(sent[3]!.reason, 'r');
  });
  test('an SDK whose code no longer matches fails the build instead of dropping the option', () => {
    assert.throws(() => forwardActingAgent('callHost("issues.get", { id })'), /plugin-sdk patch: expected one issues\.get/);
  });
});
