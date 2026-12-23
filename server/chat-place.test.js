import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkedOutBranch, createPlaces, repairWorktreeList } from './chat-place.js';
import { listBackups } from './sync-support.js';

const ID = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;

/** A project with git, its worktrees, and the logs of Claude Code, all in a temporary folder. */
function withProject(use) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-place-'));
  const project = path.join(root, 'project');
  const logs = path.join(root, 'logs');
  const tree = (name) => path.join(project, '.claude', 'worktrees', name);
  const admin = (name) => path.join(project, '.git', 'worktrees', name);
  const p = {
    root, project, logs, tree,
    /** Registers a worktree with git. */
    add(name, branch) {
      for (const folder of [tree(name), admin(name)]) fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(tree(name), '.git'), `gitdir: ${admin(name)}\n`);
      fs.writeFileSync(path.join(admin(name), 'gitdir'), `${path.join(tree(name), '.git')}\n`);
      fs.writeFileSync(path.join(admin(name), 'HEAD'), `ref: refs/heads/${branch}\n`);
    },
    /** Claude Desktop removes a worktree, but something still uses the folder: it stays, without its files. */
    empty(name) { fs.rmSync(path.join(tree(name), '.git')); fs.rmSync(admin(name), { recursive: true }); },
    log(id, folder, ...branches) {
      const file = path.join(logs, folder.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, branches.map((gitBranch) => `${JSON.stringify({ type: 'user', cwd: folder, gitBranch })}\n`).join(''));
    },
    /** The record of a chat in its own worktree. */
    chat: (n, name, fields = {}) => ({ sessionId: `local_${ID(n)}`, cliSessionId: ID(n + 4), cwd: tree(name), originCwd: project,
      worktreePath: tree(name), worktreeName: name, branch: `claude/${name}`, ...fields }),
    repair: (facts, ...others) => createPlaces([facts, ...others], { logFolders: [logs] }).repair(facts),
  };
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  try { use(p); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const plain = { worktreePath: undefined, worktreeName: undefined, branch: undefined };

test('an emptied worktree folder does not pass for the project around it', () => withProject((p) => {
  p.add('calm-euler-0a1b2c', 'feature/x');
  assert.deepEqual([checkedOutBranch(p.project), checkedOutBranch(p.tree('calm-euler-0a1b2c'))], ['main', 'feature/x']);
  p.empty('calm-euler-0a1b2c');
  assert.equal(checkedOutBranch(p.tree('calm-euler-0a1b2c')), null);
  assert.equal(checkedOutBranch(path.join(p.root, 'missing')), null);
}));

test('a chat that opens as it is stays as it is', () => withProject((p) => {
  p.add('calm-euler-0a1b2c', 'claude/calm-euler-0a1b2c');
  for (const facts of [
    p.chat(1, 'calm-euler-0a1b2c'),
    p.chat(1, 'gone-0a1b2c'), // Desktop makes a new worktree from the branch
    { sessionId: `local_${ID(1)}`, cwd: p.project, originCwd: p.project },
    { sessionId: `local_${ID(1)}`, cwd: p.tree('calm-euler-0a1b2c'), originCwd: p.tree('calm-euler-0a1b2c') },
    { sessionId: `local_${ID(1)}` },
    p.chat(1, 'gone-0a1b2c', { branch: 'main', sshConfig: { host: 'x' } }), // its folders are on another computer
  ]) assert.equal(p.repair(facts), null);
}));

test('a chat without a worktree does not ask for a branch that is checked out elsewhere, because Desktop refuses that', () => withProject((p) => {
  const facts = p.chat(1, 'calm-euler-0a1b2c', { branch: 'main', sourceBranch: 'develop', lastWorktreeBranch: 'main' });
  p.log(facts.cliSessionId, facts.cwd, 'feature/first', 'feature/last', 'HEAD', 'main');
  assert.deepEqual(p.repair(facts), { cwd: facts.cwd, originCwd: p.project, worktreePath: facts.cwd, worktreeName: 'calm-euler-0a1b2c', branch: 'feature/last', sourceBranch: 'develop' });
  p.add('other', 'feature/last');
  assert.equal(p.repair(facts)?.branch, 'feature/first');
  p.add('third', 'feature/first');
  assert.equal(p.repair(facts)?.branch, 'claude/calm-euler-0a1b2c');
  p.add('another', 'claude/calm-euler-0a1b2c');
  assert.equal(p.repair(facts)?.branch, 'claude/calm-euler-0a1b2c-11111111');
}));

test('a chat that lost its worktree gets it back while its branch is still checked out there', () => withProject((p) => {
  const name = 'calm-euler-0a1b2c';
  p.add(name, `claude/${name}`);
  const facts = p.chat(1, name, { worktreePath: undefined, worktreeName: undefined });
  assert.deepEqual(p.repair(facts), { cwd: facts.cwd, originCwd: p.project, worktreePath: facts.cwd, worktreeName: name, branch: `claude/${name}` });
  assert.deepEqual(p.repair(facts, p.chat(2, name)), { cwd: facts.cwd, originCwd: facts.cwd }, 'the worktree belongs to another chat');
  assert.equal(p.repair({ ...facts, branch: 'claude/older' }), null, 'Desktop has given the folder to another chat since');
}));

test('Desktop gives a worktree to one chat only, so a second record of the conversation works there as in any folder', () => withProject((p) => {
  const name = 'calm-euler-0a1b2c';
  p.add(name, `claude/${name}`);
  const copy = p.chat(2, name, { cliSessionId: ID(2) });
  assert.deepEqual(p.repair(copy, p.chat(1, name)), { cwd: copy.cwd, originCwd: copy.cwd });
  assert.equal(p.repair(copy), null);
  assert.equal(p.repair(copy, p.chat(1, name, { isArchived: true })), null);
  p.empty(name);
  assert.equal(p.repair(copy, p.chat(1, name))?.branch, `claude/${name}-22222222`, 'and does not take the branch');
}));

test('a chat that was started inside a worktree goes on in the project when the worktree is gone or emptied', () => withProject((p) => {
  const name = 'calm-euler-0a1b2c';
  const facts = { ...p.chat(1, name), ...plain, originCwd: p.tree(name) };
  const expected = { cwd: facts.cwd, originCwd: p.project, worktreePath: facts.cwd, worktreeName: name, branch: `claude/${name}-11111111` };
  assert.deepEqual(p.repair(facts), expected);
  p.add(name, `claude/${name}`);
  assert.equal(p.repair(facts), null);
  p.empty(name);
  assert.deepEqual(p.repair(facts), expected);
  assert.equal(p.repair({ ...facts, ...expected }), null, 'once is enough');
}));

test('an emptied folder is no better than none', () => withProject((p) => {
  const name = 'calm-euler-0a1b2c';
  p.add(name, `claude/${name}`);
  const places = () => createPlaces([]);
  assert.equal(places().rank(p.chat(1, name)), 2);
  p.empty(name);
  assert.equal(places().rank(p.chat(1, name)), 1);
  assert.equal(places().rank({ cwd: p.project, originCwd: p.project }), 2);
}));

test('the worktree list of a closed window loses the entries that keep a chat from opening', () => withProject((p) => {
  const profile = path.join(p.root, 'profile');
  const stateDir = path.join(p.root, 'state');
  const file = path.join(profile, 'git-worktrees.json');
  fs.mkdirSync(profile);
  p.add('real', 'claude/real');
  p.add('emptied', 'claude/emptied');
  p.empty('emptied');
  p.add('moved', 'claude/moved');
  const old = (name) => path.join(p.root, 'old', '.claude', 'worktrees', name);
  const entry = (folder, fields = {}) => ({ path: folder, leasedBy: `local_${ID(9)}`, ...fields });
  const worktrees = { real: entry(p.tree('real')), emptied: entry(p.tree('emptied')), moved: entry(old('moved')), gone: entry(old('gone')),
    remote: entry(p.tree('emptied'), { remote: true }) };
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 3, worktrees, originPins: {} }, null, 2));
  assert.equal(repairWorktreeList(profile, [p.chat(1, 'moved')], { stateDir }), 2);
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(list.worktrees), ['real', 'gone', 'remote']);
  assert.equal(list.schemaVersion, 3);
  assert.equal(listBackups(file, 'worktrees', { stateDir }).length, 1);
  assert.equal(repairWorktreeList(profile, [p.chat(1, 'moved')], { stateDir }), 0);
  fs.writeFileSync(file, '{ damaged');
  assert.equal(repairWorktreeList(profile, [], { stateDir }), 0);
  assert.equal(repairWorktreeList(path.join(p.root, 'missing'), [], { stateDir }), 0);
}));
