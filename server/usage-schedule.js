const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Wait a little after a reset: the server may still report the old window at the exact instant. */
export const RESET_GRACE_MS = 45 * 1000;

export function nextReset(window, now, stale = false) {
  const at = Date.parse(window?.resetsAt || '');
  if (!Number.isFinite(at)) return null;
  if (at > now) return { at, estimated: Boolean(stale) };
  if (!stale || !String(window.key).startsWith('seven_day')) return null;
  return { at: at + (Math.floor((now - at) / WEEK_MS) + 1) * WEEK_MS, estimated: true };
}

export function nextUsagePollAt(value, now, graceMs = RESET_GRACE_MS) {
  if (!value || value.status !== 'ok' || !Array.isArray(value.windows)) return now;
  // Only reset-bound windows hold polling; extra_usage and others have no reset to wait for.
  const limiting = value.windows.filter((window) => window.used >= 100 && /^(five_hour|seven_day)/.test(String(window.key)));
  if (!limiting.length) return now;
  const resets = limiting.map((window) => nextReset(window, now, value.stale));
  if (resets.some((reset) => !reset)) return now;
  return Math.max(...resets.map((reset) => reset.at)) + graceMs;
}

/** How long a "too many requests" answer asks to wait (seconds or a date), 0 when it does not say. */
function retryAfterMs(res) {
  const value = res.headers?.get('retry-after');
  if (!value) return 0;
  const ms = Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : 0;
}

/** The status every service reports for "too many requests"; usage-reader.js decides when to ask again. */
export function rateLimited(base, res, service) {
  return { ...base, status: 'error', message: `${service} is rate limiting usage.`, limited: { retryAfterMs: retryAfterMs(res) } };
}
