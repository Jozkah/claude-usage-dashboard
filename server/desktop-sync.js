import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatIndex, findDesktopProfiles } from './desktop-profiles.js';
import { desktopStartTimes } from './desktop-running.js';
import { syncDesktopChats } from './desktop-chat-sync.js';
import { syncDesktopSidebars } from './desktop-label-sync.js';
import { importVscodeChats } from './vscode-chat-import.js';
import { linkScratchWorkspaces } from './scratch-links.js';
import { backupsDir, pruneOldChatBackups, withSyncLock } from './sync-support.js';
import { createWorktreeLogs } from './worktree-logs.js';
import { repairWorktreeList } from './chat-place.js';

/** The Claude Code folder of a Desktop profile. */
export const configDirOf = (id, home = os.homedir()) => path.join(home, id === 'personal' ? '.claude' : `.claude-${id}`);

const add = (total, counts) => { for (const [id, count] of Object.entries(counts)) if (count) total[id] = (total[id] || 0) + count; };

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Keeps the chats and the sidebar of all Claude Desktop accounts the same. One instance per process: it remembers what
 * it has read, so a round without changes costs a few file listings.
 * @param {{ home?: string, stateDir?: string, findProfiles?: () => Record<string, string>, log?: Pick<Console, 'log' | 'warn'>,
 *   startTimes?: typeof desktopStartTimes, closeDesktop?: (profile: string) => Promise<void> }} [options]
 */
export function createDesktopSync({ home = os.homedir(), stateDir, findProfiles = findDesktopProfiles, log = console, startTimes = desktopStartTimes, closeDesktop } = {}) {
  const isClosed = (profile) => startTimes({ profile }).profile === null;
  const index = createChatIndex();
  const transcripts = new Map();
  const worktreeLogs = createWorktreeLogs();
  /** What the last look at the accounts showed. @type {{ profiles: Record<string, string>, startedAt: Record<string, number | null> }} */
  let seen = { profiles: {}, startedAt: {} };
  let nextRound = 0;
  let nextCleaning = 0;
  /** `waiting`: changes an open window does not show yet; `working`: chats with an unfinished turn in it.
   * @type {{ lastRun: number | null, lastError: string | null, copied: Record<string, number>, updated: Record<string, number>, deleted: number,
   *   skippedScopes: string[], profiles: Record<string, { open: boolean, waiting: number, working: number }> }} */
  const status = { lastRun: null, lastError: null, copied: {}, updated: {}, deleted: 0, skippedScopes: [], profiles: {} };

  /** Chats with an unfinished turn in an open window. */
  const workingIn = (id) => {
    const started = seen.startedAt[id];
    return started === null ? 0 : [...index.read(seen.profiles[id])?.chats.values() || []].filter(({ facts }) => facts?.turnOpenAt >= started).length;
  };

  function setError(message) {
    if (message && message !== status.lastError) log.warn(`Desktop sync: ${message}`);
    status.lastError = message;
  }

  /** @param {{ settleMs?: number }} [options] `settleMs` 0 also takes what changed this very moment, for a window that is about to start. */
  async function round({ settleMs } = {}) {
    const profiles = findProfiles();
    const ids = Object.keys(profiles);
    const startedAt = startTimes(profiles);
    seen = { profiles, startedAt };
    /** @type {{ file: string, error: string }[]} */
    const errors = [];
    const configDirs = Object.fromEntries(ids.map((id) => [id, configDirOf(id, home)]));
    const { imported } = importVscodeChats(profiles, { configDirs, index, stateDir, seen: transcripts });
    const logFolders = Object.values(configDirs).map((folder) => path.join(folder, 'projects'));
    const chats = syncDesktopChats(profiles, { index, startedAt, settleMs, stateDir, logFolders, errors });
    const known = Object.fromEntries(ids.map((id) => [id, [...index.read(profiles[id])?.chats.values() || []].flatMap(({ facts }) => facts || [])]));
    let worktrees = 0;
    for (const id of ids.filter((id) => startedAt[id] === null)) {
      try { worktrees += repairWorktreeList(profiles[id], known[id], { stateDir, stillClosed: () => isClosed(profiles[id]) }); }
      catch (error) { errors.push({ file: profiles[id], error: error instanceof Error ? error.message : String(error) }); }
    }
    worktreeLogs.follow(Object.values(known).flat(), logFolders);
    const scratch = process.platform === 'win32' ? linkScratchWorkspaces(profiles, { home, index }) : { linked: 0, created: 0 };
    const sidebar = ids.length > 1
      ? await syncDesktopSidebars(profiles, { index, targets: ids.filter((id) => startedAt[id] === null), isClosed, stateDir, errors }) : null;

    add(status.copied, chats.copied);
    add(status.updated, chats.updated);
    status.deleted += chats.deleted;
    status.skippedScopes = sidebar?.skippedScopes || [];
    status.profiles = Object.fromEntries(ids.map((id) => [id, {
      open: startedAt[id] !== null,
      waiting: (chats.waiting[id] || 0) + (sidebar?.waiting[id] || 0),
      working: workingIn(id),
    }]));
    status.lastRun = Date.now();
    setError(errors.length ? [...new Set(errors.map(({ file, error }) => `${error} (${file})`))].slice(0, 3).join(' | ') : null);

    const notes = { imported, copied: chats.copied, updated: chats.updated, deleted: chats.deleted, branches: chats.branches,
      'worktree entries': worktrees, 'scratch folders': scratch.linked + scratch.created, sidebars: sidebar?.updated || 0 };
    const news = Object.entries(notes).map(([name, value]) => [name, typeof value === 'object' ? Object.entries(value).filter(([, n]) => n).map(([id, n]) => `${id} ${n}`).join(', ') : value]);
    if (news.some(([, value]) => value)) log.log(`Desktop sync: ${news.filter(([, value]) => value).map(([name, value]) => `${name} ${value}`).join('; ')}`);
    return { imported, copied: chats.copied, updated: chats.updated, deleted: chats.deleted, branches: chats.branches,
      groups: sidebar?.groups || 0, sidebars: sidebar?.updated || 0, profiles: status.profiles, errors: errors.map(({ error }) => error) };
  }

  /** @param {{ settleMs?: number }} [options] */
  async function sync(options) {
    try { return await withSyncLock(stateDir, () => round(options)); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); throw error; }
  }

  function removeOldBackups() {
    nextCleaning = Date.now() + 86_400_000;
    const leaves = Object.values(seen.profiles).flatMap((profile) => index.read(profile)?.leaves || []);
    const removed = pruneOldChatBackups([backupsDir(stateDir), ...leaves]);
    if (removed) log.log(`Desktop sync: removed ${removed} chat backups older than 30 days`);
  }

  /** When the window last saved something: a chat, its settings, or the browser store with the sidebar. */
  function lastWrite(profile) {
    const store = path.join(profile, 'Local Storage', 'leveldb');
    let files = [];
    try { files = fs.readdirSync(store).map((name) => path.join(store, name)); } catch { /* none yet */ }
    const times = [path.join(profile, 'claude_desktop_config.json'), ...files].map((file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs || 0);
    return Math.max(...times, ...[...index.read(profile)?.chats.values() || []].map((chat) => chat.mtimeMs));
  }

  return {
    sync,
    status: () => structuredClone(status),
    /** Called many times a second, see worktree-logs.js. */
    prepareLogs: worktreeLogs.look,

    /**
     * Called every couple of seconds. Runs a round when it is time, and right away when a window was closed: the person
     * may open the next one at any moment. Returns when each window was started.
     */
    async tick({ everyMs = 10_000 } = {}) {
      const before = seen.startedAt;
      const startedAt = startTimes(seen.profiles);
      const closed = Object.keys(startedAt).some((id) => before[id] && before[id] !== startedAt[id]);
      seen.startedAt = startedAt;
      if (closed || Date.now() >= nextRound) {
        nextRound = Date.now() + everyMs;
        await sync(closed ? { settleMs: 0 } : undefined);
        if (Date.now() >= nextCleaning) removeOldBackups();
      }
      return seen.startedAt;
    },

    /**
     * Closes the window of an account, so that it can be opened again with everything that changed in the other accounts.
     * Refuses while a chat is working. The window ends the way it does when Windows shuts down, without saving what it
     * was about to write, so this waits until nothing has been written for `quietMs`.
     * @param {string} id @param {{ quietMs?: number, waitMs?: number }} [options]
     */
    async close(id, { quietMs = 8000, waitMs = 45_000 } = {}) {
      const profiles = findProfiles();
      const profile = profiles[id];
      if (!profile) throw new Error('This account has no Claude Desktop profile yet.');
      seen = { profiles, startedAt: startTimes(profiles) };
      if (seen.startedAt[id] === null) return;
      const refuseWhileWorking = () => {
        const working = workingIn(id);
        if (working) throw new Error(`${working === 1 ? 'A chat is' : `${working} chats are`} still working in this window.`);
      };
      refuseWhileWorking();
      const deadline = Date.now() + waitMs;
      while (Date.now() - lastWrite(profile) < quietMs && Date.now() < deadline) await pause(Math.min(500, quietMs));
      refuseWhileWorking();
      await closeDesktop(profile);
      await sync({ settleMs: 0 });
    },
  };
}
