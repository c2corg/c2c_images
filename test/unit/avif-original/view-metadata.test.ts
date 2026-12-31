import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import request from 'supertest';
import { afterAll, describe, expect, test } from 'vitest';

import { waitForBackground } from '../../../src/background.js';
import { app } from '../../../src/http/app.js';
import { autoOrient } from '../../../src/image/autoorient.js';
import { convertImage } from '../../../src/image/convert.js';
import { reduceOriginal } from '../../../src/image/original.js';
import { removePrivateExif, removePrivateMetadata, removePrivateXmp } from '../../../src/image/private-metadata.js';
import { rotateImages } from '../../../src/image/rotate.js';
import { readViewXmp, viewXmp } from '../../../src/image/view-metadata.js';
import { activeStorage } from '../../../src/storage/storage.js';
import { framedPhoto, MAKER_NOTE_SECRET, readFraming } from '../../helpers/framed-photo.js';
import { hdrJpeg } from '../../helpers/hdr-jpeg.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'view-metadata-test-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  '<rdf:Description rdf:about="" xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" ' +
  'xmlns:drone-dji="http://www.dji.com/drone-dji/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" ' +
  'GPano:ProjectionType="cylindrical" GPano:FullPanoWidthPixels="8000" drone-dji:GimbalYawDegree="+12.30" ' +
  'drone-dji:GpsLatitude="45.925" drone-dji:DroneSerialNumber="DRONE-1" exif:GPSLatitude="45,55.5N" ' +
  'exif:GPSImgDirection="27750/100">' +
  '<GPano:PoseHeadingDegrees>277.5</GPano:PoseHeadingDegrees></rdf:Description></rdf:RDF></x:xmpmeta>';

// a gradient, much smaller as an AVIF; noise is not
const gradient = async (width = 480, height = 320): Promise<Buffer> => {
  const raw = Buffer.alloc(width * height * 3);
  raw.forEach((_, index) => (raw[index] = ((Math.floor(index / 3) % width) * 200) / width + (index % 7)));
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
};

const expectFraming = async (file: string): Promise<void> => {
  const framing = await readFraming(file);
  expect(framing).toMatchObject({
    FocalLength: 6.86,
    FocalLengthIn35mmFormat: 24,
    DigitalZoomRatio: 1.5,
    LensModel: 'iPhone 14 Pro back camera 6.86mm',
    GPSImgDirectionRef: 'T',
    GPSImgDirection: 277.5,
    apple: { 0x08: [-0.01, -0.98, 0.17], 0x21: [1.01], 0x30: [0.02] }
  });
  expect(Object.keys(framing).filter(key => /^(GPS|lat|lon)/i.test(key))).toEqual([
    'GPSImgDirectionRef',
    'GPSImgDirection'
  ]);
  const content = fs.readFileSync(file);
  expect(content.includes(MAKER_NOTE_SECRET)).toBe(false);
  expect(content.includes('SN-12345')).toBe(false);
};

const storedXmp = async (file: string): Promise<string> =>
  (await sharp(file).metadata()).xmp?.toString('utf8').trim() ?? '';

const expectFramingXmp = async (file: string): Promise<void> => {
  const xmp = await storedXmp(file);
  expect(xmp).toContain('GPano:ProjectionType="cylindrical"');
  expect(xmp).toContain('GPano:PoseHeadingDegrees="277.5"');
  expect(xmp).toContain('drone-dji:GimbalYawDegree="+12.30"');
  expect(xmp).not.toMatch(/45\.925|45,55|DRONE-1/);
};

describe('the framing of a photo is kept, its position is not', () => {
  test('in a JPEG stored as it is', async () => {
    const file = path.join(dir, 'kept.jpg');
    fs.writeFileSync(file, await framedPhoto(await gradient()));
    expect(await removePrivateMetadata(file, 'jpg')).toBe(true);
    await expectFraming(file);
    expect(await removePrivateMetadata(file, 'jpg')).toBe(false);
  });

  test('in a JPEG turned upright and reduced', async () => {
    const file = path.join(dir, 'turned.jpg');
    fs.writeFileSync(file, await framedPhoto(await gradient(5000, 3500), { orientation: 6 }));
    await autoOrient(file);
    await reduceOriginal(file, '.jpg');
    // 3072 px wide at the pixel budget of a portrait
    expect((await sharp(file).metadata()).width).toBeLessThan(3500);
    await removePrivateMetadata(file, 'jpg');
    await expectFraming(file);
  }, 60000);

  test.each([1, 6])(
    'in the AVIF of a JPEG of orientation %i, also rotated',
    async orientation => {
      const response = await request(app)
        .post('/upload')
        .attach('file', await framedPhoto(await gradient(), { orientation, xmp: XMP }), 'photo.jpg');
      expect(response.status).toBe(200);
      const key = (response.body as { filename: string }).filename;
      expect(key).toMatch(/\.avif$/);
      const stored = path.join(process.env['INCOMING_FOLDER'] ?? '', key);
      await expectFraming(stored);
      await expectFramingXmp(stored);

      // the end of the upload deletes its temporary original, which the rotation uses under the same name
      await waitForBackground(30_000);
      await activeStorage.put(key, stored);
      const newKey = key.replace(/_\d+\./, '_888888.');
      await rotateImages(key, newKey, '90');
      const rotated = path.join(process.env['ACTIVE_FOLDER'] ?? '', newKey);
      await expectFraming(rotated);
      await expectFramingXmp(rotated);
    },
    60000
  );

  test('in the AVIF of a WebP', async () => {
    const file = path.join(dir, 'photo.webp');
    await sharp(await framedPhoto(await gradient(), { xmp: XMP }))
      .keepMetadata()
      .webp()
      .toFile(file);
    const output = path.join(dir, 'webp.avif');
    expect(await convertImage(file, 'webp', output)).toBe('avif');
    await expectFramingXmp(output);
  });
});

describe('GPS IFD', () => {
  test('repeated entries and pointers are read once, and only one of each kept', () => {
    const count = 3000;
    const gps = 8 + 2 + count * 12 + 4;
    const tiff = Buffer.alloc(gps + 2 + count * 12 + 4);
    tiff.write('MM\0*', 'latin1');
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(count, 8);
    tiff.writeUInt16BE(count, gps);
    for (let index = 0; index < count; index++) {
      const pointer = 10 + index * 12;
      tiff.writeUInt16BE(0x8825, pointer);
      tiff.writeUInt16BE(4, pointer + 2);
      tiff.writeUInt32BE(1, pointer + 4);
      tiff.writeUInt32BE(gps, pointer + 8);
      const entry = gps + 2 + index * 12;
      tiff.writeUInt16BE(0x10, entry);
      tiff.writeUInt16BE(2, entry + 2);
      tiff.writeUInt32BE(2, entry + 4);
      tiff.write('T', entry + 8, 'latin1');
    }
    const start = performance.now();
    removePrivateExif(tiff);
    // some ms, seconds when each pointer reads all the entries
    expect(performance.now() - start).toBeLessThan(300);
    expect(tiff.readUInt16BE(gps)).toBe(1);
    expect(tiff.toString('latin1', gps + 10, gps + 11)).toBe('T');
    expect(tiff.subarray(gps + 14).every(byte => byte === 0)).toBe(true);
  });
});

describe('MakerNote', () => {
  // its count is a number of values, not of bytes
  test.each([
    ['SHORT', 3, 2],
    ['LONG', 4, 4]
  ])('of type %s is blanked as a whole', (_, type, size) => {
    const secret = Buffer.alloc(32, 'S');
    const tiff = Buffer.alloc(44 + secret.length);
    tiff.write('MM\0*', 'latin1');
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    // the Exif IFD at 26, right after the first one, and its only value at 44
    tiff.writeUInt16BE(0x8769, 10);
    tiff.writeUInt16BE(4, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt32BE(26, 18);
    tiff.writeUInt16BE(1, 26);
    tiff.writeUInt16BE(0x927c, 28);
    tiff.writeUInt16BE(type, 30);
    tiff.writeUInt32BE(secret.length / size, 32);
    tiff.writeUInt32BE(44, 36);
    secret.copy(tiff, 44);
    expect(removePrivateExif(tiff)).toBe(true);
    expect(tiff.subarray(44).every(byte => byte === 0)).toBe(true);
  });
});

describe('XMP', () => {
  test('readViewXmp reads the one of a JPEG with a gain map', async () => {
    const file = path.join(dir, 'hdr.jpg');
    fs.writeFileSync(
      file,
      await hdrJpeg({
        xmp: 'xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" GPano:PoseHeadingDegrees="277.5"'
      })
    );
    expect((await sharp(file).metadata()).gainMap).toBeDefined();
    expect(await readViewXmp(file)).toContain('GPano:PoseHeadingDegrees="277.5"');
  });

  test('viewXmp keeps the framing only, as attributes or elements', () => {
    const xmp = viewXmp(XMP) ?? '';
    expect(xmp).toContain('exif:GPSImgDirection="27750/100"');
    expect(xmp).toContain('GPano:FullPanoWidthPixels="8000"');
    expect(xmp).not.toMatch(/Latitude|Serial/);
    // the same from its own output
    expect(viewXmp(xmp)).toBe(xmp);
  });

  test('viewXmp gives nothing without framing, nor a value that is not a number or a word', () => {
    expect(viewXmp('<rdf:Description dc:rights="Me"/>')).toBeUndefined();
    expect(viewXmp('<rdf:Description GPano:ProjectionType="a&lt;b"/>')).toBeUndefined();
  });

  test('viewXmp knows the properties by their namespace, not by its prefix', () => {
    const panorama = 'http://ns.google.com/photos/1.0/panorama/';
    const xmp = viewXmp(
      `<rdf:Description xmlns:p="${panorama}" p:ProjectionType="cylindrical"><p:PoseHeadingDegrees>12</p:PoseHeadingDegrees></rdf:Description>`
    );
    expect(xmp).toContain(`xmlns:GPano="${panorama}"`);
    expect(xmp).toContain('GPano:ProjectionType="cylindrical"');
    expect(xmp).toContain('GPano:PoseHeadingDegrees="12"');
    // the usual prefix of another namespace
    expect(viewXmp('<a xmlns:GPano="http://example.com/" GPano:ProjectionType="cylindrical"/>')).toBeUndefined();
  });

  test('removePrivateXmp keeps the direction', () => {
    const kept = removePrivateXmp(XMP);
    expect(kept).toContain('exif:GPSImgDirection="27750/100"');
    expect(kept).not.toContain('exif:GPSLatitude');
  });
});
