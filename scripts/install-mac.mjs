// Sets the dashboard up on a Mac: it starts at login, runs in the background, and gets an icon on the Desktop.
// Run it again after an update, after moving this folder, and after changing Node.js. See "npm run setup:mac".
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SERVICE, linkFile, nodeCommand, serviceFile } from '../server/mac-service.js';

const fail = (message) => { console.error(message); process.exit(1); };
if (process.platform !== 'darwin') fail('This setup is for a Mac. On Windows, run scripts/install-windows.ps1.');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.PORT || 4777;
const domain = `gui/${process.getuid?.()}`;
const file = path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE}.plist`);
const errorLog = path.join(root, 'data', 'dashboard-server-error.log');
const launchctl = (...args) => spawnSync('launchctl', args, { encoding: 'utf8' });

async function answers() {
  try { return (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
}
async function within(seconds, check) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await pause(500)) if (await check()) return true;
  return false;
}

launchctl('bootout', `${domain}/${SERVICE}`); // from an earlier setup
if (!await within(10, async () => !await answers())) fail(`A dashboard is already running on port ${port}. End it (Ctrl+C in its Terminal window), then run this again.`);

fs.mkdirSync(path.dirname(errorLog), { recursive: true });
fs.rmSync(errorLog, { force: true });
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.rmSync(file, { force: true });
fs.writeFileSync(file, serviceFile({ root, node: nodeCommand(), env: process.env }), { mode: 0o600 }); // may hold DASHBOARD_TOKEN
launchctl('enable', `${domain}/${SERVICE}`);
let started;
await within(10, () => (started = launchctl('bootstrap', domain, file)).status === 0); // the earlier one may still be ending
if (started.status !== 0) fail(`macOS did not accept the service: ${started.stderr.trim()}`);
if (!await within(30, answers)) {
  const log = fs.existsSync(errorLog) ? fs.readFileSync(errorLog, 'utf8').trim().split('\n').slice(-5).join('\n') : '';
  const kept = ['Desktop', 'Documents', 'Downloads', 'Library/Mobile Documents'].find((name) => root.startsWith(path.join(os.homedir(), name) + path.sep));
  fail(`The dashboard did not start. ${kept ? `macOS keeps background programs out of "${kept}": move this project to your home folder and run this again.` : `See ${errorLog}`}\n${log}`);
}

const icon = path.join(os.homedir(), 'Desktop', 'Dashboard.webloc');
try { fs.writeFileSync(icon, linkFile(`http://localhost:${port}`)); }
catch (error) { console.warn(`No icon on the Desktop: ${error.message}`); }
console.log(`The dashboard runs at http://localhost:${port}, now and after every login.`);
if (process.env.NO_OPEN !== '1') spawnSync('open', [`http://localhost:${port}`]);
