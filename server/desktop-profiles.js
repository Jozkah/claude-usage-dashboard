import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const POINTER = /^local_[0-9a-f-]+\.json$/i;

/** Every <account>/<organization> chat folder of a Desktop profile. */
export function listLeaves(profile) {
  const root = path.join(profile, 'claude-code-sessions');
  const leaves = [];
  let accounts;
  try { accounts = fs.readdirSync(root, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return leaves;
    throw error;
  }
  for (const account of accounts) {
    if (!account.isDirectory()) continue;
    for (const device of fs.readdirSync(path.join(root, account.name), { withFileTypes: true })) {
      if (device.isDirectory()) leaves.push(path.join(root, account.name, device.name));
    }
  }
  return leaves;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

/**
 * Who is signed in to a Desktop profile, as "<account>/<organization>"; null when nobody is, or when Desktop did not
 * note it. The chats of that account are in the folder of the same name.
 * @param {string} profile
 */
export function signedInScope(profile) {
  try {
    const { lastKnownAccountUuid: account, lastActiveOrgUuid: org } = readJson(path.join(profile, 'config.json'));
    return [account, org].every((id) => /^[\w-]+$/.test(id ?? '')) ? `${account}/${org}`.toLowerCase() : null;
  } catch { return null; } // no settings yet, or being written right now
}

// Account ids of the sidebar scopes in the profile config ("<account>/<org>" keys), lowercased.
function activeAccountIds(profile) {
  try {
    const scopes = readJson(path.join(profile, 'claude_desktop_config.json')).preferences?.epitaxyPrefs?.['dframe-code-sections'];
    return Object.keys(scopes && typeof scopes === 'object' ? scopes : {}).map((scope) => scope.split('/')[0].toLowerCase());
  } catch { return []; }
}

// When nobody is signed in to a profile with several account folders: the folders of the accounts that have a sidebar
// in the config, without a match the folder with the most recently modified pointer. Newest first.
/** @param {{ leaf: string, newest: number }[]} leaves @param {string[]} accountIds */
function pickActive(leaves, accountIds) {
  const ranked = [...leaves].sort((a, b) => b.newest - a.newest || a.leaf.localeCompare(b.leaf));
  const accounts = new Set(accountIds);
  const matching = ranked.filter(({ leaf }) => accounts.has(path.basename(path.dirname(leaf)).toLowerCase()));
  return matching.length ? matching : ranked.slice(0, 1);
}

// What the sync needs to know about a chat. The whole record is about 300 KB, nearly all of it connector lists.
const FACTS = ['sessionId', 'cliSessionId', 'priorCliSessionIds', 'lastActivityAt', 'lastTurnEdgeAt', 'latestUserFrameAt',
  'completedTurns', 'lastFocusedAt', 'turnOpenAt', 'title', 'titleSource', 'titleSetAtMs', 'previousTitles', 'isArchived',
  'archiveSetAtMs', 'archivedInTerminalAtMs', 'autoArchiveExempt', 'isStarred', 'cwd', 'originCwd', 'worktreePath', 'worktreeName', 'branch', 'sourceBranch', 'lastWorktreeBranch', 'sshConfig', 'wslConfig',
  'adoptedFrom', 'adoptedFromOtherSurface'];

/**
 * @typedef {{ name: string, file: string, size: number, mtimeMs: number, facts: Record<string, any> | null, damaged: boolean, error?: Error }} Chat
 * `facts` is null when the record is damaged (not JSON, for example zeros after a power cut) or could not be read (`error`).
 * @typedef {{ leaf: string, leaves: string[], chats: Map<string, Chat>, deleted: Map<string, string> }} ProfileChats
 * Only the account that is signed in counts: what its folder lacks is missing in the window, whatever a former account has.
 * `leaf` takes new chats and may not exist yet; `deleted` maps the ids of chats the person deleted here to Desktop's marker files.
 */

/** @returns {Chat} */
function readChat(name, file, stat) {
  const chat = { name, file, size: stat.size, mtimeMs: stat.mtimeMs, facts: null, damaged: false };
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) return { ...chat, damaged: true };
    return { ...chat, facts: Object.fromEntries(FACTS.filter((field) => record[field] !== undefined).map((field) => [field, record[field]])) };
  } catch (error) {
    return error instanceof SyntaxError ? { ...chat, damaged: true } : { ...chat, error };
  }
}

/**
 * Reads the chats of Desktop profiles and remembers them by file size and time: with thousands of records of 300 KB,
 * parsing all of them again every few seconds kept a whole processor core busy.
 */
export function createChatIndex() {
  /** @type {Map<string, { config: string, accounts: string[], login: string, scope: string | null, files: Map<string, Chat> }>} */
  const known = new Map();
  const stampOf = (file) => { const stat = fs.statSync(file, { throwIfNoEntry: false }); return stat ? `${stat.size}:${stat.mtimeMs}` : ''; };
  return {
    /** Null when nobody has signed in to this profile yet. @param {string} profile @returns {ProfileChats | null} */
    read(profile) {
      const before = known.get(profile);
      const files = new Map();
      const leaves = listLeaves(profile).map((leaf) => {
        const chats = [];
        const deleted = [];
        let newest = 0;
        for (const name of fs.readdirSync(leaf)) {
          if (name.startsWith('deleted_')) { deleted.push(name); continue; }
          if (!POINTER.test(name)) continue;
          const file = path.join(leaf, name);
          let stat;
          try { stat = fs.statSync(file); } catch { continue; } // removed since it was listed
          let chat = before?.files.get(file);
          if (!chat || chat.error || chat.size !== stat.size || chat.mtimeMs !== stat.mtimeMs) chat = readChat(name, file, stat);
          files.set(file, chat);
          chats.push(chat);
          newest = Math.max(newest, chat.mtimeMs);
        }
        return { leaf, chats, deleted, newest };
      });
      const config = stampOf(path.join(profile, 'claude_desktop_config.json'));
      const accounts = before?.config === config ? before.accounts : activeAccountIds(profile);
      const login = stampOf(path.join(profile, 'config.json'));
      const scope = before?.login === login ? before.scope : signedInScope(profile);
      known.set(profile, { config, accounts, login, scope, files });
      if (!leaves.length) return null;
      const own = scope && path.join(profile, 'claude-code-sessions', ...scope.split('/'));
      const active = own ? leaves.filter(({ leaf }) => leaf.toLowerCase() === own.toLowerCase()) : /** @type {typeof leaves} */ (pickActive(leaves, accounts));
      const chats = new Map();
      const deleted = new Map();
      for (const entry of active) {
        for (const chat of entry.chats) if (!(chats.get(chat.name)?.mtimeMs >= chat.mtimeMs)) chats.set(chat.name, chat);
        for (const name of entry.deleted) deleted.set(name.slice('deleted_'.length).toLowerCase(), path.join(entry.leaf, name));
      }
      return { leaf: active[0]?.leaf || /** @type {string} */ (own), leaves: active.map((entry) => entry.leaf), chats, deleted };
    },
  };
}

export function findWindowsDesktopProfiles(local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')) {
  if (process.platform !== 'win32') throw new Error('Desktop session sync currently supports Windows.');
  const packages = path.join(local, 'Packages');
  let entries;
  try { entries = fs.readdirSync(packages, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Claude Desktop packages folder not found: ${packages}`);
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^Claude_/.test(entry.name)) continue;
    const root = path.join(packages, entry.name, 'LocalCache');
    const publisher = entry.name.slice(entry.name.lastIndexOf('_') + 1).toLowerCase();
    const migratedPersonal = path.join(local, 'Claude-Data', `claude_${publisher}`);
    const legacyPersonal = path.join(root, 'Roaming', 'Claude');
    const personal = fs.existsSync(path.join(migratedPersonal, 'claude-code-sessions'))
      ? migratedPersonal : legacyPersonal;
    const legacyWork = path.join(root, 'Local', 'ClaudeProfiles', 'Work');
    const currentWork = path.join(local, 'ClaudeProfiles', 'Work');
    const work = fs.existsSync(path.join(legacyWork, 'claude-code-sessions'))
      ? legacyWork : currentWork;
    if (fs.existsSync(path.join(personal, 'claude-code-sessions'))) {
      const profiles = { personal };
      if (fs.existsSync(path.join(work, 'claude-code-sessions'))) profiles.work = work;
      const addExtras = (directory) => {
        if (!fs.existsSync(directory)) return;
        for (const extra of fs.readdirSync(directory, { withFileTypes: true })) {
          if (!extra.isDirectory() || extra.name.toLowerCase() === 'work') continue;
          const id = extra.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          const profile = path.join(directory, extra.name);
          if (!id || Object.hasOwn(profiles, id)) continue;
          // A profile without Code sessions yet is expected; anything else is worth a log line.
          try { if (listLeaves(profile).length) profiles[id] = profile; }
          catch (error) { console.warn(`Skipping Desktop profile ${profile}: ${error.message}`); }
        }
      };
      addExtras(path.join(root, 'Local', 'ClaudeProfiles'));
      addExtras(path.join(local, 'ClaudeProfiles'));
      return profiles;
    }
  }
  throw new Error('Personal Claude Desktop profile was not found.');
}

export function findMacDesktopProfiles(home = os.homedir()) {
  const support = path.join(home, 'Library', 'Application Support');
  const personal = path.join(support, 'Claude');
  const profiles = fs.existsSync(path.join(personal, 'claude-code-sessions')) ? { personal } : {};
  const extras = path.join(support, 'ClaudeProfiles');
  if (!fs.existsSync(extras)) return profiles;
  for (const entry of fs.readdirSync(extras, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const id = entry.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!id || Object.hasOwn(profiles, id)) continue;
    const profile = path.join(extras, entry.name);
    try { if (listLeaves(profile).length) profiles[id] = profile; }
    catch (error) { console.warn(`Skipping Desktop profile ${profile}: ${error.message}`); }
  }
  return profiles;
}

/** @param {{ platform?: NodeJS.Platform, home?: string, local?: string }} [options] */
export function findDesktopProfiles({ platform = process.platform, home = os.homedir(), local } = {}) {
  if (platform === 'win32') return findWindowsDesktopProfiles(local);
  if (platform === 'darwin') return findMacDesktopProfiles(home);
  throw new Error('Desktop session sync currently supports Windows and macOS.');
}

/** Where the Claude Desktop of a profile writes its logs. The installed app (Personal) has moved them out of its profile. */
export function desktopLogFolder(id, profile, local = process.env.LOCALAPPDATA) {
  const own = path.join(profile, 'logs');
  if (id !== 'personal' || !local) return own;
  const installed = path.join(local, 'Claude', 'logs');
  const changedAt = (folder) => fs.statSync(path.join(folder, 'main.log'), { throwIfNoEntry: false })?.mtimeMs || 0;
  return changedAt(installed) > changedAt(own) ? installed : own;
}

/**
 * Whether Claude Desktop noted that the sign-in of this profile is too old. It then gets no new tokens, so chats fail
 * to start with "Your sign-in has expired" until a person logs out and in again; Desktop removes the note after that.
 * @param {string} directory
 */
export function desktopNeedsSignIn(directory) {
  try { return Boolean(readJson(path.join(directory, 'config.json'))['oauth:staleSessionLatch']); }
  catch { return false; } // no Desktop profile, or being written right now
}
