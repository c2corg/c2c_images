import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import { describe, expect, test } from 'vitest';

import { runInBackground, waitForBackground } from '../../../src/background.js';
import { closeServer, shutdown } from '../../../src/http/shutdown.js';

// a server answering after `delay` ms; `received` resolves once a request is in progress (a connection whose request
// is not read yet counts as idle, and closeIdleConnections closes it)
const startServer = async (
  delay: number
): Promise<{ server: http.Server; url: string; received: Promise<unknown> }> => {
  const server = http.createServer((_req, res) => {
    setTimeout(() => res.end('done'), delay);
  });
  const received = once(server, 'request');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, received };
};

describe('closeServer', () => {
  test('closes at once without connections', async () => {
    const { server } = await startServer(0);
    await closeServer(server, 3, 50);
    expect(server.listening).toBe(false);
  });

  test('closes the idle keep-alive connections', async () => {
    const { server, url } = await startServer(0);
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>(resolve => http.get(url, { agent }, res => res.resume().on('end', resolve)));
    await closeServer(server, 3, 50);
    expect(server.listening).toBe(false);
    agent.destroy();
  });

  test('waits for the requests in progress', async () => {
    const { server, url, received } = await startServer(200);
    const response = fetch(url);
    await received;
    await closeServer(server, 10, 50);
    expect(await (await response).text()).toBe('done');
  });

  test('gives up after the attempts, closing the connections', async () => {
    const { server, url, received } = await startServer(5000);
    const response = fetch(url).catch((error: unknown) => error);
    await received;
    await expect(closeServer(server, 3, 50)).rejects.toThrow('Number of pending requests: 1');
    expect(server.listening).toBe(false);
    expect(await response).toBeInstanceOf(Error);
  });
});

const later = async (delay: number, done: () => void): Promise<void> => {
  await sleep(delay);
  done();
};

describe('waitForBackground', () => {
  test('resolves at once without background work', async () => {
    await expect(waitForBackground(0)).resolves.toBeUndefined();
  });

  test('waits for the work, also the one started by it, a failure included', async () => {
    const done: string[] = [];
    runInBackground(
      later(100, () => {
        done.push('first');
        runInBackground(later(100, () => done.push('second')));
      })
    );
    runInBackground(Promise.reject(new Error('expected failure')));
    await waitForBackground(2000, 20);
    expect(done).toStrictEqual(['first', 'second']);
  });

  test('gives up after the timeout', async () => {
    let done = false;
    runInBackground(later(300, () => (done = true)));
    await expect(waitForBackground(60, 20)).rejects.toThrow('Number of pending background tasks: 1');
    expect(done).toBe(false);
    await waitForBackground(2000, 20);
    expect(done).toBe(true);
  });
});

describe('shutdown', () => {
  test('waits for the requests in progress, then for the background work they start', async () => {
    let done = false;
    const server = http.createServer((_req, res) => {
      setTimeout(() => {
        runInBackground(later(200, () => (done = true)));
        res.end('done');
      }, 100);
    });
    const received = once(server, 'request');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const response = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await received;
    await shutdown([server], 2000, 20);
    expect(done).toBe(true);
    expect(await (await response).text()).toBe('done');
  });

  test('ends after the timeout, without rejecting', async () => {
    const { server, url, received } = await startServer(5000);
    const response = fetch(url).catch((error: unknown) => error);
    await received;
    let done = false;
    runInBackground(later(500, () => (done = true)));
    const start = Date.now();
    await shutdown([server], 100, 20);
    expect(Date.now() - start).toBeLessThan(450);
    expect(done).toBe(false);
    expect(await response).toBeInstanceOf(Error);
    await waitForBackground(2000, 20);
  });
});
