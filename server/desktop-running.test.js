import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopStartedAt, desktopStartTimes } from './desktop-running.js';

function profile(root, name, lockedAt) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (lockedAt) {
    fs.writeFileSync(path.join(dir, 'lockfile'), '');
    fs.utimesSync(path.join(dir, 'lockfile'), new Date(lockedAt), new Date(lockedAt));
  }
  return dir;
}

test('a profile runs while its lock file exists, since the time the lock was made', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-running-'));
  try {
    const bootedAt = Date.parse('2026-12-22T01:00:00Z');
    const started = Date.parse('2026-12-22T01:06:21Z');
    assert.equal(desktopStartedAt(profile(root, 'open', started), { bootedAt }), started);
    assert.equal(desktopStartedAt(profile(root, 'closed'), { bootedAt }), null);
    assert.equal(desktopStartedAt(path.join(root, 'missing'), { bootedAt }), null);
    // Windows removes the lock with the process, but not when the whole machine goes down.
    assert.equal(desktopStartedAt(profile(root, 'crashed', Date.parse('2026-12-21T20:00:00Z')), { bootedAt }), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reports the start time of every Windows profile', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-running-all-'));
  try {
    const started = Date.now() - 1000;
    const times = await desktopStartTimes({ personal: profile(root, 'a', started), work: profile(root, 'b') }, { platform: 'win32' });
    assert.equal(Math.round(times.personal / 1000), Math.round(started / 1000));
    assert.equal(times.work, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('on a Mac any running Claude counts for every profile', async () => {
  const profiles = { personal: '/x/Claude', work: '/x/Work' };
  const listed = (lines) => async () => lines;
  const line = '/Applications/Claude.app/Contents/MacOS/Claude';
  const open = await desktopStartTimes(profiles, { platform: 'darwin', listProcesses: listed(`/bin/zsh\n${line}\n`) });
  assert.ok(open.personal && open.work);
  assert.deepEqual(await desktopStartTimes(profiles, { platform: 'darwin', listProcesses: listed('/bin/zsh\n') }), { personal: null, work: null });
});
