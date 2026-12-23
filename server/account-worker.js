/**
 * Runs the account sync on a thread of its own. A new account is tens of thousands of small files, and the HTTP
 * server would not answer until all of them are copied.
 */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { syncAllAccounts } from './account-sync.js';
import { syncCodeSetup } from './code-setup-sync.js';

const TASKS = {
  all: ({ accounts, options }) => syncAllAccounts(accounts, options),
  setup: ({ source, target, options }) => syncCodeSetup(source, target, options),
};

/**
 * @param {'all' | 'setup'} task
 * @param {{ accounts?: { id: string, name?: string, configDir: string }[], source?: string, target?: string, options?: { stateDir?: string } }} input
 * @returns {Promise<any>} what the task returns; rejects with the message of its error
 */
export function inAccountWorker(task, input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { accountTask: task, input } });
    worker.once('message', ({ result, error }) => { if (error === undefined) resolve(result); else reject(new Error(error)); });
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('The account sync stopped before it was done.'))); // no effect after an answer
  });
}

if (!isMainThread && workerData?.accountTask) {
  try { parentPort.postMessage({ result: TASKS[workerData.accountTask](workerData.input) }); }
  catch (error) { parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
}
