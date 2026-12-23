import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './sync-support.js';

const TIMEOUT_MS = 30_000;
const MARGIN_MS = 60_000;
/** How long a failed renewal is not tried again. A refused login needs a person; a connection is usually back soon. */
const RETRY_MS = { refused: 10 * 60_000, readonly: 10 * 60_000, offline: 60_000 };

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const reasonOf = (body) => [body?.error_description, body?.error?.message, body?.error].find((text) => typeof text === 'string' && text);

const USE_SIGN_IN = 'Use "Sign in for usage" once; usage then updates by itself.';
/** Status of an account whose login does not work: why, and whether a person has to do something about it. */
export function loginTrouble(problem, service, tool) {
  if (problem?.kind === 'offline') return { status: 'error', message: `Could not renew the login (${problem.reason}). Trying again in a minute.` };
  if (problem?.kind === 'readonly') return { status: 'expired', message: `Login expired. It cannot be renewed here because its folder is read-only, so open ${tool} with this account.` };
  if (problem?.reason) return { status: 'expired', message: `${service} rejected the saved login (${problem.reason}). ${USE_SIGN_IN}` };
  return { status: 'expired', message: `Login expired and could not be renewed automatically. ${USE_SIGN_IN}` };
}

/** @typedef {{ fetchImpl?: typeof fetch, now?: () => number, timeout?: number, retryMs?: number, writeFile?: (file: string, text: string) => unknown }} RenewOptions */
/** Where a login is kept. `read` gives null when there is none, and throws when that cannot be told right now.
 * @typedef {{ name: string, read: () => Promise<string | null>, canSave: () => Promise<boolean>, save: (json: string) => unknown }} LoginPlace */

/** @param {string} file @param {RenewOptions['writeFile']} [writeFile] @returns {LoginPlace} */
const loginFile = (file, writeFile = writeFileAtomic) => ({
  name: file,
  read: () => fs.readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return null; throw error; }),
  async canSave() {
    try {
      await fs.access(file, constants.W_OK);
      await fs.access(path.dirname(file), constants.W_OK);
      return true;
    } catch { return false; }
  },
  save: (json) => writeFile(file, json),
});

/**
 * Renews expired logins the way the command-line tool that owns the file does. A refresh token works once and the
 * answer holds the next one, so an answer that is never saved signs the account out. Therefore nothing is asked for
 * when the file cannot be written, and a login that could not be saved is kept here until it can.
 *
 * @template {{ accessToken?: string, refreshToken?: string, expiresAt?: number | null }} Login
 * @param {{ fileName: string, parse: (raw: any) => Login | null, request: (login: Login) => { url: string, body: object },
 *   merge: (raw: any, answer: any, now: number) => any, stringify?: (raw: any) => string, before?: (dir: string) => LoginPlace[] }} tool
 *   `before`: where the tool looks for the login of a folder before it looks into the file
 */
export function createLoginRenewal({ fileName, parse, request, merge, stringify = (raw) => JSON.stringify(raw), before = () => [] }) {
  /** @type {Map<string, Promise<Login | null>>} one renewal at a time per folder */
  const running = new Map();
  /** @type {Map<string, { at: number, kind: 'refused' | 'readonly' | 'offline', reason: string }>} */
  const problems = new Map();
  /** @type {Map<string, { replaces: string | undefined, answer: any, at: number }>} renewed, but not saved yet */
  const unsaved = new Map();

  const readFrom = async (place) => {
    const text = await place.read();
    const raw = text === null ? null : JSON.parse(text);
    const login = raw && parse(raw);
    return login ? { raw, login } : null;
  };

  /** @param {string} dir @param {Login | null | undefined} stale @param {RenewOptions} options */
  async function work(dir, stale, { fetchImpl = fetch, now = Date.now, timeout = TIMEOUT_MS, writeFile }) {
    const usable = (login) => Boolean(login?.accessToken && !(Number(login.expiresAt) > 0 && Number(login.expiresAt) < now() + MARGIN_MS));
    const fail = (kind, reason) => { problems.set(dir, { at: now(), kind, reason }); return null; };
    let place = loginFile(path.join(dir, fileName), writeFile);
    let stored = null;
    for (const first of before(dir)) if (!stored && (stored = await readFrom(first))) place = first;
    stored ??= await readFrom(place);
    if (!stored) return null; // signed out
    if (usable(stored.login) && stored.login.accessToken !== stale?.accessToken) return stored.login; // already renewed

    /** Puts a renewed login where the old one is, unless that is another one by now. The rest of it stays as it is. */
    const save = async (renewed) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await pause(150); // Windows can hold the file open for a moment (virus scanner, the tool itself)
        try {
          const latest = await readFrom(place);
          // An emptied login is not a newer one: Claude Code clears it when its own attempt with the used-up token is refused.
          if (!latest || (latest.login.refreshToken && latest.login.refreshToken !== renewed.replaces)) {
            unsaved.delete(dir);
            return usable(latest?.login) ? latest.login : null;
          }
          const raw = merge(latest.raw, renewed.answer, renewed.at);
          await place.save(stringify(raw));
          unsaved.delete(dir);
          return parse(raw);
        } catch { /* in use: try again */ }
      }
      unsaved.set(dir, renewed);
      console.warn(`Could not save the renewed login to ${place.name}. Trying again with the next check.`);
      return parse(merge(stored.raw, renewed.answer, renewed.at));
    };

    const kept = unsaved.get(dir);
    const pending = kept?.replaces === stored.login.refreshToken ? kept : null;
    const current = pending ? parse(merge(stored.raw, pending.answer, pending.at)) : stored.login;
    if (pending && usable(current)) return save(pending);
    if (!current?.refreshToken) return fail('refused', '');
    if (!(await place.canSave())) return fail('readonly', '');

    const { url, body } = request(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let answer = null;
    /** @type {['refused' | 'offline', string]} */
    let failure = ['offline', 'unexpected answer'];
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal });
      if (res.ok) answer = await res.json();
      else failure = [res.status === 400 || res.status === 401 ? 'refused' : 'offline', reasonOf(await res.json().catch(() => null)) || 'HTTP ' + res.status];
    } catch (error) {
      failure = ['offline', controller.signal.aborted ? 'no answer in time' : error instanceof Error ? error.message : String(error)];
    } finally { clearTimeout(timer); }

    if (typeof answer?.access_token !== 'string' || !answer.access_token) {
      const latest = await readFrom(place).catch(() => null); // the tool may have renewed it itself while we asked
      return usable(latest?.login) && latest.login.accessToken !== stale?.accessToken ? latest.login : fail(...failure);
    }
    problems.delete(dir);
    return save({ replaces: stored.login.refreshToken, answer: { ...pending?.answer, ...answer }, at: now() });
  }

  return {
    /** The login of a folder as it is kept now, or null. Never throws. @param {string} dir @returns {Promise<Login | null>} */
    async read(dir) {
      const folder = path.resolve(dir);
      for (const place of [...before(folder), loginFile(path.join(folder, fileName))]) {
        const stored = await readFrom(place).catch(() => null);
        if (stored) return stored.login;
      }
      return null;
    },
    /**
     * The renewed login, or null when that is not possible; problem() then says why. Never throws.
     * @param {string} dir @param {Login | null | undefined} stale the login that no longer works
     * @param {RenewOptions} [options]
     * @returns {Promise<Login | null>}
     */
    renew(dir, stale, options = {}) {
      const key = path.resolve(dir);
      const active = running.get(key);
      if (active) return active;
      const last = problems.get(key);
      if (last && (options.now ?? Date.now)() - last.at < (options.retryMs ?? RETRY_MS[last.kind])) return Promise.resolve(null);
      const job = work(key, stale, options).catch(() => null).finally(() => running.delete(key));
      running.set(key, job);
      return job;
    },
    /** Why the last renewal failed: the service said no, there was no usable answer, or the file cannot be written. */
    problem(dir) {
      const last = problems.get(path.resolve(dir));
      return last ? { kind: last.kind, reason: last.reason } : null;
    },
  };
}
