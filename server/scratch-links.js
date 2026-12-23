/**
 * Claude Desktop "scratch" chats run in throwaway folders (scratch-2026-10-26-420c0a). A synced chat record keeps the
 * folder path of the profile it started in, and that path often does not exist for another profile: Windows shows an
 * MSIX app a private copy of AppData, and every profile keeps its scratch folders under its own data directory.
 * Desktop then has no folder to group those chats under, so they are missing next to the originals.
 *
 * This finds each scratch folder on disk (by its unique name) and makes a directory junction at every recorded path that
 * is missing, pointing at the real folder. When the folder no longer exists anywhere (Desktop cleans old ones up), an empty
 * folder is created at the recorded path so the chat still has a place to group under. Nothing is copied or deleted; an
 * existing path is never touched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatIndex } from './desktop-profiles.js';

const SCRATCH = /^scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]{4,}$/i;

/** Real scratch folders under one profile's data directory: <profile>/scratch-workspaces/<id>/<id>/scratch-*. */
function scratchFolders(profileDir) {
  const found = [];
  const root = path.join(profileDir, 'scratch-workspaces');
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (SCRATCH.test(e.name)) found.push(p);
      else if (depth < 3) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

/**
 * @param {Record<string, string>} profiles profile id -> Desktop data directory
 * @param {{ home?: string, index?: ReturnType<typeof createChatIndex> }} [options] links are only made inside `home`
 * @returns {{ linked: number, created: number }}
 */
export function linkScratchWorkspaces(profiles, { home = os.homedir(), index = createChatIndex() } = {}) {
  const inHome = (p) => { const rel = path.relative(home, p); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
  const recorded = new Set(Object.values(profiles).flatMap((dir) => [...index.read(dir)?.chats.values() || []]).flatMap(({ facts }) => [facts?.cwd, facts?.originCwd]));
  const missing = [...recorded].filter((p) => typeof p === 'string' && SCRATCH.test(path.basename(p)) && inHome(p) && !fs.lstatSync(p, { throwIfNoEntry: false }));
  const real = new Map(); // folder name -> real path
  if (missing.length) for (const dir of Object.values(profiles)) for (const p of scratchFolders(dir)) if (!real.has(path.basename(p))) real.set(path.basename(p), p);
  let linked = 0;
  let created = 0;
  for (const link of missing) {
    const target = real.get(path.basename(link));
    if (target && !inHome(target)) continue;
    try {
      fs.mkdirSync(path.dirname(link), { recursive: true });
      if (target) { fs.symlinkSync(target, link, 'junction'); linked++; }
      else { fs.mkdirSync(link); created++; } // the folder is gone everywhere
    } catch { /* locked or no permission: try again next round */ }
  }
  return { linked, created };
}
