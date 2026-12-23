import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { macDesktopDataDir } from './mac-launch.js';

const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
/** @returns {[string, string[]]} */
const powershell = (...args) => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', ...args]];

const OPEN_PERSONAL = "$p = Get-AppxPackage -Name Claude | Select-Object -First 1; " +
  "if (-not $p) { [Console]::Error.WriteLine('Claude Desktop is not installed.'); exit 1 }; " +
  "Start-Process ('shell:AppsFolder\\' + $p.PackageFamilyName + '!Claude')";

/**
 * The command that opens the Claude Desktop of a profile. Other profiles use the launcher of the Start menu shortcuts.
 * @returns {[string, string[]]}
 */
export function openCommand(profile, platform = process.platform) {
  if (platform === 'darwin') return ['open', ['-n', '-a', 'Claude', '--args', `--user-data-dir=${macDesktopDataDir(profile)}`]];
  return profile.kind === 'personal' ? powershell('-Command', OPEN_PERSONAL)
    : powershell('-File', script('launch-profile.ps1'), '-Name', profile.name);
}

/**
 * Runs a launcher. Fails with its first error line when it ends badly. One that is still busy after `waitMs` counts as
 * started: after an update of Claude it first copies the new version, which takes a minute or two.
 */
export function runLauncher([command, args], { env = process.env, waitMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    // Never `detached`: Windows then gives PowerShell no console, and it ends at once as if all went well, without running
    // anything. What a launcher opens stays open after the dashboard has ended either way.
    const child = spawn(command, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const timer = setTimeout(() => resolve(undefined), waitMs);
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { errors += text; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code) reject(new Error(errors.trim().split(/\r?\n/)[0] || `The launcher ended with code ${code}.`));
      else resolve(undefined);
    });
  });
}

/** Opens the Claude Desktop of a profile (see desktopProfileFor), or brings its window to the front. */
export const openDesktop = (profile, options) => runLauncher(openCommand(profile), options);

/** Asks the Claude Desktop that uses this profile folder to quit, and waits until it has. Windows only. */
export async function closeDesktop(directory) {
  try { await runLauncher(powershell('-File', script('close-desktop.ps1'), '-Profile', directory), { waitMs: 60_000 }); }
  catch (error) { throw new Error(`Claude Desktop did not close. Quit it from its icon next to the clock, then open it again. (${error.message})`); }
}
