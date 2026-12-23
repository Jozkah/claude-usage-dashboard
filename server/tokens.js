/**
 * Per-day token and cost totals, read from the chat logs Claude Code keeps on this
 * computer (<config>/projects/**.jsonl). Same idea as the VS Code usage extension.
 *
 * - Incremental: remembers how far into each file it has read, so only new lines are parsed.
 * - Costs are ESTIMATES at public API prices, not what a subscription actually charges.
 * - Only covers this computer. Phone and other PCs never write logs here.
 * - Raw token counts are stored per day and per (model, project, price-affecting flags);
 *   cost is computed when a report is built, so price changes need no rescan.
 *   A new STATE_VERSION must take over the stored days, because the logs of many are deleted by now, and needs a file of
 *   its own: an older dashboard would take the new file for a missing one and replace it.
 * - Every fork of a chat is a new log with a copy of all its messages, so each message is counted by its id, once. The ids
 *   are kept next to the state, in a file that only grows (`<state>.ids`, 6 bytes each).
 * - Days are bucketed in the server's local timezone at the time of reading.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { priceFor, costOf, promptClass, promptOfClass } from './pricing.js';

const STATE_VERSION = 6;
const SAVE_MS = 10 * 60 * 1000; // the state is some MB; after a crash only these minutes are read again
const GONE_MS = 30 * 864e5; // a log that cannot be found is remembered this long: its drive or folder may come back
const ID_BYTES = 6;
const HEAD_BYTES = 64; // first and last-read bytes of a file remembered to detect a rewrite
const LOGS_KEPT_DAYS = 30; // unless told otherwise, Claude Code deletes the logs of chats that rested this long
const CHUNK_CHARS = 1 << 20; // state is serialized and written in pieces of about this size

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (ts) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
/** First day of a `days`-long window ending today, by calendar (not 24h blocks, so DST-safe). */
const cutoffKey = (days, now) => {
  if (days === Infinity) return '';
  const d = new Date(now);
  d.setDate(d.getDate() - (Math.max(1, days) - 1));
  return dayKey(d);
};

function projectName(cwd) {
  if (!cwd) return 'unknown';
  const p = String(cwd).replace(/\\/g, '/');
  const i = p.indexOf('/.claude/worktrees/');
  return (i > 0 ? p.slice(0, i) : p).split('/').filter(Boolean).pop() || 'unknown';
}

const priceMemo = new Map();
function priceOf(model) {
  if (!priceMemo.has(model)) priceMemo.set(model, priceFor(model));
  return priceMemo.get(model);
}

/** 48 bits of a hash: enough to tell millions of messages apart, and exact in a JavaScript number. Never 0. */
const idFrom = (hash) => hash.readUIntBE(0, ID_BYTES) || 1;
const fromVersion5 = (key) => idFrom(Buffer.from(key, 'base64'));
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const hashKey = (id, requestId) => idFrom(crypto.createHash('sha1').update(`${id}|${requestId || ''}`).digest());

/** A set of such numbers in one flat list, 0 marks a free place: 16 MB for a million, a third of what a Set takes. */
function createIdSet() {
  let slots = new Float64Array(1 << 16);
  let size = 0;
  const place = (list, id) => {
    let i = (id >>> 0) & (list.length - 1);
    while (list[i] !== 0 && list[i] !== id) i = (i + 1) & (list.length - 1);
    return i;
  };
  return {
    has: (id) => slots[place(slots, id)] === id,
    add(id) {
      if ((size + 1) * 4 > slots.length * 3) {
        const bigger = new Float64Array(slots.length * 2);
        for (const old of slots) if (old !== 0) bigger[place(bigger, old)] = old;
        slots = bigger;
      }
      const i = place(slots, id);
      if (slots[i] === 0) { slots[i] = id; size += 1; }
    },
  };
}

/** Claude Code logs a stopped request as a message with exactly this text. Longer texts only quote it. */
const isInterruption = (content) => (Array.isArray(content) ? content : [{ type: 'text', text: content }])
  .some((block) => block?.type === 'text' && /^\[Request interrupted by user[^\]]*\]$/.test(block.text));

/** Key of one usage bucket: [model, project, speed, tier, geo, prompt-size class]. Values are [in,out,cr,c5,c1,search,requests]. */
const variantKey = (r) => JSON.stringify([r.model, r.project, r.speed || '', r.tier || '', r.geo || '', promptClass(r.in + r.cr + r.c5 + r.c1)]);

export function createTokenStore({ chunkSize = 8 * 1024 * 1024, now = Date.now } = {}) {
  const state = { v: STATE_VERSION, files: {}, days: {} };
  const seen = createIdSet(); // messages that are part of `days`
  let newIds = []; // those of them the ids file does not hold yet
  let storedIds = 0; // how many ids in the file belong to the last saved state
  let former = null; // what version 5 counted, until all logs are read again: { days, files, seen, tz, copies: day -> how many }
  let lastCopy = null;
  let savedAt = 0;
  const progress = { scanning: false, ready: false, done: 0, total: 0, updatedAt: 0 };
  let stateFile = null;
  let dirty = false;
  let saving = null;
  let running = false;
  let buf = null;
  const parsedKeys = new Map();

  const idsFile = () => `${stateFile}.ids`;

  /** The first of these files that is not damaged. Throws when one is there but cannot be read right now. */
  function readState(files) {
    for (const file of files) {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      try { return JSON.parse(text); } catch { /* damaged */ }
      console.warn(`Token history: ${file} is damaged and was set aside.`);
      try { fs.renameSync(file, `${file}.damaged`); } catch { /* the next save replaces it */ }
    }
    return null;
  }

  /**
   * Older days cannot be read again, so when this throws, nothing is loaded and nothing gets saved; try again later.
   * @param {string} file @param {string} [older] where version 5 keeps its state; that file stays as it is
   */
  function load(file, older) {
    const j = readState([file, `${file}.bak`]) || (older && readState([older]));
    let ids = Buffer.alloc(0);
    if (j?.v === STATE_VERSION) {
      try { ids = fs.readFileSync(`${file}.ids`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    stateFile = file;
    if (j?.v !== 5 && j?.v !== STATE_VERSION) return; // first run
    const { files = {}, days = {} } = j;
    progress.ready = true;
    progress.updatedAt = j.updatedAt || 0;
    if (j.v === 5) { former = { files, days, seen: j.seen || [], tz: j.tz, copies: {} }; return; }
    Object.assign(state, { files, days });
    // More than the state counts were written just before a crash: those messages are read and counted again.
    storedIds = Math.min(j.ids || 0, Math.floor(ids.length / ID_BYTES));
    for (let i = 0; i < storedIds; i++) seen.add(ids.readUIntBE(i * ID_BYTES, ID_BYTES));
  }

  /**
   * Version 5 remembered only the last 100,000 messages, so forks of older chats counted again. Now that all logs are read
   * again, their count replaces the old one. It may only be lower by those copies, and only for days that are too young for
   * Claude Code to have deleted logs of them: nobody can tell which part of an older day was a copy.
   */
  function settle() {
    const requests = (day) => Object.values(day?.u || {}).reduce((n, c) => n + c[6], 0);
    const young = cutoffKey(LOGS_KEPT_DAYS - 1, now());
    const comparable = !former.tz || former.tz === timeZone(); // otherwise the days began at another hour
    const kept = new Set();
    for (const [day, old] of Object.entries(former.days)) {
      const missing = requests(old) - requests(state.days[day]);
      if (comparable && state.days[day] && missing <= (day > young ? former.copies[day] || 0 : 0)) continue;
      state.days[day] = old;
      kept.add(day);
    }
    // Messages that only the old totals contain must not count when their log or a fork of it appears later.
    const waiting = new Map(Object.values(state.files).flatMap(({ pending }) => pending?.key ? [[pending.key, pending.day]] : []));
    for (const id of former.seen.map(fromVersion5)) {
      if (!seen.has(id) && (!waiting.has(id) || kept.has(waiting.get(id)))) remember(id);
    }
    // A log that is out of reach right now is part of the old totals: if it comes back, reading goes on where it stopped.
    for (const [p, f] of Object.entries(former.files)) {
      if (!state.files[p]?.offset) state.files[p] = { ...f, pending: f.pending && { ...f.pending, key: f.pending.key ? fromVersion5(f.pending.key) : null } };
    }
    former = null;
    dirty = true;
  }

  /** Serialize the state in ~1 MB pieces (a consistent snapshot, no single giant JSON string), then write them async. */
  function stateChunks(idCount) {
    const chunks = [];
    let cur = [];
    let len = 0;
    const put = (str) => { cur.push(str); len += str.length; if (len >= CHUNK_CHARS) { chunks.push(cur.join('')); cur = []; len = 0; } };
    put(`{"v":${state.v},"updatedAt":${Number(progress.updatedAt) || 0},"ids":${idCount}`);
    for (const key of ['files', 'days']) {
      put(`,"${key}":{`);
      let first = true;
      for (const [k, v] of Object.entries(state[key])) {
        put(`${first ? '' : ','}${JSON.stringify(k)}:${JSON.stringify(v)}`);
        first = false;
      }
      put('}');
    }
    put('}');
    chunks.push(cur.join(''));
    return chunks;
  }

  /** First the new ids, then the state that counts them, both flushed: a power cut must not leave a file full of zeros. */
  async function writeAll(ids, chunks) {
    if (ids.length) {
      const bytes = Buffer.allocUnsafe(ids.length * ID_BYTES);
      ids.forEach((id, i) => bytes.writeUIntBE(id, i * ID_BYTES, ID_BYTES));
      const fh = await fs.promises.open(idsFile(), fs.constants.O_RDWR | fs.constants.O_CREAT);
      try { await fh.write(bytes, 0, bytes.length, storedIds * ID_BYTES); await fh.sync(); } finally { await fh.close(); }
    }
    const tmp = `${stateFile}.tmp`;
    const fh = await fs.promises.open(tmp, 'w');
    try { for (const c of chunks) await fh.write(c); await fh.sync(); } finally { await fh.close(); }
    await fs.promises.rename(stateFile, `${stateFile}.bak`).catch(() => {}); // none yet
    await fs.promises.rename(tmp, stateFile);
  }

  function save() {
    if (!stateFile || !dirty || saving || former) return saving; // until settle() the old state stays as it is
    const ids = newIds;
    const chunks = stateChunks(storedIds + ids.length); // right now: what is read from here on belongs to the next save
    newIds = [];
    dirty = false;
    savedAt = now();
    saving = writeAll(ids, chunks)
      .then(() => { storedIds += ids.length; })
      .catch((error) => { // tried again with the next save
        console.warn(`Token history: could not save (${error.message}).`);
        newIds = ids.concat(newIds);
        dirty = true;
      })
      .finally(() => { saving = null; });
    return saving;
  }

  function remember(id) {
    seen.add(id);
    newIds.push(id);
  }

  function commit(r) {
    if (r.key) {
      if (seen.has(r.key)) return;
      remember(r.key);
    }
    const day = (state.days[r.day] ||= { u: {} });
    const c = (day.u[variantKey(r)] ||= [0, 0, 0, 0, 0, 0, 0]);
    c[0] += r.in; c[1] += r.out; c[2] += r.cr; c[3] += r.c5; c[4] += r.c1; c[5] += r.search || 0; c[6] += 1;
    dirty = true;
  }

  /**
   * What a log line stands for: a request with its tokens, a failed (event 0) or canceled (event 1) one, or null.
   * `key` is its id; copies in other logs have the same one.
   */
  function parse(line) {
    if (!(line.includes('"usage"') && line.includes('"assistant"')) && !line.includes('"isApiErrorMessage":true')
      && !line.includes('[Request interrupted by user')) return null;
    let j;
    try { j = JSON.parse(line); } catch { return null; }
    const day = j && dayKey(j.timestamp);
    if (!day) return null;
    const failed = j.type === 'assistant' && j.isApiErrorMessage === true;
    if (failed || (j.type === 'user' && isInterruption(j.message?.content))) {
      return { key: j.uuid ? hashKey(j.uuid, 'event') : null, day, event: failed ? 0 : 1 };
    }
    const msg = j.message;
    const u = msg && msg.usage;
    if (j.type !== 'assistant' || !u) return null;
    const model = msg.model || j.requestedModel || 'unknown';
    if (model === '<synthetic>') return null;
    const cc = u.cache_creation || {};
    const c1 = Number(cc.ephemeral_1h_input_tokens) || 0;
    const c5 = cc.ephemeral_5m_input_tokens != null
      ? Number(cc.ephemeral_5m_input_tokens) || 0
      : Math.max(0, (Number(u.cache_creation_input_tokens) || 0) - c1);
    const rec = {
      key: msg.id ? hashKey(msg.id, j.requestId) : null,
      day,
      model,
      project: projectName(j.cwd),
      in: Number(u.input_tokens) || 0,
      out: Number(u.output_tokens) || 0,
      cr: Number(u.cache_read_input_tokens) || 0,
      c5, c1,
      speed: u.speed,
      geo: u.inference_geo,
      tier: u.service_tier,
      search: Number(u.server_tool_use?.web_search_requests) || 0,
    };
    return rec.in || rec.out || rec.cr || rec.c5 || rec.c1 || rec.search ? rec : null;
  }

  /* A message is logged once per content block, all with the same message id. Keep the
     last block's numbers (they are final) and commit when the id changes. Ids already
     committed (any file) are skipped, so resumed or copied sessions do not double count.
     Failed and canceled requests are counted per day as day.e = [failed, canceled]. */
  function ingest(line, f) {
    const r = parse(line);
    if (!r) return;
    if (r.event === undefined && f.pending && r.key && f.pending.key === r.key) { f.pending = r; return; }
    if (r.key && seen.has(r.key)) {
      if (former && r.event === undefined && r.key !== lastCopy) former.copies[r.day] = (former.copies[r.day] || 0) + 1;
      lastCopy = r.key;
      return;
    }
    if (r.event === undefined) {
      if (f.pending) commit(f.pending);
      f.pending = r;
      return;
    }
    if (r.key) remember(r.key);
    ((state.days[r.day] ||= { u: {} }).e ||= [0, 0])[r.event] += 1;
    dirty = true;
  }

  /* -------------------------------- scanning -------------------------------- */

  /* Directory listings are cached by directory mtime (it changes when entries are added or removed;
     appending to a file does not touch it). The cache is rebuilt every round from the directories
     just visited, so it stays bounded to directories that still exist. */
  let dirCache = new Map();

  function walk(dir, out, visited) {
    let mtime;
    try { mtime = fs.statSync(dir).mtimeMs; } catch { return; }
    let ent = dirCache.get(dir);
    if (!ent || ent.mtime !== mtime) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      ent = { mtime, files: [], dirs: [] };
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) ent.dirs.push(p);
        else if (e.isFile() && e.name.endsWith('.jsonl')) ent.files.push(p);
      }
    }
    visited.set(dir, ent);
    for (const p of ent.files) out.push(p);
    for (const d of ent.dirs) walk(d, out, visited);
  }

  /** File was replaced or shrunk: keep what was pending, then re-read from the start (ids de-duplicate). */
  function resetFile(f) {
    if (f.pending) commit(f.pending);
    f.pending = null; f.offset = 0; f.head = ''; f.tail = '';
    dirty = true;
  }

  /** Remember the first bytes of the file and the bytes just before `offset`. */
  async function refreshSig(fh, f) {
    const want = Math.min(HEAD_BYTES, f.offset);
    if (want <= 0) { f.head = ''; f.tail = ''; return; }
    const h = Buffer.alloc(want);
    const t = Buffer.alloc(want);
    const a = await fh.read(h, 0, want, 0);
    const b = await fh.read(t, 0, want, f.offset - want);
    f.head = h.subarray(0, a.bytesRead).toString('base64');
    f.tail = t.subarray(0, b.bytesRead).toString('base64');
  }

  /** True when the bytes already read still match the remembered head and tail. */
  async function sigMatches(fh, f) {
    for (const [saved, at] of [[f.head, () => 0], [f.tail, (n) => f.offset - n]]) {
      if (!saved) continue; // legacy state without this part: re-baselined after the read
      const want = Buffer.from(saved, 'base64');
      const got = Buffer.alloc(want.length);
      const { bytesRead } = await fh.read(got, 0, want.length, at(want.length));
      if (bytesRead !== want.length || !got.equals(want)) return false;
    }
    return true;
  }

  async function readNew(p, f, st) {
    const fh = await fs.promises.open(p, 'r');
    try {
      const size = st.size;
      if (size < f.offset) resetFile(f);
      else if (f.offset > 0 && !(await sigMatches(fh, f))) resetFile(f);
      buf ||= Buffer.allocUnsafe(chunkSize); // one reusable buffer
      let pos = f.offset;
      let carry = Buffer.alloc(0);
      while (pos < size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
        if (!bytesRead) break;
        pos += bytesRead;
        const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
        const nl = data.lastIndexOf(10);
        if (nl === -1) { carry = Buffer.from(data); continue; }
        const text = data.subarray(0, nl).toString('utf8');
        carry = Buffer.from(data.subarray(nl + 1));
        for (const line of text.split('\n')) ingest(line, f);
        f.offset = pos - carry.length; // only ever advance to a line boundary
      }
      await refreshSig(fh, f);
      f.mtime = st.mtimeMs;
      dirty = true;
    } finally {
      await fh.close();
    }
  }

  async function scanOnce(getRoots) {
    if (running) return;
    running = true;
    try {
      const files = [];
      const visited = new Map();
      for (const root of getRoots()) walk(root, files, visited);
      dirCache = visited;
      const present = new Set(files);
      for (const [p, f] of Object.entries(state.files)) { // forget logs that were deleted; their day totals stay
        if (present.has(p)) {
          if (f.gone) { delete f.gone; dirty = true; }
          continue;
        }
        if (!f.gone) { f.gone = now(); dirty = true; }
        if (now() - f.gone < GONE_MS) continue;
        if (f.pending) commit(f.pending);
        delete state.files[p];
        dirty = true;
      }
      const work = [];
      for (const p of files) {
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        const f = (state.files[p] ||= { offset: 0, pending: null });
        // unchanged size and mtime: nothing to read or verify
        if (st.size !== f.offset || (f.mtime !== undefined && st.mtimeMs !== f.mtime)) work.push([p, f, st]);
      }
      progress.scanning = work.length > 0;
      progress.done = 0;
      progress.total = work.length;
      let lastSave = Date.now();
      for (const [p, f, st] of work) {
        try { await readNew(p, f, st); } catch { /* file vanished or locked: try next round */ }
        progress.done++;
        progress.updatedAt = Date.now();
        if (Date.now() - lastSave > 20000) { save(); lastSave = Date.now(); }
        if (progress.done % 20 === 0) await new Promise((r) => setImmediate(r));
      }
      if (former) settle();
      progress.scanning = false;
      progress.ready = true;
      progress.updatedAt = Date.now();
      if (saving) await saving;
      if (now() - savedAt >= SAVE_MS) await save();
    } finally {
      running = false;
    }
  }

  /* -------------------------------- reporting -------------------------------- */

  const parseKey = (k) => {
    let v = parsedKeys.get(k);
    if (!v) { v = JSON.parse(k); parsedKeys.set(k, v); }
    return v;
  };

  function addUsage(a, k, c) {
    const [model, project, speed, tier, geo, pc] = parseKey(k);
    const price = priceOf(model);
    const cost = costOf(price, { in: c[0], out: c[1], cr: c[2], c5: c[3], c1: c[4], search: c[5], speed, tier, geo, prompt: promptOfClass(pc) });
    const tok = c[0] + c[1] + c[2] + c[3] + c[4];
    a.requests += c[6] || 0;
    a.input += c[0]; a.output += c[1]; a.cacheRead += c[2]; a.cacheWrite += c[3] + c[4];
    a.cost += cost;
    if (!price) a.unpriced += tok;
    const m = (a.models[model] ||= { t: 0, c: 0, n: 0, i: 0, o: 0, r: 0, w: 0 });
    m.t += tok; m.c += cost; m.n += c[6] || 0; m.i += c[0]; m.o += c[1]; m.r += c[2]; m.w += c[3] + c[4];
    const pr = (a.projects[project] ||= { t: 0, c: 0 });
    pr.t += tok; pr.c += cost;
  }

  const top = (map) => Object.entries(map)
    .map(([name, v]) => ({ name, tokens: v.t, cost: v.c, ...(v.n !== undefined ? { requests: v.n, input: v.i, output: v.o, cacheRead: v.r, cacheWrite: v.w } : {}) }))
    .sort((a, b) => b.tokens - a.tokens);

  function getReport(days = 30, now = Date.now()) {
    const cutoff = cutoffKey(days, now);
    const aggs = new Map();
    const agg = (day) => {
      if (!aggs.has(day)) aggs.set(day, { requests: 0, failed: 0, canceled: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unpriced: 0, models: {}, projects: {} });
      return aggs.get(day);
    };
    const shown = former || state;
    for (const [day, b] of Object.entries(shown.days)) {
      if (day < cutoff) continue;
      for (const [k, c] of Object.entries(b.u || {})) addUsage(agg(day), k, c);
      if (b.e) { const a = agg(day); a.failed += b.e[0] || 0; a.canceled += b.e[1] || 0; }
    }
    // each file's latest message is not committed yet: include it virtually, state stays untouched
    const counted = new Set();
    for (const f of Object.values(shown.files)) {
      const r = f.pending;
      if (!r || r.day < cutoff) continue;
      if (r.key) {
        if (seen.has(r.key) || counted.has(r.key)) continue;
        counted.add(r.key);
      }
      addUsage(agg(r.day), variantKey(r), [r.in, r.out, r.cr, r.c5, r.c1, r.search || 0, 1]);
    }
    const out = [...aggs.entries()]
      .sort(([a], [b]) => (a < b ? 1 : -1))
      .map(([date, a]) => ({
        date,
        requests: a.requests, failed: a.failed, canceled: a.canceled,
        input: a.input, output: a.output, cacheRead: a.cacheRead, cacheWrite: a.cacheWrite,
        total: a.input + a.output + a.cacheRead + a.cacheWrite,
        cost: a.cost,
        unpriced: a.unpriced,
        models: top(a.models),
        projects: top(a.projects),
      }));
    return { ...progress, days: out };
  }

  return { state, progress, ingest, scanOnce, load, save, getReport };
}

/* ------------------------------- default scanner ------------------------------- */

const store = createTokenStore();

/** getRoots() returns the project folders to read (called every round, so added accounts are picked up). */
export function startTokenScanner({ getRoots, file, older }) {
  let loaded = false;
  const round = async () => {
    try {
      if (!loaded) store.load(file, older);
      loaded = true;
      await store.scanOnce(getRoots);
    } catch (error) {
      if (!loaded) console.warn(`Token history: could not be read, next try in a minute (${error.message}).`);
    }
    setTimeout(round, 60 * 1000).unref?.();
  };
  round();
}

/** Saves what was read since the last save. For the end of the server; a save every ten minutes runs by itself. */
export const flushTokens = () => store.save();

export function getTokenReport(days = 30, now = Date.now()) {
  return store.getReport(days, now);
}

/* ----------------------------------- mock ----------------------------------- */

export function mockTokenReport(days = 30) {
  days = Math.min(days, 365);
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const date = dayKey(d);
    const k = 0.4 + 0.6 * Math.abs(Math.sin(i * 1.7));
    const total = Math.round(k * 2.4e9);
    out.push({
      date, requests: Math.round(k * 900), failed: i % 6 === 0 ? 3 : 0, canceled: i % 4 === 0 ? 2 : 0, input: Math.round(total * 0.0005), output: Math.round(total * 0.004),
      cacheRead: Math.round(total * 0.93), cacheWrite: Math.round(total * 0.065),
      total, cost: k * 2400, unpriced: 0,
      models: [{ name: 'claude-opus-4-6', tokens: Math.round(total * 0.8), cost: k * 2100 }, { name: 'claude-sonnet-4-5', tokens: Math.round(total * 0.2), cost: k * 300 }],
      projects: [{ name: 'web-app', tokens: Math.round(total * 0.6), cost: k * 1500 }, { name: 'scripts', tokens: Math.round(total * 0.4), cost: k * 900 }],
    });
  }
  return { scanning: false, ready: true, done: 0, total: 0, updatedAt: Date.now(), days: out };
}
