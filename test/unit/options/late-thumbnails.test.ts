import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { waitForBackground } from '../../../src/background.js';
import { THUMBNAILS_PUBLISH_DELAY } from '../../../src/config.js';
import { app } from '../../../src/http/app.js';
import type * as thumbnails from '../../../src/image/thumbnails.js';
import { modernThumbnailKeys } from '../../../src/image/thumbnails.js';
import { activeStorage, incomingStorage, tempStorage } from '../../../src/storage/storage.js';

// the renders end later than they are asked to: busy encoders, a large image
const render = vi.hoisted(() => ({ delay: 0 }));
vi.mock('../../../src/image/thumbnails.js', async importOriginal => {
  const actual = await importOriginal<typeof thumbnails>();
  return {
    ...actual,
    createThumbnails: async (file: string): Promise<{ allRendered: Promise<void[]> }> => {
      const { allRendered } = await actual.createThumbnails(file);
      return {
        allRendered: allRendered.then(async rendered => {
          await new Promise(resolve => setTimeout(resolve, render.delay));
          return rendered;
        })
      };
    }
  };
});

describe('modern thumbnails rendered after the grace period of /publish', () => {
  test('go to the active storage, not to the incoming one', async () => {
    render.delay = THUMBNAILS_PUBLISH_DELAY + 2000;
    const response = await request(app).post('/upload').attach('file', 'test/data/violin.jpg');
    expect(response.status).toBe(200);
    const { filename: key } = JSON.parse(response.text) as { filename: string };

    // published at once, the modern thumbnails are not there: the retry of /publish finds none either
    const published = await request(app).post('/publish').send({ secret: 'my secret', filename: key });
    expect(published.status).toBe(200);
    expect(await activeStorage.exists(key)).toBe(true);
    for (const resizedKey of modernThumbnailKeys(key)) {
      expect(await activeStorage.exists(resizedKey)).toBe(false);
    }

    await vi.waitFor(
      async () => {
        for (const resizedKey of modernThumbnailKeys(key)) {
          expect(await activeStorage.exists(resizedKey)).toBe(true);
        }
      },
      { timeout: 15_000, interval: 500 }
    );
    for (const resizedKey of modernThumbnailKeys(key)) {
      expect(await incomingStorage.exists(resizedKey)).toBe(false);
    }
  }, 30_000);
});

// what the shutdown waits for
describe('background work', () => {
  const upload = async (): Promise<string> => {
    const response = await request(app).post('/upload').attach('file', 'test/data/violin.jpg');
    expect(response.status).toBe(200);
    return (JSON.parse(response.text) as { filename: string }).filename;
  };
  const allIn = async (storage: typeof activeStorage, keys: string[]): Promise<boolean> =>
    (await Promise.all(keys.map(async key => storage.exists(key)))).every(Boolean);

  test('the late thumbnails of an upload and of a rotation are waited for', async () => {
    render.delay = 1000;
    const key = await upload();
    expect(await allIn(incomingStorage, modernThumbnailKeys(key))).toBe(false);
    await waitForBackground(15_000);
    expect(await allIn(incomingStorage, modernThumbnailKeys(key))).toBe(true);

    await request(app).post('/publish').send({ secret: 'my secret', filename: key });
    const rotated = await request(app).post('/rotate').send({ secret: 'my secret', filename: key });
    expect(rotated.status).toBe(200);
    const { filename: newKey } = JSON.parse(rotated.text) as { filename: string };
    await waitForBackground(15_000);
    expect(await allIn(activeStorage, modernThumbnailKeys(newKey))).toBe(true);
  }, 30_000);

  test('after a failed transfer, the other ones are still waited for', async () => {
    render.delay = 0;
    const move = tempStorage.move.bind(tempStorage);
    let failed: string | undefined;
    // the first modern thumbnail cannot be stored, the others take some time
    const spy = vi.spyOn(tempStorage, 'move').mockImplementation(async (file, destination) => {
      if (!/\.(avif|webp)$/.test(file)) {
        return move(file, destination);
      }
      if (!failed) {
        failed = file;
        throw new Error('storage');
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
      return move(file, destination);
    });
    try {
      const key = await upload();
      await waitForBackground(15_000);
      const others = modernThumbnailKeys(key).filter(resizedKey => resizedKey !== failed);
      expect(others.length).toBeGreaterThan(0);
      expect(await allIn(incomingStorage, others)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  test('the delayed retry of /publish is waited for', async () => {
    render.delay = 0;
    const key = await upload();
    await waitForBackground(15_000);
    // a thumbnail that arrives in the incoming storage after /publish looked for it
    const [late] = modernThumbnailKeys(key) as [string];
    await incomingStorage.move(late, tempStorage);

    await request(app).post('/publish').send({ secret: 'my secret', filename: key });
    await tempStorage.move(late, incomingStorage);
    expect(await activeStorage.exists(late)).toBe(false);
    await waitForBackground(THUMBNAILS_PUBLISH_DELAY + 5000);
    expect(await activeStorage.exists(late)).toBe(true);
  }, 30_000);
});
