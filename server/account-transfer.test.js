import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportAccountManifest, importAccountManifest } from './account-transfer.js';

test('transfers account names and home-relative folders between Windows and macOS', () => {
  const source = [
    { id: 'personal', name: 'Personal', configDir: 'C:\\Users\\Me\\.claude' },
    { id: 'work', name: 'Work', configDir: 'C:\\Users\\Me\\.claude-work', seatTier: 'premium' },
  ];
  const manifest = exportAccountManifest(source, 'C:\\Users\\Me', path.win32);
  assert.deepEqual(manifest.accounts.map((account) => account.folder), ['.claude', '.claude-work']);
  assert.equal(JSON.stringify(manifest).includes('C:\\Users'), false);
  const imported = importAccountManifest(manifest, '/Users/me', [], path.posix);
  assert.deepEqual(imported.accounts.map((account) => account.configDir),
    ['/Users/me/.claude', '/Users/me/.claude-work']);
  assert.equal(imported.accounts[1].seatTier, 'premium');
});

test('preserves local account entries and rejects paths outside home', () => {
  const manifest = { version: 1, accounts: [{ id: 'personal', name: 'Personal', folder: '.claude' }] };
  const local = [{ id: 'personal', name: 'My account', configDir: '/Users/me/.claude' }];
  assert.deepEqual(importAccountManifest(manifest, '/Users/me', local, path.posix).accounts, local);
  assert.throws(() => importAccountManifest({ version: 1, accounts: [
    { id: 'work', name: 'Work', folder: '../other' },
  ] }, '/Users/me', [], path.posix), /invalid path/);
  assert.throws(() => exportAccountManifest([
    { id: 'outside', name: 'Outside', configDir: 'D:\\Other\\.claude' },
  ], 'C:\\Users\\Me', path.win32), /relative/);
});

test('a list that names one folder twice adds it once', () => {
  const manifest = { version: 1, accounts: [{ id: 'main', name: 'Main', folder: '.claude' }, { id: 'again', name: 'Again', folder: '.claude' }] };
  const result = importAccountManifest(manifest, '/Users/me', [], path.posix);
  assert.deepEqual([result.accounts.map((account) => account.id), result.skipped], [['main'], 1]);
});

test('a folder that is already listed is not added again, and a taken id gets a number', () => {
  const manifest = { version: 1, accounts: [{ id: 'main', name: 'Main', folder: '.claude' }, { id: 'work', name: 'Work', folder: '.claude-work' }] };
  const local = [{ id: 'personal', name: 'Mine', configDir: '/Users/me/.claude' }, { id: 'work', name: 'Other work', configDir: '/Users/me/.claude-other' }];
  const result = importAccountManifest(manifest, '/Users/me', local, path.posix);
  assert.deepEqual(result.accounts.map((account) => [account.id, account.configDir]),
    [['personal', '/Users/me/.claude'], ['work', '/Users/me/.claude-other'], ['work-2', '/Users/me/.claude-work']]);
  assert.deepEqual([result.added.length, result.skipped], [1, 1]);
});

test('the script exports the accounts of a computer that never saved a list, and imports next to ~ folders', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-'));
  try {
    const script = fileURLToPath(new URL('../scripts/transfer-accounts.mjs', import.meta.url));
    const run = (...args) => execFileSync(process.execPath, [script, ...args], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, DATA_DIR: home }, encoding: 'utf8' });
    for (const folder of ['.claude', '.claude-work']) fs.mkdirSync(path.join(home, folder));
    run('export', 'list.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'list.json'), 'utf8')).accounts.map((account) => account.folder), ['.claude', '.claude-work']);
    fs.rmSync(path.join(home, '.claude-work'), { recursive: true });
    const saved = path.join(home, '.claude-usage-dashboard.json');
    fs.writeFileSync(saved, JSON.stringify({ accounts: [{ id: 'personal', name: 'Personal', configDir: '~/.claude' }] }));
    assert.match(run('import', 'list.json'), /Imported 1 account.*1 .*already/s);
    assert.deepEqual(JSON.parse(fs.readFileSync(saved, 'utf8')).accounts.map((account) => account.configDir), ['~/.claude', path.join(home, '.claude-work')]);
    assert.deepEqual(['~', '.claude-work'].map((folder) => fs.existsSync(path.join(home, folder))), [false, true]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
