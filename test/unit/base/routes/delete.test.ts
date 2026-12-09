import { randomInt } from 'node:crypto';

import request from 'supertest';
import { describe, expect, test } from 'vitest';

import { app } from '../../../../src/http/app.js';
import { generateUniqueKeyPrefix } from '../../../../src/http/utils.js';
import { activeStorage } from '../../../../src/storage/storage.js';

describe('POST /delete', () => {
  test('requires api secret', async () => {
    const response = await request(app).post('/delete').send({ secret: 'bad secret' });
    expect(response.text).toBe('Bad secret key.');
    expect(response.status).toBe(403);
  });

  test('requires filenames', async () => {
    const response = await request(app).post('/delete').send({ secret: 'my secret' });
    expect(response.text).toBe('Bad parameter filenames: Required.');
    expect(response.status).toBe(400);
  });

  test('deletes one file', async () => {
    const key = generateUniqueKeyPrefix();
    await activeStorage.put(`${key}.jpg`, 'test/data/violin.jpg');
    await activeStorage.put(`${key}SI.jpg`, 'test/data/violin.jpg');
    const response = await request(app)
      .post('/delete')
      .send({ secret: 'my secret', filenames: `${key}.jpg` });
    expect(JSON.parse(response.text)).toEqual({ success: true });
    expect(response.status).toBe(200);
    expect(await activeStorage.exists(`${key}.jpg`)).toBe(false);
    expect(await activeStorage.exists(`${key}SI.jpg`)).toBe(false);
  });

  test('refuses a thumbnail key', async () => {
    const key = generateUniqueKeyPrefix();
    await activeStorage.put(`${key}MI.jpg`, 'test/data/violin.jpg');
    const response = await request(app)
      .post('/delete')
      .send({ secret: 'my secret', filenames: `${key}MI.jpg` });
    expect(response.status).toBe(400);
    expect(await activeStorage.exists(`${key}MI.jpg`)).toBe(true);
  });

  test('deletes several files', async () => {
    const key1 = generateUniqueKeyPrefix();
    const key2 = generateUniqueKeyPrefix();
    await activeStorage.put(`${key1}.jpg`, 'test/data/violin.jpg');
    await activeStorage.put(`${key2}.jpg`, 'test/data/violin.jpg');
    const response = await request(app)
      .post('/delete')
      .send({ secret: 'my secret', filenames: [`${key1}.jpg`, `${key2}.jpg`] });
    expect(JSON.parse(response.text)).toEqual({ success: true });
    expect(response.status).toBe(200);
    expect(await activeStorage.exists(`${key1}.jpg`)).toBe(false);
    expect(await activeStorage.exists(`${key2}.jpg`)).toBe(false);
  });

  // as v6_api sends it: form encoded, `filenames` repeated, keys of v6_images
  test('deletes v6_images files, form encoded', async () => {
    // short random parts, as in most v6_images keys; unique, the local storage outlives a run
    const seconds = Math.floor(Date.now() / 1000);
    const keys = [`${seconds}_${randomInt(100000)}`, `${seconds}_${randomInt(10)}`];
    for (const key of keys) {
      await activeStorage.put(`${key}.jpg`, 'test/data/violin.jpg');
      await activeStorage.put(`${key}BI.jpg`, 'test/data/violin.jpg');
    }
    const response = await request(app)
      .post('/delete')
      .type('form')
      .send(`secret=my+secret&filenames=${keys[0]}.jpg&filenames=${keys[1]}.jpg`);
    expect(JSON.parse(response.text)).toEqual({ success: true });
    expect(response.status).toBe(200);
    for (const key of keys) {
      expect(await activeStorage.exists(`${key}.jpg`)).toBe(false);
      expect(await activeStorage.exists(`${key}BI.jpg`)).toBe(false);
    }
  });

  // as v6_images: the archives of a document may list files that no longer exist
  test('deletes the existing files when some are missing', async () => {
    const key = generateUniqueKeyPrefix();
    await activeStorage.put(`${key}.jpg`, 'test/data/violin.jpg');
    const response = await request(app)
      .post('/delete')
      .type('form')
      .send(`secret=my+secret&filenames=1588000000_404.jpg&filenames=${key}.jpg`);
    expect(JSON.parse(response.text)).toEqual({ success: true });
    expect(response.status).toBe(200);
    expect(await activeStorage.exists(`${key}.jpg`)).toBe(false);
  });
});
