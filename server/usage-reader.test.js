import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageReader } from './usage-reader.js';
import { createUsageSnapshot } from './usage-snapshot.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-23T12:00:00Z');
const account = { id: 'work', name: 'Work', configDir: '~/.claude-work' };
const window = (used, resetsAt, key = 'five_hour') => ({ key, label: key, used, resetsAt });

/** A reader whose service gives the queued answers (the last one again and again), and a clock to move. */
function setup(...answers) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-reader-')), 'latest.json');
  const clock = { at: START };
  const now = () => clock.at;
  const asked = [];
  const readings = [];
  const reader = createUsageReader({
    now, snapshot: createUsageSnapshot(file, { now }),
    onReading: (id, windows) => readings.push([id, windows.length]),
    loginChangedSince: async () => clock.newLogin === true,
    fetchStatus: async (_account, _index, previous) => {
      asked.push(previous?.status ?? null);
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer instanceof Error) throw answer;
      return { ...account, fetchedAt: now(), plan: 'Team', ...answer };
    },
  });
  const later = (ms) => { clock.at += ms; return reader.get(account); };
  return { reader, clock, asked, readings, later };
}
const limited = (retryAfterMs = 0) => ({ status: 'error', message: 'Too many requests.', limited: { retryAfterMs } });
const reading = { status: 'ok', windows: [window(40, '2026-12-23T12:00:30Z')] };

test('a reading is reused for a minute, and shows at once when its window has reset', async () => {
  const { reader, asked, readings, later } = setup(reading);
  assert.equal((await reader.get(account)).windows[0].expired, undefined);
  const after = await later(40_000);
  assert.deepEqual([asked.length, after.windows[0].expired], [1, true]);
  await later(MINUTE);
  assert.equal(asked.length, 2);
  assert.deepEqual(readings, [['work', 1], ['work', 1]]);
});

test('waits as long as the service asks, even when a person presses refresh', async () => {
  const { reader, clock, asked, later } = setup(reading, limited(9 * MINUTE), reading);
  await reader.get(account);
  const refused = await later(2 * MINUTE);
  assert.deepEqual([refused.status, refused.stale, refused.authStatus, refused.retryAt], ['ok', true, 'error', clock.at + 9 * MINUTE]);
  assert.equal(refused.windows[0].expired, true);
  assert.equal(refused.limited, undefined);
  await later(8 * MINUTE);
  await reader.get(account, 0, true);
  assert.equal(asked.length, 2);
  assert.equal((await later(MINUTE)).stale, undefined);
  assert.equal(asked.length, 3);
});

test('without a waiting time each refusal doubles it, up to an hour', async () => {
  const { reader, clock, later } = setup(limited());
  const waits = [];
  let status = await reader.get(account);
  for (let i = 0; i < 7; i++) {
    waits.push((status.retryAt - clock.at) / MINUTE);
    status = await later(status.retryAt - clock.at);
  }
  assert.deepEqual(waits, [2, 4, 8, 16, 32, 60, 60]);
});

test('an account without a seat shows no old reading and is looked at every five minutes', async () => {
  const { reader, asked, later } = setup(reading, { status: 'no_seat', message: 'No seat.' });
  await reader.get(account);
  const status = await later(MINUTE);
  assert.deepEqual([status.status, status.windows], ['no_seat', undefined]);
  await later(4 * MINUTE);
  assert.equal(asked.length, 2);
  await later(MINUTE);
  assert.deepEqual(asked, [null, 'ok', 'no_seat']);
});

test('a used-up limit is not asked about until it resets, except after a new sign-in or 15 minutes', async () => {
  const { reader, clock, asked, later } = setup({ status: 'ok', windows: [window(100, '2026-12-23T14:00:00Z')] });
  await reader.get(account);
  assert.equal((await later(5 * MINUTE)).nextPollAt, Date.parse('2026-12-23T14:00:45Z'));
  assert.equal(asked.length, 1);
  clock.newLogin = true;
  await later(MINUTE);
  assert.equal(asked.length, 2);
  clock.newLogin = false;
  await later(16 * MINUTE);
  assert.equal(asked.length, 3);
});

test('a failure in the check itself is shown, and a removed account is forgotten', async () => {
  const { reader } = setup(new Error('disk full'));
  assert.deepEqual([(await reader.get(account)).status, (await reader.get(account)).message], ['error', 'Could not check usage: disk full']);
  const other = setup(reading, new Error('gone'));
  await other.reader.get(account);
  other.reader.forget('work');
  assert.equal((await other.reader.get(account)).status, 'error');
});
