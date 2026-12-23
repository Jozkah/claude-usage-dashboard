import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorktreeLogs } from './worktree-logs.js';

/** A project, the log folders of the first account, and an account whose `projects` folder is a link to them. */
function withProject(use) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-logs-'));
  const [project, shared, linked] = ['my project', 'shared', 'linked'].map((name) => path.join(dir, name));
  fs.mkdirSync(project);
  fs.mkdirSync(shared);
  fs.symlinkSync(shared, linked, 'junction');
  const worktree = (name) => path.join(project, '.claude', 'worktrees', name);
  const logsOf = (folder) => path.join(shared, folder.replace(/[^a-zA-Z0-9]/g, '-'));
  const chat = { originCwd: project, worktreePath: worktree('gone-otter-999999') };
  try { return use({ project, shared, linked, logsOf, worktree, chat, add: (name) => fs.mkdirSync(worktree(name), { recursive: true }) }); }
  finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

test('the new worktree of a chat gets its log folder before Claude moves the log there', () => withProject((w) => {
  const logs = createWorktreeLogs();
  w.add('quiet-otter-111111');
  logs.follow([w.chat], [w.linked]);
  logs.look();
  w.add('calm-euler-0a1b2c');
  w.add('agent-aba82d55ec3efbe62'); // made for a subagent, no chat moves there
  logs.follow([w.chat], [w.linked]);
  logs.look();
  assert.deepEqual(['quiet-otter-111111', 'calm-euler-0a1b2c', 'agent-aba82d55ec3efbe62'].map((name) => fs.existsSync(w.logsOf(w.worktree(name)))), [false, true, false]);
}));

test('the first worktree of a project is noticed too', () => withProject((w) => {
  const logs = createWorktreeLogs();
  logs.follow([w.chat], [w.linked]);
  logs.look();
  w.add('calm-euler-0a1b2c');
  logs.look();
  assert.ok(fs.existsSync(w.logsOf(w.worktree('calm-euler-0a1b2c'))));
}));

test('the project itself has a log folder, for a chat whose branch is gone as well', () => withProject((w) => {
  createWorktreeLogs().follow([w.chat, { ...w.chat, originCwd: path.join(w.project, 'was moved') }], [w.linked]);
  assert.deepEqual(fs.readdirSync(w.shared), [path.basename(w.logsOf(w.project))]);
}));

test('accounts with logs of their own are left alone', () => withProject((w) => {
  const logs = createWorktreeLogs();
  logs.follow([w.chat], [w.shared, path.join(w.shared, 'missing')]);
  w.add('calm-euler-0a1b2c');
  logs.look();
  assert.deepEqual(fs.readdirSync(w.shared), []);
}));

test('projects whose chats have their worktree are not watched', () => withProject((w) => {
  const logs = createWorktreeLogs();
  w.add('gone-otter-999999');
  logs.follow([w.chat, { originCwd: w.project }, null], [w.linked]);
  w.add('calm-euler-0a1b2c');
  logs.look();
  assert.deepEqual(fs.readdirSync(w.shared), []);
}));
