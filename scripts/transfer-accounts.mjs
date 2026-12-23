import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportAccountManifest, importAccountManifest } from '../server/account-transfer.js';
import { localAccounts } from '../server/account-utils.js';
import { createBackup, writeFileAtomic } from '../server/sync-support.js';

const [action, file] = process.argv.slice(2);
if (!['export', 'import'].includes(action) || !file) {
  console.error('Usage: node scripts/transfer-accounts.mjs export|import <manifest.json>');
  process.exit(1);
}
const home = os.homedir();
const config = path.join(process.env.DATA_DIR || home, '.claude-usage-dashboard.json');
const existing = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')).accounts : localAccounts(home);

if (action === 'export') {
  const manifest = exportAccountManifest(existing, home);
  writeFileAtomic(path.resolve(file), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Exported ${manifest.accounts.length} account names and folder names; no logins or chats.`);
} else {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  const result = importAccountManifest(manifest, home, existing);
  for (const account of result.added) fs.mkdirSync(account.configDir, { recursive: true });
  if (fs.existsSync(config)) createBackup(config, 'import');
  writeFileAtomic(config, JSON.stringify({ accounts: result.accounts }, null, 2) + '\n');
  console.log(`Imported ${result.added.length} account(s). Sign in to each account on this computer.`);
  if (result.skipped) console.log(`${result.skipped} account(s) were already in the list of this computer.`);
}
