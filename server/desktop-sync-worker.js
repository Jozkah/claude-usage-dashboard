// Keeps the chats and the sidebar of all Claude Desktop accounts the same, on its own thread: the work uses synchronous
// file calls, which would stall the HTTP server. The main thread asks for a sync or for a window restart, and reads the
// status that is published here.
import os from 'node:os';
import { parentPort, workerData } from 'node:worker_threads';
import { desktopProfileFor } from './account-utils.js';
import { configDirOf, createDesktopSync } from './desktop-sync.js';
import { closeDesktop, openDesktop } from './desktop-window.js';
import { createProfileAutoOpen } from './profile-auto-open.js';
import { loadState, saveState } from './sync-support.js';

const CHECK_MS = 2000;
const PREPARE_LOGS_MS = 50;
const windows = process.platform === 'win32';
const desktop = createDesktopSync({ closeDesktop });

const autoOpen = createProfileAutoOpen({
  launch: (name) => {
    console.log(`Desktop: opening ${name} with the main Claude`);
    openDesktop({ kind: 'profile', name }).catch((error) => console.warn(`Desktop: could not open ${name}: ${error.message}`));
  },
  load: () => loadState(undefined, 'auto-open', null),
  save: (state) => { saveState(undefined, 'auto-open', state); },
});

const publish = () => parentPort.postMessage({ type: 'status', status: desktop.status() });

// One thing at a time.
let last = Promise.resolve();
const next = (work) => {
  const run = last.then(work);
  last = run.then(() => {}, () => {});
  return run;
};

const requests = {
  sync: () => next(() => desktop.sync({ settleMs: 0 })),
  async restart({ profile }) {
    if (!windows) throw new Error('Quit Claude Desktop and open it again yourself; it cannot be restarted from here on this system.');
    await next(() => desktop.close(profile));
    // Not in the queue: the launcher asks for a sync before it starts Claude.
    await openDesktop(desktopProfileFor(configDirOf(profile), os.homedir()));
  },
};

parentPort.on('message', async ({ type, id, data }) => {
  let reply;
  try { reply = { ok: true, result: await requests[type](data) }; }
  catch (error) { reply = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  publish();
  parentPort.postMessage({ type: 'reply', id, ...reply });
});

async function check() {
  try {
    await next(async () => {
      const startedAt = await desktop.tick();
      if (windows) autoOpen(startedAt);
    });
  } catch { /* logged and part of the status */ }
  publish();
  setTimeout(check, CHECK_MS);
}

publish();
if (workerData.auto) {
  check();
  if (windows) setInterval(desktop.prepareLogs, PREPARE_LOGS_MS); // on a Mac no window has linked logs
}
