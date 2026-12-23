import fs from 'node:fs';
import path from 'node:path';
import { createChatIndex } from './desktop-profiles.js';
import { loadState, saveState, writeFileAtomic } from './sync-support.js';

// Chats started in the Claude Code VS Code extension only exist as CLI transcripts
// (<config>/projects/<folder>/<id>.jsonl). Claude Desktop's Code tab lists a chat only when a
// pointer file (claude-code-sessions/<account>/<device>/local_<id>.json) names it, so each
// transcript gets a small "adopted" pointer, the same shape Desktop writes for sessions it adopts
// from another surface. The folder group is assigned later by the label sync.

const EDGE = 96 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readEdges(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const read = (position, length) => { const buffer = Buffer.alloc(length); fs.readSync(fd, buffer, 0, length, position); return buffer.toString('utf8'); };
    const head = read(0, Math.min(EDGE, size));
    const tail = size > EDGE ? read(size - EDGE, EDGE) : '';
    return { head, tail };
  } finally { fs.closeSync(fd); }
}

const lines = (text) => text.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
const firstText = (record) => {
  const content = record?.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.find((part) => part?.type === 'text')?.text : '';
  return typeof text === 'string' ? text : '';
};

/** Reads the facts a Desktop pointer needs from one transcript; null when it is not a VS Code chat. */
export function describeTranscript(file) {
  const stat = fs.statSync(file);
  if (!stat.size) return null;
  const { head, tail } = readEdges(file, stat.size);
  const first = lines(head);
  const last = lines(tail);
  const entrypoint = [...first, ...last].find((record) => record.entrypoint)?.entrypoint;
  if (entrypoint !== 'claude-vscode') return null;
  const cwd = [...first, ...last].find((record) => typeof record.cwd === 'string')?.cwd;
  if (!cwd) return null;
  const aiTitle = [...last].reverse().concat([...first].reverse()).find((record) => record.type === 'ai-title' && record.aiTitle)?.aiTitle;
  const prompt = first.find((record) => record.type === 'user' && firstText(record).trim());
  const title = (aiTitle || firstText(prompt).trim().replace(/\s+/g, ' ')).slice(0, 80) || 'VS Code chat';
  const model = [...last].reverse().concat(first).find((record) => typeof record.message?.model === 'string' && !record.message.model.startsWith('<'))?.message.model || '';
  const created = Date.parse(first.find((record) => record.timestamp)?.timestamp || '') || stat.birthtimeMs || stat.mtimeMs;
  return { cwd, title, model, createdAt: created, lastActivityAt: stat.mtimeMs, permissionMode: first.find((record) => record.permissionMode)?.permissionMode || 'default' };
}

/**
 * Transcripts written by the VS Code extension under one Claude config directory.
 * @param {string} configDir
 * @param {{ minAgeMs?: number, now?: number, skip?: (id: string) => boolean, seen?: Map<string, any> }} [options]
 *   `seen` remembers what was found in each file, so only new and changed transcripts are read.
 */
export function findVscodeTranscripts(configDir, { minAgeMs = 60_000, now = Date.now(), skip = () => false, seen = new Map() } = {}) {
  const root = path.join(configDir, 'projects');
  const found = [];
  let folders;
  try { folders = fs.readdirSync(root, { withFileTypes: true }); } catch { return found; }
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(root, folder.name))) {
      const id = name.slice(0, -'.jsonl'.length).toLowerCase();
      if (!name.endsWith('.jsonl') || !ID.test(id)) continue;
      const file = path.join(root, folder.name, name);
      if (skip(id)) { seen.delete(file); continue; }
      try {
        const { size, mtimeMs } = fs.statSync(file);
        if (now - mtimeMs < minAgeMs) continue; // still being written
        let entry = seen.get(file);
        if (entry?.size !== size || entry.mtimeMs !== mtimeMs) seen.set(file, entry = { size, mtimeMs, info: describeTranscript(file) });
        if (entry.info) found.push({ cliSessionId: id, file, ...entry.info });
      } catch { /* unreadable transcript: skip */ }
    }
  }
  return found;
}

/**
 * Writes an adopted pointer for every VS Code chat that no Desktop account lists yet; the chat sync copies it to the
 * other accounts. A chat that was imported once is remembered, so deleting it in Desktop does not bring it back.
 * @param {Record<string, string>} profiles id -> Desktop profile folder
 * @param {{ configDirs: Record<string, string>, index?: ReturnType<typeof createChatIndex>, stateDir?: string, minAgeMs?: number, seen?: Map<string, any> }} options
 *   `configDirs`: id -> Claude config folder of the account. Accounts usually share one projects folder; it is read once.
 */
export function importVscodeChats(profiles, { configDirs, index = createChatIndex(), stateDir, minAgeMs, seen }) {
  const views = Object.keys(profiles).map((id) => ({ id, view: index.read(profiles[id]) }));
  const known = new Set();
  for (const { view } of views) {
    for (const { name, facts } of view?.chats.values() || []) {
      for (const id of [name.slice('local_'.length, -'.json'.length), facts?.cliSessionId, ...(facts?.priorCliSessionIds || [])]) if (id) known.add(String(id).toLowerCase());
    }
  }
  const done = loadState(stateDir, 'vscode-imported', {});
  const folders = new Set();
  let imported = 0;
  for (const { id, view } of views) {
    if (!view || !configDirs[id]) continue;
    let folder;
    try { folder = fs.realpathSync(path.join(configDirs[id], 'projects')); } catch { continue; } // no chats yet
    if (folders.has(folder)) continue;
    folders.add(folder);
    for (const item of findVscodeTranscripts(configDirs[id], { minAgeMs, seen, skip: (chat) => known.has(chat) || !!done[chat] })) {
      const pointer = {
        sessionId: `local_${item.cliSessionId}`,
        cliSessionId: item.cliSessionId,
        cwd: item.cwd,
        originCwd: item.cwd,
        createdAt: item.createdAt,
        lastActivityAt: item.lastActivityAt,
        model: item.model,
        isArchived: false,
        title: item.title,
        permissionMode: item.permissionMode,
        alwaysAllowedReasons: [],
        sessionPermissionUpdates: [],
        adoptedFromOtherSurface: true,
        adoptedFrom: 'vscode',
      };
      fs.mkdirSync(view.leaf, { recursive: true });
      writeFileAtomic(path.join(view.leaf, `${pointer.sessionId}.json`), JSON.stringify(pointer));
      done[item.cliSessionId] = Date.now();
      seen?.delete(item.file);
      imported++;
    }
  }
  if (imported) saveState(stateDir, 'vscode-imported', done);
  return { imported };
}
