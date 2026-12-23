import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listBackups, saveState } from './sync-support.js';
import { syncDesktopChats } from './desktop-chat-sync.js';

const MINUTE = 60_000;
const CLI = { a: '0a000000-0000-4000-8000-00000000000a', b: '0b000000-0000-4000-8000-00000000000b', c: '0c000000-0000-4000-8000-00000000000c' };
const CHAT = '11111111-1111-4111-8111-111111111111';

/** Desktop profiles in a temporary folder. Times are given in minutes on a made-up clock that starts at `start`. */
function setup(ids = ['personal', 'work', 'third']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-chat-sync-'));
  const stateDir = path.join(root, 'state');
  const profiles = Object.fromEntries(ids.map((id) => [id, path.join(root, id)]));
  const leaf = (id) => path.join(profiles[id], 'claude-code-sessions', `${id}-account`, 'org');
  for (const id of ids) fs.mkdirSync(leaf(id), { recursive: true });
  const start = Date.parse('2026-12-01T08:00:00Z');
  const at = (minutes) => start + minutes * MINUTE;
  const file = (id, chat = CHAT) => path.join(leaf(id), `local_${chat}.json`);
  let clock = 0;
  const stamp = (target) => fs.utimesSync(target, new Date(at(clock)), new Date(at(clock)));
  const world = {
    root, stateDir, profiles, leaf, file, at,
    open: /** @type {Record<string, number>} */ ({}), // profile -> minute its window was started
    get clock() { return clock; },
    set clock(minutes) { clock = minutes; },
    /** Writes a record the way a Desktop window does. */
    save(id, record, chat = CHAT) {
      fs.writeFileSync(file(id, chat), typeof record === 'string' ? record : JSON.stringify({ sessionId: `local_${chat}`, ...record }));
      stamp(file(id, chat));
    },
    read: (id, chat = CHAT) => JSON.parse(fs.readFileSync(file(id, chat), 'utf8')),
    has: (id, chat = CHAT) => fs.existsSync(file(id, chat)),
    /** Deletes a chat the way Desktop does: the record goes, a marker with the time stays. */
    remove(id, chat = CHAT) {
      fs.rmSync(file(id, chat));
      fs.writeFileSync(path.join(leaf(id), `deleted_${chat}`), String(at(clock)));
    },
    sync(options = {}) {
      const before = new Map();
      for (const id of ids) for (const name of fs.readdirSync(leaf(id))) before.set(path.join(leaf(id), name), fs.statSync(path.join(leaf(id), name)).mtimeMs);
      const result = syncDesktopChats(profiles, { stateDir, now: () => at(clock), errors: [],
        startedAt: Object.fromEntries(ids.map((id) => [id, world.open[id] === undefined ? null : at(world.open[id])])), ...options });
      // What the sync wrote carries the real time; put it on the made-up clock.
      for (const id of ids) for (const name of fs.readdirSync(leaf(id))) {
        const target = path.join(leaf(id), name);
        if (before.get(target) !== fs.statSync(target).mtimeMs) stamp(target);
      }
      return result;
    },
    trash() { try { return fs.readdirSync(path.join(stateDir, 'trash', 'chat-pointers')).length; } catch { return 0; } },
  };
  return world;
}

function scenario(name, run, ids) {
  test(name, () => {
    const world = setup(ids);
    try { run(world); }
    finally { mock.restoreAll(); fs.rmSync(world.root, { recursive: true, force: true }); }
  });
}

const turns = (count, minute, extra = {}) => ({ cliSessionId: CLI.a, title: 'Chat', completedTurns: count, lastActivityAt: Date.parse('2026-12-01T08:00:00Z') + minute * MINUTE, ...extra });

scenario('when another account signs in to a profile, it gets all chats and the old account keeps its own', (w) => {
  w.save('personal', turns(1, 0));
  w.clock = 1;
  w.sync();
  fs.writeFileSync(path.join(w.profiles.work, 'config.json'), JSON.stringify({ lastKnownAccountUuid: 'new-account', lastActiveOrgUuid: 'new-org' }));
  const before = fs.readFileSync(w.file('work'), 'utf8');
  w.save('personal', turns(2, 5, { title: 'Later' }));
  w.clock = 10;
  assert.deepEqual(w.sync().copied, { personal: 0, work: 1, third: 0 });
  const copy = path.join(w.profiles.work, 'claude-code-sessions', 'new-account', 'new-org', `local_${CHAT}.json`);
  assert.equal(JSON.parse(fs.readFileSync(copy, 'utf8')).title, 'Later');
  assert.equal(fs.readFileSync(w.file('work'), 'utf8'), before);
});

scenario('a new chat reaches every other account, without the connectors of the account that started it', (w) => {
  w.save('personal', turns(1, 0, { permissionMode: 'plan', forkedFromSessionId: 'local_parent', remoteMcpServersConfig: [{ name: 'mail' }],
    enabledMcpTools: { x: true }, remoteControlUserEnabled: true, bridgeSessionIds: ['b'], pinCopyId: 'pin' }));
  w.clock = 1;
  const result = w.sync();
  assert.deepEqual(result.copied, { personal: 0, work: 1, third: 1 });
  for (const id of ['work', 'third']) {
    assert.deepEqual(w.read(id), { sessionId: `local_${CHAT}`, ...turns(1, 0), permissionMode: 'plan', forkedFromSessionId: 'local_parent' });
  }
  w.clock = 5;
  const again = w.sync();
  assert.deepEqual([again.copied, again.updated], [{ personal: 0, work: 0, third: 0 }, { personal: 0, work: 0, third: 0 }]);
});

scenario('a chat is copied once it has a conversation', (w) => {
  w.save('personal', { title: 'New chat' });
  w.clock = 1;
  assert.equal(w.sync().copied.work, 0); // an open window would never look at the finished record
  w.save('personal', turns(1, 1));
  assert.equal(w.sync().copied.work, 1);
});

scenario('the copy with the latest activity replaces the others, which keep the connectors of their account', (w) => {
  w.save('personal', turns(3, 0, { remoteMcpServersConfig: ['personal'], error: 'limit reached', lastFocusedAt: w.at(9) }));
  w.save('work', turns(5, 8, { remoteMcpServersConfig: ['work'], lastAssistantUuid: 'latest', model: 'new', lastFocusedAt: w.at(8) }));
  w.save('third', turns(9, 4)); // more turns, but older
  w.clock = 10;
  assert.deepEqual(w.sync().updated, { personal: 1, work: 0, third: 1 });
  assert.deepEqual(w.read('personal'), { sessionId: `local_${CHAT}`, ...turns(5, 8), lastAssistantUuid: 'latest', model: 'new',
    remoteMcpServersConfig: ['personal'], lastFocusedAt: w.at(9) });
  assert.deepEqual(w.read('work').remoteMcpServersConfig, ['work']);
  assert.equal(w.read('third').completedTurns, 5);
  assert.equal(w.read('third').remoteMcpServersConfig, undefined);
});

scenario('a record without an activity time never overwrites another one', (w) => {
  w.save('personal', { cliSessionId: CLI.a, completedTurns: 4 });
  w.save('work', { lastActivityAt: w.at(0), title: 'Work' });
  w.clock = 5;
  w.sync();
  assert.equal(w.read('work').cliSessionId, undefined);
  assert.equal(w.read('personal').lastActivityAt, undefined);
}, ['personal', 'work']);

scenario('an empty record is filled from the full one, but never the other way round', (w) => {
  w.save('personal', turns(380, 2));
  w.save('work', { lastActivityAt: w.at(1), title: 'Chat' });
  w.save('third', { lastActivityAt: w.at(3), title: 'Chat' }); // newer, yet without any conversation
  w.clock = 5;
  w.sync();
  assert.equal(w.read('personal').completedTurns, 380);
  assert.equal(w.read('work').completedTurns, 380);
});

scenario('marks of a running turn stay with the window that runs it', (w) => {
  w.save('personal', turns(2, 0));
  w.save('work', turns(1, -5, { turnOpenAt: 1, interruptedByAppCrash: true }));
  w.save('third', turns(3, 1, { turnOpenAt: 2, turnOpenFor: 'x', stoppedLoopsEndAt: 3, queuedSideSessionNotes: [{}] }));
  w.clock = 5;
  w.sync();
  // Desktop continues such a turn by itself when it loads the record, so a second window would run the chat again.
  for (const id of ['personal', 'work']) assert.deepEqual(w.read(id), { sessionId: `local_${CHAT}`, ...turns(3, 1) });
  assert.equal(w.read('third').turnOpenAt, 2);
});

scenario('a rename in any account reaches all others and stays', (w) => {
  for (const id of ['personal', 'work', 'third']) w.save(id, turns(1, 0, { title: id === 'personal' ? 'Mine' : 'Other' }));
  w.clock = 5;
  w.sync(); // nothing tells which name is newer: the main account wins
  for (const id of ['personal', 'work', 'third']) assert.equal(w.read(id).title, 'Mine');
  w.save('work', { ...w.read('work'), title: 'Renamed', titleSource: 'user', titleSetAtMs: w.at(5) });
  w.clock = 10;
  w.save('personal', w.read('personal')); // saved later, but not renamed
  w.sync();
  w.clock = 15;
  w.sync();
  for (const id of ['personal', 'work', 'third']) assert.deepEqual([w.read(id).title, w.read(id).titleSetAtMs], ['Renamed', w.at(5)]);
});

scenario('names agreed by the previous version of the sync are respected', (w) => {
  saveState(w.stateDir, 'label-titles', { [CLI.a]: 'Old name' });
  w.save('personal', turns(1, 0, { title: 'Old name' }));
  w.save('work', turns(1, 0, { title: 'New name' }));
  w.clock = 5;
  w.sync();
  assert.equal(w.read('personal').title, 'New name');
}, ['personal', 'work']);

scenario('a name that Desktop has replaced since never wins over its successor', (w) => {
  // The first name is made from the first words; Desktop lists it in `previousTitles` once it has found a better one.
  w.save('personal', turns(1, 0, { title: 'Can you please look' }));
  w.save('work', turns(9, 2, { title: 'Can you please look', previousTitles: ['Can you please look'] })); // put back by the previous version of this sync
  w.save('third', turns(9, 2, { title: 'Crash on start', previousTitles: ['Can you please look'] }));
  w.clock = 5;
  w.sync();
  for (const id of ['personal', 'work', 'third']) assert.equal(w.read(id).title, 'Crash on start');
  w.clock = 10;
  w.save('work', turns(10, 9, { title: 'Can you please look' }));
  w.clock = 12;
  w.sync();
  for (const id of ['personal', 'work', 'third']) assert.deepEqual([w.read(id).title, w.read(id).completedTurns], ['Crash on start', 10]);
});

scenario('the first round keeps stars and archived chats of every account', (w) => {
  w.save('personal', turns(1, 0));
  w.save('work', turns(1, 0, { isStarred: true, isArchived: true })); // older versions of Desktop did not note the time
  w.clock = 5;
  w.sync();
  assert.deepEqual([w.read('personal').isStarred, w.read('personal').isArchived], [true, true]);
}, ['personal', 'work']);

scenario('an automatic name does not replace one the person chose', (w) => {
  for (const id of ['personal', 'work']) w.save(id, turns(1, 0, { title: 'Auto' }));
  w.clock = 5;
  w.sync();
  w.save('personal', { ...w.read('personal'), title: 'Chosen', titleSource: 'user', titleSetAtMs: w.at(5) });
  w.save('work', turns(4, 6, { title: 'Auto, four turns later' }));
  w.clock = 10;
  w.sync();
  for (const id of ['personal', 'work']) assert.deepEqual([w.read(id).title, w.read(id).completedTurns], ['Chosen', 4]);
}, ['personal', 'work']);

scenario('an open window that still shows the old state does not undo changes made elsewhere', (w) => {
  for (const id of ['personal', 'work']) w.save(id, turns(1, 0, { isStarred: false }));
  w.clock = 5;
  w.sync();
  w.open.work = 6;
  w.clock = 10;
  const inWorkMemory = w.read('work');
  w.save('personal', turns(3, 9, { title: 'Renamed', isStarred: true }));
  w.clock = 11;
  w.sync();
  assert.equal(w.read('work').title, 'Renamed'); // ready for the next start of that window
  // Work never re-reads the file. Looking at the chat makes it save what it has in memory.
  w.clock = 20;
  w.save('work', { ...inWorkMemory, lastFocusedAt: w.at(20) });
  w.clock = 22;
  w.sync();
  for (const id of ['personal', 'work']) assert.deepEqual([w.read(id).title, w.read(id).isStarred, w.read(id).completedTurns], ['Renamed', true, 3]);
  // A real change made in that window counts.
  w.clock = 30;
  w.save('work', { ...inWorkMemory, title: 'Named in Work' });
  w.clock = 32;
  w.sync();
  for (const id of ['personal', 'work']) assert.deepEqual([w.read(id).title, w.read(id).isStarred], ['Named in Work', true]);
  // After a restart the window holds the current state, so going back to an old value is a change like any other.
  w.open.work = 40;
  w.clock = 45;
  w.sync();
  w.save('work', { ...w.read('work'), isStarred: false });
  w.clock = 47;
  w.sync();
  assert.equal(w.read('personal').isStarred, false);
}, ['personal', 'work']);

scenario('a choice made and taken back in a window that did not know the others counts', (w) => {
  for (const id of ['personal', 'work']) w.save(id, turns(1, 0, { isStarred: false }));
  w.clock = 5;
  w.sync();
  w.open.work = 5;
  const inWorkMemory = w.read('work');
  w.clock = 10;
  w.save('personal', { ...w.read('personal'), isStarred: true });
  w.clock = 12;
  w.sync();
  for (const isStarred of [true, false]) { // Work shows it without a star: one click sets it, the next one removes it
    w.clock += 5;
    w.save('work', { ...inWorkMemory, isStarred });
    w.clock += 2;
    w.sync();
  }
  assert.deepEqual([w.read('personal').isStarred, w.read('work').isStarred], [false, false]);
}, ['personal', 'work']);

scenario('the latest archive decision wins, unless the chat was continued after it', (w) => {
  w.save('personal', turns(1, 0, { isArchived: false }));
  w.save('work', turns(1, 0, { isArchived: true, archiveSetAtMs: w.at(3) }));
  w.save('third', turns(1, 0, { isArchived: false, archiveSetAtMs: w.at(1) }));
  w.clock = 5;
  w.sync();
  for (const id of ['personal', 'work', 'third']) assert.equal(w.read(id).isArchived, true);
  w.save('third', { ...w.read('third'), isArchived: false, archiveSetAtMs: w.at(6), autoArchiveExempt: true });
  w.clock = 8;
  w.sync();
  for (const id of ['personal', 'work', 'third']) assert.deepEqual([w.read(id).isArchived, w.read(id).autoArchiveExempt], [false, true]);
  // Archived in one account while another one goes on with it: a running chat must not disappear.
  w.save('work', { ...w.read('work'), isArchived: true, archiveSetAtMs: w.at(9) });
  w.save('personal', { ...w.read('personal'), ...turns(2, 10) });
  w.clock = 12;
  w.sync();
  for (const id of ['personal', 'work', 'third']) assert.deepEqual([w.read(id).isArchived, w.read(id).completedTurns], [false, 2]);
});

scenario('a chat deleted in one account goes to the trash everywhere and does not come back', (w) => {
  for (const id of ['personal', 'work', 'third']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  w.open.third = 1;
  const inThirdMemory = w.read('third');
  w.remove('work');
  w.clock = 6;
  assert.equal(w.sync().deleted, 2);
  assert.deepEqual(['personal', 'work', 'third'].map((id) => w.has(id)), [false, false, false]);
  assert.equal(w.trash(), 2);
  w.clock = 10;
  w.save('third', { ...inThirdMemory, lastFocusedAt: w.at(10) }); // still listed in that open window
  w.clock = 12;
  w.sync();
  assert.deepEqual(['personal', 'work', 'third'].map((id) => w.has(id)), [false, false, false]);
});

scenario('a chat continued after another account deleted it stays, but not in the account that deleted it', (w) => {
  for (const id of ['personal', 'work', 'third']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  w.remove('work');
  w.save('personal', turns(2, 6));
  w.clock = 8;
  assert.equal(w.sync().deleted, 0);
  assert.deepEqual([w.read('personal').completedTurns, w.has('work'), w.read('third').completedTurns], [2, false, 2]);
});

scenario('a record that vanished without being deleted by the person is restored', (w) => {
  for (const id of ['personal', 'work', 'third']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  fs.rmSync(w.file('work'));
  w.clock = 6;
  const result = w.sync();
  assert.deepEqual([result.deleted, result.copied.work, w.has('work')], [0, 1, true]);
});

scenario('a damaged record is replaced from a good copy, also while its window is open', (w) => {
  w.save('personal', '\0'.repeat(64));
  w.save('work', turns(8, 0, { remoteMcpServersConfig: ['work'] }));
  w.open.personal = -10;
  w.clock = 5;
  assert.equal(w.sync().updated.personal, 1);
  assert.deepEqual(w.read('personal'), { sessionId: `local_${CHAT}`, ...turns(8, 0) });
  assert.equal(listBackups(w.file('personal'), 'damaged', { stateDir: w.stateDir }).length, 1);
}, ['personal', 'work']);

scenario('one unreadable record is reported and does not stop the others', (w) => {
  const other = '22222222-2222-4222-8222-222222222222';
  fs.mkdirSync(w.file('work')); // reading a folder fails
  w.save('personal', turns(1, 0));
  w.save('personal', turns(1, 0, { cliSessionId: CLI.b }), other);
  w.clock = 5;
  const errors = [];
  w.sync({ errors });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].file, w.file('work'));
  assert.ok(w.has('work', other));
}, ['personal', 'work']);

scenario('two different transcripts of one chat are both kept', (w) => {
  w.save('personal', turns(8, 5, { cliSessionId: CLI.b, title: 'Dashboard' }));
  for (const id of ['work', 'third']) w.save(id, turns(12, 0, { title: 'Dashboard' }));
  w.clock = 10;
  assert.equal(w.sync().branches, 1);
  w.clock = 15;
  w.sync();
  for (const id of ['personal', 'work', 'third']) {
    assert.equal(w.read(id).cliSessionId, CLI.b);
    const branch = w.read(id, CLI.a);
    assert.deepEqual([branch.sessionId, branch.cliSessionId, branch.completedTurns, branch.title], [`local_${CLI.a}`, CLI.a, 12, 'Dashboard (work branch)']);
  }
  assert.equal(listBackups(w.file('work'), 'sync', { stateDir: w.stateDir }).length, 1);
  w.clock = 20;
  const again = w.sync();
  assert.deepEqual([again.branches, again.updated], [0, { personal: 0, work: 0, third: 0 }]);
  // Deleted by the person, then an open window writes its old state once more: the copy does not come back.
  for (const id of ['personal', 'work', 'third']) w.remove(id, CLI.a);
  w.clock = 25;
  w.save('work', turns(12, 0, { title: 'Dashboard' }));
  w.clock = 30;
  assert.equal(w.sync().branches, 0);
  assert.equal(w.has('work', CLI.a), false);
});

scenario('a chat that simply went on in a new transcript gets no extra copy', (w) => {
  w.save('personal', turns(57, 5, { cliSessionId: CLI.b, priorCliSessionIds: [CLI.a] }));
  w.save('work', turns(29, 0));
  w.clock = 10;
  assert.equal(w.sync().branches, 0);
  assert.equal(w.read('work').cliSessionId, CLI.b);
  assert.deepEqual(fs.readdirSync(w.leaf('work')), [`local_${CHAT}.json`]);
}, ['personal', 'work']);

scenario('a chat one account already lists under another name is not added a second time', (w) => {
  w.save('work', turns(1, 0));
  w.save('personal', turns(1, 0, { adoptedFromOtherSurface: true }), CLI.a); // opened there from the terminal list
  w.clock = 5;
  assert.deepEqual(w.sync().copied, { personal: 0, work: 0 });
}, ['personal', 'work']);

scenario('an import from the terminal is not added where the chat has gone on since', (w) => {
  w.save('work', turns(4, 3, { cliSessionId: CLI.b, priorCliSessionIds: [CLI.a] }));
  w.save('personal', turns(1, 0, { adoptedFrom: 'vscode' }), CLI.a);
  w.clock = 5;
  assert.deepEqual(w.sync().copied, { personal: 1, work: 0 });
}, ['personal', 'work']);

scenario('a window that is starting or working on the chat is left alone', (w) => {
  for (const id of ['personal', 'work']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  w.save('personal', turns(2, 6));
  w.open.work = 6.9;
  w.clock = 7;
  assert.equal(w.sync().updated.work, 0); // reading its chats right now
  w.clock = 10;
  w.save('work', { ...w.read('work'), lastFocusedAt: w.at(10) });
  w.clock = 10.5;
  assert.equal(w.sync().updated.work, 0); // written half a minute ago
  w.clock = 12;
  assert.equal(w.sync().updated.work, 1);
}, ['personal', 'work']);

scenario('a running chat is passed on at most once a minute, a rename at once', (w) => {
  for (const id of ['personal', 'work']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  w.save('personal', turns(2, 5));
  w.clock = 5.1;
  assert.equal(w.sync().updated.work, 1);
  w.save('personal', turns(3, 5.1));
  w.clock = 5.3;
  assert.equal(w.sync().updated.work, 0);
  w.save('personal', turns(3, 5.1, { title: 'Renamed' }));
  w.clock = 5.5;
  assert.equal(w.sync().updated.work, 1);
  assert.equal(w.read('work').title, 'Renamed');
}, ['personal', 'work']);

scenario('counts the chats an open window will only show after a restart', (w) => {
  const other = '22222222-2222-4222-8222-222222222222';
  for (const id of ['personal', 'work', 'third']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  Object.assign(w.open, { work: 5, third: 5 });
  w.clock = 10;
  w.save('personal', turns(2, 9));
  w.save('personal', turns(1, 9, { cliSessionId: CLI.b }), other);
  w.clock = 12;
  assert.deepEqual(w.sync().waiting, { work: 2, third: 2 });
  w.clock = 20;
  assert.deepEqual(w.sync().waiting, { work: 2, third: 2 });
  w.save('third', w.read('third')); // saved by that window itself, so it knows this one
  assert.deepEqual(w.sync().waiting, { work: 2, third: 1 });
  w.open.work = 21; // restarted
  w.clock = 22;
  assert.deepEqual(w.sync().waiting, { work: 0, third: 1 });
  delete w.open.third; // closed
  assert.deepEqual(w.sync().waiting, { work: 0 });
});

scenario('only the chosen accounts are written, and the others catch up later', (w) => {
  for (const id of ['personal', 'work', 'third']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  w.save('personal', turns(2, 6, { title: 'Renamed' }));
  w.clock = 8;
  assert.deepEqual(w.sync({ targets: ['work'], settleMs: 0 }).updated, { personal: 0, work: 1, third: 0 });
  assert.equal(w.read('third').title, 'Chat');
  w.clock = 12;
  w.sync();
  for (const id of ['personal', 'work', 'third']) assert.equal(w.read(id).title, 'Renamed');
});

scenario('a record Desktop saves in the same moment is not overwritten', (w) => {
  for (const id of ['personal', 'work']) w.save(id, turns(1, 0));
  w.clock = 5;
  w.sync();
  w.save('personal', turns(2, 6));
  w.clock = 10;
  const flush = fs.fsyncSync;
  mock.method(fs, 'fsyncSync', (fd) => { mock.restoreAll(); w.save('work', turns(1, 0, { title: 'Just now' })); return flush(fd); });
  assert.equal(w.sync().updated.work, 0);
  assert.equal(w.read('work').title, 'Just now');
}, ['personal', 'work']);

scenario('a closed account follows the branch that is checked out in the folder of the chat', (w) => {
  const repo = path.join(w.root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/current\n');
  for (const id of ['personal', 'work']) w.save(id, turns(1, 0, { cwd: repo, worktreePath: repo, branch: 'old' }));
  w.open.personal = -10;
  w.clock = 5;
  assert.deepEqual(w.sync().updated, { personal: 0, work: 1 });
  assert.deepEqual([w.read('personal').branch, w.read('work').branch], ['old', 'current']);
  w.clock = 10;
  assert.equal(w.sync().updated.work, 0);
}, ['personal', 'work']);

scenario('a copy whose folder is gone takes the folder of a copy that still opens', (w) => {
  const here = path.join(w.root, 'here');
  const gone = path.join(w.root, 'gone');
  fs.mkdirSync(here);
  w.save('personal', turns(1, 0, { cwd: gone, originCwd: gone }));
  w.save('work', turns(1, 0, { cwd: here, originCwd: here }));
  const worktree = path.join(w.root, 'tree');
  w.save('personal', turns(1, 0, { cwd: worktree, cliSessionId: CLI.b }), CLI.b); // lost what Desktop needs to rebuild the worktree
  w.save('work', turns(1, 0, { cwd: worktree, cliSessionId: CLI.b, worktreePath: worktree, worktreeName: 'tree' }), CLI.b);
  w.clock = 5;
  w.sync();
  assert.deepEqual([w.read('personal').cwd, w.read('personal').originCwd], [here, here]);
  assert.deepEqual([w.read('personal', CLI.b).worktreePath, w.read('personal', CLI.b).worktreeName], [worktree, 'tree']);
}, ['personal', 'work']);

scenario('a chat started inside a worktree that is gone learns its project, so that Desktop can go on with it', (w) => {
  const project = path.join(w.root, 'project');
  const tree = (name) => path.join(project, '.claude', 'worktrees', name);
  fs.mkdirSync(path.join(tree('bold-pike-0a1b2c'), '.git'), { recursive: true });
  fs.writeFileSync(path.join(tree('bold-pike-0a1b2c'), '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const places = { [CHAT]: tree('calm-euler-0a1b2c'), [CLI.b]: tree('bold-pike-0a1b2c'), [CLI.c]: path.join(w.root, 'moved', '.claude', 'worktrees', 'calm-euler-0a1b2c') };
  for (const id of ['personal', 'work']) for (const [chat, cwd] of Object.entries(places)) w.save(id, turns(1, 0, { cwd, originCwd: cwd, cliSessionId: chat }), chat);
  w.clock = 5;
  assert.deepEqual(w.sync().updated, { personal: 1, work: 1 });
  const { cwd, originCwd, worktreePath, worktreeName, branch } = w.read('work');
  assert.deepEqual({ cwd, originCwd, worktreePath, worktreeName, branch },
    { cwd: places[CHAT], originCwd: project, worktreePath: places[CHAT], worktreeName: 'calm-euler-0a1b2c', branch: 'claude/calm-euler-0a1b2c-11111111' });
  assert.equal(listBackups(w.file('work'), 'sync', w).length, 1);
  w.clock = 10;
  assert.deepEqual(w.sync().updated, { personal: 0, work: 0 });
}, ['personal', 'work']);

scenario('a chat with the branch of the project gets its own back in every account, and keeps it', (w) => {
  const project = path.join(w.root, 'project');
  const cwd = path.join(project, '.claude', 'worktrees', 'calm-euler-0a1b2c');
  const logFolders = [path.join(w.root, 'logs')];
  const log = path.join(logFolders[0], cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${CLI.a}.jsonl`);
  for (const folder of [cwd, path.join(project, '.git'), path.dirname(log)]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(log, `${JSON.stringify({ cwd, gitBranch: 'feature/x' })}\n`);
  const place = { cwd, originCwd: project, worktreePath: cwd, worktreeName: 'calm-euler-0a1b2c' };
  w.save('personal', turns(1, 0, { ...place, branch: 'main' }));
  w.save('work', turns(1, 0, { ...place, branch: 'feature/x' }));
  w.open.personal = -10;
  w.clock = 5;
  assert.deepEqual(w.sync({ logFolders }).updated, { personal: 1, work: 0 });
  assert.deepEqual([w.read('personal').branch, w.read('work').branch], ['feature/x', 'feature/x']);
  assert.equal(JSON.parse(fs.readFileSync(listBackups(w.file('personal'), 'sync', w)[0], 'utf8')).branch, 'main');
  w.clock = 10;
  assert.deepEqual(w.sync({ logFolders }).updated, { personal: 0, work: 0 });
}, ['personal', 'work']);

scenario('every folder of the signed-in accounts takes part, folders of former accounts do not', (w) => {
  const second = path.join(w.profiles.work, 'claude-code-sessions', 'second', 'org');
  const former = path.join(w.profiles.work, 'claude-code-sessions', 'former', 'org');
  for (const [dir, id] of [[second, CLI.b], [former, CLI.c]]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, completedTurns: 1 }));
    fs.utimesSync(path.join(dir, `local_${id}.json`), new Date(w.at(0)), new Date(w.at(0)));
  }
  fs.writeFileSync(path.join(w.profiles.work, 'claude_desktop_config.json'), JSON.stringify({ preferences: { epitaxyPrefs: {
    'dframe-code-sections': { 'work-account/org': { sections: [] }, 'second/org': { sections: [] } } } } }));
  w.clock = 5;
  assert.equal(w.sync().copied.personal, 1);
  assert.deepEqual([w.has('personal', CLI.b), w.has('personal', CLI.c)], [true, false]);
}, ['personal', 'work']);

scenario('an account nobody signed in to yet does not stop the others', (w) => {
  fs.rmSync(path.join(w.profiles.work, 'claude-code-sessions'), { recursive: true });
  fs.mkdirSync(path.join(w.profiles.work, 'claude-code-sessions'));
  w.save('personal', turns(1, 0));
  w.clock = 5;
  const third = syncDesktopChats(w.profiles, { stateDir: w.stateDir, now: () => w.at(5) });
  assert.equal(third.copied.third, 1);
});
