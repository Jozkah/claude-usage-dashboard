import fs from 'node:fs';
import path from 'node:path';
import { createBackup, loadState, moveToTrash, saveState, writeFileAtomic } from './sync-support.js';
import { createChatIndex } from './desktop-profiles.js';

/*
 * Keeps the chats of all Claude Desktop accounts the same.
 *
 * Desktop reads its chat records once, while it starts. After that it works from memory: it writes the whole record of a
 * chat when something about it changes, and never looks at the file again. Two things follow from that:
 *  - All records are kept up to date all the time, for open windows too. A window shows the result after its next start,
 *    however quickly it is restarted.
 *  - An open window can write an old state back, just by showing the chat. What such a window still remembers is noted
 *    (`state.windows`), so an old name is not mistaken for a new decision of the person.
 */

const LOADING_MS = 20_000; // a starting window reads its records
const DAMAGED_MS = 10_000; // younger than this, a broken record may simply not be finished

// Belongs to the account or window that wrote the record: connectors, Remote Control, pins, browser tabs.
const OWN = /^(?:remoteMcpServersConfig|enabledMcpTools|connectorKeyHolders|connectorWireNames|bridgeSessionIds|cloudSessionId|pinCopyId|emailAddress|chromeTabGroupId|usedBeforeMcpScan|remoteControl(?!Descendant$).*)$/;
// Unfinished work. Desktop picks it up by itself when it loads the record, so a copy would run the chat in two windows.
const RUNNING = new Set(['turnOpenAt', 'turnOpenFor', 'interruptedByQuitAt', 'interruptedByQuitFor', 'interruptedByAppCrash',
  'interruptedUnseenResume', 'interruptedAgentsOnly', 'interruptedAtPermissionsCard', 'quitCutOthersTurn', 'stoppedLoopsEndAt',
  'leftRunning', 'queuedSideSessionNotes', 'sideSessionReportOwed']);
const PLACE = ['cwd', 'originCwd', 'worktreePath', 'worktreeName', 'branch', 'sourceBranch'];
const IN_WORKTREE = /^(.+?)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)$/;

// What the person decides about a chat, apart from talking in it. `time` is the field that says when, if Desktop keeps one.
const CHOICES = {
  title: { fields: ['title', 'titleSource', 'titleSetAtMs', 'previousTitles'], time: 'titleSetAtMs', value: (facts) => facts.title || undefined },
  archive: { fields: ['isArchived', 'archiveSetAtMs', 'archivedInTerminalAtMs', 'autoArchiveExempt'], time: 'archiveSetAtMs', value: (facts) => facts.isArchived === true },
  star: { fields: ['isStarred'], time: '', value: (facts) => facts.isStarred === true },
};
const KINDS = Object.keys(CHOICES);

const pick = (record, fields) => Object.fromEntries(fields.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]));
const put = (record, fields, values) => { for (const field of fields) { if (values[field] === undefined) delete record[field]; else record[field] = values[field]; } };
const portable = (record) => Object.fromEntries(Object.entries(record).filter(([field]) => !OWN.test(field) && !RUNNING.has(field)));
const hasConversation = (facts) => !!facts.cliSessionId || Number(facts.completedTurns) > 0;
const readRecord = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Above zero when record `a` knows more of the conversation than `b`; zero when equal or when it cannot be told. */
function compareProgress(a, b) {
  if (!Number.isFinite(a.lastActivityAt) || !Number.isFinite(b.lastActivityAt)) return 0;
  for (const field of ['lastActivityAt', 'lastTurnEdgeAt', 'latestUserFrameAt', 'completedTurns']) {
    if (Number.isFinite(a[field]) && Number.isFinite(b[field]) && a[field] !== b[field]) return a[field] - b[field];
  }
  return 0;
}

/** Does chat name `a` come after `b`? Desktop lists the names a chat had before. */
const renamedFrom = (a, b) => !!a.previousTitles?.includes(b.title) && !b.previousTitles?.includes(a.title);

/** The copy that carries a new decision, or null when nobody changed anything. Copies come with the main account first. */
function newDecision(kind, copies, agreed, rememberedBy) {
  const { time, value } = CHOICES[kind];
  const timeOf = (facts) => Number(facts?.[time]) || 0;
  const replaces = (a, b) => kind === 'title' && renamedFrom(a, b);
  let best = null;
  for (const copy of copies) {
    const mine = value(copy.facts);
    const when = timeOf(copy.facts);
    if (mine === undefined || when < timeOf(agreed)) continue;
    if (agreed && when === timeOf(agreed) && (mine === value(agreed) || mine === rememberedBy(copy.id) || replaces(agreed, copy.facts))) continue;
    const newer = !best || when - timeOf(best.facts) || Number(replaces(copy.facts, best.facts)) - Number(replaces(best.facts, copy.facts)) ||
      compareProgress(copy.facts, best.facts);
    if (Number(newer) > 0) best = copy;
  }
  return best;
}

// Reads the checked-out branch straight from .git/HEAD (no git process, no event loop blocking).
// Follows the `gitdir:` pointer of linked worktrees. Returns null for detached HEAD or non-repos.
export function checkedOutBranch(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return null;
  try {
    let directory = path.resolve(worktreePath);
    for (;;) {
      const dotGit = path.join(directory, '.git');
      const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
      if (stat) {
        let gitDir = dotGit;
        if (stat.isFile()) {
          const match = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
          if (!match) return null;
          gitDir = path.resolve(directory, match[1]);
        }
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
        return ref ? ref[1].trim() : null;
      }
      const parent = path.dirname(directory);
      if (parent === directory) return null;
      directory = parent;
    }
  } catch { return null; }
}

/** When the person deleted a chat, from the marker Desktop leaves behind. */
function deletionTime(marker) {
  try { return Number(fs.readFileSync(marker, 'utf8')) || 0; } catch { return 0; }
}

/**
 * One round over all accounts. Costs a directory listing when nothing changed.
 * @param {Record<string, string>} profiles id -> Desktop profile folder; the first one wins when nothing else decides
 * @param {{ index?: ReturnType<typeof createChatIndex>, startedAt?: Record<string, number | null>, targets?: string[],
 *   settleMs?: number, stateDir?: string, now?: () => number, errors?: { file: string, error: string }[] }} [options]
 *   `startedAt`: when each open window was started, null for closed ones. `targets`: only write into these accounts.
 *   `settleMs`: leave records alone that were written more recently than this by an open window, or by us for a running chat.
 */
export function syncDesktopChats(profiles, { index = createChatIndex(), startedAt = {}, targets = Object.keys(profiles),
  settleMs = 60_000, stateDir, now = Date.now, errors = [] } = {}) {
  const time = now();
  const zero = () => Object.fromEntries(Object.keys(profiles).map((id) => [id, 0]));
  const result = { copied: zero(), updated: zero(), deleted: 0, branches: 0, waiting: /** @type {Record<string, number>} */ ({}) };
  const report = (file, error) => errors.push({ file, error: error?.message || String(error) });

  /** @type {Map<string, import('./desktop-profiles.js').ProfileChats>} */
  const views = new Map();
  for (const [id, profile] of Object.entries(profiles)) {
    try { const view = index.read(profile); if (view) views.set(id, view); }
    catch (error) { report(profile, error); }
  }
  const names = new Set([...views.values()].flatMap((view) => [...view.chats.keys()]));

  const saved = loadState(stateDir, 'chat-sync', null);
  const formerTitles = saved ? {} : loadState(stateDir, 'label-titles', {}); // kept by the previous version of this sync
  /**
   * `chats`: what all accounts agreed on. `windows`: per account and chat, when we last wrote the record (`at`) and what
   * an open window still remembers instead of the agreed state (`old`).
   */
  const state = { chats: saved?.chats || {}, windows: saved?.windows || {} };
  const savedText = JSON.stringify(state);
  const windowNote = (id, name) => ((state.windows[id] ||= {})[name] ||= {});
  /** Is the record ours, written while the window was open? Then that window does not know what is in it. */
  const unseen = (id, name) => {
    const entry = state.windows[id]?.[name];
    const chat = views.get(id)?.chats.get(name);
    return !!startedAt[id] && !!chat && entry.at >= /** @type {number} */ (startedAt[id]) && Math.floor(chat.mtimeMs) <= entry.at;
  };

  for (const name of Object.keys(state.chats)) if (!names.has(name)) delete state.chats[name];
  for (const [id, view] of views) {
    for (const [name, entry] of Object.entries(state.windows[id] || {})) {
      if (unseen(id, name)) continue;
      // The window has read this record since, or wrote it itself: it remembers exactly what the record says.
      const facts = view.chats.get(name)?.facts;
      const old = Object.entries(entry.old || {}).filter(([kind, value]) => facts && (CHOICES[kind].value(facts) ?? null) === value);
      if (old.length) state.windows[id][name] = { old: Object.fromEntries(old) }; else delete state.windows[id][name];
    }
  }

  const cached = (read) => { const map = new Map(); return (key) => { if (!map.has(key)) map.set(key, read(key)); return map.get(key); }; };
  const folderExists = cached((folder) => fs.existsSync(folder));
  const branchIn = cached(checkedOutBranch);
  const headOf = (record) => record.worktreePath && record.branch ? branchIn(record.worktreePath) : null;
  // How well a chat opens: its folder is there, Desktop knows the worktree to rebuild, or neither.
  const placeRank = (facts) => !facts.cwd ? 0 : folderExists(facts.cwd) ? 2 : facts.worktreePath ? 1 : 0;

  /**
   * A chat that was started inside a worktree, for example by the chat of that worktree, does not know its project. When the
   * worktree is gone, Desktop refuses to go on with it. With these fields it makes a new worktree, or uses the project folder.
   * @param {Record<string, any>} facts
   */
  const lostProject = ({ cwd, originCwd, worktreePath, branch }) => {
    if (!cwd || cwd !== originCwd || worktreePath || branch) return null;
    const [, project, name] = IN_WORKTREE.exec(cwd) || [];
    return project && !folderExists(cwd) && folderExists(project) ? { originCwd: project, worktreePath: cwd, worktreeName: name, branch: `claude/${name}` } : null;
  };

  const syncChat = (name) => {
    const uuid = name.slice('local_'.length, -'.json'.length).toLowerCase();
    const copies = [];
    for (const [id, view] of views) {
      const chat = view.chats.get(name);
      if (chat?.error) report(chat.file, chat.error);
      if (chat?.facts) copies.push({ id, file: chat.file, size: chat.size, mtimeMs: chat.mtimeMs, facts: chat.facts });
    }
    if (!copies.length) return;
    const talked = copies.filter((copy) => hasConversation(copy.facts));
    const newest = (talked.length ? talked : copies).reduce((best, copy) => compareProgress(copy.facts, best.facts) > 0 ? copy : best);
    const isBehind = (copy) => talked.length > 0 && compareProgress(newest.facts, copy.facts) > 0;
    const lastActivity = Math.max(...copies.map((copy) => Number(copy.facts.lastActivityAt) || copy.mtimeMs));

    const deletions = [...views.values()].filter((view) => !view.chats.has(name) && view.deleted.has(uuid)).map((view) => deletionTime(view.deleted.get(uuid)));
    if (deletions.some((when) => when >= lastActivity)) {
      for (const copy of copies.filter(({ id }) => targets.includes(id))) {
        try { moveToTrash(copy.file, 'chat-pointers', { stateDir }); result.deleted++; } catch (error) { report(copy.file, error); }
      }
      return;
    }

    const formerTitle = formerTitles[newest.facts.cliSessionId] ?? formerTitles[newest.facts.sessionId];
    const before = state.chats[name] || { ...(formerTitle && { title: { title: formerTitle } }), archive: {}, star: {} };
    /** @type {Record<string, Record<string, any>>} */
    const agreed = {};
    for (const kind of KINDS) {
      const { fields, time: timeField, value } = CHOICES[kind];
      const source = newDecision(kind, copies, before[kind], (id) => state.windows[id]?.[name]?.old?.[kind]);
      if (source) {
        agreed[kind] = pick(source.facts, fields);
        delete state.windows[source.id]?.[name]?.old?.[kind];
      } else if (before[kind]) {
        const same = copies.find(({ facts }) => value(facts) === value(before[kind]) && (Number(facts[timeField]) || 0) >= (Number(before[kind][timeField]) || 0));
        agreed[kind] = same ? pick(same.facts, fields) : before[kind];
      }
    }
    // Archived somewhere, then continued in another window: the chat stays in the list.
    if (agreed.archive?.isArchived && !(agreed.archive.archiveSetAtMs >= lastActivity) &&
        !copies.some((copy) => copy.facts.isArchived && !isBehind(copy))) agreed.archive = { ...pick(newest.facts, CHOICES.archive.fields), isArchived: false };
    state.chats[name] = agreed;
    const outdated = (facts) => KINDS.filter((kind) => agreed[kind] && CHOICES[kind].value(facts) !== CHOICES[kind].value(agreed[kind]));
    for (const copy of copies) {
      for (const kind of outdated(copy.facts)) {
        const entry = windowNote(copy.id, name);
        entry.old ||= {};
        if (!(kind in entry.old)) entry.old[kind] = CHOICES[kind].value(copy.facts) ?? null;
      }
    }

    // Accounts that know the same turns can still disagree about the folder, for example after a worktree was cleaned up.
    const current = copies.filter((copy) => !isBehind(copy));
    const samePlace = current.every(({ facts }) => facts.cwd === newest.facts.cwd && facts.worktreePath === newest.facts.worktreePath);
    const place = samePlace ? newest : current.reduce((best, copy) => placeRank(copy.facts) > placeRank(best.facts) ? copy : best, newest);
    const badPlace = (facts) => !samePlace && placeRank(facts) < placeRank(place.facts);
    const focus = Math.max(0, ...copies.map((copy) => Number(copy.facts.lastFocusedAt) || 0));
    const newestRecord = cached(() => portable(readRecord(newest.file)));

    /** The record for one account: `own` is what it has now, null when it has none or cannot read it. */
    const compose = (own, behind) => {
      const next = own && !behind ? { ...own } : { ...newestRecord(name) };
      if (own && behind) for (const [field, value] of Object.entries(own)) if (OWN.test(field)) next[field] = value;
      for (const kind of KINDS) if (agreed[kind]) put(next, CHOICES[kind].fields, agreed[kind]);
      if (badPlace(next)) put(next, PLACE, place.facts);
      Object.assign(next, lostProject(next));
      const head = headOf(next);
      if (head) next.branch = head;
      if (focus) next.lastFocusedAt = focus;
      return next;
    };
    /** `chat`: the copy this record replaces, null for a new one. Does nothing when Desktop saved the chat in the meantime. */
    const write = (id, file, chat, record) => {
      const stillValid = () => {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return chat ? stat?.size === chat.size && stat.mtimeMs === chat.mtimeMs : !stat;
      };
      if (!chat) fs.mkdirSync(path.dirname(file), { recursive: true }); // an account that has just signed in
      if (!writeFileAtomic(file, JSON.stringify(record), { stillValid })) return;
      const at = now();
      windowNote(id, name).at = at;
      views.get(id).chats.set(name, { name, file, size: 0, mtimeMs: at, facts: record, damaged: false });
      result[chat ? 'updated' : 'copied'][id]++;
    };
    /** Does an account list this transcript under another name, for example opened there from the terminal?
     * @param {import('./desktop-profiles.js').ProfileChats} view @param {Record<string, any>} facts */
    const listed = (view, { cliSessionId, adoptedFrom, adoptedFromOtherSurface }) => !!cliSessionId && [...view.chats.values()].some((other) =>
      other.name !== name && (other.facts?.cliSessionId === cliSessionId ||
        ((adoptedFrom || adoptedFromOtherSurface) && other.facts?.priorCliSessionIds?.includes(cliSessionId))));

    /** An older copy with a transcript the newer one does not continue: list that transcript as a chat of its own first. */
    const keepTranscript = (copy) => {
      const { cliSessionId } = copy.facts;
      if (!cliSessionId || cliSessionId === newest.facts.cliSessionId || newest.facts.priorCliSessionIds?.includes(cliSessionId) || !(Number(copy.facts.completedTurns) > 0)) return;
      const own = `local_${cliSessionId}.json`;
      if (names.has(own) || [...views.values()].some((view) => view.deleted.has(cliSessionId.toLowerCase()) || listed(view, { cliSessionId }))) return;
      const title = `${copy.facts.title || newest.facts.title || 'Untitled session'} (${copy.id} branch)`;
      writeFileAtomic(path.join(path.dirname(copy.file), own),
        JSON.stringify({ ...portable(readRecord(copy.file)), sessionId: `local_${cliSessionId}`, title, titleSource: 'user', titleSetAtMs: time }));
      names.add(own);
      result.branches++;
    };

    for (const id of targets) {
      const view = views.get(id);
      const started = startedAt[id];
      if (!view || (started && time - started < LOADING_MS)) continue;
      const chat = view.chats.get(name);
      const file = chat?.file || path.join(view.leaf, name);
      try {
        if (!chat) {
          if (!hasConversation(newest.facts) || newest.facts.sessionId !== name.slice(0, -'.json'.length) || view.deleted.has(uuid) || listed(view, newest.facts)) continue;
          write(id, file, null, compose(null, true));
        } else if (chat.damaged) {
          if (!hasConversation(newest.facts) || time - chat.mtimeMs < DAMAGED_MS) continue;
          createBackup(file, 'damaged', { stateDir });
          write(id, file, chat, compose(null, true));
        } else if (chat.facts) {
          const copy = { id, ...chat, facts: chat.facts };
          const behind = isBehind(copy);
          const choices = outdated(copy.facts);
          const head = started ? null : headOf(copy.facts);
          const lost = !!lostProject(copy.facts);
          if (!behind && !choices.length && !lost && !badPlace(copy.facts) && (!head || head === copy.facts.branch)) continue;
          if (time - copy.mtimeMs < settleMs && (started || !choices.length)) continue;
          if (behind) keepTranscript(copy);
          const own = readRecord(file);
          const next = compose(own, behind);
          if (JSON.stringify(next) === JSON.stringify(own)) continue;
          // Progress in the same conversation replaces nothing worth keeping; anything else can be looked up later.
          const turnsLost = Number(copy.facts.completedTurns) > Number(newest.facts.completedTurns);
          if (choices.length || lost || (behind && (turnsLost || copy.facts.cliSessionId !== newest.facts.cliSessionId))) {
            createBackup(file, 'sync', { stateDir, content: JSON.stringify(portable(own)) });
          }
          write(id, file, chat, next);
        }
      } catch (error) { report(file, error); }
    }
  };

  for (const name of names) {
    try { syncChat(name); } catch (error) { report(name, error); }
  }
  for (const id of views.keys()) {
    if (startedAt[id]) result.waiting[id] = Object.keys(state.windows[id] || {}).filter((name) => unseen(id, name)).length;
  }
  if (JSON.stringify(state) !== savedText || !saved) saveState(stateDir, 'chat-sync', state);
  return result;
}
