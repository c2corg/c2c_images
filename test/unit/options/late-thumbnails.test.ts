import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { THUMBNAILS_PUBLISH_DELAY } from '../../../src/config.js';
import { app } from '../../../src/http/app.js';
import type * as thumbnails from '../../../src/image/thumbnails.js';
import { modernThumbnailKeys } from '../../../src/image/thumbnails.js';
import { activeStorage, incomingStorage } from '../../../src/storage/storage.js';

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
