import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, describe, expect, test, vi } from 'vitest';

import { jpegToAvifOriginal } from '../../../src/image/avif-original.js';
import { avifHasGainMap } from '../../../src/image/gainmap.js';
import { createThumbnail } from '../../../src/image/thumbnails.js';

// the JPEG originals with the HDR BI thumbnail; the config is read at import, after the setup file of the project
vi.hoisted(() => {
  process.env['ORIGINAL_AVIF'] = '0';
  process.env['ORIGINAL_AVIF_HDR'] = '1';
});

vi.mock('../../../src/image/sharp.js', async importOriginal =>
  (await import('../../helpers/gain-map-mock.js')).withGainMap(importOriginal)
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-jpeg-test-'));
const log = path.join(dir, 'tools.log');
afterAll(() => {
  delete process.env['FAKE_LOG'];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a JPEG with a gain map, with ORIGINAL_AVIF_HDR but not ORIGINAL_AVIF', () => {
  test('stays the JPEG original, and its BI AVIF thumbnail is composed with the gain map', async () => {
    const file = path.join(dir, 'photo.jpg');
    await sharp({ create: { width: 480, height: 320, channels: 3, background: '#808080' } })
      .jpeg()
      .toFile(file);
    const before = fs.readFileSync(file);
    process.env['FAKE_LOG'] = log;

    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(log)).toBe(false);

    await createThumbnail(dir, 'photo.jpg', { suffix: 'BI', width: 200, height: 200, fit: 'inside' }, '.avif');
    expect(fs.readFileSync(log, 'utf8').trim()).toBe('compose');
    expect(await avifHasGainMap(path.join(dir, 'photoBI.avif'))).toBe(true);
  });
});
