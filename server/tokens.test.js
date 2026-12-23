import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test, { mock } from 'node:test';
import { createTokenStore, mockTokenReport } from './tokens.js';

const NOON = '2026-10-12T12:00:00';
const NOW = new Date(2026, 9, 12, 18).getTime();

function line(id, o = {}) {
  return JSON.stringify({
    type: 'assistant', timestamp: o.ts || NOON, cwd: o.cwd || '/work/app', requestId: o.req || 'r',
    message: {
      id, model: o.model || 'claude-sonnet-4-5',
      usage: { input_tokens: o.in ?? 10, output_tokens: o.out ?? 5, cache_read_input_tokens: o.cr ?? 0, cache_creation_input_tokens: o.cw ?? 0, ...o.usage },
    },
  });
}

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tokens-'));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const sum = (rep) => rep.days.reduce((n, d) => n + d.total, 0);

test('blocks with one id keep the last numbers; id change commits; last message is reported', () => {
  const s = createTokenStore();
  const f = { offset: 0, pending: null };
  s.state.files.f = f;
  s.ingest(line('a', { out: 1 }), f);
  s.ingest(line('a', { out: 9 }), f);
  assert.equal(s.state.days['2026-10-12'], undefined);
  assert.equal(s.getReport(7, NOW).days[0].output, 9); // pending counted virtually
  s.ingest(line('b', { out: 2 }), f);
  assert.equal(s.state.days['2026-10-12'] !== undefined, true);
  const rep = s.getReport(7, NOW);
  assert.equal(rep.days[0].output, 11);
  assert.equal(rep.days[0].input, 20);
  assert.equal(s.state.days['2026-10-12'].u && Object.keys(s.state.days['2026-10-12'].u).length, 1);
  assert.equal(f.pending.out, 2); // report did not commit pending
});

test('same id in another file or later in the same file counts once', () => {
  const s = createTokenStore();
  const f1 = { offset: 0, pending: null };
  const f2 = { offset: 0, pending: null };
  s.ingest(line('a'), f1);
  s.ingest(line('b'), f1);
  s.ingest(line('a'), f1); // id reappears after another message
  s.ingest(line('c'), f1);
  s.ingest(line('a'), f2); // forked session copy
  s.ingest(line('b'), f2);
  s.state.files.f1 = f1; s.state.files.f2 = f2;
  assert.equal(s.getReport(7, NOW).days[0].input, 30); // a, b, c once each
});

test('cache split falls back to cache_creation_input_tokens; bad lines and zero/synthetic records are ignored', () => {
  const s = createTokenStore();
  const f = { offset: 0, pending: null };
  s.ingest(line('a', { in: 0, out: 0, cw: 100, usage: { cache_creation: { ephemeral_1h_input_tokens: 30 } } }), f);
  s.ingest('{not json "usage" "assistant"', f);
  s.ingest(line('t', { ts: 'garbage' }), f);
  s.ingest(line('z', { in: 0, out: 0 }), f);
  s.ingest(line('s', { model: '<synthetic>' }), f);
  s.ingest(line('d', { model: '<synthetic>', in: 0, out: 0 }), f);
  s.state.files.f = f;
  const rep = s.getReport(7, NOW);
  assert.equal(rep.days.length, 1);
  assert.equal(rep.days[0].cacheWrite, 100);
  assert.deepEqual(rep.days[0].models.map((m) => m.name), ['claude-sonnet-4-5']);
  // 70 x 5m (1.25) + 30 x 1h (2) at $3/M
  assert.ok(Math.abs(rep.days[0].cost - (70 * 3 * 1.25 + 30 * 3 * 2) / 1e6) < 1e-12);
});

test('cost is computed at report time: unpriced and dated base models', () => {
  const s = createTokenStore();
  const f = { offset: 0, pending: null };
  s.ingest(line('a', { model: 'claude-opus-4-20250514', in: 1e6, out: 0 }), f);
  s.ingest(line('b', { model: 'mystery-model', in: 100, out: 0 }), f);
  s.ingest(line('c', { model: 'claude-opus-4-20250514', in: 0, out: 0, cr: 1 }), f);
  s.state.files.f = f;
  const d = s.getReport(7, NOW).days[0];
  assert.equal(d.unpriced, 100);
  assert.ok(Math.abs(d.cost - 15) < 1e-3);
  assert.equal(d.models.find((m) => m.name === 'mystery-model').cost, 0);
});

test('long-context requests are priced per request, not per day total', () => {
  const s = createTokenStore();
  const f = { offset: 0, pending: null };
  s.ingest(line('a', { in: 250000, out: 0 }), f); // long: $6/M
  s.ingest(line('b', { in: 100000, out: 0 }), f); // normal: $3/M
  s.state.files.f = f;
  assert.ok(Math.abs(s.getReport(7, NOW).days[0].cost - (1.5 + 0.3)) < 1e-9);
});

test('scan: partial last line waits for newline, multi-byte chars survive tiny chunks', async () => {
  const t = tmp();
  try {
    const file = path.join(t.dir, 'a.jsonl');
    const s = createTokenStore({ chunkSize: 16 });
    const l1 = line('a', { cwd: '/work/pröjekt-日本' });
    const l2 = line('b');
    fs.writeFileSync(file, l1 + '\n' + l2.slice(0, 20));
    await s.scanOnce(() => [t.dir]);
    assert.equal(s.state.files[file].offset, Buffer.byteLength(l1 + '\n'));
    fs.appendFileSync(file, l2.slice(20) + '\n');
    await s.scanOnce(() => [t.dir]);
    const rep = s.getReport(7, NOW);
    assert.equal(rep.days[0].input, 20);
    assert.equal(rep.days[0].projects.some((p) => p.name === 'pröjekt-日本'), true);
    assert.equal(rep.ready, true);
  } finally { t.done(); }
});

test('shrunk or rewritten file is re-read without double counting', async () => {
  const t = tmp();
  try {
    const file = path.join(t.dir, 'a.jsonl');
    const s = createTokenStore();
    fs.writeFileSync(file, [line('a'), line('b'), line('c')].join('\n') + '\n');
    await s.scanOnce(() => [t.dir]);
    assert.equal(s.getReport(7, NOW).days[0].input, 30);
    // shrink: only d is new; a..c already counted
    fs.writeFileSync(file, line('d') + '\n');
    await s.scanOnce(() => [t.dir]);
    assert.equal(s.getReport(7, NOW).days[0].input, 40);
    // larger rewrite with different head
    fs.writeFileSync(file, [line('e', { cwd: '/other/zzzzzzzzzzzzzzzzzzzzzzzz' }), line('f'), line('g'), line('h')].join('\n') + '\n');
    await s.scanOnce(() => [t.dir]);
    assert.equal(s.getReport(7, NOW).days[0].input, 80);
  } finally { t.done(); }
});

test('logs that are gone for a month are forgotten but their totals stay; state persists and version mismatch rescans', async () => {
  const t = tmp();
  try {
    const keep = path.join(t.dir, 'keep.jsonl');
    const gone = path.join(t.dir, 'gone.jsonl');
    const stateFile = path.join(t.dir, 'state.json');
    fs.writeFileSync(keep, line('a') + '\n');
    fs.writeFileSync(gone, line('b') + '\n');
    let time = NOW;
    const s = createTokenStore({ now: () => time });
    s.load(stateFile);
    await s.scanOnce(() => [t.dir]);
    fs.rmSync(gone);
    await s.scanOnce(() => [t.dir]);
    assert.deepEqual(Object.keys(s.state.files), [gone, keep]); // maybe only out of reach: a drive that is not plugged in
    time += 31 * 864e5;
    await s.scanOnce(() => [t.dir]);
    assert.deepEqual(Object.keys(s.state.files), [keep]);
    assert.equal(s.getReport(7, NOW).days[0].input, 20);

    const reload = createTokenStore();
    reload.load(stateFile);
    assert.equal(reload.getReport(7, NOW).days[0].input, 20);
    await reload.scanOnce(() => [t.dir]);
    assert.equal(reload.getReport(7, NOW).days[0].input, 20); // nothing re-counted

    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fs.writeFileSync(stateFile, JSON.stringify({ ...saved, v: 3 }));
    const old = createTokenStore();
    old.load(stateFile);
    assert.equal(sum(old.getReport(7, NOW)), 0);
    assert.equal(old.progress.ready, false);
  } finally { t.done(); }
});

test('report window uses calendar days across a DST change', () => {
  const s = createTokenStore();
  const f = { offset: 0, pending: null };
  s.ingest(line('a', { ts: '2026-03-01T12:00:00' }), f);
  s.ingest(line('b', { ts: '2026-03-15T12:00:00' }), f);
  s.ingest(line('c', { ts: '2026-03-16T12:00:00' }), f);
  s.state.files.f = f;
  // 00:30 local on 2026-03-16, 14-day window = Mar 3..16 whatever the DST offset
  const now = new Date(2026, 2, 16, 0, 30).getTime();
  assert.deepEqual(s.getReport(14, now).days.map((d) => d.date), ['2026-03-16', '2026-03-15']);
  assert.equal(s.getReport(1, now).days.length, 1);
});

test('mock report returns the requested number of consecutive days', () => {
  const rep = mockTokenReport(5);
  assert.equal(rep.days.length, 5);
  assert.equal(new Set(rep.days.map((d) => d.date)).size, 5);
});

test('same-size rewrite with identical head is detected by the tail fingerprint', async () => {
  const t = tmp();
  try {
    const file = path.join(t.dir, 'a.jsonl');
    const s = createTokenStore();
    fs.writeFileSync(file, [line('a'), line('b'), line('c')].join('\n') + '\n');
    await s.scanOnce(() => [t.dir]);
    assert.equal(s.getReport(7, NOW).days[0].input, 30);
    const size = fs.statSync(file).size;
    // same byte length, same first line, last line differs only in cache_read (inside the tail window)
    fs.writeFileSync(file, [line('a'), line('b'), line('d', { cr: 5 })].join('\n') + '\n');
    assert.equal(fs.statSync(file).size, size);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    await s.scanOnce(() => [t.dir]);
    assert.equal(s.getReport(7, NOW).days[0].input, 40); // a,b,c once each, d added, nothing doubled
  } finally { t.done(); }
});

test('unchanged size and mtime are not re-read; directory listing is cached by dir mtime', async () => {
  const t = tmp();
  try {
    const file = path.join(t.dir, 'a.jsonl');
    const s = createTokenStore();
    fs.writeFileSync(file, line('a') + '\n');
    await s.scanOnce(() => [t.dir]);
    const f = s.state.files[file];
    f.head = 'AAAA'; // would force a reset if the signature were checked
    await s.scanOnce(() => [t.dir]);
    assert.equal(f.offset > 0, true);
    assert.equal(s.getReport(7, NOW).days[0].input, 10);
    // a new file in the same directory changes the dir mtime and is picked up
    const later = new Date(Date.now() + 5000);
    fs.writeFileSync(path.join(t.dir, 'b.jsonl'), line('b') + '\n');
    fs.utimesSync(t.dir, later, later);
    await s.scanOnce(() => [t.dir]);
    assert.equal(s.getReport(7, NOW).days[0].input, 20);
  } finally { t.done(); }
});

test('large state is written in chunks and reloads identically', async () => {
  const t = tmp();
  try {
    const stateFile = path.join(t.dir, 'state.json');
    const s = createTokenStore();
    s.load(stateFile);
    for (let i = 0; i < 40000; i++) s.state.files[`/logs/${i}-${'x'.repeat(40)}.jsonl`] = { offset: i, pending: null, head: 'abc', tail: 'def' };
    s.state.days['2026-10-12'] = { u: { '["claude-sonnet-4-5","app","","","",0]': [10, 5, 0, 0, 0, 0] } };
    await s.scanOnce(() => [t.dir]); // empty root: files kept (nothing walked), state saved
    const text = fs.readFileSync(stateFile, 'utf8');
    assert.ok(text.length > 2 * (1 << 20));
    const j = JSON.parse(text);
    assert.equal(Object.keys(j.files).length, 40000);
    const r = createTokenStore();
    r.load(stateFile);
    assert.equal(r.getReport(7, NOW).days[0].input, 10);
  } finally { t.done(); }
});

test('counts requests, failed (API error) and canceled (user interrupt) per day; repeated uuids count once; "all" keeps every day', () => {
  const s = createTokenStore();
  const f = { offset: 0, pending: null };
  s.state.files.f = f;
  const err = JSON.stringify({ type: 'assistant', uuid: 'e1', isApiErrorMessage: true, timestamp: NOON, message: { id: 'x', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } });
  const stop = JSON.stringify({ type: 'user', uuid: 'u1', timestamp: NOON, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  s.ingest(line('a'), f);
  s.ingest(line('b'), f);
  s.ingest(err, f); s.ingest(err, f);
  s.ingest(stop, f); s.ingest(stop, f);
  s.ingest(line('old', { ts: '2025-01-05T12:00:00' }), f);
  const day = s.getReport(7, NOW).days[0];
  assert.deepEqual([day.requests, day.failed, day.canceled], [2, 1, 1]);
  assert.equal(s.getReport(Infinity, NOW).days.length, 2);
  assert.equal(s.getReport(7, NOW).days.length, 1);
});

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A folder with a state file and a store that loads it. `write` creates logs, `total` is the input of every day together. */
function saved() {
  const t = tmp();
  const logs = path.join(t.dir, 'logs');
  fs.mkdirSync(logs);
  const stateFile = path.join(t.dir, 'state.json');
  const older = path.join(t.dir, 'version5.json');
  return {
    ...t, logs, stateFile, older,
    write: (name, ...lines) => fs.writeFileSync(path.join(logs, name), lines.join('\n') + '\n'),
    open(options) { const s = createTokenStore(options); s.load(stateFile, older); return { s, scan: () => s.scanOnce(() => [logs]), total: () => s.getReport(Infinity, NOW).days.reduce((n, d) => n + d.input, 0) }; },
  };
}

test('a copied chat never counts twice, however much was counted since', () => {
  const s = createTokenStore();
  const original = { offset: 0, pending: null };
  const copy = { offset: 0, pending: null };
  s.state.files.original = original; s.state.files.copy = copy;
  for (let i = 0; i < 100_100; i++) s.ingest(line(`m${i}`), original);
  s.ingest(line('m0'), copy);
  s.ingest(line('m1'), copy);
  assert.equal(s.getReport(7, NOW).days[0].requests, 100_100);
});

test('what was counted is still known after a restart, also when the last save was cut off', async () => {
  const t = saved();
  try {
    t.write('a.jsonl', line('a'), line('b'), line('c'));
    const first = t.open();
    await first.scan();
    const state = fs.readFileSync(t.stateFile);
    fs.appendFileSync(path.join(t.logs, 'a.jsonl'), line('d') + '\n' + line('e') + '\n');
    await first.scan();
    await first.s.save();
    assert.equal(first.total(), 50);
    fs.writeFileSync(t.stateFile, state); // the ids of the second save arrived, its state did not
    const again = t.open();
    assert.equal(again.total(), 30);
    t.write('copy.jsonl', line('a'), line('b'), line('c'), line('f'));
    await again.scan();
    assert.equal(again.total(), 60); // d and e are read again and count
  } finally { t.done(); }
});

test('the state of version 5 is counted again: copies go, days whose logs are deleted stay', async () => {
  const t = saved();
  try {
    const on = (id, day) => line(id, { ts: `2026-11-${day}T12:00:00` });
    t.write('a.jsonl', on('a', '03'), on('b', '03'), on('c', '03'), on('d', '04'));
    t.write('fork.jsonl', on('a', '03'), on('b', '03'), on('c', '03'), on('e', '04'));
    t.write('new.jsonl', on('f', '05'));
    // What version 5 made of it: the copies counted (03), one of three logs of a day (04) and all logs of another (02) deleted since.
    const key = JSON.stringify(['claude-opus-5-5', 'unknown', '', '', '', 0]);
    const requests = (n) => ({ u: { [key]: [10 * n, 5 * n, 0, 0, 0, 0, n] }, e: [0, n] });
    const pending = (day) => ({ key: 'AAAAAAAAAAAAAAAA', day, model: 'claude-opus-5-5', project: 'unknown', in: 10, out: 5, cr: 0, c5: 0, c1: 0, search: 0 });
    const gone = path.join(t.logs, 'gone.jsonl');
    const former = JSON.stringify({ v: 5, tz: ZONE, updatedAt: 1, seen: ['BBBBBBBBBBBBBBBB'],
      files: { [gone]: { offset: 99, pending: pending('2026-11-02') } },
      days: { '2026-11-02': requests(7), '2026-11-03': requests(6), '2026-11-04': requests(9) } });
    fs.writeFileSync(t.older, former);
    const now = () => new Date(2026, 10, 6, 12).getTime();
    const byDay = (store) => store.s.getReport(Infinity, NOW).days.map((d) => [d.date.slice(-2), d.requests, d.canceled]).reverse();
    const first = t.open({ now });
    assert.deepEqual(byDay(first), [['02', 8, 7], ['03', 6, 6], ['04', 9, 9]]); // until the logs are read
    await first.scan();
    const right = [['02', 8, 7], ['03', 3, 0], ['04', 11, 9], ['05', 1, 0]]; // 04: d and e are the last lines of their logs and come on top
    assert.deepEqual(byDay(first), right);
    fs.writeFileSync(gone, 'x'.repeat(98) + '\n'); // it was only out of reach
    await first.scan();
    assert.deepEqual(byDay(first), right);
    await first.s.save();
    assert.deepEqual(byDay(t.open()), right);
    const state = JSON.parse(fs.readFileSync(t.stateFile, 'utf8'));
    assert.deepEqual([state.v, state.former], [6, undefined]);
    assert.equal(fs.readFileSync(t.older, 'utf8'), former, 'an older dashboard can still use its own file');
  } finally { t.done(); }
});

test('a damaged state file falls back to the one saved before it, and is kept', async () => {
  const t = saved();
  try {
    t.write('a.jsonl', line('a'));
    const s = t.open();
    await s.scan();
    fs.appendFileSync(path.join(t.logs, 'a.jsonl'), line('b') + '\n');
    await s.scan();
    await s.s.save();
    fs.rmSync(path.join(t.logs, 'a.jsonl')); // what is lost now cannot be read again
    fs.writeFileSync(t.stateFile, Buffer.alloc(500)); // a power cut leaves zeros
    const again = t.open();
    assert.equal(again.total(), 10);
    assert.equal(fs.readFileSync(`${t.stateFile}.damaged`).length, 500);
  } finally { t.done(); }
});

test('a different time zone keeps the days that were counted', async () => {
  const t = saved();
  try {
    t.write('a.jsonl', line('a'));
    const s = t.open();
    await s.scan();
    fs.rmSync(path.join(t.logs, 'a.jsonl'));
    fs.writeFileSync(t.stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(t.stateFile, 'utf8')), tz: 'Antarctica/Troll' }));
    assert.equal(t.open().total(), 10);
  } finally { t.done(); }
});

test('an idle round writes nothing, a busy one at most every ten minutes', async () => {
  const t = saved();
  try {
    t.write('a.jsonl', line('a'));
    let time = NOW;
    const { scan, total } = t.open({ now: () => time });
    await scan();
    const first = fs.readFileSync(t.stateFile, 'utf8');
    time += 20 * 60e3;
    await scan();
    assert.equal(fs.readFileSync(t.stateFile, 'utf8'), first);
    fs.appendFileSync(path.join(t.logs, 'a.jsonl'), line('b') + '\n');
    await scan(); // the last save is 20 minutes old
    const second = fs.readFileSync(t.stateFile, 'utf8');
    assert.notEqual(second, first);
    fs.appendFileSync(path.join(t.logs, 'a.jsonl'), line('c') + '\n');
    time += 60e3;
    await scan();
    assert.equal(fs.readFileSync(t.stateFile, 'utf8'), second);
    assert.equal(total(), 30);
  } finally { t.done(); }
});

test('only the marker itself is a canceled request, not a text that quotes it', () => {
  const s = createTokenStore();
  const f = { offset: 0, pending: null };
  s.state.files.f = f;
  const user = (uuid, content) => JSON.stringify({ type: 'user', uuid, timestamp: NOON, message: { role: 'user', content } });
  const answer = JSON.parse(line('a'));
  answer.message.content = [{ type: 'text', text: 'The log says [Request interrupted by user] here.' }];
  s.ingest(JSON.stringify(answer), f);
  s.ingest(user('u1', 'Why does it say [Request interrupted by user]?'), f);
  s.ingest(user('u2', [{ type: 'tool_result', content: 'grep: [Request interrupted by user]' }]), f);
  s.ingest(user('u3', '[Request interrupted by user]'), f);
  s.ingest(user('u4', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]), f);
  const day = s.getReport(7, NOW).days[0];
  assert.deepEqual([day.requests, day.canceled], [1, 2]);
});

/** What version 5 saved: `days` maps a day to its number of requests, `seen` lists the messages it remembered. */
const version5 = (days, seen = [], extra = {}) => JSON.stringify({ v: 5, tz: ZONE, updatedAt: 1, files: {},
  seen: seen.map((id) => crypto.createHash('sha1').update(`${id}|r`).digest('base64').slice(0, 16)),
  days: Object.fromEntries(Object.entries(days).map(([day, n]) => [day, { u: { [JSON.stringify(['claude-opus-5-5', 'unknown', '', '', '', 0])]: [10 * n, 5 * n, 0, 0, 0, 0, n] } }])), ...extra });
const ids = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

test('copies of chats do not hide that other logs of the same day were deleted', async () => {
  const t = saved();
  try {
    const now = () => new Date(2026, 11, 20, 12).getTime();
    const blocks = (day) => ids('m', 100).flatMap((id) => [1, 2, 3].map(() => line(id + day, { ts: `2026-${day}T12:00:00` })));
    // 250 requests a day, 100 of them in a chat that was forked, 150 in a log that is deleted by now. Only a day that is too
    // young for that can have counted the copies.
    for (const day of ['10-20', '12-19']) for (const name of ['chat', 'fork']) t.write(`${name}-${day}.jsonl`, ...blocks(day), line(`end-${name}-${day}`, { ts: '2026-12-20T09:00:00' }));
    fs.writeFileSync(t.older, version5({ '2026-10-20': 250, '2026-12-18': 5, '2026-12-19': 200 }));
    const { s, scan } = t.open({ now });
    await scan();
    const requests = Object.fromEntries(s.getReport(Infinity, now()).days.map((d) => [d.date.slice(5), d.requests]));
    assert.deepEqual(requests, { '12-20': 4, '12-19': 100, '12-18': 5, '10-20': 250 });
  } finally { t.done(); }
});

test('what version 5 counted does not count again when its log appears later', async () => {
  const t = saved();
  try {
    const now = () => NOW;
    t.write('here.jsonl', line('a'), line('b'), line('c'));
    fs.writeFileSync(t.older, version5({ '2026-10-12': 3, '2026-10-01': 4 }, ['a', 'b', 'c', ...ids('x', 4)]));
    const first = t.open({ now });
    await first.scan();
    assert.equal(first.total(), 70);
    t.write('later.jsonl', ...ids('x', 4).map((id) => line(id, { ts: '2026-10-01T12:00:00' })), line('a'), line('new'));
    await first.scan();
    assert.equal(first.total(), 80);
    await first.s.save();
    assert.equal(t.open({ now }).total(), 80);
  } finally { t.done(); }
});

test('days that version 5 counted in another time zone stay as they are', async () => {
  const t = saved();
  try {
    t.write('a.jsonl', line('a'), line('b', { ts: '2026-10-11T12:00:00' }), line('c', { ts: '2026-10-11T12:00:00' }), line('d'));
    fs.writeFileSync(t.older, version5({ '2026-10-11': 3 }, ['a', 'b', 'c'], { tz: ZONE === 'Asia/Tokyo' ? 'UTC' : 'Asia/Tokyo' }));
    const { scan, total } = t.open({ now: () => NOW });
    await scan();
    assert.equal(total(), 30 + 10 + 10);
  } finally { t.done(); }
});

test('a history that cannot be read right now is not taken for a missing one', async () => {
  const t = saved();
  try {
    t.write('a.jsonl', line('a'));
    const first = t.open();
    await first.scan();
    const state = fs.readFileSync(t.stateFile);
    for (const file of [t.stateFile, `${t.stateFile}.ids`]) {
      const read = fs.readFileSync;
      mock.method(fs, 'readFileSync', (name, ...rest) => { if (name === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' }); return read(name, ...rest); });
      const s = createTokenStore();
      assert.throws(() => s.load(t.stateFile, t.older), /locked/);
      mock.restoreAll();
      s.state.days['2026-10-12'] = { u: {} };
      await s.save();
      assert.deepEqual(fs.readFileSync(t.stateFile), state);
      s.load(t.stateFile, t.older);
      assert.equal(sum(s.getReport(7, NOW)), 15);
    }
  } finally { mock.restoreAll(); t.done(); }
});
