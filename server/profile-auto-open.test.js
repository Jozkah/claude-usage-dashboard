import test from 'node:test';
import assert from 'node:assert/strict';
import { createProfileAutoOpen } from './profile-auto-open.js';

const state = (over) => ({ personal: false, work: false, third: false, work2: false, ...over });

test('opens Work and Work (Shared) when Personal goes from closed to open', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  observe(state({ personal: false }));
  assert.deepEqual(observe(state({ personal: true })), ['Work', 'Third']);
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('does not reopen while Personal stays open, or after a profile was closed by hand', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  observe(state({ personal: false }));
  observe(state({ personal: true }));
  observe(state({ personal: true, work: true }));
  observe(state({ personal: true, work: false }));
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('a dashboard restart with Personal already open does not open windows', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  observe(state({ personal: true }));
  assert.deepEqual(launched, []);
});

test('skips a profile that is already running and re-arms after Personal closes', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => launched.push(name) });
  observe(state({ personal: false }));
  assert.deepEqual(observe(state({ personal: true, work: true })), ['Third']);
  observe(state({ personal: false, work: false }));
  assert.deepEqual(observe(state({ personal: true })), ['Work', 'Third']);
  assert.deepEqual(launched, ['Third', 'Work', 'Third']);
});
