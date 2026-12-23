import fs from 'node:fs/promises';
import path from 'node:path';
import { createLoginRenewal, loginTrouble } from './login-renewal.js';
import { rateLimited } from './usage-schedule.js';

// Codex (ChatGPT sign-in) usage. The CLI keeps its login in <CODEX_HOME>/auth.json; the ChatGPT backend reports the
// same two windows `/status` shows (5-hour and weekly). The endpoint is undocumented, so every failure degrades to a
// readable status instead of an exception. An expired access token is renewed the way the Codex CLI does it (see
// refreshCodexAuth); DASHBOARD_NO_REFRESH=1 keeps the login strictly read-only.
export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
export const CODEX_TIMEOUT_MS = 20_000;
export const CODEX_EXPIRED_MESSAGE = 'Codex login expired. Open Codex once with this account and it will refresh itself.';

/** Reads the ChatGPT login Codex stores. Returns null when missing or not a ChatGPT login (e.g. API-key mode). */
export async function readCodexAuth(codexHome) {
  try { return parseCodexAuth(JSON.parse(await fs.readFile(path.join(codexHome, 'auth.json'), 'utf8'))); } catch { return null; }
}

function parseCodexAuth(raw) {
  const tokens = raw && raw.tokens;
  if (!tokens || typeof tokens.access_token !== 'string' || !tokens.access_token) return null;
  return {
    accessToken: tokens.access_token,
    accountId: typeof tokens.account_id === 'string' ? tokens.account_id : '',
    expiresAt: jwtExpiry(tokens.access_token),
    refreshToken: typeof tokens.refresh_token === 'string' ? tokens.refresh_token : '',
    raw,
  };
}

export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'; // the public Codex CLI app registration

function claim(token, name) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))[name]; } catch { return undefined; }
}

const renewal = createLoginRenewal({
  fileName: 'auth.json',
  parse: parseCodexAuth,
  request: ({ accessToken, refreshToken }) => ({
    url: CODEX_TOKEN_URL,
    body: { client_id: claim(accessToken, 'client_id') || CODEX_CLIENT_ID, grant_type: 'refresh_token', refresh_token: refreshToken },
  }),
  merge: (raw, answer, now) => ({
    ...raw,
    tokens: {
      ...raw.tokens,
      access_token: answer.access_token,
      ...(answer.refresh_token ? { refresh_token: answer.refresh_token } : {}),
      ...(answer.id_token ? { id_token: answer.id_token } : {}),
    },
    last_refresh: new Date(now).toISOString(),
  }),
  stringify: (raw) => JSON.stringify(raw, null, 2),
});

/** Renews the ChatGPT login in a Codex folder, as the Codex CLI does; see login-renewal.js. */
export const refreshCodexAuth = renewal.renew;

/** Expiry (ms epoch) from a JWT payload; null when it cannot be read. The signature is not checked, it is only a hint. */
export function jwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch { return null; }
}

const isoFromEpochSeconds = (s) => (Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null);

/** Maps the wham usage response to the dashboard's windows ({ key, label, used, resetsAt }). */
export function parseCodexUsage(data) {
  const limit = data && typeof data === 'object' ? data.rate_limit : null;
  const windows = [];
  for (const [slot, fallback] of [['primary_window', 'five_hour'], ['secondary_window', 'seven_day']]) {
    const w = limit && limit[slot];
    if (!w || typeof w.used_percent !== 'number') continue;
    const seconds = Number(w.limit_window_seconds);
    // Keys line up with Claude's so rings, pace and "tightest limit" work unchanged.
    const key = seconds >= 6 * 86400 ? 'seven_day' : seconds > 0 && seconds <= 12 * 3600 ? 'five_hour' : fallback;
    const resetsAt = isoFromEpochSeconds(w.reset_at)
      ?? (Number.isFinite(w.reset_after_seconds) ? new Date(Date.now() + w.reset_after_seconds * 1000).toISOString() : null);
    windows.push({
      key,
      label: key === 'five_hour' ? '5-hour session' : 'Weekly · all models',
      used: Math.max(0, Math.min(100, Math.round(w.used_percent * 10) / 10)),
      resetsAt,
    });
  }
  windows.sort((a, b) => (a.key === 'five_hour' ? 0 : 1) - (b.key === 'five_hour' ? 0 : 1));
  const plan = typeof data?.plan_type === 'string' && data.plan_type ? `Codex ${data.plan_type[0].toUpperCase()}${data.plan_type.slice(1)}` : 'Codex';
  return { plan, windows };
}

/**
 * Status object for one Codex account, in the same shape as a Claude account's.
 * @param {{ id: string, name: string, configDir: string }} acc configDir already expanded
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, timeout?: number, refresh?: ((dir: string, stale: any, opts?: any) => Promise<any>) | null }} [opts]
 */
export async function fetchCodexStatus(acc, { fetchImpl = fetch, now = Date.now, timeout = CODEX_TIMEOUT_MS, refresh = refreshCodexAuth } = {}) {
  const base = { id: acc.id, name: acc.name, configDir: acc.configDir, provider: 'codex', fetchedAt: now() };
  let auth = await readCodexAuth(acc.configDir);
  if (!auth) {
    return { ...base, status: 'no_login', message: 'No Codex ChatGPT login found in this folder. Run "codex login" once with this account.' };
  }
  const signedOut = () => {
    const problem = refresh && renewal.problem(acc.configDir);
    return { ...base, ...(problem ? loginTrouble(problem, 'OpenAI', 'Codex') : { status: 'expired', message: CODEX_EXPIRED_MESSAGE }) };
  };
  if (auth.expiresAt && auth.expiresAt < now()) {
    const fresh = refresh ? await refresh(acc.configDir, auth, { fetchImpl, now }) : null;
    if (fresh) auth = fresh; else return signedOut();
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const call = (a) => {
      const headers = { Authorization: 'Bearer ' + a.accessToken, 'User-Agent': 'claude-usage-dashboard/1.0' };
      if (a.accountId) headers['ChatGPT-Account-Id'] = a.accountId;
      return fetchImpl(CODEX_USAGE_URL, { headers, signal: ctl.signal });
    };
    let res = await call(auth);
    if (res.status === 401 && refresh) { // rejected token: one renewal attempt, then retry once
      const fresh = await refresh(acc.configDir, auth, { fetchImpl, now });
      if (fresh && fresh.accessToken !== auth.accessToken) res = await call(fresh);
    }
    if (res.status === 401) return signedOut();
    if (res.status === 403) {
      return { ...base, status: 'error', message: 'ChatGPT refused the usage request (HTTP 403). This account may not expose Codex usage.' };
    }
    if (res.status === 429) return rateLimited(base, res, 'ChatGPT');
    if (!res.ok) return { ...base, status: 'error', message: 'ChatGPT usage endpoint answered HTTP ' + res.status + '.' };
    const { plan, windows } = parseCodexUsage(await res.json());
    if (!windows.length) {
      return { ...base, plan, status: 'error', message: 'Unexpected response format (OpenAI may have changed the endpoint).' };
    }
    return { ...base, plan, status: 'ok', windows };
  } catch (e) {
    const msg = ctl.signal.aborted ? 'request timed out after ' + timeout / 1000 + ' s' : (e && e.message ? e.message : String(e));
    return { ...base, status: 'error', message: 'Could not reach ChatGPT: ' + msg };
  } finally { clearTimeout(timer); }
}
