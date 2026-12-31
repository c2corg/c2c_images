import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { waitForBackground } from '../background.js';
import { log } from '../log.js';

/**
 * Closes a server once its requests are done: new connections are refused at once, the idle keep-alive connections
 * closed, and the others given up to `attempts` x `interval` ms to end. Rejects when some remain, after closing them.
 */
export const closeServer = async (server: Server, attempts = 10, interval = 1000): Promise<void> => {
  const getConnections = promisify(server.getConnections.bind(server));
  const closed = promisify(server.close.bind(server))();

  let pending = 0;
  for (let attempt = 0; attempt < attempts; attempt++) {
    server.closeIdleConnections();
    pending = await getConnections();
    if (!pending) {
      break;
    }
    await sleep(interval);
  }

  if (pending) {
    server.closeAllConnections();
    await closed;
    throw new Error(`Number of pending requests: ${pending}`);
  }
  await closed;
};

// under the stop_grace_period of the container (40 s in production), after which Docker kills the process
export const SHUTDOWN_TIMEOUT = 35_000;

/**
 * Closes the servers, then waits for the background work (AVIF thumbnails, retry of /publish), `timeout` ms in all.
 * What is not done by then is logged and lost.
 */
export const shutdown = async (servers: Server[], timeout = SHUTDOWN_TIMEOUT, interval = 1000): Promise<void> => {
  const deadline = Date.now() + timeout;
  const giveUp = (error: unknown): void => log.error('Error in graceful shutdown', error);
  // the requests first: they start their background work before they end
  await Promise.all(
    servers.map(async server => closeServer(server, Math.ceil(timeout / interval), interval).catch(giveUp))
  );
  await waitForBackground(deadline - Date.now()).catch(giveUp);
};
