import test from 'node:test';
import assert from 'node:assert/strict';
import { createProfileAutoOpen } from './profile-auto-open.js';

const state = (over) => ({ personal: null, work: null, third: null, work2: null, ...over });
const setup = (options = {}) => {
  const launched = [];
  return { launched, observe: createProfileAutoOpen({ launch: (name) => launched.push(name), ...options }) };
};

test('opens Work and Work (Shared) when Personal is open and they are not', () => {
  const { launched, observe } = setup();
  assert.deepEqual(observe(state({ personal: 100 })), ['Work', 'Third']);
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('does not reopen a profile the user closed while Personal stays open', () => {
  const { launched, observe } = setup();
  observe(state({ personal: 100 }));
  observe(state({ personal: 100, work: 101 }));
  observe(state({ personal: 100 }));
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('skips a profile that is already running', () => {
  const { launched, observe } = setup();
  assert.deepEqual(observe(state({ personal: 100, work: 90 })), ['Third']);
  assert.deepEqual(launched, ['Third']);
});

test('an account that this computer does not have is not made', () => {
  const { launched, observe } = setup();
  assert.deepEqual(observe({ personal: 100 }), []);
  assert.deepEqual(observe({ personal: 100, work: null }), ['Work']);
  assert.deepEqual(launched, ['Work']);
});

test('a new Personal session opens the profiles again, however short the break was', () => {
  const { launched, observe } = setup();
  observe(state({ personal: 100 }));
  observe(state({ personal: 200 }));
  assert.deepEqual(launched, ['Work', 'Third', 'Work', 'Third']);
});

test('a dashboard restart does not open closed windows again', () => {
  let saved = null;
  const options = { load: () => saved, save: (value) => { saved = JSON.parse(JSON.stringify(value)); } };
  setup(options).observe(state({ personal: 100 }));
  const { launched, observe } = setup(options);
  observe(state({ personal: 100 }));
  assert.deepEqual(launched, []);
  observe(state({ personal: 200 }));
  assert.deepEqual(launched, ['Work', 'Third']);
});

test('does nothing while Personal is closed', () => {
  const { launched, observe } = setup();
  assert.deepEqual(observe(state()), []);
  assert.deepEqual(observe(undefined), []);
  assert.deepEqual(launched, []);
});

test('a failed launch is not retried on every poll', () => {
  const launched = [];
  const observe = createProfileAutoOpen({ launch: (name) => { launched.push(name); throw new Error('boom'); } });
  assert.throws(() => observe(state({ personal: 100 })), /boom/);
  assert.throws(() => observe(state({ personal: 100 })), /boom/); // Third, Work already marked
  assert.deepEqual(observe(state({ personal: 100 })), []);
  assert.deepEqual(launched, ['Work', 'Third']);
});
