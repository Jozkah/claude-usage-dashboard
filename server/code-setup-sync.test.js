import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncCodeSetup } from './code-setup-sync.js';
import { listBackups } from './sync-support.js';

process.env.DASHBOARD_SYNC_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-setup-state-'));
test.after(() => fs.rmSync(process.env.DASHBOARD_SYNC_STATE_DIR, { recursive: true, force: true }));

test('copies local plugin setup without credentials or account-managed skills', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-code-setup-'));
  try {
    const personal = path.join(root, 'personal');
    const work = path.join(root, 'work');
    for (const dir of [personal, work]) fs.mkdirSync(path.join(dir, 'plugins', 'cache'), { recursive: true });
    fs.mkdirSync(path.join(personal, 'skills', 'local-skill'), { recursive: true });
    fs.mkdirSync(path.join(personal, 'skills', 'synced'), { recursive: true });
    fs.writeFileSync(path.join(personal, '.credentials.json'), 'secret');
    fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ enabledPlugins: { one: true }, permissions: { defaultMode: 'bypassPermissions' } }));
    fs.writeFileSync(path.join(work, 'settings.json'), JSON.stringify({ theme: 'dark', enabledPlugins: { two: true } }));
    fs.writeFileSync(path.join(personal, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { one: [{ scope: 'user', installPath: path.join(personal, 'plugins', 'cache', 'one') }] } }));
    fs.writeFileSync(path.join(personal, 'plugins', 'known_marketplaces.json'), '{}');
    fs.writeFileSync(path.join(work, 'plugins', 'installed_plugins.json'), '{"version":2,"plugins":{}}');
    assert.equal(syncCodeSetup(personal, work).plugins, 1);
    assert.equal(fs.existsSync(path.join(work, '.credentials.json')), false);
    assert.equal(fs.existsSync(path.join(work, 'skills', 'synced')), false);
    assert.equal(fs.existsSync(path.join(work, 'skills', 'local-skill')), true);
    const settings = JSON.parse(fs.readFileSync(path.join(work, 'settings.json')));
    assert.deepEqual(settings.enabledPlugins, { one: true, two: true });
    assert.equal(settings.permissions, undefined);
    const installed = JSON.parse(fs.readFileSync(path.join(work, 'plugins', 'installed_plugins.json')));
    assert.equal(installed.plugins.one[0].installPath, path.join(work, 'plugins', 'cache', 'one'));
    const before = fs.readFileSync(path.join(work, 'settings.json'), 'utf8');
    assert.equal(syncCodeSetup(personal, work).plugins, 0);
    assert.equal(fs.readFileSync(path.join(work, 'settings.json'), 'utf8'), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function setupPair() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-code-setup-'));
  const personal = path.join(root, 'personal');
  const work = path.join(root, 'work');
  for (const dir of [personal, work]) fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  return { root, personal, work };
}

test('aborts without writing when the target settings are unreadable', () => {
  const { root, personal, work } = setupPair();
  try {
    fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ enabledPlugins: { one: true } }));
    const corrupt = '{ "hooks": {}, // comment\n}';
    fs.writeFileSync(path.join(work, 'settings.json'), corrupt);
    assert.throws(() => syncCodeSetup(personal, work), /Cannot parse/);
    assert.equal(fs.readFileSync(path.join(work, 'settings.json'), 'utf8'), corrupt);
    assert.equal(fs.existsSync(path.join(work, 'plugins', 'installed_plugins.json')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('accepts a BOM, backs up changed files and reports per-category counts', () => {
  const { root, personal, work } = setupPair();
  try {
    fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ enabledPlugins: { one: true } }));
    fs.writeFileSync(path.join(work, 'settings.json'), '﻿{"theme":"dark"}');
    fs.writeFileSync(path.join(personal, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({ market: { installLocation: path.join(personal, 'plugins', 'marketplaces', 'market') } }));
    const result = syncCodeSetup(personal, work);
    assert.deepEqual(result, { plugins: 0, marketplaces: 1, skills: 0, commands: 0, agents: 0, instructions: 0, settings: 1 });
    const known = JSON.parse(fs.readFileSync(path.join(work, 'plugins', 'known_marketplaces.json'), 'utf8'));
    assert.equal(known.market.installLocation, path.join(work, 'plugins', 'marketplaces', 'market'));
    assert.equal(listBackups(path.join(work, 'settings.json'), 'setup').length, 1);
    assert.equal(fs.readdirSync(work).some((name) => name.includes('.backup-')), false);
    assert.deepEqual(syncCodeSetup(personal, work), { plugins: 0, marketplaces: 0, skills: 0, commands: 0, agents: 0, instructions: 0, settings: 0 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('does not create empty settings keys when neither side defines them', () => {
  const { root, personal, work } = setupPair();
  try {
    fs.writeFileSync(path.join(work, 'settings.json'), '{"theme":"dark"}');
    syncCodeSetup(personal, work);
    assert.equal(fs.readFileSync(path.join(work, 'settings.json'), 'utf8'), '{"theme":"dark"}');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a failure part-way removes everything copied and keeps the previous index files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-code-setup-rollback-'));
  try {
    const personal = path.join(root, 'personal');
    const work = path.join(root, 'work');
    for (const dir of [personal, work]) fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(personal, 'plugins', 'cache', 'market', 'one', '1.0.0'), { recursive: true });
    fs.writeFileSync(path.join(personal, 'plugins', 'cache', 'market', 'one', '1.0.0', 'a.txt'), 'x');
    fs.mkdirSync(path.join(personal, 'skills', 'local-skill'), { recursive: true });
    fs.writeFileSync(path.join(personal, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { one: [{ scope: 'user', installPath: path.join(personal, 'plugins', 'cache', 'market', 'one', '1.0.0') }] } }));
    fs.writeFileSync(path.join(work, 'plugins', 'installed_plugins.json'), '{"version":2,"plugins":{}}');
    fs.writeFileSync(path.join(work, 'skills'), 'a file blocks the skills folder');
    const before = fs.readFileSync(path.join(work, 'plugins', 'installed_plugins.json'), 'utf8');
    assert.throws(() => syncCodeSetup(personal, work));
    assert.equal(fs.existsSync(path.join(work, 'plugins', 'cache')), false);
    assert.equal(fs.readFileSync(path.join(work, 'plugins', 'installed_plugins.json'), 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.join(work, 'plugins')), ['installed_plugins.json']);
    // Without the obstacle the same sync succeeds, and a rerun copies nothing again.
    fs.rmSync(path.join(work, 'skills'));
    assert.deepEqual(syncCodeSetup(personal, work), { plugins: 1, marketplaces: 0, skills: 1, commands: 0, agents: 0, instructions: 0, settings: 0 });
    assert.equal(fs.readFileSync(path.join(work, 'plugins', 'cache', 'market', 'one', '1.0.0', 'a.txt'), 'utf8'), 'x');
    assert.deepEqual(syncCodeSetup(personal, work), { plugins: 0, marketplaces: 0, skills: 0, commands: 0, agents: 0, instructions: 0, settings: 0 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('copies the plugin versions an account uses, never the outdated ones', () => {
  const { root, personal, work } = setupPair();
  try {
    const dirOf = (home, name, v) => path.join(home, 'plugins', 'cache', 'market', name, v);
    const version = (home, name, v, file) => { fs.mkdirSync(dirOf(home, name, v), { recursive: true }); fs.writeFileSync(path.join(dirOf(home, name, v), file), 'x'); };
    const installed = (home, versions) => fs.writeFileSync(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2,
      plugins: Object.fromEntries(Object.entries(versions).map(([name, v]) => [`${name}@market`, [{ scope: 'user', installPath: dirOf(home, name, v) }]])) }));
    version(personal, 'one', '1.0.0', 'outdated.txt');
    version(personal, 'one', '2.0.0', 'a.txt');
    version(personal, 'two', '1.1.0', 'b.txt');
    installed(personal, { one: '2.0.0', two: '1.1.0' });
    version(work, 'two', '1.0.0', 'own.txt'); // this account updates on its own
    installed(work, { two: '1.0.0' });
    assert.equal(syncCodeSetup(personal, work).plugins, 1);
    const versions = (name) => fs.readdirSync(path.join(work, 'plugins', 'cache', 'market', name));
    assert.deepEqual(versions('one'), ['2.0.0']);
    assert.deepEqual(versions('two'), ['1.0.0']);
    assert.deepEqual(fs.readdirSync(dirOf(work, 'two', '1.0.0')), ['own.txt']);
    // a listed version whose folder went missing comes back
    fs.rmSync(dirOf(work, 'one', '2.0.0'), { recursive: true });
    syncCodeSetup(personal, work);
    assert.deepEqual(fs.readdirSync(dirOf(work, 'one', '2.0.0')), ['a.txt']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('copies CLAUDE.md, rules and hooks that the other account lacks, never overwriting', () => {
  const { root, personal, work } = setupPair();
  try {
    fs.mkdirSync(path.join(personal, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(personal, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(personal, 'CLAUDE.md'), 'hub instructions');
    fs.writeFileSync(path.join(personal, 'rules', 'a.md'), 'rule');
    fs.writeFileSync(path.join(personal, 'hooks', 'h.py'), 'hook');
    fs.mkdirSync(path.join(work, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(work, 'rules', 'a.md'), 'own rule');
    assert.equal(syncCodeSetup(personal, work).instructions, 2);
    assert.equal(fs.readFileSync(path.join(work, 'CLAUDE.md'), 'utf8'), 'hub instructions');
    assert.equal(fs.readFileSync(path.join(work, 'rules', 'a.md'), 'utf8'), 'own rule');
    assert.equal(fs.readFileSync(path.join(work, 'hooks', 'h.py'), 'utf8'), 'hook');
    fs.writeFileSync(path.join(work, 'CLAUDE.md'), 'edited');
    assert.equal(syncCodeSetup(personal, work).instructions, 0);
    assert.equal(fs.readFileSync(path.join(work, 'CLAUDE.md'), 'utf8'), 'edited');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an account without a limit of its own keeps chats as long as the one it shares them with', () => {
  const { root, personal, work } = setupPair();
  const settingsOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  const write = (dir, value) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(value));
  try {
    // Claude Code deletes chats after 30 days unless told otherwise, also in a folder that other accounts use too.
    write(personal, { cleanupPeriodDays: 3650 });
    write(work, { theme: 'dark' });
    assert.equal(syncCodeSetup(personal, work).settings, 1);
    assert.deepEqual(settingsOf(work), { theme: 'dark', cleanupPeriodDays: 3650 });
    assert.equal(syncCodeSetup(personal, work).settings, 0);
    write(work, { cleanupPeriodDays: 90 }); // chosen for this account
    assert.equal(syncCodeSetup(personal, work).settings, 0);
    assert.deepEqual(settingsOf(work), { cleanupPeriodDays: 90 });
    write(personal, { cleanupPeriodDays: 7 }); // shorter than the default: never spread
    write(work, { theme: 'dark' });
    assert.equal(syncCodeSetup(personal, work).settings, 0);
    assert.deepEqual(settingsOf(work), { theme: 'dark' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only listed marketplaces are copied, and copies this sync once left behind are removed', () => {
  const { root, personal, work } = setupPair();
  const put = (dir, ...names) => { fs.mkdirSync(path.join(dir, ...names), { recursive: true }); fs.writeFileSync(path.join(dir, ...names, 'f.txt'), 'x'); };
  const leftover = 'market.backup.sync-15c97ab4-3878-45b0-a5b8-7b91f2428ead.tmp';
  try {
    // Claude Code downloads into temp_git_... and swaps marketplaces through .staging
    put(personal, 'plugins', 'cache', 'temp_git_1793839392513_as3aca', '.git');
    put(personal, 'plugins', 'marketplaces', 'market');
    put(personal, 'plugins', 'marketplaces', 'market.staging');
    fs.writeFileSync(path.join(personal, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({ market: { installLocation: path.join(personal, 'plugins', 'marketplaces', 'market') } }));
    put(personal, 'plugins', 'marketplaces', leftover);
    put(work, 'plugins', 'marketplaces', leftover);
    put(work, 'plugins', 'cache', 'market', 'two', `1.0.0.${leftover.slice(14)}`);
    const old = new Date(Date.now() - 3 * 864e5);
    fs.utimesSync(path.join(work, 'plugins', 'marketplaces', leftover), old, old);
    syncCodeSetup(personal, work);
    assert.deepEqual(fs.readdirSync(path.join(work, 'plugins', 'cache')), ['market']);
    assert.deepEqual(fs.readdirSync(path.join(work, 'plugins', 'marketplaces')), ['market']);
    // a copy that is not old may still be in progress
    assert.equal(fs.readdirSync(path.join(work, 'plugins', 'cache', 'market', 'two')).length, 1);
    assert.equal(fs.existsSync(path.join(personal, 'plugins', 'marketplaces', leftover)), true); // the source is only read
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
