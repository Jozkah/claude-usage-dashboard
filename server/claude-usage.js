import { credentialsExpired } from './account-utils.js';
import { readCredentials, refreshCredentials, refreshProblem } from './credentials.js';
import { rateLimited } from './usage-schedule.js';

// Usage of a Claude account, from the endpoint behind Claude Code's /usage. It is undocumented, so every failure
// becomes a readable status instead of an exception.
export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const TIMEOUT_MS = 20_000;

export const CLAUDE_WINDOWS = {
  five_hour: '5-hour session',
  seven_day: 'Weekly · all models',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
  seven_day_oauth_apps: 'Weekly · OAuth apps',
  extra_usage: 'Extra usage',
};

export function parseClaudeUsage(data) {
  const out = [];
  for (const [key, v] of Object.entries(data || {})) {
    // Anthropic also returns unnamed codename keys (e.g. iguana_necktie); skip anything we can't label.
    if (!Object.hasOwn(CLAUDE_WINDOWS, key)) continue;
    if (v && typeof v === 'object' && typeof v.utilization === 'number') {
      out.push({
        key,
        label: CLAUDE_WINDOWS[key],
        used: Math.max(0, Math.min(100, Math.round(v.utilization * 10) / 10)),
        resetsAt: v.resets_at || null,
      });
    }
  }
  const rank = (k) => (k === 'five_hour' ? 0 : k === 'seven_day' ? 1 : 2);
  return out.sort((a, b) => rank(a.key) - rank(b.key));
}

function planLabel(creds) {
  const type = String(creds.subscriptionType || '').toLowerCase();
  if (!type) return null;
  const times = String(creds.rateLimitTier || '').match(/(\d+)x/)?.[1];
  if (type === 'ultra' || (type === 'max' && times === '20')) return 'Ultra (x20)';
  if (type === 'max' && times === '5') return 'Max (x5)';
  return type.charAt(0).toUpperCase() + type.slice(1);
}

const USE_SIGN_IN = 'Use "Sign in for usage" once; usage then updates by itself.';
/** Why the login does not work, and whether a person has to do something about it. */
function loginTrouble(problem) {
  if (problem?.kind === 'offline') return { status: 'error', message: `Could not renew the login (${problem.reason}). Trying again in a minute.` };
  if (problem?.kind === 'readonly') return { status: 'expired', message: 'Login expired. It cannot be renewed here because its folder is read-only, so open Claude Code with this account.' };
  if (problem?.reason) return { status: 'expired', message: `Anthropic rejected the saved login (${problem.reason}). ${USE_SIGN_IN}` };
  return { status: 'expired', message: `Login expired and could not be renewed automatically. ${USE_SIGN_IN}` };
}

const NO_SEAT = {
  status: 'no_seat',
  message: 'This account has no seat in its team right now, so Claude Code does not work with it. A team admin can assign one; its usage then shows up here within a few minutes.',
};

/**
 * Status object for one Claude account.
 * @param {{ id: string, name: string, configDir: string }} acc configDir already expanded
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, timeout?: number, refresh?: typeof refreshCredentials | null, hadNoSeat?: boolean }} [opts]
 *   `refresh: null` never renews a login; `hadNoSeat`: the last check found no seat, so only look for that first
 */
export async function fetchClaudeStatus(acc, { fetchImpl = fetch, now = Date.now, timeout = TIMEOUT_MS, refresh = refreshCredentials, hadNoSeat = false } = {}) {
  const base = { id: acc.id, name: acc.name, configDir: acc.configDir, fetchedAt: now() };
  let creds = await readCredentials(acc.configDir);
  if (!creds?.accessToken) {
    return { ...base, status: 'no_login', message: 'No Claude Code login found in this config folder. Claude Desktop can be signed in separately.' };
  }
  const plan = planLabel(creds);
  // Claude Code renews a login only while it runs, so a stale one is renewed here.
  const renew = async () => {
    const fresh = refresh ? await refresh(acc.configDir, creds, { fetchImpl, now }) : null;
    if (!fresh?.accessToken || fresh.accessToken === creds.accessToken) return false;
    creds = { ...creds, ...fresh };
    return true;
  };
  const signedOut = () => ({ ...base, plan, ...loginTrouble(refresh ? refreshProblem(acc.configDir) : null) });
  if (credentialsExpired(creds, now()) && !(await renew())) return signedOut();

  // One timeout covers connecting AND reading the body.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const ask = (url) => fetchImpl(url, {
    headers: {
      Authorization: 'Bearer ' + creds.accessToken,
      'anthropic-beta': 'oauth-2025-04-20',
      'Content-Type': 'application/json',
      'User-Agent': 'claude-usage-dashboard/1.0',
    },
    signal: controller.signal,
  });
  // A team member without a seat gets "too many requests" for as long as that lasts. Only the profile tells the reason.
  const seatMissing = async () => {
    const res = await ask(CLAUDE_PROFILE_URL);
    return res.ok && (await res.json())?.organization?.seat_tier === 'unassigned';
  };
  try {
    if (hadNoSeat && await seatMissing()) return { ...base, plan, ...NO_SEAT };
    let res = await ask(CLAUDE_USAGE_URL);
    if (res.status === 401 && await renew()) res = await ask(CLAUDE_USAGE_URL); // revoked, or the clock is off
    if (res.status === 401) return signedOut();
    if ((res.status === 403 || res.status === 429) && await seatMissing().catch(() => false)) return { ...base, plan, ...NO_SEAT };
    if (res.status === 403) {
      return { ...base, plan, status: 'error', message: 'Usage endpoint refused the login (HTTP 403). Re-login may not help; the login may lack access or be blocked.' };
    }
    if (res.status === 429) return rateLimited({ ...base, plan }, res, 'Anthropic');
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
      return { ...base, plan, status: 'error', message: 'Usage endpoint answered HTTP ' + res.status + '.' + (detail ? ' ' + detail : '') };
    }
    const windows = parseClaudeUsage(await res.json());
    if (!windows.length) return { ...base, plan, status: 'error', message: 'Unexpected response format (Anthropic may have changed the endpoint).' };
    return { ...base, plan, status: 'ok', windows };
  } catch (error) {
    const message = controller.signal.aborted ? `request timed out after ${timeout / 1000} s` : error instanceof Error ? error.message : String(error);
    return { ...base, plan, status: 'error', message: 'Could not reach Anthropic: ' + message };
  } finally { clearTimeout(timer); }
}
