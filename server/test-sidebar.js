// Test helper: the sidebar of a closed Claude Desktop profile, as Desktop stores it.
import fs from 'node:fs';
import path from 'node:path';
import { ClassicLevel } from 'classic-level';
import { encodeLocalStorageValue } from './desktop-label-sync.js';

export const storeKey = (name) => Buffer.concat([Buffer.from('_https://claude.ai\0', 'latin1'), encodeLocalStorageValue(name)]);
/** @returns {Promise<ClassicLevel<Buffer, Buffer>>} */
export const openStore = async (profile, options = {}) => {
  /** @type {ClassicLevel<Buffer, Buffer>} */
  const db = new ClassicLevel(path.join(profile, 'Local Storage', 'leveldb'), { keyEncoding: 'buffer', valueEncoding: 'buffer', ...options });
  await db.open();
  return db;
};

/** @param {string} profile @param {string} scope "<account>/<org>" @param {{ groups?: { id: string, name: string }[], assignments?: Record<string, string>, sections?: any, owner?: string }} [sidebar] */
export async function writeSidebar(profile, scope, { groups = [], assignments = {}, owner = scope.split('/')[0],
  sections = [{ id: 'pinned', kind: 'pinned' }, ...groups.map(({ id, name }) => ({ id, kind: 'manual', name, members: [] })), { id: 'sessions', kind: 'sessions', groupBy: 'none' }] } = {}) {
  const state = { groups, order: {}, assignments: Object.fromEntries(Object.entries(assignments).map(([chat, group]) => [`code:local_${chat}`, group])) };
  fs.writeFileSync(path.join(profile, 'claude_desktop_config.json'), JSON.stringify({ other: 'setting', preferences: { epitaxyPrefs: {
    'dframe-group-scopes': { [scope]: state }, 'dframe-code-sections': { [scope]: { sections, prefsSeeded: true } } } } }));
  const db = await openStore(profile);
  const put = (name, value) => db.put(storeKey(name), encodeLocalStorageValue(typeof value === 'string' ? value : JSON.stringify(value)));
  await put('ccd-sync-owner', owner);
  await put('dframe-store', { version: 1, state: { customGroupsByScope: { [scope]: state }, codeSidebarByScope: { [scope]: { sections } } } });
  await put('LSS-persisted.dframe-group-scopes', { value: { [scope]: state }, timestamp: 0 });
  await put('LSS-persisted.dframe-code-sections', { value: { [scope]: { sections } }, timestamp: 0 });
  await db.close();
}

/** What is left of the sidebar after a person signed out: Desktop only keeps how it looks, and the settings file. */
export async function signOut(profile) {
  const db = await openStore(profile, { createIfMissing: false });
  await db.put(storeKey('dframe-store'), encodeLocalStorageValue(JSON.stringify({ version: 1, state: { sidebarWidth: 300, navPinnedIds: null } })));
  for (const name of ['LSS-persisted.dframe-group-scopes', 'LSS-persisted.dframe-code-sections', 'ccd-sync-pending:ccd/dframe-store']) await db.del(storeKey(name));
  await db.close();
}
