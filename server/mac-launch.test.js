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
  const script = macTerminalScript('claude auth login', { CLAUDE_CONFIG_DIR: "/Users/o'connor/.claude-work" });
  assert.match(script, /CLAUDE_CONFIG_DIR='\/Users\/o'\\''connor\/\.claude-work'/);
  // Claude Code must not see these variables, also not inherited ones.
  assert.match(macTerminalScript('claude', { CLAUDE_CONFIG_DIR: undefined, ANTHROPIC_API_KEY: undefined }), /\nunset CLAUDE_CONFIG_DIR\nunset ANTHROPIC_API_KEY\nexec claude\n/);
  assert.throws(() => macTerminalScript('claude; rm -rf ~', {}), /Invalid CLI command/);
  assert.throws(() => macTerminalScript('claude', { 'A; rm -rf ~': 'x' }), /Invalid environment variable/);
});
