import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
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
