import fs from 'node:fs';
import path from 'node:path';

/*
 * When the worktree of a chat is gone, Claude Desktop makes a new one under a new name, lets git check out the files, and
 * then moves the log of the chat into the log folder of that worktree. Without the branch it falls back to the project
 * folder in the same way. In an account whose `projects` folder is a link to the logs of another account, Desktop refuses
 * to create such a log folder, and the chat goes on without its conversation. It does use a folder that is there already.
 * So this creates it, for a new worktree while git is still busy.
 */

const MADE_BY_DESKTOP = /-[0-9a-f]{6}$/; // like calm-euler-0a1b2c; worktrees of subagents and other tools have other names
const LONGEST_NAME = 200; // Desktop leaves the logs of longer paths where they are
const ON_ANOTHER_COMPUTER = /^[\\/]{2}/; // one that is off would hold up everything

const isLink = (folder) => !!fs.lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink();

export function createWorktreeLogs() {
  /** What the last look showed in the worktrees folder of each project. @type {Map<string, { changedAt: number, names: string[] }>} */
  const seen = new Map();
  /** @type {string[]} */
  let linked = [];

  /** The worktrees that were added since the last look. */
  function added(folder) {
    const changedAt = fs.statSync(folder, { throwIfNoEntry: false })?.mtimeMs || 0;
    const before = seen.get(folder);
    if (before?.changedAt === changedAt) return [];
    const names = changedAt ? fs.readdirSync(folder) : [];
    seen.set(folder, { changedAt, names });
    return before ? names.filter((name) => !before.names.includes(name)) : [];
  }

  function createLogFolder(folder) {
    const name = folder.replace(/[^a-zA-Z0-9]/g, '-');
    if (name.length <= LONGEST_NAME) for (const logs of linked) fs.mkdirSync(path.join(logs, name), { recursive: true });
  }

  return {
    /**
     * Watches the projects with a chat whose worktree is gone.
     * @param {Iterable<{ originCwd?: string, worktreePath?: string } | null>} chats @param {string[]} logs the `projects` folder of each account
     */
    follow(chats, logs) {
      linked = logs.filter(isLink);
      const projects = new Set();
      const there = new Set();
      for (const { worktreePath, originCwd } of linked.length ? [...chats].flatMap((chat) => chat || []) : []) {
        if (!worktreePath || !originCwd || there.has(worktreePath) || projects.has(originCwd) || ON_ANOTHER_COMPUTER.test(originCwd)) continue;
        if (fs.existsSync(worktreePath)) there.add(worktreePath); else projects.add(originCwd);
      }
      const folders = new Map([...projects].map((project) => [path.join(project, '.claude', 'worktrees'), project]));
      for (const folder of seen.keys()) if (!folders.has(folder)) seen.delete(folder);
      for (const [folder, project] of folders) {
        if (seen.has(folder)) continue;
        try {
          added(folder);
          if (fs.existsSync(project)) createLogFolder(project);
        } catch { /* not readable */ }
      }
    },

    /** Costs one file check per project, so it can run many times a second. */
    look() {
      for (const folder of seen.keys()) {
        try { for (const name of added(folder)) if (MADE_BY_DESKTOP.test(name)) createLogFolder(path.join(folder, name)); }
        catch { /* removed in this very moment */ }
      }
    },
  };
}
