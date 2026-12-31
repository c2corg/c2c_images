import fs from 'node:fs';
import path from 'node:path';

import sharp from 'sharp';
import request from 'supertest';
import { expect, test, vi } from 'vitest';

import { app } from '../../../src/http/app.js';
import type * as GainMapModule from '../../../src/image/gainmap.js';
import { hdrJpeg } from '../../helpers/hdr-jpeg.js';

vi.mock('../../../src/image/gainmap.js', async importOriginal => ({
  ...(await importOriginal<typeof GainMapModule>()),
  turnedGainMap: async (): Promise<never> => Promise.reject(new Error('Broken gain map.'))
}));

test('a gain map that cannot be kept: the upload succeeds, as an SDR photo', async () => {
  const response = await request(app)
    .post('/upload')
    .attach('file', await hdrJpeg({ orientation: 6 }), 'hdr.jpg');
  expect(response.status).toBe(200);
  const stored = path.join(process.env['INCOMING_FOLDER'] ?? '', (response.body as { filename: string }).filename);
  const { width, height, gainMap } = await sharp(stored).metadata();
  expect([width, height]).toEqual([240, 320]);
  expect(gainMap).toBeUndefined();
  expect(fs.readdirSync(path.dirname(stored)).filter(name => name.endsWith('.gainmap'))).toEqual([]);
});
