import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config.ts';
import { evaluate, type WatchState } from '../src/detect.ts';
import { SESSION, WORKTREE, worker } from './fakes.ts';

const T0 = 1_000_000_000_000;
const session = (over: Partial<WatchState> = {}): WatchState => ({ kind: 'session', target: SESSION, createdAtMs: T0, missCount: 0, notWorkingCount: 0, ...over });
const tree = (over: Partial<WatchState> = {}): WatchState => ({ kind: 'worktree', target: WORKTREE, createdAtMs: T0, missCount: 0, notWorkingCount: 0, ...over });
const now = T0 + 60_000;

describe('session watches', () => {
  test('a working worker keeps the watch and resets the counters', () => {
    const d = evaluate(session({ notWorkingCount: 1, missCount: 1 }), [worker()], now, DEFAULTS)!;
    assert.deepEqual(d, { kind: 'keep', progress: { lastState: 'working', missCount: 0, notWorkingCount: 0 } });
  });
  test('not working needs two consecutive checks', () => {
    const first = evaluate(session(), [worker({ state: 'done' })], now, DEFAULTS)!;
    assert.equal(first.kind, 'keep');
    assert.equal(first.progress.notWorkingCount, 1);
    const second = evaluate(session({ notWorkingCount: 1 }), [worker({ state: 'done' })], now, DEFAULTS)!;
    assert.equal(second.kind, 'hit');
    assert.equal(second.kind === 'hit' && second.outcome, 'finished');
  });
  test('a blocked or waiting worker is "attention"', () => {
    const d = evaluate(session({ notWorkingCount: 1 }), [worker({ state: 'blocked' })], now, DEFAULTS)!;
    assert.equal(d.kind === 'hit' && d.outcome, 'attention');
  });
  test('going back to working between checks resets the debounce', () => {
    const d = evaluate(session({ notWorkingCount: 1 }), [worker()], now, DEFAULTS)!;
    assert.equal(d.progress.notWorkingCount, 0);
  });
  test('missing needs two consecutive checks, then it is closed', () => {
    const first = evaluate(session(), [], now, DEFAULTS)!;
    assert.equal(first.kind, 'keep');
    assert.equal(first.progress.missCount, 1);
    const second = evaluate(session({ missCount: 1 }), [], now, DEFAULTS)!;
    assert.equal(second.kind === 'hit' && second.outcome, 'closed');
  });
  test('reappearing resets the missing counter', () => {
    const d = evaluate(session({ missCount: 1 }), [worker()], now, DEFAULTS)!;
    assert.equal(d.progress.missCount, 0);
  });
  test('finishedAfterChecks changes the debounce', () => {
    const s = { ...DEFAULTS, finishedAfterChecks: 3 };
    assert.equal(evaluate(session({ notWorkingCount: 1 }), [worker({ state: 'done' })], now, s)!.kind, 'keep');
    assert.equal(evaluate(session({ notWorkingCount: 2 }), [worker({ state: 'done' })], now, s)!.kind, 'hit');
  });
});

describe('expiry', () => {
  test('after expiryHours the watch expires, even while the worker is working', () => {
    const d = evaluate(session(), [worker()], T0 + 24 * 3_600_000 + 1, DEFAULTS)!;
    assert.equal(d.kind === 'hit' && d.outcome, 'expired');
  });
  test('exactly at the limit it does not', () => {
    assert.equal(evaluate(session(), [worker()], T0 + 24 * 3_600_000, DEFAULTS)!.kind, 'keep');
  });
  test('expiry works when the Orca CLI is down, other rules need the list', () => {
    assert.equal(evaluate(session(), null, T0 + 25 * 3_600_000, DEFAULTS)!.kind, 'hit');
    assert.equal(evaluate(session(), null, now, DEFAULTS), null);
  });
  test('expiryHours is a setting', () => {
    assert.equal(evaluate(session(), [worker()], T0 + 2 * 3_600_000 + 1, { ...DEFAULTS, expiryHours: 2 })!.kind, 'hit');
  });
});

describe('worktree watches', () => {
  test('matches by path, name or worktree id; no worker yet keeps waiting', () => {
    assert.equal(evaluate(tree(), [], now, DEFAULTS)!.kind, 'keep');
    assert.equal(evaluate(tree({ target: 'alr744' }), [worker({ state: 'done', updatedAt: T0 })], now, DEFAULTS)!.progress.notWorkingCount, 1);
    assert.equal(evaluate(tree(), [worker({ state: 'done', updatedAt: T0 })], now, DEFAULTS)!.progress.notWorkingCount, 1);
  });
  test('workers last updated before the watch was registered are ignored', () => {
    assert.equal(evaluate(tree(), [worker({ state: 'done', updatedAt: T0 - 3_600_000 })], now, DEFAULTS)!.progress.lastState, 'none');
  });
  test('any working worker keeps it; all done after two checks finishes', () => {
    const a = worker({ state: 'done', updatedAt: T0 });
    const b = worker({ orcaSessionId: 'b', state: 'working' });
    assert.equal(evaluate(tree({ notWorkingCount: 1 }), [a, b], now, DEFAULTS)!.kind, 'keep');
    const hit = evaluate(tree({ notWorkingCount: 1 }), [a], now, DEFAULTS)!;
    assert.equal(hit.kind === 'hit' && hit.outcome, 'finished');
  });
});
