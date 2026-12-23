import fs from 'node:fs';
import path from 'node:path';

// The dashboard as a background service of macOS: started at login, and again whenever it ends.
export const SERVICE = 'local.claude-usage-dashboard';

/** What a person can set for the dashboard, see the README. A service does not get the variables of a Terminal by itself. */
const SETTINGS = ['PORT', 'HOST', 'DATA_DIR', 'ALLOWED_HOSTS', 'ALLOW_ANY_HOST', 'ACCOUNT_AUTO_SYNC', 'DASHBOARD_NO_REFRESH',
  'DASHBOARD_TOKEN', 'DASHBOARD_SYNC_STATE_DIR', 'DESKTOP_AUTO_SYNC'];

const text = (value) => `<string>${String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`;
const dict = (entries) => `<dict>${entries.map(([key, value]) => `<key>${key}</key>${value}`).join('')}</dict>`;
const plist = (entries) => '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
  `"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${dict(entries)}</plist>\n`;

/** @param {{ root: string, node: string, env: NodeJS.ProcessEnv }} options `root`: the folder of this project */
export function serviceFile({ root, node, env }) {
  // Without its own PATH the service finds no git and no Claude Code. npm puts folders of this project in front.
  const PATH = String(env.PATH || '').split(':').filter((dir) => dir && !dir.includes('node_modules')).join(':');
  const settings = [['NO_OPEN', '1'], ['PATH', PATH], ...SETTINGS.filter((name) => env[name]).map((name) => [name, env[name]])];
  const inProject = (...names) => text(path.posix.join(root, ...names));
  return plist([
    ['Label', text(SERVICE)],
    ['ProgramArguments', `<array>${text(node)}${inProject('server', 'index.js')}</array>`],
    ['WorkingDirectory', text(root)],
    ['EnvironmentVariables', dict(settings.map(([name, value]) => [name, text(value)]))],
    ['RunAtLoad', '<true/>'],
    ['KeepAlive', '<true/>'],
    ['StandardOutPath', inProject('data', 'dashboard-server.log')],
    ['StandardErrorPath', inProject('data', 'dashboard-server-error.log')],
  ]);
}

/** A file that opens a web page when it is double-clicked. */
export const linkFile = (url) => plist([['URL', text(url)]]);

/** Homebrew removes the folder of a Node.js version with the next one, but its link on the PATH stays. */
export function nodeCommand(env = process.env, running = process.execPath) {
  const isRunning = (file) => { try { return fs.realpathSync(file) === fs.realpathSync(running); } catch { return false; } };
  return String(env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'node')).find(isRunning) || running;
}
