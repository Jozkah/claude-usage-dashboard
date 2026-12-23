import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inAccountWorker } from './account-worker.js';

test('copies on a thread of its own, so the server keeps answering', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-worker-'));
  try {
    const hub = path.join(root, 'hub');
    const fresh = path.join(root, 'fresh');
    for (let i = 0; i < 300; i++) {
      fs.mkdirSync(path.join(hub, 'skills', `s${i}`), { recursive: true });
      fs.writeFileSync(path.join(hub, 'skills', `s${i}`, 'SKILL.md'), 'x');
    }
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 1);
    const options = { stateDir: path.join(root, 'state') };
    const result = await inAccountWorker('all', { accounts: [{ id: 'hub', configDir: hub }, { id: 'fresh', name: 'Fresh', configDir: fresh }], options });
    clearInterval(timer);
    assert.deepEqual([result.hub, result.accounts[0].name, result.accounts[0].setup.skills], ['hub', 'Fresh', 300]);
    assert.ok(turns > 5, `the main thread ran ${turns} times meanwhile`);
    assert.equal((await inAccountWorker('setup', { source: hub, target: fresh, options })).skills, 0);
    await assert.rejects(inAccountWorker('all', { accounts: [{ id: 'hub', configDir: hub }] }), /Add at least two accounts/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
