import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createBackup, writeFileAtomic } from './sync-support.js';

// Missing file -> fallback. Any other failure (unreadable, invalid JSON) aborts the
// sync before anything is written, so a user's settings are never replaced by defaults.
function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { exists: false, value: fallback };
    throw new Error(`Cannot read ${file}: ${error.message}`);
  }
  try {
    const value = JSON.parse(text.replace(/^﻿/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
    return { exists: true, value };
  } catch (error) {
    throw new Error(`Cannot parse ${file}: ${error.message}. Nothing was changed.`);
  }
}

// Writes only when the parsed content changed; backs up the existing file first.
// Returns an undo function (restores the previous bytes, or removes a file that did not exist).
function writeJsonIfChanged(file, loaded, next, stateDir) {
  if (JSON.stringify(loaded.value) === JSON.stringify(next)) return null;
  const previous = loaded.exists ? fs.readFileSync(file) : null;
  if (loaded.exists) createBackup(file, 'setup', { stateDir });
  writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n');
  return () => { if (previous) writeFileAtomic(file, previous); else fs.rmSync(file, { force: true }); };
}

const DEFAULT_CLEANUP_DAYS = 30; // Claude Code's own default for cleanupPeriodDays
const unfinished = (name) => name.endsWith('.tmp') || name.includes('.sync-');

/** Removes copies an earlier sync left behind when it was stopped. Younger ones may still be in progress. */
function removeAbandonedCopies(dir, depth, now = Date.now()) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const item = path.join(dir, entry.name);
    if (/\.sync-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/.test(entry.name)) {
      try { if (now - fs.lstatSync(item).mtimeMs > 864e5) fs.rmSync(item, { recursive: true, force: true }); } catch { /* next time */ }
    } else if (depth > 1 && entry.isDirectory()) removeAbandonedCopies(item, depth - 1, now);
  }
}

function remap(location, source, target) {
  if (typeof location !== 'string') return location;
  const relative = path.relative(source, location);
  if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    return path.join(target, relative);
  }
  return location;
}

/** @param {string} source @param {string} target @param {{ stateDir?: string }} [options] */
export function syncCodeSetup(source, target, { stateDir } = {}) {
  const sourcePlugins = path.join(source, 'plugins');
  const targetPlugins = path.join(target, 'plugins');
  if (!fs.existsSync(sourcePlugins) || !fs.existsSync(targetPlugins)) throw new Error('Both Claude Code plugin folders are required.');

  // Phase 1: read and compute everything. Any unreadable/corrupt file aborts before any change.
  const installedFile = path.join(targetPlugins, 'installed_plugins.json');
  const knownFile = path.join(targetPlugins, 'known_marketplaces.json');
  const settingsFile = path.join(target, 'settings.json');
  const sourceInstalled = readJson(path.join(sourcePlugins, 'installed_plugins.json'), { plugins: {} }).value;
  const targetInstalledLoaded = readJson(installedFile, { version: 2, plugins: {} });
  const sourceKnown = readJson(path.join(sourcePlugins, 'known_marketplaces.json'), {}).value;
  const targetKnownLoaded = readJson(knownFile, {});
  const sourceSettings = readJson(path.join(source, 'settings.json'), {}).value;
  const targetSettingsLoaded = readJson(settingsFile, {});

  const targetInstalled = structuredClone(targetInstalledLoaded.value);
  targetInstalled.plugins ||= {};
  let plugins = 0;
  for (const [name, installations] of Object.entries(sourceInstalled.plugins || {})) {
    if (targetInstalled.plugins[name] || !Array.isArray(installations)) continue;
    const userInstallations = installations.filter((entry) => entry.scope === 'user').map((entry) => ({
      ...entry, installPath: remap(entry.installPath, source, target),
    }));
    if (userInstallations.length) { targetInstalled.plugins[name] = userInstallations; plugins++; }
  }

  const targetKnown = structuredClone(targetKnownLoaded.value);
  let marketplaces = 0;
  for (const [name, marketplace] of Object.entries(sourceKnown)) {
    if (name in targetKnown) continue;
    targetKnown[name] = { ...marketplace, installLocation: remap(marketplace.installLocation, source, target) };
    marketplaces++;
  }

  const targetSettings = structuredClone(targetSettingsLoaded.value);
  let settings = 0;
  for (const key of ['enabledPlugins', 'extraKnownMarketplaces']) {
    if (sourceSettings[key] === undefined && targetSettings[key] === undefined) continue;
    const merged = { ...sourceSettings[key], ...targetSettings[key] };
    settings += Object.keys(merged).length - Object.keys(targetSettings[key] || {}).length;
    targetSettings[key] = merged;
  }
  // Accounts share one chat folder, and each account's Claude Code deletes what is older than its own limit there.
  // An account that never set one takes over a longer limit, or it would delete the other accounts' chats after 30 days.
  if (targetSettings.cleanupPeriodDays === undefined && sourceSettings.cleanupPeriodDays > DEFAULT_CLEANUP_DAYS) {
    targetSettings.cleanupPeriodDays = sourceSettings.cleanupPeriodDays;
    settings++;
  }

  // Phase 2: copy files (never overwrites). Each unit is copied to a temp name and renamed, so a
  // crash never leaves a half-copied folder. Phase 3: write the JSON indexes last. Any failure
  // removes everything created and restores the previous JSON files (all-or-nothing).
  const created = [];
  const undo = [];
  let skills = 0;
  let commands = 0;
  let agents = 0;
  let instructions = 0;
  const copyUnit = (from, to) => {
    let top = path.dirname(to);
    while (!fs.existsSync(path.dirname(top)) && path.dirname(top) !== top) top = path.dirname(top);
    if (!fs.existsSync(path.dirname(to))) { created.push(top); fs.mkdirSync(path.dirname(to), { recursive: true }); }
    const temp = `${to}.sync-${crypto.randomUUID()}.tmp`;
    try {
      fs.cpSync(from, temp, { recursive: true, force: false });
      fs.renameSync(temp, to);
      created.push(to);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  };
  try {
    removeAbandonedCopies(path.join(targetPlugins, 'cache'), 3); // marketplace/plugin/version
    removeAbandonedCopies(path.join(targetPlugins, 'marketplaces'), 1);
    // Only the folders the target's own lists name. Every update leaves the outdated version behind, and Claude Code
    // deletes it after some days: copying whatever another account still has would bring all of them back for ever.
    const listed = [...Object.values(targetInstalled.plugins).flat().map((entry) => entry?.installPath),
      ...Object.values(targetKnown).map((marketplace) => marketplace?.installLocation)];
    for (const to of new Set(listed)) {
      const from = remap(to, targetPlugins, sourcePlugins);
      if (typeof to === 'string' && from !== to && !fs.existsSync(to) && fs.existsSync(from)) copyUnit(from, to);
    }
    // Skills, slash commands and subagents are plain files, so they are copied the same way: missing entries only.
    const counts = { skills: 0, commands: 0, agents: 0 };
    for (const kind of /** @type {('skills'|'commands'|'agents')[]} */ (['skills', 'commands', 'agents'])) {
      const from = path.join(source, kind);
      removeAbandonedCopies(path.join(target, kind), 1);
      if (!fs.existsSync(from)) continue;
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        if (kind === 'skills' && entry.name === 'synced') continue; // account-managed skills remain account-specific
        if (unfinished(entry.name)) continue;
        const destination = path.join(target, kind, entry.name);
        if (fs.existsSync(destination)) continue;
        copyUnit(path.join(from, entry.name), destination);
        counts[kind]++;
      }
    }
    ({ skills } = counts); commands = counts.commands; agents = counts.agents;
    // Global instructions (CLAUDE.md), rules and hooks also travel, again only where the account has none of its own.
    const claudeMd = path.join(source, 'CLAUDE.md');
    if (fs.existsSync(claudeMd) && !fs.existsSync(path.join(target, 'CLAUDE.md'))) { copyUnit(claudeMd, path.join(target, 'CLAUDE.md')); instructions++; }
    for (const kind of ['rules', 'hooks']) {
      const from = path.join(source, kind);
      removeAbandonedCopies(path.join(target, kind), 1);
      if (!fs.existsSync(from)) continue;
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        if (unfinished(entry.name) || entry.name === '__pycache__') continue;
        const destination = path.join(target, kind, entry.name);
        if (fs.existsSync(destination)) continue;
        copyUnit(path.join(from, entry.name), destination);
        instructions++;
      }
    }
    for (const [file, loaded, next] of [[installedFile, targetInstalledLoaded, targetInstalled],
      [knownFile, targetKnownLoaded, targetKnown], [settingsFile, targetSettingsLoaded, targetSettings]]) {
      const revert = writeJsonIfChanged(file, loaded, next, stateDir);
      if (revert) undo.push(revert);
    }
  } catch (error) {
    for (const revert of undo.reverse()) { try { revert(); } catch { /* keep the original error */ } }
    for (const item of created.reverse()) fs.rmSync(item, { recursive: true, force: true });
    throw error;
  }
  return { plugins, marketplaces, skills, commands, agents, instructions, settings };
}
