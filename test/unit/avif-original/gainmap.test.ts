import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, describe, expect, test } from 'vitest';

import { avifHasGainMap, orientAsExif, runAvifTool } from '../../../src/image/gainmap.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gainmap-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const header = (type: string): Buffer =>
  Buffer.concat([Buffer.from('\0\0\0\x10ftypavif\0\0\0\0\0\0\0\x10meta'), Buffer.from(type), Buffer.alloc(4)]);

describe('avifHasGainMap', () => {
  test('finds the tmap item in the meta box', async () => {
    const file = path.join(dir, 'hdr.avif');
    fs.writeFileSync(file, Buffer.concat([header('tmap'), Buffer.from('tmap in the data')]));
    expect(await avifHasGainMap(file)).toBe(true);
  });

  test('is false for an AVIF without it, even when the data has the bytes', async () => {
    const file = path.join(dir, 'sdr.avif');
    fs.writeFileSync(file, Buffer.concat([header('xxxx'), Buffer.from('tmap in the data')]));
    expect(await avifHasGainMap(file)).toBe(false);
  });

  test('is false for a real SDR AVIF', async () => {
    const file = path.join(dir, 'real.avif');
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#fff' } })
      .avif()
      .toFile(file);
    expect(await avifHasGainMap(file)).toBe(false);
  });
});

describe('runAvifTool', () => {
  // not `sh -c`: CodeQL would take every argument list given to runAvifTool for a shell command line
  const node = process.execPath;

  test('runs at most AVIF_TOOL_CONCURRENCY processes at the same time', async () => {
    const start = Date.now();
    await Promise.all([1, 2, 3, 4].map(async () => runAvifTool(node, ['-e', 'setTimeout(() => {}, 300)'])));
    // 4 processes of 0.3 s, 2 at a time
    expect(Date.now() - start).toBeGreaterThanOrEqual(580);
  });

  test('gives the slot back when a process fails', async () => {
    await expect(runAvifTool(node, ['-e', 'process.exit(3)'])).rejects.toThrow();
    await expect(runAvifTool(node, ['-e', 'console.log("ok")'])).resolves.toBe('ok\n');
  });
});

describe('orientAsExif', () => {
  // 3 x 2 pixels, all different: the result must be the one of sharp's own autoOrient
  const raw = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180]);
  const pixels = async (input: Buffer | string): Promise<{ data: Buffer; width: number; height: number }> => {
    const { data, info } = await sharp(input).raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  };

  test.each([2, 3, 4, 5, 6, 7, 8])('orientation %i', async orientation => {
    const plain = await sharp(raw, { raw: { width: 3, height: 2, channels: 3 } })
      .png()
      .toBuffer();
    const expected = await pixels(
      await sharp(plain)
        .withMetadata({ orientation })
        .tiff({ compression: 'none' })
        .toBuffer()
        .then(async tiff => sharp(tiff).autoOrient().png().toBuffer())
    );
    expect(await pixels(await orientAsExif(plain, orientation))).toEqual(expected);
  });
});
