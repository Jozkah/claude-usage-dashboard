import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

export function macDesktopDataDir(profile, home = os.homedir()) {
  const support = path.posix.join(home, 'Library', 'Application Support');
  return profile.kind === 'personal' ? path.posix.join(support, 'Claude')
    : path.posix.join(support, 'ClaudeProfiles', profile.name);
}

/** @param {string} command @param {Record<string, string | undefined>} variables undefined ones get unset */
export function macTerminalScript(command, variables) {
  if (!Object.keys(variables).every((name) => /^[A-Z_][A-Z0-9_]*$/.test(name))) throw new Error('Invalid environment variable name.');
  if (!/^[a-z][a-z0-9-]*(?: (?:auth )?[a-z][a-z0-9-]*)*$/i.test(command)) {
    throw new Error('Invalid CLI command.');
  }
  const lines = Object.entries(variables).map(([name, value]) => value === undefined ? `unset ${name}` : `export ${name}=${shellQuote(value)}`);
  return `#!/bin/sh\nrm -f "$0"\ncd "$HOME"\nexport PATH="$HOME/.local/bin:$PATH"\n${lines.join('\n')}\nexec ${command}\n`;
}

export function openMacTerminal(command, variables) {
  const file = path.join(os.tmpdir(), `claude-dashboard-${crypto.randomUUID()}.command`);
  fs.writeFileSync(file, macTerminalScript(command, variables), { mode: 0o700, flag: 'wx' });
  const child = spawn('open', ['-a', 'Terminal', file], { detached: true, stdio: 'ignore' });
  child.once('error', () => { try { fs.rmSync(file, { force: true }); } catch { /* best effort */ } });
  return child;
}
