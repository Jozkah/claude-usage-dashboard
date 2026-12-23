// Keeps the chats and the sidebar of all Claude Desktop accounts the same, on its own thread: the work uses synchronous
// file calls, which would stall the HTTP server. The main thread asks for a sync or to close a window, reads the status that
// is published here, and opens all windows.
import { parentPort, workerData } from 'node:worker_threads';
import { createDesktopSync } from './desktop-sync.js';
import { closeDesktop } from './desktop-window.js';
import { createProfileAutoOpen } from './profile-auto-open.js';
import { loadState, saveState } from './sync-support.js';

const CHECK_MS = 2000;
const PREPARE_LOGS_MS = 50;
const desktop = createDesktopSync({ closeDesktop });

const autoOpen = createProfileAutoOpen({
  launch: (name) => {
    console.log(`Desktop: opening ${name} with the main Claude`);
    parentPort.postMessage({ type: 'open', name });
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
  close: ({ profile }) => next(() => desktop.close(profile)),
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
    await next(async () => { autoOpen(await desktop.tick()); });
  } catch { /* logged and part of the status */ }
  publish();
  setTimeout(check, CHECK_MS);
}

publish();
if (workerData.auto) {
  check();
  setInterval(desktop.prepareLogs, PREPARE_LOGS_MS);
}
