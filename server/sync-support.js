import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_KEEP = 5;

// Small JSON state store for sync baselines (titles, labels, synced chats), backups and trash.
// Override the folder with DASHBOARD_SYNC_STATE_DIR.
export function defaultStateDir() {
  return process.env.DASHBOARD_SYNC_STATE_DIR || path.join(process.env.DATA_DIR || os.homedir(), '.claude-usage-sync');
}

// Backups live outside Desktop's scan paths, in <state dir>/backups.
let lastStamp = 0;
/** The time as part of a file name. Never the same twice: these names tell which file is the oldest and goes first. */
function nameStamp() {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return new Date(lastStamp).toISOString().replace(/[:.]/g, '-');
}

export function backupsDir(stateDir) { return path.join(stateDir || defaultStateDir(), 'backups'); }

function backupBase(file) {
  const id = crypto.createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex').slice(0, 8);
  return `${path.basename(file)}-${id}`;
}

function matching(dir, prefix, kind) {
  // Without a kind, leave kind-specific backups alone (their suffix starts with a letter, timestamps with a digit).
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix) &&
    (kind || /^\d/.test(name.slice(prefix.length)))).sort();
}

function pruneMatching(dir, prefix, kind, keep) {
  try {
    const names = matching(dir, prefix, kind);
    for (const name of names.slice(0, Math.max(0, names.length - keep))) {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  } catch { /* pruning is best effort */ }
}

// Existing backups of `file` (oldest first), from the dedicated backups folder.
/** @param {string} file @param {string} [kind] @param {{ stateDir?: string }} [options] */
export function listBackups(file, kind = '', { stateDir } = {}) {
  const dir = backupsDir(stateDir);
  try { return matching(dir, `${backupBase(file)}.backup-${kind ? `${kind}-` : ''}`, kind).map((name) => path.join(dir, name)); }
  catch { return []; }
}

// Creates a uniquely named backup of `file` in the dedicated backups folder and keeps only
// the newest `keep` backups of the same kind. Works for files and directories. With `content`
// that text is stored instead of a copy (chat records are mostly connector data nobody needs back).
/** @param {string} file @param {string} [kind] @param {{ keep?: number, stateDir?: string, content?: string }} [options] */
export function createBackup(file, kind = '', { keep = DEFAULT_KEEP, stateDir, content } = {}) {
  const stamp = nameStamp();
  const label = kind ? `${kind}-` : '';
  const directory = content === undefined && fs.statSync(file).isDirectory();
  const dir = backupsDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  let backup;
  for (let counter = 0; ; counter++) {
    backup = path.join(dir, `${backupBase(file)}.backup-${label}${stamp}${counter ? `-${counter}` : ''}`);
    try {
      if (content !== undefined) fs.writeFileSync(backup, content, { flag: 'wx' });
      else if (directory) fs.cpSync(file, backup, { recursive: true, errorOnExist: true, force: false });
      else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' || counter > 50) throw error;
    }
  }
  pruneBackups(file, kind, keep, stateDir);
  return backup;
}

export function pruneBackups(file, kind = '', keep = DEFAULT_KEEP, stateDir) {
  pruneMatching(backupsDir(stateDir), `${backupBase(file)}.backup-${kind ? `${kind}-` : ''}`, kind, keep);
  // Older versions left backups next to the original; keep those trimmed too.
  pruneMatching(path.dirname(file), `${path.basename(file)}.backup-${kind ? `${kind}-` : ''}`, kind, keep);
}

const CHAT_BACKUP = /^local_[0-9a-f-]+\.json.*\.backup-(?:[a-z]+-)?(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/i;

// Chat records change all the time and there are hundreds of them, so their backups also expire by age.
// Settings and sidebar backups are few and only limited by count.
/** @param {string[]} dirs @param {{ maxAgeMs?: number, now?: number }} [options] */
export function pruneOldChatBackups(dirs, { maxAgeMs = 30 * 86_400_000, now = Date.now() } = {}) {
  let removed = 0;
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const match = CHAT_BACKUP.exec(name);
      if (!match || now - Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) < maxAgeMs) continue;
      try { fs.rmSync(path.join(dir, name), { force: true }); removed++; } catch { /* locked: next time */ }
    }
  }
  return removed;
}

// Moves a file into <state dir>/trash/<label>/ instead of deleting it; keeps the newest `keep`.
/** @param {string} file @param {string} label @param {{ stateDir?: string, keep?: number }} [options] */
export function moveToTrash(file, label, { stateDir, keep = 200 } = {}) {
  const dir = path.join(stateDir || defaultStateDir(), 'trash', label);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = nameStamp();
  const base = `${stamp}-${backupBase(file)}`;
  let target;
  for (let counter = 0; ; counter++) {
    target = path.join(dir, counter ? `${base}-${counter}` : base);
    try { fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL); break; }
    catch (error) { if (error.code !== 'EEXIST' || counter > 50) throw error; }
  }
  fs.rmSync(file, { force: true });
  try {
    const names = fs.readdirSync(dir).sort();
    for (const name of names.slice(0, Math.max(0, names.length - keep))) fs.rmSync(path.join(dir, name), { force: true });
  } catch { /* best effort */ }
  return target;
}

// The data is flushed before the rename. Without that a power cut or blue screen shortly afterwards leaves
// the new name pointing at a file full of NUL bytes, and the old content is gone.
// `stillValid` is asked at the last moment; when it says no, the file stays as it is and the result is false.
/** @param {string} file @param {string | Uint8Array} content @param {{ stillValid?: () => boolean }} [options] */
export function writeFileAtomic(file, content, { stillValid } = {}) {
  const temp = `${file}.sync-${crypto.randomUUID()}.tmp`;
  try {
    // A login file is readable by its owner only (Linux, macOS), and has to stay that way.
    const fd = fs.openSync(temp, 'wx', (fs.statSync(file, { throwIfNoEntry: false })?.mode ?? 0o666) & 0o777);
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (stillValid && !stillValid()) return false;
    fs.renameSync(temp, file);
    return true;
  } finally { fs.rmSync(temp, { force: true }); }
}

export function loadState(stateDir, name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir || defaultStateDir(), `${name}.json`), 'utf8')); }
  catch { return fallback; }
}

export function saveState(stateDir, name, value) {
  try {
    const dir = stateDir || defaultStateDir();
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, `${name}.json`), JSON.stringify(value));
    return true;
  } catch { return false; }
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const isRunning = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/**
 * Runs `work` while no other process syncs: the launcher prepares an account in its own process, next to the dashboard.
 * A lock left behind by a process that ended does not count.
 * @template T @param {string | undefined} stateDir @param {() => Promise<T>} work @param {{ waitMs?: number, staleMs?: number }} [options]
 */
export async function withSyncLock(stateDir, work, { waitMs = 60_000, staleMs = 5 * 60_000 } = {}) {
  const file = path.join(stateDir || defaultStateDir(), 'sync.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); break; }
    catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error; // EPERM: it is being removed right now
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      let owner = 0;
      try { owner = Number(fs.readFileSync(file, 'utf8')); } catch { /* gone or not finished */ }
      if (stat && (Date.now() - stat.mtimeMs > staleMs || (owner && !isRunning(owner)))) fs.rmSync(file, { force: true });
      else if (Date.now() > deadline) throw new Error('Another sync is still running.');
      else await pause(100);
    }
  }
  try { return await work(); } finally { fs.rmSync(file, { force: true }); }
}
