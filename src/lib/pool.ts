import type { Account, UsageWindow } from './types';
import { paceBand } from './pace.ts';

/** Length of the windows whose reset time is known (same rule as format.ts, kept local so tests can import this file alone). */
const windowLength = (key: string, lengthMs?: number): number | null =>
  lengthMs && lengthMs > 0 ? lengthMs : key === 'five_hour' ? 5 * 36e5 : key.startsWith('seven_day') ? 7 * 864e5 : key === 'monthly' ? 30 * 864e5 : null;

export interface Segment {
  account: Account;
  w: UsageWindow | null;
  /** Percent left in this account's window at its last reading, null when there is none for the current period. */
  left: number | null;
  /** Whether that reading is current. An older one is shown, but does not count for the pooled numbers. */
  live: boolean;
  /** Share (0..1) of the window that has passed, null when unknown. */
  elapsed: number | null;
  resetAt: number | null;
}

export interface PoolRow {
  key: string;
  label: string;
  segments: Segment[];
  /** Mean percent left over the accounts with a current reading. */
  left: number | null;
  /** Mean share of the window that has passed. */
  elapsed: number | null;
  /** Percent of the pool that comes back at the next reset: what the accounts that reset then have used. */
  refill: number | null;
  /** Milliseconds until the soonest reset. */
  resetIn: number | null;
  pace: { label: string; tone: 'good' | 'mute' | 'bad' } | null;
}

export interface PoolGroup { provider: string; rows: PoolRow[] }

const ORDER = ['five_hour', 'seven_day', 'monthly'];
const rowLabel = (key: string, w: UsageWindow) =>
  key === 'five_hour' ? 'Session' : key === 'seven_day' ? 'Weekly' : key === 'monthly' ? 'Monthly' : w.label.replace(/\s*·\s*all models$/i, '') || key;

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Groups accounts by provider and pools each limit across them: one bar per limit, one segment per account.
 * An account without a live reading for a limit still gets an (empty) segment so the row lines up.
 */
export function poolLimits(accounts: Account[], providerOf: (a: Account) => string, now: number): PoolGroup[] {
  const byProvider = new Map<string, Account[]>();
  for (const a of accounts) {
    const p = providerOf(a);
    byProvider.set(p, [...(byProvider.get(p) ?? []), a]);
  }
  const groups: PoolGroup[] = [];
  for (const [provider, list] of byProvider) {
    const keys = new Map<string, UsageWindow>();
    for (const a of list) {
      if (a.status !== 'ok') continue;
      for (const w of a.windows ?? []) if (!w.expired && !keys.has(w.key)) keys.set(w.key, w);
    }
    const rows: PoolRow[] = [...keys.entries()]
      .sort(([a], [b]) => {
        const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
      })
      .map(([key, sample]) => {
        const len = windowLength(key, sample.lengthMs);
        const segments: Segment[] = list.map((account) => {
          const w = account.status === 'ok' ? (account.windows ?? []).find((x) => x.key === key && !x.expired) ?? null : null;
          const resetAt = w?.resetsAt ? Date.parse(w.resetsAt) : null;
          const ok = resetAt != null && Number.isFinite(resetAt);
          const elapsed = w && ok && len ? Math.min(1, Math.max(0, 1 - (resetAt! - now) / len)) : null;
          // a limit that is used up stays that way until it resets, so that reading does not get old
          const live = !!w && (!account.stale || w.used >= 100);
          return { account, w, left: w ? Math.max(0, Math.min(100, 100 - w.used)) : null, live, elapsed, resetAt: ok ? resetAt : null };
        });
        const current = segments.flatMap((s) => (s.live && s.left != null ? [{ used: 100 - s.left, elapsed: s.elapsed, resetAt: s.resetAt }] : []));
        const used = mean(current.map((s) => s.used));
        // pace is judged only on accounts whose window has a reset clock, so a missing reading cannot skew it
        const timed = current.flatMap((s) => (s.elapsed == null ? [] : [{ used: s.used, elapsed: s.elapsed }]));
        const elapsed = mean(timed.map((t) => t.elapsed));
        const resets = current.flatMap((s) => (s.resetAt == null ? [] : [s.resetAt]));
        const next = resets.length ? Math.min(...resets) : null;
        const refill = next == null ? null : current.reduce((sum, s) => sum + (s.resetAt != null && s.resetAt < next + 60e3 ? s.used : 0), 0) / current.length;
        let pace: PoolRow['pace'] = null;
        if (elapsed != null && elapsed >= 0.03) pace = paceBand(mean(timed.map((t) => t.used))!, elapsed);
        return { key, label: rowLabel(key, sample), segments, left: used == null ? null : 100 - used, elapsed, refill, resetIn: next == null ? null : Math.max(0, next - now), pace };
      });
    if (rows.length) groups.push({ provider, rows });
  }
  return groups;
}

/** Up to two letters for an account's avatar chip. */
export function initials(name: string): string {
  const words = name.replace(/[()]/g, ' ').split(/[\s_-]+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}
