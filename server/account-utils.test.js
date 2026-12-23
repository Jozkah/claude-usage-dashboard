import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeAccounts, uniqueIds, validateConfigDir, newClaudeConfigDir, sanitizeHistory, historyPoints, sessionFileFresh, credentialsExpired, dropSessionVariables, terminalEnv } from './account-utils.js';

test('terminalEnv finds a tool where its installer puts it when PATH lacks that folder', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-env-'));
  const put = (...names) => { const file = path.join(home, ...names); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); return path.dirname(file); };
  const join = (...dirs) => dirs.join(path.delimiter);
  try {
    const LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    const other = path.join(home, 'tools');
    assert.equal(terminalEnv('claude', { Path: other }, home), null); // not installed at all
    const localBin = put('.local', 'bin', 'claude.exe');
    const env = { Path: other };
    assert.deepEqual(terminalEnv('claude', env, home), { Path: join(localBin, other) }); // keeps the name the variable has
    assert.deepEqual(env, { Path: other });
    assert.deepEqual(terminalEnv('claude', { PATH: join(other, localBin) }, home), { PATH: join(other, localBin) });

    // The Codex app brings the command line tool along, in one folder per version.
    assert.equal(terminalEnv('codex', { Path: other, LOCALAPPDATA }, home), null);
    const [older, newer] = ['aaa', 'bbb'].map((version) => put('AppData', 'Local', 'OpenAI', 'Codex', 'bin', version, 'codex.exe'));
    put('AppData', 'Local', 'OpenAI', 'Codex', 'bin', 'ccc', 'rg.exe');
    fs.utimesSync(path.join(older, 'codex.exe'), 1000, 1000);
    assert.equal(terminalEnv('codex', { Path: other, LOCALAPPDATA }, home)?.Path, join(newer, other));
    put('tools', 'codex.cmd'); // installed with npm: that one is used
    assert.equal(terminalEnv('codex', { Path: other, LOCALAPPDATA }, home)?.Path, other);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('variables of the Claude session that started the dashboard are not handed on', () => {
  const session = { CLAUDECODE: '1', CLAUDE_CONFIG_DIR: 'x', CLAUDE_CODE_SESSION_ID: 'x', ANTHROPIC_BASE_URL: 'x', Path: 'p', PORT: '1' };
  dropSessionVariables(session);
  assert.deepEqual(session, { Path: 'p', PORT: '1' });
  const own = { CLAUDE_CODE_GIT_BASH_PATH: 'x', ANTHROPIC_BASE_URL: 'x' }; // set by the person for every program
  dropSessionVariables(own);
  assert.deepEqual(own, { CLAUDE_CODE_GIT_BASH_PATH: 'x', ANTHROPIC_BASE_URL: 'x' });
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
