import test from 'node:test';
import assert from 'node:assert/strict';
import { createProfileAutoOpen } from './profile-auto-open.js';

const state = (over) => ({ personal: false, work: false, third: false, work2: false, ...over });

test('opens Work and Work (Shared) when Personal is open and they are not', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  assert.deepEqual(observe(state({ personal: true })), ['Work', 'Third']);
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('works when Personal was already open before the dashboard started', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  observe(state({ personal: true }));
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('does not reopen a profile the user closed while Personal stays open', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  observe(state({ personal: true }));
  observe(state({ personal: true, work: true }));
  observe(state({ personal: true, work: false }));
  observe(state({ personal: true, third: false }));
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('skips a profile that is already running', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  assert.deepEqual(observe(state({ personal: true, work: true })), ['Third']);
  assert.deepEqual(launched, ['Third']);
});

test('a new Personal session opens the profiles again', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  observe(state({ personal: true }));
  observe(state({ personal: false }));
  observe(state({ personal: true }));
  assert.deepEqual(launched, ['Work', 'Third', 'Work', 'Third']);
});

test('does nothing while Personal is closed', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  assert.deepEqual(observe(state({ personal: false })), []);
  assert.deepEqual(observe(undefined), []);
  assert.deepEqual(launched, []);
});

test('a failed launch is not retried on every poll', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => { launched.push(name); throw new Error('boom'); } });
  assert.throws(() => observe(state({ personal: true })), /boom/);
  assert.throws(() => observe(state({ personal: true })), /boom/); // Third, Work already marked
  assert.deepEqual(observe(state({ personal: true })), []);
  assert.deepEqual(launched, ['Work', 'Third']);
});
