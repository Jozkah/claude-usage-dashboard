import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatIndex, desktopLogFolder, desktopNeedsSignIn, findDesktopProfiles, findMacDesktopProfiles, findWindowsDesktopProfiles } from './desktop-profiles.js';

function profile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profile-'));
  const leaf = path.join(root, 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(leaf, { recursive: true });
  return { root, leaf, chat: path.join(leaf, 'local_abc.json'), done: () => { mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('the index reads a chat record once and again only after it changed', () => {
  const { root, chat, done } = profile();
  try {
    fs.writeFileSync(chat, JSON.stringify({ sessionId: 'local_abc', title: 'One', remoteMcpServersConfig: [1, 2, 3] }));
    const index = createChatIndex();
    const read = mock.method(fs, 'readFileSync');
    const count = () => read.mock.calls.filter((call) => call.arguments[0] === chat).length;
    assert.deepEqual(index.read(root).chats.get('local_abc.json').facts, { sessionId: 'local_abc', title: 'One' });
    index.read(root);
    assert.equal(count(), 1);
    fs.writeFileSync(chat, '\0'.repeat(50));
    const damaged = index.read(root).chats.get('local_abc.json');
    assert.deepEqual([damaged.damaged, damaged.facts, count()], [true, null, 2]);
    fs.writeFileSync(chat, JSON.stringify({ title: 'Two, repaired' }));
    assert.equal(index.read(root).chats.get('local_abc.json').facts.title, 'Two, repaired');
    fs.rmSync(chat);
    assert.equal(index.read(root).chats.size, 0);
  } finally { done(); }
});

test('the index lists deleted chats and knows an account nobody signed in to', () => {
  const { root, leaf, done } = profile();
  try {
    const index = createChatIndex();
    fs.writeFileSync(path.join(leaf, 'deleted_ABC'), '123');
    fs.writeFileSync(path.join(leaf, 'archived-sessions.idx'), '{}');
    const view = index.read(root);
    assert.deepEqual([view.leaf, view.chats.size, [...view.deleted]], [leaf, 0, [['abc', path.join(leaf, 'deleted_ABC')]]]);
    fs.rmSync(path.join(root, 'claude-code-sessions'), { recursive: true });
    assert.equal(index.read(root), null);
  } finally { done(); }
});

test('uses the folders of the signed-in accounts, otherwise the one used last', () => {
  const { root, leaf, chat, done } = profile();
  try {
    const other = path.join(root, 'claude-code-sessions', 'other-account', 'org');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'local_dd.json'), '{}');
    fs.utimesSync(path.join(other, 'local_dd.json'), new Date(1000), new Date(1000));
    fs.writeFileSync(chat, '{}');
    const index = createChatIndex();
    assert.deepEqual(index.read(root).leaves, [leaf]);
    const config = (scopes) => fs.writeFileSync(path.join(root, 'claude_desktop_config.json'), JSON.stringify({ preferences: { epitaxyPrefs: { 'dframe-code-sections': scopes } } }));
    config({ 'other-account/org': {} });
    assert.deepEqual(index.read(root).leaves, [other]);
    config({ 'other-account/org': {}, 'account/org': {}, 'third/org': {} });
    assert.deepEqual(index.read(root).leaves, [leaf, other]);
  } finally { done(); }
});

test('the chats of a profile are those of the account that is signed in, also right after another one signed in', () => {
  const { root, leaf, chat, done } = profile();
  try {
    fs.writeFileSync(chat, '{}');
    const signIn = (account, org) => fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ lastKnownAccountUuid: account, lastActiveOrgUuid: org }));
    const index = createChatIndex();
    signIn('new-account', 'new-org');
    const own = path.join(root, 'claude-code-sessions', 'new-account', 'new-org');
    const view = index.read(root);
    assert.deepEqual([view.leaf, view.leaves, view.chats.size], [own, [], 0]);
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'local_dd.json'), '{}');
    assert.deepEqual([...index.read(root).chats.keys()], ['local_dd.json']);
    signIn('account', 'org');
    assert.deepEqual([index.read(root).leaf, [...index.read(root).chats.keys()]], [leaf, ['local_abc.json']]);
    signIn('ACCOUNT', 'Org'); // ids are the same in any case
    assert.equal(index.read(root).leaf, leaf);
    signIn('new-account', undefined); // signed out: the folder used last
    fs.utimesSync(path.join(own, 'local_dd.json'), new Date(1000), new Date(1000));
    assert.equal(index.read(root).leaf, leaf);
    signIn('..', '..');
    assert.equal(index.read(root).leaf, leaf);
  } finally { done(); }
});

test('discovers signed-in macOS Desktop profiles without including empty profiles', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mac-profiles-'));
  try {
    const support = path.join(home, 'Library', 'Application Support');
    const personal = path.join(support, 'Claude');
    const work = path.join(support, 'ClaudeProfiles', 'Work');
    const empty = path.join(support, 'ClaudeProfiles', 'Empty');
    for (const profile of [personal, work]) {
      fs.mkdirSync(path.join(profile, 'claude-code-sessions', 'account', 'device'), { recursive: true });
      fs.writeFileSync(path.join(profile, 'claude-code-sessions', 'account', 'device', 'local_abc.json'), '{}');
    }
    fs.mkdirSync(empty, { recursive: true });
    assert.deepEqual(findMacDesktopProfiles(home), { personal, work });
    assert.deepEqual(findDesktopProfiles({ platform: 'darwin', home }), { personal, work });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('reports a clear error when the Packages folder is missing', { skip: process.platform !== 'win32' && 'Claude Desktop profiles exist on Windows only' }, () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-no-packages-'));
  try {
    assert.throws(() => findWindowsDesktopProfiles(local), /packages folder not found/);
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
});

test('discovers migrated Personal profile and existing Work profile', { skip: process.platform !== 'win32' && 'Claude Desktop profiles exist on Windows only' }, () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profile-paths-'));
  try {
    const root = path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache');
    const personal = path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc');
    const work = path.join(root, 'Local', 'ClaudeProfiles', 'Work');
    fs.mkdirSync(path.join(root, 'Roaming', 'Claude', 'claude-code-sessions'), { recursive: true });
    fs.mkdirSync(path.join(personal, 'claude-code-sessions'), { recursive: true });
    fs.mkdirSync(path.join(work, 'claude-code-sessions'), { recursive: true });
    assert.deepEqual(findWindowsDesktopProfiles(local), { personal, work });
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
});

test('discovers additional isolated Desktop profiles', { skip: process.platform !== 'win32' && 'Claude Desktop profiles exist on Windows only' }, () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-extra-profile-'));
  try {
    const root = path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache');
    const personal = path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc');
    const work = path.join(root, 'Local', 'ClaudeProfiles', 'Work');
    const third = path.join(local, 'ClaudeProfiles', 'Third');
    for (const profile of [personal, work, third]) {
      fs.mkdirSync(path.join(profile, 'claude-code-sessions'), { recursive: true });
    }
    fs.mkdirSync(path.join(third, 'claude-code-sessions', 'third-account', 'device'), { recursive: true });
    assert.deepEqual(findWindowsDesktopProfiles(local), { personal, work, third });
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
});

test('discovers a newly signed-in profile without requiring a Work profile', { skip: process.platform !== 'win32' && 'Claude Desktop profiles exist on Windows only' }, () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-new-profile-'));
  try {
    const personal = path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc');
    const work2 = path.join(local, 'ClaudeProfiles', 'Work2');
    fs.mkdirSync(path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache'), { recursive: true });
    fs.mkdirSync(path.join(personal, 'claude-code-sessions'), { recursive: true });
    fs.mkdirSync(path.join(work2, 'claude-code-sessions', 'account', 'device'), { recursive: true });
    assert.deepEqual(findWindowsDesktopProfiles(local), { personal, work2 });
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
});

test('a profile whose sign-in is too old is recognized from its settings file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-sign-in-'));
  try {
    const file = path.join(root, 'config.json');
    assert.equal(desktopNeedsSignIn(root), false);
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ 'oauth:tokenCacheV2': 'encrypted', 'oauth:staleSessionLatch': 'encrypted' }));
    assert.equal(desktopNeedsSignIn(root), true);
    fs.writeFileSync(file, JSON.stringify({ 'oauth:tokenCacheV2': 'encrypted' }));
    assert.equal(desktopNeedsSignIn(root), false);
    fs.writeFileSync(file, '{"oauth:stale');
    assert.equal(desktopNeedsSignIn(root), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the log of the installed app is outside its profile, unless an older version still writes it there', () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-logs-'));
  try {
    const folders = { own: path.join(local, 'profile', 'logs'), installed: path.join(local, 'Claude', 'logs') };
    const write = (folder, minute) => {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'main.log'), '');
      fs.utimesSync(path.join(folder, 'main.log'), new Date(minute * 60e3), new Date(minute * 60e3));
    };
    const folderOf = (id) => desktopLogFolder(id, path.join(local, 'profile'), local);
    assert.equal(folderOf('personal'), folders.own);
    write(folders.own, 1); write(folders.installed, 2);
    assert.deepEqual([folderOf('personal'), folderOf('work')], [folders.installed, folders.own]);
    write(folders.own, 3);
    assert.equal(folderOf('personal'), folders.own);
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
});
