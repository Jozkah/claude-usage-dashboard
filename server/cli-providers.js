import os from 'node:os';
import path from 'node:path';

/**
 * Providers whose usage is read from a CLI's own login folder (not Claude Code). They report usage only:
 * chats, skills and plugins sync belong to Claude Code accounts.
 */
export const CLI_PROVIDERS = {
  codex: { label: 'Codex', command: 'codex', login: 'codex login', env: 'CODEX_HOME', folder: /^\.codex[\w-]*$/, example: '~/.codex-work' },
  grok: { label: 'Grok Build', command: 'grok', login: 'grok login', env: 'GROK_HOME', folder: /^\.grok[\w-]*$/, example: '~/.grok-work' },
  // OpenCode's folder is its data directory (opencode.db, auth.json), always <XDG_DATA_HOME>/opencode.
  opencode: { label: 'OpenCode', command: 'opencode', login: 'opencode auth login', env: 'XDG_DATA_HOME', folder: /^opencode[\w-]*$/, example: '~/.local/share/opencode' },
  // Cursor keeps no readable login: it is read with an API key from the server's environment (see cursor.js).
  cursor: { label: 'Grok Build desktop', command: null, login: null, env: null, folder: /^\.cursor[\w-]*$/, example: '~/.cursor-work' },
};

export const isCliProvider = (provider) => typeof provider === 'string' && Object.hasOwn(CLI_PROVIDERS, provider);
/** Claude Code accounts are the ones without a CLI provider. */
export const isClaudeAccount = (account) => !isCliProvider(account && account.provider);

/** Claude Code prefers each of these over the login in the folder of the account. */
const OTHER_CLAUDE_LOGINS = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined };

/**
 * The environment variables that make a tool work as an account, from the folder of that account. Undefined ones have to be
 * unset: the folder is the default one of the tool, or the variable holds another login.
 * @param {{ env: string | null } | null} provider an entry of CLI_PROVIDERS; null for Claude Code
 * @returns {Record<string, string | undefined>}
 */
export function accountVariables(provider, configDir, home = os.homedir()) {
  const dir = path.resolve(configDir);
  // Claude Code keeps the settings of its default folder outside of it, unless the variable names that folder.
  if (!provider) return { ...OTHER_CLAUDE_LOGINS, CLAUDE_CONFIG_DIR: dir === path.join(home, '.claude') ? undefined : dir };
  if (provider !== CLI_PROVIDERS.opencode) return { [String(provider.env)]: dir };
  if (path.basename(dir) !== 'opencode') throw new Error('OpenCode only works with a folder that is itself named "opencode".');
  return { XDG_DATA_HOME: dir === path.join(home, '.local', 'share', 'opencode') ? undefined : path.dirname(dir) };
}
