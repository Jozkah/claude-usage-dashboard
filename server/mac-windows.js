import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import { macDesktopDataDir } from './mac-launch.js';

// On a Mac every Claude Desktop is the same app, started with another profile folder on its command line. Without one it
// uses the folder of the main account.
const LINE = /^\s*(\d+)\s+(\d+)\s+\w{3}\s+(\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;
/** Its helpers and Claude Code have other names, and in a shell command the path only comes after an option. */
const APP = /^(?:(?! -).)*\/Claude\.app\/Contents\/MacOS\/Claude(?= |$)/;
const FOLDER = / --user-data-dir=(.*?)(?= --|$)/;

/** @typedef {{ pid: number, parent: number, startedAt: number, profile: string | null }} MacProcess `profile`: the folder of the Claude Desktop that this process is */

/** @param {string} listing what `ps` printed @returns {MacProcess[]} */
export function parseMacProcesses(listing, home = os.homedir()) {
  return listing.split('\n').flatMap((line) => {
    const [, pid, parent, startedAt, command] = line.match(LINE) || [];
    if (!pid) return [];
    const profile = APP.test(command) ? command.match(FOLDER)?.[1] || macDesktopDataDir({ kind: 'personal' }, home) : null;
    // `ps` leaves out the milliseconds. The end of that second: what was written in it is there before Claude reads its chats,
    // and must not count as something that this window has missed.
    return [{ pid: Number(pid), parent: Number(parent), startedAt: Date.parse(startedAt) + 999, profile }];
  });
}

const PS = /** @type {const} */ (['ps', ['-axww', '-o', 'pid=,ppid=,lstart=,command=']]);
/** Usually takes a moment, but many seconds while macOS checks a Claude that is started for the first time. */
const PATIENCE_MS = 30_000;
/** The date in English, and other letters as they are. */
const options = (timeout) => /** @type {const} */ ({ encoding: 'utf8', timeout, maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: '', LC_TIME: 'C', LC_CTYPE: 'en_US.UTF-8' } });

export const listMacProcesses = () => parseMacProcesses(execFileSync(...PS, options(PATIENCE_MS)));

/** The same without holding up the server. @returns {Promise<MacProcess[]>} */
export const listMacProcessesAsync = (timeout = PATIENCE_MS) => new Promise((resolve, reject) => {
  execFile(...PS, options(timeout), (error, stdout) => (error ? reject(error) : resolve(parseMacProcesses(stdout))));
});

const key = (folder) => folder.normalize('NFC').replace(/\/+$/, '').toLowerCase();
/** The open windows of a profile, the oldest first. Two of them share one folder when somebody started both by hand. */
export const macWindowsOf = (profile, processes) => processes.filter((process) => process.profile && key(process.profile) === key(profile))
  .sort((a, b) => a.startedAt - b.startedAt);
