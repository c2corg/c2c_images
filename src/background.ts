import { setTimeout as sleep } from 'node:timers/promises';

import { log } from './log.js';

// The work that goes on after the answer of a request (AVIF thumbnails, retry of /publish), awaited at shutdown
const pending = new Set<Promise<void>>();

export const runInBackground = (task: Promise<unknown>): void => {
  const tracked: Promise<void> = task
    .then(
      () => undefined,
      (error: unknown) => log.error(error)
    )
    .finally(() => pending.delete(tracked));
  pending.add(tracked);
};

/**
 * Resolves once no background work is left, also the work started in the meantime. Rejects when some remains after
 * `timeout` ms.
 */
export const waitForBackground = async (timeout: number, interval = 100): Promise<void> => {
  for (let waited = 0; pending.size > 0; waited += interval) {
    if (waited >= timeout) {
      throw new Error(`Number of pending background tasks: ${pending.size}`);
    }
    await sleep(interval);
  }
};
