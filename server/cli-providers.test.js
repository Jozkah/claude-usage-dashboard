import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CLI_PROVIDERS, folderVariable } from './cli-providers.js';

test('each tool is pointed at the folder of the account', () => {
  const home = path.resolve('/home/me');
  const at = (...names) => path.join(home, ...names);
  assert.deepEqual(folderVariable(null, at('.claude-work'), home), { name: 'CLAUDE_CONFIG_DIR', value: at('.claude-work') });
  // Claude Code keeps the settings of its default folder next to it, unless the variable names that folder.
  assert.deepEqual(folderVariable(null, at('.claude'), home), { name: 'CLAUDE_CONFIG_DIR', value: undefined });
  assert.deepEqual(folderVariable(CLI_PROVIDERS.codex, at('.codex-work'), home), { name: 'CODEX_HOME', value: at('.codex-work') });
  // OpenCode has no variable for its folder, only for the one above it.
  assert.deepEqual(folderVariable(CLI_PROVIDERS.opencode, at('work', 'opencode'), home), { name: 'XDG_DATA_HOME', value: at('work') });
  assert.deepEqual(folderVariable(CLI_PROVIDERS.opencode, at('.local', 'share', 'opencode'), home), { name: 'XDG_DATA_HOME', value: undefined });
  assert.throws(() => folderVariable(CLI_PROVIDERS.opencode, at('opencode-work'), home), /named "opencode"/);
});
