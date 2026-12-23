import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { macDesktopDataDir } from './mac-launch.js';
import { listMacProcessesAsync, macWindowsOf } from './mac-windows.js';

const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
/** @returns {[string, string[]]} */
const powershell = (...args) => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', ...args]];

const OPEN_PERSONAL = "$p = Get-AppxPackage -Name Claude | Select-Object -First 1; " +
  "if (-not $p) { [Console]::Error.WriteLine('Claude Desktop is not installed.'); exit 1 }; " +
  "Start-Process ('shell:AppsFolder\\' + $p.PackageFamilyName + '!Claude')";

/**
 * The command that opens the Claude Desktop of a profile. On Windows, other profiles use the launcher of the Start menu
 * shortcuts. On a Mac it starts another Claude each time, also when the one of this profile is open already.
 * @returns {[string, string[]]}
 */
export function openCommand(profile, platform = process.platform, home = os.homedir()) {
  if (platform === 'darwin') {
    if (profile.kind === 'personal') return ['open', ['-n', '-a', 'Claude']];
    return ['open', ['-n', '--env', `CLAUDE_CONFIG_DIR=${path.posix.join(home, `.claude-${profile.name.toLowerCase()}`)}`,
      '-a', 'Claude', '--args', `--user-data-dir=${macDesktopDataDir(profile, home)}`]];
  }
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

const openOnMac = async (directory, listProcesses = listMacProcessesAsync) => macWindowsOf(directory, await listProcesses());
/** Asks one of the running Claudes for something, without the permission that a script needs to control an app. */
const askMacApp = (pid, request) => /** @type {[string, string[]]} */ (['osascript', ['-l', 'JavaScript', '-e',
  `ObjC.import('AppKit'); const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); ${request}`]]);
const QUIT = 'app.terminate'; // like Cmd+Q; a signal would count as a crash
/** The second part is what a click on its Dock icon sends: it brings back a window that was closed with the red button. */
const SHOW = `app.activateWithOptions(3);
  $.NSAppleEventDescriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(0x61657674, 0x72617070,
    $.NSAppleEventDescriptor.descriptorWithProcessIdentifier(app.processIdentifier), -1, 0).sendEventWithOptionsTimeoutError(0x20001, 5, null)`;

let lastOpening = Promise.resolve();
/** Opens the Claude Desktop of a profile (see desktopProfileFor), or brings its window to the front. */
export function openDesktop(profile, { platform = process.platform, run = runLauncher, listProcesses = listMacProcessesAsync } = {}) {
  if (platform !== 'darwin') return run(openCommand(profile));
  // One after the other: two at once would start two Claudes on the same data.
  const opening = lastOpening.then(async () => {
    const [window] = await openOnMac(macDesktopDataDir(profile), listProcesses);
    await run(window ? askMacApp(window.pid, SHOW) : openCommand(profile, platform));
  });
  lastOpening = opening.catch(() => {});
  return opening;
}

/** Asks the Claude Desktop that uses this profile folder to quit, and waits until it has. */
export async function closeDesktop(directory) {
  if (process.platform === 'darwin') {
    for (const { pid } of await openOnMac(directory)) await runLauncher(askMacApp(pid, QUIT));
    for (const end = Date.now() + 40_000; (await openOnMac(directory)).length; await pause(250)) {
      if (Date.now() > end) throw new Error('Claude Desktop did not close. Quit it with Cmd+Q, then open it again.');
    }
    return;
  }
  try { await runLauncher(powershell('-File', script('close-desktop.ps1'), '-Profile', directory), { waitMs: 60_000 }); }
  catch (error) { throw new Error(`Claude Desktop did not close. Quit it from its icon next to the clock, then open it again. (${error.message})`); }
}
