import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';

import { jpegToAvifOriginal } from '../../../src/image/avif-original.js';
import type * as SharpModule from '../../../src/image/sharp.js';

// every image the code opens has an HDR gain map: a JPEG of the tests cannot carry one
vi.mock('../../../src/image/sharp.js', async importOriginal => {
  const module = await importOriginal<typeof SharpModule>();
  return {
    ...module,
    openImage: (
      file: string,
      options?: Parameters<typeof module.openImage>[1]
    ): ReturnType<typeof module.openImage> => {
      const image = module.openImage(file, options);
      const metadata = image.metadata.bind(image) as () => Promise<Awaited<ReturnType<typeof image.metadata>>>;
      (image as { metadata: unknown }).metadata = async (): Promise<object> => ({
        ...(await metadata()),
        gainMap: { image: Buffer.alloc(1) }
      });
      return image;
    }
  };
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  delete process.env['FAKE_AVIFENC'];
});

const photo = async (name: string, width = 480, height = 320): Promise<string> => {
  const file = path.join(dir, name);
  await sharp({
    create: { width, height, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 40 } }
  })
    .jpeg({ quality: 95 })
    .toFile(file);
  return file;
};

describe('a JPEG with a gain map (ORIGINAL_AVIF_HDR)', () => {
  test('is replaced by the AVIF of avifenc when that is 30% smaller', async () => {
    const file = await photo('ok.jpg');
    expect(await jpegToAvifOriginal(file)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('tiny');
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

  test('is kept as uploaded when avifenc fails', async () => {
    process.env['FAKE_AVIFENC'] = 'fail';
    const file = await photo('fail.jpg');
    const before = fs.readFileSync(file);
    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  test('is kept as uploaded when it is over the pixel budget: avifenc does not reduce', async () => {
    const file = await photo('large.jpg', 6000, 4000);
    const before = fs.readFileSync(file);
    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  }, 60000);
});
