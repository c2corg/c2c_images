import fs from 'node:fs';
import path from 'node:path';

import sharp from 'sharp';
import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { TEMP_FOLDER } from '../../../../src/config.js';
import { app } from '../../../../src/http/app.js';
import { allThumbnailKeys } from '../../../../src/image/thumbnails.js';
import { incomingStorage } from '../../../../src/storage/storage.js';
import { readTags, svgWithEmbeddedImage } from '../../../helpers/image.js';

describe('OPTIONS /upload', () => {
  test('returns CORS options', async () => {
    const response = await request(app)
      .options('/upload')
      .set('Origin', 'http://test.com')
      .set('Access-Control-Request-Method', 'POST')
      .expect('Access-Control-Allow-Origin', 'http://test.com')
      .expect('Access-Control-Allow-Methods', 'GET,POST')
      .expect('Access-Control-Allow-Headers', 'Origin,Content-Type,Accept,Authorization');
    expect(response.status).toBe(204);
  });
});

describe('PUT /upload', () => {
  test('returns a NotImplemented', async () => {
    const response = await request(app).put('/upload');
    expect(response.status).toBe(405);
    expect(response.get('Allow')).toBe('POST');
  });
});

describe('POST /upload', () => {
  test('expects a file', async () => {
    const response = await request(app)
      .post('/upload')
      .set('Origin', 'http://test.com')
      .expect('Access-Control-Allow-Origin', 'http://test.com');
    expect(response.status).toBe(400);
    expect(response.text).toBe('Missing parameters. Expected values are { file }');
  });

  test('refuses unsupported formats', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/unsupported.bmp');
    expect(response.status).toBe(400);
    expect(response.text).toBe('Unsupported image format.');
  });

  test('refuses invalid images', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/invalid_content.jpg');
    expect(response.status).toBe(400);
    expect(response.text).toBe('Unsupported image format.');
  });

  test('removes the refused files from the temp folder', async () => {
    // the temp folder is shared with the tests running in parallel: follow the removal of this request's file
    const rm = vi.spyOn(fs.promises, 'rm');
    const response = await request(app).post('/upload').attach('file', 'test/data/unsupported.bmp');
    expect(response.status).toBe(400);
    const [[file]] = rm.mock.calls as [[string]];
    expect(path.dirname(file)).toBe(TEMP_FOLDER);
    expect(fs.existsSync(file)).toBe(false);
    rm.mockRestore();
  });

  test('refuses a second file', async () => {
    const response = await request(app)
      .post('/upload')
      .attach('file', 'test/data/violin.jpg')
      .attach('file', 'test/data/piano.png');
    expect(response.status).toBe(400);
  });

  test('refuses the fields other than the file', async () => {
    const response = await request(app)
      .post('/upload')
      .field('other', 'a'.repeat(1000))
      .attach('file', 'test/data/violin.jpg');
    expect(response.status).toBe(400);
  });

  test('uploads the file and thumbnails to incoming bucket', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/violin.jpg');
    expect(response.status).toBe(200);
    const { filename: key } = JSON.parse(response.text) as { filename: string };
    expect(await incomingStorage.exists(key)).toBe(true);
    expect(allThumbnailKeys(key).length).toBe(3); // no webp or avif
    for (const resizedKey of allThumbnailKeys(key)) {
      expect(await incomingStorage.exists(resizedKey)).toBe(true);
    }
  });

  test('stores a HEIC as JPEG', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/heic-irot.heic');
    expect(response.status).toBe(200);
    const { filename: key } = response.body as { filename: string };
    expect(key).toMatch(/^\d+_\d+\.jpg$/);
    expect(response.body).toMatchObject({ width: 240, height: 320 });
    expect(await incomingStorage.exists(key)).toBe(true);
    for (const resizedKey of allThumbnailKeys(key)) {
      expect(await incomingStorage.exists(resizedKey)).toBe(true);
    }
  });

  test('refuses a HEIC that cannot be decoded', async () => {
    // headers read, image data zeroed
    const heic = fs.readFileSync('test/data/heic-irot.heic');
    heic.fill(0, heic.indexOf('mdat') + 4);
    const response = await request(app).post('/upload').attach('file', heic, 'broken.heic');
    expect(response.status).toBe(400);
    expect(response.text).toBe('Unsupported image format.');
  });

  test('gives the size of the original as stored, as displayed', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/violin.jpg');
    const { filename: key, width, height, size } = response.body as Record<string, unknown>;
    const stored = path.join(process.env['INCOMING_FOLDER'] ?? '', key as string);
    const { autoOrient } = await sharp(stored).metadata();
    expect({ width, height, size }).toEqual({ ...autoOrient, size: fs.statSync(stored).size });
  });

  test.each(['jpeg', 'webp'] as const)(
    'stores a %s without the position nor the serial number of the camera, with its date',
    async format => {
      const image = sharp({ create: { width: 64, height: 48, channels: 3, background: '#c86432' } }).withExif({
        IFD0: { Artist: 'A photographer' },
        IFD2: { DateTimeOriginal: '2026:07:14 10:20:30', BodySerialNumber: 'SN-12345' },
        IFD3: {
          GPSLatitudeRef: 'N',
          GPSLatitude: '45/1 55/1 30/1',
          GPSLongitudeRef: 'E',
          GPSLongitude: '6/1 52/1 6/1'
        }
      });
      const photo = await (format === 'jpeg' ? image.jpeg() : image.webp()).toBuffer();
      const response = await request(app).post('/upload').attach('file', photo, `photo.${format}`);
      expect(response.status).toBe(200);
      const { filename: key, size } = response.body as { filename: string; size: number };
      const stored = fs.readFileSync(path.join(process.env['INCOMING_FOLDER'] ?? '', key));

      const tags = await readTags(stored);
      expect(tags.latitude).toBeUndefined();
      expect(tags.SerialNumber ?? '').toBe('');
      expect(tags.Artist).toBe('A photographer');
      expect(tags.DateTimeOriginal).toBeInstanceOf(Date);
      expect(size).toBe(stored.length);
    }
  );

  test('reduces an original over the pixel budget', async () => {
    const jpeg = await sharp({ create: { width: 6000, height: 4000, channels: 3, background: '#c86432' } })
      .jpeg()
      .toBuffer();
    const response = await request(app).post('/upload').attach('file', jpeg, 'large.jpg');
    expect(response.status).toBe(200);
    const { filename: key } = response.body as { filename: string };
    const stored = path.join(process.env['INCOMING_FOLDER'] ?? '', key);
    expect(response.body).toMatchObject({ width: 4608, height: 3072, size: fs.statSync(stored).size });
    const { width, height } = await sharp(stored).metadata();
    expect({ width, height }).toEqual({ width: 4608, height: 3072 });
  });

  test('stores a WebP as JPEG, and refuses an animated one', async () => {
    const webp = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#c86432' } })
      .webp()
      .toBuffer();
    const response = await request(app).post('/upload').attach('file', webp, 'photo.webp');
    expect(response.status).toBe(200);
    expect((response.body as { filename: string }).filename).toMatch(/^\d+_\d+\.jpg$/);

    const animated = await sharp('test/data/animated.gif', { animated: true }).webp().toBuffer();
    const refused = await request(app).post('/upload').attach('file', animated, 'animated.webp');
    expect(refused.status).toBe(400);
    expect(refused.text).toBe('Unsupported image format.');
  });

  test('stores a GIF as PNG, and refuses an animated one', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/music.gif');
    expect(response.status).toBe(200);
    expect((response.body as { filename: string }).filename).toMatch(/^\d+_\d+\.png$/);

    const refused = await request(app).post('/upload').attach('file', 'test/data/animated.gif');
    expect(refused.status).toBe(400);
  });

  test('answers a preview when asked, but for SVG', async () => {
    const heic = await request(app).post('/upload?preview=1').attach('file', 'test/data/heic-irot.heic');
    const { preview, width, height } = heic.body as { preview: string; width: number; height: number };
    expect(preview).toMatch(/^data:image\/jpeg;base64,/);
    const { width: previewWidth, height: previewHeight } = await sharp(
      Buffer.from(preview.split(',')[1] ?? '', 'base64')
    ).metadata();
    // the stored original, upright, not enlarged
    expect({ previewWidth, previewHeight }).toEqual({ previewWidth: width, previewHeight: height });

    const withoutParameter = await request(app).post('/upload').attach('file', 'test/data/heic-irot.heic');
    expect(withoutParameter.body).not.toHaveProperty('preview');
    const svg = await request(app).post('/upload?preview=1').attach('file', 'test/data/pipe_organ.svg');
    expect(svg.body).not.toHaveProperty('preview');
  });

  test('svg case', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/pipe_organ.svg');
    expect(response.status).toBe(200);
    // the size of a drawing comes from the UI
    expect(Object.keys(response.body as object)).toEqual(['success', 'filename']);
    const { filename: key } = JSON.parse(response.text) as { filename: string };
    expect(await incomingStorage.exists(key)).toBe(true);
    expect(allThumbnailKeys(key).length).toBe(3);
    for (const resizedKey of allThumbnailKeys(key)) {
      expect(await incomingStorage.exists(resizedKey)).toBe(true);
    }
  });

  test('stores the SVG sanitized', async () => {
    const response = await request(app).post('/upload').attach('file', 'test/data/unsafe.svg');
    expect(response.status).toBe(200);
    const { filename: key } = response.body as { filename: string };
    const stored = fs.readFileSync(path.join(process.env['INCOMING_FOLDER'] ?? '', key), 'utf8');
    expect(stored).toContain('<svg');
    expect(stored).not.toContain('<script');
    expect(stored).not.toContain('evil.example');
  });

  test('refuses an SVG with external entities', async () => {
    const response = await request(app)
      .post('/upload')
      .attach(
        'file',
        Buffer.from(
          '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&x;</text></svg>'
        ),
        'x.svg'
      );
    expect(response.status).toBe(400);
    expect(response.text).toBe('Unsupported image format.');
  });

  test('refuses the images over MAX_IMAGE_PIXELS (decompression bombs)', async () => {
    // 20000 x 20000 pixels in 48 kB
    const response = await request(app).post('/upload').attach('file', 'test/data/bomb.png');
    expect(response.status).toBe(400);
    expect(response.text).toBe('Image too large.');
  });

  test('refuses the SVGs embedding images over MAX_SVG_IMAGE_PIXELS', async () => {
    // drawn at 100 x 100, decoded whole by librsvg
    const svg = await svgWithEmbeddedImage(6000, 5000);
    const response = await request(app).post('/upload').attach('file', Buffer.from(svg), 'big.svg');
    expect(response.status).toBe(400);
    expect(response.text).toBe('Image too large.');
  });
});
