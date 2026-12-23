import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CLI_PROVIDERS, accountVariables } from './cli-providers.js';

test('each tool is pointed at the folder of the account, and Claude Code uses the login in it', () => {
  const home = path.resolve('/home/me');
  const at = (...names) => path.join(home, ...names);
  // Claude Code would prefer these over the login of the account, and an API key is billed on its own.
  const noOther = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined };
  assert.deepEqual(accountVariables(null, at('.claude-work'), home), { ...noOther, CLAUDE_CONFIG_DIR: at('.claude-work') });
  // Claude Code keeps the settings of its default folder next to it, unless the variable names that folder.
  assert.deepEqual(accountVariables(null, at('.claude'), home), { ...noOther, CLAUDE_CONFIG_DIR: undefined });
  assert.deepEqual(accountVariables(CLI_PROVIDERS.codex, at('.codex-work'), home), { CODEX_HOME: at('.codex-work') });
  // OpenCode has no variable for its folder, only for the one above it.
  assert.deepEqual(accountVariables(CLI_PROVIDERS.opencode, at('work', 'opencode'), home), { XDG_DATA_HOME: at('work') });
  assert.deepEqual(accountVariables(CLI_PROVIDERS.opencode, at('.local', 'share', 'opencode'), home), { XDG_DATA_HOME: undefined });
  assert.throws(() => accountVariables(CLI_PROVIDERS.opencode, at('opencode-work'), home), /named "opencode"/);
});
