import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';

import { jpegToAvifOriginal, savesEnough } from '../../../src/image/avif-original.js';
import { avifHasGainMap } from '../../../src/image/gainmap.js';
import { createThumbnail } from '../../../src/image/thumbnails.js';

vi.mock('../../../src/image/sharp.js', async importOriginal =>
  (await import('../../helpers/gain-map-mock.js')).withGainMap(importOriginal)
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-test-'));
const log = path.join(dir, 'tools.log');
const argsLog = path.join(dir, 'args.log');
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  delete process.env['FAKE_AVIFENC'];
  delete process.env['FAKE_LOG'];
  delete process.env['FAKE_ARGS_LOG'];
  fs.rmSync(log, { force: true });
  fs.rmSync(argsLog, { force: true });
});

// the tools that ran: `--ignore-xmp` for avifenc, `compose` for the helper
const tools = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);

const args = (): string => fs.readFileSync(argsLog, 'utf8').trim();

const photo = async (name: string, width = 480, height = 320, orientation = 1): Promise<string> => {
  const file = path.join(dir, name);
  process.env['FAKE_LOG'] = log;
  process.env['FAKE_ARGS_LOG'] = argsLog;
  await sharp({
    create: { width, height, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 40 } }
  })
    .withMetadata({ orientation })
    .jpeg({ quality: 95 })
    .toFile(file);
  return file;
};

const format = async (file: string): Promise<string | undefined> => (await sharp(file).metadata()).format;

describe('a JPEG with a gain map (ORIGINAL_AVIF_HDR)', () => {
  test('is replaced by the AVIF of avifenc when that is 30% smaller', async () => {
    const file = await photo('ok.jpg');
    expect(await jpegToAvifOriginal(file)).toBe(true);
    expect(fs.readFileSync(file).subarray(4, 8).toString()).toBe('ftyp');
    expect(tools()).toEqual(['--ignore-xmp']);
    // ORIGINAL_AVIF_HDR_QUALITY, the quality of the gain map, HDR_ORIGINAL_SPEED, and the tuning of sharp
    expect(args()).toContain('-q 80 --qgain-map 60 -s 8 ');
    expect(args()).toContain(' -a color:tune=iq -- ');
    expect(fs.existsSync(`${file}.avif`)).toBe(false);
  });

  test('is kept as uploaded when the AVIF is not smaller enough', async () => {
    process.env['FAKE_AVIFENC'] = 'big';
    const file = await photo('big.jpg');
    const before = fs.readFileSync(file);
    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(`${file}.avif`)).toBe(false);
  });

  // no second heavy encoding as an SDR AVIF: the JPEG has its gain map
  test('is kept as uploaded when avifenc fails', async () => {
    process.env['FAKE_AVIFENC'] = 'fail';
    const file = await photo('fail.jpg');
    const before = fs.readFileSync(file);
    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(`${file}.avif`)).toBe(false);
  });

  test('is kept as uploaded when the AVIF written has no gain map', async () => {
    process.env['FAKE_AVIFENC'] = 'sdr';
    const file = await photo('sdr.jpg');
    const before = fs.readFileSync(file);
    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  test('over the pixel budget: reduced by sharp, encoded by the helper', async () => {
    const file = await photo('large.jpg', 6000, 4000);
    expect(await jpegToAvifOriginal(file)).toBe(true);
    expect(fs.readFileSync(file).subarray(4, 8).toString()).toBe('ftyp');
    expect(tools()).toEqual(['compose']);
    // ORIGINAL_AVIF_HDR_QUALITY, the quality of the gain map and HDR_ORIGINAL_SPEED
    expect(args()).toMatch(/ 80 60 8$/);
    // the temporary images of the helper are removed
    expect(fs.readdirSync(dir).filter(name => name.startsWith('large.jpg'))).toEqual(['large.jpg']);
  }, 60_000);

  test('turned by its EXIF orientation: upright by sharp, encoded by the helper (avifenc would add a rotation)', async () => {
    const file = await photo('turned.jpg', 480, 320, 6);
    expect(await jpegToAvifOriginal(file)).toBe(true);
    expect(tools()).toEqual(['compose']);
  });

  // reduced afterwards, as any JPEG (reduceOriginal)
  test('over the budget, with a failing helper: kept as uploaded', async () => {
    process.env['FAKE_AVIFENC'] = 'fail';
    const file = await photo('large-fail.jpg', 6000, 4000);
    const before = fs.readFileSync(file);
    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  }, 60_000);
});

describe('the BI thumbnail of a photo with a gain map', () => {
  const thumbnail = async (name: string, fit: 'inside' | 'cover'): Promise<void> => {
    await photo(name);
    await createThumbnail(dir, name, { suffix: 'BI', width: 200, height: 200, fit }, '.avif');
  };

  test('is composed with the gain map when the base is not cropped', async () => {
    await thumbnail('inside.jpg', 'inside');
    expect(tools()).toEqual(['compose']);
    // at AVIF_QUALITY and the speed of AVIF_EFFORT, not those of the originals
    expect(args()).toMatch(/ 55 60 6$/);
    // not the SDR thumbnail that createThumbnail falls back to when the composition fails
    expect(await avifHasGainMap(path.join(dir, 'insideBI.avif'))).toBe(true);
  });

  test('is the SDR thumbnail when the base is cropped (the gain map would not match)', async () => {
    await thumbnail('cover.jpg', 'cover');
    expect(tools()).toEqual([]);
    expect(await format(path.join(dir, 'coverBI.avif'))).toBe('heif');
  });
});

describe('the 30 % rule', () => {
  test('keeps the exact boundary: 70 % of the JPEG is enough', () => {
    expect(savesEnough(63_000, 90_000)).toBe(true);
    expect(savesEnough(63_001, 90_000)).toBe(false);
  });
});
