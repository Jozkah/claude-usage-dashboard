import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshCredentials, readCredentials, refreshProblem, loginFileChangedSince, OAUTH_TOKEN_URL, OAUTH_CLIENT_ID } from './credentials.js';

const NOW = 1_800_000_000_000;
function setup(oauth) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creds-'));
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: oauth, other: { keep: 1 } }));
  return dir;
}
const stale = { accessToken: 'old', refreshToken: 'r1', expiresAt: NOW - 1000, scopes: ['user:profile', 'user:inference'], subscriptionType: 'team' };
const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'));
const opts = (fetchImpl) => ({ fetchImpl, now: () => NOW, retryMs: 0 });

test('renews an expired login and keeps every other field', async () => {
  const dir = setup(stale);
  let seen;
  const fresh = await refreshCredentials(dir, stale, opts(async (url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return ok({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 })();
  }));
  assert.equal(seen.url, OAUTH_TOKEN_URL);
  assert.deepEqual(seen.body, { grant_type: 'refresh_token', refresh_token: 'r1', client_id: OAUTH_CLIENT_ID, scope: 'user:profile user:inference' });
  assert.equal(fresh.accessToken, 'new');
  const saved = read(dir);
  assert.equal(saved.claudeAiOauth.accessToken, 'new');
  assert.equal(saved.claudeAiOauth.refreshToken, 'r2');
  assert.equal(saved.claudeAiOauth.expiresAt, NOW + 28800 * 1000);
  assert.equal(saved.claudeAiOauth.subscriptionType, 'team');
  assert.deepEqual(saved.other, { keep: 1 });
  assert.equal((await readCredentials(dir)).accessToken, 'new');
});

test('keeps the old refresh token when none is returned', async () => {
  const dir = setup(stale);
  await refreshCredentials(dir, stale, opts(ok({ access_token: 'new', expires_in: 60 })));
  assert.equal(read(dir).claudeAiOauth.refreshToken, 'r1');
});

test('uses the file as is when Claude Code already renewed it', async () => {
  const dir = setup({ ...stale, accessToken: 'newer', expiresAt: NOW + 3_600_000 });
  let called = false;
  const fresh = await refreshCredentials(dir, stale, opts(async () => { called = true; return ok({})(); }));
  assert.equal(called, false);
  assert.equal(fresh.accessToken, 'newer');
});

test('does not overwrite a login rotated while the request was in flight', async () => {
  const dir = setup(stale);
  const fresh = await refreshCredentials(dir, stale, opts(async () => {
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { ...stale, accessToken: 'cc', refreshToken: 'r9', expiresAt: NOW + 3_600_000 } }));
    return ok({ access_token: 'mine', refresh_token: 'r2', expires_in: 60 })();
  }));
  assert.equal(fresh.accessToken, 'cc');
  assert.equal(read(dir).claudeAiOauth.accessToken, 'cc');
});

test('returns null on a refused refresh and backs off', async () => {
  const dir = setup(stale);
  let calls = 0;
  const bad = async () => { calls++; return { ok: false, status: 400, json: async () => ({}) }; };
  assert.equal(await refreshCredentials(dir, stale, { fetchImpl: bad, now: () => NOW }), null);
  assert.equal(await refreshCredentials(dir, stale, { fetchImpl: bad, now: () => NOW + 1000 }), null);
  assert.equal(calls, 1);
  assert.equal(read(dir).claudeAiOauth.refreshToken, 'r1');
});

test('remembers why Anthropic refused the refresh token, and clears it after a renewal', async () => {
  const dir = setup(stale);
  const refused = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'Refresh token not found or invalid' }) });
  await refreshCredentials(dir, stale, opts(refused));
  assert.deepEqual(refreshProblem(dir), { kind: 'refused', reason: 'Refresh token not found or invalid' });
  await refreshCredentials(dir, stale, { fetchImpl: ok({ access_token: 'new', refresh_token: 'r2', expires_in: 60 }), now: () => NOW + 60_000, retryMs: 0 });
  assert.equal(refreshProblem(dir), null);
});

test('loginFileChangedSince sees a login file written after the given time', async () => {
  const dir = setup(stale);
  const written = fs.statSync(path.join(dir, '.credentials.json')).mtimeMs;
  assert.equal(await loginFileChangedSince(dir, written - 1000), true);
  assert.equal(await loginFileChangedSince(dir, written + 1000), false);
  assert.equal(await loginFileChangedSince(path.join(dir, 'missing'), 0), false);
});

test('returns null without a refresh token or credentials file, and never throws on network errors', async () => {
  const none = setup({ accessToken: 'a', expiresAt: NOW - 1 });
  assert.equal(await refreshCredentials(none, { accessToken: 'a' }, opts(ok({}))), null);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'creds-'));
  assert.equal(await refreshCredentials(empty, stale, opts(ok({}))), null);
  const dir = setup(stale);
  assert.equal(await refreshCredentials(dir, stale, opts(async () => { throw new Error('offline'); })), null);
});

test('concurrent calls share one request', async () => {
  const dir = setup(stale);
  let calls = 0;
  const f = async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return ok({ access_token: 'n', expires_in: 60 })(); };
  const [a, b] = await Promise.all([refreshCredentials(dir, stale, opts(f)), refreshCredentials(dir, stale, opts(f))]);
  assert.equal(calls, 1);
  assert.equal(a.accessToken, b.accessToken);
});

test('a missing connection or a server error is no refusal, and is tried again after a minute', async () => {
  for (const [answer, reason] of [
    [async () => { throw new Error('offline'); }, 'offline'],
    [async () => ({ ok: false, status: 503, json: async () => { throw new Error('html'); } }), 'HTTP 503'],
    [async () => ({ ok: false, status: 429, json: async () => ({ error: { type: 'rate_limit_error', message: 'Slow down' } }) }), 'Slow down'],
  ]) {
    const dir = setup(stale);
    assert.equal(await refreshCredentials(dir, stale, { fetchImpl: answer, now: () => NOW }), null);
    assert.deepEqual(refreshProblem(dir), { kind: 'offline', reason });
    const back = { fetchImpl: ok({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 }), now: () => NOW + 61_000 };
    assert.equal((await refreshCredentials(dir, stale, back)).accessToken, 'new');
    assert.equal(refreshProblem(dir), null);
  }
});

test('the refresh token is not used up when the new login could not be saved', async () => {
  const dir = setup(stale);
  const file = path.join(dir, '.credentials.json');
  fs.chmodSync(file, 0o444); // like a read-only mount in Docker
  let calls = 0;
  try {
    assert.equal(await refreshCredentials(dir, stale, opts(async () => { calls++; return ok({ access_token: 'new', refresh_token: 'r2' })(); })), null);
    assert.equal(calls, 0);
    assert.equal(refreshProblem(dir).kind, 'readonly');
  } finally { fs.chmodSync(file, 0o644); }
});

test('a login that could not be saved is kept and saved later', async () => {
  const dir = setup(stale);
  const sent = [];
  const fetchImpl = async (_url, init) => { sent.push(JSON.parse(init.body).refresh_token); return ok({ access_token: `a${sent.length}`, refresh_token: `next${sent.length}`, expires_in: 28800 })(); };
  const blocked = () => { throw new Error('EBUSY'); };
  assert.equal((await refreshCredentials(dir, stale, { ...opts(fetchImpl), writeFile: blocked })).accessToken, 'a1');
  // Claude Code keeps other tokens in the same file and may change them meanwhile
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ ...read(dir), other: { keep: 2 } }));
  // next check: the file still holds the used-up token, so asking with it would sign the account out
  assert.equal((await refreshCredentials(dir, stale, opts(fetchImpl))).accessToken, 'a1');
  assert.deepEqual(sent, ['r1']);
  assert.equal(read(dir).claudeAiOauth.refreshToken, 'next1');
  assert.deepEqual(read(dir).other, { keep: 2 });
});

test('a login that could not be saved until it expired is renewed from the kept token', async () => {
  const dir = setup(stale);
  const sent = [];
  const fetchImpl = async (_url, init) => { sent.push(JSON.parse(init.body).refresh_token); return ok({ access_token: `a${sent.length}`, refresh_token: `next${sent.length}`, expires_in: 28800 })(); };
  const blocked = () => { throw new Error('EBUSY'); };
  await refreshCredentials(dir, stale, { ...opts(fetchImpl), writeFile: blocked });
  assert.equal((await refreshCredentials(dir, stale, { fetchImpl, now: () => NOW + 10 * 3_600_000, retryMs: 0 })).accessToken, 'a2');
  assert.deepEqual(sent, ['r1', 'next1']);
  assert.equal(read(dir).claudeAiOauth.refreshToken, 'next2');
});

test('the new login is saved even when Claude Code emptied the file after its own attempt was refused', async () => {
  const dir = setup(stale);
  const fresh = await refreshCredentials(dir, stale, opts(async () => {
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { ...stale, accessToken: '', refreshToken: '', expiresAt: 0 } }));
    return ok({ access_token: 'mine', refresh_token: 'r2', expires_in: 28800 })();
  }));
  assert.equal(fresh.accessToken, 'mine');
  assert.equal(read(dir).claudeAiOauth.refreshToken, 'r2');
});
