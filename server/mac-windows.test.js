import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopStartTimes } from './desktop-running.js';
import { routeDesktopSessions } from './session-owner.js';
import { parseMacProcesses } from './mac-windows.js';

const home = '/Users/me';
const support = `${home}/Library/Application Support`;
const app = '/Applications/Claude.app/Contents/MacOS/Claude';
/** What `ps` prints on a Mac with Personal and Work2 open. */
const listing = `    1     0 Wed Dec 23 08:00:01 2026     /sbin/launchd
 1480     1 Wed Dec 23 20:36:56 2026     ${app} --user-data-dir=${support}/ClaudeProfiles/Work2
 1481  1480 Wed Dec 23 20:36:57 2026     /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer) --type=renderer --user-data-dir=${support}/ClaudeProfiles/Work2 --lang=en
 1502  1480 Wed Dec 23 20:40:00 2026     ${support}/ClaudeProfiles/Work2/claude-code/2.1.355/claude.app/Contents/MacOS/claude --output-format stream-json
 1857     1 Thu Dec  3 09:05:07 2026     ${app}
 1900  1857 Wed Dec 23 20:41:00 2026     ${support}/Claude/claude-code/2.1.355/claude.app/Contents/MacOS/claude --output-format stream-json
 1950     1 Wed Dec 23 20:42:00 2026     ${app} --user-data-dir=/tmp/other profile --startup
 2100  2099 Wed Dec 23 20:43:00 2026     /bin/zsh -c ${app} --user-data-dir=${support}/ClaudeProfiles/Third
 2200   501 Wed Dec 23 20:44:00 2026     grep --color ${app}
`;

test('every open Claude on a Mac is known with its profile folder', () => {
  const windows = parseMacProcesses(listing, home).filter(({ profile }) => profile);
  assert.deepEqual(windows.map(({ pid, parent, profile }) => [pid, parent, profile]), [
    [1480, 1, `${support}/ClaudeProfiles/Work2`], [1857, 1, `${support}/Claude`], [1950, 1, '/tmp/other profile'],
  ]);
  assert.equal(windows[0].startedAt, new Date(2026, 11, 23, 20, 36, 56, 999).getTime()); // it was started within this second
  assert.equal(windows[1].startedAt, new Date(2026, 11, 3, 9, 5, 7, 999).getTime());
});

test('on a Mac each profile has the start time of its own window', () => {
  const profiles = { personal: `${support}/Claude`, work2: `${support}/ClaudeProfiles/work2/`, third: `${support}/ClaudeProfiles/Third` };
  const processes = parseMacProcesses(listing, home);
  assert.deepEqual(desktopStartTimes(profiles, { platform: 'darwin', processes }),
    { personal: new Date(2026, 11, 3, 9, 5, 7, 999).getTime(), work2: new Date(2026, 11, 23, 20, 36, 56, 999).getTime(), third: null });
});

test('a chat on a Mac belongs to the account of the window it runs in', () => {
  const accounts = [{ id: 'personal', configDir: `${home}/.claude` }, { id: 'work-2', configDir: `${home}/.claude-work2` }];
  const session = (pid) => ({ pid, id: `chat-${pid}`, state: 'busy', working: true, lastActiveAt: pid });
  const routed = routeDesktopSessions(accounts, [[session(1502), session(1900)], []],
    { personal: `${support}/Claude`, work2: `${support}/ClaudeProfiles/Work2` }, parseMacProcesses(listing, home));
  assert.deepEqual(routed.map((list) => list.map(({ id }) => id)), [['chat-1900'], ['chat-1502']]);
});
