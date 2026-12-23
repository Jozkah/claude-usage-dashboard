import test from 'node:test';
import assert from 'node:assert/strict';
import { macDesktopDataDir, macTerminalScript } from './mac-launch.js';

test('macOS Desktop profile data directories stay separate', () => {
  assert.equal(macDesktopDataDir({ kind: 'personal' }, '/Users/me'),
    '/Users/me/Library/Application Support/Claude');
  assert.equal(macDesktopDataDir({ kind: 'profile', name: 'Work2' }, '/Users/me'),
    '/Users/me/Library/Application Support/ClaudeProfiles/Work2');
});

test('Terminal script quotes config paths and rejects untrusted commands', () => {
  const script = macTerminalScript('claude auth login', "/Users/o'connor/.claude-work");
  assert.match(script, /CLAUDE_CONFIG_DIR='\/Users\/o'\\''connor\/\.claude-work'/);
  // the default folder: Claude Code must not see the variable, also not an inherited one
  assert.match(macTerminalScript('claude', undefined), /\nunset CLAUDE_CONFIG_DIR\nexec claude\n/);
  assert.throws(() => macTerminalScript('claude; rm -rf ~', '/Users/me/.claude'), /Invalid CLI command/);
});
