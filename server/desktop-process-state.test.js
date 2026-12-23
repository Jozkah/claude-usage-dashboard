import test from 'node:test';
import assert from 'node:assert/strict';
import { userDataDirFromCommandLine } from './desktop-process-state.js';

const program = '"C:\\x\\Claude.exe"';

test('reads the profile folder from every way to quote it', () => {
  const folder = 'C:\\Users\\First Last\\ClaudeProfiles\\Work';
  assert.equal(userDataDirFromCommandLine(`${program} "--user-data-dir=${folder}"`), folder);
  assert.equal(userDataDirFromCommandLine(`${program} --user-data-dir="${folder}"`), folder);
  assert.equal(userDataDirFromCommandLine(`${program} --user-data-dir "${folder}"`), folder);
  assert.equal(userDataDirFromCommandLine(`${program} --user-data-dir="${folder}\\\\" --startup`), `${folder}\\`);
});

test('says nothing for a program without a profile folder', () => {
  assert.equal(userDataDirFromCommandLine('claude --help'), null);
  assert.equal(userDataDirFromCommandLine(undefined), null);
});
