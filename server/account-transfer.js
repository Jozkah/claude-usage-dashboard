import path from 'node:path';
import { expandHome, normalizeAccounts, uniqueIds } from './account-utils.js';

const safeParts = (folder) => {
  if (typeof folder !== 'string' || !folder || folder.startsWith('/') || /^[a-z]:/i.test(folder)) {
    throw new Error('Account folder must be relative to your home directory.');
  }
  const parts = folder.split(/[\\/]/);
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Account folder contains an invalid path component.');
  }
  return parts;
};

export function exportAccountManifest(accounts, home, pathModule = path) {
  const result = [];
  for (const account of accounts) {
    const relative = pathModule.relative(home, pathModule.resolve(expandHome(account.configDir, home)));
    const parts = safeParts(relative);
    result.push({ id: account.id, name: account.name, folder: parts.join('/'),
      ...(account.provider ? { provider: account.provider } : {}),
      ...(account.seatTier ? { seatTier: account.seatTier } : {}) });
  }
  return { version: 1, accounts: result };
}

export function importAccountManifest(manifest, home, existing = [], pathModule = path) {
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.accounts)) {
    throw new Error('Unsupported account manifest.');
  }
  const incoming = manifest.accounts.map((account) => ({
    id: account.id, name: account.name,
    configDir: pathModule.join(home, ...safeParts(account.folder)),
    ...(account.provider ? { provider: account.provider } : {}),
    ...(account.seatTier ? { seatTier: account.seatTier } : {}),
  }));
  const normalized = normalizeAccounts(incoming);
  if (normalized.dropped.length || normalized.accounts.length !== incoming.length) {
    throw new Error('Account manifest contains invalid or duplicate accounts.');
  }
  // The folder makes an account; ids are only names that a second computer may have given to another folder.
  const folder = (account) => {
    const resolved = pathModule.resolve(expandHome(account.configDir, home));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const known = new Set(existing.map(folder));
  const added = normalized.accounts.filter((account) => { const own = folder(account); return !known.has(own) && known.add(own); });
  return { accounts: uniqueIds([...existing, ...added]), added, skipped: normalized.accounts.length - added.length };
}
