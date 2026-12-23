import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listMacProcesses, macWindowsOf } from './mac-windows.js';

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

/**
 * Profile id -> when its Claude Desktop was started, or null for a closed one.
 * @param {Record<string, string>} profiles
 * @param {{ platform?: NodeJS.Platform, processes?: import('./mac-windows.js').MacProcess[] }} [options]
 * @returns {Record<string, number | null>}
 */
export function desktopStartTimes(profiles, { platform = process.platform, processes } = {}) {
  const running = platform === 'darwin' ? processes || listMacProcesses() : [];
  const startedAt = (profile) => (platform === 'darwin' ? macWindowsOf(profile, running)[0]?.startedAt ?? null : desktopStartedAt(profile));
  return Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id, startedAt(profile)]));
}
