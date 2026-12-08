// Desktop chat and label sync, run on its own thread so the dashboard's HTTP server keeps answering.
// The sync walks every Desktop profile with synchronous file calls. On the main thread that stalled
// /api/usage for seconds at a time. This thread is the only writer of Desktop files: the main thread
// asks it to sync on demand and reads the status it publishes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { createProfileAutoOpen } from './profile-auto-open.js';
import { importVscodeChats } from './vscode-chat-import.js';
import { linkScratchWorkspaces } from './scratch-links.js';
import { findWindowsDesktopProfiles, syncDesktopSessionRecordsMany, repairEmptyDesktopSessionRecords, repairStaleDesktopSessionRecords, alignDesktopSessionBranches, reconcileWorkSessionRecords } from './desktop-chat-sync.js';
import { syncMergedDesktopLabelsMany } from './desktop-label-sync.js';
import { parseDesktopProcessState } from './desktop-process-state.js';

const { auto, DESKTOP_SYNC_MS, LABEL_CHECK_MS } = workerData;

// Work and Work (Shared) open with the main Claude. launch-profile.ps1 is the same launcher the Start menu shortcuts use.
function launchProfileWindow(name) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'launch-profile.ps1');
  const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', script, '-Name', name], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', (error) => console.warn(`Desktop ${name} auto-open: ${error.message}`));
  child.on('exit', (code) => { if (code) console.warn(`Desktop ${name} auto-open: launcher exited with code ${code}; see data\\launcher.log`); });
  child.unref();
  console.log(`Desktop: opening ${name} with the main Claude`);
}
const autoOpenProfiles = createProfileAutoOpen({ launch: launchProfileWindow });

let desktopSyncStatus = { enabled: true, lastRun: null, lastError: null, copied: {}, deleted: 0, repaired: 0, branchesAligned: 0 };
let labelSyncStatus = { enabled: true, lastRun: null, lastError: null, waiting: false, skippedScopes: [] };
let labelSyncBusy = false;
let closedChecks = 0;
const profileClosedChecks = {};
let syncedDuringClosure = false;

const publish = () => parentPort.postMessage({ type: 'status', desktop: desktopSyncStatus, labels: labelSyncStatus });
const plain = (value) => JSON.parse(JSON.stringify(value));

function desktopProfileState(profiles = findWindowsDesktopProfiles()) {
  const script = "@(Get-CimInstance Win32_Process -Filter \"Name = 'Claude.exe'\" | " +
    "Where-Object { $_.CommandLine -notmatch '--type=' } | " +
    'Select-Object ExecutablePath,CommandLine) | ConvertTo-Json -Compress';
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 10000, windowsHide: true }, (error, stdout) => {
        if (error) return reject(error);
        try {
          const output = String(stdout).trim();
          const processes = output ? JSON.parse(output) : [];
          resolve(parseDesktopProcessState(profiles, Array.isArray(processes) ? processes : [processes]));
        } catch (e) { reject(e); }
      });
  });
}

function importVscodeIntoDesktop(profiles) {
  let total = 0;
  for (const [id, profile] of Object.entries(profiles)) {
    const configDir = path.join(os.homedir(), id === 'personal' ? '.claude' : `.claude-${id}`);
    if (!fs.existsSync(path.join(configDir, 'projects'))) continue;
    try { total += importVscodeChats(profile, { configDir }).imported; }
    catch (error) { console.warn(`VS Code chat import (${id}): ${error instanceof Error ? error.message : error}`); }
  }
  if (total) console.log(`Desktop: imported ${total} VS Code chats`);
  return total;
}

function syncNewDesktopRecords() {
  try {
    const profiles = findWindowsDesktopProfiles();
    importVscodeIntoDesktop(profiles);
    const result = syncDesktopSessionRecordsMany(profiles, { minAgeMs: 2000, inspectConflicts: false });
    const scratch = linkScratchWorkspaces(profiles);
    if (scratch.linked || scratch.created) console.log(`Desktop scratch folders: ${scratch.linked} linked, ${scratch.created} created`);
    const copied = { ...desktopSyncStatus.copied };
    for (const [id, count] of Object.entries(result.copied)) copied[id] = (copied[id] || 0) + count;
    desktopSyncStatus = { ...desktopSyncStatus, enabled: true, lastRun: Date.now(), lastError: null, copied };
    if (Object.values(result.copied).some(Boolean)) console.log(`Desktop chats: ${JSON.stringify(result.copied)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== desktopSyncStatus.lastError) console.warn(`Desktop chat sync: ${message}`);
    desktopSyncStatus = { ...desktopSyncStatus, lastError: message };
  } finally { publish(); }
}

// Same as the timer sync, but reports errors to the caller and always runs (no minimum file age).
function runManualDesktopSync() {
  try {
    const profiles = findWindowsDesktopProfiles();
    importVscodeIntoDesktop(profiles);
    const result = syncDesktopSessionRecordsMany(profiles);
    const copied = { ...desktopSyncStatus.copied };
    for (const [id, count] of Object.entries(result.copied)) copied[id] = (copied[id] || 0) + count;
    desktopSyncStatus = { ...desktopSyncStatus, lastRun: Date.now(), lastError: null,
      copied, deleted: desktopSyncStatus.deleted + (result.deleted || 0) };
    publish();
    return { ok: true, result: plain({ ...result, deleted: result.deleted || 0 }) };
  } catch (error) {
    return { ok: false, status: 409, error: error.message };
  }
}

async function syncClosedDesktopLabels() {
  if (labelSyncBusy) return;
  try {
    const profiles = findWindowsDesktopProfiles();
    const ids = Object.keys(profiles);
    if (ids.length < 2) return;
    const running = await desktopProfileState(profiles);
    autoOpenProfiles(running);
    for (const profile of ids) {
      if (running[profile]) {
        profileClosedChecks[profile] = 0;
      } else profileClosedChecks[profile] = (profileClosedChecks[profile] || 0) + 1;
    }
    for (const profile of ids) {
      if (profileClosedChecks[profile] < 2) continue;
      let repaired = 0;
      let staleRepaired = 0;
      for (const source of ids.filter((id) => id !== profile)) {
        repaired += repairEmptyDesktopSessionRecords(profiles[source], profiles[profile], { targetProfile: 'work' });
        staleRepaired += repairStaleDesktopSessionRecords(profiles[source], profiles[profile],
          { targetProfile: 'work', preferLatestTranscript: true });
      }
      const reconciled = profile !== 'personal'
        ? reconcileWorkSessionRecords(profiles.personal, profiles[profile]) : 0;
      const branchesAligned = alignDesktopSessionBranches(profiles[profile]);
      desktopSyncStatus = { ...desktopSyncStatus, repaired: desktopSyncStatus.repaired + repaired + staleRepaired,
        branchesAligned: desktopSyncStatus.branchesAligned + branchesAligned };
      if (repaired || staleRepaired || reconciled || branchesAligned) console.log(`Desktop ${profile}: repaired ${repaired} empty chats, ${staleRepaired} stale chats, reconciled ${reconciled} chats, aligned ${branchesAligned} branches`);
    }
    const open = ids.filter((id) => running[id]);
    if (open.length) {
      closedChecks = 0;
      syncedDuringClosure = false;
      const targets = ids.filter((id) => !running[id] && profileClosedChecks[id] >= 2);
      if (targets.length) {
        labelSyncBusy = true;
        const result = await syncMergedDesktopLabelsMany(profiles, { targetIds: targets, sourceId: 'personal' });
        labelSyncStatus = { enabled: true, lastRun: Date.now(), lastError: null, waiting: true, skippedScopes: result.skippedScopes || [] };
        if (result.updated) console.log(`Desktop labels: synced ${targets.join(', ')}`);
      } else labelSyncStatus = { ...labelSyncStatus, waiting: true };
      return;
    }
    if (++closedChecks < 2 || syncedDuringClosure) return;
    labelSyncBusy = true;
    const result = await syncMergedDesktopLabelsMany(profiles, { sourceId: 'personal' });
    labelSyncStatus = { enabled: true, lastRun: Date.now(), lastError: null, waiting: false, skippedScopes: result.skippedScopes || [] };
    if (!Object.values(await desktopProfileState(profiles)).some(Boolean)) syncedDuringClosure = true;
    if (result.conflicts?.length) console.warn(`Desktop labels: ${result.conflicts.length} assignment conflict(s); first profile wins`);
    if (result.titles || result.groups) console.log(`Desktop labels: ${result.titles} titles, ${result.groups} groups, ${result.assignments} assignments`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== labelSyncStatus.lastError) console.warn(`Desktop label sync: ${message}`);
    labelSyncStatus = { ...labelSyncStatus, lastError: message, waiting: false };
  } finally {
    labelSyncBusy = false;
    publish();
  }
}

// Same as the timer label sync, but only when no Desktop profile is running.
async function runManualLabelSync() {
  if (labelSyncBusy) return { ok: false, status: 409, error: 'Desktop label sync is already running.' };
  labelSyncBusy = true;
  try {
    const profiles = findWindowsDesktopProfiles();
    if (Object.values(await desktopProfileState(profiles)).some(Boolean)) {
      return { ok: false, status: 409, error: 'Fully quit every Claude Desktop instance, including tray icons, then retry.' };
    }
    const result = await syncMergedDesktopLabelsMany(profiles, { sourceId: 'personal' });
    labelSyncStatus = { ...labelSyncStatus, lastRun: Date.now(), lastError: null, skippedScopes: result.skippedScopes || [] };
    return { ok: true, result: plain({ ...result, skippedScopes: result.skippedScopes || [] }) };
  } catch (error) {
    return { ok: false, status: 409, error: error.message };
  } finally {
    labelSyncBusy = false;
    publish();
  }
}

parentPort.on('message', async (msg) => {
  let reply = null;
  if (msg.type === 'syncDesktop') reply = runManualDesktopSync();
  else if (msg.type === 'syncLabels') reply = await runManualLabelSync();
  if (reply) parentPort.postMessage({ type: 'reply', id: msg.id, ...reply });
});

publish();
// Sample profile state early: the 30 s label check alone can miss a Personal Claude opened right after the dashboard starts.
let autoOpenError = null;
async function observeProfilesForAutoOpen() {
  try {
    autoOpenProfiles(await desktopProfileState(findWindowsDesktopProfiles()));
    autoOpenError = null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== autoOpenError) console.warn(`Desktop auto-open: ${message}`);
    autoOpenError = message;
  }
}
if (auto) {
  setTimeout(observeProfilesForAutoOpen, 2000);
  setTimeout(syncNewDesktopRecords, 1000);
  setInterval(syncNewDesktopRecords, DESKTOP_SYNC_MS);
  setInterval(syncClosedDesktopLabels, LABEL_CHECK_MS);
}
