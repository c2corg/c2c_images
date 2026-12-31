import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import request from 'supertest';
import { afterAll, describe, expect, test } from 'vitest';

import { app } from '../../../src/http/app.js';
import { keepGainMap } from '../../../src/image/gainmap-jpeg.js';
import { readMpf } from '../../../src/image/mpf.js';
import { reduceOriginal } from '../../../src/image/original.js';
import { rotateImages } from '../../../src/image/rotate.js';
import { hdrJpeg, QUADRANTS } from '../../helpers/hdr-jpeg.js';

// HDR photos (JPEG with a gain map) that are encoded again stay HDR: real JPEGs with a gain map, read by libultrahdr

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gainmap-jpeg-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const incoming = process.env['INCOMING_FOLDER'] ?? '';
const active = process.env['ACTIVE_FOLDER'] ?? '';

// the level of QUADRANTS closest to the middle of each quadrant of an image, as stored
const quadrants = async (image: string | Buffer): Promise<number[]> => {
  const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
  return [
    [1, 1],
    [3, 1],
    [1, 3],
    [3, 3]
  ].map(([x = 0, y = 0]) => {
    const at = (Math.floor((info.height * y) / 4) * info.width + Math.floor((info.width * x) / 4)) * info.channels;
    const value = data.at(at) ?? 0;
    return QUADRANTS.reduce<number>(
      (best, level) => (Math.abs(level - value) < Math.abs(best - value) ? level : best),
      QUADRANTS[0]
    );
  });
};

// the gain map is half the size of the photo and turned as it: same quadrants
const expectGainMapOf = async (file: string): Promise<{ width: number; height: number }> => {
  const { width, height, gainMap } = await sharp(file).metadata();
  expect(gainMap?.image).toBeDefined();
  const image = gainMap?.image ?? Buffer.alloc(0);
  const gain = await sharp(image).metadata();
  expect([gain.width, gain.height]).toEqual([Math.round(width / 2), Math.round(height / 2)]);
  expect(await quadrants(image)).toEqual(await quadrants(file));
  // the metadata of the source: of the gain map, and of the photo, with the new length of the gain map
  expect(image.toString('latin1')).toContain('hdrgm:GainMapMax="2"');
  const content = fs.readFileSync(file);
  const photo = content.subarray(0, content.length - image.length).toString('latin1');
  expect(photo).toContain(`Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="${image.length}"`);
  // the MPF index points at the gain map (libultrahdr finds it without it; libavif and the browsers do not)
  const mpf = readMpf(content);
  expect(mpf?.entries[0]?.size).toBe(content.length - image.length);
  expect((mpf?.header ?? 0) + (mpf?.entries[1]?.offset ?? 0)).toBe(content.length - image.length);
  return { width, height };
};

const upload = async (jpeg: Buffer): Promise<string> => {
  const response = await request(app).post('/upload').attach('file', jpeg, 'hdr.jpg');
  expect(response.status).toBe(200);
  return path.join(incoming, (response.body as { filename: string }).filename);
};

describe('a JPEG with a gain map that is encoded again', () => {
  test.each([2, 3, 4, 5, 6, 7, 8])('/upload, EXIF orientation %i: upright with its gain map', async orientation => {
    const jpeg = await hdrJpeg({ orientation });
    const expected = await quadrants(await sharp(jpeg).autoOrient().png().toBuffer());
    const stored = await upload(jpeg);
    expect((await sharp(stored).metadata()).orientation ?? 1).toBe(1);
    expect(await quadrants(stored)).toEqual(expected);
    expect(await expectGainMapOf(stored)).toEqual(
      orientation >= 5 ? { width: 240, height: 320 } : { width: 320, height: 240 }
    );
  });

  test('/upload, over the pixel budget: the gain map is reduced too', async () => {
    const stored = await upload(await hdrJpeg({ width: 6000, height: 4000, channels: 3 }));
    const { width, height } = await expectGainMapOf(stored);
    expect(width).toBeLessThan(6000);
    expect(width * height).toBeLessThanOrEqual(4096 * 3072 * 1.2);
  }, 60_000);

  test('reduced with its EXIF orientation kept: the gain map stays as stored', async () => {
    const file = path.join(dir, 'turned.jpg');
    fs.writeFileSync(file, await hdrJpeg({ width: 6000, height: 4000, orientation: 6 }));
    await reduceOriginal(file, '.jpg');
    expect((await sharp(file).metadata()).orientation).toBe(6);
    expect((await expectGainMapOf(file)).width).toBeLessThan(6000);
  }, 60_000);

  test.each([-90, 90, 180])('rotated by %i degrees', async angle => {
    fs.mkdirSync(active, { recursive: true });
    const name = `1_${angle}`;
    const jpeg = await hdrJpeg();
    fs.writeFileSync(path.join(active, `${name}.jpg`), jpeg);
    await rotateImages(`${name}.jpg`, `${name}0.jpg`, String(angle));
    const rotated = path.join(active, `${name}0.jpg`);
    expect(await quadrants(rotated)).toEqual(await quadrants(await sharp(jpeg).rotate(angle).png().toBuffer()));
    await expectGainMapOf(rotated);
  });

  test('/rotate: the new image has its gain map', async () => {
    const jpeg = await hdrJpeg({ channels: 3 });
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(path.join(active, '2_1.jpg'), jpeg);
    const response = await request(app)
      .post('/rotate')
      .send({ secret: process.env['API_SECRET_KEY'], filename: '2_1.jpg', rotation: '90' });
    expect(response.status).toBe(200);
    const rotated = path.join(active, (response.body as { filename: string }).filename);
    expect(await expectGainMapOf(rotated)).toEqual({ width: 240, height: 320 });
  });

  // the MPF index of this photo is before its XMP: the removal of the position must not move the gain map
  test('/upload, private XMP removed from an upright photo: the gain map is still found', async () => {
    const jpeg = await hdrJpeg({
      xmp: 'xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="45,30.0N" exif:GPSLongitude="6,10.0E"'
    });
    const stored = await upload(jpeg);
    expect(fs.readFileSync(stored).toString('latin1')).not.toContain('GPSLatitude');
    await expectGainMapOf(stored);
  });

  test('a source without gain map leaves the output as it is', async () => {
    const source = path.join(dir, 'sdr.jpg');
    await sharp({ create: { width: 40, height: 20, channels: 3, background: '#808080' } })
      .jpeg()
      .toFile(source);
    const output = path.join(dir, 'sdr-out.jpg');
    fs.copyFileSync(source, output);
    await keepGainMap(source, output);
    expect(fs.readFileSync(output).equals(fs.readFileSync(source))).toBe(true);
  });
});
