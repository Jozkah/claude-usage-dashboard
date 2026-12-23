import { execFile } from 'node:child_process';

const TIMEOUT_MS = 3000;
const NOT_FOUND = 44;
const LONGEST_LINE = 4000; // `security -i` cuts off what is longer than 4095

/** @typedef {(args: string[], input?: string) => Promise<string>} RunSecurity */
/** @type {RunSecurity} */
const runSecurity = (args, input) => new Promise((resolve, reject) => {
  const child = execFile('security', args, { encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL' }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  child.stdin?.on('error', () => { /* it ended early, and says so itself */ }).end(input);
});

/**
 * One JSON entry of the macOS Keychain. Uses the program that Claude Code uses too: before any other one may read or
 * change an entry, macOS asks the person.
 * @param {string} service @param {string} account @param {RunSecurity} [security]
 * @returns {import('./login-renewal.js').LoginPlace}
 */
export function keychainEntry(service, account, security = runSecurity) {
  async function read() {
    try { return (await security(['find-generic-password', '-a', account, '-s', service, '-w'])).trim(); }
    catch (error) {
      if (error.code === NOT_FOUND) return null;
      throw error;
    }
  }
  return {
    name: `the Keychain entry "${service}"`,
    read,
    canSave: async () => true, // what could be read can be changed
    async save(json) {
      // With any other character in it, `security` prints the whole entry as hex, and Claude Code finds no login.
      const text = json.replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
      const hex = Buffer.from(text).toString('hex');
      const line = `add-generic-password -U -a "${account}" -s "${service}" -X "${hex}"\n`;
      // Other programs of this person can see a command line, so the login only goes there when there is no other way.
      if (line.length <= LONGEST_LINE) await security(['-i'], line);
      else await security(['add-generic-password', '-U', '-a', account, '-s', service, '-X', hex]);
      if (await read() !== text) throw new Error('The Keychain did not keep it.');
    },
  };
}
