import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { keychainEntry } from './keychain.js';
import { createLoginRenewal } from './login-renewal.js';

const hash = (text, length) => crypto.createHash('sha256').update(text).digest('hex').slice(0, length);

/** The Keychain entry with the login of a folder, named the way Claude Code does it. */
function claudeEntry(dir, home, security) {
  const suffix = dir === path.join(home, '.claude') ? '' : `-${hash(dir.normalize('NFC'), 8)}`;
  const user = process.env.USER || os.userInfo().username;
  return keychainEntry(`Claude Code-credentials${suffix}`, /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user', security);
}

// Claude Code only renews its short-lived access token when it runs with that config folder, so an account
// used elsewhere (Desktop, another PC, a quiet profile) goes stale here. Same OAuth refresh call Claude Code makes.
export const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
export const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

/** The Claude Code logins of this computer; see login-renewal.js. On a Mac they are in the Keychain, and in a file only where that does not work.
 * @param {{ platform?: NodeJS.Platform, home?: string, security?: import('./keychain.js').RunSecurity }} [options] */
export const createClaudeLogins = ({ platform = process.platform, home = os.homedir(), security } = {}) => createLoginRenewal({
  fileName: '.credentials.json',
  before: (dir) => (platform === 'darwin' ? [claudeEntry(dir, home, security)] : []),
  parse: (raw) => raw?.claudeAiOauth ?? null,
  request: ({ refreshToken, scopes }) => ({
    url: OAUTH_TOKEN_URL,
    body: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: OAUTH_CLIENT_ID, ...(Array.isArray(scopes) && scopes.length ? { scope: scopes.join(' ') } : {}) },
  }),
  merge(raw, answer, now) {
    const claudeAiOauth = {
      ...raw.claudeAiOauth,
      accessToken: answer.access_token,
      refreshToken: answer.refresh_token || raw.claudeAiOauth.refreshToken,
      expiresAt: now + (Number(answer.expires_in) > 0 ? Number(answer.expires_in) : 3600) * 1000,
    };
    // What does not fit into the Keychain entry is in a second one, and Claude Code drops the sign-ins in there when they
    // do not carry the hash of this login.
    const more = raw.keychainOverflow;
    const mark = (login) => hash(JSON.stringify([login]), 16);
    return { ...raw, claudeAiOauth, ...(more?.login === mark(raw.claudeAiOauth) ? { keychainOverflow: { ...more, login: mark(claudeAiOauth) } } : {}) };
  },
});

const logins = createClaudeLogins();
/** The Claude Code login of a config folder, or null. */
export const readCredentials = logins.read;
/** Renews the login of a config folder. */
export const refreshCredentials = logins.renew;
/** Why that failed last time, or null. */
export const refreshProblem = logins.problem;

/** True when the folder's login file was written after `sinceMs`: a sign-in, or Claude Code or a renewal rotated it. */
export async function loginFileChangedSince(configDir, sinceMs) {
  try { return (await fs.stat(path.join(configDir, '.credentials.json'))).mtimeMs > sinceMs; } catch { return false; }
}
