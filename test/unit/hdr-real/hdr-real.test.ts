import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import request from 'supertest';
import { afterAll, describe, expect, test } from 'vitest';

import { AVIF_GAINMAP_PATH, AVIFENC_PATH, RESIZING_CONFIG } from '../../../src/config.js';
import { app } from '../../../src/http/app.js';
import { autoOrient as autoOrientJpeg } from '../../../src/image/autoorient.js';
import { encodeHdrAvif, jpegToAvifOriginal } from '../../../src/image/avif-original.js';
import { avifHasGainMap, composeHdrAvif, orientAsExif } from '../../../src/image/gainmap.js';
import { reduceOriginal, storedSize } from '../../../src/image/original.js';
import { avifCicp } from '../../../src/image/pq-avif.js';
import { rotateImages } from '../../../src/image/rotate.js';
import { openImage } from '../../../src/image/sharp.js';
import { createThumbnail } from '../../../src/image/thumbnails.js';
import { withImageBeforeGainMap, withOrientation } from '../../helpers/hdr-jpeg.js';

// The real avifenc and helper of libavif (AVIFENC_PATH, AVIF_GAINMAP_PATH: see the Dockerfile) on HDR photos (JPEG with a
// gain map, from the phones): HDR_SAMPLES is their folder. Not part of `npm test`: npm run test:hdr
const samples = process.env['HDR_SAMPLES'];
const run = samples && fs.existsSync(samples) ? describe : describe.skip;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-real-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const photos = (): string[] =>
  samples
    ? fs
        .readdirSync(samples)
        .filter(name => /\.jpe?g$/i.test(name))
        .map(name => path.join(samples, name))
    : [];

// mean absolute difference (of 255) between the gain map of an AVIF and the one of a JPEG, turned and resized like it
const gainMapDifference = async (avif: string, jpeg: string, { angle = 0, composed = false } = {}): Promise<number> => {
  const png = `${avif}.gainmap.png`;
  const info = execFileSync(AVIF_GAINMAP_PATH, ['extract', avif, png], { encoding: 'utf8' });
  if (composed) {
    // Apple HDR decoding treats an identity-coded gain map as YUV, tinting the highlights.
    expect(info).toMatch(/channels [13] matrix 6\b/);
  }
  const actual = await openImage(png).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const { gainMap, orientation = 1 } = await openImage(jpeg).metadata();
  expect(gainMap?.image).toBeDefined();
  const expected = await openImage(await orientAsExif(gainMap?.image ?? Buffer.alloc(0), orientation))
    .rotate(angle)
    .resize(actual.info.width, actual.info.height, { fit: 'fill' })
    .toColourspace('srgb')
    .raw()
    .toBuffer();
  expect(actual.data.length).toBe(expected.length);
  let sum = 0;
  expected.forEach((value, index) => {
    sum += Math.abs(value - (actual.data.at(index) ?? 0));
  });
  return sum / expected.length;
};

// the same for the gain map of a JPEG written from another, turned and resized like it
const jpegGainMapDifference = async (
  output: string,
  source: string,
  { angle = 0, orientation = 1 } = {}
): Promise<number> => {
  const written = (await openImage(output).metadata()).gainMap?.image;
  const { gainMap } = await openImage(source).metadata();
  expect(written).toBeDefined();
  const actual = await openImage(written ?? Buffer.alloc(0))
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const expected = await openImage(await orientAsExif(gainMap?.image ?? Buffer.alloc(0), orientation))
    .rotate(angle)
    .resize(actual.info.width, actual.info.height, { fit: 'fill' })
    .toColourspace('srgb')
    .raw()
    .toBuffer();
  let sum = 0;
  expected.forEach((value, index) => {
    sum += Math.abs(value - (actual.data.at(index) ?? 0));
  });
  return sum / expected.length;
};

run('HDR photos with the real tools', { timeout: 300_000 }, () => {
  test.each(photos())('%s: original, BI and rotation keep the gain map', async photo => {
    const name = path.basename(photo, path.extname(photo));
    const { autoOrient, icc, exif } = await openImage(photo).metadata();
    const expectedSize = storedSize(autoOrient) ?? autoOrient;
    const file = path.join(dir, `${name}.jpg`);
    fs.copyFileSync(photo, file);
    expect(await jpegToAvifOriginal(file)).toBe(true);
    const original = path.join(dir, `${name}.avif`);
    fs.renameSync(file, original);

    expect(await avifHasGainMap(original)).toBe(true);
    const stored = await openImage(original).metadata();
    expect([stored.width, stored.height]).toEqual([expectedSize.width, expectedSize.height]);
    expect(Boolean(stored.icc)).toBe(Boolean(icc));
    expect(Boolean(stored.exif)).toBe(Boolean(exif));
    expect(await gainMapDifference(original, photo)).toBeLessThan(8);

    const bi = RESIZING_CONFIG.find(config => config.suffix === 'BI');
    expect(bi).toBeDefined();
    await createThumbnail(dir, `${name}.avif`, bi ?? RESIZING_CONFIG[0]!, '.avif');
    const thumbnail = path.join(dir, `${name}BI.avif`);
    expect(await avifHasGainMap(thumbnail)).toBe(true);
    expect((await openImage(thumbnail).metadata()).icc).toEqual(icc);
    expect(await gainMapDifference(thumbnail, photo, { composed: true })).toBeLessThan(8);

    fs.mkdirSync(process.env['ACTIVE_FOLDER'] ?? '', { recursive: true });
    fs.copyFileSync(original, path.join(process.env['ACTIVE_FOLDER'] ?? '', `${name}.avif`));
    await rotateImages(`${name}.avif`, `${name}-r.avif`, '90');
    const rotated = path.join(process.env['ACTIVE_FOLDER'] ?? '', `${name}-r.avif`);
    expect(await avifHasGainMap(rotated)).toBe(true);
    const turned = await openImage(rotated).metadata();
    expect([turned.width, turned.height]).toEqual([stored.height, stored.width]);
    expect(await gainMapDifference(rotated, photo, { angle: 90, composed: true })).toBeLessThan(8);
  });

  // The JPEG originals turned upright, reduced or rotated by sharp: libavif reads their gain map, for the BI thumbnail
  test.each(photos())('%s: the JPEG encoded again keeps a gain map that libavif reads', async photo => {
    const name = `${path.basename(photo, path.extname(photo))}-jpeg`;
    const file = path.join(dir, `${name}.jpg`);
    fs.writeFileSync(file, withOrientation(fs.readFileSync(photo), 6));
    const source = path.join(dir, `${name}-source.jpg`);
    fs.copyFileSync(file, source);

    // as uploaded: upright, then reduced when over the budget
    await autoOrientJpeg(file);
    await reduceOriginal(file, '.jpg');
    expect((await openImage(file).metadata()).orientation ?? 1).toBe(1);
    expect(await jpegGainMapDifference(file, source, { orientation: 6 })).toBeLessThan(8);

    const bi = RESIZING_CONFIG.find(config => config.suffix === 'BI') ?? RESIZING_CONFIG[0]!;
    const active = process.env['ACTIVE_FOLDER'] ?? '';
    fs.mkdirSync(active, { recursive: true });
    fs.copyFileSync(file, path.join(active, `${name}.jpg`));
    for (const [index, angle] of [90, -90, 180].entries()) {
      await rotateImages(`${name}.jpg`, `${name}-${index}.jpg`, String(angle));
      const rotated = path.join(active, `${name}-${index}.jpg`);
      expect(await jpegGainMapDifference(rotated, file, { angle })).toBeLessThan(8);
      fs.copyFileSync(rotated, path.join(dir, `${name}-${index}.jpg`));
      await createThumbnail(dir, `${name}-${index}.jpg`, bi, '.avif');
      expect(await avifHasGainMap(path.join(dir, `${name}-${index}BI.avif`))).toBe(true);
      expect(
        await gainMapDifference(path.join(dir, `${name}-${index}BI.avif`), rotated, { composed: true })
      ).toBeLessThan(8);
    }
    // avifenc reads it too: throws when its AVIF has no gain map
    await encodeHdrAvif(file, path.join(dir, `${name}.avif`));
  });

  // Some cameras list other images than the photo and its gain map in the MPF index, and the gain map is not the second:
  // the decoders (libvips, libavif) then find none, and the photo would be stored as an SDR one.
  test.each(photos())('%s: the gain map as the third image of the MPF index is kept', async photo => {
    const decoy = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#f00' } })
      .jpeg()
      .toBuffer();
    const response = await request(app)
      .post('/upload')
      .attach('file', withImageBeforeGainMap(fs.readFileSync(photo), decoy), 'third.jpg');
    expect(response.status).toBe(200);
    const { filename } = response.body as { filename: string };
    expect(filename).toMatch(/\.avif$/);

    const stored = path.join(process.env['INCOMING_FOLDER'] ?? '', filename);
    expect(await avifHasGainMap(stored)).toBe(true);
    expect(await gainMapDifference(stored, photo)).toBeLessThan(8);
  });

  test('reduced by sharp, the base and the gain map at the same scale', async () => {
    const [photo] = photos();
    expect(photo).toBeDefined();
    const source = photo ?? '';
    const { autoOrient } = await openImage(source).metadata();
    const output = path.join(dir, 'reduced.avif');
    await composeHdrAvif({
      source,
      base: openImage(source)
        .autoOrient()
        .resize(Math.round(autoOrient.width / 2), Math.round(autoOrient.height / 2), { fit: 'fill' })
        .keepExif()
        .keepIccProfile(),
      output
    });
    expect(await avifHasGainMap(output)).toBe(true);
    expect((await openImage(output).metadata()).width).toBe(Math.round(autoOrient.width / 2));
    expect(await gainMapDifference(output, source, { composed: true })).toBeLessThan(8);
  });

  // sharp writes its AVIF as sRGB: the PQ values of an HDR AVIF without a gain map would show as an SDR image
  describe('the AVIF renditions of a PQ AVIF', () => {
    const [width, height] = [96, 64];

    // a bright gradient of 16 bits, so that a conversion of the colours would show in the samples
    const pqAvif = async (
      name: string,
      { matrix = 9, icc }: { matrix?: number; icc?: string } = {}
    ): Promise<string> => {
      const png = path.join(dir, `${name}.png`);
      const pixels = Buffer.from(
        Array.from(
          { length: width * height * 3 },
          (_, index) => 60 + (Math.floor(index / 3) % width) * 2 + (index % 3) * 25
        )
      );
      await sharp(pixels, { raw: { width, height, channels: 3 } })
        .toColourspace('rgb16')
        .png()
        .toFile(png);
      const source = path.join(dir, `${name}.avif`);
      execFileSync(AVIFENC_PATH, [
        ...(icc ? ['--icc', icc] : ['--ignore-icc']),
        '--cicp',
        `9/16/${matrix}`,
        '--range',
        'full',
        '-d',
        '10',
        '-y',
        '444',
        png,
        source
      ]);
      return source;
    };

    const means = async (file: string): Promise<number[]> =>
      (await openImage(file).stats()).channels.map(channel => channel.mean);

    test.each([
      ['PQ', 9],
      ['PQ with the identity matrix, which libavif replaces with BT.601 when the planes are subsampled', 0]
    ])('%s', async (_, matrix) => {
      const name = `pq-${matrix}`;
      const source = await pqAvif(name, { matrix });
      const expected = { primaries: 9, transfer: 16, matrix, fullRange: true };
      expect(await avifCicp(source)).toEqual(expected);

      for (const config of RESIZING_CONFIG) {
        await createThumbnail(dir, `${name}.avif`, config, '.avif');
        expect(await avifCicp(path.join(dir, `${name}${config.suffix}.avif`))).toEqual(expected);
      }
    });

    test('with an embedded ICC profile, the samples are not converted', async () => {
      const profile = path.join(dir, 'p3.icc');
      const { icc } = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } })
        .withIccProfile('p3')
        .png()
        .toBuffer()
        .then(buffer => openImage(buffer).metadata());
      expect(icc).toBeDefined();
      fs.writeFileSync(profile, icc ?? Buffer.alloc(0));
      await pqAvif('pq-plain');
      await pqAvif('pq-icc', { icc: profile });
      const [bi] = RESIZING_CONFIG.filter(config => config.suffix === 'BI');
      for (const name of ['pq-plain', 'pq-icc']) {
        await createThumbnail(dir, `${name}.avif`, bi ?? RESIZING_CONFIG[0]!, '.avif');
      }
      const plain = await means(path.join(dir, 'pq-plainBI.avif'));
      const profiled = await means(path.join(dir, 'pq-iccBI.avif'));
      // a conversion from Display P3 moves the means by thousands (of 65535); the encoder, by tens
      profiled.forEach((mean, channel) => expect(Math.abs(mean - (plain.at(channel) ?? 0))).toBeLessThan(300));
    });
  });
});
