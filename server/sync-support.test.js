import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBackup, listBackups, backupsDir, moveToTrash, writeFileAtomic, pruneOldChatBackups, withSyncLock } from './sync-support.js';

test('backups land in the state dir backups folder, are unique and pruned', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sync-support-'));
  try {
    const state = path.join(root, 'state');
    const file = path.join(root, 'config.json');
    fs.writeFileSync(file, '{}');
    mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
    const made = [];
    for (let i = 0; i < 9; i++) made.push(createBackup(file, 'x', { keep: 3, stateDir: state }));
    mock.timers.reset();
    assert.equal(new Set(made).size, 9); // same-millisecond writes get distinct names
    const kept = listBackups(file, 'x', { stateDir: state });
    assert.deepEqual(kept, made.slice(-3));
    assert.ok(kept.every((name) => name.startsWith(backupsDir(state))));
    assert.deepEqual(fs.readdirSync(root).sort(), ['config.json', 'state']);
    // Directories are backed up too, and a second file with the same name does not collide.
    const dir = path.join(root, 'sub', 'config.json');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, '{"other":1}');
    createBackup(dir, 'x', { stateDir: state });
    assert.equal(listBackups(file, 'x', { stateDir: state }).length, 3);
    assert.equal(listBackups(dir, 'x', { stateDir: state }).length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('moveToTrash keeps the content and removes the original', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sync-trash-'));
  try {
    const file = path.join(root, 'local_a.json');
    fs.writeFileSync(file, 'data');
    const moved = moveToTrash(file, 'chats', { stateDir: path.join(root, 'state') });
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.readFileSync(moved, 'utf8'), 'data');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an atomic write reaches the disk before it replaces the old file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sync-atomic-'));
  const steps = [];
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  try {
    const file = path.join(root, 'config.json');
    fs.writeFileSync(file, 'old');
    mock.method(fs, 'fsyncSync', (fd) => { steps.push('flush'); return sync(fd); });
    mock.method(fs, 'renameSync', (from, to) => { steps.push('rename'); return rename(from, to); });
    writeFileAtomic(file, 'new');
    // Renaming unflushed data is how a power cut turned Desktop files into runs of NUL bytes.
    assert.deepEqual(steps, ['flush', 'rename']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.deepEqual(fs.readdirSync(root), ['config.json']);
  } finally { mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a replaced file keeps its permissions', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sync-mode-'));
  try {
    const file = path.join(root, 'login.json');
    fs.writeFileSync(file, 'old', { mode: 0o600 });
    writeFileAtomic(file, 'new');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a backup can hold given content instead of a copy of the file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sync-content-'));
  try {
    const stateDir = path.join(root, 'state');
    const file = path.join(root, 'local_a.json');
    fs.writeFileSync(file, 'the whole large record');
    const backup = createBackup(file, 'sync', { stateDir, content: 'only what matters' });
    assert.equal(fs.readFileSync(backup, 'utf8'), 'only what matters');
    assert.deepEqual(listBackups(file, 'sync', { stateDir }), [backup]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('old chat backups are removed by age, everything else is left alone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sync-prune-'));
  try {
    const now = Date.parse('2026-12-23T12:00:00Z');
    const names = {
      oldChat: 'local_aa.json-1234abcd.backup-stale-2026-10-01T10-00-00-000Z',
      newChat: 'local_aa.json-1234abcd.backup-stale-2026-12-20T10-00-00-000Z',
      plainOld: 'local_bb.json.backup-2026-10-01T10-00-00-000Z-2',
      config: 'claude_desktop_config.json-1234abcd.backup-2026-10-01T10-00-00-000Z',
      pointer: 'local_aa.json',
    };
    for (const name of Object.values(names)) fs.writeFileSync(path.join(root, name), 'x');
    assert.equal(pruneOldChatBackups([root, path.join(root, 'missing')], { now }), 2);
    assert.deepEqual(fs.readdirSync(root).sort(), [names.newChat, names.config, names.pointer].sort());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('two syncs never overlap, and a lock of a process that ended does not block', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sync-lock-'));
  try {
    const events = [];
    const work = (name) => () => new Promise((resolve) => { events.push(`${name} starts`); setTimeout(() => { events.push(`${name} ends`); resolve(name); }, 150); });
    assert.deepEqual(await Promise.all([withSyncLock(stateDir, work('a')), withSyncLock(stateDir, work('b'))]), ['a', 'b']);
    assert.deepEqual(events, ['a starts', 'a ends', 'b starts', 'b ends']);
    const lock = path.join(stateDir, 'sync.lock');
    fs.writeFileSync(lock, '999999999');
    assert.equal(await withSyncLock(stateDir, async () => 'done', { waitMs: 0 }), 'done');
    fs.writeFileSync(lock, String(process.pid));
    await assert.rejects(withSyncLock(stateDir, async () => 'done', { waitMs: 0 }), /still running/);
    fs.utimesSync(lock, new Date(0), new Date(0));
    assert.equal(await withSyncLock(stateDir, async () => 'done', { waitMs: 0 }), 'done');
    await assert.rejects(withSyncLock(stateDir, async () => { throw new Error('boom'); }), /boom/);
    assert.equal(fs.existsSync(lock), false);
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});
