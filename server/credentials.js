import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { createLoginRenewal } from './login-renewal.js';

export const KEYCHAIN_TIMEOUT_MS = 3000;

function execFileAsync(cmd, args, options) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, options, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}

/** Reads the Claude Code login for a config folder. File first; on macOS then the keychain (async, 3 s cap). */
export async function readCredentials(configDir, { platform = process.platform, exec = execFileAsync,
  home = os.homedir(), timeout = KEYCHAIN_TIMEOUT_MS } = {}) {
  try {
    const j = JSON.parse(await fs.readFile(path.join(configDir, '.credentials.json'), 'utf8'));
    if (j && j.claudeAiOauth) return j.claudeAiOauth;
  } catch { /* try the keychain next */ }

  if (platform === 'darwin') {
    const isDefault = path.resolve(configDir) === path.join(home, '.claude');
    const service = isDefault
      ? 'Claude Code-credentials'
      // Best effort: Claude Code suffixes the keychain item for custom config folders.
      : 'Claude Code-credentials-' + crypto.createHash('sha256').update(configDir).digest('hex').slice(0, 8);
    try {
      const out = await exec('security', ['find-generic-password', '-s', service, '-w'],
        { encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
      const j = JSON.parse(out.trim());
      if (j && j.claudeAiOauth) return j.claudeAiOauth;
    } catch { /* not found, denied or timed out */ }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Access-token renewal                                                */
/* ------------------------------------------------------------------ */
// Claude Code only renews its short-lived access token when it runs with that config folder, so an account
// used elsewhere (Desktop, another PC, a quiet profile) goes stale here. Same OAuth refresh call Claude Code makes.
export const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
export const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

const renewal = createLoginRenewal({
  fileName: '.credentials.json',
  parse: (raw) => raw?.claudeAiOauth ?? null,
  request: ({ refreshToken, scopes }) => ({
    url: OAUTH_TOKEN_URL,
    body: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: OAUTH_CLIENT_ID, ...(Array.isArray(scopes) && scopes.length ? { scope: scopes.join(' ') } : {}) },
  }),
  merge: (raw, answer, now) => ({
    ...raw,
    claudeAiOauth: {
      ...raw.claudeAiOauth,
      accessToken: answer.access_token,
      refreshToken: answer.refresh_token || raw.claudeAiOauth.refreshToken,
      expiresAt: now + (Number(answer.expires_in) > 0 ? Number(answer.expires_in) : 3600) * 1000,
    },
  }),
});

/** Renews the login in a config folder; see login-renewal.js. */
export const refreshCredentials = renewal.renew;
/** Why that failed last time, or null. */
export const refreshProblem = renewal.problem;

/** True when the folder's login file was written after `sinceMs`: a sign-in, or Claude Code or a renewal rotated it. */
export async function loginFileChangedSince(configDir, sinceMs) {
  try { return (await fs.stat(path.join(configDir, '.credentials.json'))).mtimeMs > sinceMs; } catch { return false; }
}
