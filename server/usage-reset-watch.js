import fs from 'node:fs';
import path from 'node:path';

// Reset-bound windows only: the weekly and five-hour limits.
const RESET_KEYS = /^(five_hour|seven_day)/;
const SAME_RESET_MS = 60_000; // reset times can jitter by a few seconds between answers

// Events where a limit window started over: its reset time moved, or usage fell sharply.
export function detectUsageResets(before = [], after = [], now = Date.now()) {
  const events = [];
  for (const next of after) {
    if (!RESET_KEYS.test(String(next.key))) continue;
    const prev = before.find((w) => w.key === next.key);
    if (!prev) continue;
    const prevAt = Date.parse(prev.resetsAt);
    const nextAt = Date.parse(next.resetsAt);
    const moved = Number.isFinite(prevAt) && Number.isFinite(nextAt) && Math.abs(nextAt - prevAt) > SAME_RESET_MS;
    const dropped = prev.used - next.used >= 10;
    if (!moved && !dropped) continue;
    events.push({
      at: now, key: next.key, label: next.label,
      usedBefore: prev.used, usedAfter: next.used,
      resetsAtBefore: prev.resetsAt ?? null, resetsAtAfter: next.resetsAt ?? null,
    });
  }
  return events;
}

// Polls every Claude account on an interval and appends each detected reset to a JSONL log.
export function startUsageResetWatch({ accounts, getStatus, logFile, intervalMs = 5 * 60_000, log = console }) {
  const last = new Map();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const list = accounts();
      for (let i = 0; i < list.length; i++) {
        const acc = list[i];
        try {
          const value = await getStatus(acc, i);
          if (value?.status !== 'ok' || !Array.isArray(value.windows)) continue;
          const prev = last.get(acc.id);
          if (prev) {
            for (const event of detectUsageResets(prev, value.windows)) {
              fs.mkdirSync(path.dirname(logFile), { recursive: true });
              fs.appendFileSync(logFile, JSON.stringify({ account: acc.id, name: acc.name, ...event }) + '\n');
              log.log(`Usage reset: ${acc.name} ${event.label} ${event.usedBefore}% -> ${event.usedAfter}%`);
            }
          }
          last.set(acc.id, value.windows);
        } catch (error) {
          log.warn(`Usage watch ${acc.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally { busy = false; }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  const first = setTimeout(tick, 20_000);
  first.unref?.();
  return () => { clearInterval(timer); clearTimeout(first); };
}
