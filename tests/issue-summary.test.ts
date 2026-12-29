import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { summaryLine, limitHistory } from '../src/issue-summary.ts';

const base = { visible: true, activeCount: 0, waitingCount: 0, finishedCount: 0, lanes: [] as string[], active: [] as never[], history: [] as never[], reviews: [] as never[] };
const some = [{}] as never[];

describe('issue panel summary', () => {
  test('unreadable task renders nothing', () => {
    assert.equal(summaryLine({ ...base, visible: false }), null);
    assert.equal(summaryLine(undefined), null);
  });
  test('empty task gives the muted line', () => {
    assert.deepEqual(summaryLine(base), { text: 'Orca · no work for this task yet', empty: true });
  });
  test('active, finished and lane', () => {
    const r = summaryLine({ ...base, active: some, history: some, activeCount: 2, finishedCount: 11, waitingCount: 1, lanes: ['Development lane 2'] });
    assert.deepEqual(r, { text: 'Orca · 2 working · 12 finished · Development lane 2', empty: false });
  });
  test('no lane, reviews counted', () => {
    const r = summaryLine({ ...base, history: some, finishedCount: 1, reviews: some });
    assert.equal(r?.text, 'Orca · 0 working · 1 finished · 1 review');
  });
  test('history limit', () => {
    const rows = Array.from({ length: 13 }, (_, i) => i);
    assert.deepEqual(limitHistory(rows), { shown: rows.slice(0, 10), more: 3 });
    assert.deepEqual(limitHistory([1, 2]), { shown: [1, 2], more: 0 });
  });
});
