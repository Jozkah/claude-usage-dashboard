import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopStartTimes } from './desktop-running.js';
import { createDesktopSync } from './desktop-sync.js';
import { writeSidebar } from './test-sidebar.js';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Two or more Desktop profiles in a temporary home folder. A window is open while its `lockfile` exists. */
async function withDesktop(ids, use) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-sync-'));
  const profiles = Object.fromEntries(ids.map((id) => [id, path.join(home, 'desktop', id)]));
  const leaf = (id) => path.join(profiles[id], 'claude-code-sessions', `${id}-account`, 'org');
  const file = (id, n) => path.join(leaf(id), `local_${uuid(n)}.json`);
  const config = (id) => path.join(profiles[id], 'claude_desktop_config.json');
  const w = {
    home, profiles, file, config, closed: [],
    addSidebar: (id, groups, assignments = {}) => writeSidebar(profiles[id], `${id}-account/org`,
      { groups, assignments: Object.fromEntries(Object.entries(assignments).map(([n, group]) => [uuid(n), group])) }),
    chat(id, n, fields = {}) {
      fs.writeFileSync(file(id, n), JSON.stringify({ sessionId: `local_${uuid(n)}`, cliSessionId: uuid(n + 1000), title: `Chat ${n}`, lastActivityAt: 1000 * n, completedTurns: 1, ...fields }));
    },
    read: (id, n) => { try { return JSON.parse(fs.readFileSync(file(id, n), 'utf8')); } catch { return null; } },
    group(id, n) {
      const state = JSON.parse(fs.readFileSync(config(id), 'utf8')).preferences.epitaxyPrefs['dframe-group-scopes'][`${id}-account/org`];
      return state.groups.find((group) => group.id === state.assignments[`code:local_${uuid(n)}`])?.name;
    },
    /** `agoMs`: how long the window has been open. */
    open(id, agoMs = 0) {
      const file = path.join(profiles[id], 'lockfile');
      fs.writeFileSync(file, '');
      const at = new Date(Date.now() - agoMs);
      fs.utimesSync(file, at, at);
    },
    close: (id) => fs.rmSync(path.join(profiles[id], 'lockfile')),
  };
  for (const id of ids) fs.mkdirSync(leaf(id), { recursive: true });
  w.desktop = createDesktopSync({ home, stateDir: path.join(home, 'state'), findProfiles: () => profiles, log: { log: () => {}, warn: () => {} },
    startTimes: (of) => desktopStartTimes(of, { platform: 'win32' }),
    closeDesktop: async (profile) => { w.closed.push(path.basename(profile)); fs.rmSync(path.join(profile, 'lockfile')); } });
  try { await use(w); }
  finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
}

test('a round brings chats and groups to all accounts and says what open windows do not show yet', () => withDesktop(['personal', 'work', 'third'], async (w) => {
  await w.addSidebar('personal', [{ id: 'g', name: 'Trips' }], { 1: 'g' });
  await w.addSidebar('work', []);
  await w.addSidebar('third', []);
  w.chat('personal', 1);
  w.open('third');
  await w.desktop.sync({ settleMs: 0 });
  // Third has just been started and is still reading its chats, so its records are not touched yet.
  assert.deepEqual(['work', 'third'].map((id) => w.read(id, 1)?.title), ['Chat 1', undefined]);
  assert.equal(w.group('work', 1), 'Trips');
  assert.equal(w.group('third', 1), undefined);
  const { profiles, lastError } = w.desktop.status();
  assert.equal(lastError, null);
  assert.deepEqual(Object.entries(profiles).map(([id, profile]) => [id, profile.open]), [['personal', false], ['work', false], ['third', true]]);
  assert.ok(profiles.third.waiting > 0);
  assert.equal(profiles.work.waiting, 0);
}));

test('closing a window passes its last changes on at once, although the next round is not due', () => withDesktop(['personal', 'work'], async (w) => {
  w.chat('personal', 1);
  w.open('personal', 5000);
  await w.desktop.tick();
  assert.equal(w.read('work', 1).title, 'Chat 1');
  w.chat('personal', 2);
  await w.desktop.tick();
  assert.equal(w.read('work', 2), null); // the next round comes later
  w.close('personal');
  assert.deepEqual(await w.desktop.tick(), { personal: null, work: null });
  assert.equal(w.read('work', 2).title, 'Chat 2');
}));

test('closing a window for a restart waits until it is quiet and brings it up to date', () => withDesktop(['personal', 'work'], async (w) => {
  w.chat('personal', 1);
  w.open('work', 60_000);
  await w.desktop.sync();
  assert.deepEqual(w.desktop.status().profiles.work, { open: true, waiting: 1, working: 0 });
  const written = Date.now();
  fs.writeFileSync(w.config('work'), '{}');
  await w.desktop.close('work', { quietMs: 300 });
  assert.ok(Date.now() - written >= 300);
  assert.deepEqual(w.closed, ['work']);
  assert.equal(w.read('work', 1).title, 'Chat 1');
  assert.deepEqual(w.desktop.status().profiles.work, { open: false, waiting: 0, working: 0 });
}));

test('a window with a working chat stays open, a closed one needs nothing', () => withDesktop(['personal', 'work'], async (w) => {
  w.open('work', 60_000);
  w.chat('work', 1, { turnOpenAt: Date.now() });
  w.chat('work', 2, { turnOpenAt: 1000 }); // left over from an earlier run
  await assert.rejects(w.desktop.close('work', { quietMs: 1 }), /A chat is still working/);
  await w.desktop.close('personal');
  assert.deepEqual(w.closed, []);
  await assert.rejects(w.desktop.close('nobody'), /no Claude Desktop profile/);
}));

test('chat backups older than 30 days are removed, also those next to the chats', () => withDesktop(['personal', 'work'], async (w) => {
  w.chat('personal', 1);
  const name = path.basename(w.file('personal', 1));
  const old = `${name}.backup-2020-01-01T00-00-00-000Z`;
  const recent = `${name}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const folders = [path.dirname(w.file('personal', 1)), path.join(w.home, 'state', 'backups')];
  for (const folder of folders) {
    fs.mkdirSync(folder, { recursive: true });
    for (const file of [old, recent]) fs.writeFileSync(path.join(folder, file), '{}');
  }
  await w.desktop.tick();
  for (const folder of folders) assert.deepEqual([old, recent].map((file) => fs.existsSync(path.join(folder, file))), [false, true]);
}));

test('a chat whose worktree has to be made anew keeps its conversation in an account with linked logs', () => withDesktop(['personal', 'third'], async (w) => {
  const project = path.join(w.home, 'project');
  const logs = path.join(w.home, '.claude', 'projects');
  for (const folder of [project, logs, path.join(w.home, '.claude-third')]) fs.mkdirSync(folder, { recursive: true });
  fs.symlinkSync(logs, path.join(w.home, '.claude-third', 'projects'), 'junction');
  const [lost, worktree] = ['gone-otter-999999', 'calm-euler-0a1b2c'].map((name) => path.join(project, '.claude', 'worktrees', name));
  w.chat('personal', 1, { originCwd: project, worktreePath: lost });
  await w.desktop.sync({ settleMs: 0 });
  fs.mkdirSync(worktree, { recursive: true });
  w.desktop.prepareLogs();
  assert.ok(fs.existsSync(path.join(logs, worktree.replace(/[^a-zA-Z0-9]/g, '-'))));
}));

test('a round cleans the worktree list of closed windows only', () => withDesktop(['personal', 'work'], async (w) => {
  const emptied = path.join(w.home, 'project', '.claude', 'worktrees', 'calm-euler-0a1b2c');
  fs.mkdirSync(emptied, { recursive: true });
  const list = (id) => path.join(w.profiles[id], 'git-worktrees.json');
  for (const id of ['personal', 'work']) fs.writeFileSync(list(id), JSON.stringify({ worktrees: { 'calm-euler-0a1b2c': { path: emptied, leasedBy: 'x' } } }));
  w.open('personal', 60_000);
  await w.desktop.sync();
  assert.deepEqual(['personal', 'work'].map((id) => Object.keys(JSON.parse(fs.readFileSync(list(id), 'utf8')).worktrees).length), [1, 0]);
  assert.equal(w.desktop.status().lastError, null);
}));
