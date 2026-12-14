import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeAccounts, uniqueIds, validateConfigDir, newClaudeConfigDir, sanitizeHistory, historyPoints, sessionFileFresh, credentialsExpired, loginEnv } from './account-utils.js';

test('loginEnv puts ~/.local/bin first when claude.exe is there and not on PATH', () => {
  const home = path.join('C:', 'Users', 'me');
  const localBin = path.join(home, '.local', 'bin');
  const env = { Path: path.join('C:', 'Windows') + path.delimiter + path.join('C:', 'tools') };
  const out = loginEnv(env, home, (p) => p === path.join(localBin, 'claude.exe'));
  assert.equal(out.Path, [localBin, env.Path].join(path.delimiter));
  assert.equal(out.PATH, undefined);
});

test('loginEnv leaves PATH alone when claude is already listed or missing', () => {
  const home = path.join('C:', 'Users', 'me');
  const localBin = path.join(home, '.local', 'bin');
  const listed = { PATH: localBin + path.delimiter + 'x' };
  assert.equal(loginEnv(listed, home, () => true).PATH, listed.PATH);
  const bare = { PATH: 'x' };
  assert.equal(loginEnv(bare, home, () => false).PATH, 'x');
});

test('normalizeAccounts drops malformed and duplicate entries', () => {
  const good = { id: 'a', name: 'A', configDir: '/x' };
  const { accounts, dropped } = normalizeAccounts([good, null, 'x', { id: 'x', name: 'X' }, { ...good }]);
  assert.deepEqual(accounts, [good]);
  assert.equal(dropped.length, 4);
});

test('keeps only valid manually confirmed Team seat labels', () => {
  const base = { id: 'work', name: 'Work', configDir: '/work' };
  assert.deepEqual(normalizeAccounts([{ ...base, seatTier: 'premium' }]).accounts[0], { ...base, seatTier: 'premium' });
  assert.deepEqual(normalizeAccounts([{ ...base, seatTier: 'guessed' }]).accounts[0], base);
  assert.deepEqual(normalizeAccounts([{ ...base, provider: 'codex', seatTier: 'standard' }]).accounts[0], { ...base, provider: 'codex' });
});

test('uniqueIds suffixes collisions', () => {
  assert.deepEqual(uniqueIds([{ id: 'work' }, { id: 'work' }, { id: 'work' }]).map((e) => e.id), ['work', 'work-2', 'work-3']);
});

test('validateConfigDir requires an existing, new directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  try {
    assert.equal(validateConfigDir(dir), path.resolve(dir));
    assert.throws(() => validateConfigDir(path.join(dir, 'nope')), /does not exist/);
    assert.throws(() => validateConfigDir(dir, [dir]), /already added/);
    const file = path.join(dir, 'f'); fs.writeFileSync(file, '');
    assert.throws(() => validateConfigDir(file), /directory/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('new Claude folders must be named profiles directly under home', () => {
  const home = path.join(os.tmpdir(), 'account-home');
  assert.equal(newClaudeConfigDir('~/.claude-team', home), path.join(home, '.claude-team'));
  assert.throws(() => newClaudeConfigDir('~/other/.claude-team', home), /directly in your home/);
  assert.throws(() => newClaudeConfigDir('~/.codex', home), /named like/);
  assert.throws(() => newClaudeConfigDir('~/../.claude-team', home), /directly in your home/);
});

test('history sanitising and safe lookup', () => {
  assert.deepEqual(Object.keys(sanitizeHistory(null)), []);
  const h = sanitizeHistory({ a: { five_hour: [[1, 2], 'bad', [3]] }, b: 5 });
  assert.deepEqual(historyPoints(h, 'a', 'five_hour'), [[1, 2]]);
  assert.deepEqual(historyPoints(h, 'a', 'constructor'), []);
  assert.deepEqual(historyPoints(h, '__proto__', 'x'), []);
});

test('session freshness and credential expiry', () => {
  const now = 1e9;
  assert.ok(sessionFileFresh(5, now - 1000, now));
  assert.ok(!sessionFileFresh(0, now, now));
  assert.ok(!sessionFileFresh(5, now - 48 * 3600e3, now));
  assert.ok(credentialsExpired({ expiresAt: now - 1 }, now));
  assert.ok(!credentialsExpired({ expiresAt: now + 1 }, now));
  assert.ok(!credentialsExpired({}, now));
});

test('desktopProfileFor maps config folders to Claude Desktop profiles', async () => {
  const { desktopProfileFor } = await import('./account-utils.js');
  const path = await import('node:path');
  const home = path.resolve('/home/u');
  assert.deepEqual(desktopProfileFor(path.join(home, '.claude'), home), { kind: 'personal' });
  assert.deepEqual(desktopProfileFor(path.join(home, '.claude-work'), home), { kind: 'profile', name: 'Work' });
  assert.deepEqual(desktopProfileFor(path.join(home, '.claude-work2'), home), { kind: 'profile', name: 'Work2' });
  assert.equal(desktopProfileFor(path.join(home, 'elsewhere', '.claude-x'), home), null);
  assert.equal(desktopProfileFor(path.join(home, '.claude-a b'), home), null);
  assert.equal(desktopProfileFor(path.join(home, 'other'), home), null);
});
