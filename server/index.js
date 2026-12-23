/*
 * Claude usage dashboard: API + static file server.
 * ------------------------------------------------
 * - Reads the login of each Claude Code config folder (never sent to the browser).
 * - Asks Anthropic how much of each subscription limit is used.
 * - Keeps a small usage history so the dashboard can draw trends.
 * - Serves the built web app from ./dist (production) or runs next to Vite (dev).
 *
 * An expired login is renewed the way Claude Code does it (DASHBOARD_NO_REFRESH=1
 * turns that off). Usage comes from an UNOFFICIAL, undocumented endpoint (the
 * same one Claude Code's /usage uses), so it can break.
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { startTokenScanner, flushTokens, getTokenReport, mockTokenReport } from './tokens.js';
import { createOtherUsageStore, mergeReports } from './other-usage.js';
import { priceFor } from './pricing.js';
import { createUsageSnapshot } from './usage-snapshot.js';
import { startUsageResetWatch } from './usage-reset-watch.js';
import { createUsageReader } from './usage-reader.js';
import { fetchClaudeStatus, CLAUDE_WINDOWS } from './claude-usage.js';
import { activeSessionState } from './session-activity.js';
import { shareLocalChats } from './chat-sharing.js';
import { findDesktopProfiles, desktopLogFolder } from './desktop-profiles.js';
import { openDesktop } from './desktop-window.js';
import { openMacTerminal } from './mac-launch.js';
import { desktopLabelSyncStatus } from './desktop-label-sync.js';
import { inAccountWorker } from './account-worker.js';
import { fetchCodexStatus } from './codex.js';
import { fetchGrokStatus } from './grok.js';
import { fetchCursorStatus } from './cursor.js';
import { fetchOpenCodeStatus } from './opencode-go.js';
import { CLI_PROVIDERS, accountVariables, isCliProvider, isClaudeAccount } from './cli-providers.js';
import { createCodexSessionReader } from './codex-sessions.js';
import { HttpError, sendJson, parseJsonBody, decodeId, resolveStaticPath, streamFile, writeFileAtomic,
  parseAllowedHosts, hostAllowed, fromThisComputer, guardMutation, SECURITY_HEADERS } from './http-utils.js';
import { slug, expandHome, localAccounts, normalizeAccounts, uniqueIds, validateConfigDir, newClaudeConfigDir, sanitizeHistory, historyPoints,
  desktopProfileFor, dropSessionVariables, terminalEnv } from './account-utils.js';
import { createSessionReader } from './sessions.js';
import { listMacProcessesAsync } from './mac-windows.js';
import { routeDesktopSessions } from './session-owner.js';
import { createDesktopLimitReader } from './desktop-limit-events.js';
import { loginFileChangedSince } from './credentials.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, '..', 'dist');

const PORT = Number(process.env.PORT || 4777);
const NO_REFRESH = process.env.DASHBOARD_NO_REFRESH === '1';
const HOST = process.env.HOST || '127.0.0.1';
const MOCK = process.env.MOCK === '1';
const DATA_DIR = process.env.DATA_DIR || os.homedir();
const otherUsage = createOtherUsageStore();
const ACCOUNTS_DIR = process.env.ACCOUNTS_DIR || '';
const ALLOW_ANY_HOST = process.env.ALLOW_ANY_HOST === '1';
const ALLOWED_HOSTS = parseAllowedHosts(process.env.ALLOWED_HOSTS);
const DASHBOARD_TOKEN = process.env.DASHBOARD_TOKEN || '';

const CONFIG_FILE = path.join(DATA_DIR, '.claude-usage-dashboard.json');
const HISTORY_FILE = path.join(DATA_DIR, '.claude-usage-history.json');
const USAGE_SNAPSHOT_FILE = path.join(DATA_DIR, '.claude-usage-latest.json');
const DESKTOP_AUTO_SYNC = ['win32', 'darwin'].includes(process.platform) && !MOCK && !ACCOUNTS_DIR && process.env.DESKTOP_AUTO_SYNC !== '0';
/** What the Desktop sync last reported; see createDesktopSync().
 * @type {{ lastRun: number | null, lastError: string | null, profiles: Record<string, { open: boolean, waiting: number, working: number }> }} */
let desktopSyncStatus = { lastRun: null, lastError: null, profiles: {} };

// Desktop sync runs on a worker thread (server/desktop-sync-worker.js). This asks it to act now and waits for the answer.
/** @typedef {{ ok: boolean, result?: any, error?: string }} DesktopReply */
/** @type {DesktopReply} */
const NO_DESKTOP_SYNC = { ok: false, error: 'Desktop sync is not running. It starts again within half a minute.' };
/** @type {(type: 'sync' | 'close', data?: object) => Promise<DesktopReply>} */
let askDesktopSync = async () => NO_DESKTOP_SYNC;

/** The id of the Claude Desktop profile that goes with an account ('personal', 'work', ...), or null. */
function desktopIdOf(account) {
  const profile = isClaudeAccount(account) ? desktopProfileFor(expandHome(account.configDir), os.homedir()) : null;
  return profile && (profile.kind === 'personal' ? 'personal' : profile.name.toLowerCase());
}

function listWindowsProcesses() {
  const script = '@(Get-CimInstance Win32_Process -Filter "Name = \'Claude.exe\'" | ' +
    'Select-Object ProcessId,ParentProcessId,ExecutablePath,@{Name="CommandLine";Expression={ ' +
    'if ($_.CommandLine -match "--user-data-dir" -and $_.CommandLine -notmatch "--type=") { $_.CommandLine } else { "" } }}) | ConvertTo-Json -Compress';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 10000, windowsHide: true }, (error, stdout) => {
        let processes = [];
        try {
          if (!error && String(stdout).trim()) {
            const parsed = JSON.parse(stdout);
            processes = Array.isArray(parsed) ? parsed : [parsed];
          }
        } catch { /* keep sessions in their original folders when process lookup fails */ }
        resolve(processes);
      });
  });
}

let claudeProcesses = { at: 0, value: [], pending: null };
function claudeProcessTree() {
  if (claudeProcesses.pending) return claudeProcesses.pending;
  if (Date.now() - claudeProcesses.at < 10_000) return Promise.resolve(claudeProcesses.value);
  // The page waits for this, so on a Mac it goes on with the last list when a new one takes long.
  claudeProcesses.pending = (process.platform === 'darwin' ? listMacProcessesAsync(3000).catch(() => claudeProcesses.value) : listWindowsProcesses()).then((value) => {
    claudeProcesses = { at: Date.now(), value, pending: null };
    return value;
  });
  return claudeProcesses.pending;
}

/** Opens a terminal window that runs `command` with the folder and the login of an account. */
async function openTerminal(command, configDir, provider) {
  const variables = accountVariables(provider, configDir);
  let child;
  if (process.platform === 'darwin') child = openMacTerminal(command, variables);
  else {
    const tool = command.split(' ')[0];
    const env = terminalEnv(tool, { ...process.env, ...variables });
    if (!env) throw new Error(`the command "${tool}" was not found on this computer. Install it, then try again.`);
    child = spawn('cmd.exe', ['/k', command], { env, cwd: os.homedir(), detached: true, stdio: 'ignore', windowsHide: false });
  }
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
}

const loginStartedAt = new Map(); // accountId -> ms of last sign-in launch
const openStartedAt = new Map(); // `${accountId}:${kind}` -> ms of last "open Claude as this account"

// Accounts share chats (linked projects folder) and setup (skills, commands, agents, plugins). Additive only.
const ACCOUNT_AUTO_SYNC = !MOCK && !ACCOUNTS_DIR && process.env.ACCOUNT_AUTO_SYNC !== '0';
const ACCOUNT_SYNC_MS = 15 * 60 * 1000;
let accountSyncStatus = { enabled: ACCOUNT_AUTO_SYNC, lastRun: null, lastError: null, result: null };
let accountSyncBusy = false;
/** One at a time: two copies into the same account would get in each other's way.
 * @type {typeof inAccountWorker} */
async function accountTask(task, input) {
  if (accountSyncBusy) throw new HttpError(409, 'Account sync is already running.');
  accountSyncBusy = true;
  try { return await inAccountWorker(task, input); } finally { accountSyncBusy = false; }
}
async function runAccountSync() {
  try {
    const accounts = claudeAccounts().map((a) => ({ id: a.id, name: a.name, configDir: expandHome(a.configDir) }));
    const result = await accountTask('all', { accounts });
    const errors = result.accounts.flatMap((a) => a.errors.map((e) => `${a.name || a.id}: ${e}`));
    accountSyncStatus = { ...accountSyncStatus, lastRun: Date.now(), lastError: errors.length ? errors.join(' | ') : null, result };
    return result;
  } catch (error) {
    if (!(error instanceof HttpError)) {
      accountSyncStatus = { ...accountSyncStatus, lastRun: Date.now(), lastError: error instanceof Error ? error.message : String(error) };
    }
    throw error;
  }
}
function startAccountSync() {
  const run = async () => {
    if (claudeAccounts().length < 2) return; // nothing to share yet
    try {
      const r = await runAccountSync();
      const n = r.accounts.reduce((t, a) => t + a.setup.skills + a.setup.commands + a.setup.agents + a.setup.plugins, 0);
      if (n) console.log(`Account sync: ${n} item(s) copied`);
    } catch (error) {
      if (!(error instanceof HttpError)) console.warn('Account sync: ' + (error instanceof Error ? error.message : error));
    }
  };
  const timers = [setTimeout(run, 15_000), setInterval(run, ACCOUNT_SYNC_MS)];
  for (const t of timers) t.unref();
  return () => { for (const t of timers) { clearTimeout(t); clearInterval(t); } };
}
const HISTORY_KEEP_MS = 8 * 864e5;

/* ------------------------------------------------------------------ */
/* accounts                                                            */
/* ------------------------------------------------------------------ */

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function defaultAccounts() {
  if (ACCOUNTS_DIR && fs.existsSync(ACCOUNTS_DIR)) {
    const list = fs
      .readdirSync(ACCOUNTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => ({ id: slug(d.name), name: cap(d.name), configDir: path.join(ACCOUNTS_DIR, d.name) }));
    if (list.length) return uniqueIds(list);
  }
  return localAccounts();
}

let mockAccounts = [
  { id: 'personal', name: 'Personal', configDir: '~/.claude' },
  { id: 'work', name: 'Work', configDir: '~/.claude-work' },
  { id: 'side-project', name: 'Side project', configDir: '~/.claude-side' },
  { id: 'research', name: 'Research', configDir: '~/.claude-research' },
  { id: 'studio', name: 'Studio', configDir: '~/.claude-studio' },
];

function loadAccounts() {
  if (MOCK) return mockAccounts;
  let text;
  try { text = fs.readFileSync(CONFIG_FILE, 'utf8'); } catch (e) {
    if (e && e.code !== 'ENOENT') console.warn('Could not read ' + CONFIG_FILE + ': ' + e.message);
    return defaultAccounts(); // first run
  }
  try {
    const j = JSON.parse(text);
    if (j && Array.isArray(j.accounts)) {
      const { accounts, dropped } = normalizeAccounts(j.accounts);
      if (dropped.length) warnOnce('accounts-dropped', 'Ignoring ' + dropped.length + ' invalid or duplicate account entr' + (dropped.length === 1 ? 'y' : 'ies') + ' in ' + CONFIG_FILE);
      return accounts;
    }
  } catch { /* corrupt: keep a copy below */ }
  try { fs.copyFileSync(CONFIG_FILE, CONFIG_FILE + '.bad'); } catch { /* best effort */ }
  warnOnce('accounts-corrupt', CONFIG_FILE + ' is unreadable; using default accounts. A copy was kept as .bad.');
  return defaultAccounts();
}

const warned = new Set();
function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/** Codex and Grok accounts only report usage; chats, skills and plugins belong to Claude Code accounts. */
function claudeAccounts() { return loadAccounts().filter(isClaudeAccount); }

function saveAccounts(accounts) {
  if (MOCK) { mockAccounts = accounts; return; }
  writeFileAtomic(CONFIG_FILE, JSON.stringify({ accounts }, null, 2));
}

function displayPlanName(plan) {
  if (/^Max\s+20x$/i.test(String(plan || ''))) return 'Ultra (x20)';
  if (/^Max\s+5x$/i.test(String(plan || ''))) return 'Max (x5)';
  return plan;
}

/* ------------------------------------------------------------------ */
/* querying usage                                                      */
/* ------------------------------------------------------------------ */

/* Open Claude Code chats per account: async, cached 3 s per config folder, files older than 24 h count as dead. */
const readSessions = createSessionReader({ inContainer: Boolean(ACCOUNTS_DIR) }); // host pids are not visible in Docker
const readDesktopLimits = createDesktopLimitReader();

const readCodexSessions = createCodexSessionReader();

async function safeSessions(acc, paused = new Map()) {
  if (acc.provider === 'codex') { try { return await readCodexSessions(expandHome(acc.configDir)); } catch { return []; } }
  if (isCliProvider(acc.provider)) return [];
  try { return await readSessions(expandHome(acc.configDir), paused); } catch { return []; }
}

const FETCHERS = { codex: fetchCodexStatus, grok: fetchGrokStatus, cursor: fetchCursorStatus, opencode: fetchOpenCodeStatus };
async function fetchStatus(acc, index, previous) {
  if (MOCK) return mockStatus(acc, index);
  const account = { id: acc.id, name: acc.name, configDir: expandHome(acc.configDir) };
  const refresh = NO_REFRESH ? null : undefined; // undefined: renew an expired login
  const status = isCliProvider(acc.provider) ? await FETCHERS[acc.provider](account, { refresh })
    : await fetchClaudeStatus(account, { refresh, hadNoSeat: previous?.status === 'no_seat' });
  return { ...status, configDir: acc.configDir };
}

/* ------------------------------------------------------------------ */
/* mock data (MOCK=1): a believable, self-consistent preview           */
/* ------------------------------------------------------------------ */

const MOCK_FACTOR = [0.72, 1.3, 0.35];
const MOCK_PLANS = ['Max (x5)', 'Pro', 'Ultra (x20)'];
const H5 = 5 * 3600e3;
const D7 = 7 * 864e5;

function mockValue(idx, key, t) {
  const seed = idx * 7 + 1;
  const f = MOCK_FACTOR[idx % MOCK_FACTOR.length];
  if (key === 'five_hour') {
    const phase = (t % H5) / H5;
    const v = phase * 100 * f * (0.55 + 0.3 * Math.sin(seed + Math.floor(t / H5))) + 5 * Math.sin(t / 9e5 + seed) * phase;
    return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
  }
  const phase = (t % D7) / D7;
  const v = phase * 100 * f * 0.8 + 3 * Math.sin(t / 3e6 + seed) * phase;
  const scaled = key === 'seven_day' ? v : v * 0.55;
  return Math.max(0, Math.min(100, Math.round(scaled * 10) / 10));
}

function mockStatus(acc, idx) {
  const now = Date.now();
  const mk = (key, period) => ({
    key,
    label: CLAUDE_WINDOWS[key],
    used: mockValue(idx, key, now),
    resetsAt: new Date((Math.floor(now / period) + 1) * period).toISOString(),
  });
  return {
    id: acc.id, name: acc.name, configDir: acc.configDir, fetchedAt: now,
    plan: MOCK_PLANS[idx % MOCK_PLANS.length], status: 'ok',
    windows: [mk('five_hour', H5), mk('seven_day', D7), mk('seven_day_opus', D7)],
    raw: { mock: true },
  };
}

/* ------------------------------------------------------------------ */
/* history                                                             */
/* ------------------------------------------------------------------ */

let history = Object.create(null);
if (!MOCK) {
  try { history = sanitizeHistory(JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'))); } catch { /* none yet */ }
}
let saveTimer = null;

function writeHistoryNow() {
  try { writeFileAtomic(HISTORY_FILE, JSON.stringify(history)); } catch (e) {
    warnOnce('history-write', 'Could not save usage history (' + e.message + '). Further failures are not logged.');
  }
}

function saveHistory() {
  if (MOCK) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; writeHistoryNow(); }, 2000);
  saveTimer.unref();
}

function flushHistory() {
  if (MOCK || !saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  writeHistoryNow();
}

function recordHistory(id, windows) {
  if (MOCK) return;
  const now = Date.now();
  const acc = (history[id] ||= Object.create(null));
  for (const w of windows) {
    const arr = (acc[w.key] ||= []);
    const last = arr[arr.length - 1];
    if (!last || now - last[0] >= 4 * 60e3 || (last[1] !== w.used && now - last[0] >= 50e3)) {
      arr.push([now, w.used]);
    }
    while (arr.length && arr[0][0] < now - HISTORY_KEEP_MS) arr.shift();
  }
  saveHistory();
}

const RANGES = { '6h': 6 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 864e5 };

function downsample(points, from, to, max = 240) {
  if (points.length <= max) return points;
  const size = (to - from) / max;
  const buckets = new Map();
  for (const p of points) {
    const i = Math.min(max - 1, Math.floor((p[0] - from) / size));
    const cur = buckets.get(i);
    if (!cur || p[1] > cur[1]) buckets.set(i, p);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);
}

function getHistory(id, key, rangeKey, since = null) {
  const span = RANGES[rangeKey] || RANGES['24h'];
  const to = Date.now();
  const from = to - span;
  let points;
  if (MOCK) {
    const idx = Math.max(0, mockAccounts.findIndex((a) => a.id === id));
    const step = 10 * 60e3;
    points = [];
    for (let t = Math.ceil(from / step) * step; t <= to; t += step) points.push([t, mockValue(idx, key, t)]);
  } else {
    points = historyPoints(history, id, key).filter((p) => p[0] >= from);
  }
  if (since != null) points = points.filter((p) => p[0] > since);
  return downsample(points, from, to);
}

/* ------------------------------------------------------------------ */
/* status cache                                                        */
/* ------------------------------------------------------------------ */

const latestUsage = MOCK ? null : createUsageSnapshot(USAGE_SNAPSHOT_FILE);
const usage = createUsageReader({
  fetchStatus,
  snapshot: latestUsage,
  seed: (acc, plan) => latestUsage?.seedFromHistory(acc, history[acc.id], CLAUDE_WINDOWS, plan),
  loginChangedSince: (acc, at) => loginFileChangedSince(expandHome(acc.configDir), at),
  onReading: recordHistory,
});

/* ------------------------------------------------------------------ */
/* http                                                                */
/* ------------------------------------------------------------------ */

function hostOk(req) {
  return ALLOW_ANY_HOST || hostAllowed(req.headers.host, ALLOWED_HOSTS);
}

/* Mutating routes: Sec-Fetch-Site same-origin/none, Origin must match Host, JSON content type when a body is
   present, plus DASHBOARD_TOKEN when configured (header x-dashboard-token, Authorization: Bearer, or the cookie
   set by opening /?token=...). With ALLOW_ANY_HOST the host check is off, so a token is required.
   Returns true when blocked (response already sent). */
function blocked(req, res) {
  // In Docker every request comes from the address of the container network.
  const local = Boolean(ACCOUNTS_DIR) || fromThisComputer(req.socket, req.headers);
  const denied = guardMutation(req.headers, { token: DASHBOARD_TOKEN, allowAnyHost: ALLOW_ANY_HOST, local });
  if (!denied) return false;
  sendJson(res, denied.status, { error: denied.error });
  return true;
}

const pad2 = (n) => String(n).padStart(2, '0');
const localDayKey = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const localTimeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } };

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json',
};

function serveStatic(req, res, pathname) {
  if (!fs.existsSync(DIST)) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    return res.end('API is running. Open http://localhost:5173 (npm run dev), or run "npm run build" first to serve the app from here.');
  }
  const found = resolveStaticPath(DIST, pathname);
  if (found.status !== 200) {
    res.writeHead(found.status, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    return res.end(found.status === 400 ? 'Bad request' : found.status === 403 ? 'Forbidden' : 'Not found');
  }
  const file = found.file;
  const ext = path.extname(file).toLowerCase();
  const immutable = file.includes(path.sep + 'assets' + path.sep);
  streamFile(res, file, {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
  }, req.method);
}

const MOCK_WINDOWS = { work: { open: true, waiting: 12, working: 0 } };
/** What the dashboard shows about the Claude Desktop of an account. */
function desktopState(account) {
  const window = (MOCK ? MOCK_WINDOWS : desktopSyncStatus.profiles)[desktopIdOf(account)];
  if (!window?.open) return {};
  return { desktop: { waiting: window.waiting, working: window.working } };
}

async function handler(req, res) {
  try {
    if (!hostOk(req)) {
      warnOnce('host:' + req.headers.host, 'Rejected Host header "' + req.headers.host + '". Add it to ALLOWED_HOSTS if intended (ports are ignored, case-insensitive).');
      res.writeHead(403, SECURITY_HEADERS); return res.end('Forbidden');
    }
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, uptime: Math.round(process.uptime()), mock: MOCK });
    }

    if (req.method === 'GET' && url.pathname === '/api/usage') {
      const force = url.searchParams.get('force') === '1';
      const accounts = loadAccounts();
      const statuses = await Promise.all(accounts.map((a, i) => usage.get(a, i, force)));
      // sessions: async, cached 3 s per config folder; usage is cached longer
      let profiles = {};
      if (['win32', 'darwin'].includes(process.platform) && !MOCK) {
        try { profiles = findDesktopProfiles(); } catch { /* Desktop not installed */ }
      }
      const pausedFor = (account) => {
        const id = desktopIdOf(account);
        return profiles[id] ? readDesktopLimits(desktopLogFolder(id, profiles[id])) : new Map();
      };
      let sessionLists = MOCK ? [] : await Promise.all(accounts.map((account) => safeSessions(account, pausedFor(account))));
      if (Object.keys(profiles).length && sessionLists.some((list) => list.some((session) => session.pid))) {
        try { sessionLists = routeDesktopSessions(accounts, sessionLists, profiles, await claudeProcessTree()); }
        catch { sessionLists = routeDesktopSessions(accounts, sessionLists, {}, []); }
      }
      const resumedElsewhere = new Set(sessionLists.flatMap((list) => list.filter((session) => session.state !== 'paused').map((session) => session.id)));
      sessionLists = sessionLists.map((list) => list.filter((session) => session.state !== 'paused' || !resumedElsewhere.has(session.id)));
      sessionLists = sessionLists.map((list) => list.map(({ pid, ...session }) => session));
      const list = statuses.map((v, i) => ({ ...v, plan: /^Team$/i.test(v.plan || '') ? `Team (${v.status === 'no_seat' ? 'no seat' : accounts[i].seatTier ? cap(accounts[i].seatTier) : 'seat unknown'})` : displayPlanName(v.plan),
        seatTier: accounts[i].seatTier || null, name: accounts[i].name, configDir: accounts[i].configDir, ...(accounts[i].provider ? { provider: accounts[i].provider } : {}),
        ...desktopState(accounts[i]),
        sessions: MOCK ? [] : sessionLists[i] }));
      return sendJson(res, 200, { serverTime: Date.now(), mock: MOCK, accounts: list });
    }

    if (req.method === 'GET' && url.pathname === '/api/tokens') {
      const daysParam = url.searchParams.get('days');
      const days = daysParam === 'all' ? Infinity : Math.max(1, Math.min(3650, Number(daysParam) || 30));
      const report = MOCK ? mockTokenReport(days) : mergeReports(getTokenReport(days), otherUsage.getDays(days));
      const prices = {};
      for (const d of report.days) for (const m of d.models) {
        if (m.name in prices) continue;
        const p = priceFor(m.name);
        if (p) prices[m.name] = { input: p.i, output: p.o, cacheRead: p.i * p.read, cacheWrite: p.i * (p.w5 ?? 1.25) };
      }
      return sendJson(res, 200, { ...report, prices, today: localDayKey(), timeZone: localTimeZone() });
    }

    if (req.method === 'GET' && url.pathname === '/api/history') {
      const id = url.searchParams.get('id') || '';
      const key = url.searchParams.get('key') || 'five_hour';
      const range = url.searchParams.get('range') || '24h';
      if (!/^[a-z0-9_]{1,40}$/.test(key)) return sendJson(res, 400, { error: 'Unknown usage key.' });
      if (!Object.hasOwn(RANGES, range)) return sendJson(res, 400, { error: 'Unknown range.' });
      const sinceRaw = url.searchParams.get('since');
      let since = null;
      if (sinceRaw !== null) {
        since = /^\d{1,16}$/.test(sinceRaw) ? Number(sinceRaw) : NaN;
        if (!Number.isSafeInteger(since)) return sendJson(res, 400, { error: 'since must be an epoch in milliseconds.' });
      }
      return sendJson(res, 200, { points: getHistory(id, key, range, since) });
    }

    if (req.method === 'POST' && url.pathname === '/api/accounts') {
      if (blocked(req, res)) return;
      const body = await parseJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 40);
      const rawDir = String(body.configDir || '').trim().slice(0, 300);
      if (!name || !rawDir) return sendJson(res, 400, { error: 'Name and config folder are required.' });
      const accounts = [...loadAccounts()];
      let configDir = rawDir;
      const cli = isCliProvider(body.provider) ? CLI_PROVIDERS[body.provider] : null;
      if (!MOCK && body.create === true && (cli || !body.provider)) {
        // A second login needs its own folder. Create it, but only directly inside the user's home folder.
        let target;
        try {
          target = cli ? path.resolve(expandHome(rawDir)) : newClaudeConfigDir(rawDir);
          if (cli && (path.dirname(target) !== path.resolve(os.homedir()) || !cli.folder.test(path.basename(target)))) {
            return sendJson(res, 400, { error: `A new ${cli.label} folder must be named like ${cli.example}, directly in your home folder.` });
          }
          if (!fs.existsSync(target)) fs.mkdirSync(target);
        } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
      }
      if (!MOCK) {
        try { configDir = validateConfigDir(rawDir, accounts.map((a) => a.configDir)); } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
      }
      let id = slug(name);
      while (accounts.some((a) => a.id === id)) id = slug(name) + '-' + crypto.randomBytes(2).toString('hex');
      accounts.push({ id, name, configDir, ...(cli ? { provider: body.provider } : {}) });
      saveAccounts(accounts);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && /^\/api\/accounts\/[^/]+\/seat$/.test(url.pathname)) {
      if (blocked(req, res)) return;
      const id = decodeId(url.pathname.split('/')[3]);
      const accounts = loadAccounts();
      const account = accounts.find((candidate) => candidate.id === id && isClaudeAccount(candidate));
      if (!account) return sendJson(res, 404, { error: 'Claude account not found.' });
      const { seatTier } = await parseJsonBody(req);
      if (seatTier !== null && seatTier !== 'standard' && seatTier !== 'premium') {
        return sendJson(res, 400, { error: 'Seat must be Standard, Premium, or unknown.' });
      }
      if (seatTier === null) delete account.seatTier;
      else account.seatTier = seatTier;
      saveAccounts(accounts);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && /^\/api\/accounts\/[^/]+\/login$/.test(url.pathname)) {
      if (blocked(req, res)) return;
      if (MOCK || ACCOUNTS_DIR || !['win32', 'darwin'].includes(process.platform)) {
        return sendJson(res, 400, { error: 'Sign-in launcher requires a direct Windows or macOS installation.' });
      }
      const id = decodeId(url.pathname.split('/')[3]);
      const account = loadAccounts().find((candidate) => candidate.id === id);
      if (!account) return sendJson(res, 404, { error: 'Account not found.' });
      const configDir = expandHome(account.configDir);
      if (!fs.existsSync(configDir)) return sendJson(res, 400, { error: 'Config folder does not exist.' });
      if (Date.now() - (loginStartedAt.get(id) || 0) < 15000) {
        return sendJson(res, 409, { error: 'A sign-in window was just opened for this account.' });
      }
      loginStartedAt.set(id, Date.now());
      const cliProv = isCliProvider(account.provider) ? CLI_PROVIDERS[account.provider] : null;
      try {
        if (cliProv && !cliProv.login) { loginStartedAt.delete(id); return sendJson(res, 400, { error: `${cliProv.label} has no sign-in window. Set its API key in the dashboard server's environment instead.` }); }
        await openTerminal(cliProv ? cliProv.login : 'claude auth login', configDir, cliProv);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        loginStartedAt.delete(id);
        const message = `Could not start the ${cliProv ? cliProv.label : 'Claude'} sign-in: ${error.message}`;
        console.error(message);
        return sendJson(res, 500, { error: message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/chats/share') {
      if (MOCK || ACCOUNTS_DIR) return sendJson(res, 400, { error: 'Local chat sharing requires a direct installation.' });
      if (blocked(req, res)) return;
      const body = await parseJsonBody(req);
      const accounts = claudeAccounts();
      const source = accounts.find((account) => account.id === body.sourceId);
      const target = accounts.find((account) => account.id === body.targetId);
      if (!source || !target || source.id === target.id) return sendJson(res, 400, { error: 'Choose two different accounts.' });
      try {
        const result = shareLocalChats(expandHome(source.configDir), expandHome(target.configDir));
        return sendJson(res, 200, { ok: true, ...result });
      } catch (error) {
        return sendJson(res, 409, { error: error.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/chats/sync-desktop') {
      if (MOCK || ACCOUNTS_DIR) return sendJson(res, 400, { error: 'Desktop chat sync requires a direct installation.' });
      if (blocked(req, res)) return;
      const reply = await askDesktopSync('sync');
      return reply.ok ? sendJson(res, 200, reply.result) : sendJson(res, 409, { error: reply.error });
    }

    if (req.method === 'GET' && url.pathname === '/api/chats/sync-status') {
      return sendJson(res, 200, { enabled: DESKTOP_AUTO_SYNC, ...desktopSyncStatus, accounts: accountSyncStatus, sidebar: await desktopLabelSyncStatus() });
    }

    if (req.method === 'POST' && url.pathname === '/api/code-setup/sync') {
      if (MOCK || ACCOUNTS_DIR) return sendJson(res, 400, { error: 'Local setup sync requires a direct installation.' });
      if (blocked(req, res)) return;
      const body = await parseJsonBody(req); // optional: { sourceId, targetId }; empty body keeps Personal -> Work
      const custom = body.sourceId !== undefined || body.targetId !== undefined;
      if (custom && (typeof body.sourceId !== 'string' || typeof body.targetId !== 'string' || body.sourceId === body.targetId)) {
        return sendJson(res, 400, { error: 'Choose two different accounts.' });
      }
      const accounts = claudeAccounts();
      const personal = accounts.find((account) => account.id === (custom ? body.sourceId : 'personal'));
      const work = accounts.find((account) => account.id === (custom ? body.targetId : 'work'));
      if (!personal || !work) {
        return sendJson(res, 400, { error: custom ? 'Unknown source or target account.' : 'Personal and Work accounts are required.' });
      }
      try {
        return sendJson(res, 200, await accountTask('setup', { source: expandHome(personal.configDir), target: expandHome(work.configDir) }));
      } catch (error) {
        return sendJson(res, 409, { error: error.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/accounts/sync-all') {
      if (MOCK || ACCOUNTS_DIR) return sendJson(res, 400, { error: 'Account sync requires a direct installation.' });
      if (blocked(req, res)) return;
      try { return sendJson(res, 200, await runAccountSync()); }
      catch (error) { return sendJson(res, error instanceof HttpError ? error.status : 409, { error: error.message }); }
    }

    if (req.method === 'POST' && /^\/api\/accounts\/[^/]+\/open$/.test(url.pathname)) {
      if (MOCK || ACCOUNTS_DIR || !['win32', 'darwin'].includes(process.platform)) {
        return sendJson(res, 400, { error: 'Opening Claude requires a direct Windows or macOS installation.' });
      }
      if (blocked(req, res)) return;
      const body = await parseJsonBody(req);
      if (body.kind !== 'code' && body.kind !== 'desktop') return sendJson(res, 400, { error: 'kind must be "code" or "desktop".' });
      const id = decodeId(url.pathname.split('/')[3]);
      const account = loadAccounts().find((candidate) => candidate.id === id);
      if (!account) return sendJson(res, 404, { error: 'Account not found.' });
      const configDir = expandHome(account.configDir);
      if (!fs.existsSync(configDir)) return sendJson(res, 400, { error: 'Config folder does not exist.' });
      const key = `${id}:${body.kind}`;
      if (Date.now() - (openStartedAt.get(key) || 0) < 5000) return sendJson(res, 409, { error: 'Claude was just opened for this account.' });
      const cliProv = isCliProvider(account.provider) ? CLI_PROVIDERS[account.provider] : null;
      if (cliProv && !cliProv.command) return sendJson(res, 400, { error: `${cliProv.label} cannot be opened from here.` });
      if (cliProv && body.kind === 'desktop') return sendJson(res, 400, { error: `${cliProv.label} has no separate Desktop profile here. Use Open ${cliProv.label}.` });
      const profile = body.kind === 'desktop' ? desktopProfileFor(configDir, os.homedir()) : null;
      if (body.kind === 'desktop' && !profile) return sendJson(res, 400, { error: 'Claude Desktop profiles exist for ~/.claude and ~/.claude-<name> folders only.' });
      openStartedAt.set(key, Date.now());
      try {
        if (profile) await openDesktop(profile);
        else await openTerminal(cliProv?.command || 'claude', configDir, cliProv);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        openStartedAt.delete(key);
        const message = `Could not open ${cliProv ? cliProv.label : 'Claude'}: ${error.message}`;
        console.error(message);
        return sendJson(res, 500, { error: message });
      }
    }

    if (req.method === 'POST' && /^\/api\/accounts\/[^/]+\/restart-desktop$/.test(url.pathname)) {
      if (MOCK || ACCOUNTS_DIR) return sendJson(res, 400, { error: 'Restarting Claude Desktop requires a direct installation.' });
      if (blocked(req, res)) return;
      const id = decodeId(url.pathname.split('/')[3]);
      const account = loadAccounts().find((candidate) => candidate.id === id);
      if (!account) return sendJson(res, 404, { error: 'Account not found.' });
      const reply = await askDesktopSync('close', { profile: desktopIdOf(account) });
      if (!reply.ok) return sendJson(res, 409, { error: reply.error });
      try {
        await openDesktop(desktopProfileFor(expandHome(account.configDir), os.homedir()));
        return sendJson(res, 200, { ok: true });
      } catch (error) { return sendJson(res, 409, { error: `Could not open Claude: ${error.message}` }); }
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/accounts/')) {
      if (blocked(req, res)) return;
      const id = decodeId(url.pathname.slice('/api/accounts/'.length));
      const before = loadAccounts();
      if (!before.some((a) => a.id === id)) return sendJson(res, 404, { error: 'Account not found.' });
      saveAccounts(before.filter((a) => a.id !== id));
      usage.forget(id);
      if (Object.hasOwn(history, id)) { delete history[id]; saveHistory(); }
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (DASHBOARD_TOKEN && url.searchParams.get('token') === DASHBOARD_TOKEN) {
        res.setHeader('Set-Cookie', 'dashboard_token=' + DASHBOARD_TOKEN + '; Path=/; HttpOnly; SameSite=Strict');
      }
      return serveStatic(req, res, url.pathname);
    }
    res.writeHead(405, SECURITY_HEADERS);
    res.end('Method not allowed');
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
    console.error('Request failed:', req.method, req.url, e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error.' });
    else res.destroy();
  }
}

export function createServer() {
  return http.createServer(handler);
}

function startTokenScan() {
  // Chat logs to read. Accounts that share a folder (junction) are only read once.
  startTokenScanner({
    file: path.join(DATA_DIR, '.claude-usage-token-history.json'),
    older: path.join(DATA_DIR, '.claude-usage-tokens.json'),
    getRoots: () => {
      const seen = new Set();
      for (const a of loadAccounts()) {
        try { seen.add(fs.realpathSync(path.join(expandHome(a.configDir), 'projects'))); } catch { /* no logs yet */ }
      }
      return [...seen];
    },
  });
  // Codex and OpenCode history, read from their local files (no logins involved).
  otherUsage.load(path.join(DATA_DIR, '.claude-usage-other-tokens.json'));
  const round = () => {
    const codexHomes = new Set();
    for (const a of loadAccounts()) {
      if (a.provider !== 'codex') continue;
      try { codexHomes.add(fs.realpathSync(expandHome(a.configDir))); } catch { /* folder missing */ }
    }
    otherUsage.scanOnce({ codexHomes: [...codexHomes] }).catch(() => {}).finally(() => setTimeout(round, 60 * 1000).unref?.());
  };
  round();
}

// Desktop sync lives in server/desktop-sync-worker.js. This starts that worker and keeps the status it publishes.
const DESKTOP_SYNC_WORKER = fileURLToPath(new URL('./desktop-sync-worker.js', import.meta.url));

function startDesktopSync({ auto }) {
  let worker = null;
  let stopped = false;
  let retry = null;
  let nextId = 1;
  const waiting = new Map();
  const finishWaiting = () => { for (const done of waiting.values()) done(NO_DESKTOP_SYNC); waiting.clear(); };
  const spawnWorker = () => {
    const current = new Worker(DESKTOP_SYNC_WORKER, { workerData: { auto } });
    worker = current;
    current.unref(); // the server's own lifetime decides when to stop; the worker must not keep the process alive
    current.on('message', (msg) => {
      if (msg.type === 'status') desktopSyncStatus = msg.status;
      else if (msg.type === 'open') openDesktop({ kind: 'profile', name: msg.name }).catch((error) => console.warn(`Desktop: could not open ${msg.name}: ${error.message}`));
      else if (waiting.has(msg.id)) { const done = waiting.get(msg.id); waiting.delete(msg.id); done(msg); }
    });
    current.on('error', (error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Desktop sync worker: ${message}`);
      desktopSyncStatus = { ...desktopSyncStatus, lastError: message };
    });
    current.on('exit', () => {
      if (worker === current) worker = null;
      finishWaiting();
      if (!stopped) retry = setTimeout(spawnWorker, 30 * 1000);
    });
  };
  askDesktopSync = (type, data) => new Promise((resolve) => {
    if (!worker) return resolve(NO_DESKTOP_SYNC);
    const id = nextId++;
    waiting.set(id, resolve);
    worker.postMessage({ type, id, data });
  });
  spawnWorker();
  return () => {
    stopped = true;
    clearTimeout(retry);
    askDesktopSync = async () => NO_DESKTOP_SYNC;
    finishWaiting();
    worker?.terminate();
  };
}

/**
 * Start listening. Options default to the environment; tests pass port 0 and turn side effects off.
 * Resolves with the listening http.Server (its close() also stops the desktop sync timers).
 */
export function start({ port = PORT, host = HOST, scanner = !MOCK, desktopSync = DESKTOP_AUTO_SYNC, accountSync = ACCOUNT_AUTO_SYNC,
  openBrowser = process.env.NO_OPEN !== '1' } = {}) {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const actual = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      const url = `http://localhost:${actual}`;
      console.log(`Claude usage API listening on ${url}${MOCK ? '  (MOCK DATA)' : ''}`);
      if (ALLOW_ANY_HOST) console.log('WARNING: any host name is accepted. Only do this on a network you trust.' +
        (DASHBOARD_TOKEN ? ' Changes need DASHBOARD_TOKEN (open /?token=... once to set the cookie, or send X-Dashboard-Token / Authorization: Bearer).'
          : ' Changes (add/delete account, sync, sign-in) are blocked until DASHBOARD_TOKEN is set.'));
      if (scanner) startTokenScan();
      // The worker always runs so the manual sync buttons work; desktopSync decides whether it also syncs on a timer.
      server.once('close', startDesktopSync({ auto: desktopSync }));
      if (accountSync) {
        const stop = startAccountSync();
        server.once('close', stop);
      }
      if (!MOCK) {
        const stop = startUsageResetWatch({
          accounts: () => claudeAccounts(),
          getStatus: (acc, index) => usage.get(acc, index, true),
          logFile: path.join(DATA_DIR, 'usage-resets.jsonl'),
        });
        server.once('close', stop);
      }
      if (openBrowser && fs.existsSync(DIST)) {
        try {
          const cmd = /** @type {[string, string[]]} */ (process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
            : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]);
          spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
        } catch { /* opening the browser is optional */ }
      }
      resolve(server);
    });
  });
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
}

/** Without this, nothing in the log file of the watchdog says when it happened. */
function addTimesToLog() {
  for (const level of ['log', 'warn', 'error']) {
    const write = console[level].bind(console);
    console[level] = (...args) => write(new Date().toLocaleString('sv'), ...args);
  }
}

if (isEntryPoint()) {
  if (!process.stdout.isTTY) addTimesToLog();
  dropSessionVariables(process.env);
  start().then((server) => {
    const shutdown = () => {
      flushHistory();
      flushTokens();
      server.close();
      setTimeout(() => process.exit(0), 1500).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('uncaughtException', (e) => console.error('Uncaught exception:', e));
    process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
  }, (e) => {
    if (e && e.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Is the dashboard already running? Or set PORT=4778.`);
    } else {
      console.error(e);
    }
    process.exit(1);
  });
}
