import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * When the Claude Desktop using this profile started, or null while it is closed (Windows).
 *
 * Desktop creates <profile>/lockfile when it starts and Windows removes it with the process, so this is one file check
 * instead of a PowerShell process query. After a power cut or blue screen the file stays behind; a lock from before the
 * last boot therefore does not count. The margin covers a clock that was corrected after booting.
 * @param {string} profile @param {{ bootedAt?: number }} [options]
 */
export function desktopStartedAt(profile, { bootedAt = Date.now() - os.uptime() * 1000 } = {}) {
  let stat;
  try { stat = fs.statSync(path.join(profile, 'lockfile')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return stat.mtimeMs >= bootedAt - 5 * 60_000 ? stat.mtimeMs : null;
}

const listMacProcesses = () => new Promise((resolve, reject) => {
  execFile('ps', ['-axo', 'command='], { encoding: 'utf8', timeout: 10_000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/**
 * Profile id -> start time, or null for a closed one. macOS does not tell which profile a Claude process uses, so there
 * any running Claude counts for every profile and the time says nothing.
 * @param {Record<string, string>} profiles
 * @param {{ platform?: NodeJS.Platform, listProcesses?: () => Promise<string> }} [options]
 * @returns {Promise<Record<string, number | null>>}
 */
export async function desktopStartTimes(profiles, { platform = process.platform, listProcesses = listMacProcesses } = {}) {
  if (platform !== 'darwin') return Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id, desktopStartedAt(profile)]));
  const running = String(await listProcesses()).split(/\r?\n/).some((line) => /Claude\.app\/Contents\/MacOS\/Claude(?:\s|$)/.test(line));
  return Object.fromEntries(Object.keys(profiles).map((id) => [id, running ? 1 : null]));
}
