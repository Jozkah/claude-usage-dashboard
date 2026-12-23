import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectUsageResets } from './usage-reset-watch.js';

const w = (used, resetsAt) => ({ key: 'seven_day', label: 'Weekly · all models', used, resetsAt });

test('a moved reset time is a reset', () => {
  const ev = detectUsageResets([w(9, '2026-12-02T07:00:00Z')], [w(14, '2026-12-09T07:00:00Z')], 1);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].usedBefore, 9);
  assert.equal(ev[0].usedAfter, 14);
});

test('a sharp usage drop is a reset even when the reset time did not move', () => {
  const ev = detectUsageResets([w(60, '2026-12-09T07:00:00Z')], [w(2, '2026-12-09T07:00:00Z')], 1);
  assert.equal(ev.length, 1);
});

test('small jitter in the reset time and normal use are not resets', () => {
  assert.equal(detectUsageResets([w(9, '2026-12-09T07:00:00.545Z')], [w(10, '2026-12-09T07:00:03.100Z')], 1).length, 0);
  assert.equal(detectUsageResets([w(9, '2026-12-09T07:00:00Z')], [w(12, '2026-12-09T07:00:00Z')], 1).length, 0);
});
