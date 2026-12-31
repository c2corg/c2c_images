import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import exifr from 'exifr';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, describe, expect, test } from 'vitest';

import { waitForBackground } from '../../../src/background.js';
import { app } from '../../../src/http/app.js';
import { jpegToAvifOriginal, removePrivateAvifMetadata } from '../../../src/image/avif-original.js';
import { rotateImages } from '../../../src/image/rotate.js';
import { allThumbnailKeys, baseThumbnailKeys } from '../../../src/image/thumbnails.js';
import { activeStorage, incomingStorage } from '../../../src/storage/storage.js';
import { type ImageTags } from '../../helpers/image.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avif-original-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// the tags of the EXIF block of an AVIF (read from the file, not as a whole: libvips gives the block)
const readTags = async (file: string | Buffer): Promise<ImageTags> => {
  const { exif } = await sharp(file).metadata();
  // libvips gives "Exif\0\0" before the TIFF structure
  const tiff = exif?.subarray(exif.indexOf('II*') >= 0 ? exif.indexOf('II*') : exif.indexOf('MM\0*'));
  return tiff ? (((await exifr.parse(tiff, { gps: true })) as ImageTags | undefined) ?? {}) : {};
};

const EXIF = {
  IFD0: { Artist: 'A photographer', Orientation: '1' },
  IFD2: { DateTimeOriginal: '2026:07:14 10:20:30', BodySerialNumber: 'SN-12345' },
  IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '45/1 55/1 30/1', GPSLongitudeRef: 'E', GPSLongitude: '6/1 52/1 6/1' }
};

// a smooth photo-like gradient: a high quality JPEG of it is much bigger than its AVIF
const smooth = async (width: number, height: number, orientation = 1): Promise<Buffer> => {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 255) / width;
      raw[i + 1] = (y * 255) / height;
      raw[i + 2] = ((x + y) * 128) / (width + height) + ((x * y) % 7);
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .withExif(EXIF)
    .withMetadata({ orientation })
    .jpeg({ quality: 97 })
    .toBuffer();
};

// an AVIF photo with a GPS position in its EXIF and in its XMP
const smoothAvif = async (xmp: string): Promise<Buffer> =>
  sharp(await smooth(480, 320))
    .withExif(EXIF)
    .withXmp(xmp)
    .avif({ quality: 50, effort: 1 })
    .toBuffer();

// noise at a low JPEG quality: an AVIF of it is not clearly smaller
const noisy = async (): Promise<Buffer> =>
  sharp({
    create: {
      width: 200,
      height: 200,
      channels: 3,
      background: '#808080',
      noise: { type: 'gaussian', mean: 128, sigma: 60 }
    }
  })
    .jpeg({ quality: 20 })
    .toBuffer();

const upload = async (file: Buffer | string, name: string): Promise<{ key: string; body: Record<string, unknown> }> => {
  const response = await request(app).post('/upload').attach('file', file, name);
  expect(response.status).toBe(200);
  const body = response.body as Record<string, unknown>;
  return { key: body['filename'] as string, body };
};

describe('SDR JPEG uploads', () => {
  test('a JPEG at least 30% smaller as AVIF is stored as AVIF, upright, without its position', async () => {
    // stored 480x320 with the orientation 6: displayed as a portrait of 320x480
    const photo = await smooth(480, 320, 6);
    const { key, body } = await upload(photo, 'photo.jpg');
    expect(key).toMatch(/^\d+_\d+\.avif$/);
    expect(body).toMatchObject({ width: 320, height: 480 });
    const stored = fs.readFileSync(path.join(process.env['INCOMING_FOLDER'] ?? '', key));
    expect(stored.length).toBeLessThan(photo.length * 0.7);
    const { format, width, height, orientation } = await sharp(stored).metadata();
    expect({ format, width, height, orientation: orientation ?? 1 }).toEqual({
      format: 'heif',
      width: 320,
      height: 480,
      orientation: 1
    });
    const tags = await readTags(stored);
    expect(tags.latitude).toBeUndefined();
    expect(tags.SerialNumber ?? '').toBe('');
    expect(tags.Artist).toBe('A photographer');
    expect(tags.DateTimeOriginal).toBeInstanceOf(Date);
  });

  test('its base thumbnails are JPEG, and the AVIF ones keep their key', async () => {
    const { key } = await upload(await smooth(480, 320), 'photo.jpg');
    expect(baseThumbnailKeys(key).every(thumbnail => thumbnail.endsWith('.jpg'))).toBe(true);
    for (const thumbnail of allThumbnailKeys(key)) {
      expect(await incomingStorage.exists(thumbnail)).toBe(true);
    }
    // the original and its AVIF thumbnails have different keys
    expect(new Set(allThumbnailKeys(key)).has(key)).toBe(false);
  });

  test('a JPEG the AVIF would not shrink enough is stored as uploaded', async () => {
    const photo = await noisy();
    const { key } = await upload(photo, 'noise.jpg');
    expect(key).toMatch(/\.jpg$/);
  });

  test('jpegToAvifOriginal leaves a JPEG the AVIF would not shrink enough as it is', async () => {
    const file = path.join(dir, 'broken.jpg');
    fs.writeFileSync(file, await noisy());
    expect(await jpegToAvifOriginal(file)).toBe(false);
    expect(fs.existsSync(`${file}.avif`)).toBe(false);
  });

  test('reduces a large photo to the pixel budget when converting it', async () => {
    const { key, body } = await upload(await smooth(6000, 4000), 'large.jpg');
    expect(key).toMatch(/\.avif$/);
    expect(body).toMatchObject({ width: 4608, height: 3072 });
  }, 60000);
});

describe('other formats', () => {
  test('a HEIC is stored as AVIF', async () => {
    const { key, body } = await upload('test/data/heic-irot.heic', 'photo.heic');
    expect(key).toMatch(/\.avif$/);
    expect(body).toMatchObject({ width: 240, height: 320 });
  });

  test.each(['webp', 'tiff'] as const)('a %s photo is stored as AVIF', async format => {
    const image = sharp({ create: { width: 64, height: 48, channels: 3, background: '#c86432' } }).withExif(EXIF);
    const photo = await (format === 'webp' ? image.webp() : image.tiff()).toBuffer();
    const { key } = await upload(photo, `photo.${format}`);
    expect(key).toMatch(/\.avif$/);
    const tags = await readTags(path.join(process.env['INCOMING_FOLDER'] ?? '', key));
    expect(tags.latitude).toBeUndefined();
    expect(tags.SerialNumber ?? '').toBe('');
  });

  test('an AVIF photo under the budget is stored as it is, only its private metadata edited in place', async () => {
    const xmp =
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" exif:GPSLatitude="45,55.5N" dc:rights="Me"/></rdf:RDF></x:xmpmeta>';
    const photo = await smoothAvif(xmp);
    expect(await readTags(photo)).toMatchObject({ Artist: 'A photographer' });
    const { key } = await upload(photo, 'photo.avif');
    expect(key).toMatch(/\.avif$/);
    const stored = fs.readFileSync(path.join(process.env['INCOMING_FOLDER'] ?? '', key));
    // not encoded again: same size, and the same pixels
    expect(stored.length).toBe(photo.length);
    const before = await sharp(photo).raw().toBuffer();
    const after = await sharp(stored).raw().toBuffer();
    expect(after.equals(before)).toBe(true);
    const tags = await readTags(stored);
    expect(tags.latitude).toBeUndefined();
    expect(tags.SerialNumber ?? '').toBe('');
    expect(tags.Artist).toBe('A photographer');
    const { xmp: storedXmp } = await sharp(stored).metadata();
    expect(storedXmp?.toString('utf8')).not.toContain('GPSLatitude');
    expect(storedXmp?.toString('utf8')).toContain('dc:rights="Me"');
  });

  test('an AVIF over the pixel budget is encoded again, reduced', async () => {
    const photo = await sharp({ create: { width: 6000, height: 4000, channels: 3, background: '#c86432' } })
      .withExif(EXIF)
      .avif({ effort: 0 })
      .toBuffer();
    const { key, body } = await upload(photo, 'large.avif');
    expect(key).toMatch(/\.avif$/);
    expect(body).toMatchObject({ width: 4608, height: 3072 });
    expect((await readTags(path.join(process.env['INCOMING_FOLDER'] ?? '', key))).latitude).toBeUndefined();
  }, 60000);

  test('a PNG stays PNG, and a transparent WebP is PNG', async () => {
    const png = await upload('test/data/piano.png', 'piano.png');
    expect(png.key).toMatch(/\.png$/);
    const webp = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 0.5 } }
    })
      .webp()
      .toBuffer();
    expect((await upload(webp, 'transparent.webp')).key).toMatch(/\.png$/);
  });
});

describe('removePrivateAvifMetadata', () => {
  test('empties the position of an AVIF in place', async () => {
    const file = path.join(dir, 'gps.avif');
    await sharp({ create: { width: 64, height: 48, channels: 3, background: '#c86432' } })
      .withExif(EXIF)
      .avif()
      .toFile(file);
    expect((await readTags(file)).latitude).toBeDefined();
    expect(await removePrivateAvifMetadata(file)).toBe(true);
    const tags = await readTags(file);
    expect(tags.latitude).toBeUndefined();
    expect(tags.Artist).toBe('A photographer');
    expect(await removePrivateAvifMetadata(file)).toBe(false);
  });
});

describe('rotate', () => {
  test('rotates an AVIF original, keeping its format and thumbnail keys', async () => {
    const { key } = await upload(await smooth(480, 320), 'photo.jpg');
    expect(key).toMatch(/\.avif$/);
    // the end of the upload deletes its temporary original, which the rotation uses under the same name
    await waitForBackground(30_000);
    await activeStorage.put(key, path.join(process.env['INCOMING_FOLDER'] ?? '', key));
    const newKey = key.replace(/_\d+\./, '_999999.');
    await rotateImages(key, newKey, '90');
    const rotated = await sharp(path.join(process.env['ACTIVE_FOLDER'] ?? '', newKey)).metadata();
    expect({ width: rotated.width, height: rotated.height }).toEqual({ width: 320, height: 480 });
    expect(baseThumbnailKeys(newKey).every(thumbnail => thumbnail.endsWith('.jpg'))).toBe(true);
    for (const thumbnail of baseThumbnailKeys(newKey)) {
      expect(await activeStorage.exists(thumbnail)).toBe(true);
    }
  }, 60000);
});
