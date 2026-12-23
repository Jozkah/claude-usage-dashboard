import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openCommand, runLauncher } from './desktop-window.js';

const node = (code) => [process.execPath, ['-e', code]];

test('every kind of profile opens with its own command', () => {
  const [program, args] = openCommand({ kind: 'profile', name: 'Work2' }, 'win32');
  assert.equal(program, 'powershell.exe');
  assert.deepEqual(args.slice(-2), ['-Name', 'Work2']);
  assert.ok(fs.existsSync(args[args.indexOf('-File') + 1]));
  assert.match(openCommand({ kind: 'personal' }, 'win32')[1].at(-1), /AppsFolder/);
  assert.match(openCommand({ kind: 'profile', name: 'Work2' }, 'darwin')[1].at(-1), /^--user-data-dir=.*Work2$/);
});

test('a launcher that fails reports its own words, not a success', async () => {
  await assert.rejects(runLauncher(node("console.error('Claude Desktop is not installed.\\nat line 3'); process.exit(1)")), { message: 'Claude Desktop is not installed.' });
  await assert.rejects(runLauncher(node('process.exit(7)')), /ended with code 7/);
  await assert.rejects(runLauncher(['no-such-program-here', []]), /ENOENT/);
});

test('PowerShell really runs what it is given', { skip: process.platform !== 'win32' }, async () => {
  await assert.rejects(runLauncher(['powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'exit 3']]), /ended with code 3/);
});

test('a launcher that succeeds or is still busy counts as started', async () => {
  await runLauncher(node(''));
  const started = Date.now();
  await runLauncher(node('setTimeout(() => {}, 3000)'), { waitMs: 200 });
  assert.ok(Date.now() - started < 2500);
});
