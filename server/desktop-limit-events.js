import fs from 'node:fs';
import path from 'node:path';

const mapping = /Mapping internal session (local_[\w-]+) to CLI session ([\da-f-]{36})/i;
// "hit your 5-hour limit · resets 9pm", "weekly limit · resets 9:30am", "Fable limit · resets Dec 27, 9am", "resets Jan 2, 2027, 9am"
const limit = /\[CCD CycleHealth\] (local_[\w-]+) api_error .*hit your .*limit.*? resets (?:([a-z]{3}) (\d{1,2}), (?:(\d{4}), )?)?(\d{1,2})(?::(\d{2}))?(am|pm)/i;
const healthy = /\[CCD CycleHealth\] healthy cycle for (local_[\w-]+)/i;

/** The time of the reset. A day is only named when it is not within the next 24 hours, a year when it is another one. */
function resetAt(line, [month, day, year, hour, minute, meridiem]) {
  const event = new Date(line.slice(0, 19));
  const reset = month ? new Date(`${month} ${day} ${year || event.getFullYear()}`) : new Date(event);
  reset.setHours(Number(hour) % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0), Number(minute || 0), 0, 0);
  if (reset < event && !year) {
    if (month) reset.setFullYear(reset.getFullYear() + 1);
    else reset.setDate(reset.getDate() + 1);
  }
  return reset.getTime();
}

/** Reads the lines of a log file that were not read yet. */
function readFrom(file, state) {
  const { size } = fs.statSync(file);
  if (size <= state.offset) return [];
  const buffer = Buffer.alloc(size - state.offset);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, buffer.length, state.offset); } finally { fs.closeSync(fd); }
  state.offset = size;
  const lines = (state.remainder + buffer.toString('utf8')).split(/\r?\n/);
  state.remainder = lines.pop() || '';
  return lines;
}

function readNew(file, state) {
  if (fs.statSync(file).size >= state.offset) return readFrom(file, state);
  // Desktop started a new log. The end of the old one, now main1.log, may not be read yet.
  let rest = [];
  try { rest = readFrom(file.replace(/\.log$/, '1.log'), state); } catch { /* removed */ }
  Object.assign(state, { offset: 0, remainder: '' });
  return [...rest, ...readFrom(file, state)];
}

/** Read Claude Desktop's own cycle-health events; no screenshots or credentials. */
export function createDesktopLimitReader({ now = Date.now } = {}) {
  const files = new Map();
  /** Claude Code session id -> when its limit resets, for the log in this folder. */
  return function read(folder) {
    const file = path.join(folder, 'main.log');
    const state = files.get(file) || { offset: 0, remainder: '', cli: new Map(), paused: new Map() };
    files.set(file, state);
    let lines = [];
    try { lines = readNew(file, state); } catch { /* no log yet, or it is being replaced right now */ }
    for (const line of lines) {
      const linked = line.match(mapping);
      if (linked) state.cli.set(linked[1], linked[2]);
      const blocked = line.match(limit);
      if (blocked) state.paused.set(blocked[1], resetAt(line, blocked.slice(2)));
      const recovered = line.match(healthy);
      if (recovered) state.paused.delete(recovered[1]);
    }
    const result = new Map();
    for (const [internal, until] of state.paused) {
      if (!(until > now())) { state.paused.delete(internal); continue; }
      const cli = state.cli.get(internal);
      if (cli) result.set(cli, until);
    }
    return result;
  };
}
