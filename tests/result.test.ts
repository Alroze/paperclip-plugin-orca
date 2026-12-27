import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classify, finalError, isChrome, looksLikeProgress } from '../src/result.ts';
import { countsToday } from '../src/capacity.ts';
import { CAPACITY, FOOTER, PROMPT, capacityScreen, midRunScreen, okScreen } from './fixtures/screens.ts';


describe('result classification', () => {
  test('a screen that ends with an OmniRoute capacity error is a provider error, with the error text', () => {
    const f = classify('', capacityScreen, null);
    assert.equal(f?.reason, 'provider_error');
    assert.match(f!.detail, /^Error: nvidia\/nvidia\/model-a: skipped/);
    assert.match(f!.detail, /HTTP 503\)$/);
  });
  test('an error after some work still fails, even with a last message', () => {
    assert.equal(classify('Let me check whether the working tree matches the target commit.', midRunScreen, null)?.reason, 'provider_error');
  });
  test('a finished report is a result, even when it mentions errors', () => {
    assert.equal(classify('PASS 065a58dd ## Findings ...', okScreen, null), null);
  });
  test('an error the worker recovered from (output follows it) is not final', () => {
    const recovered = [...PROMPT, ...CAPACITY, '', '     PASS 065a58dd — retried and finished.', ...FOOTER];
    assert.equal(finalError(recovered), null);
    assert.equal(classify('PASS 065a58dd — retried and finished.', recovered, null), null);
  });
  test('rate limits, 429 and Claude API overload count as provider errors; other final errors as no result', () => {
    assert.equal(classify('x', [...PROMPT, '     Error: Too Many Requests (HTTP 429)', ...FOOTER], null)?.reason, 'provider_error');
    assert.equal(classify('x', [...PROMPT, '  API Error: 529 {"type":"overloaded_error"}', ...FOOTER], null)?.reason, 'provider_error');
    assert.equal(classify('x', [...PROMPT, '     Error: ENOENT: no such file or directory, open \'brief.md\'', ...FOOTER], null)?.reason, 'no_result');
  });
  test('nothing readable at all (no last message, no transcript) is no result; a transcript or last message is enough', () => {
    assert.equal(classify('', null, null)?.reason, 'no_result');
    assert.equal(classify(null, [...PROMPT, ...FOOTER], '')?.reason, 'no_result');
    assert.equal(classify('', null, 'PASS abc'), null);
    assert.equal(classify('Done: PASS', null, null), null);
  });
  test('chrome lines', () => {
    for (const l of ['', '  ┃', '  ╹▀▀▀', '     Build · NVIDIA Free · 1m 25s', '  …/x:Dev/x  shift+tab agents  ctrl+p commands', ' • New session   +']) assert.equal(isChrome(l), true, l);
    for (const l of ['     PASS', '     Error: x', '     + 1 command']) assert.equal(isChrome(l), false, l);
  });
  test('a progress line is recognised for wording', () => {
    assert.equal(looksLikeProgress('Now let me read the relevant source files to understand the full context:'), true);
    assert.equal(looksLikeProgress('PASS. No findings.'), false);
  });
  test('failed workers do not count against the daily limit', () => {
    const day = Date.parse('2026-12-27T00:00:00Z');
    const w = { source: 'launched' as const, launchedAt: day + 1000 };
    assert.equal(countsToday({ ...w, closeReason: null }, day), true);
    assert.equal(countsToday({ ...w, closeReason: 'auto_collected' }, day), true);
    assert.equal(countsToday({ ...w, closeReason: 'provider_error' }, day), false);
    assert.equal(countsToday({ ...w, closeReason: 'no_result' }, day), false);
    assert.equal(countsToday({ ...w, closeReason: 'launch_failed' }, day), false);
  });
});
