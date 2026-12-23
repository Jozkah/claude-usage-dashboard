import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkFile, nodeCommand, serviceFile } from './mac-service.js';

test('the service starts this dashboard at login and again when it ends', () => {
  const file = serviceFile({ root: '/Users/me/R&D/dashboard', node: '/opt/homebrew/bin/node',
    env: { PATH: '/Users/me/R&D/dashboard/node_modules/.bin:/opt/homebrew/bin:/usr/bin', PORT: '5000', ANTHROPIC_API_KEY: 'secret' } });
  assert.match(file, /<key>ProgramArguments<\/key><array><string>\/opt\/homebrew\/bin\/node<\/string><string>\/Users\/me\/R&amp;D\/dashboard\/server\/index\.js<\/string><\/array>/);
  assert.match(file, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(file, /<key>KeepAlive<\/key><true\/>/);
  // Its settings are taken over, and the programs it needs are found. Nothing else of the Terminal gets in.
  assert.match(file, /<key>EnvironmentVariables<\/key><dict><key>NO_OPEN<\/key><string>1<\/string><key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin<\/string><key>PORT<\/key><string>5000<\/string><\/dict>/);
  assert.doesNotMatch(file, /secret/);
});

test('the icon on the Desktop opens the dashboard', () => {
  assert.match(linkFile('http://localhost:4777'), /<dict><key>URL<\/key><string>http:\/\/localhost:4777<\/string><\/dict>/);
});

test('the service uses the Node.js that stays in place after an update', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac-service-')));
  try {
    const version = path.join(root, 'Cellar', 'node', '24.1.0', 'bin');
    fs.mkdirSync(version, { recursive: true });
    fs.writeFileSync(path.join(version, 'node'), '');
    fs.symlinkSync(version, path.join(root, 'bin'), 'junction');
    const PATH = [path.join(root, 'other'), path.join(root, 'bin')].join(path.delimiter);
    assert.equal(nodeCommand({ PATH }, path.join(version, 'node')), path.join(root, 'bin', 'node'));
    assert.equal(nodeCommand({ PATH: '' }, path.join(version, 'node')), path.join(version, 'node'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
