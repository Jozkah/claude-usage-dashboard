import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Empty Desktop install and data folder: the worker finds no profiles, so nothing real is read or written.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-worker-'));
process.env.LOCALAPPDATA = path.join(sandbox, 'local');
process.env.HOME = sandbox; // where a Mac has them
process.env.DATA_DIR = path.join(sandbox, 'data');
fs.mkdirSync(path.join(process.env.LOCALAPPDATA, 'Packages'), { recursive: true });
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.NO_OPEN = '1';
delete process.env.MOCK;
delete process.env.ACCOUNTS_DIR;
const { start } = await import('./index.js');

let server;
let port;

before(async () => {
  server = await start({ port: 0, host: '127.0.0.1', scanner: false, desktopSync: false, accountSync: false, openBrowser: false });
  port = server.address().port;
});
after(() => new Promise((resolve) => {
  server.close(() => { fs.rmSync(sandbox, { recursive: true, force: true }); resolve(); });
  server.closeAllConnections?.();
}));

function call(method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || 'null') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('manual Desktop sync is answered by the worker thread with a result or an error, never a hang', async () => {
  const initial = await call('GET', '/api/chats/sync-status');
  assert.equal(initial.status, 200);
  assert.equal(initial.json.lastRun, null);

  // The sandbox has no Claude Desktop profiles, so the sync reports that instead of running. A Mac just has nothing to do.
  const synced = await call('POST', '/api/chats/sync-desktop');
  if (process.platform === 'darwin') {
    assert.deepEqual([synced.status, synced.json.copied], [200, {}]);
    return;
  }
  assert.equal(synced.status, 409);
  assert.equal(typeof synced.json.error, 'string');
  assert.ok(synced.json.error.length > 0);

  const later = await call('GET', '/api/chats/sync-status');
  assert.equal(later.status, 200);
  assert.equal(later.json.lastRun, null);
  assert.equal(later.json.lastError, synced.json.error);
});

test('a window restart answers with a reason when there is no such window', async () => {
  const restarted = await call('POST', '/api/accounts/personal/restart-desktop');
  assert.equal(restarted.status, 409);
  assert.ok(restarted.json.error.length > 0);
  assert.equal((await call('POST', '/api/accounts/nobody/restart-desktop')).status, 404);
});
