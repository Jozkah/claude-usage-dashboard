import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchClaudeStatus, parseClaudeUsage, CLAUDE_USAGE_URL, CLAUDE_PROFILE_URL } from './claude-usage.js';
import { OAUTH_TOKEN_URL } from './credentials.js';

const NOW = 1_800_000_000_000;
const login = { accessToken: 'token', refreshToken: 'r1', expiresAt: NOW + 3_600_000, subscriptionType: 'team', rateLimitTier: 'default_claude_max_5x' };
const USAGE = { five_hour: { utilization: 32.04, resets_at: '2027-01-15T10:00:00Z' }, seven_day: { utilization: 31, resets_at: null }, iguana_necktie: { utilization: 5 } };

/** An account folder and a pretend Anthropic: url -> [status, body, headers], or a function that returns this. */
function setup(answers, oauth = login) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-'));
  if (oauth) fs.writeFileSync(path.join(configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: oauth }));
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push(url);
    const answer = answers[url];
    if (!answer) throw new Error('offline');
    const [status, body = {}, headers = {}] = typeof answer === 'function' ? answer(init) : answer;
    return new Response(JSON.stringify(body), { status, headers });
  };
  return { asked, check: (options) => fetchClaudeStatus({ id: 'work', name: 'Work', configDir }, { fetchImpl, now: () => NOW, ...options }) };
}
const seat = (tier) => [200, { organization: { organization_type: 'claude_team', seat_tier: tier } }];

test('reads the limits it can name, five-hour window first', async () => {
  const { check } = setup({ [CLAUDE_USAGE_URL]: [200, { seven_day: USAGE.seven_day, ...USAGE }] });
  const status = await check();
  assert.deepEqual([status.status, status.plan, status.fetchedAt], ['ok', 'Team', NOW]);
  assert.deepEqual(status.windows, [
    { key: 'five_hour', label: '5-hour session', used: 32, resetsAt: '2027-01-15T10:00:00Z' },
    { key: 'seven_day', label: 'Weekly · all models', used: 31, resetsAt: null },
  ]);
  assert.deepEqual(parseClaudeUsage(null), []);
});

test('a team member without a seat is told so instead of "rate limited"', async () => {
  const { asked, check } = setup({ [CLAUDE_USAGE_URL]: [429, {}, { 'Retry-After': '564' }], [CLAUDE_PROFILE_URL]: seat('unassigned') });
  const status = await check();
  assert.equal(status.status, 'no_seat');
  assert.equal(status.limited, undefined);
  assert.match(status.message, /no seat in its team/);
  // from then on it only looks for a seat, and reads the usage again as soon as there is one
  asked.length = 0;
  assert.equal((await check({ hadNoSeat: true })).status, 'no_seat');
  assert.deepEqual(asked, [CLAUDE_PROFILE_URL]);
  const back = setup({ [CLAUDE_USAGE_URL]: [200, USAGE], [CLAUDE_PROFILE_URL]: seat('team_tier_1') });
  assert.equal((await back.check({ hadNoSeat: true })).status, 'ok');
});

test('a real rate limit keeps the time Anthropic asks to wait', async () => {
  const { check } = setup({ [CLAUDE_USAGE_URL]: [429, {}, { 'Retry-After': '564' }], [CLAUDE_PROFILE_URL]: seat('team_tier_1') });
  const status = await check();
  assert.deepEqual([status.status, status.limited], ['error', { retryAfterMs: 564_000 }]);
  // no profile, no guess
  assert.equal((await setup({ [CLAUDE_USAGE_URL]: [429] }).check()).status, 'error');
});

test('an expired login is renewed first; without a connection nobody is asked to sign in', async () => {
  const expired = { ...login, expiresAt: NOW - 1000 };
  const renewed = setup({ [OAUTH_TOKEN_URL]: [200, { access_token: 'fresh', refresh_token: 'r2', expires_in: 28800 }],
    [CLAUDE_USAGE_URL]: (init) => (init.headers.Authorization === 'Bearer fresh' ? [200, USAGE] : [401]) }, expired);
  assert.equal((await renewed.check()).status, 'ok');

  const offline = await setup({}, expired).check();
  assert.equal(offline.status, 'error');
  assert.match(offline.message, /Could not renew the login \(offline\)/);

  const refused = await setup({ [OAUTH_TOKEN_URL]: [400, { error: 'invalid_grant', error_description: 'Refresh token not found or invalid' }] }, expired).check();
  assert.equal(refused.status, 'expired');
  assert.match(refused.message, /Refresh token not found or invalid/);
  assert.equal((await setup({}, expired).check({ refresh: null })).status, 'expired');
});

test('a rejected token is renewed once, then the account counts as signed out', async () => {
  let calls = 0;
  const { check } = setup({ [CLAUDE_USAGE_URL]: () => { calls++; return [401]; }, [OAUTH_TOKEN_URL]: [200, { access_token: 'fresh', refresh_token: 'r2' }] });
  assert.equal((await check()).status, 'expired');
  assert.equal(calls, 2);
});

test('no login, no connection and unknown answers become a readable status', async () => {
  assert.equal((await setup({}, null).check()).status, 'no_login');
  assert.match((await setup({}).check()).message, /Could not reach Anthropic: offline/);
  assert.match((await setup({ [CLAUDE_USAGE_URL]: [200, {}] }).check()).message, /Unexpected response/);
  assert.match((await setup({ [CLAUDE_USAGE_URL]: [500, { error: 'boom' }] }).check()).message, /HTTP 500.*boom/);
  assert.match((await setup({ [CLAUDE_USAGE_URL]: [403] }).check()).message, /HTTP 403/);
});
