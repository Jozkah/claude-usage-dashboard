import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDesktopLimitReader } from './desktop-limit-events.js';

test('maps Desktop limit event to CLI chat and clears it on recovery', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-limit-'));
  const log = path.join(folder, 'main.log');
  const local = 'local_7b831a0c-c247-4251-8aa3-a0a0c074e145';
  const cli = '266a5e72-9522-43d1-b68e-8609773e64d2';
  const read = createDesktopLimitReader({ now: () => new Date('2026-11-07T16:40:00').getTime() });
  try {
    fs.writeFileSync(log, `2026-11-07 16:35:12 [info] Mapping internal session ${local} to CLI session ${cli}\n` +
      `2026-11-07 16:35:13 [warn] [CCD CycleHealth] ${local} api_error (success): You've hit your 5-hour limit · resets 5:20pm (Europe/Lisbon)\n`);
    assert.equal(read(folder).get(cli), new Date('2026-11-07T17:20:00').getTime());
    fs.appendFileSync(log, `2026-11-07 17:20:05 [info] [CCD CycleHealth] healthy cycle for ${local} (6s, hadFirstResponse=true)\n`);
    assert.equal(read(folder).size, 0);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test('knows every way Desktop writes a limit, and keeps paused chats when it starts a new log', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-limit-'));
  const log = path.join(folder, 'main.log');
  const at = (text) => new Date(text).getTime();
  const id = (n) => `266a5e72-9522-43d1-b68e-8609773e64d${n}`;
  const chat = (n, message) => `2026-12-30 21:35:12 [info] Mapping internal session local_${n} to CLI session ${id(n)}\n`
    + `2026-12-30 21:35:13 [warn] [CCD CycleHealth] local_${n} api_error (success): You've hit your ${message}\n`;
  let time = at('2026-12-30T21:40:00');
  const read = createDesktopLimitReader({ now: () => time });
  try {
    fs.writeFileSync(log, chat(1, '5-hour limit · resets 11pm (Europe/Lisbon)') + chat(2, '5-hour limit · resets 1:20am (Europe/Lisbon)')
      + chat(3, 'weekly limit · resets Jan 2, 2027, 9am (Europe/Lisbon)') + chat(4, 'Fable limit · resets Dec 31, 12pm (Europe/Lisbon). Switch to another model to continue.'));
    fs.appendFileSync(log, chat(5, 'weekly limit · resets Jan 3, 9am (Europe/Lisbon)'));
    const all = [[id(1), at('2026-12-30T23:00:00')], [id(2), at('2026-12-31T01:20:00')], [id(3), at('2027-01-02T09:00:00')], [id(4), at('2026-12-31T12:00:00')], [id(5), at('2027-01-03T09:00:00')]];
    assert.deepEqual([...read(folder)], all);
    // Desktop starts a new log; the last line of the old one has not been read yet.
    fs.appendFileSync(log, '2026-12-30 21:40:30 [info] [CCD CycleHealth] healthy cycle for local_5 (6s, hadFirstResponse=true)\n');
    fs.renameSync(log, path.join(folder, 'main1.log'));
    fs.writeFileSync(log, '2026-12-30 21:41:00 [info] new\n');
    assert.deepEqual([...read(folder)], all.slice(0, 4));
    fs.appendFileSync(log, '2026-12-30 21:42:00 [info] [CCD CycleHealth] healthy cycle for local_3 (6s, hadFirstResponse=true)\n');
    time = at('2026-12-31T00:00:00');
    assert.deepEqual([...read(folder).keys()], [id(2), id(4)]);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
