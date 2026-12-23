import fs from 'node:fs';
import path from 'node:path';
import { createBackup, writeFileAtomic } from './sync-support.js';

/*
 * Where a chat goes on: in its folder, or in its worktree. Claude Desktop gives a worktree to one chat only. When the
 * worktree is gone it makes a new one from the branch of the chat, or uses the project folder when the branch is gone as
 * well. But it refuses to go on when that branch is checked out in another folder of the project. Several things bring a
 * chat there: older versions of this sync noted the branch of the project, a second record of the same conversation names
 * the same worktree, or the chat was archived in one account and brought back in another.
 */

export const PLACE = ['cwd', 'originCwd', 'worktreePath', 'worktreeName', 'branch', 'sourceBranch', 'lastWorktreeBranch'];
const IN_WORKTREE = /^(.+?)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)$/;
const LOG_END = 1 << 20;

export const cached = (read) => { const map = new Map(); return (key) => { if (!map.has(key)) map.set(key, read(key)); return map.get(key); }; };
const attempt = (read, otherwise) => { try { return read(); } catch { return otherwise; } };
const text = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const same = (a, b) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

/** The git folder of a checkout, for a linked worktree the one its `.git` file names. Parent folders do not count: an emptied
 * worktree lies inside its project and would pass for it. */
function gitFolder(folder) {
  const own = path.join(folder, '.git');
  const stat = fs.statSync(own, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return stat ? own : null;
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(text(own))?.[1];
  return target ? path.resolve(folder, target) : null;
}

const headIn = (git) => /^ref:\s*refs\/heads\/(.+?)\s*$/.exec(text(git, 'HEAD'))?.[1] || null;

/** Without a git process, because that would hold up everything else. Null for a detached HEAD or no checkout. @param {string} folder */
export const checkedOutBranch = (folder) => attempt(() => { const git = gitFolder(folder); return git && headIn(git); }, null);

/** The branches git does not check out a second time. @param {string} project */
function branchesInUse(project) {
  const used = new Set();
  const note = (git, folder) => attempt(() => { const branch = headIn(git); if (branch && fs.existsSync(folder())) used.add(branch); }, undefined);
  attempt(() => {
    const git = /** @type {string} */ (gitFolder(project));
    const common = attempt(() => path.resolve(git, text(git, 'commondir').trim()), git);
    note(common, () => path.dirname(common));
    for (const name of fs.readdirSync(path.join(common, 'worktrees'))) {
      const own = path.join(common, 'worktrees', name);
      note(own, () => path.dirname(text(own, 'gitdir').trim()));
    }
  }, undefined);
  return used;
}

/** The branches the log of a chat names for this folder, the last one first. @param {string[]} logFolders @param {string | undefined} id @param {string} folder */
function loggedBranches(logFolders, id, folder) {
  const file = id && logFolders.map((logs) => path.join(logs, folder.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)).find((name) => fs.existsSync(name));
  if (!file) return [];
  const fd = fs.openSync(file, 'r');
  let lines;
  try {
    const { size } = fs.fstatSync(fd);
    const end = Buffer.alloc(Math.min(size, LOG_END));
    fs.readSync(fd, end, 0, end.length, size - end.length);
    lines = end.toString('utf8').split('\n');
  } finally { fs.closeSync(fd); }
  const found = lines.filter((line) => line.includes('"gitBranch"')).map((line) => attempt(() => JSON.parse(line), {}))
    .filter(({ cwd, gitBranch }) => gitBranch && gitBranch !== 'HEAD' && cwd && !path.relative(folder, cwd).startsWith('..')).map(({ gitBranch }) => gitBranch);
  return [...new Set(found.reverse())];
}

/**
 * Looks at the folders once, so make a new one for every round.
 * @param {Iterable<Record<string, any>>} chats what one account knows @param {{ logFolders?: string[] }} [options] `logFolders`: the `projects` folders of Claude Code
 */
export function createPlaces(chats, { logFolders = [] } = {}) {
  const exists = cached((folder) => fs.existsSync(folder));
  const branchIn = cached(checkedOutBranch);
  const isCheckout = cached((folder) => attempt(() => fs.existsSync(path.join(gitFolder(folder) || '', 'HEAD')), false));
  const inUse = cached(branchesInUse);
  const isEmptied = (folder) => { const project = IN_WORKTREE.exec(folder)?.[1]; return !!project && exists(folder) && !isCheckout(folder) && isCheckout(project); };
  const isGone = (folder) => !exists(folder) || isEmptied(folder);
  /** Has the id this sync gives to a conversation that it lists a second time. @param {Record<string, any>} facts */
  const isSecond = ({ sessionId, cliSessionId }) => !!cliSessionId && sessionId === `local_${cliSessionId}`;
  /** @type {Map<string, Set<string>>} */
  const owners = new Map();
  for (const chat of chats) {
    if (!chat.worktreePath || chat.isArchived || isSecond(chat)) continue;
    const key = path.normalize(chat.worktreePath).toLowerCase();
    owners.set(key, (owners.get(key) || new Set()).add(chat.sessionId));
  }
  /** @param {string} folder @param {Record<string, any>} facts */
  const belongsToAnother = (folder, { sessionId }) => [...owners.get(path.normalize(folder).toLowerCase()) || []].some((id) => id !== sessionId);

  /** What `facts` should say, or null when Desktop can go on with the chat as it is. @param {Record<string, any>} facts */
  function repair(facts) {
    const { cwd, originCwd, worktreePath, branch, sourceBranch } = facts;
    const folder = worktreePath || cwd;
    const [, project, name] = IN_WORKTREE.exec(folder || '') || [];
    if (!project || facts.sshConfig || facts.wslConfig || !exists(project)) return null;
    const guest = (isSecond(facts) || !worktreePath) && belongsToAnother(folder, facts);
    const home = originCwd && originCwd !== cwd && exists(originCwd) ? originCwd : project;
    const worktree = { cwd, originCwd: home, worktreePath: folder, worktreeName: name, ...(sourceBranch && { sourceBranch }) };
    if (!isGone(folder)) {
      if (worktreePath ? !guest : !branch || cwd === originCwd || branchIn(folder) !== branch) return null;
      return guest ? { cwd, originCwd: cwd } : { ...worktree, branch };
    }
    // No branch has this name, so the chat goes on in the project folder, and Desktop tells Claude about it.
    const none = `claude/${name}-${String(facts.sessionId).slice('local_'.length).slice(0, 8)}`;
    if (guest || !branch) return branch === none ? null : { ...worktree, branch: none };
    const wanted = facts.lastWorktreeBranch ?? branch;
    const used = inUse(project);
    if (!used.has(wanted)) return null;
    const free = [...attempt(() => loggedBranches(logFolders, facts.cliSessionId, folder), []), `claude/${name}`].find((candidate) => !used.has(candidate));
    return { ...worktree, branch: free || none };
  }

  return {
    repair,
    /** The branch that is checked out in the worktree of a chat. @param {Record<string, any>} facts */
    head: (facts) => facts.worktreePath && facts.branch && !belongsToAnother(facts.worktreePath, facts) ? branchIn(facts.worktreePath) : null,
    /** How well a chat opens: its folder is there, Desktop knows the worktree to rebuild, or neither. @param {Record<string, any>} facts */
    rank: ({ cwd, worktreePath }) => !cwd ? 0 : !isGone(cwd) ? 2 : worktreePath ? 1 : 0,
  };
}

const OTHERWISE_BUSY = ['remote', 'hookBased', 'unfinished', 'status', 'rewriting'];

/**
 * Desktop keeps its own list of the worktrees it made. An entry whose folder was emptied lets a chat start without its
 * files, and an entry with an old path under the same name keeps a chat from getting its worktree back. Only for a closed
 * window, because an open one never reads the list again.
 * @param {string} profile @param {Iterable<Record<string, any>>} chats
 * @param {{ stateDir?: string, stillClosed?: () => boolean }} [options] @returns {number} how many entries were removed
 */
export function repairWorktreeList(profile, chats, { stateDir, stillClosed = () => true } = {}) {
  const file = path.join(profile, 'git-worktrees.json');
  const before = attempt(() => fs.readFileSync(file, 'utf8'), '');
  const list = attempt(() => JSON.parse(before), null);
  if (!list?.worktrees || typeof list.worktrees !== 'object') return 0;
  const claimed = new Map([...chats].filter((chat) => chat.worktreePath && !chat.isArchived).map((chat) => [path.basename(chat.worktreePath), chat.worktreePath]));
  let removed = 0;
  for (const [name, entry] of Object.entries(list.worktrees)) {
    if (typeof entry?.path !== 'string' || OTHERWISE_BUSY.some((field) => entry[field])) continue;
    const wanted = claimed.get(name);
    const useless = fs.existsSync(entry.path) ? !fs.existsSync(path.join(entry.path, '.git')) : !!wanted && !same(wanted, entry.path) && fs.existsSync(wanted);
    if (useless) { delete list.worktrees[name]; removed++; }
  }
  if (!removed) return 0;
  createBackup(file, 'worktrees', { stateDir });
  const stillValid = () => stillClosed() && attempt(() => fs.readFileSync(file, 'utf8'), '') === before;
  return writeFileAtomic(file, JSON.stringify(list, null, '\t'), { stillValid }) ? removed : 0;
}
