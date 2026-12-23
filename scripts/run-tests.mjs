// Cross-platform test runner: expands server/*.test.js itself so it works on
// Node 18/20/22+ and in Windows cmd (no shell glob, no Node glob support needed).
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = readdirSync(path.join(root, 'server'))
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('server', name));
files.push(path.join('src', 'lib', 'lib.test.mjs'));
if (!files.length) {
  console.error('No server/*.test.js files found.');
  process.exit(1);
}
const extra = process.argv.slice(2);
// The folders that tests make end up in one place, which goes away with them.
const temp = mkdtempSync(path.join(tmpdir(), 'dashboard-tests-'));
const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
const result = spawnSync(process.execPath, ['--test', ...extra, ...files], { cwd: root, stdio: 'inherit', env });
try { rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still in use: the system cleans it up */ }
process.exit(result.status ?? 1);
