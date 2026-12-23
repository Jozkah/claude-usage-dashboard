import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeLogins } from './credentials.js';

const NOW = 1_800_000_000_000;
const stale = { accessToken: 'old', refreshToken: 'r1', expiresAt: NOW - 1000, scopes: ['user:profile'] };
const answer = { ok: true, status: 200, json: async () => ({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 }) };
const user = process.env.USER || os.userInfo().username;
const hash = (text, length) => crypto.createHash('sha256').update(text).digest('hex').slice(0, length);

/** Behaves like the `security` program of macOS. @param {Record<string, string>} entries service -> secret */
function mac(entries, { keep = (text) => text } = {}) {
  const calls = [];
  const security = async (args, input) => {
    calls.push(args[0]);
    const line = args[0] === '-i' ? [...input.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]) : args;
    const value = (name) => line[line.indexOf(name) + 1];
    assert.ok([user, 'claude-code-user'].includes(value('-a')));
    if (line[0] === 'add-generic-password') { entries[value('-s')] = keep(Buffer.from(value('-X'), 'hex').toString()); return ''; }
    if (!Object.hasOwn(entries, value('-s'))) throw Object.assign(new Error('The specified item could not be found in the keychain.'), { code: 44 });
    return `${entries[value('-s')]}\n`;
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keychain-'));
  return { home, calls, entries, logins: createClaudeLogins({ platform: 'darwin', home, security }) };
}
const options = (fetchImpl = async () => answer) => ({ fetchImpl, now: () => NOW, retryMs: 0 });

test('on a Mac the login comes from the entry that Claude Code made for this folder', async () => {
  const { home, entries, logins } = mac({ 'Claude Code-credentials': JSON.stringify({ claudeAiOauth: { accessToken: 'personal' } }) });
  const work = path.join(home, '.claude-work');
  entries[`Claude Code-credentials-${hash(work, 8)}`] = JSON.stringify({ claudeAiOauth: { accessToken: 'work' } });
  assert.equal((await logins.read(path.join(home, '.claude'))).accessToken, 'personal');
  assert.equal((await logins.read(work)).accessToken, 'work');
  assert.equal((await logins.read(`${work}/`)).accessToken, 'work');
  assert.equal(await logins.read(path.join(home, '.claude-third')), null);
});

test('without an entry the file counts, and a renewed login goes back to where it came from', async () => {
  const { home, entries, logins } = mac({});
  const dir = path.join(home, '.claude-work');
  const file = path.join(dir, '.credentials.json');
  fs.mkdirSync(dir);
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: stale }));
  assert.equal((await logins.read(dir)).accessToken, 'old');
  assert.equal((await logins.renew(dir, stale, options())).accessToken, 'new');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).claudeAiOauth.refreshToken, 'r2');
  assert.deepEqual(entries, {});

  // An old file next to an entry is a leftover: Claude Code reads the entry.
  entries[`Claude Code-credentials-${hash(dir, 8)}`] = JSON.stringify({ claudeAiOauth: { ...stale, accessToken: 'entry' } });
  assert.equal((await logins.read(dir)).accessToken, 'entry');
});

test('a renewed login is saved in the entry, next to everything else that Claude Code keeps there', async () => {
  const pointer = { slot: 'a', key: 'k', login: hash(JSON.stringify([stale]), 16), member: 'm' };
  const { home, calls, entries, logins } = mac({ 'Claude Code-credentials': JSON.stringify({ claudeAiOauth: stale, mcpOAuth: { name: 'Café' }, keychainOverflow: pointer }) });
  const dir = path.join(home, '.claude');
  assert.equal((await logins.renew(dir, stale, options())).accessToken, 'new');
  const text = entries['Claude Code-credentials'];
  const saved = JSON.parse(text);
  assert.deepEqual(saved.claudeAiOauth, { ...stale, accessToken: 'new', refreshToken: 'r2', expiresAt: NOW + 28_800_000 });
  assert.deepEqual(saved.mcpOAuth, { name: 'Café' });
  assert.match(text, /^[\x20-\x7e]*$/, 'security prints anything else as hex, which Claude Code cannot read');
  // Claude Code only trusts the second entry with more sign-ins while it carries the hash of the login next to it.
  assert.deepEqual(saved.keychainOverflow, { ...pointer, login: hash(JSON.stringify([saved.claudeAiOauth]), 16) });
  assert.ok(calls.includes('-i') && !calls.includes('add-generic-password'), 'other programs could read the login on the command line');
  assert.equal(fs.existsSync(path.join(dir, '.credentials.json')), false);
  assert.equal((await logins.read(dir)).accessToken, 'new');
});

test('an entry that is too long for the input of the security program is saved all the same', async () => {
  const { home, calls, entries, logins } = mac({ 'Claude Code-credentials': JSON.stringify({ claudeAiOauth: stale, mcpOAuth: 'x'.repeat(3000), keychainOverflow: { login: 'another' } }) });
  await logins.renew(path.join(home, '.claude'), stale, options());
  const saved = JSON.parse(entries['Claude Code-credentials']);
  assert.equal(saved.claudeAiOauth.refreshToken, 'r2');
  assert.equal(saved.keychainOverflow.login, 'another');
  assert.ok(calls.includes('add-generic-password'));
});

test('a login that the Keychain did not keep is saved later, without using up another refresh token', async () => {
  let broken = true;
  const before = JSON.stringify({ claudeAiOauth: stale });
  const { home, entries, logins } = mac({ 'Claude Code-credentials': before }, { keep: (text) => (broken ? before : text) });
  const dir = path.join(home, '.claude');
  let asked = 0;
  const fetchImpl = async () => { asked++; return answer; };
  assert.equal((await logins.renew(dir, stale, options(fetchImpl))).accessToken, 'new');
  broken = false;
  assert.equal((await logins.renew(dir, stale, options(fetchImpl))).accessToken, 'new');
  assert.equal(asked, 1);
  assert.equal(JSON.parse(entries['Claude Code-credentials']).claudeAiOauth.refreshToken, 'r2');
});

test('a Keychain that does not answer is no signed-out account for the renewal', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keychain-'));
  const logins = createClaudeLogins({ platform: 'darwin', home, security: async () => { throw Object.assign(new Error('locked'), { code: 36 }); } });
  assert.equal(await logins.read(path.join(home, '.claude')), null);
  assert.equal(await logins.renew(path.join(home, '.claude'), stale, options(async () => assert.fail('asked without knowing the login'))), null);
});
