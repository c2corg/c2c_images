import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp, { type Sharp } from 'sharp';
import { afterAll, describe, expect, test } from 'vitest';

import { describeOriginal, reduceOriginal, storedSize, storedSizeAsStored } from '../../../src/image/original.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'original-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// an image of that size, small whatever its size
const image = async (
  name: string,
  width: number,
  height: number,
  transform = (s: Sharp): Sharp => s
): Promise<string> => {
  const file = path.join(dir, name);
  await transform(sharp({ create: { width, height, channels: 3, background: '#c86432' } })).toFile(file);
  return file;
};

describe('storedSize', () => {
  // the table of c2corg/c2c_images#1264, to a pixel: the sides are rounded down, to stay under the budget
  test.each([
    // [width, height, stored]
    [4080, 3072, undefined], // 12 MP phone photo: the floor of 4096 x 3072 keeps it
    [3072, 4080, undefined], // and its portrait
    [4032, 3024, undefined],
    [3024, 4032, undefined],
    [4000, 3000, undefined],
    [1200, 800, undefined],
    [5712, 4284, { width: 4096, height: 3072 }], // 24 MP phone photo
    [8160, 6144, { width: 4087, height: 3078 }], // 50 MP mode
    [6000, 4000, { width: 4608, height: 3072 }], // camera 3:2: a height of 3072 px
    [4000, 6000, { width: 2896, height: 4344 }], // its portrait: the floor
    [5760, 3240, { width: 5461, height: 3072 }], // 16:9
    [8000, 4000, { width: 6144, height: 3072 }], // 2:1
    [12000, 4000, { width: 7745, height: 2581 }], // panorama 3:1: the ceiling of 20 MP
    [12000, 2000, { width: 10954, height: 1825 }], // panorama 6:1
    [3000, 9000, { width: 2048, height: 6144 }] // vertical panorama: the floor
  ])('%i x %i', (width, height, stored) => {
    expect(storedSize({ width, height })).toEqual(stored);
  });

  test('keeps the panoramas under 20 megapixels whatever their ratio', () => {
    const { width, height } = storedSize({ width: 36000, height: 3000 }) ?? { width: 0, height: 0 };
    expect(width * height).toBeLessThanOrEqual(20_000_000);
    expect(width / height).toBeCloseTo(12, 1);
  });

  test('stays under the budget when a side is clamped to one pixel', () => {
    expect(storedSize({ width: 1, height: 14_000_000 })).toEqual({ width: 1, height: 12_582_912 });
    expect(storedSize({ width: 30_000_000, height: 1 })).toEqual({ width: 20_000_000, height: 1 });
  });

  test('keeps the ratio and never enlarges', () => {
    const shapes: [number, number][] = [
      [9000, 6000],
      [6000, 9000],
      [7000, 7000],
      [10000, 3333]
    ];
    for (const [width, height] of shapes) {
      const size = storedSize({ width, height });
      expect(size).toBeDefined();
      expect(size!.width).toBeLessThan(width);
      expect(size!.height).toBeLessThan(height);
      expect(size!.width / size!.height).toBeCloseTo(width / height, 2);
    }
  });
});

describe('storedSizeAsStored', () => {
  test('gives the size as stored of an image turned by its EXIF orientation', () => {
    // stored 6000 x 4000, displayed as a portrait of 4000 x 6000
    expect(storedSizeAsStored({ width: 6000, height: 4000 }, true)).toEqual({ width: 4344, height: 2896 });
    expect(storedSizeAsStored({ width: 6000, height: 4000 }, false)).toEqual({ width: 4608, height: 3072 });
    expect(storedSizeAsStored({ width: 4080, height: 3072 }, true)).toBeUndefined();
  });
});

describe('reduceOriginal', () => {
  test('reduces a JPEG over the limits, keeping its orientation and colour profile', async () => {
    const file = await image('large.jpg', 6000, 4000, s =>
      s.withMetadata({ orientation: 6 }).withIccProfile('p3').jpeg({ quality: 95 })
    );

    await reduceOriginal(file, '.jpg');

    const { format, width, height, orientation, icc } = await sharp(file).metadata();
    expect({ format, width, height, orientation }).toEqual({
      format: 'jpeg',
      width: 4344,
      height: 2896,
      orientation: 6
    });
    expect(icc).toBeDefined();
    // as displayed: turned by the orientation
    expect(await describeOriginal(file)).toEqual({ width: 2896, height: 4344, size: fs.statSync(file).size });
  });

  test('keeps PNG as PNG', async () => {
    const file = await image('large.png', 2000, 6000, s => s.png());
    await reduceOriginal(file, '.png');
    const { format, width, height } = await sharp(file).metadata();
    expect({ format, width, height }).toEqual({ format: 'png', width: 2000, height: 6000 });

    const larger = await image('larger.png', 3000, 9000, s => s.png());
    await reduceOriginal(larger, '.png');
    const reduced = await sharp(larger).metadata();
    expect({ format: reduced.format, width: reduced.width, height: reduced.height }).toEqual({
      format: 'png',
      width: 2048,
      height: 6144
    });
  });

  test('keeps the files under the limits, and the GIF, as they are', async () => {
    const small = await image('small.jpg', 3072, 2304, s => s.jpeg());
    const gif = await image('large.gif', 4000, 3000, s => s.gif());
    const before = [fs.readFileSync(small), fs.readFileSync(gif)];

    await reduceOriginal(small, '.jpg');
    await reduceOriginal(gif, '.gif');

    expect([fs.readFileSync(small), fs.readFileSync(gif)]).toEqual(before);
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.reduced'))).toEqual([]);
  });
});
