import { createInflight } from './http-utils.js';
import { visibleUsageWindows } from './plan-limits.js';
import { nextUsagePollAt } from './usage-schedule.js';
import { markExpired } from './usage-snapshot.js';

const CACHE_MS = 55_000; // the page asks every 15 s
const MIN_FORCE_MS = 10_000;
const NO_SEAT_CACHE_MS = 5 * 60_000;
const PAUSED_RECHECK_MS = 15 * 60_000; // slow poll while a window sits at 100%
const FIRST_WAIT_MS = 2 * 60_000;
const MAX_WAIT_MS = 60 * 60_000;

/**
 * Keeps the last status of every account and decides when to ask its service again: not more often than needed, not
 * before a limit that is used up resets, and not while the service refuses because of too many requests.
 *
 * @param {{
 *   fetchStatus: (account: any, index: number, previous: any) => Promise<any>,
 *   snapshot?: ReturnType<typeof import('./usage-snapshot.js').createUsageSnapshot> | null,
 *   seed?: (account: any, plan?: string | null) => void,
 *   loginChangedSince?: (account: any, at: number) => Promise<boolean>,
 *   onReading?: (id: string, windows: any[]) => void,
 *   now?: () => number,
 * }} options
 */
export function createUsageReader({ fetchStatus, snapshot = null, seed, loginChangedSince = async () => false, onReading, now = Date.now }) {
  /** @type {Map<string, { at: number, value: any }>} */
  const cache = new Map();
  /** @type {Map<string, { until: number, wait: number }>} */
  const waits = new Map();
  /** @type {Map<string, number>} */
  const asked = new Map();
  const inflight = createInflight();

  async function load(account, index, force) {
    const { id } = account;
    const hit = cache.get(id);
    seed?.(account, hit?.value.plan);
    const age = hit ? now() - hit.at : Infinity;
    const previous = hit?.value ?? snapshot?.peek(account);
    // extra_usage is not a reset-bound limit, so it never pauses polling.
    const pausable = previous?.windows ? { ...previous, windows: previous.windows.filter((w) => w.key !== 'extra_usage') } : previous;
    const nextPollAt = previous?.nextPollAt || nextUsagePollAt(pausable, now());
    const lastAsked = asked.get(id) || 0;
    // A new login file (sign-in or Claude Code renewal) means the paused account should be read now, not at its reset.
    const recheckDue = now() - lastAsked >= PAUSED_RECHECK_MS || await loginChangedSince(account, lastAsked);
    if (previous && nextPollAt > now() && !force && !recheckDue) {
      snapshot?.deferUntil(account, nextPollAt);
      const paused = { ...previous, nextPollAt, ...(previous.stale ? { staleMessage: 'Next usage check at estimated reset.' } : {}) };
      if (hit) hit.value = paused;
      return paused;
    }
    if (hit && age < (force ? MIN_FORCE_MS : hit.value.status === 'no_seat' ? NO_SEAT_CACHE_MS : CACHE_MS)) return hit.value;
    // Respect rate limits even on manual refresh.
    if (previous && now() < (waits.get(id)?.until ?? 0)) return previous;

    asked.set(id, now());
    let value;
    try { value = await fetchStatus(account, index, previous); }
    catch (error) {
      value = { id, name: account.name, configDir: account.configDir, fetchedAt: now(), status: 'error',
        message: 'Could not check usage: ' + (error instanceof Error ? error.message : error) };
    }
    const { limited, ...status } = value;
    if (limited) {
      const wait = Math.min(limited.retryAfterMs || (waits.get(id)?.wait ?? FIRST_WAIT_MS / 2) * 2, MAX_WAIT_MS);
      waits.set(id, { until: now() + wait, wait });
      status.retryAt = now() + wait;
    } else if (status.status === 'ok') waits.delete(id);
    if (status.windows) status.windows = visibleUsageWindows(status.plan, status.windows);
    if (status.status === 'ok') {
      onReading?.(id, status.windows);
      snapshot?.remember(account, status);
    }
    // Without a seat there is nothing to read, so an old reading would only mislead.
    const result = status.status === 'ok' || status.status === 'no_seat' || !snapshot ? status : snapshot.fallback(account, status);
    cache.set(id, { at: now(), value: result });
    return result;
  }

  return {
    async get(account, index = 0, force = false) {
      const value = await inflight(account.id, () => load(account, index, force));
      // Checked on every call: a window can reset while its last reading is still in use.
      return value.windows ? { ...value, windows: markExpired(visibleUsageWindows(value.plan, value.windows), now()) } : value;
    },
    forget(id) {
      cache.delete(id);
      waits.delete(id);
      asked.delete(id);
      snapshot?.forget(id);
    },
  };
}
