import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBackup, listBackups } from './sync-support.js';
import { desktopStartedAt } from './desktop-running.js';
import { syncDesktopSidebars, desktopLabelSyncStatus, encodeLocalStorageValue, decodeLocalStorageValue } from './desktop-label-sync.js';
import { openStore, signOut, storeKey, writeSidebar } from './test-sidebar.js';

/** Runs `use` with closed Desktop profiles in a temporary folder. */
async function withProfiles(use) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sidebar-'));
  const stateDir = path.join(root, 'state');
  const configOf = (id) => path.join(root, id, 'claude_desktop_config.json');
  const world = {
    stateDir, configOf, profiles: {},
    async add(id, { groups = [], assignments = {}, chats = ['a', 'b', 'c'], owner, sections } = {}) {
      const scope = `${id}-account/org`;
      const leaf = path.join(root, id, 'claude-code-sessions', `${id}-account`, 'org');
      fs.mkdirSync(leaf, { recursive: true });
      for (const chat of chats) fs.writeFileSync(path.join(leaf, `local_${chat}.json`), JSON.stringify({ sessionId: `local_${chat}`, title: chat }));
      await writeSidebar(path.join(root, id), scope, { groups, assignments, owner, sections });
      world.profiles[id] = path.join(root, id);
    },
    read(id) {
      const prefs = JSON.parse(fs.readFileSync(configOf(id), 'utf8')).preferences.epitaxyPrefs;
      const scope = `${id}-account/org`;
      const { groups, assignments } = prefs['dframe-group-scopes'][scope];
      return { groups: groups.map((group) => group.name), sections: prefs['dframe-code-sections'][scope].sections.map((section) => section.name || section.id),
        chats: Object.fromEntries(Object.entries(assignments).map(([chat, group]) => [chat.slice('code:local_'.length), groups.find((entry) => entry.id === group)?.name])) };
    },
    /** Changes the sidebar the way a running Claude mirrors it to its settings file. */
    edit(id, change) {
      const config = JSON.parse(fs.readFileSync(configOf(id), 'utf8'));
      const scope = `${id}-account/org`;
      change(config.preferences.epitaxyPrefs['dframe-group-scopes'][scope], config.preferences.epitaxyPrefs['dframe-code-sections'][scope]);
      fs.writeFileSync(configOf(id), JSON.stringify(config));
      const later = new Date(Date.now() + 5000 * (world.edits = (world.edits || 0) + 1));
      fs.utimesSync(configOf(id), later, later);
    },
    async store(id) {
      const db = await openStore(path.join(root, id), { createIfMissing: false });
      const get = async (name) => decodeLocalStorageValue(await db.get(storeKey(name)));
      const [store, pending] = [JSON.parse(await get('dframe-store')).state, await get('ccd-sync-pending:ccd/dframe-store')];
      await db.close();
      return { store, pending };
    },
    sync: (settings = {}) => syncDesktopSidebars(world.profiles, { stateDir, ...settings }),
  };
  try { await use(world); }
  finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}

const trips = { id: 'g-trips', name: 'Trips' };
const games = { id: 'g-games', name: 'Games' };
/** Nobody has chosen how Recents is listed: Claude lists it by project then. */
const byProject = (state, view) => { delete view.sections.at(-1).groupBy; };

test('closed accounts get the groups of all accounts, open ones are only read', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips], assignments: { a: trips.id, b: trips.id } });
  await w.add('work', { groups: [{ id: 'other-id', name: 'trips' }, games], assignments: { b: 'other-id', c: games.id } });
  const before = fs.readFileSync(w.configOf('personal'), 'utf8');
  const first = await w.sync({ targets: ['work'] });
  assert.deepEqual([first.updated, first.groups, first.assignments], [1, 2, 3]);
  assert.equal(fs.readFileSync(w.configOf('personal'), 'utf8'), before);
  const merged = { groups: ['Trips', 'Games'], sections: ['pinned', 'Trips', 'Games', 'sessions'], chats: { a: 'Trips', b: 'Trips', c: 'Games' } };
  assert.deepEqual(w.read('work'), merged);
  assert.equal(JSON.parse(fs.readFileSync(w.configOf('work'), 'utf8')).other, 'setting');
  // Claude reads its own database, and must send this version to its server instead of fetching the old one.
  const { store, pending } = await w.store('work');
  assert.deepEqual(store.customGroupsByScope['work-account/org'].groups.map((group) => group.name), ['Trips', 'Games']);
  assert.deepEqual(store.codeSidebarByScope['work-account/org'].sections.map((section) => section.id), ['pinned', 'g-trips', 'g-games', 'sessions']);
  assert.equal(pending, 'work-account/org');
  assert.equal((await w.sync()).updated, 1); // Personal is closed now
  assert.deepEqual(w.read('personal'), merged);
  assert.equal((await w.sync()).updated, 0);
}));

test('moves, deletions and names count wherever they were made, although other windows still show the old state', () => withProfiles(async (w) => {
  for (const id of ['personal', 'work', 'third']) await w.add(id, { groups: [trips, games], assignments: { a: trips.id, b: games.id } });
  await w.sync();
  w.edit('work', (state) => { state.assignments['code:local_a'] = games.id; });
  await w.sync({ targets: ['third'] }); // Personal and Work are open
  assert.equal(w.read('third').chats.a, 'Games');
  w.edit('personal', (state, view) => {
    state.groups = [{ ...games, name: 'Play' }];
    delete state.assignments['code:local_a'];
    view.sections = view.sections.filter((section) => section.id !== trips.id);
  });
  await w.sync({ targets: ['third'] });
  assert.deepEqual(w.read('third'), { groups: ['Play'], sections: ['pinned', 'Play', 'sessions'], chats: { a: 'Play', b: 'Play' } });
  await w.sync();
  for (const id of ['personal', 'work']) assert.deepEqual(w.read(id), w.read('third'));
}));

test('one account with damaged settings does not stop the others, and gets its own back when it is closed', () => withProfiles(async (w) => {
  for (const id of ['personal', 'work', 'third']) await w.add(id, { groups: [trips], assignments: { a: trips.id } });
  createBackup(w.configOf('third'), '', { stateDir: w.stateDir });
  fs.writeFileSync(w.configOf('third'), '\0'.repeat(500)); // what a power cut leaves behind
  w.edit('personal', (state) => { state.assignments['code:local_b'] = trips.id; });
  const errors = [];
  await w.sync({ targets: ['work'], errors });
  assert.equal(w.read('work').chats.b, 'Trips');
  assert.equal(errors.length, 1);
  assert.match(errors[0].error, /^third: /);
  await w.sync();
  assert.deepEqual(w.read('third'), w.read('personal'));
  assert.equal(listBackups(w.configOf('third'), 'damaged', { stateDir: w.stateDir }).length, 1);
}));

test('a store of another account is left alone, without leftovers, and the rest is still written', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips], assignments: { a: trips.id } });
  await w.add('work', { owner: 'someone-else' });
  await w.add('third');
  const before = fs.readFileSync(w.configOf('work'), 'utf8');
  const errors = [];
  assert.equal((await w.sync({ errors })).updated, 1);
  assert.match(errors[0].error, /work: The sidebar store belongs to another account/);
  assert.equal(fs.readFileSync(w.configOf('work'), 'utf8'), before);
  assert.deepEqual(w.read('third').groups, ['Trips']);
  assert.deepEqual(listBackups(path.join(w.profiles.work, 'Local Storage', 'leveldb'), '', { stateDir: w.stateDir }), []);
}));

test('of several accounts in one profile the signed-in one is written', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips], assignments: { a: trips.id } });
  await w.add('work');
  const config = JSON.parse(fs.readFileSync(w.configOf('work'), 'utf8'));
  const prefs = config.preferences.epitaxyPrefs;
  prefs['dframe-group-scopes']['old/org'] = { groups: [], assignments: {}, order: {} };
  prefs['dframe-code-sections']['old/org'] = { sections: [{ id: 'sessions', kind: 'sessions' }] };
  fs.writeFileSync(w.configOf('work'), JSON.stringify(config));
  const result = await w.sync({ targets: ['work'] });
  assert.deepEqual([result.skippedScopes, result.updated], [['work#old/org'], 1]);
  assert.deepEqual(w.read('work').groups, ['Trips']);
}));

test('when another account signs in to a profile, only its sidebar is written and waited for', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips], assignments: { a: trips.id } });
  await w.add('work');
  const config = JSON.parse(fs.readFileSync(w.configOf('work'), 'utf8'));
  const prefs = config.preferences.epitaxyPrefs;
  prefs['dframe-group-scopes']['old/org'] = { groups: [], assignments: {}, order: {} };
  prefs['dframe-code-sections']['old/org'] = { sections: [{ id: 'sessions', kind: 'sessions' }] };
  fs.writeFileSync(w.configOf('work'), JSON.stringify(config));
  fs.writeFileSync(path.join(w.profiles.work, 'config.json'), JSON.stringify({ lastKnownAccountUuid: 'work-account', lastActiveOrgUuid: 'org' }));
  assert.equal((await w.sync({ targets: ['personal'] })).waiting.work, 1);
  const result = await w.sync();
  assert.deepEqual([result.skippedScopes, result.updated, w.read('work').groups], [['work#old/org'], 1, ['Trips']]);
  assert.equal((await w.sync({ targets: ['personal'] })).waiting.work, 0);
}));

test('a closed profile nobody is signed in to is left alone, and keeps its groups for the next sign-in', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips], assignments: { a: trips.id } });
  await w.add('work', { groups: [trips], assignments: { a: trips.id } });
  await w.sync();
  await signOut(w.profiles.work);
  w.edit('personal', (groups) => { groups.assignments['code:local_b'] = trips.id; });
  const before = fs.readFileSync(w.configOf('work'), 'utf8');
  const errors = [];
  assert.equal((await w.sync({ errors })).updated, 0);
  assert.deepEqual(errors, []);
  assert.equal(fs.readFileSync(w.configOf('work'), 'utf8'), before);
  assert.deepEqual(listBackups(path.join(w.profiles.work, 'Local Storage', 'leveldb'), '', { stateDir: w.stateDir }), []);
  // Signed in again: the window starts with the groups it had, which is not a new decision of the person.
  await w.sync({ targets: ['personal', 'third'] });
  assert.deepEqual(w.read('personal').chats, { a: 'Trips', b: 'Trips' });
}));

test('an account that shows no groups for a while does not bring back its old ones as something new', () => withProfiles(async (w) => {
  const many = ['one', 'two', 'three', 'four'].map((id) => ({ id: `g-${id}`, name: id }));
  await w.add('personal', { groups: many, assignments: { a: 'g-one', b: 'g-one' } });
  await w.add('work', { groups: many, assignments: { a: 'g-one', b: 'g-one' } });
  await w.sync();
  const old = fs.readFileSync(w.configOf('work'), 'utf8');
  w.edit('work', (groups, sections) => { groups.groups = []; groups.assignments = {}; sections.sections = [{ id: 'sessions', kind: 'sessions' }]; });
  await w.sync({ targets: ['personal'] });
  w.edit('personal', (groups) => { groups.assignments['code:local_a'] = 'g-two'; });
  await w.sync({ targets: ['personal'] });
  fs.writeFileSync(w.configOf('work'), old);
  await w.sync({ targets: ['personal'] });
  assert.deepEqual(w.read('personal').chats, { a: 'two', b: 'one' });
}));

test('chats an account does not have are not listed there, but come along later', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips], assignments: { a: trips.id, b: trips.id } });
  await w.add('work', { chats: ['a'] });
  await w.sync();
  assert.deepEqual(w.read('work').chats, { a: 'Trips' });
  fs.writeFileSync(path.join(w.profiles.work, 'claude-code-sessions', 'work-account', 'org', 'local_b.json'), '{"sessionId":"local_b"}');
  await w.sync();
  assert.deepEqual(w.read('work').chats, { a: 'Trips', b: 'Trips' });
  assert.deepEqual(w.read('personal').chats, { a: 'Trips', b: 'Trips' });
}));

test('a project gets no second heading in Recents next to its group, unless the person chose that list', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips], assignments: { a: trips.id } });
  await w.add('work');
  await w.add('third');
  for (const id of ['personal', 'work']) w.edit(id, byProject);
  w.edit('third', (state, view) => { view.sections.at(-1).groupBy = 'folder'; });
  await w.sync();
  const recents = (id) => JSON.parse(fs.readFileSync(w.configOf(id), 'utf8')).preferences.epitaxyPrefs['dframe-code-sections'][`${id}-account/org`].sections.at(-1);
  assert.deepEqual(['personal', 'work', 'third'].map((id) => [recents(id).id, recents(id).groupBy]), [['sessions', 'none'], ['sessions', 'none'], ['sessions', 'folder']]);
  assert.equal((await w.store('work')).store.codeSidebarByScope['work-account/org'].sections.at(-1).groupBy, 'none');
  assert.equal((await w.sync()).updated, 0);
  w.edit('work', byProject);
  assert.deepEqual((await w.sync({ targets: ['personal', 'third'] })).waiting, { work: 0 }); // nothing to restart a window for
}));

test('without any group, Recents stays the way Claude lists it', () => withProfiles(async (w) => {
  for (const id of ['personal', 'work']) {
    await w.add(id);
    w.edit(id, byProject);
  }
  assert.equal((await w.sync()).updated, 0);
}));

test('when accounts disagree before the first sync, the one with the most sorted chats counts', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips, games], assignments: { a: trips.id } });
  await w.add('work', { groups: [trips, games], assignments: { a: games.id, b: games.id } });
  await w.sync();
  assert.deepEqual(w.read('personal').chats, { a: 'Games', b: 'Games' });
}));

test('terminal and cloud chats stay in their group, but only in the account that lists them', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips, games], assignments: { a: trips.id, b: trips.id, c: games.id } });
  await w.add('work', { groups: [{ id: 'other-id', name: 'Trips' }] });
  w.edit('work', (state) => { state.assignments = { 'code:local_cli_1': 'other-id', 'code:session_2': 'other-id', 'code:local_gone': 'other-id' }; });
  await w.sync();
  const config = JSON.parse(fs.readFileSync(w.configOf('work'), 'utf8'));
  assert.deepEqual(config.preferences.epitaxyPrefs['dframe-group-scopes']['work-account/org'].assignments, {
    'code:local_a': trips.id, 'code:local_b': trips.id, 'code:local_c': games.id, 'code:local_cli_1': trips.id, 'code:session_2': trips.id });
  assert.deepEqual(w.read('personal').chats, { a: 'Trips', b: 'Trips', c: 'Games' });
  w.edit('work', (state) => { delete state.assignments['code:session_2']; });
  await w.sync();
  assert.deepEqual(w.read('work').chats, { a: 'Trips', b: 'Trips', c: 'Games', cli_1: 'Trips' });
}));

test('an account that never opened the Code tab is skipped, an unknown sidebar format is reported', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips] });
  await w.add('work', { sections: 'nope' });
  await w.add('third');
  await w.add('fresh');
  fs.rmSync(w.configOf('fresh'));
  const errors = [];
  assert.equal((await w.sync({ errors })).updated, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0].error, /work: The Desktop sidebar format has changed/);
}));

test('an account opened during the sync is not written', () => withProfiles(async (w) => {
  await w.add('personal', { groups: [trips] });
  await w.add('work');
  fs.writeFileSync(path.join(w.profiles.work, 'lockfile'), '');
  const errors = [];
  assert.equal((await w.sync({ errors, isClosed: (profile) => desktopStartedAt(profile) === null })).updated, 0);
  assert.match(errors[0].error, /opened in the meantime/);
  assert.deepEqual(w.read('work').groups, []);
}));

test('encodes non-Latin-1 text and emoji round trip', () => {
  for (const text of ['plain', 'café', '你好', 'rocket 🚀']) {
    assert.equal(decodeLocalStorageValue(encodeLocalStorageValue(text)), text);
  }
});

test('label sync reports availability of the optional classic-level package', async () => {
  assert.deepEqual(await desktopLabelSyncStatus(), { available: true });
});
