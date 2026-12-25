import fs from 'node:fs';
import path from 'node:path';
import { mergeSidebars, wasReset } from './sidebar-merge.js';
import { organizeDesktopFolders } from './desktop-folder-organizer.js';
import { createChatIndex, listLeaves, signedInScope } from './desktop-profiles.js';
import { desktopStartTimes } from './desktop-running.js';
import { createBackup, listBackups, writeFileAtomic, loadState, saveState } from './sync-support.js';

/*
 * Keeps the sidebar of all Claude Desktop accounts the same: groups, which chat is in which group, and their order.
 *
 * Desktop holds the sidebar in memory and in its Local Storage database, which nobody else can open while it runs, and
 * mirrors it to claude_desktop_config.json. So every account can be read at any time, but only closed ones are written.
 */

// Chromium Local Storage encoding and pending-marker behavior follow the
// MIT-licensed claude-desktop-session-sync project by RasmusKD.
const ORIGIN = 'https://claude.ai';
const prefix = Buffer.from(`_${ORIGIN}\0`, 'latin1');
const decode = (bytes) => bytes[0] === 0 ? bytes.subarray(1).toString('utf16le') : bytes.subarray(1).toString('latin1');
const encode = (value) => [...value].some((char) => char.charCodeAt(0) > 255)
  ? Buffer.concat([Buffer.from([0]), Buffer.from(value, 'utf16le')])
  : Buffer.concat([Buffer.from([1]), Buffer.from(value, 'latin1')]);
export { decode as decodeLocalStorageValue, encode as encodeLocalStorageValue };
const varint = (value) => {
  const result = [];
  let n = BigInt(value);
  do { let byte = Number(n & 127n); n >>= 7n; if (n) byte |= 128; result.push(byte); } while (n);
  return Buffer.from(result);
};

// classic-level is a native, optional dependency: load it lazily so the server runs without it.
let classicLevelPromise = null;
async function loadClassicLevel() {
  classicLevelPromise ||= import('classic-level').then((module) => module.ClassicLevel);
  try { return await classicLevelPromise; }
  catch (error) {
    classicLevelPromise = null;
    throw new Error(`Desktop label sync is unavailable: the optional "classic-level" package could not be loaded (${error.message}).`);
  }
}

export async function desktopLabelSyncStatus() {
  try { await loadClassicLevel(); return { available: true }; }
  catch (error) { return { available: false, error: error.message }; }
}

// Checks the store and computes the write batch. Nothing is changed here.
async function buildSidebarOps(db, scope, groups, sections) {
  const entries = new Map();
  let size = 0;
  for await (const [key, value] of db.iterator({ gte: prefix, lt: Buffer.concat([prefix, Buffer.from([255])]) })) {
    entries.set(decode(key.subarray(prefix.length)), { key, value });
    size += key.length - prefix.length + value.length;
  }
  const storeRecord = entries.get('dframe-store');
  const groupsRecord = entries.get('LSS-persisted.dframe-group-scopes');
  const sectionsRecord = entries.get('LSS-persisted.dframe-code-sections');
  const owner = entries.get('ccd-sync-owner');
  const pending = entries.get('ccd-sync-pending:ccd/dframe-store');
  if (!storeRecord || !owner || decode(owner.value) !== scope.split('/')[0]) {
    throw Object.assign(new Error('The sidebar store belongs to another account.'), { code: 'SCOPE_OWNER_MISMATCH' });
  }
  if (pending && decode(pending.value) !== scope) throw new Error('Another account has an unsent sidebar change.');
  const store = JSON.parse(decode(storeRecord.value));
  // Signing out removes the groups here. The next sign-in takes them from the settings file and from the server.
  if (!groupsRecord && !store.state?.customGroupsByScope) throw Object.assign(new Error('Nobody is signed in.'), { code: 'SIGNED_OUT' });
  if (!groupsRecord || !sectionsRecord) throw new Error('Desktop sidebar storage schema changed.');
  const groupMirror = JSON.parse(decode(groupsRecord.value));
  const sectionMirror = JSON.parse(decode(sectionsRecord.value));
  if (!store.state?.customGroupsByScope || !store.state?.codeSidebarByScope ||
      !groupMirror.value || !sectionMirror.value) throw new Error('Desktop sidebar storage schema changed.');
  store.state.customGroupsByScope[scope] = groups;
  store.state.codeSidebarByScope[scope] = { ...store.state.codeSidebarByScope[scope], sections };
  groupMirror.value[scope] = groups;
  groupMirror.timestamp = Date.now();
  sectionMirror.value[scope] = { ...sectionMirror.value[scope], sections };
  sectionMirror.timestamp = Date.now();

  const ops = [];
  let delta = 0;
  for (const [record, value] of [
    [storeRecord, store],
    [groupsRecord, groupMirror],
    [sectionsRecord, sectionMirror],
  ]) {
    const bytes = encode(JSON.stringify(value));
    delta += bytes.length - record.value.length;
    ops.push({ type: 'put', key: record.key, value: bytes });
  }
  if (!pending) {
    const key = Buffer.concat([prefix, encode('ccd-sync-pending:ccd/dframe-store')]);
    const value = encode(scope);
    delta += key.length - prefix.length + value.length;
    ops.push({ type: 'put', key, value });
  }
  const meta = Buffer.concat([
    Buffer.from([8]), varint(BigInt(Date.now()) * 1000n + 11644473600000000n),
    Buffer.from([16]), varint(BigInt(size + delta)),
  ]);
  ops.push({ type: 'put', key: Buffer.from(`META:${ORIGIN}`, 'latin1'), value: meta });
  return ops;
}

async function openStore(folder) {
  const ClassicLevel = await loadClassicLevel();
  const db = new ClassicLevel(folder, { keyEncoding: 'buffer', valueEncoding: 'buffer', createIfMissing: false });
  await db.open(); // refused while Claude holds the lock
  return db;
}

// Works out the change on the backup copy, so the real store is only open for the write itself: a Claude that starts
// meanwhile could not open it. `beforeCommit` runs right before the write and returns a function that undoes it.
/** @param {string} profile @param {string} scope @param {any} groups @param {any} sections @param {{ beforeCommit: () => () => void, isClosed: (profile: string) => boolean, stateDir?: string }} options */
async function writeSidebarStore(profile, scope, groups, sections, { beforeCommit, isClosed, stateDir }) {
  const root = path.join(profile, 'Local Storage', 'leveldb');
  const backup = createBackup(root, '', { keep: 3, stateDir });
  let undo = null;
  try {
    const copy = await openStore(backup);
    let ops;
    try { ops = await buildSidebarOps(copy, scope, groups, sections); }
    finally { await copy.close(); }
    if (!isClosed(profile)) throw new Error('Claude was opened in the meantime.');
    undo = beforeCommit();
    const store = await openStore(root);
    try { await store.batch(ops); }
    finally { await store.close(); }
  } catch (error) {
    try { undo?.(); } catch { /* keep the original error */ }
    fs.rmSync(backup, { recursive: true, force: true });
    throw error;
  }
}

const parseConfig = (text) => JSON.parse(text.replace(/^\uFEFF/, ''));

/** Settings a crash left unreadable: Desktop would replace them with defaults, so go back to the newest good backup. */
function restoreConfig(configPath, stateDir) {
  for (const backup of listBackups(configPath, '', { stateDir }).reverse()) {
    const text = fs.readFileSync(backup, 'utf8');
    let config;
    try { config = parseConfig(text); } catch { continue; }
    createBackup(configPath, 'damaged', { stateDir });
    writeFileAtomic(configPath, text);
    console.warn(`Desktop settings were damaged and have been restored from ${backup}`);
    return config;
  }
  throw new Error('The Desktop settings are damaged and there is no backup.');
}

/** @param {[string, any]} a @param {[string, any]} b */
const byKey = (a, b) => a[0] < b[0] ? -1 : 1;

/** @returns {import('./sidebar-merge.js').Layout} */
function layoutOf(prefs, scope) {
  const state = prefs['dframe-group-scopes']?.[scope] || {};
  const { sections } = prefs['dframe-code-sections'][scope];
  return {
    groups: state.groups || [],
    assignments: Object.entries(state.assignments || {}).sort(byKey),
    order: Object.entries(state.order || {}).filter(([, chats]) => chats.length).sort(byKey),
    manuals: sections.filter((section) => section.kind === 'manual').map(({ order, ...section }) => section),
    ...(state.filedApart && { apart: state.filedApart }),
    recentsBy: sections.find((section) => section.kind === 'sessions')?.groupBy,
  };
}

/** The sidebars of one Desktop profile: one per account that signed in to it. None before the Code tab was opened once. */
function readSidebars(id, profile, { mayRestore, stateDir }) {
  const configPath = path.join(profile, 'claude_desktop_config.json');
  let config;
  try { config = parseConfig(fs.readFileSync(configPath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    if (!(error instanceof SyntaxError) || !mayRestore) throw error;
    config = restoreConfig(configPath, stateDir);
  }
  const prefs = config.preferences?.epitaxyPrefs || {};
  const scopes = Object.keys(prefs['dframe-code-sections'] || {});
  const signedIn = signedInScope(profile);
  const leaves = listLeaves(profile);
  return scopes.map((scope) => {
    const entry = prefs['dframe-code-sections'][scope];
    if (!entry || typeof entry !== 'object' || (entry.sections !== undefined && !Array.isArray(entry.sections))) {
      throw new Error(`The Desktop sidebar format has changed ("dframe-code-sections" of ${id} has no list of sections).`);
    }
    entry.sections ||= [];
    // With a single account every chat folder counts, whatever its name.
    const mine = leaves.filter((leaf) => path.basename(path.dirname(leaf)).toLowerCase() === scope.split('/')[0].toLowerCase());
    const names = new Set((mine.length || scopes.length > 1 ? mine : leaves).flatMap((leaf) => fs.readdirSync(leaf)));
    // Terminal and cloud chats have no record in these folders. They stay with the account that lists them.
    const { assignments = {}, filedApart = [] } = prefs['dframe-group-scopes']?.[scope] || {};
    const others = new Set([...Object.keys(assignments), ...filedApart].filter((chat) => !/^code:local_(?!cli_)/.test(chat)));
    return { id: scopes.length > 1 ? `${id}#${scope}` : id, profileId: id, profile, configPath, prefs, scope, alone: scopes.length === 1,
      former: !!signedIn && signedIn !== scope.toLowerCase(),
      time: fs.statSync(configPath).mtimeMs, knows: (chat) => others.has(chat) || names.has(`${chat.replace('code:', '')}.json`) };
  });
}

/**
 * The agreed layout as the settings of one account: only its own chats, and its other sections where they were.
 * Unless the person chose something else, Claude lists the chats without a group by project. A new chat has no group
 * until the next start of its window, so its project would get a second heading there, next to the group of that project.
 */
function settingsFor({ prefs, scope, knows }, layout) {
  const old = prefs['dframe-group-scopes']?.[scope];
  const manuals = layout.manuals.map((manual) => ({ ...manual, members: manual.members.filter(knows) }));
  const sections = prefs['dframe-code-sections'][scope].sections
    .flatMap((section) => section.kind !== 'manual' ? [section] : manuals.length ? [manuals.shift()] : [])
    .map((section) => section.kind === 'sessions' && layout.groups.length ? { groupBy: 'none', ...section } : section);
  const end = sections.findIndex((section) => section.kind === 'sessions');
  sections.splice(end < 0 ? sections.length : end, 0, ...manuals);
  return {
    groups: { ...old, groups: layout.groups,
      assignments: Object.fromEntries(layout.assignments.filter(([chat, group]) => group && knows(chat))),
      order: Object.fromEntries(layout.order.map(([group, chats]) => [group, chats.filter(knows)])),
      ...((layout.apart.length || old?.filedApart) && { filedApart: layout.apart.filter(knows) }) },
    sections: sections.map((section, order) => ({ ...section, order })),
  };
}

function applySettings(prefs, scope, { groups, sections }) {
  prefs['dframe-group-scopes'] = { ...prefs['dframe-group-scopes'], [scope]: groups };
  prefs['dframe-code-sections'][scope].sections = sections;
}

/** How many chats sit in another group; 1 when only the groups themselves differ. */
function countChanges(a, b) {
  const [before, after] = [new Map(a.assignments), new Map(b.assignments)];
  const moved = [...new Set([...before.keys(), ...after.keys()])].filter((chat) => before.get(chat) !== after.get(chat)).length;
  return moved || Number(JSON.stringify(a.groups) !== JSON.stringify(b.groups));
}

/**
 * @param {Record<string, string>} profiles id -> Desktop profile folder, the main account first
 * @param {{ index?: ReturnType<typeof createChatIndex>, targets?: string[], isClosed?: (profile: string) => boolean, stateDir?: string, errors?: { file: string, error: string }[] }} [options]
 *   `targets`: the closed accounts, which are written. For the others `waiting` counts what their window does not show yet.
 *   `isClosed`: asked again right before writing
 */
export async function syncDesktopSidebars(profiles, { index = createChatIndex(), targets = Object.keys(profiles),
  isClosed = (profile) => desktopStartTimes({ profile }).profile === null, stateDir, errors = [] } = {}) {
  const accounts = [];
  const records = new Map();
  for (const [id, profile] of Object.entries(profiles)) {
    try {
      for (const chat of index.read(profile)?.chats.values() || []) if (chat.facts && !records.has(chat.name)) records.set(chat.name, { value: chat.facts });
      accounts.push(...readSidebars(id, profile, { mayRestore: targets.includes(id), stateDir }));
    } catch (error) { errors.push({ file: profile, error: `${id}: ${error.message}` }); }
  }

  const saved = loadState(stateDir, 'sidebar-sync', null) || { agreed: null, seen: {} };
  const seenKey = (account) => `${path.resolve(account.profile)}|${account.scope}`;
  const sources = accounts.map((account) => ({ now: layoutOf(account.prefs, account.scope), before: saved.seen[seenKey(account)] || null,
    knows: account.knows, time: account.time }));
  // The latest change counts. Of accounts that take part for the first time, the one with the most sorted chats goes first.
  sources.sort((a, b) => Number(!a.before) - Number(!b.before)
    || (a.before ? a.time - b.time : b.now.assignments.length - a.now.assignments.length));
  const agreed = organizeDesktopFolders(mergeSidebars(saved.agreed, sources), [{ records }]).snapshot;

  const state = { agreed, seen: { ...saved.seen } };
  const result = { groups: agreed.groups.length, assignments: agreed.assignments.filter(([, group]) => group).length, updated: 0, skippedScopes: [],
    waiting: /** @type {Record<string, number>} */ ({}) };
  for (const account of accounts) {
    const { profileId, profile, configPath, prefs, scope } = account;
    const current = layoutOf(prefs, scope);
    const before = state.seen[seenKey(account)];
    // What a window that lost its groups shows later is what it had before, not something the person did since.
    state.seen[seenKey(account)] = before && wasReset(before, current, account.knows) ? before : current;
    if (account.former) { result.skippedScopes.push(account.id); continue; }
    const next = settingsFor(account, agreed);
    const nextPrefs = { 'dframe-code-sections': { [scope]: {} } };
    applySettings(nextPrefs, scope, next);
    const wanted = layoutOf(nextPrefs, scope);
    if (!targets.includes(profileId)) { result.waiting[profileId] = (result.waiting[profileId] || 0) + countChanges(current, wanted); continue; }
    if (JSON.stringify(wanted) === JSON.stringify(current)) continue;
    try {
      await writeSidebarStore(profile, scope, next.groups, next.sections, {
        stateDir, isClosed,
        beforeCommit: () => {
          const config = parseConfig(fs.readFileSync(configPath, 'utf8'));
          applySettings(config.preferences.epitaxyPrefs, scope, next);
          const backup = createBackup(configPath, '', { stateDir });
          writeFileAtomic(configPath, JSON.stringify(config, null, 2) + '\n');
          return () => writeFileAtomic(configPath, fs.readFileSync(backup));
        },
      });
      state.seen[seenKey(account)] = wanted;
      result.updated++;
    } catch (error) {
      // The store only holds the account that is signed in now; the others of the same profile cannot be written.
      if (error.code === 'SIGNED_OUT' || (error.code === 'SCOPE_OWNER_MISMATCH' && !account.alone)) result.skippedScopes.push(account.id);
      else errors.push({ file: profile, error: `${account.id}: ${error.message}` });
    }
  }
  if (JSON.stringify(state) !== JSON.stringify(saved)) saveState(stateDir, 'sidebar-sync', state);
  return result;
}
